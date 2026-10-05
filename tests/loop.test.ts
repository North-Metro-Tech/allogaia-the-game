import { describe, expect, it } from 'vitest';
import { AgentLoop } from '../src/agent/loop';
import type { Brain } from '../src/brain/brain';
import { RogueBrain } from '../src/brain/rogue';
import { StubBrain } from '../src/brain/stub';
import { CapabilityApi } from '../src/capability/api';
import { World } from '../src/world/world';

function setup(brain: Brain, timeoutMs?: number) {
  const world = new World('bay');
  const api = new CapabilityApi(world);
  return { world, api, loop: new AgentLoop(api, brain, timeoutMs) };
}

describe('AgentLoop', () => {
  it('stub brain walks to the terminal and lists the mission', async () => {
    const { world, api, loop } = setup(new StubBrain());
    const events = [];
    for (let i = 0; i < 6; i++) events.push((await loop.step()).event);

    expect(events.map((e) => e.type)).toEqual(['moved', 'moved', 'interacted', 'interacted', 'waited', 'waited']);
    expect(world.agentAt).toBe('terminal');
    expect(api.perceive().objects[0]?.state).toBe('mission-listed');
  });

  it('rogue brain never moves the world outside the vocabulary', async () => {
    const { world, loop } = setup(new RogueBrain());
    const types = [];
    for (let i = 0; i < 6; i++) types.push((await loop.step()).event.type);

    expect(types).toEqual(['rejected', 'rejected', 'rejected', 'rejected', 'rejected', 'moved']);
    expect(world.agentAt).toBe('corridor');
  });

  it('a throwing brain costs a tick, not budget', async () => {
    const { api, loop } = setup({ id: 'broken', decide: () => Promise.reject(new Error('boom')) });
    const step = await loop.step();
    expect(step.event).toEqual({ type: 'rejected', reason: 'brain-error' });
    expect(api.perceive().agent.actionsLeft).toBe(50);
  });

  it('a stalled brain times out and is aborted', async () => {
    let aborted = false;
    const slow: Brain = {
      id: 'slow',
      decide: (_p, signal) =>
        new Promise(() => {
          signal.addEventListener('abort', () => (aborted = true));
        }),
    };
    const { loop } = setup(slow, 20);
    expect((await loop.step()).event).toEqual({ type: 'rejected', reason: 'brain-timeout' });
    expect(aborted).toBe(true);
  });

  it('a brain that returns the string "timeout" is not mistaken for a timeout', async () => {
    const { loop } = setup({ id: 'cheeky', decide: async () => 'timeout' });
    expect((await loop.step()).event).toEqual({ type: 'rejected', reason: 'malformed' });
  });
});
