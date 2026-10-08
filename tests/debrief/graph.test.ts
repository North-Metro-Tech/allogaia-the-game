import { describe, expect, it } from 'vitest';
import { GRAPH_SOURCES, graphWrite, MemoryGraphWriter, MissionGraphWrite } from '../../src/debrief/graph';
import { metHazards } from '../../src/debrief/facts';
import type { AttestationT } from '../../src/intel/attestation';
import { OUTCOME_TIERS, type RouteEventT } from '../../src/mission/route/events';
import { canonical } from '../../src/protocol/canonical';
import { MET, playedRun, stack } from '../helpers/stack';
import { MINE, PLAYER, season } from '../helpers/world';

function resolved(missionId: string) {
  const s = playedRun(stack(), missionId);
  s.wait(1);
  return { s, att: s.debrief.attestation(missionId, PLAYER)!, events: s.routeStore.read(missionId) };
}
/** The same run, graded as another tier. */
const asTier = (events: RouteEventT[], tier: (typeof OUTCOME_TIERS)[number]) => events.map((e) => (e.type === 'mission_resolved' ? { ...e, tier } : e));

describe('the graph write', () => {
  it('is a summary node plus the strongest attested facts: met hazards first, then told, then the rest', () => {
    const { att, events } = resolved(MET);
    const w = graphWrite(att, events, season);
    expect(w.summary).toEqual({
      mission_id: MET,
      season_id: 'ssn_s01hollow',
      mission_def_id: 'mdef_explore_shaft_seven',
      tier: 'partial_success',
      reason: 'withdrew',
      resolved_day: 0,
      visited: ['node_drift_market', 'node_red_sand_sea'],
    });
    expect(w.facts.map((f) => [f.source, f.fact.intel_type, (f.fact.body as any).claim?.severity ?? null])).toEqual([
      ['met', 'hazard', 'moderate'],
      ['met', 'hazard', 'low'],
      ['told', 'hazard', 'high'],
    ]);
    const attested = new Set(att.facts.map((f) => canonical(f)));
    expect(w.facts.every((f) => attested.has(canonical(f.fact)))).toBe(true);
  });

  it('yields 5, 5, 3, 1 and 1 facts by tier; failure tiers keep only the worst hazard met', () => {
    const { att, events } = resolved(MET);
    const counts = OUTCOME_TIERS.map((t) => graphWrite({ ...att, tier: t } as AttestationT, asTier(events, t), season).facts.length);
    expect(counts).toEqual([5, 5, 3, 1, 1]);
    const failed = graphWrite(att, asTier(events, 'failure'), season);
    expect(failed.facts).toEqual([{ source: 'met', fact: metHazards(events)[1] }]); // the moderate sandstorm, not the low miners
    const quiet = resolved(MINE); // met nothing
    expect(graphWrite(quiet.att, asTier(quiet.events, 'critical_failure'), season).facts).toEqual([]);
  });

  it('tags every fact with how the run knew it', () => {
    const { att, events } = resolved(MINE);
    const w = graphWrite(att, asTier(events, 'success'), season);
    expect(w.facts.map((f) => f.source)).toEqual(['told', 'told', 'shown', 'shown', 'shown']);
    expect(w.facts.every((f) => GRAPH_SOURCES.includes(f.source))).toBe(true);
  });

  it('keeps only the Helios day the run resolved on, and holds only ids, enums and numbers', () => {
    const { att, events, s } = resolved(MET);
    const w = graphWrite(att, events, season);
    expect(w.summary.resolved_day).toBe(s.debrief.report(MET, PLAYER)!.resolved.helios_day);
    const text = JSON.stringify(w);
    for (const secret of [PLAYER, s.dmLog.playerRef(PLAYER), att.author_key]) expect(text).not.toContain(secret);
    const loose: string[] = [];
    const walk = (v: unknown, path: string) => {
      if (typeof v === 'string' && !/^([a-z]+_[a-z0-9_]+|[a-z]+|[a-z]+\.[a-z-]+\/\d+|allogaia\.[a-z-]+\/\d+)$/.test(v)) loose.push(`${path}=${v}`);
      if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`);
    };
    walk(w, '$');
    expect(loose).toEqual([]);
  });

  it('is strict', () => {
    const { att, events } = resolved(MET);
    const w = graphWrite(att, events, season);
    expect(MissionGraphWrite.safeParse({ ...w, note: 'x' }).success).toBe(false);
    expect(MissionGraphWrite.safeParse({ ...w, summary: { ...w.summary, player_id: PLAYER } }).success).toBe(false);
    expect(MissionGraphWrite.safeParse({ ...w, facts: Array(6).fill(w.facts[0]) }).success).toBe(false);
  });
});

describe('the port', () => {
  it('keeps the first write per mission: a later one is a replay, whatever it holds', () => {
    const { att, events } = resolved(MET);
    const port = new MemoryGraphWriter();
    const w = graphWrite(att, events, season);
    expect(port.write(w)).toEqual({ replayed: false });
    expect(port.write(w)).toEqual({ replayed: true });
    expect(port.write({ ...w, facts: [] })).toEqual({ replayed: true });
    expect(port.writes.get(MET)).toEqual(w);
    expect(() => port.write({ ...w, format: 'other' } as never)).toThrow();
  });
});
