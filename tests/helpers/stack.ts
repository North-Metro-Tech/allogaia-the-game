import { Gate } from '../../src/authz/gate';
import { newGrant, type Session } from '../../src/authz/session';
import { Broker, type RejectEntry } from '../../src/broker/broker';
import { MarketEvent, type MarketEventT, type NewMarketEvent } from '../../src/broker/market';
import { seasonEndsAt } from '../../src/content/calendar';
import { Debrief } from '../../src/debrief/debrief';
import { MemoryGraphWriter } from '../../src/debrief/graph';
import { DmLog } from '../../src/dmlog/dmlog';
import { generateSigningKey } from '../../src/intel/keys';
import { RouteEvent, type NewRouteEvent, type RouteEventT } from '../../src/mission/route/events';
import { RouteMissionService, type MissionRequestT } from '../../src/mission/route/service';
import { MemoryEventStore, type EventStore } from '../../src/mission/store';
import { PROTOCOL, type ToolResultT } from '../../src/protocol/agentTools';
import { StashEvent, StashService, type NewStashEvent, type StashEventT } from '../../src/stash/stash';
import { FULL, MINE, oracle as cannedOracle, PLAYER, season, world } from './world';

/**
 * The whole server side on one injected clock: route missions, stash, the Gate with its DM
 * response log, the broker, the graph port and the debrief. For end-to-end tests now, and the
 * NOR-508 harness later.
 */

export const SEASON_ID = 'ssn_s01hollow';
export const H = 60 * 60 * 1000;
/** Daytime, clear, on Helios day 0. */
export const T0 = season.start + 30 * 60 * 1000;
/** A mission id whose seeded run meets wary miners at the Bazaar and a sandstorm at the Red Sand Sea. */
export const MET = 'msn_probe00003';
export const vitruvius = generateSigningKey();
export const playerKey = generateSigningKey();

export function stack(opts: { routeStore?: EventStore<RouteEventT, NewRouteEvent>; marketStore?: EventStore<MarketEventT, NewMarketEvent>; dmLog?: DmLog; graph?: MemoryGraphWriter } = {}) {
  const clock = { t: T0 };
  const now = () => clock.t;
  const routeStore = opts.routeStore ?? new MemoryEventStore<RouteEventT, NewRouteEvent>(RouteEvent);
  const stashStore = new MemoryEventStore<StashEventT, NewStashEvent>(StashEvent);
  const stash = new StashService({ store: stashStore, world, now });
  const dmLog = opts.dmLog ?? new DmLog({ playerKey: 'test-player-key' });
  const rejects: RejectEntry[] = [];
  const broker = new Broker({ store: opts.marketStore ?? new MemoryEventStore<MarketEventT, NewMarketEvent>(MarketEvent), season_id: SEASON_ID, closes_at: seasonEndsAt(season), oracleKey: vitruvius.publicKey, now, logReject: (e) => rejects.push(e) });
  const graph = opts.graph ?? new MemoryGraphWriter();
  const keys = new Map<string, string>([[PLAYER, playerKey.publicKey]]);
  const debrief = new Debrief({ missions: routeStore, dmLog, broker, graph, season, season_id: SEASON_ID, oracleKey: vitruvius.privateKey, authorKey: (p) => keys.get(p) ?? null });
  const errors: [string, unknown][] = [];
  const svc = new RouteMissionService({ store: routeStore, world, season, now, secret: 'stack-secret', stash, onResolved: (s) => debrief.settle(s), onError: (id, err) => errors.push([id, err]) });
  const execute = cannedOracle(svc, stash, now);
  const gate = new Gate({ mission: (id) => (routeStore.read(id).length ? svc.get(id) : null), season, lore: new Map(), now, logDenial: () => {}, dmLog });
  const session: Session = { session_id: 'ses_jace', player_id: PLAYER, agent_id: 'agt_jacecalder', clearance: 0, missions: new Map(), calls: new Map() };

  let calls = 0;
  let approvals = 0;
  const call = (tool: string, args: Record<string, unknown>): ToolResultT =>
    gate.handle({ protocol: PROTOCOL, call_id: `call_${String(++calls).padStart(8, '0')}`, tool, args }, session, execute);
  const commission = (over: Partial<MissionRequestT> = {}) => {
    const req = { mission_id: MINE, mission_def_id: 'mdef_explore_shaft_seven', season_id: SEASON_ID, player_id: PLAYER, stake: 50, loadout: FULL, depart: 'now', standing_orders: null, ...over } as MissionRequestT;
    session.missions.set(req.mission_id, newGrant({ loadout_budget: 10, spend_cap: 100 }));
    return svc.commission(req);
  };
  /** At a checkpoint: look, then take the first branch of `kind` with a fresh player approval. */
  const take = (missionId: string, kind: string) => {
    const seen = call('look', { mission_id: missionId });
    if (!seen.ok || seen.tool !== 'look') throw new Error(`look refused: ${seen.ok ? '' : seen.error}`);
    const b = seen.result.branches.find((x) => x.kind === kind);
    if (!b) throw new Error(`no ${kind} branch`);
    const approval_id = `apr_${String(++approvals).padStart(8, '0')}`;
    session.missions.get(missionId)!.approvals.set(approval_id, { branch_id: b.branch_id, expires_at: clock.t + H });
    return call('choose_branch', { mission_id: missionId, branch_id: b.branch_id, approval_id });
  };
  /** Let game time pass, then tick. */
  const wait = (ms: number) => {
    clock.t += ms;
    return svc.tick();
  };
  return { clock, routeStore, stashStore, stash, dmLog, broker, graph, keys, debrief, svc, gate, session, call, commission, take, wait, errors, rejects };
}

/**
 * The reference run: two checkpoints questioned, then a withdrawal, then the tick that debriefs it.
 * At the Bazaar (day): look, query, recommend, continue. At the Red Sand Sea: look, query, withdraw.
 */
export function playedRun(s = stack(), missionId = MINE) {
  s.commission({ mission_id: missionId });
  s.call('query_environment', { mission_id: missionId, aspect: 'environment' });
  const seen = s.call('look', { mission_id: missionId });
  if (seen.ok && seen.tool === 'look') s.call('recommend_branch', { mission_id: missionId, branch_id: seen.result.branches[0]!.branch_id, confidence: 'high', rationale: ['hazard_covered'] });
  s.take(missionId, 'continue');
  s.wait(2 * H);
  s.call('query_environment', { mission_id: missionId, aspect: 'fauna_flora' });
  s.take(missionId, 'withdraw');
  return s;
}
