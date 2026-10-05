import { z } from 'zod';
import {
  CONFIDENCE,
  DECISION_OPTIONS,
  DECISION_POINTS,
  ERROR_CODES,
  FIELD_ACTIONS,
  FIELD_OUTCOMES,
  HAZARD_CODES,
  INTEL_CLASSES,
  LOADOUT_AXES,
  LOADOUT_AXIS_MAX,
  MISSION_PHASES,
  OWN_RUN_MATCH,
  RATIONALE_CODES,
  SEVERITIES,
  UNCERTAINTY_REASONS,
  type IntelClass,
} from './vocab';

/**
 * Player agent -> VITRUVIUS tool-call contract, v0 (NOR-497, ADR-CG-013).
 *
 * Rules this file enforces:
 * - No agent-sent string is free text. Every string is an enum, a literal
 *   or a server-issued id with a fixed pattern (tested).
 * - Objects are strict: unknown keys are rejected, not dropped.
 * - The schema checks shape only. Entitlement (does this mission, listing
 *   or approval exist and belong to this player?), spend caps and the
 *   loadout budget are checked by the VITRUVIUS authorisation layer
 *   (NOR-498) against session state.
 */

export const PROTOCOL = 'allogaia.agent-tools/0' as const;

// Server-issued opaque ids. The pattern stops prose riding in an id; the
// authorisation layer then rejects any id the session did not issue.
const id = <P extends string>(prefix: P) => z.string().regex(new RegExp(`^${prefix}_[a-z0-9]{8,26}$`));

export const Ids = {
  call: id('call'),
  mission: id('msn'),
  listing: id('lst'),
  packet: id('pkt'),
  observation: id('obs'),
  target: id('tgt'),
  approval: id('apr'),
  rule: id('rule'),
  draft: id('dft'),
  lore: id('lore'),
  season: id('ssn'),
} as const;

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
const DecisionPoint = z.enum(DECISION_POINTS);
const DecisionOption = z.enum(DECISION_OPTIONS);

export const Loadout = z.strictObject(
  Object.fromEntries(LOADOUT_AXES.map((a) => [a, count(LOADOUT_AXIS_MAX)])) as Record<
    (typeof LOADOUT_AXES)[number],
    z.ZodInt
  >,
);

/** ADR-CG-016 trust passport. Numbers and flags only. */
export const Passport = z.strictObject({
  age_hours: count(100_000),
  shifts_since: count(1_000),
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

// ---------------------------------------------------------------- tools
// Each tool: args (agent -> oracle) and result (oracle -> agent).

const mission = { mission_id: Ids.mission };

export const Tools = {
  /** Pre-departure: browse intel for this mission's season. */
  list_intel: {
    args: z.strictObject({ ...mission, intel_class: IntelClassEnum.optional() }),
    result: z.strictObject({
      listings: z
        .array(
          z.strictObject({
            listing_id: Ids.listing,
            intel_class: IntelClassEnum,
            claim_count: count(12),
            price: credits,
            passport: Passport,
          }),
        )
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
        shifts_since: count(1_000),
        claims: z.array(HazardClaim).min(1).max(12),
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

  /** Field: ask the oracle about one hazard class. Capped per phase (GDD: 10). */
  query_environment: {
    args: z.strictObject({ ...mission, aspect: IntelClassEnum }),
    result: z.strictObject({
      observations: z.array(Observation).max(10),
      queries_remaining: count(10),
    }),
  },

  /** Field: a routine action under delegated authority, on a target the oracle offered. */
  report_action: {
    args: z.strictObject({ ...mission, action: z.enum(FIELD_ACTIONS), target_id: Ids.target }),
    result: z.strictObject({
      outcome: z.enum(FIELD_OUTCOMES),
      observations: z.array(Observation).max(10),
      targets: z.array(Ids.target).max(10),
    }),
  },

  /** Any phase: public lore by topic id. The only response field carrying text, and the oracle wrote it. */
  query_public_lore: {
    args: z.strictObject({ topic_id: Ids.lore }),
    result: z.strictObject({
      topic_id: Ids.lore,
      oracle_text: z.string().max(2_000),
      related: z.array(Ids.lore).max(10),
    }),
  },

  /** Decision point: the agent's recommendation, as codes. The player decides. */
  recommend_option: {
    args: z.strictObject({
      ...mission,
      decision_point: DecisionPoint,
      option: DecisionOption,
      confidence: z.enum(CONFIDENCE),
      rationale: z.array(z.enum(RATIONALE_CODES)).min(1).max(4),
    }),
    result: z.strictObject({ recorded: z.literal(true) }),
  },

  /**
   * Decision point: relay a decision the agent was authorised to make.
   * The agent cannot mint authority: the approval or rule id must exist in
   * session state, and a pre-authorised default may only pick a Low-risk,
   * reversible option (mission-structure-spec.md §6).
   */
  submit_decision: {
    args: z.strictObject({
      ...mission,
      decision_point: DecisionPoint,
      option: DecisionOption,
      authority: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('player_approval'), approval_id: Ids.approval }),
        z.strictObject({ kind: z.literal('pre_authorised_default'), rule_id: Ids.rule }),
      ]),
    }),
    result: z.strictObject({ next_phase: z.enum(MISSION_PHASES) }),
  },

  /** Any phase: the agent must stop and ask (ADR-CG-017 uncertainty authority). */
  raise_uncertainty: {
    args: z.strictObject({ ...mission, reason: z.enum(UNCERTAINTY_REASONS) }),
    result: z.strictObject({ parked: z.literal(true) }),
  },

  /** Debrief: draft a listing from this run. Publishing is reserved: the player approves. */
  draft_intel_listing: {
    args: z.strictObject({
      ...mission,
      claims: z.array(HazardClaim).min(1).max(12),
      ask_price: credits,
      bond: credits,
    }),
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
