import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { RouteMissionService } from '../../src/mission/route/service';
import { readAttestation, signAttestation } from '../../src/intel/attestation';
import { generateSigningKey } from '../../src/intel/keys';
import type { MissionError } from '../../src/mission/errors';
import { Debrief } from '../../src/debrief/debrief';
import { MET, playedRun, playerKey, SEASON_ID, stack, vitruvius } from '../helpers/stack';
import { MINE, PLAYER, season, world } from '../helpers/world';

const attestedEvents = (s: ReturnType<typeof stack>) => s.broker.snapshot().seq; // the market log's length

describe('settling a resolved run', () => {
  it('attests it once and writes its graph update once, however often the host ticks', () => {
    const s = playedRun();
    expect(s.broker.attestation(MINE)).toBeNull(); // resolved inside a Gate call: only the payout ran there
    for (let i = 0; i < 4; i++) s.wait(1);
    const held = s.broker.attestation(MINE)!;
    expect(readAttestation(held.attestation, vitruvius.publicKey)).toMatchObject({ ok: true, ref: held.ref });
    expect(held).toMatchObject({ owner: PLAYER, attestation: { mission_id: MINE, tier: 'partial_success', author_key: playerKey.publicKey, dm_log_head: s.dmLog.head() } });
    expect(attestedEvents(s)).toBe(1);
    expect(s.graph.writes.size).toBe(1);
    expect(s.stashStore.read(PLAYER).filter((e) => e.type === 'credited')).toHaveLength(1);
    expect(s.errors).toEqual([]);
  });

  it('a failed step is retried on the next tick, and nothing lands twice', () => {
    const s = playedRun();
    vi.spyOn(s.broker, 'attest').mockImplementationOnce(() => {
      throw new Error('market log unavailable');
    });
    s.wait(1);
    expect(s.errors.map(([id]) => id)).toEqual([MINE]);
    vi.spyOn(s.graph, 'write').mockImplementationOnce(() => {
      throw new Error('graph outbox unavailable');
    });
    s.wait(1);
    expect(s.errors.map(([id]) => id)).toEqual([MINE, MINE]);
    expect(attestedEvents(s)).toBe(1); // attested on the second tick, before the graph failed
    s.wait(1);
    s.wait(1);
    expect(s.errors).toHaveLength(2);
    expect(attestedEvents(s)).toBe(1);
    expect(s.graph.writes.size).toBe(1);
    expect(s.stashStore.read(PLAYER).filter((e) => e.type === 'credited')).toHaveLength(1);
  });

  it('a withdrawal through the Gate is logged as answered even when the debrief fails, and settles later', () => {
    const s = stack();
    s.commission();
    vi.spyOn(s.graph, 'write').mockImplementationOnce(() => {
      throw new Error('graph outbox unavailable');
    });
    const r = s.take(MINE, 'withdraw');
    expect(r.ok).toBe(true);
    expect(s.dmLog.all().at(-1)).toMatchObject({ ok: true, call: { tool: 'choose_branch' } });
    s.wait(1); // graph fails once here
    s.wait(1);
    expect(s.graph.writes.has(MINE)).toBe(true);
  });

  it('after a restart, settles from the logs without writing anything again', () => {
    const s = playedRun();
    s.wait(1);
    const before = s.broker.snapshot();
    const debrief = new Debrief({ missions: s.routeStore, dmLog: s.dmLog, broker: s.broker, graph: s.graph, season, season_id: SEASON_ID, oracleKey: vitruvius.privateKey, authorKey: () => playerKey.publicKey });
    const svc = new RouteMissionService({ store: s.routeStore, world, season, now: () => s.clock.t, secret: 'stack-secret', onResolved: (x) => debrief.settle(x) });
    svc.tick();
    expect(s.broker.snapshot()).toEqual(before);
    expect(s.graph.writes.size).toBe(1);
  });

  it('once attested, keeps that attestation, whatever the DM log or the player\'s key do next', () => {
    const s = playedRun();
    s.wait(1);
    const first = s.broker.attestation(MINE)!;
    const text = JSON.stringify(s.debrief.report(MINE, PLAYER));
    s.call('draft_intel_listing', { mission_id: MINE, claims: [{ kind: 'observation', node_id: 'node_drift_market', time_of_day: 'day', weather: 'clear', claim: { intel_class: 'environment', hazard_code: 'sandstorm', severity: 'high' } }], ask_price: 30, bond: 0 });
    s.keys.set(PLAYER, generateSigningKey().publicKey);
    s.debrief.settle(s.svc.get(MINE));
    expect(s.broker.attestation(MINE)).toEqual(first);
    expect(JSON.stringify(s.debrief.report(MINE, PLAYER))).toBe(text);
  });

  it('waits for the player\'s packet key: retried every tick, paid out once, attested once the key is there', () => {
    const s = stack();
    s.keys.clear();
    playedRun(s);
    s.wait(1);
    s.wait(1);
    expect(s.errors.map(([, e]) => (e as MissionError).code)).toEqual(['invalid_event', 'invalid_event']);
    expect(s.broker.attestation(MINE)).toBeNull();
    s.keys.set(PLAYER, playerKey.publicKey);
    s.wait(1);
    expect(s.broker.attestation(MINE)).not.toBeNull();
    expect(s.stashStore.read(PLAYER).filter((e) => e.type === 'credited')).toHaveLength(1);
  });

  it('refuses a run the broker holds for someone else, and leaves another season\'s run alone', () => {
    const s = playedRun(stack(), MET);
    const att = signAttestation({ season_id: SEASON_ID, mission_id: MET, author_key: playerKey.publicKey, tier: 'failure', resolved_at: 0, dm_log_head: 'a'.repeat(64), facts: [] }, vitruvius.privateKey);
    s.broker.attest(att, 'player_someone');
    s.wait(1);
    expect(s.errors.map(([, e]) => (e as MissionError).code)).toEqual(['log_corrupt']);

    const other = stack();
    other.commission({ season_id: 'ssn_s02hollow' });
    other.take(MINE, 'withdraw');
    other.wait(1);
    other.wait(1);
    expect(other.errors).toEqual([]);
    expect(other.broker.attestation(MINE)).toBeNull();
    expect(other.graph.writes.size).toBe(0);
  });
});

describe('source rules', () => {
  const dir = new URL('../../src/debrief/', import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
  const src = (f: string) => readFileSync(new URL(f, dir), 'utf8');

  it('nothing reads the wall clock or a random source', () => {
    for (const f of files) expect(src(f)).not.toMatch(/Math\.random|Date\.now|new Date\(|randomUUID|randomBytes|performance\.now/);
  });

  it('the player-side listing code holds no oracle key and never imports the host side; the browser client imports neither', () => {
    expect(src('listing.ts')).not.toMatch(/from '\.\/(debrief|facts)'/);
    expect(readFileSync(new URL('../../src/main.ts', import.meta.url), 'utf8')).not.toMatch(/debrief/);
  });
});
