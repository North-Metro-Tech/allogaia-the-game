import { conditionsAt, HELIOS_DAYS_PER_YEAR, type Season } from '../content/calendar';
import { GENESIS, type DmEntryT } from '../dmlog/dmlog';
import { MAX_FACTS } from '../intel/attestation';
import { Fact, type FactT } from '../intel/packet';
import { MissionError } from '../mission/errors';
import type { OutcomeTier, RouteEventT } from '../mission/route/events';
import { GAME_HOUR_MS } from '../mission/route/machine';
import { Tools } from '../protocol/agentTools';
import { canonical } from '../protocol/canonical';

/**
 * What a resolved run attested (NOR-514): the facts VITRUVIUS signs, read from
 * the run's own mission log and the oracle's answers to its owner (the DM
 * response log, NOR-499). Exactly what the oracle told or showed the run, or
 * what the run met; never anything an agent sent. Pure, no clock.
 */

/** Mission spec §5 starting values, as integers. PLACEHOLDER (NOR-520). Nothing is paid from this yet (NOR-507). */
export interface Grade {
  stake_return_bps: number;
  reward_bps: number;
  /** Most semantic facts the graph write carries. */
  graph_yield: number;
  /** Failure tiers write at most one fact: the worst hazard the run met. */
  met_only: boolean;
  consequence: 'reputation_up' | 'none' | 'short_cooldown' | 'compromised';
}

export const GRADES: Readonly<Record<OutcomeTier, Grade>> = {
  critical_success: { stake_return_bps: 10_000, reward_bps: 15_000, graph_yield: 5, met_only: false, consequence: 'reputation_up' },
  success: { stake_return_bps: 10_000, reward_bps: 10_000, graph_yield: 5, met_only: false, consequence: 'reputation_up' },
  partial_success: { stake_return_bps: 10_000, reward_bps: 4_000, graph_yield: 3, met_only: false, consequence: 'none' },
  failure: { stake_return_bps: 5_000, reward_bps: 0, graph_yield: 1, met_only: true, consequence: 'short_cooldown' },
  critical_failure: { stake_return_bps: 2_500, reward_bps: 0, graph_yield: 1, met_only: true, consequence: 'compromised' },
};

export function gradeOf(tier: OutcomeTier, stake: number) {
  const g = GRADES[tier];
  return { ...g, tier, stake, stake_returned: Math.floor((stake * g.stake_return_bps) / 10_000) };
}

/**
 * The DM entries that may speak for a run: the log up to `head`, answered to the run's owner
 * on this mission. A head the log does not hold means the log is not the one that was attested.
 */
export function ownEntries(all: readonly DmEntryT[], missionId: string, playerRef: string, head: string): DmEntryT[] {
  const n = head === GENESIS ? 0 : all.findIndex((e) => e.hash === head) + 1;
  if (n === 0 && head !== GENESIS) throw new MissionError('log_corrupt', `DM log does not hold head ${head}`);
  return all.slice(0, n).filter((e) => e.mission_id === missionId && e.player_ref === playerRef);
}

/** Hazards the run met, where and under the conditions it met them, at their authored severity. */
export function metHazards(events: readonly RouteEventT[]): FactT[] {
  return events.flatMap((e) =>
    e.type === 'arrived' && e.encounter
      ? [{ intel_type: 'hazard', body: { node_id: e.node, time_of_day: e.conditions.time_of_day, weather: e.conditions.weather, claim: { intel_class: e.encounter.intel_class, hazard_code: e.encounter.hazard_code, severity: e.encounter.severity } } } as FactT]
      : [],
  );
}

const LookResult = Tools.look.result.omit({ oracle_text: true });
const QueryResult = Tools.query_environment.result;

function reparse<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } }, e: DmEntryT): T {
  const r = schema.safeParse(e.result);
  if (!r.success) throw new MissionError('log_corrupt', `DM entry ${e.seq}: its logged ${e.call.tool} result does not parse`);
  return r.data;
}

/**
 * The run's attested facts, in this order: hazards met, hazards the oracle reported, locations
 * and warnings `look` showed, and the weather on the days the run arrived somewhere. Deduped
 * (the same subject with different bodies is kept: both were told) and capped, hazards last to go.
 * `dm` must be `ownEntries(...)`; refusals, other tools and anything an agent sent never count.
 */
export function runFacts(events: readonly RouteEventT[], dm: readonly DmEntryT[], season: Season): FactT[] {
  const told: unknown[] = [];
  const shown: unknown[] = [];
  const warnings: unknown[] = [];
  for (const e of dm) {
    if (!e.ok) continue;
    if (e.call.tool === 'query_environment' && e.context) {
      const { node_id, time_of_day, weather } = e.context;
      for (const o of reparse(QueryResult, e).observations) told.push({ intel_type: 'hazard', body: { node_id, time_of_day, weather, claim: o.claim } });
    } else if (e.call.tool === 'look') {
      const r = reparse(LookResult, e);
      const exits = new Map<string, number>();
      for (const b of r.branches) if (b.to !== null && b.to !== r.node_id && !exits.has(b.to)) exits.set(b.to, Math.round(b.travel_hours * 60));
      if (exits.size) shown.push({ intel_type: 'location', body: { node_id: r.node_id, exits: [...exits].sort(([a], [b]) => (a < b ? -1 : 1)).map(([to, travel_min]) => ({ to, travel_min })) } });
      // The band look gave is for arriving then: travel_hours * GAME_HOUR_MS recovers the integer travel time.
      for (const b of r.branches) {
        if (b.to === null) continue;
        const c = conditionsAt(season, e.at + Math.round(b.travel_hours * GAME_HOUR_MS));
        warnings.push({ intel_type: 'warning', body: { node_id: b.to, time_of_day: c.time_of_day, weather: c.weather, risk: b.risk } });
      }
    }
  }
  const lived = events.flatMap((e) =>
    e.type === 'arrived' && e.conditions.helios_day >= 0 && e.conditions.helios_day < HELIOS_DAYS_PER_YEAR
      ? [{ intel_type: 'event', body: { helios_day: e.conditions.helios_day, weather: e.conditions.weather } }]
      : [],
  );
  const seen = new Set<string>();
  const facts: FactT[] = [];
  for (const raw of [...metHazards(events), ...told, ...shown, ...warnings, ...lived]) {
    const f = Fact.parse(raw);
    const key = canonical(f);
    if (seen.has(key)) continue;
    seen.add(key);
    facts.push(f);
  }
  return facts.slice(0, MAX_FACTS);
}
