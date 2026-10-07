import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LIMITS } from '../../src/authz/authorise';
import { Gate } from '../../src/authz/gate';
import { newGrant, type Session } from '../../src/authz/session';
import { canonical, DmLog, GENESIS, scheduleChainCheck, WITHHELD } from '../../src/dmlog/dmlog';
import { fsyncDir } from '../../src/mission/durable';
import { RouteEvent, type NewRouteEvent, type RouteEventT } from '../../src/mission/route/events';
import { RouteMissionService } from '../../src/mission/route/service';
import { MemoryEventStore } from '../../src/mission/store';
import { PROTOCOL, type ToolCallT } from '../../src/protocol/agentTools';
import { StashEvent, StashService, type NewStashEvent, type StashEventT } from '../../src/stash/stash';
import { FULL, oracle as routeOracle, season, world as hollow } from '../helpers/world';

// As on Windows, where a handle opened to append cannot truncate: a torn tail must be cut through another.
vi.mock('node:fs', async (importOriginal) => (await import('../helpers/fs')).appendCannotTruncate(await importOriginal()));

// The real thing, unless a test makes it fail.
vi.mock('../../src/mission/durable', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/mission/durable')>();
  return { ...actual, fsyncDir: vi.fn(actual.fsyncDir) };
});

const H = 60 * 60 * 1000;
const T0 = season.start + 30 * 60 * 1000; // daytime, clear
const M = 'msn_jacerun0001';
const JACE = 'agt_jacecalder';
const KEY = 'player-pseudonym-key';

const obs = (id: string, intel_class: string, hazard_code: string, severity = 'high') => ({ observation_id: id, claim: { intel_class, hazard_code, severity }, attested: true });

const oracle = (call: ToolCallT): unknown => {
  switch (call.tool) {
    case 'list_intel': return { listings: [{ listing_id: 'lst_cheap0001', intel_class: 'locals', claim_count: 1, price: 30, passport: { age_hours: 1, stages_since: 0, first_hand: true, own_run_match: 'match', buyer_hits: 0, buyer_misses: 0, corroboration: 0, seller_accuracy: 1, bond: 0 } }] };
    case 'buy_intel': return { packet: { packet_id: 'pkt_q8w2e4r6', season_id: 'ssn_s01hollow', first_hand: true, observed_at_s: 1, stages_since: 0, claims: [{ kind: 'observation', node_id: 'node_deepcore_claim', time_of_day: 'day', weather: 'clear', claim: { intel_class: 'locals', hazard_code: 'claim_jumpers', severity: 'moderate' } }] }, spent: 30, spend_remaining: 70 };
    case 'query_environment': return { observations: [obs('obs_a1b2c3d4', 'environment', 'sandstorm', 'moderate')], queries_remaining: 9 };
    case 'query_public_lore': return { topic_id: call.args.topic_id, oracle_text: 'Valcore holds court in a converted mining complex.', related: [] };
    default: return { parked: true };
  }
};

function world(file: string, start = T0) {
  const clock = { t: start };
  const store = new MemoryEventStore<RouteEventT, NewRouteEvent>(RouteEvent);
  const svc = new RouteMissionService({ store, world: hollow, season, now: () => clock.t, secret: 's' });
  const log = new DmLog({ file, playerKey: KEY });
  const stash = new StashService({ store: new MemoryEventStore<StashEventT, NewStashEvent>(StashEvent), world: hollow, now: () => clock.t });
  const route = routeOracle(svc, stash, () => clock.t);
  const execute = (c: ToolCallT) => (c.tool === 'look' || c.tool === 'choose_branch' ? route(c) : oracle(c));
  const gate = new Gate({
    mission: (id) => (store.read(id).length ? svc.get(id) : null),
    season,
    lore: new Map([['lore_valcorecourt', 0]]),
    now: () => clock.t,
    logDenial: () => {},
    dmLog: log,
  });
  const session: Session = { session_id: 'ses_jace', player_id: 'player_aaron', agent_id: JACE, clearance: 0, missions: new Map([[M, newGrant({ loadout_budget: 10, spend_cap: 100 })]]), calls: new Map() };
  let n = 0;
  const call = (tool: string, args: Record<string, unknown>) =>
    gate.handle({ protocol: PROTOCOL, call_id: `call_${String(++n).padStart(8, '0')}`, tool, args }, session, execute);
  const commission = () =>
    svc.commission({ mission_id: M, mission_def_id: 'mdef_explore_shaft_seven', season_id: 'ssn_s01hollow', player_id: 'player_aaron', stake: 50, loadout: FULL, depart: 'now', standing_orders: null });
  return { clock, svc, log, gate, session, call, commission };
}

const tmpFile = () => join(mkdtempSync(join(tmpdir(), 'allogaia-dmlog-')), 'dm.jsonl');

/** Prep, depart, and question the oracle at the first checkpoint (the Drift Market, by day). */
function playOneLeg(file: string) {
  const w = world(file);
  w.call('list_intel', { mission_id: M });
  w.call('buy_intel', { mission_id: M, listing_id: 'lst_cheap0001', max_price: 30 });
  w.call('query_public_lore', { topic_id: 'lore_valcorecourt' });
  w.commission();
  w.call('list_intel', { mission_id: M }); // refused: wrong phase
  for (let i = 0; i < 4; i++) w.call('query_environment', { mission_id: M, aspect: 'environment' });
  return w;
}

describe('recording', () => {
  it('logs every answer, refusals included, with the required fields', () => {
    const { log } = playOneLeg(tmpFile());
    const e = log.all();
    expect(e).toHaveLength(8);
    expect(e[3]).toMatchObject({ seq: 4, ok: false, error: 'wrong_phase', agent_id: JACE, mission_id: M, phase: 'checkpoint:1', checkpoint: 1 });
    // Where and when each answer was given: needed to check a listed claim (seasonal spec §7).
    expect(e[0]!.context).toBeNull();
    expect(e[4]!.context).toEqual({ node_id: 'node_drift_market', time_of_day: 'day', weather: 'clear' });
    for (const x of e) {
      expect(Object.keys(x)).toEqual(expect.arrayContaining(['agent_id', 'mission_id', 'phase', 'request_hash', 'response_hash', 'at', 'prev_hash', 'hash']));
    }
    expect(e[0]!.prev_hash).toBe(GENESIS);
    expect(log.head()).toBe(e.at(-1)!.hash);
  });

  it("a probe at another player's mission records nothing about that mission", () => {
    const w = world(tmpFile());
    w.commission(); // exists, but is not in this probing session's grants
    w.session.missions.delete(M);
    w.call('look', { mission_id: M });
    expect(w.log.all().at(-1)).toMatchObject({ ok: false, error: 'unknown_id', phase: 'pre_departure:0', checkpoint: 0, context: null });
  });

  it('a flooding agent cannot grow the log past the rate limit', () => {
    const w = world(tmpFile());
    w.commission();
    for (let i = 0; i < 100; i++) w.call('list_intel', { mission_id: M }); // wrong phase, over and over
    expect(w.log.all()).toHaveLength(LIMITS.callsPerPhase);
    expect(w.log.rebuildGrant('ses_jace', M, newGrant({ loadout_budget: 10, spend_cap: 100 })).calls).toEqual(w.session.missions.get(M)!.calls);
  });

  it('an oracle result that breaks the contract is not sent, but the action it took still counts and is logged', () => {
    const file = tmpFile();
    const w = world(file);
    w.call('list_intel', { mission_id: M });
    const broken = () => ({ spent: 30, debug: 'internal ledger dump' });
    const buy = { protocol: PROTOCOL, call_id: 'call_broken001', tool: 'buy_intel', args: { mission_id: M, listing_id: 'lst_cheap0001', max_price: 30 } };
    expect(() => w.gate.handle(buy, w.session, broken)).toThrow();
    expect(w.log.all().at(-1)).toMatchObject({ ok: false, error: WITHHELD, result: null });
    expect(w.session.missions.get(M)!.spent).toBe(30);
    expect(new DmLog({ file, playerKey: KEY }).rebuildGrant('ses_jace', M, newGrant({ loadout_budget: 10, spend_cap: 100 })).spent).toBe(30);
    expect(w.log.check().ok).toBe(true);
  });

  it('stores no prose and no raw player id', () => {
    const file = tmpFile();
    playOneLeg(file);
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain('Valcore holds court');
    expect(text).not.toContain('player_aaron');
    expect(text).toContain(new DmLog({ playerKey: KEY }).playerRef('player_aaron'));
  });
});

describe('tamper evidence', () => {
  const lines = (file: string) => readFileSync(file, 'utf8').trimEnd().split('\n');
  const rewrite = (file: string, ls: string[]) => writeFileSync(file, `${ls.join('\n')}\n`);

  it('the untouched chain verifies', () => {
    const file = tmpFile();
    const { log } = playOneLeg(file);
    expect(log.check()).toEqual({ ok: true, length: 8, head: log.head() });
  });

  it('editing one fact breaks the chain at that entry', () => {
    const file = tmpFile();
    const { log } = playOneLeg(file);
    const ls = lines(file);
    ls[5] = ls[5]!.replace('"severity":"moderate"', '"severity":"lethal"');
    rewrite(file, ls);
    expect(log.check()).toMatchObject({ ok: false, broken_at: 6 });
  });

  it('deleting or reordering entries is caught', () => {
    const a = tmpFile();
    const la = playOneLeg(a).log;
    const ls = lines(a);
    rewrite(a, [...ls.slice(0, 2), ...ls.slice(3)]);
    expect(la.check().ok).toBe(false);

    const b = tmpFile();
    const lb = playOneLeg(b).log;
    const ls2 = lines(b);
    rewrite(b, [ls2[1]!, ls2[0]!, ...ls2.slice(2)]);
    expect(lb.check().ok).toBe(false);
  });

  it('re-hashing an edited entry still breaks the next link', () => {
    const file = tmpFile();
    const { log } = playOneLeg(file);
    const entries = lines(file).map((l) => JSON.parse(l));
    entries[1].result.spent = 1; // lie about the price paid, then recompute that entry's own hash
    const { hash: _h, ...body } = entries[1];
    entries[1].hash = createHash('sha256').update(canonical(body)).digest('hex');
    rewrite(file, entries.map((e) => JSON.stringify(e)));
    expect(log.check()).toMatchObject({ ok: false, broken_at: 3, reason: 'prev_hash does not match' });
  });

  it('a line that is not an entry, or a file cut short, is reported rather than thrown', () => {
    const file = tmpFile();
    const { log } = playOneLeg(file);
    const ls = lines(file);
    appendFileSync(file, 'garbage\n');
    expect(log.check()).toMatchObject({ ok: false, broken_at: 9, reason: 'not a valid log entry' });
    rewrite(file, ls.slice(0, -1)); // a consistent chain, one entry short
    expect(log.check()).toMatchObject({ ok: false, broken_at: 8, reason: 'file differs from the entries written' });
  });

  it('a tampered file refuses to load; a torn final write is dropped', () => {
    const tampered = tmpFile();
    playOneLeg(tampered);
    rewrite(tampered, lines(tampered).slice(1));
    expect(() => new DmLog({ file: tampered, playerKey: KEY })).toThrow(/failed verification/);

    const torn = tmpFile();
    const head = playOneLeg(torn).log.head();
    appendFileSync(torn, '{"seq":9,"at":');
    expect(new DmLog({ file: torn, playerKey: KEY }).head()).toBe(head);
  });

  it('a reloaded log continues the same chain', () => {
    const file = tmpFile();
    const head = playOneLeg(file).log.head();
    const w = world(file, T0 + H);
    w.call('raise_uncertainty', { mission_id: M, reason: 'low_confidence' });
    expect(w.log.all().at(-1)).toMatchObject({ seq: 9, prev_hash: head });
    expect(w.log.check().ok).toBe(true);
  });

  it('loading and checking leave a torn tail in place; the next record cuts it off first', () => {
    const file = tmpFile();
    const head = playOneLeg(file).log.head();
    appendFileSync(file, '{"seq":9,"at":');
    const torn = readFileSync(file, 'utf8');
    const w = world(file, T0 + H);
    expect(w.log.check()).toEqual({ ok: true, length: 8, head });
    expect(readFileSync(file, 'utf8')).toBe(torn);
    w.call('raise_uncertainty', { mission_id: M, reason: 'low_confidence' });
    expect(w.log.check()).toMatchObject({ ok: true, length: 9 });
    expect(new DmLog({ file, playerKey: KEY }).all().at(-1)).toMatchObject({ seq: 9, prev_hash: head });
  });

  it('an unterminated tail is reported unless it is the torn write found on load', () => {
    const file = tmpFile();
    const { log } = playOneLeg(file);
    appendFileSync(file, '{"seq":9,"at":'); // after this log's own writes: not a crash it saw
    expect(log.check()).toMatchObject({ ok: false, broken_at: 9, reason: expect.stringMatching(/unterminated/) });
    const fresh = new DmLog({ file, playerKey: KEY }); // loads it as a crash's torn write
    expect(fresh.check()).toEqual({ ok: true, length: 8, head: log.head() });
    appendFileSync(file, '1'); // grown since
    expect(fresh.check()).toMatchObject({ ok: false, broken_at: 9, reason: expect.stringMatching(/unterminated/) });
  });
});

describe('one writer', () => {
  const uncertain = { mission_id: M, reason: 'low_confidence' };

  it('two logs on one file cannot fork the chain: once the second has recorded, the first refuses', () => {
    const file = tmpFile();
    const first = playOneLeg(file);
    const second = world(file, T0 + H);
    second.call('raise_uncertainty', uncertain);
    expect(() => first.call('raise_uncertainty', uncertain)).toThrow(/another writer/);
    expect(first.log.all()).toHaveLength(8); // nothing recorded
    expect(second.log.check()).toMatchObject({ ok: true, length: 9 });
    expect(new DmLog({ file, playerKey: KEY }).check()).toMatchObject({ ok: true, length: 9, head: second.log.head() });
  });

  it('a log locked by another live process loads and checks, but will not record', () => {
    const file = tmpFile();
    const head = playOneLeg(file).log.head();
    const other = join(mkdtempSync(join(tmpdir(), 'allogaia-dmlog-')), 'dm.jsonl');
    copyFileSync(file, other);
    writeFileSync(`${other}.lock`, String(process.ppid)); // our parent: alive, and not us
    const w = world(other, T0 + H);
    expect(w.log.head()).toBe(head);
    expect(w.log.check()).toMatchObject({ ok: true, length: 8 });
    expect(() => w.call('raise_uncertainty', uncertain)).toThrow(`held by live process ${process.ppid}`);
    expect(readFileSync(other, 'utf8')).toBe(readFileSync(file, 'utf8'));
  });

  it('two logs that loaded the same torn tail: once the first has cut it and recorded, the second refuses, even when the sizes match', () => {
    const file = tmpFile();
    playOneLeg(file);
    // How long the first's line will be, found on a copy: the torn tail is made just as long.
    const probe = join(mkdtempSync(join(tmpdir(), 'allogaia-dmlog-')), 'dm.jsonl');
    copyFileSync(file, probe);
    world(probe, T0 + H).call('raise_uncertainty', uncertain);
    const length = readFileSync(probe).length - readFileSync(file).length;
    appendFileSync(file, '{"seq":9,"at":'.padEnd(length, '0'));
    const size = readFileSync(file).length;
    const first = world(file, T0 + H);
    const second = world(file, T0 + H);
    first.call('raise_uncertainty', uncertain);
    const written = readFileSync(file);
    expect(written.length).toBe(size); // the size check alone would take the first's line for the torn tail
    expect(() => second.call('raise_uncertainty', uncertain)).toThrow(/another writer/);
    expect(second.log.all()).toHaveLength(8);
    expect(readFileSync(file)).toEqual(written); // the first's line is not cut off
    expect(new DmLog({ file, playerKey: KEY }).check()).toMatchObject({ ok: true, length: 9, head: first.log.head() });
  });
});

describe('a failed write', () => {
  it('a directory fsync that fails on the first record writes nothing, so the retry does not fork the chain', () => {
    const file = tmpFile();
    const w = world(file);
    const lore = { topic_id: 'lore_valcorecourt' };
    vi.mocked(fsyncDir).mockClear().mockImplementationOnce(() => {
      throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
    });
    expect(() => w.call('query_public_lore', lore)).toThrow(/EMFILE/);
    expect(w.log.all()).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe('');
    w.call('query_public_lore', lore);
    w.call('query_public_lore', lore);
    // Tried again while the file was still empty; not once it held a line.
    expect(vi.mocked(fsyncDir).mock.calls).toEqual([[dirname(file)], [dirname(file)]]);
    expect(w.log.all()).toMatchObject([{ seq: 1, prev_hash: GENESIS }, { seq: 2 }]);
    expect(w.log.check()).toMatchObject({ ok: true, length: 2 });
    expect(new DmLog({ file, playerKey: KEY }).head()).toBe(w.log.head());
  });
});

describe('query: did agent X receive fact F on mission M?', () => {
  it('returns the evidence when it did, and nothing when it did not', () => {
    const { log } = playOneLeg(tmpFile());
    expect(log.received(JACE, M, { intel_class: 'environment', hazard_code: 'sandstorm' })).toHaveLength(4);
    expect(log.received(JACE, M, { intel_class: 'environment', hazard_code: 'sandstorm', severity: 'lethal' })).toEqual([]);
    expect(log.received(JACE, M, { intel_class: 'environment', hazard_code: 'sandstorm', node_id: 'node_drift_market', time_of_day: 'day' })).toHaveLength(4);
    expect(log.received(JACE, M, { intel_class: 'environment', hazard_code: 'sandstorm', node_id: 'node_drift_market', time_of_day: 'night' })).toEqual([]);
    expect(log.received(JACE, M, { intel_class: 'environment', hazard_code: 'sandstorm', node_id: 'node_shaft_seven' })).toEqual([]);
    expect(log.received(JACE, M, { observation_id: 'obs_a1b2c3d4' })[0]!.seq).toBe(5);
    expect(log.received(JACE, 'msn_otherrun001', { intel_class: 'environment', hazard_code: 'sandstorm' })).toEqual([]);
    expect(log.received('agt_someoneelse', M, { intel_class: 'environment', hazard_code: 'sandstorm' })).toEqual([]);
  });

  it('intel bought from a player is testimony, not a fact the oracle gave', () => {
    const { log } = playOneLeg(tmpFile());
    expect(log.received(JACE, M, { intel_class: 'locals', hazard_code: 'claim_jumpers' })).toEqual([]);
  });
});

describe('caps survive a restart', () => {
  it('rebuilds spend, queries and issued ids from the log', () => {
    const file = tmpFile();
    const before = playOneLeg(file);
    const rebuilt = new DmLog({ file, playerKey: KEY }).rebuildGrant('ses_jace', M, newGrant({ loadout_budget: 10, spend_cap: 100 }));
    const live = before.session.missions.get(M)!;
    expect(rebuilt.spent).toBe(30);
    expect(rebuilt.queries.get(1)).toBe(4);
    expect(rebuilt.calls).toEqual(live.calls);
    expect([...rebuilt.listings.keys()]).toEqual(['lst_cheap0001']);
    expect([...rebuilt.observed]).toEqual(['node_drift_market:day:clear:environment:sandstorm']);
  });

  it('rebuilds spent approvals before the player\'s approvals are loaded back', () => {
    const file = tmpFile();
    const a = world(file);
    a.commission();
    const look = a.call('look', { mission_id: M }) as { result: { branches: { branch_id: string; kind: string }[] } };
    const go = look.result.branches.find((b) => b.kind === 'continue')!.branch_id;
    a.session.missions.get(M)!.approvals.set('apr_aaaa0001', { branch_id: go, expires_at: T0 + H });
    expect(a.call('choose_branch', { mission_id: M, branch_id: go, approval_id: 'apr_aaaa0001' }).ok).toBe(true);

    const rebuilt = new DmLog({ file, playerKey: KEY }).rebuildGrant('ses_jace', M, newGrant({ loadout_budget: 10, spend_cap: 100 }));
    expect(rebuilt.approvals.size).toBe(0);
    expect(rebuilt.usedApprovals).toEqual(new Set(['apr_aaaa0001']));
  });

  it('a restarted server still refuses the 11th query at the checkpoint', () => {
    const file = tmpFile();
    const a = playOneLeg(file);
    for (let i = 0; i < 6; i++) a.call('query_environment', { mission_id: M, aspect: 'locals' });

    const b = world(file);
    b.commission(); // same mission log, same timing
    b.session.missions.set(M, b.log.rebuildGrant('ses_jace', M, newGrant({ loadout_budget: 10, spend_cap: 100 })));
    const r = b.call('query_environment', { mission_id: M, aspect: 'locals' });
    expect(r).toMatchObject({ ok: false, error: 'query_limit_reached' });
  });
});

describe('scheduled check', () => {
  it('raises an alarm on the first check after the file is tampered with', () => {
    vi.useFakeTimers();
    try {
      const file = tmpFile();
      const { log } = playOneLeg(file);
      const alarms: unknown[] = [];
      const stop = scheduleChainCheck(log, 60_000, (v) => alarms.push(v));
      vi.advanceTimersByTime(60_000);
      expect(alarms).toEqual([]);
      writeFileSync(file, readFileSync(file, 'utf8').replace('"spent":30', '"spent":3'));
      vi.advanceTimersByTime(60_000);
      expect(alarms).toEqual([expect.objectContaining({ ok: false, broken_at: 2 })]);
      appendFileSync(file, 'not json\n'); // must raise the alarm, not throw out of the timer
      vi.advanceTimersByTime(60_000);
      expect(alarms).toHaveLength(2);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
