import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { timeOfDay, type Season } from '../../../src/content/calendar';
import { loadWorld, type WorldT } from '../../../src/content/world';
import { MissionError } from '../../../src/mission/machine';
import { RouteEvent, type NewRouteEvent, type RouteEventT } from '../../../src/mission/route/events';
import type { RouteState } from '../../../src/mission/route/machine';
import { MissionQueue, RouteMissionService, type MissionRequestT } from '../../../src/mission/route/service';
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

function setup(store = new MemoryEventStore<RouteEventT, NewRouteEvent>(RouteEvent)) {
  const clock = { t: season.start + 30 * 60 * 1000 }; // daytime
  const svc = new RouteMissionService({ store, world, season, now: () => clock.t, secret: 'test-secret' });
  return { clock, svc, store };
}

const req = (mission_id: string, over: Partial<MissionRequestT> = {}): MissionRequestT => ({
  mission_id, mission_def_id: 'mdef_explore_shaft_seven', season_id: 'ssn_s01hollow', stake: 50,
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
  /** Detour to the crater ruins at night until some mission's seed turns up the relic. */
  function findRelic() {
    for (let i = 0; i < 40; i++) {
      const id = `msn_relichunt${String(i).padStart(2, '0')}`;
      const x = setup();
      x.svc.commission(req(id, { depart: { time_of_day: 'night' } }));
      x.clock.t = x.svc.get(id).depart_at;
      x.svc.tick();
      const route = ['node_red_sand_sea', 'node_deepcore_claim', 'node_crater_ruins'];
      for (const to of route) {
        const s = x.svc.get(id);
        const b = s.checkpoint!.branches.find((y) => y.to === to)!;
        x.svc.decide(id, b.branch_id, approve(route.indexOf(to) + 1));
        x.clock.t = x.svc.get(id).arrive_at!;
        x.svc.tick();
      }
      const s = x.svc.get(id);
      if (s.status === 'at_checkpoint' && s.discoveries.includes('relic_hollow_lens')) return { x, id };
    }
    throw new Error('no seed found the relic in 40 tries');
  }

  it('a detour can find the relic, and testing it at night reveals its night facet', () => {
    const { x, id } = findRelic();
    const s = x.svc.get(id);
    expect(s.node).toBe('node_crater_ruins');
    expect(s.checkpoint!.branches.some((b) => b.kind === 'return')).toBe(true);
    // The relic is only found at night, and we test straight away, so it is still night.
    expect(timeOfDay(season, x.clock.t)).toBe('night');
    expect(x.svc.testRelic(id, 'relic_hollow_lens', 'study').facets).toEqual(['facet_lens_night']);
    expect(x.svc.testRelic(id, 'relic_hollow_lens', 'carry').facets.includes('facet_lens_chamber')).toBe(false);
  });

  it('failure keeps what was found', () => {
    const { x, id } = findRelic();
    const end = drive(x, id, kind('withdraw'));
    expect(end.outcome!.reason).toBe('withdrew');
    const resolved = x.store.read(id).at(-1) as Extract<RouteEventT, { type: 'mission_resolved' }>;
    expect(resolved.discoveries).toEqual(['relic_hollow_lens']);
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

  it('cannot test a relic this run does not hold', () => {
    const x = setup();
    x.svc.commission(req('msn_guard00002'));
    expect(code(() => x.svc.testRelic('msn_guard00002', 'relic_hollow_lens', 'study'))).toBe('wrong_phase');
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
