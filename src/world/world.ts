import type {
  Action,
  ObjectId,
  ObjectView,
  RejectReason,
  TerminalState,
  Verb,
  WaypointId,
  WorldEvent,
} from './types';

// STA HQ floor: bay <-> corridor <-> terminal.
const ADJACENT: Record<WaypointId, WaypointId[]> = {
  bay: ['corridor'],
  corridor: ['bay', 'terminal'],
  terminal: ['corridor'],
};

/**
 * Headless world model. No Phaser import: the same code can run in the
 * browser for presentation or on the server as the authority.
 */
export class World {
  agentAt: WaypointId;
  private objects: Map<ObjectId, ObjectView>;

  constructor(start: WaypointId = 'bay') {
    this.agentAt = start;
    this.objects = new Map([
      ['mission-terminal', { id: 'mission-terminal', at: 'terminal', state: 'idle' }],
    ]);
  }

  exits(): WaypointId[] {
    return [...ADJACENT[this.agentAt]];
  }

  objectViews(): ObjectView[] {
    return [...this.objects.values()].map((o) => ({ ...o }));
  }

  /** Applies an already-validated action, or rejects it on world rules. */
  apply(action: Action): WorldEvent {
    switch (action.kind) {
      case 'wait':
        return { type: 'waited' };
      case 'move': {
        if (!ADJACENT[this.agentAt].includes(action.to)) return reject('not-adjacent');
        const from = this.agentAt;
        this.agentAt = action.to;
        return { type: 'moved', from, to: action.to };
      }
      case 'interact': {
        const obj = this.objects.get(action.target);
        if (!obj) return reject('unknown-object');
        if (obj.at !== this.agentAt) return reject('out-of-reach');
        obj.state = nextTerminalState(obj.state, action.verb);
        return { type: 'interacted', target: obj.id, verb: action.verb, state: obj.state };
      }
    }
  }
}

function nextTerminalState(state: TerminalState, verb: Verb): TerminalState {
  if (verb === 'inspect') return state === 'idle' ? 'inspected' : state;
  return 'mission-listed';
}

function reject(reason: RejectReason): WorldEvent {
  return { type: 'rejected', reason };
}
