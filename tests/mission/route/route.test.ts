import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { HELIOS_DAY_MS, timeOfDay, type Season } from '../../../src/content/calendar';
import { loadWorld, type WorldT } from '../../../src/content/world';
import { MissionError } from '../../../src/mission/errors';
import { RouteEvent, type NewRouteEvent, type RouteEventT } from '../../../src/mission/route/events';
import { GAME_HOUR_MS, type RouteState } from '../../../src/mission/route/machine';
import { MissionQueue, RouteMissionService, type MissionRequestT, type RouteDeps } from '../../../src/mission/route/service';
import { StashEvent, StashService, type NewStashEvent, type StashEventT } from '../../../src/stash/stash';
import { commit } from '../../../src/mission/resolver';
import { FileEventStore, MemoryEventStore } from '../../../src/mission/store';

const H = 60 * 60 * 1000;
const world: WorldT = (() => {
  const r = loadWorld(JSON.parse(readFileSync(new URL('../../../content/hollow.sample.json', import.meta.url), 'utf8')));
  if (!r.ok) throw new Error(r.errors.join('\n'));
  return r.world;
})();
const season: Season = { start: Date.UTC(2026, 9, 6), seed: 'season-1-seed', solarStormChance: 0 };
const FULL = { survivability: 5, firepower: 5, charisma: 5, resistance: 5, utility: 5 };
const approve = (n: number) => ({ kind: 'player_approval' as const, approval_id: `apr_test${String(n).padStart(4, '0')}` });

function setup(store = new MemoryEventStore<RouteEventT, NewRouteEvent>(RouteEvent), withStash = true, deps: Pick<RouteDeps, 'config' | 'onError' | 'onResolved'> = {}) {
  const clock = { t: season.start + 30 * 60 * 1000 }; // daytime
  const stashStore = new MemoryEventStore<StashEventT, NewStashEvent>(StashEvent);
  const stash = new StashService({ store: stashStore, world, now: () => clock.t });
  const svc = new RouteMissionService({ store, world, season, now: () => clock.t, secret: 'test-secret', stash: withStash ? stash : undefined, ...deps });
  return { clock, svc, store, stash, stashStore };
}
/** Counts reads per stream, to show which logs a tick touches. */
class CountingStore extends MemoryEventStore<RouteEventT, NewRouteEvent> {
  readonly reads = new Map<string, number>();
  override read(missionId: string): RouteEventT[] {
    this.reads.set(missionId, (this.reads.get(missionId) ?? 0) + 1);
    return super.read(missionId);
  }
}
type Arrived = Extract<RouteEventT, { type: 'arrived' }>;
type Resolved = Extract<RouteEventT, { type: 'mission_resolved' }>;
const arrivals = (x: ReturnType<typeof setup>, id: string) => x.store.read(id).filter((e): e is Arrived => e.type === 'arrived');
const resolved = (x: ReturnType<typeof setup>, id: string) => x.store.read(id).at(-1) as Resolved;
/** Seeds a stash directly, as if an earlier run had brought these home. */
const seedStash = (x: ReturnType<typeof setup>, items: Record<string, number>) => x.stash.settle('player_aaron', 'msn_seeded0000', items);

const req = (mission_id: string, over: Partial<MissionRequestT> = {}): MissionRequestT => ({
  mission_id, mission_def_id: 'mdef_explore_shaft_seven', season_id: 'ssn_s01hollow', player_id: 'player_aaron', stake: 50,
  loadout: FULL, depart: 'now', standing_orders: null, ...over,
});

/** Drive a mission to resolution: `choose` picks a branch at each checkpoint, or null to wait. */
function drive(x: ReturnType<typeof setup>, id: string, choose: (s: RouteState) => string | null, maxSteps = 40): RouteState {
  let n = 0;
  for (let i = 0; i < maxSteps; i++) {
    const s = x.svc.get(id);
    if (s.status === 'resolved') return s;
    if (s.status === 'at_checkpoint') {
      const pick = choose(s);
      if (pick) {
        x.svc.decide(id, pick, approve(++n));
        continue;
      }
      x.clock.t = Math.max(x.clock.t, s.checkpoint!.hold_until);
    } else {
      x.clock.t = Math.max(x.clock.t, s.arrive_at ?? s.depart_at);
    }
    x.svc.tick();
  }
  throw new Error('did not resolve');
}
const kind = (k: string) => (s: RouteState) => s.checkpoint!.branches.find((b) => b.kind === k)?.branch_id ?? null;

describe('route missions', () => {
  it('walks the authored route node by node to the objective', () => {
    const x = setup();
    const s0 = x.svc.commission(req('msn_route00001'));
    expect(s0).toMatchObject({ status: 'at_checkpoint', node: 'node_drift_market' });
    const end = drive(x, 'msn_route00001', kind('continue'));
    expect(end.outcome!.reason).toBe('objective_reached');
    expect(end.node).toBe('node_ancient_chamber');
    expect(commit(end.outcome!.seed)).toBe(end.seed_commit);
    const arrivals = x.store.read('msn_route00001').filter((e) => e.type === 'arrived').map((e) => (e as { node: string }).node);
    expect(arrivals).toEqual(world.missions[0]!.route);
  });

  it('reaching the objective after the deadline is a failure', () => {
    // No waiting, the route takes 5.5 game hours: a 5-hour window runs out on the last leg.
    const x = setup(undefined, true, { config: { objectiveWindowMs: 5 * GAME_HOUR_MS } });
    x.svc.commission(req('msn_route00001'));
    const end = drive(x, 'msn_route00001', kind('continue'));
    expect(end).toMatchObject({ node: 'node_ancient_chamber', outcome: { reason: 'deadline', tier: 'failure' } });
  });

  it('risk bands are re-read for leaving now: a checkpoint that waits into the night shows the night', () => {
    const x = setup();
    x.svc.commission(req('msn_route00001'));
    const opened = x.svc.get('msn_route00001').checkpoint!.branches.find((b) => b.kind === 'continue')!;
    expect(opened).toMatchObject({ to: 'node_red_sand_sea', risk: 'medium' }); // by day: a moderate sandstorm
    x.clock.t += 3 * H; // the player answers after dark
    expect(timeOfDay(season, x.clock.t)).toBe('night');
    expect(x.svc.exits('msn_route00001').find((b) => b.kind === 'continue')).toMatchObject({ branch_id: opened.branch_id, risk: 'high' }); // thermal extremes
  });

  it('checkpoints offer the real exits, with off-path detours marked and a risk band each', () => {
    const x = setup();
    x.svc.commission(req('msn_route00002'));
    x.svc.decide('msn_route00002', kind('continue')(x.svc.get('msn_route00002'))!, approve(1));
    x.clock.t = x.svc.get('msn_route00002').arrive_at!;
    const s = x.svc.tick()[0]!;
    expect(s.node).toBe('node_red_sand_sea');
    const byTo = Object.fromEntries(s.checkpoint!.branches.map((b) => [b.to ?? 'withdraw', b]));
    expect(byTo['node_deepcore_claim']!.kind).toBe('continue');
    expect(byTo['node_drift_market']!.kind).toBe('backtrack');
    expect(byTo['node_magnificent_court']!.kind).toBe('detour');
    expect(byTo['withdraw']!.kind).toBe('withdraw');
    for (const b of s.checkpoint!.branches) expect(['low', 'medium', 'high']).toContain(b.risk);
  });

  it('can wait for night before departing', () => {
    const x = setup();
    const s = x.svc.commission(req('msn_route00003', { depart: { time_of_day: 'night' } }));
    expect(s.status).toBe('scheduled');
    expect(timeOfDay(season, s.depart_at)).toBe('night');
    x.clock.t = s.depart_at;
    const arrived = x.svc.tick()[0]!;
    const first = x.store.read('msn_route00003').find((e) => e.type === 'arrived') as Extract<RouteEventT, { type: 'arrived' }>;
    expect(arrived.status).toBe('at_checkpoint');
    expect(first.conditions.time_of_day).toBe('night');
  });
});

describe('off the path', () => {
  /** Night departure, then detour from DeepCore Claim 7 to the Crater Ruins. */
  function detourToRuins(id: string) {
    const x = setup();
    x.svc.commission(req(id, { depart: { time_of_day: 'night' } }));
    x.clock.t = x.svc.get(id).depart_at;
    x.svc.tick();
    const route = ['node_red_sand_sea', 'node_deepcore_claim', 'node_crater_ruins'];
    for (const to of route) {
      const b = x.svc.get(id).checkpoint!.branches.find((y) => y.to === to)!;
      x.svc.decide(id, b.branch_id, approve(route.indexOf(to) + 1));
      x.clock.t = x.svc.get(id).arrive_at!;
      x.svc.tick();
    }
    return x;
  }

  it('a night detour to the ruins usually brings back void shards', () => {
    const hits = Array.from({ length: 10 }, (_, i) => {
      const id = `msn_ruins${String(i).padStart(5, '0')}`;
      const x = detourToRuins(id);
      expect(x.svc.get(id).node).toBe('node_crater_ruins');
      return arrivals(x, id).at(-1)!.loot.mat_void_shard ?? 0;
    });
    expect(hits.filter((n) => n > 0).length).toBeGreaterThan(5); // authored at 9 in 10 visits
  });

  it('failure keeps the loot, and it lands in the stash', () => {
    const id = 'msn_ruins00000';
    const x = detourToRuins(id);
    const carried = x.svc.get(id).loot;
    expect(Object.keys(carried).length).toBeGreaterThan(0);
    const end = drive(x, id, kind('withdraw'));
    expect(end.outcome!.reason).toBe('withdrew');
    expect(resolved(x, id).loot).toEqual(carried);
    expect(x.stash.get('player_aaron').items).toEqual(carried);
  });
});

describe('kit, counters and the pack', () => {
  const orders = { rule_id: 'rule_keepgoing1', max_risk: 'high' as const };
  /** The first mission id (from a fixed list) whose run meets the unstable lift at Shaft Seven. */
  function liftRun(kit: Record<string, number>) {
    for (let i = 0; i < 60; i++) {
      const id = `msn_lift${String(i).padStart(6, '0')}`;
      const x = setup();
      seedStash(x, { rcp_lift_brace: 2 });
      x.svc.commission(req(id, { standing_orders: orders, kit }));
      drive(x, id, () => null);
      const lift = arrivals(x, id).find((e) => e.encounter?.hazard_code === 'unstable_lift');
      if (lift) return { x, id, lift };
    }
    throw new Error('no seed met the lift');
  }

  it('a lift brace fires on the unstable lift and cancels its strain; the roll itself is unchanged', () => {
    const bare = liftRun({});
    const braced = liftRun({ rcp_lift_brace: 1 });
    expect(braced.id).toBe(bare.id); // same seed, same rolls
    expect(braced.lift.encounter).toEqual(bare.lift.encounter);
    expect(bare.lift.counter_used).toBeNull();
    expect(braced.lift.counter_used).toBe('rcp_lift_brace');
    // FULL loadout: high (3) minus utility 5 / 2 = 1 strain; the brace cancels up to 2.
    expect(bare.x.svc.get(bare.id).strain - braced.x.svc.get(braced.id).strain).toBe(1);
    expect(resolved(braced.x, braced.id).kit_returned).toEqual({});
  });

  it('unused counters come home with the loot', () => {
    const x = setup();
    seedStash(x, { rcp_dream_ward: 1, rcp_lift_brace: 1 });
    x.svc.commission(req('msn_kit0000001', { kit: { rcp_dream_ward: 1 } }));
    expect(x.stash.get('player_aaron').items).toEqual({ rcp_lift_brace: 1 }); // packed out of the stash
    drive(x, 'msn_kit0000001', kind('withdraw'));
    expect(resolved(x, 'msn_kit0000001').kit_returned).toEqual({ rcp_dream_ward: 1 });
    expect(x.stash.get('player_aaron').items).toMatchObject({ rcp_dream_ward: 1, rcp_lift_brace: 1 });
  });

  it('kit and loot share the pack: a full pack leaves loot behind', () => {
    const x = setup();
    seedStash(x, { rcp_thermal_liner: 8 });
    const lean = { ...FULL, utility: 0 }; // capacity 8
    x.svc.commission(req('msn_pack000001', { loadout: lean, kit: { rcp_thermal_liner: 8 }, standing_orders: orders }));
    drive(x, 'msn_pack000001', () => null);
    const arr = arrivals(x, 'msn_pack000001');
    for (const a of arr) {
      if (a.counter_used) continue; // a fired liner frees one unit
      expect(a.loot).toEqual({});
    }
    expect(arr.reduce((n, a) => n + a.left_behind, 0)).toBeGreaterThan(0);
  });

  it('a kit bigger than the pack is refused; a short stash packs what it has', () => {
    const x = setup();
    seedStash(x, { rcp_lift_brace: 1 });
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return (e as MissionError).code;
      }
    };
    expect(code(() => x.svc.commission(req('msn_pack000002', { loadout: { ...FULL, utility: 0 }, kit: { rcp_lift_brace: 9 } })))).toBe('over_capacity');
    x.svc.commission(req('msn_pack000003', { kit: { rcp_lift_brace: 3 } }));
    expect(x.svc.get('msn_pack000003').kit).toEqual({ rcp_lift_brace: 1 });
  });

  it('a payout lost to a crash is settled on the next tick, exactly once', () => {
    const store = new MemoryEventStore<RouteEventT, NewRouteEvent>(RouteEvent);
    const before = setup(store, false); // crashed before the stash write
    before.svc.commission(req('msn_settle0001'));
    drive(before, 'msn_settle0001', kind('withdraw'));
    const after = setup(store);
    after.clock.t = before.clock.t;
    after.svc.tick();
    after.svc.tick();
    const credits = after.stashStore.read('player_aaron').filter((e) => e.type === 'credited');
    expect(credits).toHaveLength(1);
    expect(credits[0]!.items).toEqual(after.svc.get('msn_settle0001').loot);
  });

  it('once a mission is resolved and settled, later ticks never read its log', () => {
    const store = new CountingStore(RouteEvent);
    const x = setup(store);
    x.svc.commission(req('msn_done000001'));
    drive(x, 'msn_done000001', kind('withdraw'));
    x.svc.commission(req('msn_live000001', { standing_orders: { rule_id: 'rule_keepgoing1', max_risk: 'high' } }));
    x.svc.tick(); // settles the first, if resolving it did not already
    store.reads.clear();
    for (let i = 0; i < 5; i++) {
      x.clock.t += H / 2;
      x.svc.tick();
    }
    expect(store.reads.get('msn_done000001')).toBeUndefined();
    expect(store.reads.get('msn_live000001')).toBeGreaterThan(0); // live missions still advance
    expect(x.stashStore.read('player_aaron').filter((e) => e.type === 'credited' && e.mission_id === 'msn_done000001')).toHaveLength(1);
  });

  it('a mission is skipped only once its payout has landed: a settle that fails is tried again on the next tick', () => {
    const store = new CountingStore(RouteEvent);
    const before = setup(store, false); // crashed before the stash write
    before.svc.commission(req('msn_settle0002'));
    drive(before, 'msn_settle0002', kind('withdraw'));
    const failed: string[] = [];
    const after = setup(store, true, { onError: (id) => failed.push(id) });
    after.clock.t = before.clock.t;
    const credits = () => after.stashStore.read('player_aaron').filter((e) => e.type === 'credited');
    vi.spyOn(after.stash, 'settle').mockImplementationOnce(() => {
      throw new Error('stash unavailable');
    });
    after.svc.tick();
    expect(failed).toEqual(['msn_settle0002']);
    expect(credits()).toHaveLength(0);
    after.svc.tick();
    expect(failed).toHaveLength(1);
    expect(credits()).toHaveLength(1);
    store.reads.clear();
    for (let i = 0; i < 3; i++) after.svc.tick();
    expect(store.reads.get('msn_settle0002')).toBeUndefined();
    expect(credits()).toHaveLength(1);
  });
});

describe('the resolution hook', () => {
  it('runs from tick only, after the payout, never inside the call that resolved the run', () => {
    const seen: string[] = [];
    const x = setup(undefined, true, { onResolved: (s) => seen.push(`${s.mission_id}:${x.stashStore.read('player_aaron').filter((e) => e.type === 'credited').length}`) });
    x.svc.commission(req('msn_hook000001'));
    x.svc.decide('msn_hook000001', kind('withdraw')(x.svc.get('msn_hook000001'))!, approve(1)); // resolves the run
    expect(seen).toEqual([]);
    x.svc.tick();
    x.svc.tick();
    expect(seen).toEqual(['msn_hook000001:1']); // once, with the payout already in the stash
  });

  it('settles a run that resolves inside the tick in that same tick, visiting runs in id order', () => {
    const seen: string[] = [];
    const x = setup(undefined, true, { onResolved: (s) => seen.push(s.mission_id) });
    for (const id of ['msn_hookbbb001', 'msn_hookaaa001']) x.svc.commission(req(id)); // both park at their first checkpoint
    x.clock.t = x.svc.get('msn_hookbbb001').checkpoint!.hold_until; // missed check-ins: both withdraw inside the next tick
    x.svc.tick();
    expect(seen).toEqual(['msn_hookaaa001', 'msn_hookbbb001']);
    expect(x.stashStore.read('player_aaron').filter((e) => e.type === 'credited')).toHaveLength(2);
  });

  it('is retried on the next tick when it throws, and the run is settled only once it succeeds', () => {
    const failed: string[] = [];
    let calls = 0;
    const x = setup(undefined, true, {
      onError: (id) => failed.push(id),
      onResolved: () => {
        if (++calls === 1) throw new Error('debrief unavailable');
      },
    });
    x.svc.commission(req('msn_hook000002'));
    drive(x, 'msn_hook000002', kind('withdraw'));
    x.svc.tick();
    x.svc.tick();
    x.svc.tick();
    expect(failed).toEqual(['msn_hook000002']);
    expect(calls).toBe(2);
    expect(x.stashStore.read('player_aaron').filter((e) => e.type === 'credited')).toHaveLength(1);
  });
});

describe('AFK: standing orders and missed check-ins', () => {
  it('standing orders carry a mission to the objective with no player input', () => {
    const x = setup();
    x.svc.commission(req('msn_afkrun0001', { standing_orders: { rule_id: 'rule_keepgoing1', max_risk: 'high' } }));
    const end = drive(x, 'msn_afkrun0001', () => null);
    expect(end.outcome!.reason).toBe('objective_reached');
    const taken = x.store.read('msn_afkrun0001').filter((e) => e.type === 'branch_taken') as Extract<RouteEventT, { type: 'branch_taken' }>[];
    expect(taken.length).toBe(4);
    expect(taken.every((e) => e.authority.kind === 'standing_order')).toBe(true);
  });

  it('a cautious standing order parks at the first risky step, then withdraws when the hold expires', () => {
    const x = setup();
    x.svc.commission(req('msn_afkrun0002', { standing_orders: { rule_id: 'rule_lowonly01', max_risk: 'low' } }));
    const end = drive(x, 'msn_afkrun0002', () => null);
    expect(end.outcome!.reason).toBe('withdrew');
    const last = x.store.read('msn_afkrun0002').filter((e) => e.type === 'branch_taken').at(-1) as Extract<RouteEventT, { type: 'branch_taken' }>;
    expect(last.authority).toEqual({ kind: 'hold_expired' });
  });

  it('no orders and no answer: withdraws after the hold window, never anything riskier', () => {
    const x = setup();
    x.svc.commission(req('msn_afkrun0003'));
    const end = drive(x, 'msn_afkrun0003', () => null);
    expect(end.outcome!.reason).toBe('withdrew');
    expect(end.visits).toBe(1);
  });

  it('catching up after days offline writes the same log as running live', () => {
    const orders = { rule_id: 'rule_keepgoing1', max_risk: 'high' as const };
    const live = setup();
    const late = setup();
    for (const x of [live, late]) x.svc.commission(req('msn_afkrun0004', { standing_orders: orders }));
    for (let i = 0; i < 48; i++) {
      live.clock.t += H / 2;
      live.svc.tick();
    }
    late.clock.t = live.clock.t;
    late.svc.tick();
    expect(late.store.read('msn_afkrun0004')).toEqual(live.store.read('msn_afkrun0004'));
  });
});

describe('guards', () => {
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return (e as MissionError).code;
    }
    return 'no error';
  };

  it('a standing order cannot be claimed for a branch it does not cover', () => {
    const x = setup();
    x.svc.commission(req('msn_guard00001', { standing_orders: { rule_id: 'rule_lowonly01', max_risk: 'low' } }));
    const s = x.svc.get('msn_guard00001');
    const detourOrWithdraw = s.checkpoint!.branches.find((b) => b.kind !== 'continue')!;
    expect(code(() => x.svc.decide('msn_guard00001', detourOrWithdraw.branch_id, { kind: 'standing_order', rule_id: 'rule_lowonly01' }))).toBe('approval_required');
    expect(code(() => x.svc.decide('msn_guard00001', 'br_9x9', approve(1)))).toBe('wrong_phase');
    expect(code(() => x.svc.decide('msn_guard00001', detourOrWithdraw.branch_id, { kind: 'hold_expired' }))).toBe('approval_required');
  });

  it('a standing order is checked against the risk of leaving now, not when the checkpoint opened', () => {
    const x = setup();
    const orders = { rule_id: 'rule_medium001', max_risk: 'medium' as const };
    const s = x.svc.commission(req('msn_guard00002', { depart: { time_of_day: 'night' }, standing_orders: orders }));
    x.clock.t = s.depart_at;
    const parked = x.svc.tick()[0]!; // the next leg is high risk by night
    const go = parked.checkpoint!.branches.find((b) => b.kind === 'continue')!.branch_id;
    expect(code(() => x.svc.decide('msn_guard00002', go, { kind: 'standing_order', rule_id: orders.rule_id }))).toBe('approval_required');
    x.clock.t = s.depart_at + HELIOS_DAY_MS / 2; // day again: medium
    expect(x.svc.decide('msn_guard00002', go, { kind: 'standing_order', rule_id: orders.rule_id }).status).toBe('travelling');
  });

});

describe('queue and restarts', () => {
  it('runs a queue of missions back to back while the player is away', () => {
    const x = setup();
    const file = join(mkdtempSync(join(tmpdir(), 'allogaia-queue-')), 'queue.json');
    const q = new MissionQueue(file);
    const orders = { rule_id: 'rule_keepgoing1', max_risk: 'high' as const };
    for (const id of ['msn_queued0001', 'msn_queued0002', 'msn_queued0003']) q.enqueue('player_aaron', req(id, { standing_orders: orders }));

    expect(new MissionQueue(file).list('player_aaron')).toHaveLength(3); // persisted
    expect(existsSync(`${file}.tmp`)).toBe(false); // renamed into place, not left beside it
    for (let i = 0; i < 200 && q.list('player_aaron').length; i++) {
      q.pump(x.svc);
      x.clock.t += H / 2;
      x.svc.tick();
    }
    q.pump(x.svc);
    expect(q.list('player_aaron')).toHaveLength(0);
    for (const id of ['msn_queued0001', 'msn_queued0002', 'msn_queued0003']) expect(x.svc.get(id).status).toBe('resolved');
    // One at a time: each mission departs only after the previous one resolved.
    const ids = ['msn_queued0001', 'msn_queued0002', 'msn_queued0003'];
    for (let i = 1; i < ids.length; i++) {
      expect(x.svc.get(ids[i]!).depart_at).toBeGreaterThanOrEqual(x.store.read(ids[i - 1]!).at(-1)!.at);
    }
  });

  it('a queued request that can never start is dropped, and holds up no one', () => {
    const x = setup();
    const q = new MissionQueue();
    q.enqueue('player_aaron', req('msn_toobig0001', { kit: { rcp_lift_brace: 99 } })); // bigger than any pack
    q.enqueue('player_aaron', req('msn_fine000001'));
    q.enqueue('player_other', req('msn_other00001', { player_id: 'player_other' }));
    expect(() => q.pump(x.svc)).toThrow(/1 queued mission/); // no handler: reported once every queue has run
    expect(q.list('player_aaron').map((r) => r.mission_id)).toEqual(['msn_fine000001']);
    for (const id of ['msn_fine000001', 'msn_other00001']) expect(x.svc.get(id).status).toBe('at_checkpoint');
  });

  it('one corrupt mission log holds up no other mission', () => {
    const dir = mkdtempSync(join(tmpdir(), 'allogaia-route-'));
    const failed: string[] = [];
    const x = setup(new FileEventStore<RouteEventT, NewRouteEvent>(dir, RouteEvent) as never, true, { onError: (id) => failed.push(id) });
    x.svc.commission(req('msn_broken0001'));
    x.svc.commission(req('msn_healthy001'));
    writeFileSync(join(dir, 'msn_broken0001.jsonl'), 'not json\n');
    x.clock.t += 25 * H; // past every hold window
    expect(x.svc.tick().map((s) => [s.mission_id, s.outcome?.reason])).toEqual([['msn_healthy001', 'withdrew']]);
    expect(failed).toEqual(['msn_broken0001']);
  });

  it('a restarted server resumes a route mission from its file log', () => {
    const dir = mkdtempSync(join(tmpdir(), 'allogaia-route-'));
    const a = setup(new FileEventStore<RouteEventT, NewRouteEvent>(dir, RouteEvent) as never);
    a.svc.commission(req('msn_restart001'));
    a.svc.decide('msn_restart001', kind('continue')(a.svc.get('msn_restart001'))!, approve(1));
    const b = setup(new FileEventStore<RouteEventT, NewRouteEvent>(dir, RouteEvent) as never);
    b.clock.t = a.clock.t;
    expect(b.svc.get('msn_restart001')).toEqual(a.svc.get('msn_restart001'));
    expect(drive(b, 'msn_restart001', kind('continue')).outcome!.reason).toBe('objective_reached');
  });
});
