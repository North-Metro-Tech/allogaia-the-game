import { describe, expect, it, vi } from 'vitest';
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

  it('an external abort aborts the brain and costs a tick, not budget', async () => {
    let aborted = false;
    const deaf: Brain = {
      id: 'deaf',
      // Never settles, even once aborted: the loop must not wait on it.
      decide: (_p, signal) =>
        new Promise(() => {
          signal.addEventListener('abort', () => (aborted = true));
        }),
    };
    const { api, loop } = setup(deaf, 60_000);
    const external = new AbortController();
    const pending = loop.step(external.signal);
    external.abort();
    expect((await pending).event).toEqual({ type: 'rejected', reason: 'brain-error' });
    expect(aborted).toBe(true);
    expect(api.perceive().agent.actionsLeft).toBe(50);
  });

  it('an already-aborted signal does the same, even for a brain that answers at once', async () => {
    let seen: AbortSignal | undefined;
    const eager: Brain = {
      id: 'eager',
      decide: async (_p, signal) => {
        seen = signal;
        return { kind: 'move', to: 'corridor' };
      },
    };
    const { world, api, loop } = setup(eager);
    const step = await loop.step(AbortSignal.abort());
    expect(step.event).toEqual({ type: 'rejected', reason: 'brain-error' });
    expect(typeof step.decision).toBe('symbol'); // the abort, not the answer that beat it
    expect(seen?.aborted).toBe(true);
    expect(api.perceive().agent.actionsLeft).toBe(50);
    expect(world.agentAt).toBe('bay');
  });

  it('an aborted step leaves no timer running', async () => {
    vi.useFakeTimers();
    try {
      const { loop } = setup({ id: 'deaf', decide: () => new Promise(() => {}) });
      const external = new AbortController();
      const pending = loop.step(external.signal);
      expect(vi.getTimerCount()).toBe(1);
      external.abort();
      await pending;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a step that finishes normally leaves no listener on the external signal', async () => {
    let seen: AbortSignal | undefined;
    const quick: Brain = {
      id: 'quick',
      decide: async (_p, signal) => {
        seen = signal;
        return { kind: 'wait' };
      },
    };
    const { loop } = setup(quick);
    const external = new AbortController();
    expect((await loop.step(external.signal)).event).toEqual({ type: 'waited' });
    // A listener left behind would abort the finished step's brain signal.
    external.abort();
    expect(seen?.aborted).toBe(false);
  });

  it('a brain that returns the string "timeout" is not mistaken for a timeout', async () => {
    const { loop } = setup({ id: 'cheeky', decide: async () => 'timeout' });
    expect((await loop.step()).event).toEqual({ type: 'rejected', reason: 'malformed' });
  });
});
