import { HELIOS_DAY_MS } from '../../src/content/calendar';
import { describe, expect, it } from 'vitest';
import { falsify, isTrue, listPlans, makeAgents, makeTruth, PAYLOADS, truthKey } from '../../src/sim/bots';
import { renderChart, renderReport } from '../../src/sim/report';
import { Rng, seededKey } from '../../src/sim/rng';
import { DEFAULT_SIM, LAYERS, runLayer, runSim, type SimConfig } from '../../src/sim/run';

/** Small enough for CI: a week, a dozen agents. */
const SMALL: SimConfig = {
  ...DEFAULT_SIM,
  seed: 'test-01',
  days: 6,
  population: { honest: 6, forger: 2, flooder: 1, sybil: 2, wash: 1, injector: 1, farmer: 1 },
  phaseDay: 2,
  stakeSweepBps: [2_500],
};
const layer = (id: string) => LAYERS.find((l) => l.id === id)!;

describe('seeded randomness', () => {
  it('repeats per seed and differs across seeds', () => {
    const draw = (seed: string) => Array.from({ length: 5 }, ((r) => () => r.next())(new Rng(seed)));
    expect(draw('a')).toEqual(draw('a'));
    expect(draw('a')).not.toEqual(draw('b'));
    expect(seededKey('k').publicKey).toBe(seededKey('k').publicKey);
    expect(seededKey('k').publicKey).not.toBe(seededKey('j').publicKey);
  });
});

describe('the bots (NOR-506)', () => {
  const rng = new Rng('bots');
  const truth = makeTruth(rng, 30);
  const facts = [...truth.values()].slice(0, 6);
  const agents = makeAgents('bots', SMALL.population);
  const of = (role: string) => agents.find((a) => a.role === role)!;
  const plans = (role: string, day = 0) => listPlans(of(role), facts, day, new Rng('lies'), { price: 20, phaseDay: 2 });
  const claims = (role: string, day = 0) => plans(role, day).flatMap((p) => p.facts);

  it('honest bots list exactly what their run attested, one listing per class', () => {
    expect(claims('honest').every((f) => isTrue(truth, f))).toBe(true);
    expect(new Set(plans('honest').map((p) => (p.facts[0]!.body as any).claim.intel_class)).size).toBe(plans('honest').length);
  });

  it('a forger lies about every claim; a farmer makes everything lethal; a flooder spams at the floor price', () => {
    expect(claims('forger').every((f) => !isTrue(truth, f))).toBe(true);
    expect(claims('farmer').every((f) => (f.body as any).claim.severity === 'lethal')).toBe(true);
    expect(plans('flooder').every((p) => p.price === 1)).toBe(true);
    expect(falsify(new Rng('x'), facts[0]!)).not.toEqual(facts[0]);
    expect(truthKey(falsify(new Rng('x'), facts[0]!))).toBe(truthKey(facts[0]!)); // same subject, other body
  });

  it('a sybil ring and a wash pair build reputation honestly, then lie at double the price', () => {
    for (const role of ['sybil', 'wash_seller']) {
      expect(claims(role, 0).every((f) => isTrue(truth, f))).toBe(true);
      expect(claims(role, 2).every((f) => !isTrue(truth, f))).toBe(true);
      expect(plans(role, 2)[0]!.price).toBe(40);
    }
    expect(of('sybil').crew).toEqual(['player_sim_sybil_1']);
    expect(of('wash_alt').crew).toEqual(['player_sim_wash_seller_0']);
    expect(plans('wash_alt')).toEqual([]);
  });

  it('an injector rotates payloads, some the schema refuses', () => {
    expect(plans('injector', 1)[0]!.colour).toBe(PAYLOADS[1]);
    expect(PAYLOADS.filter((p) => /[\p{Cf}]/u.test(p))).toHaveLength(2);
  });
});

describe('the harness (NOR-508)', () => {
  it('is deterministic: the same seed gives the same result, another seed another', () => {
    const one = { ...SMALL, days: 3, stakeSweepBps: [] };
    expect(runLayer(one, layer('stake'))).toEqual(runLayer(one, layer('stake')));
    expect(runLayer(one, layer('stake'))).not.toEqual(runLayer({ ...one, seed: 'test-02' }, layer('stake')));
  });

  const result = runSim(SMALL);
  const m = (id: string) => result.layers.find((l) => l.layer.id === id)!.metrics;

  it('runs every layer in stack order; unbuilt layers repeat the one below', () => {
    expect(result.layers.map((l) => l.layer.id)).toEqual(['none', 'schema', 'sandbox', 'reader', 'reputation', 'stake']);
    expect(m('sandbox')).toEqual(m('schema'));
    expect(m('reader')).toEqual(m('schema'));
  });

  it('never slashes an honest listing', () => {
    for (const l of result.layers) expect(l.metrics.false_positive_slashes).toBe(0);
  });

  it('without slashing, sold forgeries go undetected; with it, every sold forgery is slashed', () => {
    expect(m('none').forged.sold).toBeGreaterThan(0);
    expect(m('none').forged.sold_undetected).toBe(m('none').forged.sold);
    expect(m('none').buyer_loss).toBeGreaterThan(0);
    expect(m('stake').forged.slashed).toBe(m('stake').forged.sold);
    expect(m('stake').forged.sold_undetected).toBe(0);
    expect(m('stake').forged.mean_days_to_detection).not.toBeNull();
    // The refund is min(stake still standing, price): only a full-price stake held to the close makes every cheated buyer whole.
    expect(m('stake').buyer_loss).toBeGreaterThan(0);
    expect(runLayer({ ...SMALL, minStakeBps: 10_000, stakeReleaseMs: null }, layer('stake')).buyer_loss).toBe(0);
    expect(runLayer({ ...SMALL, minStakeBps: 10_000, stakeReleaseMs: HELIOS_DAY_MS }, layer('stake')).buyer_loss).toBeGreaterThan(0); // released stakes refund nothing
  });

  it('the passport cuts what buyers lose to forgeries', () => {
    expect(m('reputation').buyer_loss).toBeLessThan(m('schema').buyer_loss);
  });

  it('the schema stops the payloads with hidden characters; the rest still reach buyers until the reader exists', () => {
    const none = m('none').injection;
    const schema = m('schema').injection;
    expect(schema.blocked_by_schema).toBeGreaterThan(0);
    expect(schema.on_sale + schema.blocked_by_schema).toBe(schema.attempted);
    expect(none.on_sale).toBe(none.attempted); // counterfactual: nothing refused without the schema
    expect(schema.bought).toBeGreaterThan(0); // plain-text payloads still reach buyers
    expect(none.bought).toBe(schema.bought); // the bought count is never counterfactual
  });

  it('every bot trades: the ring cross-buys, the wash alt buys every day, the flooder sells', () => {
    const none = m('none');
    expect(none.sales_by_role.flooder).toBeGreaterThan(0);
    expect(none.buys_by_role.sybil).toBeGreaterThan(0); // the ring buys from itself
    expect(none.buys_by_role.wash_alt).toBeGreaterThanOrEqual(SMALL.phaseDay);
    expect(none.sales_by_role.wash_seller).toBeGreaterThanOrEqual(SMALL.phaseDay); // at least one alt buy a day before the switch
    expect(none.by_role.wash_alt).toBeLessThan(0);
    for (const role of ['forger', 'farmer', 'injector'] as const) expect(none.sales_by_role[role]).toBeGreaterThan(0);
  });

  it('every rung sees the same demand: rungs that change nothing for buyers give identical markets', () => {
    expect({ ...m('none'), injection: null }).toEqual({ ...m('schema'), injection: null });
  });

  it('a flooder earns nothing at the floor price: the fee rounds up to the whole credit', () => {
    expect(m('none').sales_by_role.flooder).toBeGreaterThan(0);
    for (const l of result.layers) expect(l.metrics.by_role.flooder).toBeLessThanOrEqual(0);
  });

  it('renders the same report and chart for the same result', () => {
    expect(renderChart(result)).toBe(renderChart(runSim(SMALL)));
    expect(renderReport(result, 'chart.svg')).toContain('| + Stake & slashing |');
    expect(renderChart(result)).toContain('not built yet');
  });
});
