import { z } from 'zod';
import { RecipeId, type WorldT } from '../content/world';
import { MissionError } from '../mission/machine';
import { Items, Kit, Loot, PlayerId, type ItemsT } from '../mission/route/events';
import { add, units } from '../mission/route/machine';
import { Ids } from '../protocol/agentTools';
import { CRAFTS_PER_PREP, STASH_CAP } from '../protocol/vocab';
import type { EventStore, StreamKey } from '../mission/store';

/**
 * A player's stash (loot-and-crafting.md §5, §6): materials brought home and
 * counters crafted from them, as an event-sourced ledger, one stream per
 * player. Same store and rules as missions: the log is the truth.
 *
 * Every write that follows a mission is keyed by that mission and happens at
 * most once, so retries after a crash (or a reconcile on every tick) never
 * pack or pay out twice.
 */

export { CRAFTS_PER_PREP, STASH_CAP };

const base = { seq: z.int().min(1), player_id: PlayerId, at: z.int().min(0), mission_id: Ids.mission };

export const StashEvent = z.discriminatedUnion('type', [
  /** A run settled: its loot and unused counters came home. `dropped` units did not fit under the cap. */
  z.strictObject({ ...base, type: z.literal('credited'), items: Items, dropped: z.int().min(0) }),
  /** Counters crafted during this mission's prep. Records what was spent, so the log stands alone. */
  z.strictObject({ ...base, type: z.literal('crafted'), recipe_id: RecipeId, count: z.int().min(1), consumed: Loot, produced: Kit }),
  /** Counters taken out of the stash for this mission's pack. */
  z.strictObject({ ...base, type: z.literal('packed'), kit: Kit }),
]);
export type StashEventT = z.infer<typeof StashEvent>;
export type NewStashEvent = StashEventT extends infer E ? (E extends { seq: number } ? Omit<E, 'seq'> : never) : never;

export const STASH_KEY: StreamKey<StashEventT> = { pattern: /^player_[a-z0-9_]{2,40}$/, of: (e) => e.player_id };

export interface StashState {
  player_id: string;
  seq: number;
  items: Record<string, number>;
  packed: Record<string, Record<string, number>>;
  settled: Set<string>;
  crafts: Record<string, number>;
}

export function foldStash(playerId: string, events: readonly StashEventT[]): StashState {
  const s: StashState = { player_id: playerId, seq: 0, items: {}, packed: {}, settled: new Set(), crafts: {} };
  for (const e of events) {
    if (e.seq !== s.seq + 1) throw new MissionError('log_corrupt', `expected seq ${s.seq + 1}, got ${e.seq}`);
    s.seq = e.seq;
    if (e.type === 'credited') {
      s.items = add(s.items, e.items);
      s.settled.add(e.mission_id);
    } else if (e.type === 'crafted') {
      s.items = add(add(s.items, negate(e.consumed)), e.produced);
      s.crafts[e.mission_id] = (s.crafts[e.mission_id] ?? 0) + e.count;
    } else {
      s.items = add(s.items, negate(e.kit));
      s.packed[e.mission_id] = e.kit;
    }
  }
  return s;
}

const negate = (x: Record<string, number>) => Object.fromEntries(Object.entries(x).map(([k, n]) => [k, -n]));

export interface StashDeps {
  store: EventStore<StashEventT, NewStashEvent>;
  world: WorldT;
  now: () => number;
}

export class StashService {
  constructor(private readonly deps: StashDeps) {}

  get(playerId: string): StashState {
    return foldStash(playerId, this.deps.store.read(playerId));
  }

  /** Crafts `count` counters during a mission's prep, within the per-prep cap. */
  craft(playerId: string, missionId: string, recipeId: string, count: number): StashState {
    const s = this.get(playerId);
    const recipe = this.deps.world.recipes.find((r) => r.id === recipeId);
    if (!recipe) throw new MissionError('invalid_event', `unknown recipe ${recipeId}`);
    if (!Number.isInteger(count) || count < 1) throw new MissionError('invalid_event', 'count must be a positive integer');
    if (s.packed[missionId] || s.settled.has(missionId)) throw new MissionError('wrong_phase', 'crafting happens before departure');
    if ((s.crafts[missionId] ?? 0) + count > CRAFTS_PER_PREP) throw new MissionError('craft_cap', `at most ${CRAFTS_PER_PREP} crafts per mission prep`);
    const consumed = Object.fromEntries(Object.entries(recipe.cost).map(([m, n]) => [m, n * count]));
    for (const [m, n] of Object.entries(consumed)) if ((s.items[m] ?? 0) < n) throw new MissionError('insufficient_materials', `${m}: need ${n}, have ${s.items[m] ?? 0}`);
    this.deps.store.append(playerId, s.seq, [
      { type: 'crafted', player_id: playerId, mission_id: missionId, at: this.deps.now(), recipe_id: recipeId, count, consumed, produced: { [recipeId]: count } },
    ]);
    return this.get(playerId);
  }

  /** Takes counters out for a mission's pack: what was asked, or as many as the stash holds. Once per mission. */
  pack(playerId: string, missionId: string, want: Record<string, number>): Record<string, number> {
    const s = this.get(playerId);
    const already = s.packed[missionId];
    if (already) return already;
    const kit = Object.fromEntries(Object.entries(want).map(([r, n]) => [r, Math.min(n, s.items[r] ?? 0)]).filter(([, n]) => (n as number) > 0));
    this.deps.store.append(playerId, s.seq, [{ type: 'packed', player_id: playerId, mission_id: missionId, at: this.deps.now(), kit }]);
    return kit;
  }

  /** Pays out a resolved run up to the stash cap. Once per mission; later calls are no-ops. */
  settle(playerId: string, missionId: string, items: ItemsT): StashState {
    const s = this.get(playerId);
    if (s.settled.has(missionId)) return s;
    let room = Math.max(0, STASH_CAP - units(s.items));
    const credited: Record<string, number> = {};
    for (const k of Object.keys(items).sort()) {
      const n = Math.min(items[k]!, room);
      if (n > 0) credited[k] = n;
      room -= n;
    }
    this.deps.store.append(playerId, s.seq, [
      { type: 'credited', player_id: playerId, mission_id: missionId, at: this.deps.now(), items: credited, dropped: units(items) - units(credited) },
    ]);
    return this.get(playerId);
  }
}
