import { packCapacity } from '../mission/route/machine';
import type { RouteState } from '../mission/route/machine';
import type { ToolCallT, ToolName } from '../protocol/agentTools';
import { CRAFTS_PER_PREP, type ERROR_CODES, type MISSION_PHASES } from '../protocol/vocab';
import { observationKey, type MissionGrant, type Session } from './session';

/**
 * VITRUVIUS authorisation layer (NOR-498, ADR-CG-013 Implementation Plan §2).
 *
 * Runs after the schema (NOR-497) and before anything touches the graph, the
 * mission log or the stash. A jailbroken agent can emit perfectly well-formed
 * calls; this is what stops them going anywhere. Pure: it reads state and
 * returns a verdict. Counters are updated by the gate only after a call succeeds.
 */

export const LIMITS = {
  /** Oracle queries per checkpoint (GDD v2.0 §7: 10 per phase). */
  queriesPerCheckpoint: 10,
  /** Any calls per phase window, refusals included, against flooding. */
  callsPerPhase: 40,
  /** Calls per hour that touch none of the session's missions: lore, and probes at ids it does not own. */
  callsPerHourOffMission: 60,
} as const;

/** Internal reason codes. Logged, never sent to the agent. */
export const DENIAL_REASONS = [
  'foreign_mission',
  'unknown_listing',
  'unknown_branch',
  'unknown_approval',
  'approval_mismatch',
  'approval_expired',
  'approval_used',
  'wrong_phase',
  'query_cap',
  'rate_limited',
  'over_spend_cap',
  'price_above_max',
  'already_bought',
  'loadout_over_budget',
  'loadout_already_set',
  'craft_cap',
  'pack_over_capacity',
  'clearance',
  'unknown_topic',
  'already_listed',
  'claim_not_attested',
] as const;
export type DenialReason = (typeof DENIAL_REASONS)[number];
type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * What the agent is told. Deliberately coarse: an agent probing ids learns
 * nothing about whether another player's mission, listing or branch exists.
 */
export const PUBLIC_ERROR: Record<DenialReason, ErrorCode> = {
  foreign_mission: 'unknown_id',
  unknown_listing: 'unknown_id',
  unknown_branch: 'unknown_id',
  unknown_approval: 'approval_required',
  approval_mismatch: 'approval_required',
  approval_expired: 'approval_required',
  approval_used: 'approval_required',
  wrong_phase: 'wrong_phase',
  query_cap: 'query_limit_reached',
  rate_limited: 'rate_limited',
  over_spend_cap: 'spend_cap_exceeded',
  price_above_max: 'listing_unavailable',
  already_bought: 'listing_unavailable',
  loadout_over_budget: 'loadout_budget_exceeded',
  loadout_already_set: 'wrong_phase',
  craft_cap: 'craft_limit_reached',
  pack_over_capacity: 'pack_capacity_exceeded',
  clearance: 'unknown_id',
  unknown_topic: 'unknown_id',
  already_listed: 'wrong_phase',
  claim_not_attested: 'not_entitled',
};

export type Phase = (typeof MISSION_PHASES)[number];

/** A mission with no log yet is in its briefing: pre-departure. */
export function phaseOf(m: RouteState | null): Phase {
  if (!m) return 'pre_departure';
  switch (m.status) {
    case 'scheduled':
      return 'scheduled';
    case 'at_checkpoint':
      return 'checkpoint';
    case 'resolved':
      return 'debrief';
    default:
      // arrived and withdrawing are transient: the engine moves past them in the same step.
      return 'travelling';
  }
}

/** Rate-limit window: the phase plus which checkpoint it is. */
export function phaseWindow(m: RouteState | null): string {
  return `${phaseOf(m)}:${m?.checkpoints ?? 0}`;
}

/** Rate-limit window for calls outside the session's missions. */
export function offMissionWindow(now: number): string {
  return `off_mission:${Math.floor(now / 3_600_000)}`;
}

const PREP: readonly Phase[] = ['pre_departure'];
const TOOL_PHASES: Record<Exclude<ToolName, 'query_public_lore'>, readonly Phase[]> = {
  list_intel: PREP,
  buy_intel: PREP,
  set_loadout: PREP,
  list_stash: PREP,
  craft: PREP,
  set_kit: PREP,
  set_departure: PREP,
  look: ['checkpoint'],
  query_environment: ['checkpoint'],
  recommend_branch: ['checkpoint'],
  choose_branch: ['checkpoint'],
  raise_uncertainty: ['scheduled', 'travelling', 'checkpoint'],
  draft_intel_listing: ['debrief'],
};

export type Verdict = { ok: true } | { ok: false; reason: DenialReason };

export interface AuthContext {
  session: Session;
  /** Mission state from the event log; null if not yet commissioned. */
  mission: (missionId: string) => RouteState | null;
  /** Public lore index: topic id -> clearance needed. */
  lore: ReadonlyMap<string, number>;
  now: number;
}

export function authorise(call: ToolCallT, ctx: AuthContext): Verdict {
  const deny = (reason: DenialReason): Verdict => ({ ok: false, reason });
  // Rate limits come first: a refused call still costs the session a call, so refusals cannot be spammed either.
  const offMissionFlood = () => (ctx.session.calls.get(offMissionWindow(ctx.now)) ?? 0) >= LIMITS.callsPerHourOffMission;

  if (call.tool === 'query_public_lore') {
    if (offMissionFlood()) return deny('rate_limited');
    const needed = ctx.lore.get(call.args.topic_id);
    if (needed === undefined) return deny('unknown_topic');
    return needed > ctx.session.clearance ? deny('clearance') : { ok: true };
  }

  const grant = ctx.session.missions.get(call.args.mission_id);
  if (!grant) return deny(offMissionFlood() ? 'rate_limited' : 'foreign_mission');

  const m = ctx.mission(call.args.mission_id);
  if ((grant.calls.get(phaseWindow(m)) ?? 0) >= LIMITS.callsPerPhase) return deny('rate_limited');
  if (!TOOL_PHASES[call.tool].includes(phaseOf(m))) return deny('wrong_phase');

  return check(call, grant, m, ctx.now) ?? { ok: true };
}

function check(call: ToolCallT, grant: MissionGrant, m: RouteState | null, now: number): Verdict | undefined {
  const deny = (reason: DenialReason): Verdict => ({ ok: false, reason });

  switch (call.tool) {
    case 'list_intel':
    case 'list_stash':
    case 'set_departure':
    case 'look':
    case 'raise_uncertainty':
    case 'query_public_lore':
      return;

    case 'buy_intel': {
      const listing = grant.listings.get(call.args.listing_id);
      if (!listing) return deny('unknown_listing');
      // One listing cannot be bought twice to burn the spend cap.
      if (grant.bought.has(call.args.listing_id)) return deny('already_bought');
      if (listing.price > call.args.max_price) return deny('price_above_max');
      // Above the delegated cap is reserved authority: the player must approve it.
      if (grant.spent + listing.price > grant.briefing.spend_cap) return deny('over_spend_cap');
      return;
    }

    case 'set_loadout': {
      if (grant.loadout) return deny('loadout_already_set');
      const used = Object.values(call.args.allocation).reduce((a, b) => a + b, 0);
      return used > grant.briefing.loadout_budget ? deny('loadout_over_budget') : undefined;
    }

    case 'craft':
      return grant.crafts + call.args.count > CRAFTS_PER_PREP ? deny('craft_cap') : undefined;

    case 'set_kit': {
      // Sized by the committed loadout; before it is set, the pack is the base size.
      const units = call.args.kit.reduce((a, k) => a + k.count, 0);
      return units > packCapacity(grant.loadout ?? {}) ? deny('pack_over_capacity') : undefined;
    }

    case 'query_environment':
      return (grant.queries.get(m!.checkpoints) ?? 0) >= LIMITS.queriesPerCheckpoint ? deny('query_cap') : undefined;

    case 'recommend_branch':
      return issuedHere(grant, m!, call.args.branch_id) ? undefined : deny('unknown_branch');

    case 'choose_branch': {
      if (!issuedHere(grant, m!, call.args.branch_id)) return deny('unknown_branch');
      const approval = grant.approvals.get(call.args.approval_id);
      if (!approval) return deny('unknown_approval');
      if (grant.usedApprovals.has(call.args.approval_id)) return deny('approval_used');
      if (now > approval.expires_at) return deny('approval_expired');
      return approval.branch_id === call.args.branch_id ? undefined : deny('approval_mismatch');
    }

    case 'draft_intel_listing': {
      if (grant.drafted) return deny('already_listed');
      // Testimony only: a run may list what it was told or met, where and when it was.
      const met = new Set(m!.met.map((x) => observationKey(x.node, x.time_of_day, x.weather, x.intel_class, x.hazard_code)));
      const attested = (c: (typeof call.args.claims)[number]) => {
        const k = observationKey(c.node_id, c.time_of_day, c.weather, c.claim.intel_class, c.claim.hazard_code);
        return grant.observed.has(k) || met.has(k);
      };
      return call.args.claims.every(attested) ? undefined : deny('claim_not_attested');
    }
  }
}

/** Issued to this session by `look`, and still on offer at the open checkpoint. */
function issuedHere(grant: MissionGrant, m: RouteState, branchId: string): boolean {
  return grant.branches.has(branchId) && (m.checkpoint?.branches.some((b) => b.branch_id === branchId) ?? false);
}
