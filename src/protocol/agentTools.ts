import { z } from 'zod';
import { TIMES_OF_DAY, WEATHER } from '../content/calendar';
import { MaterialId, MAX_EXITS, NodeId, RecipeId } from '../content/world';
import { BRANCH_KINDS, BranchId, RISK } from '../mission/route/events';
import { Ids } from './ids';
import {
  CONFIDENCE,
  CRAFTS_PER_PREP,
  ERROR_CODES,
  HAZARD_CODES,
  INTEL_CLASSES,
  LOADOUT_AXES,
  LOADOUT_AXIS_MAX,
  MISSION_PHASES,
  OWN_RUN_MATCH,
  RATIONALE_CODES,
  SEVERITIES,
  STASH_CAP,
  UNCERTAINTY_REASONS,
  type IntelClass,
} from './vocab';

/**
 * Player agent -> VITRUVIUS tool-call contract (NOR-497, NOR-542, ADR-CG-013).
 * Version 1: missions are routes through an authored world (seasonal spec §5).
 * v0 (fixed decision points with generic options) is retired.
 *
 * Rules this file enforces (tested):
 * - No agent-sent string is free text. Every string is an enum, a literal
 *   or a server-issued id with a fixed pattern.
 * - Objects are strict: unknown keys are rejected, not dropped.
 * - The only inbound text is `oracle_text`, written by VITRUVIUS from
 *   authored content.
 * - The schema checks shape only. Entitlement (does this mission, listing,
 *   branch or approval exist and belong to this session?), caps and budgets
 *   are checked by the authorisation layer (NOR-498) against session state.
 * - Standing orders are applied by the server, never relayed by the agent.
 */

export const PROTOCOL = 'allogaia.agent-tools/1' as const;
export { Ids };

const count = (max: number) => z.int().min(0).max(max);
const credits = z.int().min(0).max(1_000_000);

// ---------------------------------------------------------------- shared

const claimOf = <C extends IntelClass>(c: C) =>
  z.strictObject({ intel_class: z.literal(c), hazard_code: z.enum(HAZARD_CODES[c]), severity: z.enum(SEVERITIES) });

/** A typed hazard claim. Discriminated by class so a code can only appear under its own class. */
export const HazardClaim = z.discriminatedUnion('intel_class', [
  claimOf('environment'),
  claimOf('fauna_flora'),
  claimOf('locals'),
  claimOf('psychic_void'),
  claimOf('route_access'),
]);

const IntelClassEnum = z.enum(INTEL_CLASSES);

export const Loadout = z.strictObject(
  Object.fromEntries(LOADOUT_AXES.map((a) => [a, count(LOADOUT_AXIS_MAX)])) as Record<(typeof LOADOUT_AXES)[number], z.ZodInt>,
);

/** ADR-CG-016 trust passport. Numbers and flags only. */
export const Passport = z.strictObject({
  age_hours: count(100_000),
  stages_since: count(1_000),
  first_hand: z.boolean(),
  own_run_match: z.enum(OWN_RUN_MATCH),
  buyer_hits: count(1_000_000),
  buyer_misses: count(1_000_000),
  corroboration: count(1_000_000),
  seller_accuracy: z.number().min(0).max(1),
  bond: credits,
});

export const Observation = z.strictObject({
  observation_id: Ids.observation,
  claim: HazardClaim,
  attested: z.literal(true),
});

/**
 * A listed claim: what was seen, where, and under which conditions (seasonal
 * spec §7). Kept as a union so more kinds can join after the NOR-544 study.
 */
export const ClaimV1 = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('observation'), node_id: NodeId, time_of_day: z.enum(TIMES_OF_DAY), weather: z.enum(WEATHER), claim: HazardClaim }),
]);

const ItemId = z.union([MaterialId, RecipeId]);

// ---------------------------------------------------------------- tools
// Each tool: args (agent -> oracle) and result (oracle -> agent).

const mission = { mission_id: Ids.mission };

export const Tools = {
  /** Pre-departure: browse intel for this mission's season. */
  list_intel: {
    args: z.strictObject({ ...mission, intel_class: IntelClassEnum.optional() }),
    result: z.strictObject({
      listings: z
        .array(z.strictObject({ listing_id: Ids.listing, intel_class: IntelClassEnum, claim_count: count(12), price: credits, passport: Passport }))
        .max(50),
    }),
  },

  /** Pre-departure: buy within the delegated spend cap. Above the cap needs the player (reserved authority). */
  buy_intel: {
    args: z.strictObject({ ...mission, listing_id: Ids.listing, max_price: credits }),
    result: z.strictObject({
      packet: z.strictObject({
        packet_id: Ids.packet,
        season_id: Ids.season,
        first_hand: z.boolean(),
        observed_at_s: z.int().min(0),
        stages_since: count(1_000),
        claims: z.array(ClaimV1).min(1).max(12),
      }),
      spent: credits,
      spend_remaining: credits,
    }),
  },

  /** Pre-departure: commit the loadout. Per-axis cap here; total budget checked server-side. */
  set_loadout: {
    args: z.strictObject({ ...mission, allocation: Loadout }),
    result: z.strictObject({ budget: count(100), used: count(100) }),
  },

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
        .max(MAX_EXITS + 1),
    }),
  },

  /** At a checkpoint: ask the oracle about one hazard class here, now. Capped per checkpoint. */
  query_environment: {
    args: z.strictObject({ ...mission, aspect: IntelClassEnum }),
    result: z.strictObject({ observations: z.array(Observation).max(10), queries_remaining: count(10) }),
  },

  /** Advisory: the agent's pick, as codes. */
  recommend_branch: {
    args: z.strictObject({ ...mission, branch_id: BranchId, confidence: z.enum(CONFIDENCE), rationale: z.array(z.enum(RATIONALE_CODES)).min(1).max(4) }),
    result: z.strictObject({ recorded: z.literal(true) }),
  },

  /** Relays the player's single-use approval for a branch. Standing orders are applied server-side. */
  choose_branch: {
    args: z.strictObject({ ...mission, branch_id: BranchId, approval_id: Ids.approval }),
    result: z.strictObject({ next_phase: z.enum(MISSION_PHASES) }),
  },

  /** Any time: public lore by topic id. The oracle wrote the text. */
  query_public_lore: {
    args: z.strictObject({ topic_id: Ids.lore }),
    result: z.strictObject({ topic_id: Ids.lore, oracle_text: z.string().max(2_000), related: z.array(Ids.lore).max(10) }),
  },

  /** The agent must stop and ask (ADR-CG-017 uncertainty authority). */
  raise_uncertainty: {
    args: z.strictObject({ ...mission, reason: z.enum(UNCERTAINTY_REASONS) }),
    result: z.strictObject({ parked: z.literal(true) }),
  },

  /** Debrief: anything this run attested, whatever the outcome (seasonal spec §7). Publishing is reserved. */
  draft_intel_listing: {
    args: z.strictObject({ ...mission, claims: z.array(ClaimV1).min(1).max(12), ask_price: credits, bond: credits }),
    result: z.strictObject({ draft_id: Ids.draft, requires_player_approval: z.literal(true) }),
  },
} as const;

export type ToolName = keyof typeof Tools;
export const TOOL_NAMES = Object.keys(Tools) as ToolName[];

// ---------------------------------------------------------------- envelopes

type Envelope<T extends ToolName, K extends 'args' | 'result', X extends z.ZodRawShape> = z.ZodObject<
  { protocol: z.ZodLiteral<typeof PROTOCOL>; call_id: z.ZodString; tool: z.ZodLiteral<T> } & X & {
    [P in K]: (typeof Tools)[T][K];
  }
>;
type Variants<K extends 'args' | 'result', X extends z.ZodRawShape> = { [T in ToolName]: Envelope<T, K, X> }[ToolName];

function envelope<K extends 'args' | 'result', X extends z.ZodRawShape>(key: K, extra: X) {
  return TOOL_NAMES.map((tool) =>
    z.strictObject({ protocol: z.literal(PROTOCOL), call_id: Ids.call, tool: z.literal(tool), ...extra, [key]: Tools[tool][key] }),
  ) as unknown as [Variants<K, X>, ...Variants<K, X>[]];
}

export const ToolCall = z.discriminatedUnion('tool', envelope('args', {}));

export const ToolResult = z.union([
  z.discriminatedUnion('tool', envelope('result', { ok: z.literal(true) })),
  z.strictObject({
    protocol: z.literal(PROTOCOL),
    call_id: Ids.call,
    tool: z.enum(TOOL_NAMES as [ToolName, ...ToolName[]]),
    ok: z.literal(false),
    error: z.enum(ERROR_CODES),
  }),
]);

export type ToolCallT = z.infer<typeof ToolCall>;
export type ToolResultT = z.infer<typeof ToolResult>;

export type ParseResult = { ok: true; call: ToolCallT } | { ok: false; error: 'invalid_schema' };

/** The only door from an agent's raw output to VITRUVIUS. Strict: anything unexpected is rejected. */
export function parseToolCall(raw: unknown): ParseResult {
  const r = ToolCall.safeParse(raw);
  return r.success ? { ok: true, call: r.data } : { ok: false, error: 'invalid_schema' };
}
