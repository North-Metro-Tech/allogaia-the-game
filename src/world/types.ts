// Closed, typed vocabulary between the player agent and the world.
// Nothing here carries free text that a planner could read as instructions
// (ADR-CG-013 as amended, ADR-CG-016): ids and enums only.

export const WAYPOINTS = ['bay', 'corridor', 'terminal'] as const;
export type WaypointId = (typeof WAYPOINTS)[number];

export const OBJECT_IDS = ['mission-terminal'] as const;
export type ObjectId = (typeof OBJECT_IDS)[number];

export const VERBS = ['inspect', 'use'] as const;
export type Verb = (typeof VERBS)[number];

export type TerminalState = 'idle' | 'inspected' | 'mission-listed';

export type Action =
  | { kind: 'move'; to: WaypointId }
  | { kind: 'interact'; target: ObjectId; verb: Verb }
  | { kind: 'wait' };

export type RejectReason =
  | 'malformed'
  | 'unknown-kind'
  | 'unknown-waypoint'
  | 'unknown-object'
  | 'unknown-verb'
  | 'not-adjacent'
  | 'out-of-reach'
  | 'budget-exhausted'
  | 'brain-error'
  | 'brain-timeout';

export type ActionResult =
  | { ok: true; action: Action }
  | { ok: false; reason: RejectReason };

export interface ObjectView {
  id: ObjectId;
  at: WaypointId;
  state: TerminalState;
}

/** Everything the agent is allowed to know on a tick. */
export interface Perception {
  tick: number;
  agent: { at: WaypointId; actionsLeft: number };
  exits: WaypointId[];
  objects: ObjectView[];
  last: ActionResult | null;
}

/** What presentation (or a server log) sees after each step. */
export type WorldEvent =
  | { type: 'moved'; from: WaypointId; to: WaypointId }
  | { type: 'interacted'; target: ObjectId; verb: Verb; state: TerminalState }
  | { type: 'waited' }
  | { type: 'rejected'; reason: RejectReason };
