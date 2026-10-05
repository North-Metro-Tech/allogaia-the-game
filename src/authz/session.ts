import type { DECISION_OPTIONS, DECISION_POINTS } from '../protocol/vocab';

/**
 * What VITRUVIUS knows about one player's agent session (NOR-498). Every id
 * an agent may use must have been issued into this state by the server: a
 * listing it was shown, a target the oracle offered, an approval the player
 * gave. An id the session never issued is denied, whoever it belongs to.
 *
 * Held in memory, and rebuilt from the DM response log on restart
 * (`DmLog.rebuildGrant`, NOR-499), so a restart cannot reset a cap.
 */

type Point = (typeof DECISION_POINTS)[number];
type Option = (typeof DECISION_OPTIONS)[number];

export interface Approval {
  point: Point;
  option: Option;
  expires_at: number;
  used: boolean;
}

export interface MissionGrant {
  /** Set at mission selection, before commissioning. */
  briefing: { loadout_budget: number; spend_cap: number };
  /** Listings shown to this agent by list_intel, with the price shown. */
  listings: Map<string, { price: number }>;
  /** Targets the oracle offered in this mission. */
  targets: Set<string>;
  /** Hazards this run actually observed, as `class:code`. Bounds what it may later list. */
  observed: Set<string>;
  /** Player approvals for decisions. Single use. */
  approvals: Map<string, Approval>;
  spent: number;
  loadout_set: boolean;
  drafted: boolean;
  /** query_environment calls per leg. */
  queries: Map<number, number>;
  /** All calls per phase window, for rate limiting. */
  calls: Map<string, number>;
}

export interface Session {
  session_id: string;
  player_id: string;
  /** The player's agent (Jace in Phase 1). Every oracle answer is logged against it. */
  agent_id: string;
  /** Public-lore clearance. Topics above it are denied. */
  clearance: number;
  missions: Map<string, MissionGrant>;
}

export function newGrant(briefing: MissionGrant['briefing']): MissionGrant {
  return {
    briefing,
    listings: new Map(),
    targets: new Set(),
    observed: new Set(),
    approvals: new Map(),
    spent: 0,
    loadout_set: false,
    drafted: false,
    queries: new Map(),
    calls: new Map(),
  };
}
