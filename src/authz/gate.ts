import { conditionsAt, type Season, type TimeOfDay, type Weather } from '../content/calendar';
import { MissionError } from '../mission/errors';
import type { RouteState } from '../mission/route/machine';
import { parseToolCall, PROTOCOL, ToolResult, TOOL_NAMES, type ToolCallT, type ToolResultT } from '../protocol/agentTools';
import type { ERROR_CODES } from '../protocol/vocab';
import { authorise, offMissionWindow, phaseWindow, PUBLIC_ERROR, type AuthContext, type DenialReason } from './authorise';
import { countCall, observationKey, type MissionGrant, type Session } from './session';

/** Same privacy rules as the DM log: no player id, no agent free text. */
export interface DenialEntry {
  at: number;
  session_id: string;
  agent_id: string;
  call_id: string | null;
  /** A known tool name, or null. */
  tool: ToolCallT['tool'] | null;
  reason: DenialReason | 'invalid_schema' | `mission_${MissionError['code']}`;
}

/** Where the run was and under which conditions when a call was answered. Null away from a checkpoint. */
export interface CallContext {
  node_id: string;
  time_of_day: TimeOfDay;
  weather: Weather;
}

export interface DmRecord {
  session: Session;
  call: ToolCallT;
  /** Null when the oracle acted but its result broke the contract, so nothing was sent. */
  response: ToolResultT | null;
  window: string;
  checkpoint: number;
  context: CallContext | null;
  at: number;
}

export interface GateDeps {
  mission: (missionId: string) => RouteState | null;
  /** The season's calendar, for the conditions at a checkpoint. */
  season: Season;
  lore: ReadonlyMap<string, number>;
  now: () => number;
  /** Append-only denial log. The reason is recorded here and nowhere else. */
  logDenial: (e: DenialEntry) => void;
  /** Hash-chained record of every oracle answer (NOR-499). Rate-limited refusals go to the denial log only. */
  dmLog?: { record(e: DmRecord): void };
}

type Execute = (call: ToolCallT) => unknown;
type ErrorCode = (typeof ERROR_CODES)[number];

/** Engine refusals the agent may learn about; everything else is a coarse wrong_phase or unknown_id. */
const ENGINE_ERROR: Partial<Record<MissionError['code'], ErrorCode>> = {
  approval_required: 'approval_required',
  insufficient_materials: 'insufficient_materials',
  craft_cap: 'craft_limit_reached',
  over_capacity: 'pack_capacity_exceeded',
  unknown_mission: 'unknown_id',
  invalid_event: 'unknown_id',
};

/**
 * The single door from an agent to VITRUVIUS: parse (NOR-497), authorise
 * (NOR-498), execute, then commit counters. Denials get a coarse public code;
 * the detailed reason only reaches the log. Every answered call counts
 * against the rate limit, refusals included.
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
    // Only this session's own missions are read here: a probe at someone else's id must not pull their state into our log.
    const grant = 'mission_id' in call.args ? session.missions.get(call.args.mission_id) : undefined;
    const before = grant ? this.deps.mission((call.args as { mission_id: string }).mission_id) : null;
    const where = { window: phaseWindow(before), checkpoint: before?.checkpoints ?? 0, context: this.context(before, now) };

    const ctx: AuthContext = { session, mission: this.deps.mission, lore: this.deps.lore, now };
    const verdict = authorise(call, ctx);
    if (verdict.ok === false && verdict.reason === 'rate_limited') {
      // Not counted and not on the DM log: a flooding agent cannot grow the log past the cap.
      this.log(session, now, call, verdict.reason);
      return fail(call, PUBLIC_ERROR.rate_limited);
    }
    if (grant) countCall(grant.calls, where.window);
    else countCall(session.calls, offMissionWindow(now));
    if (!verdict.ok) {
      this.log(session, now, call, verdict.reason);
      return this.record(session, call, fail(call, PUBLIC_ERROR[verdict.reason]), where, now);
    }

    let result: unknown;
    try {
      result = execute(call);
    } catch (err) {
      if (!(err instanceof MissionError)) throw err;
      this.log(session, now, call, `mission_${err.code}`);
      return this.record(session, call, fail(call, ENGINE_ERROR[err.code] ?? 'wrong_phase'), where, now);
    }
    // The oracle is trusted, but its output still has to match the contract:
    // this is what keeps narrative or stray fields from leaking to an agent.
    const response = ToolResult.safeParse({ protocol: PROTOCOL, call_id: call.call_id, tool: call.tool, ok: true, result });
    if (!response.success) {
      // The engine has already acted, so its counters move and the log shows it; the result itself is never sent.
      if (grant) commitCounters(call, grant, where.checkpoint);
      this.record(session, call, null, where, now);
      throw response.error;
    }
    if (grant) applySuccess(call, result, grant, where.checkpoint, where.context);
    return this.record(session, call, response.data, where, now);
  }

  private context(m: RouteState | null, at: number): CallContext | null {
    if (!m || m.status !== 'at_checkpoint' || !m.node) return null;
    const c = conditionsAt(this.deps.season, at);
    return { node_id: m.node, time_of_day: c.time_of_day, weather: c.weather };
  }

  /** Every answer to a well-formed call, refusals included, goes on the DM response log (NOR-499). */
  private record<R extends ToolResultT | null>(session: Session, call: ToolCallT, response: R, where: Pick<DmRecord, 'window' | 'checkpoint' | 'context'>, at: number): R {
    this.deps.dmLog?.record({ session, call, response, ...where, at });
    return response;
  }

  private log(session: Session, at: number, raw: unknown, reason: DenialEntry['reason']): void {
    this.deps.logDenial({
      at,
      session_id: session.session_id,
      agent_id: session.agent_id,
      call_id: callIdOf(raw) === 'call_unknown0' ? null : callIdOf(raw),
      tool: knownTool(raw),
      reason,
    });
  }
}

function fail(call: ToolCallT, error: ErrorCode): ToolResultT {
  return { protocol: PROTOCOL, call_id: call.call_id, tool: call.tool, ok: false, error };
}

/** Echo a call id back only if it is well-formed; never echo arbitrary agent text. */
function callIdOf(raw: unknown): string {
  const id = (raw as { call_id?: unknown })?.call_id;
  return typeof id === 'string' && /^call_[a-z0-9]{8,26}$/.test(id) ? id : 'call_unknown0';
}

/** A tool name only if it is one we know; never arbitrary agent text. */
function knownTool(raw: unknown): ToolCallT['tool'] | null {
  const t = (raw as { tool?: unknown })?.tool;
  return typeof t === 'string' && (TOOL_NAMES as string[]).includes(t) ? (t as ToolCallT['tool']) : null;
}

function toolOf(raw: unknown): ToolCallT['tool'] {
  return knownTool(raw) ?? 'raise_uncertainty';
}

/**
 * Everything a successful call changes in the session grant. Also used to
 * rebuild a grant by replaying the DM response log, so caps survive restarts.
 */
export function applySuccess(call: ToolCallT, result: unknown, grant: MissionGrant, checkpoint: number, context: CallContext | null): void {
  commitCounters(call, grant, checkpoint);
  register(grant, result, context);
}

/** Counters move only once the oracle has acted on a call. */
export function commitCounters(call: ToolCallT, grant: MissionGrant, checkpoint: number): void {
  switch (call.tool) {
    case 'buy_intel':
      grant.spent += grant.listings.get(call.args.listing_id)!.price;
      grant.bought.add(call.args.listing_id);
      return;
    case 'set_loadout':
      grant.loadout = call.args.allocation;
      return;
    case 'craft':
      grant.crafts += call.args.count;
      return;
    case 'query_environment':
      grant.queries.set(checkpoint, (grant.queries.get(checkpoint) ?? 0) + 1);
      return;
    case 'choose_branch':
      grant.usedApprovals.add(call.args.approval_id);
      return;
    case 'draft_intel_listing':
      grant.drafted = true;
      return;
  }
}

/** Ids the oracle hands out become usable by this session, and only by it. Observations are pinned to where and when. */
function register(grant: MissionGrant, result: unknown, context: CallContext | null): void {
  if (typeof result !== 'object' || result === null) return;
  const r = result as {
    listings?: { listing_id: string; price: number }[];
    branches?: { branch_id: string }[];
    observations?: { claim: { intel_class: string; hazard_code: string } }[];
  };
  for (const l of r.listings ?? []) grant.listings.set(l.listing_id, { price: l.price });
  for (const b of r.branches ?? []) grant.branches.add(b.branch_id);
  if (context) {
    for (const o of r.observations ?? []) grant.observed.add(observationKey(context.node_id, context.time_of_day, context.weather, o.claim.intel_class, o.claim.hazard_code));
  }
}
