import { z } from 'zod';
import { heliosDay, type Season } from '../content/calendar';
import { NodeId } from '../content/world';
import type { AttestationT } from '../intel/attestation';
import { Fact, type FactT } from '../intel/packet';
import { MissionDefId, OUTCOME_TIERS, RESOLUTION_REASONS, type RouteEventT } from '../mission/route/events';
import { canonical } from '../protocol/canonical';
import { Ids } from '../protocol/ids';
import { GRADES, metHazards } from './facts';

/**
 * The mission's one write to CLARR-E's season ledger (NOR-514; mvp-scope: one
 * season-ledger write per mission). It reaches Neo4j only if it is canonised
 * at season end (ADR-CG-021, ADR-CG-022). A summary node plus up to five semantic facts, chosen
 * from what the oracle attested for the run, never invented. Ids, enums and
 * integers only: no prose, no player id, nothing a buyer could join to a seller.
 *
 * CLARR-E (NOR-496) implements `GraphWriter` as the season-ledger file log; until
 * then `MemoryGraphWriter` stands in for tests and the sim. This file is the
 * contract between the two.
 */

export const GRAPH_WRITE_FORMAT = 'allogaia.mission-graph-write/0' as const;
/** How the run knows a fact: met it, was told it (query_environment), was shown it (look), or lived through it. */
export const GRAPH_SOURCES = ['met', 'told', 'shown', 'lived'] as const;

export const GraphFact = z.strictObject({ source: z.enum(GRAPH_SOURCES), fact: Fact });

export const MissionGraphWrite = z.strictObject({
  format: z.literal(GRAPH_WRITE_FORMAT),
  summary: z.strictObject({
    /** One write per mission: the idempotency key. */
    mission_id: Ids.mission,
    season_id: Ids.season,
    mission_def_id: MissionDefId,
    tier: z.enum(OUTCOME_TIERS),
    reason: z.enum(RESOLUTION_REASONS),
    /** The Helios day of the season it resolved on: an exact time would tie the run to its listings. */
    resolved_day: z.int(),
    /** Nodes the run arrived at, in first-visit order. */
    visited: z.array(NodeId).min(1).max(256),
  }),
  facts: z.array(GraphFact).max(5),
});
export type MissionGraphWriteT = z.infer<typeof MissionGraphWrite>;

/**
 * The port CLARR-E implements. `write` re-validates, is durable when it returns, and keeps the
 * first write per mission: a later write for the same mission is a replay, whatever it holds, so a
 * change to the placeholder grade table can never wedge old runs. A storage failure throws.
 */
export interface GraphWriter {
  write(w: MissionGraphWriteT): { replayed: boolean };
}

export class MemoryGraphWriter implements GraphWriter {
  readonly writes = new Map<string, MissionGraphWriteT>();

  write(w: MissionGraphWriteT): { replayed: boolean } {
    const parsed = MissionGraphWrite.parse(w);
    if (this.writes.has(parsed.summary.mission_id)) return { replayed: true };
    this.writes.set(parsed.summary.mission_id, parsed);
    return { replayed: false };
  }
}

const SEVERITY_RANK = { none: 0, low: 1, moderate: 2, high: 3, lethal: 4 } as const;
const severity = (f: FactT) => (f.intel_type === 'hazard' ? SEVERITY_RANK[f.body.claim.severity] : 0);

/**
 * The graph write for a resolved run, from its held attestation and mission log. Facts: the
 * hazards it met, then those it was told of, each strongest first; then everything else in
 * attestation order (a hazard of severity none ranks with the rest: it is not a hazard to warn of).
 * As many as the tier yields; failure tiers keep only the worst hazard met above none, their one
 * "attested negative fact" (mission spec §5). Pure: a retry builds the same write.
 */
export function graphWrite(att: AttestationT, events: readonly RouteEventT[], season: Season): MissionGraphWriteT {
  const first = events[0];
  const last = events.at(-1);
  if (first?.type !== 'mission_commissioned' || last?.type !== 'mission_resolved') throw new Error('graphWrite: not a resolved mission log');
  const met = new Set(metHazards(events).map((f) => canonical(f)));
  const source = (f: FactT): (typeof GRAPH_SOURCES)[number] =>
    f.intel_type === 'hazard' ? (met.has(canonical(f)) ? 'met' : 'told') : f.intel_type === 'event' ? 'lived' : 'shown';

  const ranked = att.facts.map((fact, i) => ({ fact, i, src: source(fact) }));
  const hazard = (src: 'met' | 'told') =>
    ranked.filter((x) => x.src === src && severity(x.fact) > 0).sort((a, b) => severity(b.fact) - severity(a.fact) || a.i - b.i);
  const grade = GRADES[last.tier];
  const order = grade.met_only ? hazard('met') : [...hazard('met'), ...hazard('told'), ...ranked.filter((x) => !(x.fact.intel_type === 'hazard' && severity(x.fact) > 0))];

  const visited: string[] = [];
  for (const e of events) if (e.type === 'arrived' && !visited.includes(e.node)) visited.push(e.node);
  return MissionGraphWrite.parse({
    format: GRAPH_WRITE_FORMAT,
    summary: {
      mission_id: first.mission_id,
      season_id: first.season_id,
      mission_def_id: first.mission_def_id,
      tier: last.tier,
      reason: last.reason,
      resolved_day: heliosDay(season, last.at),
      visited,
    },
    facts: order.slice(0, grade.graph_yield).map((x) => ({ source: x.src, fact: x.fact })),
  });
}
