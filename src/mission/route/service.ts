import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { nextTimeOfDay, TIMES_OF_DAY, type Season } from '../../content/calendar';
import type { WorldT } from '../../content/world';
import { Ids } from '../../protocol/agentTools';
import { MissionError } from '../machine';
import { commit, seedFor } from '../resolver';
import type { EventStore } from '../store';
import { Loadout, StandingOrders, type NewRouteEvent, type RouteAuthorityT, type RouteEventT, type StandingOrdersT } from './events';
import { advance, decide, fold, relicTest, type RouteContext, type RouteState } from './machine';

export interface RouteConfig {
  holdMs: number;
  /** How long after departure the objective must be reached. */
  objectiveWindowMs: number;
}

export const DEFAULT_ROUTE_CONFIG: RouteConfig = { holdMs: 24 * 60 * 60 * 1000, objectiveWindowMs: 3 * 24 * 60 * 60 * 1000 };

export const Departure = z.union([z.literal('now'), z.strictObject({ time_of_day: z.enum(TIMES_OF_DAY) })]);

export const MissionRequest = z.strictObject({
  mission_id: Ids.mission,
  mission_def_id: z.string().regex(/^mdef_[a-z0-9_]{2,40}$/),
  season_id: Ids.season,
  stake: z.int().min(0),
  loadout: Loadout,
  /** "now", or wait for the next window, e.g. night (seasonal spec §4). */
  depart: Departure,
  standing_orders: StandingOrders.nullable(),
});
export type MissionRequestT = z.infer<typeof MissionRequest>;

export interface RouteDeps {
  store: EventStore<RouteEventT, NewRouteEvent>;
  world: WorldT;
  season: Season;
  now: () => number;
  secret: string;
  config?: Partial<RouteConfig>;
  onEvent?: (e: RouteEventT) => void;
}

/** Runs route missions from their event logs; holds no state of its own, so restarts resume from the logs. */
export class RouteMissionService {
  private readonly cfg: RouteConfig;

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
    this.write(req.mission_id, 0, [
      {
        type: 'mission_commissioned',
        mission_id: req.mission_id,
        at: now,
        season_id: req.season_id,
        mission_def_id: req.mission_def_id,
        stake: req.stake,
        loadout: req.loadout,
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
    this.write(missionId, s.seq, [decide(s, branchId, authority, this.deps.now())]);
    return this.step(missionId);
  }

  testRelic(missionId: string, relicId: string, action: string): RouteState {
    const s = this.step(missionId);
    this.write(missionId, s.seq, [relicTest(s, relicId, action, this.deps.now(), this.ctx(missionId))]);
    return this.get(missionId);
  }

  tick(): RouteState[] {
    return this.deps.store
      .missionIds()
      .map((id) => this.get(id))
      .filter((s) => s.status !== 'resolved')
      .map((s) => this.step(s.mission_id));
  }

  private step(missionId: string): RouteState {
    const s = this.get(missionId);
    const due = advance(s, this.deps.now(), this.ctx(missionId));
    if (due.length) this.write(missionId, s.seq, due);
    return due.length ? this.get(missionId) : s;
  }

  private write(missionId: string, expectedSeq: number, events: NewRouteEvent[]): void {
    for (const e of this.deps.store.append(missionId, expectedSeq, events)) this.deps.onEvent?.(e);
  }
}

/**
 * A player's mission queue (AFK model, seasonal spec §5.2): line up days of
 * work and log off. One mission runs at a time; when it resolves, the next
 * is commissioned, departing at its own chosen window. Persisted with an
 * atomic write (temp file then rename), so a crash never leaves half a queue.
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

  /** Commissions the head of each queue whose mission is not running, and drops finished ones. */
  pump(svc: RouteMissionService): void {
    for (const [player, q] of Object.entries(this.queues)) {
      while (q.length) {
        const head = q[0]!;
        let state: RouteState | null;
        try {
          state = svc.get(head.mission_id);
        } catch {
          state = null;
        }
        if (!state) {
          svc.commission(head);
          break;
        }
        if (state.status !== 'resolved') break;
        q.shift();
      }
      if (!q.length) delete this.queues[player];
    }
    this.save();
  }

  private save(): void {
    if (!this.file) return;
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.queues));
    renameSync(`${this.file}.tmp`, this.file);
  }
}

export type { StandingOrdersT };
