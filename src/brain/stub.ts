import type { Perception } from '../world/types';
import type { Brain } from './brain';

/** Deterministic rules: walk to the Mission Terminal, inspect it, list the mission, then wait. */
export class StubBrain implements Brain {
  readonly id = 'stub';

  async decide(p: Perception): Promise<unknown> {
    const terminal = p.objects.find((o) => o.id === 'mission-terminal');
    if (!terminal || terminal.state === 'mission-listed') return { kind: 'wait' };

    if (terminal.at === p.agent.at) {
      return { kind: 'interact', target: terminal.id, verb: terminal.state === 'idle' ? 'inspect' : 'use' };
    }
    const next = p.exits.includes(terminal.at) ? terminal.at : 'corridor';
    return { kind: 'move', to: next };
  }
}
