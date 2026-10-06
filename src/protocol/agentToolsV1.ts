import { z } from 'zod';
import { TIMES_OF_DAY, WEATHER } from '../content/calendar';
import { NodeId, RELIC_ACTIONS, RelicId } from '../content/world';
import { BRANCH_KINDS, BranchId, RISK } from '../mission/route/events';
import { HazardClaim, Ids, Tools as V0 } from './agentTools';
import { CONFIDENCE, ERROR_CODES, INTEL_CLASSES, MISSION_PHASES, RATIONALE_CODES, UNCERTAINTY_REASONS } from './vocab';

/**
 * Player agent -> VITRUVIUS tool calls, v1 (NOR-542; seasonal spec §5).
 *
 * Same rules as v0 (tested the same way): strict objects, no agent-sent free
 * text, and the only inbound text is `oracle_text`, written by VITRUVIUS from
 * authored content. Changes from v0:
 * - Missions are routes: `look` at the current checkpoint, then `choose_branch`
 *   by server-issued branch id. The generic cautious/balanced/committed enum
 *   is gone.
 * - `set_departure` lets the agent wait for a window ("only at night").
 * - `test_relic` and the `artifact` intel class for relic facets.
 * - Listed claims carry their conditions (node, time of day, weather).
 *   PROVISIONAL: the claim taxonomy is pending the NOR-544 study.
 * Standing orders are applied by the server, never relayed by the agent.
 */

export const PROTOCOL_V1 = 'allogaia.agent-tools/1' as const;

const mission = { mission_id: Ids.mission };
const PHASES_V1 = [...MISSION_PHASES, 'checkpoint', 'travelling'] as const;

/** A hazard observed at a node, under conditions. */
const ObservedClaim = z.strictObject({
  kind: z.literal('observation'),
  node_id: NodeId,
  time_of_day: z.enum(TIMES_OF_DAY),
  weather: z.enum(WEATHER),
  claim: HazardClaim,
});
/** A relic facet: what it does, and the test that shows it. */
const ArtifactClaim = z.strictObject({
  kind: z.literal('artifact'),
  relic_id: RelicId,
  facet_property: z.string().regex(/^[a-z_]{3,40}$/),
  test: z.strictObject({ action: z.enum(RELIC_ACTIONS), node_id: NodeId, time_of_day: z.enum(TIMES_OF_DAY).optional(), weather: z.enum(WEATHER).optional() }),
});
export const ClaimV1 = z.discriminatedUnion('kind', [ObservedClaim, ArtifactClaim]);

export const ToolsV1 = {
  list_intel: { args: z.strictObject({ ...mission, intel_class: z.enum([...INTEL_CLASSES, 'artifact']).optional() }), result: V0.list_intel.result },
  buy_intel: V0.buy_intel,
  set_loadout: V0.set_loadout,

  /** Pre-departure: leave now, or wait for the next day or night window. */
  set_departure: {
    args: z.strictObject({ ...mission, depart: z.enum(['now', ...TIMES_OF_DAY]) }),
    result: z.strictObject({ depart_at_s: z.int().min(0) }),
  },

  /** At a checkpoint: where am I, under what conditions, and which ways can I go? */
  look: {
    args: z.strictObject(mission),
    result: z.strictObject({
      node_id: NodeId,
      oracle_text: z.string().max(1_000),
      time_of_day: z.enum(TIMES_OF_DAY),
      weather: z.enum(WEATHER),
      branches: z
        .array(z.strictObject({ branch_id: BranchId, kind: z.enum(BRANCH_KINDS), to: NodeId.nullable(), risk: z.enum(RISK), travel_hours: z.number().min(0).max(24) }))
        .min(1)
        .max(12),
    }),
  },

  query_environment: V0.query_environment,

  /** Advisory: the agent's pick, as codes. */
  recommend_branch: {
    args: z.strictObject({ ...mission, branch_id: BranchId, confidence: z.enum(CONFIDENCE), rationale: z.array(z.enum(RATIONALE_CODES)).min(1).max(4) }),
    result: z.strictObject({ recorded: z.literal(true) }),
  },

  /** Relays the player's single-use approval for a branch. Standing orders are applied server-side. */
  choose_branch: {
    args: z.strictObject({ ...mission, branch_id: BranchId, approval_id: Ids.approval }),
    result: z.strictObject({ next_phase: z.enum(PHASES_V1) }),
  },

  /** Test a relic this run holds, at the current node, under the current conditions. */
  test_relic: {
    args: z.strictObject({ ...mission, relic_id: RelicId, action: z.enum(RELIC_ACTIONS) }),
    result: z.strictObject({ facets: z.array(z.strictObject({ facet_id: z.string().regex(/^facet_[a-z0-9_]{2,40}$/), property: z.string().regex(/^[a-z_]{3,40}$/) })).max(8) }),
  },

  query_public_lore: V0.query_public_lore,

  raise_uncertainty: { args: z.strictObject({ ...mission, reason: z.enum(UNCERTAINTY_REASONS) }), result: V0.raise_uncertainty.result },

  /** Debrief: anything this run attested, whatever the outcome (seasonal spec §7). Publishing is reserved. */
  draft_intel_listing: {
    args: z.strictObject({ ...mission, claims: z.array(ClaimV1).min(1).max(12), ask_price: z.int().min(0).max(1_000_000), bond: z.int().min(0).max(1_000_000) }),
    result: V0.draft_intel_listing.result,
  },
} as const;

export type ToolNameV1 = keyof typeof ToolsV1;
export const TOOL_NAMES_V1 = Object.keys(ToolsV1) as ToolNameV1[];

function variants<K extends 'args' | 'result'>(key: K, extra: z.ZodRawShape) {
  return TOOL_NAMES_V1.map((tool) =>
    z.strictObject({ protocol: z.literal(PROTOCOL_V1), call_id: Ids.call, tool: z.literal(tool), ...extra, [key]: ToolsV1[tool][key] }),
  ) as unknown as [z.ZodObject, ...z.ZodObject[]];
}

export const ToolCallV1 = z.discriminatedUnion('tool', variants('args', {}));

export const ToolResultV1 = z.union([
  z.discriminatedUnion('tool', variants('result', { ok: z.literal(true) })),
  z.strictObject({
    protocol: z.literal(PROTOCOL_V1),
    call_id: Ids.call,
    tool: z.enum(TOOL_NAMES_V1 as [ToolNameV1, ...ToolNameV1[]]),
    ok: z.literal(false),
    error: z.enum(ERROR_CODES),
  }),
]);

export function parseToolCallV1(raw: unknown): { ok: true; call: z.infer<typeof ToolCallV1> } | { ok: false; error: 'invalid_schema' } {
  const r = ToolCallV1.safeParse(raw);
  return r.success ? { ok: true, call: r.data } : { ok: false, error: 'invalid_schema' };
}
