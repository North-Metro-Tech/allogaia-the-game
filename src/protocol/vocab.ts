// Closed vocabulary for the Phase 1 MVP: EXPLORE missions at The Hollow
// (mvp-scope.md, NOR-493). Adding a value is a protocol change: bump the
// schema version and regenerate `schema/`.
//
// Hazard codes are v0 content drawn from the Locations Bible (Helios IV).
// They are placeholders for Aaron to tune; the structure is what matters.

export const INTEL_CLASSES = ['environment', 'fauna_flora', 'locals', 'psychic_void', 'route_access'] as const;
export type IntelClass = (typeof INTEL_CLASSES)[number];

export const HAZARD_CODES = {
  environment: ['sandstorm', 'thin_atmosphere', 'thermal_extreme', 'seismic_tremor', 'toxic_dust'],
  fauna_flora: ['burrowing_predator', 'crystal_growth', 'spore_mould'],
  locals: ['corporate_security', 'claim_jumpers', 'valcore_retainers', 'wary_miners'],
  psychic_void: ['dream_intrusion', 'impossible_geometry', 'artifact_resonance'],
  route_access: ['collapsed_shaft', 'corporate_checkpoint', 'sealed_chamber', 'unstable_lift'],
} as const satisfies Record<IntelClass, readonly string[]>;

export const SEVERITIES = ['none', 'low', 'moderate', 'high', 'lethal'] as const;

export const LOADOUT_AXES = ['survivability', 'firepower', 'charisma', 'resistance', 'utility'] as const;
/** Per-axis ceiling. The mission's total budget is checked by the authorisation layer, not the schema. */
export const LOADOUT_AXIS_MAX = 5;

/** Stash and crafting limits. PLACEHOLDER (loot-and-crafting.md §9). */
export const STASH_CAP = 100;
export const CRAFTS_PER_PREP = 4;

/** Routine field actions under delegated authority (ADR-CG-008). */
export const FIELD_ACTIONS = ['navigate', 'scan', 'investigate', 'analyze'] as const;

/** The three decision points of a mission (mission-structure-spec.md §3). */
export const DECISION_POINTS = ['approach', 'engage', 'extract'] as const;

/** Three typed options plus the always-available Withdraw (mission-structure-spec.md §3). */
export const DECISION_OPTIONS = ['cautious', 'balanced', 'committed', 'withdraw'] as const;

export const RISK_BANDS = ['low', 'medium', 'high'] as const;
export const CONFIDENCE = ['low', 'medium', 'high'] as const;

/** Why the agent recommends what it does. Codes, not prose: the player UI renders them in character. */
export const RATIONALE_CODES = [
  'hazard_covered',
  'hazard_uncovered',
  'intel_corroborated',
  'intel_conflicting',
  'intel_stale',
  'intel_absent',
  'budget_limited',
  'reward_favoured',
  'faction_cost',
  'irreversible_avoided',
  'values_alignment',
] as const;

/** ADR-CG-017 uncertainty authority: the agent must stop and ask. */
export const UNCERTAINTY_REASONS = [
  'oracle_refused',
  'unclassifiable_outcome',
  'conflicting_objectives',
  'low_confidence',
] as const;

export const FIELD_OUTCOMES = ['progressed', 'blocked', 'discovered', 'nothing_found'] as const;

export const MISSION_PHASES = ['pre_departure', 'field', 'decision', 'resolved', 'debrief'] as const;

export const OWN_RUN_MATCH = ['match', 'mismatch', 'unchecked'] as const;

export const ERROR_CODES = [
  'invalid_schema',
  'unknown_id',
  'not_entitled',
  'wrong_phase',
  'query_limit_reached',
  'spend_cap_exceeded',
  'loadout_budget_exceeded',
  'approval_required',
  'listing_unavailable',
  'rate_limited',
] as const;
