import { conditionsAt, type Season, type TimeOfDay, type Weather } from '../content/calendar';
import type { WorldT } from '../content/world';
import type { DmEntryT } from '../dmlog/dmlog';
import { MAX_FACTS, type AttestationT } from '../intel/attestation';
import { INTEL_TYPES, type FactT, type IntelType } from '../intel/packet';
import type { BranchT, OutcomeTier, RouteEventT } from '../mission/route/events';
import { commit } from '../mission/resolver';
import { canonical } from '../protocol/canonical';
import { gradeOf, metHazards } from './facts';

/**
 * The field report (NOR-514; mvp-scope: "a field report in plain text"). Built
 * on demand from logs that are already durable: the mission log, the oracle's
 * answers to the run's owner (the DM response log) and the held attestation.
 * Nothing in it is prose an agent or player wrote; the text is a fixed
 * template over authored names, enums and numbers. An agent may retell it in
 * character on the client (ADR-CG-020); that retelling is never stored or checked.
 */

type Hazard = { intel_class: string; hazard_code: string; severity: string };
type Where = { helios_day: number; time_of_day: TimeOfDay; weather: Weather };

export interface FieldReport {
  mission_id: string;
  season_id: string;
  mission_def_id: string;
  tier: OutcomeTier;
  reason: string;
  resolved: Where;
  /** The roll's seed matches the hash committed at commissioning. */
  seed_verified: boolean;
  legs: (Where & {
    node_id: string;
    met: Hazard | null;
    counter_used: string | null;
    strain: number;
    loot: Record<string, number>;
    left_behind: number;
    left: { kind: BranchT['kind']; to: string | null; authority: 'player_approval' | 'standing_order' | 'hold_expired' } | null;
  })[];
  /** The oracle's answers to the owner on this mission, up to the attested head, debrief phase excluded. */
  oracle: { answered: number; refused: number; looks: number; queries: number; told: (Hazard & { node_id: string; time_of_day: TimeOfDay; weather: Weather })[] };
  agent: { recommendations: number; uncertainty: number };
  grade: ReturnType<typeof gradeOf>;
  carried_out: { loot: Record<string, number>; kit_returned: Record<string, number> };
  intel: { attestation_ref: string; by_type: Record<IntelType, number>; capped: boolean };
}

export interface ReportInput {
  events: readonly RouteEventT[];
  /** `ownEntries(...)` up to the attestation's head. Debrief-phase entries are left out here, so a draft never changes the report. */
  dm: readonly DmEntryT[];
  attestation: AttestationT;
  attestation_ref: string;
  season: Season;
}

export function fieldReport(i: ReportInput): FieldReport {
  const first = i.events[0];
  const last = i.events.at(-1);
  if (first?.type !== 'mission_commissioned' || last?.type !== 'mission_resolved') throw new Error('fieldReport: not a resolved mission log');

  const legs: FieldReport['legs'] = [];
  let offered: BranchT[] = [];
  for (const e of i.events) {
    if (e.type === 'arrived') {
      const { helios_day, time_of_day, weather } = e.conditions;
      const met = e.encounter ? { intel_class: e.encounter.intel_class, hazard_code: e.encounter.hazard_code, severity: e.encounter.severity } : null;
      legs.push({ node_id: e.node, helios_day, time_of_day, weather, met, counter_used: e.counter_used, strain: e.strain, loot: e.loot, left_behind: e.left_behind, left: null });
    } else if (e.type === 'checkpoint_opened') {
      offered = e.branches;
    } else if (e.type === 'branch_taken' && legs.length) {
      const b = offered.find((x) => x.branch_id === e.branch_id);
      legs.at(-1)!.left = { kind: b?.kind ?? 'withdraw', to: b?.to ?? null, authority: e.authority.kind };
    }
  }

  const dm = i.dm.filter((e) => !e.phase.startsWith('debrief'));
  const ok = (tool: string) => dm.filter((e) => e.ok && e.call.tool === tool).length;
  const met = new Set(metHazards(i.events).map((f) => canonical(f)));
  const told = i.attestation.facts.flatMap((f: FactT) =>
    f.intel_type === 'hazard' && !met.has(canonical(f)) ? [{ node_id: f.body.node_id, time_of_day: f.body.time_of_day, weather: f.body.weather, ...f.body.claim }] : [],
  );
  const by_type = Object.fromEntries(INTEL_TYPES.map((t) => [t, i.attestation.facts.filter((f) => f.intel_type === t).length])) as Record<IntelType, number>;
  const c = conditionsAt(i.season, last.at);

  return {
    mission_id: first.mission_id,
    season_id: first.season_id,
    mission_def_id: first.mission_def_id,
    tier: last.tier,
    reason: last.reason,
    resolved: { helios_day: c.helios_day, time_of_day: c.time_of_day, weather: c.weather },
    seed_verified: commit(last.seed) === first.seed_commit,
    legs,
    oracle: { answered: dm.filter((e) => e.ok).length, refused: dm.filter((e) => !e.ok).length, looks: ok('look'), queries: ok('query_environment'), told },
    agent: { recommendations: ok('recommend_branch'), uncertainty: ok('raise_uncertainty') },
    grade: gradeOf(last.tier, first.stake),
    carried_out: { loot: last.loot, kit_returned: last.kit_returned },
    intel: { attestation_ref: i.attestation_ref, by_type, capped: i.attestation.facts.length === MAX_FACTS },
  };
}

const CONSEQUENCE = { reputation_up: 'reputation up', none: 'no consequence', short_cooldown: 'a short cooldown', compromised: 'Compromised for a while' } as const;
const AUTHORITY = { player_approval: 'your approval', standing_order: 'standing orders', hold_expired: 'hold expired' } as const;

/** The report as plain text: a fixed template, deterministic, no dates or locale. */
export function renderFieldReport(r: FieldReport, world: WorldT): string {
  const node = (id: string | null) => (id === null ? '' : (world.nodes.find((n) => n.id === id)?.name ?? id));
  const item = (id: string) => world.materials.find((m) => m.id === id)?.name ?? world.recipes.find((x) => x.id === id)?.name ?? id;
  const items = (x: Record<string, number>) => Object.entries(x).map(([id, n]) => `${item(id)} ${n}`).join(', ');
  const when = (w: Where) => `Day ${w.helios_day}, ${w.time_of_day}, ${w.weather === 'solar_storm' ? 'solar storm' : 'clear'}`;
  const hazard = (h: Hazard) => `${h.intel_class}/${h.hazard_code} (${h.severity})`;
  const g = r.grade;

  const lines = [
    `FIELD REPORT: ${world.missions.find((m) => m.id === r.mission_def_id)?.name ?? r.mission_def_id} (${r.mission_id})`,
    `Season ${r.season_id}. Resolved ${when(r.resolved)}.`,
    `Outcome: ${r.tier.replace(/_/g, ' ').toUpperCase()} (${r.reason.replace(/_/g, ' ')}). ${r.seed_verified ? 'The seed matches the commitment made at commissioning.' : 'WARNING: the seed does not match the commitment made at commissioning.'}`,
    '',
    'ROUTE',
    ...r.legs.flatMap((l, n) => {
      const parts = [`${n + 1}. ${node(l.node_id)}. ${when(l)}.`, l.met ? `Met ${hazard(l.met)}${l.counter_used ? `, countered with ${item(l.counter_used)}` : ''}.` : 'Quiet.', `Strain ${l.strain}.`];
      if (Object.keys(l.loot).length) parts.push(`Took ${items(l.loot)}.`);
      if (l.left_behind) parts.push(`Left ${l.left_behind} behind (pack full).`);
      const out = [parts.join(' ')];
      if (l.left) out.push(`   Left: ${l.left.kind}${l.left.to ? ` to ${node(l.left.to)}` : ''} (${AUTHORITY[l.left.authority]}).`);
      return out;
    }),
    '',
    'ORACLE',
    `${r.oracle.answered} answers, ${r.oracle.refused} refused: ${r.oracle.looks} looks, ${r.oracle.queries} queries.${r.oracle.told.length ? ' Told:' : ''}`,
    ...r.oracle.told.map((t) => `- ${node(t.node_id)}, ${t.time_of_day}, ${t.weather === 'solar_storm' ? 'solar storm' : 'clear'}: ${hazard(t)}`),
    '',
    'YOUR AGENT',
    `Recommendations: ${r.agent.recommendations}. Uncertainty raised: ${r.agent.uncertainty}.`,
    '',
    'GRADE (placeholder values; nothing is settled in this build)',
    `Stake return ${g.stake_return_bps / 100}% (${g.stake_returned} of ${g.stake}). Reward x${(g.reward_bps / 10_000).toFixed(2)}. Graph: summary and up to ${g.graph_yield} facts. Agent: ${CONSEQUENCE[g.consequence]}.`,
    '',
    'CARRIED OUT',
    `${Object.keys(r.carried_out.loot).length ? `${items(r.carried_out.loot)}.` : 'Nothing.'}${Object.keys(r.carried_out.kit_returned).length ? ` Unused: ${items(r.carried_out.kit_returned)}.` : ''}`,
    '',
    'INTEL',
    `${INTEL_TYPES.reduce((a, t) => a + r.intel.by_type[t], 0)} attested claims you may list: ${INTEL_TYPES.filter((t) => r.intel.by_type[t]).map((t) => `${r.intel.by_type[t]} ${t}`).join(', ') || 'none'}.${r.intel.capped ? ' (Capped: some were left out.)' : ''} Attestation ${r.intel.attestation_ref.slice(0, 12)}.`,
    'This report states only what the mission log and the oracle\'s answers record, plus the placeholder grade table.',
    'Anything your agent writes about this run is its own account and is not checked.',
  ];
  return lines.join('\n');
}
