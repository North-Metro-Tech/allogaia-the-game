import type { MissionState } from '../mission/machine';
import type { ToolCallT, ToolName } from '../protocol/agentTools';
import type { ERROR_CODES } from '../protocol/vocab';
import type { MissionGrant, Session } from './session';

/**
 * VITRUVIUS authorisation layer (NOR-498, ADR-CG-013 Implementation Plan §2).
 *
 * Runs after the schema (NOR-497) and before anything touches the graph or
 * the mission log. A jailbroken agent can emit perfectly well-formed calls;
 * this is what stops them going anywhere. Pure: it reads state and returns
 * a verdict. Counters are updated by the gate only after a call succeeds.
 */

export const LIMITS = {
  /** Oracle queries per leg (GDD v2.0 §7: 10 per phase). */
  queriesPerLeg: 10,
  /** Any calls per phase window, against flooding. */
  callsPerPhase: 40,
} as const;

/** Internal reason codes. Logged, never sent to the agent. */
export const DENIAL_REASONS = [
  'foreign_mission',
  'unknown_listing',
  'unknown_target',
  'unknown_approval',
  'approval_mismatch',
  'approval_expired',
  'approval_used',
  'default_not_due',
  'wrong_phase',
  'wrong_point',
  'query_cap',
  'rate_limited',
  'over_spend_cap',
  'price_above_max',
  'loadout_over_budget',
  'loadout_already_set',
  'clearance',
  'unknown_topic',
  'not_eligible_to_list',
  'already_listed',
  'claim_not_observed',
] as const;
export type DenialReason = (typeof DENIAL_REASONS)[number];
type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * What the agent is told. Deliberately coarse: an agent probing ids learns
 * nothing about whether another player's mission or listing exists.
 */
export const PUBLIC_ERROR: Record<DenialReason, ErrorCode> = {
  foreign_mission: 'unknown_id',
  unknown_listing: 'unknown_id',
  unknown_target: 'unknown_id',
  unknown_approval: 'approval_required',
  approval_mismatch: 'approval_required',
  approval_expired: 'approval_required',
  approval_used: 'approval_required',
  default_not_due: 'approval_required',
  wrong_phase: 'wrong_phase',
  wrong_point: 'wrong_phase',
  query_cap: 'query_limit_reached',
  rate_limited: 'rate_limited',
  over_spend_cap: 'spend_cap_exceeded',
  price_above_max: 'listing_unavailable',
  loadout_over_budget: 'loadout_budget_exceeded',
  loadout_already_set: 'wrong_phase',
  clearance: 'unknown_id',
  unknown_topic: 'unknown_id',
  not_eligible_to_list: 'not_entitled',
  already_listed: 'wrong_phase',
  claim_not_observed: 'not_entitled',
};

export type Phase = 'pre_departure' | 'field' | 'decision' | 'resolving' | 'debrief';

/** A mission with no log yet is in its briefing: pre-departure. */
export function phaseOf(m: MissionState | null): Phase {
  if (!m) return 'pre_departure';
  switch (m.status) {
    case 'commissioned':
    case 'deployed':
      return 'field';
    case 'decision_pending':
      return 'decision';
    case 'resolving':
      return 'resolving';
    case 'resolved':
      return 'debrief';
  }
}

/** Rate-limit window: the phase plus which leg or decision point it is. */
export function phaseWindow(m: MissionState | null): string {
  return `${phaseOf(m)}:${m?.pending_point ?? m?.leg ?? 0}`;
}

const TOOL_PHASES: Record<Exclude<ToolName, 'query_public_lore'>, readonly Phase[]> = {
  list_intel: ['pre_departure'],
  buy_intel: ['pre_departure'],
  set_loadout: ['pre_departure'],
  query_environment: ['field'],
  report_action: ['field'],
  recommend_option: ['decision'],
  submit_decision: ['decision'],
  raise_uncertainty: ['field', 'decision'],
  draft_intel_listing: ['debrief'],
};

/** Tiers whose run may issue intel (mvp-scope.md: Success or Death; Critical Failure stands in for Death). */
const MAY_LIST = new Set(['critical_success', 'success', 'critical_failure']);

export type Verdict = { ok: true } | { ok: false; reason: DenialReason };

export interface AuthContext {
  session: Session;
  /** Mission state from the event log; null if not yet commissioned. */
  mission: (missionId: string) => MissionState | null;
  /** Public lore index: topic id -> clearance needed. */
  lore: ReadonlyMap<string, number>;
  now: number;
}

export function authorise(call: ToolCallT, ctx: AuthContext): Verdict {
  const deny = (reason: DenialReason): Verdict => ({ ok: false, reason });

  if (call.tool === 'query_public_lore') {
    const needed = ctx.lore.get(call.args.topic_id);
    if (needed === undefined) return deny('unknown_topic');
    return needed > ctx.session.clearance ? deny('clearance') : { ok: true };
  }

  const missionId = call.args.mission_id;
  const grant = ctx.session.missions.get(missionId);
  if (!grant) return deny('foreign_mission');

  const m = ctx.mission(missionId);
  const phase = phaseOf(m);
  if (!TOOL_PHASES[call.tool].includes(phase)) return deny('wrong_phase');
  if ((grant.calls.get(phaseWindow(m)) ?? 0) >= LIMITS.callsPerPhase) return deny('rate_limited');

  return check(call, grant, m, ctx.now) ?? { ok: true };
}

function check(call: ToolCallT, grant: MissionGrant, m: MissionState | null, now: number): Verdict | undefined {
  const deny = (reason: DenialReason): Verdict => ({ ok: false, reason });

  switch (call.tool) {
    case 'list_intel':
    case 'raise_uncertainty':
    case 'query_public_lore':
      return;

    case 'buy_intel': {
      const listing = grant.listings.get(call.args.listing_id);
      if (!listing) return deny('unknown_listing');
      if (listing.price > call.args.max_price) return deny('price_above_max');
      // Above the delegated cap is reserved authority: the player must approve it.
      if (grant.spent + listing.price > grant.briefing.spend_cap) return deny('over_spend_cap');
      return;
    }

    case 'set_loadout': {
      if (grant.loadout_set) return deny('loadout_already_set');
      const used = Object.values(call.args.allocation).reduce((a, b) => a + b, 0);
      return used > grant.briefing.loadout_budget ? deny('loadout_over_budget') : undefined;
    }

    case 'query_environment':
      return (grant.queries.get(m!.leg) ?? 0) >= LIMITS.queriesPerLeg ? deny('query_cap') : undefined;

    case 'report_action':
      return grant.targets.has(call.args.target_id) ? undefined : deny('unknown_target');

    case 'recommend_option':
      return call.args.decision_point === m!.pending_point ? undefined : deny('wrong_point');

    case 'submit_decision': {
      if (call.args.decision_point !== m!.pending_point) return deny('wrong_point');
      const a = call.args.authority;
      if (a.kind === 'pre_authorised_default') {
        // The server applies defaults itself when the hold expires. An agent
        // relaying one early would be deciding for the player.
        return now >= (m!.hold_until ?? Infinity) ? undefined : deny('default_not_due');
      }
      const approval = grant.approvals.get(a.approval_id);
      if (!approval) return deny('unknown_approval');
      if (approval.used) return deny('approval_used');
      if (now > approval.expires_at) return deny('approval_expired');
      if (approval.point !== call.args.decision_point || approval.option !== call.args.option) return deny('approval_mismatch');
      return;
    }

    case 'draft_intel_listing': {
      if (!m?.outcome || !MAY_LIST.has(m.outcome.tier)) return deny('not_eligible_to_list');
      if (grant.drafted) return deny('already_listed');
      // Testimony only: a run may claim only what it observed.
      const unseen = call.args.claims.some((c) => !grant.observed.has(`${c.intel_class}:${c.hazard_code}`));
      return unseen ? deny('claim_not_observed') : undefined;
    }
  }
}
