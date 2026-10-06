import { MissionError, type MissionState } from '../mission/machine';
import { parseToolCall, PROTOCOL, ToolResult, type ToolCallT, type ToolResultT } from '../protocol/agentTools';
import { authorise, phaseWindow, PUBLIC_ERROR, type AuthContext, type DenialReason } from './authorise';
import type { MissionGrant, Session } from './session';

export interface DenialEntry {
  at: number;
  session_id: string;
  player_id: string;
  call_id: string | null;
  tool: string | null;
  reason: DenialReason | 'invalid_schema' | `mission_${MissionError['code']}`;
}

export interface GateDeps {
  mission: (missionId: string) => MissionState | null;
  lore: ReadonlyMap<string, number>;
  now: () => number;
  /** Append-only denial log. The reason is recorded here and nowhere else. */
  logDenial: (e: DenialEntry) => void;
  /** Hash-chained record of every oracle answer (NOR-499). */
  dmLog?: { record(e: { session: Session; call: ToolCallT; response: ToolResultT; window: string; leg: number; at: number }): void };
}

type Execute = (call: ToolCallT) => unknown;

/**
 * The single door from an agent to VITRUVIUS: parse (NOR-497), authorise
 * (NOR-498), execute, then commit counters. Denials get a coarse public code;
 * the detailed reason only reaches the log.
 */
export class Gate {
  constructor(private readonly deps: GateDeps) {}

  handle(raw: unknown, session: Session, execute: Execute): ToolResultT {
    const now = this.deps.now();
    const parsed = parseToolCall(raw);
    if (!parsed.ok) {
      this.log(session, now, raw, 'invalid_schema');
      return { protocol: PROTOCOL, call_id: callIdOf(raw), tool: toolOf(raw), ok: false, error: 'invalid_schema' } as ToolResultT;
    }
    const call = parsed.call;
    const ctx: AuthContext = { session, mission: this.deps.mission, lore: this.deps.lore, now };
    const verdict = authorise(call, ctx);
    if (!verdict.ok) {
      this.log(session, now, call, verdict.reason);
      return this.answer(session, call, fail(call, PUBLIC_ERROR[verdict.reason]), now);
    }

    const missionId = 'mission_id' in call.args ? call.args.mission_id : null;
    const grant = missionId ? session.missions.get(missionId) : undefined;
    const before = missionId ? this.deps.mission(missionId) : null;
    let result: unknown;
    try {
      result = execute(call);
    } catch (err) {
      if (!(err instanceof MissionError)) throw err;
      this.log(session, now, call, `mission_${err.code}`);
      return this.answer(session, call, fail(call, err.code === 'approval_required' ? 'approval_required' : 'wrong_phase'), now);
    }
    // The oracle is trusted, but its output still has to match the contract:
    // this is what keeps narrative or stray fields from leaking to an agent.
    const response = ToolResult.parse({ protocol: PROTOCOL, call_id: call.call_id, tool: call.tool, ok: true, result });
    if (grant) applySuccess(call, result, grant, phaseWindow(before), before?.leg ?? 0);
    this.deps.dmLog?.record({ session, call, response, window: phaseWindow(before), leg: before?.leg ?? 0, at: now });
    return response;
  }

  /** Every answer to a well-formed call, refusals included, goes on the DM response log (NOR-499). */
  private answer(session: Session, call: ToolCallT, response: ToolResultT, at: number): ToolResultT {
    const m = 'mission_id' in call.args ? this.deps.mission(call.args.mission_id) : null;
    this.deps.dmLog?.record({ session, call, response, window: phaseWindow(m), leg: m?.leg ?? 0, at });
    return response;
  }

  private log(session: Session, at: number, raw: unknown, reason: DenialEntry['reason']): void {
    this.deps.logDenial({
      at,
      session_id: session.session_id,
      player_id: session.player_id,
      call_id: callIdOf(raw) === 'call_unknown0' ? null : callIdOf(raw),
      tool: typeof (raw as { tool?: unknown })?.tool === 'string' ? (raw as { tool: string }).tool.slice(0, 64) : null,
      reason,
    });
  }
}

function fail(call: ToolCallT, error: (typeof PUBLIC_ERROR)[DenialReason]): ToolResultT {
  return { protocol: PROTOCOL, call_id: call.call_id, tool: call.tool, ok: false, error };
}

/** Echo a call id back only if it is well-formed; never echo arbitrary agent text. */
function callIdOf(raw: unknown): string {
  const id = (raw as { call_id?: unknown })?.call_id;
  return typeof id === 'string' && /^call_[a-z0-9]{8,26}$/.test(id) ? id : 'call_unknown0';
}

function toolOf(raw: unknown): ToolCallT['tool'] {
  const t = (raw as { tool?: unknown })?.tool;
  return typeof t === 'string' && ['list_intel', 'buy_intel', 'set_loadout', 'query_environment', 'report_action', 'query_public_lore', 'recommend_option', 'submit_decision', 'raise_uncertainty', 'draft_intel_listing'].includes(t)
    ? (t as ToolCallT['tool'])
    : 'raise_uncertainty';
}

/**
 * Everything a successful call changes in the session grant. Also used to
 * rebuild a grant by replaying the DM response log, so caps survive restarts.
 */
export function applySuccess(call: ToolCallT, result: unknown, grant: MissionGrant, window: string, leg: number): void {
  commit(call, grant, window, leg);
  register(grant, result);
}

/** Counters move only after a call succeeds. `window` is the phase window the call was made in. */
function commit(call: ToolCallT, grant: MissionGrant, window: string, leg: number): void {
  grant.calls.set(window, (grant.calls.get(window) ?? 0) + 1);
  switch (call.tool) {
    case 'buy_intel':
      grant.spent += grant.listings.get(call.args.listing_id)!.price;
      return;
    case 'set_loadout':
      grant.loadout_set = true;
      return;
    case 'query_environment':
      grant.queries.set(leg, (grant.queries.get(leg) ?? 0) + 1);
      return;
    case 'submit_decision':
      if (call.args.authority.kind === 'player_approval') grant.approvals.get(call.args.authority.approval_id)!.used = true;
      return;
    case 'draft_intel_listing':
      grant.drafted = true;
      return;
  }
}

/** Ids the oracle hands out become usable by this session, and only by it. */
function register(grant: MissionGrant, result: unknown): void {
  if (typeof result !== 'object' || result === null) return;
  const r = result as {
    listings?: { listing_id: string; price: number }[];
    targets?: string[];
    observations?: { claim: { intel_class: string; hazard_code: string } }[];
  };
  for (const l of r.listings ?? []) grant.listings.set(l.listing_id, { price: l.price });
  for (const t of r.targets ?? []) grant.targets.add(t);
  for (const o of r.observations ?? []) grant.observed.add(`${o.claim.intel_class}:${o.claim.hazard_code}`);
}
