import type { DECISION_OPTIONS } from '../protocol/vocab';
import { DECISION_POINTS } from '../protocol/vocab';
import type { DecisionAuthorityT, MissionEventT, NewEvent, OutcomeTier } from './events';

/**
 * Mission state machine (NOR-500, mission-structure-spec.md).
 *
 *   commissioned -> deployed(leg 1) -> decision_pending(approach)
 *                -> deployed(leg 2) -> decision_pending(engage)
 *                -> deployed(leg 3) -> decision_pending(extract)
 *                -> resolving -> resolved
 *
 * A Withdraw at any decision point goes straight to resolving.
 *
 * Everything here is pure and deterministic: state is a fold over events,
 * and the next events depend only on the state, the clock value passed in
 * and the command. Timed transitions are stamped with the time they were
 * due, not the time they were noticed, so catching up after downtime
 * produces the same log as running live.
 */

type Point = (typeof DECISION_POINTS)[number];
type Option = (typeof DECISION_OPTIONS)[number];

export type MissionStatus = 'commissioned' | 'deployed' | 'decision_pending' | 'resolving' | 'resolved';

export interface MissionState {
  mission_id: string;
  status: MissionStatus;
  seq: number;
  commissioned_at: number;
  stake: number;
  seed_commit: string;
  default_rule: { rule_id: string; option: 'cautious' } | null;
  min_resolve_at: number;
  leg: number;
  leg_ends_at: number | null;
  pending_point: Point | null;
  hold_until: number | null;
  resolve_at: number | null;
  decisions: { point: Point; option: Option; authority: DecisionAuthorityT; at: number }[];
  outcome: { tier: OutcomeTier; seed: string; at: number } | null;
}

export interface Timing {
  legMs: number;
  holdMs: number;
}

export class MissionError extends Error {
  constructor(
    readonly code:
      | 'unknown_mission'
      | 'wrong_phase'
      | 'approval_required'
      | 'invalid_event'
      | 'log_corrupt'
      | 'conflict'
      | 'over_capacity'
      | 'insufficient_materials'
      | 'craft_cap',
    message: string,
  ) {
    super(message);
  }
}

export function fold(events: readonly MissionEventT[]): MissionState {
  const [first, ...rest] = events;
  if (!first || first.type !== 'mission_commissioned') throw new MissionError('log_corrupt', 'log must start with mission_commissioned');
  let s: MissionState = {
    mission_id: first.mission_id,
    status: 'commissioned',
    seq: first.seq,
    commissioned_at: first.at,
    stake: first.stake,
    seed_commit: first.seed_commit,
    default_rule: first.default_rule,
    min_resolve_at: first.min_resolve_at,
    leg: 0,
    leg_ends_at: null,
    pending_point: null,
    hold_until: null,
    resolve_at: null,
    decisions: [],
    outcome: null,
  };
  for (const e of rest) s = apply(s, e);
  return s;
}

/** Applies one event. Rejects any event that is not legal from the current state. */
export function apply(s: MissionState, e: MissionEventT): MissionState {
  if (e.seq !== s.seq + 1) throw new MissionError('log_corrupt', `expected seq ${s.seq + 1}, got ${e.seq}`);
  const next = { ...s, seq: e.seq };
  const illegal = () => new MissionError('invalid_event', `${e.type} not allowed in ${s.status}`);

  switch (e.type) {
    case 'mission_commissioned':
      throw illegal();
    case 'leg_started':
      if (!(s.status === 'commissioned' || s.status === 'deployed' || s.status === 'decision_pending')) throw illegal();
      if (e.leg !== s.leg + 1) throw illegal();
      return { ...next, status: 'deployed', leg: e.leg, leg_ends_at: e.ends_at, pending_point: null, hold_until: null };
    case 'decision_requested':
      if (s.status !== 'deployed' || e.point !== DECISION_POINTS[s.leg - 1]) throw illegal();
      return { ...next, status: 'decision_pending', pending_point: e.point, hold_until: e.hold_until, leg_ends_at: null };
    case 'decision_made':
      if (s.status !== 'decision_pending' || e.point !== s.pending_point) throw illegal();
      return { ...next, decisions: [...s.decisions, { point: e.point, option: e.option, authority: e.authority, at: e.at }] };
    case 'resolution_scheduled':
      if (s.status !== 'decision_pending') throw illegal();
      return { ...next, status: 'resolving', pending_point: null, hold_until: null, resolve_at: e.resolve_at };
    case 'mission_resolved':
      if (s.status !== 'resolving') throw illegal();
      return { ...next, status: 'resolved', outcome: { tier: e.tier, seed: e.seed, at: e.at } };
  }
}

export interface Resolve {
  (s: MissionState): { tier: OutcomeTier; seed: string };
}

/**
 * All timed transitions that are due at `now`, chained: after downtime this
 * can walk several steps (leg ends, hold expires, next leg starts ...).
 */
export function advance(s: MissionState, now: number, timing: Timing, resolve: Resolve): NewEvent[] {
  const out: NewEvent[] = [];
  let cur = s;
  const emit = (e: NewEvent) => {
    out.push(e);
    cur = apply(cur, { ...e, seq: cur.seq + 1 } as MissionEventT);
  };
  const id = s.mission_id;

  for (;;) {
    if (cur.status === 'commissioned') {
      emit({ type: 'leg_started', mission_id: id, at: cur.commissioned_at, leg: 1, ends_at: cur.commissioned_at + timing.legMs });
    } else if (cur.status === 'deployed' && cur.leg_ends_at !== null && now >= cur.leg_ends_at) {
      const t = cur.leg_ends_at;
      emit({ type: 'decision_requested', mission_id: id, at: t, point: DECISION_POINTS[cur.leg - 1]!, hold_until: t + timing.holdMs });
    } else if (cur.status === 'decision_pending' && !decided(cur) && cur.hold_until !== null && now >= cur.hold_until) {
      // Missed check-in: apply the pre-authorised Low-risk default, or withdraw. Never anything riskier.
      const t = cur.hold_until;
      const rule = cur.default_rule;
      emit({
        type: 'decision_made',
        mission_id: id,
        at: t,
        point: cur.pending_point!,
        option: rule ? rule.option : 'withdraw',
        authority: rule ? { kind: 'pre_authorised_default', rule_id: rule.rule_id } : { kind: 'hold_expired' },
      });
    } else if (cur.status === 'decision_pending' && decided(cur)) {
      const last = cur.decisions[cur.decisions.length - 1]!;
      if (last.option === 'withdraw' || last.point === 'extract') {
        emit({
          type: 'resolution_scheduled',
          mission_id: id,
          at: last.at,
          reason: last.option === 'withdraw' ? 'withdraw' : 'all_decisions',
          resolve_at: Math.max(last.at, cur.min_resolve_at),
        });
      } else {
        emit({ type: 'leg_started', mission_id: id, at: last.at, leg: cur.leg + 1, ends_at: last.at + timing.legMs });
      }
    } else if (cur.status === 'resolving' && cur.resolve_at !== null && now >= cur.resolve_at) {
      emit({ type: 'mission_resolved', mission_id: id, at: cur.resolve_at, ...resolve(cur) });
    } else {
      return out;
    }
  }
}

/** A decision submitted through the agent tool call (NOR-497 submit_decision). */
export function submitDecision(
  s: MissionState,
  cmd: { point: Point; option: Option; authority: DecisionAuthorityT },
  now: number,
): NewEvent {
  if (s.status !== 'decision_pending' || decided(s) || cmd.point !== s.pending_point) {
    throw new MissionError('wrong_phase', `no open decision for ${cmd.point}`);
  }
  if (cmd.authority.kind === 'hold_expired') throw new MissionError('approval_required', 'hold_expired is system-only');
  if (cmd.authority.kind === 'pre_authorised_default') {
    const rule = s.default_rule;
    if (!rule || rule.rule_id !== cmd.authority.rule_id || rule.option !== cmd.option) {
      throw new MissionError('approval_required', 'default rule does not cover this option');
    }
  }
  // player_approval ids are checked against session state by the authorisation layer (NOR-498).
  return { type: 'decision_made', mission_id: s.mission_id, at: now, ...cmd };
}

function decided(s: MissionState): boolean {
  return s.decisions.some((d) => d.point === s.pending_point);
}
