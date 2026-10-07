/**
 * What VITRUVIUS knows about one player's agent session (NOR-498). Every id
 * an agent may use must have been issued into this state by the server: a
 * listing it was shown, a branch `look` offered, an approval the player
 * gave. An id the session never issued is denied, whoever it belongs to.
 *
 * Held in memory, and rebuilt from the DM response log on restart
 * (`DmLog.rebuildGrant`, NOR-499), so a restart cannot reset a cap. The
 * off-mission rate limit (`Session.calls`) is hourly and is not rebuilt.
 */

/** A player's single-use approval for one branch, given in the player UI (or over Telegram, NOR-545). */
export interface Approval {
  branch_id: string;
  expires_at: number;
}

export interface MissionGrant {
  /** Set at mission selection, before commissioning. */
  briefing: { loadout_budget: number; spend_cap: number };
  /** Listings shown to this agent by list_intel, with the price shown. */
  listings: Map<string, { price: number }>;
  /** Listing ids this mission has bought. Each sells to it once. */
  bought: Set<string>;
  /** Branch ids `look` offered at a checkpoint. */
  branches: Set<string>;
  /**
   * What the oracle told this run, as `node:time_of_day:weather:class:code`.
   * With the hazards the run met (from the mission log), this bounds what it may list.
   */
  observed: Set<string>;
  /** Player approvals for branches. Single use. */
  approvals: Map<string, Approval>;
  /** Approval ids already spent. Kept apart from `approvals` so the log can mark them before the player's approvals are loaded back. */
  usedApprovals: Set<string>;
  spent: number;
  /** The committed loadout (sizes the pack). Null until set_loadout succeeds. */
  loadout: Record<string, number> | null;
  /** Counters crafted during this mission's prep. */
  crafts: number;
  drafted: boolean;
  /** query_environment calls per checkpoint. */
  queries: Map<number, number>;
  /** Every answered call per phase window, refusals included, for rate limiting. */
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
  /** Calls that touch none of this session's missions (lore, probes at other ids), per hourly window. */
  calls: Map<string, number>;
}

export function newGrant(briefing: MissionGrant['briefing']): MissionGrant {
  return {
    briefing,
    listings: new Map(),
    bought: new Set(),
    branches: new Set(),
    observed: new Set(),
    approvals: new Map(),
    usedApprovals: new Set(),
    spent: 0,
    loadout: null,
    crafts: 0,
    drafted: false,
    queries: new Map(),
    calls: new Map(),
  };
}

export function countCall(calls: Map<string, number>, window: string): void {
  calls.set(window, (calls.get(window) ?? 0) + 1);
}

/** The key a listed claim must match: where, when, and what. */
export const observationKey = (node: string, time_of_day: string, weather: string, intel_class: string, hazard_code: string) =>
  `${node}:${time_of_day}:${weather}:${intel_class}:${hazard_code}`;
