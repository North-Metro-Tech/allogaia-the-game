import { z } from 'zod';
import { PLANETARY_SEASONS, TIMES_OF_DAY, WEATHER } from '../../content/calendar';
import { MaterialId, NodeId, RecipeId } from '../../content/world';
import { Ids } from '../../protocol/ids';
import { INTEL_CLASSES, LOADOUT_AXES, LOADOUT_AXIS_MAX, SEVERITIES } from '../../protocol/vocab';

/**
 * Route mission event log (NOR-542; seasonal spec §5). Events are the only
 * source of truth, parsed on read.
 */

export const OUTCOME_TIERS = ['critical_success', 'success', 'partial_success', 'failure', 'critical_failure'] as const;
export type OutcomeTier = (typeof OUTCOME_TIERS)[number];

const at = z.int().min(0);
const base = { seq: z.int().min(1), mission_id: Ids.mission, at };
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);

export const RISK = ['low', 'medium', 'high'] as const;
export const RESOLUTION_REASONS = ['objective_reached', 'withdrew', 'deadline', 'overwhelmed'] as const;
export const MissionDefId = z.string().regex(/^mdef_[a-z0-9_]{2,40}$/);
export const BRANCH_KINDS = ['continue', 'return', 'backtrack', 'detour', 'withdraw'] as const;
export const BranchId = z.string().regex(/^br_[a-z0-9]{2,16}$/);

export const ConditionsSchema = z.strictObject({
  helios_day: z.int(),
  time_of_day: z.enum(TIMES_OF_DAY),
  planetary_season: z.enum(PLANETARY_SEASONS),
  weather: z.enum(WEATHER),
});

export const Branch = z.strictObject({
  branch_id: BranchId,
  kind: z.enum(BRANCH_KINDS),
  /** Destination node; null for withdraw. */
  to: NodeId.nullable(),
  /** Shown to the player: a band, never exact odds (mission spec §4). */
  risk: z.enum(RISK),
  travel_ms: z.int().min(0),
});
export type BranchT = z.infer<typeof Branch>;

/**
 * Standing orders: what the agent may decide while the player is away
 * (AFK model, seasonal spec §5.2). v1 is deliberately small: keep moving
 * along the authored path, or back to it, while the risk band allows.
 * Everything else parks for the player. Hard caps still apply server-side.
 */
export const StandingOrders = z.strictObject({
  rule_id: Ids.rule,
  max_risk: z.enum(RISK),
});
export type StandingOrdersT = z.infer<typeof StandingOrders>;

export const RouteAuthority = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('player_approval'), approval_id: Ids.approval }),
  z.strictObject({ kind: z.literal('standing_order'), rule_id: Ids.rule }),
  /** System-only: the hold window expired, so the mission withdraws. */
  z.strictObject({ kind: z.literal('hold_expired') }),
]);
export type RouteAuthorityT = z.infer<typeof RouteAuthority>;

/** Players are internal ids here (never agent-sent), so the pattern is looser than the protocol's. */
export const PlayerId = z.string().regex(/^player_[a-z0-9_]{2,40}$/);

/** Item counts: materials (`mat_*`) or counters, by recipe (`rcp_*`). */
export const Items = z.record(z.union([MaterialId, RecipeId]), z.int().min(1));
export type ItemsT = z.infer<typeof Items>;
/** Counters packed for a run, by recipe. */
export const Kit = z.record(RecipeId, z.int().min(1));
export const Loot = z.record(MaterialId, z.int().min(1));

export const Loadout = z.strictObject(
  Object.fromEntries(LOADOUT_AXES.map((a) => [a, z.int().min(0).max(LOADOUT_AXIS_MAX)])) as Record<(typeof LOADOUT_AXES)[number], z.ZodInt>,
);

export const RouteEvent = z.discriminatedUnion('type', [
  z.strictObject({
    ...base,
    type: z.literal('mission_commissioned'),
    season_id: Ids.season,
    player_id: PlayerId,
    mission_def_id: MissionDefId,
    stake: z.int().min(0),
    loadout: Loadout,
    /** Counters packed from the player's stash; they share the pack with loot (loot-and-crafting.md §4). */
    kit: Kit,
    seed_commit: hex64,
    /** Chosen by the player or agent, e.g. "the next night window". */
    depart_at: at,
    /** Arriving after this fails the mission (loot is kept). */
    deadline: at,
    standing_orders: StandingOrders.nullable(),
  }),
  z.strictObject({
    ...base,
    type: z.literal('arrived'),
    node: NodeId,
    conditions: ConditionsSchema,
    encounter: z
      .strictObject({ encounter_id: z.string(), intel_class: z.enum(INTEL_CLASSES), hazard_code: z.string(), severity: z.enum(SEVERITIES) })
      .nullable(),
    /** The counter that fired on this encounter, if any (spent). */
    counter_used: RecipeId.nullable(),
    strain: z.int().min(0),
    /** What went into the pack, and how many units did not fit. */
    loot: Loot,
    left_behind: z.int().min(0),
  }),
  z.strictObject({ ...base, type: z.literal('checkpoint_opened'), node: NodeId, branches: z.array(Branch).min(1), hold_until: at }),
  z.strictObject({ ...base, type: z.literal('branch_taken'), branch_id: BranchId, authority: RouteAuthority, arrive_at: at.nullable() }),
  z.strictObject({
    ...base,
    type: z.literal('mission_resolved'),
    reason: z.enum(RESOLUTION_REASONS),
    tier: z.enum(OUTCOME_TIERS),
    seed: hex64,
    /** Kept whatever the outcome: failure still brings home what was found (loot-and-crafting.md §7). */
    loot: Loot,
    /** Counters that never fired come home. */
    kit_returned: Kit,
  }),
]);

export type RouteEventT = z.infer<typeof RouteEvent>;
export type NewRouteEvent = RouteEventT extends infer E ? (E extends { seq: number } ? Omit<E, 'seq'> : never) : never;
