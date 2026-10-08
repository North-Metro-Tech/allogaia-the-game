import { describe, expect, it } from 'vitest';
import { conditionsAt } from '../../src/content/calendar';
import { GRADES, gradeOf, metHazards, ownEntries, runFacts } from '../../src/debrief/facts';
import { GENESIS, type DmEntryT } from '../../src/dmlog/dmlog';
import { MAX_FACTS, ownRunMatch } from '../../src/intel/attestation';
import { claimFact } from '../../src/debrief/listing';
import type { MissionError } from '../../src/mission/errors';
import { GAME_HOUR_MS } from '../../src/mission/route/machine';
import { MET, playedRun, stack } from '../helpers/stack';
import { MINE, PLAYER, season } from '../helpers/world';


const code = (fn: () => unknown) => {
  try {
    fn();
    return 'ok';
  } catch (e) {
    return (e as MissionError).code;
  }
};

/** A played run's facts, straight from its logs (no tick needed). */
function factsOf(missionId: string) {
  const s = playedRun(stack(), missionId);
  const dm = ownEntries(s.dmLog.all(), missionId, s.dmLog.playerRef(PLAYER), s.dmLog.head());
  const events = s.routeStore.read(missionId);
  return { s, dm, events, facts: runFacts(events, dm, season) };
}

describe('grades', () => {
  it('are the mission spec §5 starting values', () => {
    expect(Object.fromEntries(Object.entries(GRADES).map(([t, g]) => [t, [g.stake_return_bps, g.reward_bps, g.graph_yield, g.met_only]]))).toEqual({
      critical_success: [10_000, 15_000, 5, false],
      success: [10_000, 10_000, 5, false],
      partial_success: [10_000, 4_000, 3, false],
      failure: [5_000, 0, 1, true],
      critical_failure: [2_500, 0, 1, true],
    });
  });

  it('round the stake return down', () => {
    expect(gradeOf('failure', 51).stake_returned).toBe(25);
    expect(gradeOf('critical_failure', 51).stake_returned).toBe(12);
    expect(gradeOf('success', 0).stake_returned).toBe(0);
  });
});

describe('the facts a run attests', () => {
  it('are the hazards met, at their arrival conditions and authored severity', () => {
    const { facts, events } = factsOf(MET);
    expect(metHazards(events).map((f) => f.body)).toEqual([
      { node_id: 'node_drift_market', time_of_day: 'day', weather: 'clear', claim: { intel_class: 'locals', hazard_code: 'wary_miners', severity: 'low' } },
      { node_id: 'node_red_sand_sea', time_of_day: 'day', weather: 'clear', claim: { intel_class: 'environment', hazard_code: 'sandstorm', severity: 'moderate' } },
    ]);
    expect(facts.slice(0, 2)).toEqual(metHazards(events));
  });

  it('then what the oracle reported, pinned to where and when, both bodies kept when they differ', () => {
    const { facts } = factsOf(MET);
    const sandstorms = facts.filter((f) => f.intel_type === 'hazard' && f.body.node_id === 'node_red_sand_sea').map((f) => (f.body as any).claim.severity);
    expect(sandstorms).toEqual(['moderate', 'high']); // met moderate, told high: both on record
  });

  it('then each look: the node and its exits, and a warning for arriving at each exit', () => {
    const { facts, dm } = factsOf(MINE);
    expect(facts.filter((f) => f.intel_type === 'location').map((f) => f.body)).toEqual([
      { node_id: 'node_drift_market', exits: [{ to: 'node_red_sand_sea', travel_min: 60 }] },
      { node_id: 'node_red_sand_sea', exits: [{ to: 'node_deepcore_claim', travel_min: 120 }, { to: 'node_drift_market', travel_min: 60 }, { to: 'node_magnificent_court', travel_min: 120 }] },
    ]);
    // Rated for the conditions on arrival: a two-hour leg out of the Red Sand Sea lands after dusk.
    const look = dm.filter((e) => e.call.tool === 'look').at(-1)!;
    expect(conditionsAt(season, look.at + 2 * GAME_HOUR_MS).time_of_day).toBe('night');
    expect(facts).toContainEqual({ intel_type: 'warning', body: { node_id: 'node_deepcore_claim', time_of_day: 'night', weather: 'clear', risk: 'low' } });
  });

  it('then the weather on the days the run arrived somewhere, and never a price', () => {
    const { facts } = factsOf(MINE);
    expect(facts.filter((f) => f.intel_type === 'event')).toEqual([{ intel_type: 'event', body: { helios_day: 0, weather: 'clear' } }]);
    expect(facts.some((f) => f.intel_type === 'price')).toBe(false);
  });

  it('ignore refusals, other missions, other players, other tools and anything after the head', () => {
    const s = playedRun(stack());
    const all = [...s.dmLog.all()];
    const head = s.dmLog.head();
    const own = () => runFacts(s.routeStore.read(MINE), ownEntries(all, MINE, s.dmLog.playerRef(PLAYER), head), season);
    const before = own();
    // Distinct content, placed before the head: only the filters can keep these out.
    const query = all.find((e) => e.call.tool === 'query_environment')!;
    const planted = (over: Partial<DmEntryT>, node: string) => ({ ...query, ...over, context: { ...query.context!, node_id: node } });
    all.splice(0, 0, planted({ ok: false }, 'node_refused01'), planted({ player_ref: 'f'.repeat(64) }, 'node_otherplayer'), planted({ mission_id: 'msn_other000001' }, 'node_othermission'));
    expect(own()).toEqual(before);
    // Only look and query answers are sources: a recommendation's logged result carries no facts.
    expect(runFacts(s.routeStore.read(MINE), [all.find((e) => e.call.tool === 'recommend_branch')!], season)).toEqual(runFacts(s.routeStore.read(MINE), [], season));
  });

  it('keep one run apart from another run of the same player, sharing one DM log', () => {
    const s = playedRun(stack());
    s.wait(1);
    playedRun(s, MET); // later, so its conditions and answers differ
    s.wait(1);
    const strict = s.dmLog.all().filter((e) => e.mission_id === MET && e.player_ref === s.dmLog.playerRef(PLAYER));
    const att = s.debrief.attestation(MET, PLAYER)!;
    expect(att.facts).toEqual(runFacts(s.routeStore.read(MET), strict.filter((e) => e.seq <= s.dmLog.all().find((x) => x.hash === att.dm_log_head)!.seq), season));
    expect(att.facts).not.toEqual(s.debrief.attestation(MINE, PLAYER)!.facts);
    s.call('draft_intel_listing', { mission_id: MINE, claims: [{ kind: 'observation', node_id: 'node_drift_market', time_of_day: 'day', weather: 'clear', claim: { intel_class: 'environment', hazard_code: 'sandstorm', severity: 'high' } }], ask_price: 30, bond: 0 });
    expect(s.debrief.draft(MINE, PLAYER)).not.toBeNull();
    expect(s.debrief.draft(MET, PLAYER)).toBeNull();
  });

  it('refuse a log that does not hold the head, or a logged result that does not parse', () => {
    const s = playedRun(stack());
    expect(code(() => ownEntries(s.dmLog.all(), MINE, s.dmLog.playerRef(PLAYER), 'c'.repeat(64)))).toBe('log_corrupt');
    expect(ownEntries(s.dmLog.all(), MINE, s.dmLog.playerRef(PLAYER), GENESIS)).toEqual([]);
    const look = s.dmLog.all().find((e) => e.call.tool === 'look')!;
    expect(code(() => runFacts(s.routeStore.read(MINE), [{ ...look, result: { ...(look.result as object), node_id: 'nowhere' } }], season))).toBe('log_corrupt');
  });

  it('are capped, hazards kept first', () => {
    const s = playedRun(stack(), MET);
    const query = s.dmLog.all().find((e) => e.call.tool === 'query_environment')!;
    const many = Array.from({ length: 300 }, (_, i) => ({ ...query, context: { ...query.context!, node_id: `node_n${String(i).padStart(3, '0')}` } }));
    const facts = runFacts(s.routeStore.read(MET), [...many, ...s.dmLog.all()], season);
    expect(facts).toHaveLength(MAX_FACTS);
    expect(facts.every((f) => f.intel_type === 'hazard')).toBe(true);
    expect(facts.slice(0, 2)).toEqual(metHazards(s.routeStore.read(MET)));
  });
});

describe('completeness', () => {
  it('every subject the Gate lets a run draft is attested, over seeded runs', () => {
    for (let i = 1; i <= 10; i++) {
      const id = `msn_probe${String(i).padStart(5, '0')}`;
      const s = playedRun(stack(), id);
      s.wait(1);
      const att = s.debrief.attestation(id, PLAYER)!;
      const grant = s.session.missions.get(id)!;
      const met = s.svc.get(id).met.map((m) => `${m.node}:${m.time_of_day}:${m.weather}:${m.intel_class}:${m.hazard_code}`);
      const keys = [...grant.observed, ...met];
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) {
        const [node_id, time_of_day, weather, intel_class, hazard_code] = key.split(':');
        const claim = claimFact({ kind: 'observation', node_id, time_of_day, weather, claim: { intel_class, hazard_code, severity: 'low' } } as never);
        expect(ownRunMatch(claim, att.facts)).not.toBe('unchecked');
      }
    }
  });
});
