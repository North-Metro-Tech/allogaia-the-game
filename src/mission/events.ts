import { z } from 'zod';
import { DECISION_OPTIONS, DECISION_POINTS } from '../protocol/vocab';
import { Ids } from '../protocol/agentTools';

/**
 * Mission event log v0 (NOR-500). Events are the only source of truth for
 * mission state: state is a fold over them, and nothing about a mission
 * lives in any model's context window.
 *
 * Every event is parsed on read, so a corrupted log fails loudly instead of
 * producing a wrong state.
 */

export const OUTCOME_TIERS = ['critical_success', 'success', 'partial_success', 'failure', 'critical_failure'] as const;
export type OutcomeTier = (typeof OUTCOME_TIERS)[number];

const at = z.int().min(0); // epoch ms
const base = { seq: z.int().min(1), mission_id: Ids.mission, at };

export const DecisionAuthority = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('player_approval'), approval_id: Ids.approval }),
  z.strictObject({ kind: z.literal('pre_authorised_default'), rule_id: Ids.rule }),
  /** System-only: the hold window expired with no default, so the mission withdraws. */
  z.strictObject({ kind: z.literal('hold_expired') }),
]);
export type DecisionAuthorityT = z.infer<typeof DecisionAuthority>;

export const MissionEvent = z.discriminatedUnion('type', [
  z.strictObject({
    ...base,
    type: z.literal('mission_commissioned'),
    season_id: Ids.season,
    stake: z.int().min(0),
    /** sha256 of the seed. The seed itself is only written at resolution. */
    seed_commit: z.string().regex(/^[0-9a-f]{64}$/),
    /** Pre-authorised default for a missed check-in. Only the Low-risk option is allowed (mission spec §6). */
    default_rule: z.strictObject({ rule_id: Ids.rule, option: z.literal('cautious') }).nullable(),
    min_resolve_at: at,
  }),
  z.strictObject({ ...base, type: z.literal('leg_started'), leg: z.int().min(1).max(3), ends_at: at }),
  z.strictObject({ ...base, type: z.literal('decision_requested'), point: z.enum(DECISION_POINTS), hold_until: at }),
  z.strictObject({
    ...base,
    type: z.literal('decision_made'),
    point: z.enum(DECISION_POINTS),
    option: z.enum(DECISION_OPTIONS),
    authority: DecisionAuthority,
  }),
  z.strictObject({
    ...base,
    type: z.literal('resolution_scheduled'),
    reason: z.enum(['all_decisions', 'withdraw']),
    resolve_at: at,
  }),
  z.strictObject({
    ...base,
    type: z.literal('mission_resolved'),
    tier: z.enum(OUTCOME_TIERS),
    seed: z.string().regex(/^[0-9a-f]{64}$/),
  }),
]);

export type MissionEventT = z.infer<typeof MissionEvent>;
export type MissionEventType = MissionEventT['type'];

/** An event before the store assigns its sequence number. */
export type NewEvent = MissionEventT extends infer E ? (E extends { seq: number } ? Omit<E, 'seq'> : never) : never;
