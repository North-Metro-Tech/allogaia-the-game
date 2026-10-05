import type { CapabilityApi } from '../capability/api';
import type { Brain } from '../brain/brain';
import type { Perception, WorldEvent } from '../world/types';

const TIMEOUT = Symbol('timeout');

export interface StepRecord {
  perception: Perception;
  decision: unknown;
  event: WorldEvent;
  /** Brain latency, for the NOR-491 measurements (MVP target: p90 under 10 s). */
  decideMs: number;
}

/** perceive -> decide -> act. A brain that throws or stalls costs a tick, not budget. */
export class AgentLoop {
  constructor(
    private readonly api: CapabilityApi,
    public brain: Brain,
    private readonly timeoutMs = 10_000,
  ) {}

  async step(): Promise<StepRecord> {
    const perception = this.api.perceive();
    const started = performance.now();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<typeof TIMEOUT>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(TIMEOUT);
      }, this.timeoutMs);
    });

    let decision: unknown;
    let event: WorldEvent;
    try {
      decision = await Promise.race([this.brain.decide(perception, controller.signal), timeout]);
      event = decision === TIMEOUT ? this.api.fail('brain-timeout') : this.api.act(decision);
    } catch (err) {
      decision = err instanceof Error ? err.message : String(err);
      event = this.api.fail('brain-error');
    } finally {
      clearTimeout(timer);
    }

    return { perception, decision, event, decideMs: performance.now() - started };
  }
}
