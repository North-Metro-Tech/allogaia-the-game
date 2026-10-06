import { z } from 'zod';
import { TIMES_OF_DAY, WEATHER } from '../content/calendar';
import { MaterialId, NodeId, RecipeId } from '../content/world';
import { BRANCH_KINDS, BranchId, RISK } from '../mission/route/events';
import { HazardClaim, Ids, Tools as V0 } from './agentTools';
import { CONFIDENCE, CRAFTS_PER_PREP, ERROR_CODES, MISSION_PHASES, RATIONALE_CODES, STASH_CAP, UNCERTAINTY_REASONS } from './vocab';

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
 * - Loot and crafting (loot-and-crafting.md): `list_stash`, `craft` and
 *   `set_kit` before departure. Relics are not in the MVP surface.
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
/** Kept as a union so more claim kinds can join after the NOR-544 study. */
export const ClaimV1 = z.discriminatedUnion('kind', [ObservedClaim]);

const ItemId = z.union([MaterialId, RecipeId]);

export const ToolsV1 = {
  list_intel: V0.list_intel,
  buy_intel: V0.buy_intel,
  set_loadout: V0.set_loadout,

  /** Pre-departure: what the player's stash holds (materials and counters). */
  list_stash: {
    args: z.strictObject(mission),
    result: z.strictObject({
      items: z.array(z.strictObject({ item_id: ItemId, qty: z.int().min(1).max(STASH_CAP) })).max(64),
      units: z.int().min(0).max(STASH_CAP),
      cap: z.int().min(0),
    }),
  },

  /** Pre-departure: craft counters from stash materials, within the per-prep cap. */
  craft: {
    args: z.strictObject({ ...mission, recipe_id: RecipeId, count: z.int().min(1).max(CRAFTS_PER_PREP) }),
    result: z.strictObject({ crafted: z.int().min(1).max(CRAFTS_PER_PREP), crafts_left: z.int().min(0).max(CRAFTS_PER_PREP) }),
  },

  /** Pre-departure: which counters to pack. Kit and loot share the pack (8 + 2 x utility). */
  set_kit: {
    args: z.strictObject({ ...mission, kit: z.array(z.strictObject({ recipe_id: RecipeId, count: z.int().min(1).max(18) })).max(8) }),
    result: z.strictObject({ kit_units: z.int().min(0), pack_capacity: z.int().min(0) }),
  },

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
