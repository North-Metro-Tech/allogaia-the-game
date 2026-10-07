import { conditionsAt, HELIOS_DAY_MS, type Season } from '../../content/calendar';
import { encounter, loot, matches } from '../../content/dm';
import { edgeBetween, neighbours, type WorldT } from '../../content/world';
import { MissionError } from '../errors';
import type { BranchT, ItemsT, OutcomeTier, NewRouteEvent, RouteAuthorityT, RouteEventT, StandingOrdersT } from './events';

/**
 * Route mission state machine (NOR-542; seasonal spec §5).
 *
 *   scheduled -> [depart_at] arrive at the route's first node
 *   arrive    -> roll the node's encounter under the conditions then, fire a
 *                matching counter, and pick up loot that fits the pack
 *             -> overwhelmed? resolve | past deadline? resolve | objective? resolve
 *             -> otherwise open a checkpoint with the real exits
 *   checkpoint -> player approval, standing order, or hold expiry (withdraw);
 *                 risk bands are re-read for leaving now (`exitsAt`)
 *   travel    -> [arrive_at] arrive at the next node
 *
 * Pure and deterministic, like the v0 machine: timed events carry the time
 * they were due, rolls are seeded per visit, so catching up after downtime
 * writes the same log as running live.
 */

export const GAME_HOUR_MS = HELIOS_DAY_MS / 24;
/** Strain at which the agent is overwhelmed. PLACEHOLDER BALANCE (NOR-520). */
export const STRAIN_LIMIT = 6;
const SEVERITY_POINTS = { none: 0, low: 1, moderate: 2, high: 3, lethal: 5 } as const;
/** Which loadout axis mitigates which intel class. PLACEHOLDER (NOR-544, NOR-520). */
const MITIGATED_BY = {
  environment: 'survivability',
  fauna_flora: 'firepower',
  locals: 'charisma',
  psychic_void: 'resistance',
  route_access: 'utility',
} as const;
const RISK_RANK = { low: 0, medium: 1, high: 2 } as const;
/** Pack capacity is PACK_BASE + PACK_PER_UTILITY x utility; kit and loot share it. PLACEHOLDER (loot-and-crafting.md §9). */
export const PACK_BASE = 8;
export const PACK_PER_UTILITY = 2;
/** Strain a counter cancels when it fires. PLACEHOLDER (loot-and-crafting.md §9). */
export const COUNTER_CANCELS = { specific: 2, broad: 1 } as const;

export const packCapacity = (loadout: Record<string, number>) => PACK_BASE + PACK_PER_UTILITY * (loadout.utility ?? 0);
export const units = (items: ItemsT) => Object.values(items).reduce((a, n) => a + n, 0);

export interface RouteState {
  mission_id: string;
  player_id: string;
  seq: number;
  status: 'scheduled' | 'arrived' | 'at_checkpoint' | 'travelling' | 'withdrawing' | 'resolved';
  route: string[];
  objective: string;
  loadout: Record<string, number>;
  depart_at: number;
  deadline: number;
  standing_orders: StandingOrdersT | null;
  seed_commit: string;
  node: string | null;
  last_at: number;
  visits: number;
  strain: number;
  checkpoints: number;
  checkpoint: { node: string; branches: BranchT[]; hold_until: number } | null;
  travelling_to: string | null;
  arrive_at: number | null;
  /** Counters still in the pack, by recipe. */
  kit: Record<string, number>;
  loot: Record<string, number>;
  /** Hazards this run met, where and under which conditions: attested by the log, so listable (seasonal spec §7). */
  met: { node: string; time_of_day: string; weather: string; intel_class: string; hazard_code: string }[];
  outcome: { reason: string; tier: OutcomeTier; seed: string } | null;
}

export interface RouteContext {
  world: WorldT;
  season: Season;
  /** Per-mission seed (revealed at resolution; its hash is committed at commissioning). */
  seed: string;
  holdMs: number;
}

export function fold(events: readonly RouteEventT[], world: WorldT): RouteState {
  const [first, ...rest] = events;
  if (!first || first.type !== 'mission_commissioned') throw new MissionError('log_corrupt', 'log must start with mission_commissioned');
  const def = world.missions.find((m) => m.id === first.mission_def_id);
  if (!def) throw new MissionError('log_corrupt', `unknown mission definition ${first.mission_def_id}`);
  let s: RouteState = {
    mission_id: first.mission_id,
    player_id: first.player_id,
    seq: first.seq,
    status: 'scheduled',
    route: def.route,
    objective: def.objective,
    loadout: first.loadout,
    depart_at: first.depart_at,
    deadline: first.deadline,
    standing_orders: first.standing_orders,
    seed_commit: first.seed_commit,
    node: null,
    last_at: first.at,
    visits: 0,
    strain: 0,
    checkpoints: 0,
    checkpoint: null,
    travelling_to: null,
    arrive_at: null,
    kit: first.kit,
    loot: {},
    met: [],
    outcome: null,
  };
  for (const e of rest) s = apply(s, e);
  return s;
}

export function apply(s: RouteState, e: RouteEventT): RouteState {
  if (e.seq !== s.seq + 1) throw new MissionError('log_corrupt', `expected seq ${s.seq + 1}, got ${e.seq}`);
  const next = { ...s, seq: e.seq, last_at: e.at };
  const illegal = () => new MissionError('invalid_event', `${e.type} not allowed in ${s.status}`);
  switch (e.type) {
    case 'mission_commissioned':
      throw illegal();
    case 'arrived':
      if (s.status !== 'scheduled' && s.status !== 'travelling') throw illegal();
      if (s.status === 'travelling' && e.node !== s.travelling_to) throw illegal();
      return {
        ...next,
        status: 'arrived',
        node: e.node,
        visits: s.visits + 1,
        strain: e.strain,
        travelling_to: null,
        arrive_at: null,
        kit: e.counter_used ? add(s.kit, { [e.counter_used]: -1 }) : s.kit,
        loot: add(s.loot, e.loot),
        met: e.encounter
          ? [...s.met, { node: e.node, time_of_day: e.conditions.time_of_day, weather: e.conditions.weather, intel_class: e.encounter.intel_class, hazard_code: e.encounter.hazard_code }]
          : s.met,
      };
    case 'checkpoint_opened':
      if (s.status !== 'arrived' || e.node !== s.node) throw illegal();
      return { ...next, status: 'at_checkpoint', checkpoints: s.checkpoints + 1, checkpoint: { node: e.node, branches: e.branches, hold_until: e.hold_until } };
    case 'branch_taken': {
      if (s.status !== 'at_checkpoint') throw illegal();
      const b = s.checkpoint!.branches.find((x) => x.branch_id === e.branch_id);
      if (!b) throw illegal();
      if (b.kind === 'withdraw') return { ...next, status: 'withdrawing', checkpoint: null };
      return { ...next, status: 'travelling', checkpoint: null, travelling_to: b.to, arrive_at: e.arrive_at };
    }
    case 'mission_resolved':
      if (s.status !== 'arrived' && s.status !== 'withdrawing') throw illegal();
      return { ...next, status: 'resolved', outcome: { reason: e.reason, tier: e.tier, seed: e.seed } };
  }
}

/** Every timed transition due by `now`, chained. */
export function advance(s: RouteState, now: number, ctx: RouteContext): NewRouteEvent[] {
  const out: NewRouteEvent[] = [];
  let cur = s;
  const emit = (e: NewRouteEvent) => {
    out.push(e);
    cur = apply(cur, { ...e, seq: cur.seq + 1 } as RouteEventT);
  };
  const id = s.mission_id;

  for (;;) {
    if (cur.status === 'scheduled' && now >= cur.depart_at) {
      emit(arrival(cur, cur.route[0]!, cur.depart_at, ctx));
    } else if (cur.status === 'travelling' && cur.arrive_at !== null && now >= cur.arrive_at) {
      emit(arrival(cur, cur.travelling_to!, cur.arrive_at, ctx));
    } else if (cur.status === 'arrived') {
      const t = cur.last_at;
      if (cur.strain >= STRAIN_LIMIT) emit(resolution(cur, 'overwhelmed', t, ctx));
      else if (t > cur.deadline) emit(resolution(cur, 'deadline', t, ctx)); // late at the objective is still late
      else if (cur.node === cur.objective) emit(resolution(cur, 'objective_reached', t, ctx));
      else {
        const branches = branchesAt(cur, t, ctx);
        emit({ type: 'checkpoint_opened', mission_id: id, at: t, node: cur.node!, branches, hold_until: t + ctx.holdMs });
        const pick = standingOrderPick(cur.standing_orders, branches);
        if (pick) emit(take(cur, pick, { kind: 'standing_order', rule_id: cur.standing_orders!.rule_id }, t));
      }
    } else if (cur.status === 'at_checkpoint' && now >= cur.checkpoint!.hold_until) {
      // Missed check-in and no standing order covered it: withdraw. Never anything riskier.
      const w = cur.checkpoint!.branches.find((b) => b.kind === 'withdraw')!;
      emit(take(cur, w, { kind: 'hold_expired' }, cur.checkpoint!.hold_until));
    } else if (cur.status === 'withdrawing') {
      emit(resolution(cur, 'withdrew', cur.last_at, ctx));
    } else {
      return out;
    }
  }
}

/**
 * The open checkpoint's exits, with risk bands for leaving at `now`. A
 * checkpoint can wait hours for the player while day turns to night, so the
 * bands stored when it opened go stale; this is what `look` shows.
 */
export function exitsAt(s: RouteState, now: number, ctx: RouteContext): BranchT[] {
  if (s.status !== 'at_checkpoint') throw new MissionError('wrong_phase', 'no open checkpoint');
  return s.checkpoint!.branches.map((b) => (b.to === null ? b : { ...b, risk: riskOf(ctx, b.to, now + b.travel_ms) }));
}

/** A branch chosen by the player (through an approval) or by a standing order the server checks against the risk now. */
export function decide(s: RouteState, branchId: string, authority: RouteAuthorityT, now: number, ctx: RouteContext): NewRouteEvent {
  if (s.status !== 'at_checkpoint') throw new MissionError('wrong_phase', 'no open checkpoint');
  const b = exitsAt(s, now, ctx).find((x) => x.branch_id === branchId);
  if (!b) throw new MissionError('wrong_phase', `unknown branch ${branchId}`);
  if (authority.kind === 'hold_expired') throw new MissionError('approval_required', 'hold_expired is system-only');
  if (authority.kind === 'standing_order') {
    const ok = s.standing_orders?.rule_id === authority.rule_id && standingOrderPick(s.standing_orders, [b]) === b;
    if (!ok) throw new MissionError('approval_required', 'standing orders do not cover this branch');
  }
  return take(s, b, authority, now);
}

function take(s: RouteState, b: BranchT, authority: RouteAuthorityT, t: number): NewRouteEvent {
  return {
    type: 'branch_taken',
    mission_id: s.mission_id,
    at: t,
    branch_id: b.branch_id,
    authority,
    arrive_at: b.kind === 'withdraw' ? null : t + b.travel_ms,
  };
}

function arrival(s: RouteState, node: string, t: number, ctx: RouteContext): NewRouteEvent {
  const c = conditionsAt(ctx.season, t);
  const visit = `${s.mission_id}:${s.visits + 1}`;
  const enc = encounter(ctx.world, node, c, ctx.seed, visit);
  const axis = enc ? MITIGATED_BY[enc.intel_class] : null;
  let points = enc ? Math.max(0, SEVERITY_POINTS[enc.severity] - Math.floor((s.loadout[axis!] ?? 0) / 2)) : 0;

  // Counters reduce strain after the roll; they never change the odds (loot-and-crafting.md §5).
  let counter_used: string | null = null;
  if (enc && points > 0) {
    const packed = ctx.world.recipes.filter((r) => (s.kit[r.id] ?? 0) > 0);
    const hit = packed.find((r) => r.kind === 'specific' && r.matches === enc.hazard_code) ?? packed.find((r) => r.kind === 'broad' && r.matches === enc.intel_class);
    if (hit) {
      counter_used = hit.id;
      points = Math.max(0, points - COUNTER_CANCELS[hit.kind]);
    }
  }

  // Loot fills what room is left in the pack; the rest stays where it was found.
  let free = packCapacity(s.loadout) - units(s.kit) + (counter_used ? 1 : 0) - units(s.loot);
  const taken: Record<string, number> = {};
  let left_behind = 0;
  for (const d of loot(ctx.world, node, c, ctx.seed, visit, enc?.encounter_id ?? null)) {
    const n = Math.min(d.qty, Math.max(0, free));
    if (n > 0) taken[d.material] = (taken[d.material] ?? 0) + n;
    free -= n;
    left_behind += d.qty - n;
  }
  return { type: 'arrived', mission_id: s.mission_id, at: t, node, conditions: c, encounter: enc, counter_used, strain: s.strain + points, loot: taken, left_behind };
}

/** Adds counts, dropping any that reach zero. */
export function add(a: Record<string, number>, b: Record<string, number>): Record<string, number> {
  const out = { ...a };
  for (const [k, n] of Object.entries(b)) {
    const v = (out[k] ?? 0) + n;
    if (v > 0) out[k] = v;
    else delete out[k];
  }
  return out;
}

/** The real exits from a node, each with a risk band read from the destination's live encounters. */
export function branchesAt(s: RouteState, t: number, ctx: RouteContext): BranchT[] {
  const node = s.node!;
  const onPath = s.route.includes(node);
  const idx = s.route.indexOf(node);
  const tag = (i: number) => `br_${s.checkpoints + 1}x${i.toString(36)}`;
  const exits = neighbours(ctx.world, node).map((to, i): BranchT => {
    const travel_ms = Math.round(edgeBetween(ctx.world, node, to)!.travel_hours * GAME_HOUR_MS);
    const kind: BranchT['kind'] = onPath
      ? to === s.route[idx + 1]
        ? 'continue'
        : s.route.includes(to)
          ? 'backtrack'
          : 'detour'
      : s.route.includes(to)
        ? 'return'
        : 'detour';
    return { branch_id: tag(i), kind, to, risk: riskOf(ctx, to, t + travel_ms), travel_ms };
  });
  return [...exits, { branch_id: tag(exits.length), kind: 'withdraw', to: null, risk: 'low', travel_ms: 0 }];
}

function riskOf(ctx: RouteContext, nodeId: string, arriveAt: number): BranchT['risk'] {
  const c = conditionsAt(ctx.season, arriveAt);
  const live = ctx.world.nodes.find((n) => n.id === nodeId)!.encounters.filter((e) => matches(e.when, c));
  const worst = Math.max(0, ...live.map((e) => SEVERITY_POINTS[e.severity]));
  return worst >= 3 ? 'high' : worst === 2 ? 'medium' : 'low';
}

/** v1 standing orders: keep moving along the path (or back to it) within the risk band. Else park. */
function standingOrderPick(orders: StandingOrdersT | null, branches: BranchT[]): BranchT | undefined {
  if (!orders) return undefined;
  for (const kind of ['continue', 'return'] as const) {
    const b = branches.find((x) => x.kind === kind && RISK_RANK[x.risk] <= RISK_RANK[orders.max_risk]);
    if (b) return b;
  }
  return undefined;
}

// PLACEHOLDER BALANCE (NOR-520): only makes the loop resolve.
function tierFor(reason: string, strain: number): OutcomeTier {
  if (reason === 'overwhelmed') return 'critical_failure';
  if (reason === 'deadline') return 'failure';
  if (reason === 'withdrew') return strain <= 2 ? 'partial_success' : 'failure';
  return strain === 0 ? 'critical_success' : strain <= 2 ? 'success' : strain <= 4 ? 'partial_success' : 'failure';
}

function resolution(s: RouteState, reason: 'objective_reached' | 'withdrew' | 'deadline' | 'overwhelmed', t: number, ctx: RouteContext): NewRouteEvent {
  return { type: 'mission_resolved', mission_id: s.mission_id, at: t, reason, tier: tierFor(reason, s.strain), seed: ctx.seed, loot: s.loot, kit_returned: s.kit };
}
