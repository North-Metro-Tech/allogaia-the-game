import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { nextTimeOfDay, TIMES_OF_DAY, type Season } from '../../content/calendar';
import type { WorldT } from '../../content/world';
import { Ids } from '../../protocol/ids';
import { replaceFile } from '../durable';
import { MissionError } from '../errors';
import { commit, seedFor } from '../resolver';
import type { EventStore } from '../store';
import type { StashService } from '../../stash/stash';
import { Kit, Loadout, MissionDefId, PlayerId, StandingOrders, type BranchT, type NewRouteEvent, type RouteAuthorityT, type RouteEventT, type StandingOrdersT } from './events';
import { add, advance, decide, exitsAt, fold, packCapacity, units, type RouteContext, type RouteState } from './machine';

export interface RouteConfig {
  holdMs: number;
  /** How long after departure the objective must be reached. */
  objectiveWindowMs: number;
}

export const DEFAULT_ROUTE_CONFIG: RouteConfig = { holdMs: 24 * 60 * 60 * 1000, objectiveWindowMs: 3 * 24 * 60 * 60 * 1000 };

export const Departure = z.union([z.literal('now'), z.strictObject({ time_of_day: z.enum(TIMES_OF_DAY) })]);

export const MissionRequest = z.strictObject({
  mission_id: Ids.mission,
  mission_def_id: MissionDefId,
  season_id: Ids.season,
  player_id: PlayerId,
  stake: z.int().min(0),
  loadout: Loadout,
  /** Counters to pack from the stash. If the stash is short, the run takes what there is. */
  kit: Kit.default({}),
  /** "now", or wait for the next window, e.g. night (seasonal spec §4). */
  depart: Departure,
  standing_orders: StandingOrders.nullable(),
});
export type MissionRequestT = z.input<typeof MissionRequest>;

export interface RouteDeps {
  store: EventStore<RouteEventT, NewRouteEvent>;
  world: WorldT;
  season: Season;
  now: () => number;
  secret: string;
  config?: Partial<RouteConfig>;
  /** Where kit comes from and loot goes. Without it, runs carry no kit (tests, simulation). */
  stash?: StashService;
  onEvent?: (e: RouteEventT) => void;
  /** A mission `tick` could not advance. Without it, `tick` throws once every other mission has been advanced. */
  onError?: (missionId: string, err: unknown) => void;
  /**
   * Called once a resolved run's payout has landed, from `tick` only, so never inside a Gate call.
   * Must be idempotent: if it throws, the run stays unsettled and the next tick calls it again
   * (NOR-514: the debrief attests the run and writes its graph update here).
   */
  onResolved?: (s: RouteState) => void;
}

/** Runs route missions from their event logs; holds no state of its own beyond a cache, so restarts resume from the logs. */
export class RouteMissionService {
  private readonly cfg: RouteConfig;
  /** Missions known to be resolved and paid out, which `tick` skips. A cache, never the truth: empty after a restart. */
  private readonly settled = new Set<string>();

  constructor(private readonly deps: RouteDeps) {
    this.cfg = { ...DEFAULT_ROUTE_CONFIG, ...deps.config };
  }

  private ctx(missionId: string): RouteContext {
    return { world: this.deps.world, season: this.deps.season, seed: seedFor(this.deps.secret, missionId), holdMs: this.cfg.holdMs };
  }

  get(missionId: string): RouteState {
    const events = this.deps.store.read(missionId);
    if (events.length === 0) throw new MissionError('unknown_mission', missionId);
    return fold(events, this.deps.world);
  }

  commission(raw: MissionRequestT): RouteState {
    const req = MissionRequest.parse(raw);
    if (!this.deps.world.missions.some((m) => m.id === req.mission_def_id)) throw new MissionError('unknown_mission', req.mission_def_id);
    if (this.deps.store.read(req.mission_id).length > 0) throw new MissionError('conflict', 'mission exists');
    const now = this.deps.now();
    const depart_at = req.depart === 'now' ? now : nextTimeOfDay(this.deps.season, now, req.depart.time_of_day);
    if (units(req.kit) > packCapacity(req.loadout)) throw new MissionError('over_capacity', `kit of ${units(req.kit)} exceeds pack capacity ${packCapacity(req.loadout)}`);
    if (units(req.kit) > 0 && !this.deps.stash) throw new MissionError('invalid_event', 'no stash to pack kit from');
    // Packing is once per mission, so a retry after a crash here gets the same kit back.
    const kit = this.deps.stash ? this.deps.stash.pack(req.player_id, req.mission_id, req.kit) : {};
    this.write(req.mission_id, 0, [
      {
        type: 'mission_commissioned',
        mission_id: req.mission_id,
        at: now,
        season_id: req.season_id,
        player_id: req.player_id,
        mission_def_id: req.mission_def_id,
        stake: req.stake,
        loadout: req.loadout,
        kit,
        seed_commit: commit(seedFor(this.deps.secret, req.mission_id)),
        depart_at,
        deadline: depart_at + this.cfg.objectiveWindowMs,
        standing_orders: req.standing_orders,
      },
    ]);
    return this.step(req.mission_id);
  }

  decide(missionId: string, branchId: string, authority: RouteAuthorityT): RouteState {
    const s = this.step(missionId);
    this.write(missionId, s.seq, [decide(s, branchId, authority, this.deps.now(), this.ctx(missionId))]);
    return this.step(missionId);
  }

  /** The open checkpoint's exits, risk-rated for leaving now: what `look` shows. */
  exits(missionId: string): BranchT[] {
    return exitsAt(this.step(missionId), this.deps.now(), this.ctx(missionId));
  }

  /**
   * Advances every live mission, and settles any resolved run whose payout has not landed (crash recovery).
   * Missions are isolated: one that fails (a corrupt log, say) never holds up the rest.
   * Runs this service has seen settled are skipped unread; after a restart, the first tick reads every log once.
   */
  tick(): RouteState[] {
    const live: RouteState[] = [];
    const failed: unknown[] = [];
    // Sorted, so runs that settle in one tick do so in the same order on every filesystem (determinism, NOR-508).
    for (const id of [...this.deps.store.missionIds()].sort()) {
      if (this.settled.has(id)) continue;
      try {
        const s = this.get(id);
        if (s.status === 'resolved') this.settle(s);
        else {
          const next = this.step(id);
          live.push(next);
          if (next.status === 'resolved') this.settle(next);
        }
      } catch (err) {
        failed.push(err);
        this.deps.onError?.(id, err);
      }
    }
    if (failed.length && !this.deps.onError) throw new AggregateError(failed, `${failed.length} mission(s) could not advance`);
    return live;
  }

  private step(missionId: string): RouteState {
    const s = this.get(missionId);
    const due = advance(s, this.deps.now(), this.ctx(missionId));
    if (!due.length) return s;
    this.write(missionId, s.seq, due);
    const next = this.get(missionId);
    // The payout only: settling (the debrief) waits for `tick`, outside whatever call resolved the run.
    if (next.status === 'resolved') this.payout(next);
    return next;
  }

  /** Loot and unused counters go home whatever the outcome (loot-and-crafting.md §7). Idempotent. */
  private payout(s: RouteState): void {
    this.deps.stash?.settle(s.player_id, s.mission_id, add(s.loot, s.kit));
  }

  /** Payout, then the resolution hook; cached as settled only once both have landed. Idempotent. */
  private settle(s: RouteState): void {
    this.payout(s);
    this.deps.onResolved?.(s);
    this.settled.add(s.mission_id);
  }

  private write(missionId: string, expectedSeq: number, events: NewRouteEvent[]): void {
    for (const e of this.deps.store.append(missionId, expectedSeq, events)) this.deps.onEvent?.(e);
  }
}

/**
 * A player's mission queue (AFK model, seasonal spec §5.2): line up days of
 * work and log off. One mission runs at a time; when it resolves, the next
 * is commissioned, departing at its own chosen window. Persisted with an
 * atomic, durable write (temp file, fsync, rename, fsync the directory), so
 * neither a crash nor a power loss leaves half a queue, or an empty one.
 */
export class MissionQueue {
  private queues: Record<string, MissionRequestT[]> = {};

  constructor(private readonly file?: string) {
    if (file && existsSync(file)) this.queues = z.record(z.string(), z.array(MissionRequest)).parse(JSON.parse(readFileSync(file, 'utf8')));
  }

  enqueue(playerId: string, req: MissionRequestT): void {
    (this.queues[playerId] ??= []).push(MissionRequest.parse(req));
    this.save();
  }

  list(playerId: string): readonly MissionRequestT[] {
    return this.queues[playerId] ?? [];
  }

  /**
   * Commissions the head of each queue whose mission is not running, and drops finished ones.
   * Queues are isolated: a request that can never start is dropped so the rest of that queue
   * runs; any other failure is retried on the next pump. Neither holds up other players.
   * Without `onError`, failures are thrown once every queue has been pumped.
   */
  pump(svc: RouteMissionService, onError?: (playerId: string, req: MissionRequestT, err: unknown) => void): void {
    const failed: unknown[] = [];
    for (const [player, q] of Object.entries(this.queues)) {
      while (q.length) {
        const head = q[0]!;
        try {
          const state = stateOf(svc, head.mission_id);
          if (!state) {
            svc.commission(head);
            break;
          }
          if (state.status !== 'resolved') break;
          q.shift();
        } catch (err) {
          failed.push(err);
          onError?.(player, head, err);
          if (!(err instanceof MissionError && NEVER_STARTS.includes(err.code))) break;
          q.shift();
        }
      }
      if (!q.length) delete this.queues[player];
    }
    this.save();
    if (failed.length && !onError) throw new AggregateError(failed, `${failed.length} queued mission(s) could not start`);
  }

  private save(): void {
    if (this.file) replaceFile(this.file, JSON.stringify(this.queues));
  }
}

/** Commission refusals that no retry can fix: the definition, kit or stash setup is wrong. */
const NEVER_STARTS: readonly MissionError['code'][] = ['unknown_mission', 'over_capacity', 'invalid_event'];

/** The mission's state, or null if it has not been commissioned. Any other failure (a corrupt log) is thrown. */
function stateOf(svc: RouteMissionService, missionId: string): RouteState | null {
  try {
    return svc.get(missionId);
  } catch (err) {
    if (err instanceof MissionError && err.code === 'unknown_mission') return null;
    throw err;
  }
}

export type { StandingOrdersT };
