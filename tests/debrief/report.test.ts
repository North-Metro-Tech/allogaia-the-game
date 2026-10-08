import { describe, expect, it } from 'vitest';
import { fieldReport, renderFieldReport } from '../../src/debrief/report';
import { MET, playedRun, stack } from '../helpers/stack';
import { MINE, PLAYER, season, world } from '../helpers/world';

const DRAFT = { claims: [{ kind: 'observation', node_id: 'node_drift_market', time_of_day: 'day', weather: 'clear', claim: { intel_class: 'environment', hazard_code: 'sandstorm', severity: 'high' } }], ask_price: 30, bond: 0 };

describe('the field report', () => {
  it('tells the run from its logs, as fixed plain text', () => {
    const s = playedRun();
    s.wait(1);
    expect(renderFieldReport(s.debrief.report(MINE, PLAYER)!, world)).toBe(
      [
        'FIELD REPORT: What Lies Under Shaft Seven (msn_jacerun0001)',
        'Season ssn_s01hollow. Resolved Day 0, day, clear.',
        'Outcome: PARTIAL SUCCESS (withdrew). The seed matches the commitment made at commissioning.',
        '',
        'ROUTE',
        '1. The Mystic Bazaar. Day 0, day, clear. Quiet. Strain 0.',
        '   Left: continue to The Red Sand Sea (your approval).',
        '2. The Red Sand Sea. Day 0, day, clear. Quiet. Strain 0. Took Sand glass 2.',
        '   Left: withdraw (your approval).',
        '',
        'ORACLE',
        '8 answers, 0 refused: 3 looks, 2 queries. Told:',
        '- The Mystic Bazaar, day, clear: environment/sandstorm (high)',
        '- The Red Sand Sea, day, clear: environment/sandstorm (high)',
        '',
        'YOUR AGENT',
        'Recommendations: 1. Uncertainty raised: 0.',
        '',
        'GRADE (placeholder values; nothing is settled in this build)',
        'Stake return 100% (50 of 50). Reward x0.40. Graph: summary and up to 3 facts. Agent: no consequence.',
        '',
        'CARRIED OUT',
        'Sand glass 2.',
        '',
        'INTEL',
        `9 attested claims you may list: 2 location, 1 event, 2 hazard, 4 warning. Attestation ${s.broker.attestation(MINE)!.ref.slice(0, 12)}.`,
        "This report states only what the mission log and the oracle's answers record, plus the placeholder grade table.",
        'Anything your agent writes about this run is its own account and is not checked.',
      ].join('\n'),
    );
  });

  it('shows hazards met, and holds no player id, pseudonym or oracle prose', () => {
    const s = playedRun(stack(), MET);
    s.wait(1);
    const r = s.debrief.report(MET, PLAYER)!;
    expect(r.legs.map((l) => l.met?.hazard_code ?? null)).toEqual(['wary_miners', 'sandstorm']);
    const text = renderFieldReport(r, world);
    expect(text).toContain('Met locals/wary_miners (low).');
    for (const secret of [PLAYER, s.dmLog.playerRef(PLAYER), 'converted mining complex']) expect(text).not.toContain(secret);
  });

  it('is the same whether the agent drafted before or after the run was attested', () => {
    const early = playedRun();
    early.call('draft_intel_listing', { mission_id: MINE, ...DRAFT }); // before the tick: lands before the attested head
    early.wait(1);
    const late = playedRun();
    late.wait(1);
    late.call('draft_intel_listing', { mission_id: MINE, ...DRAFT });
    const strip = (x: object) => ({ ...x, intel: { ...(x as any).intel, attestation_ref: '' } });
    expect(strip(early.debrief.report(MINE, PLAYER)!)).toEqual(strip(late.debrief.report(MINE, PLAYER)!));
    expect(late.debrief.report(MINE, PLAYER)).toEqual(late.debrief.report(MINE, PLAYER));
  });

  it('does not count another player\'s probes at the run', () => {
    const plain = playedRun();
    plain.wait(1);
    const probed = playedRun();
    const stranger = { session_id: 'ses_other', player_id: 'player_other', agent_id: 'agt_othercalder', clearance: 0, missions: new Map(), calls: new Map() };
    probed.gate.handle({ protocol: 'allogaia.agent-tools/1', call_id: 'call_probe0001', tool: 'look', args: { mission_id: MINE } }, stranger, () => ({}));
    expect(probed.dmLog.all().at(-1)).toMatchObject({ ok: false, mission_id: MINE });
    probed.wait(1);
    expect(probed.debrief.report(MINE, PLAYER)!.oracle).toEqual(plain.debrief.report(MINE, PLAYER)!.oracle);
  });

  it('warns when the revealed seed does not match the commitment', () => {
    const s = playedRun();
    s.wait(1);
    const held = s.broker.attestation(MINE)!;
    const events = s.routeStore.read(MINE).map((e) => (e.type === 'mission_resolved' ? { ...e, seed: 'e'.repeat(64) } : e));
    const r = fieldReport({ events, dm: [], attestation: held.attestation, attestation_ref: held.ref, season });
    expect(r.seed_verified).toBe(false);
    expect(renderFieldReport(r, world)).toContain('WARNING: the seed does not match the commitment made at commissioning.');
  });

  it('is for the run\'s owner only, once it is attested', () => {
    const s = playedRun();
    expect(s.debrief.report(MINE, PLAYER)).toBeNull(); // resolved, not yet ticked
    s.wait(1);
    expect(s.debrief.report(MINE, 'player_someone')).toBeNull();
    expect(s.debrief.report('msn_nosuchrun01', PLAYER)).toBeNull();
    expect(s.debrief.attestation(MINE, 'player_someone')).toBeNull();
    expect(s.debrief.draft(MINE, 'player_someone')).toBeNull();
  });
});
