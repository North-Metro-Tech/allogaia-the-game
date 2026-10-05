import type { Perception } from '../world/types';
import type { Brain } from './brain';

/**
 * Server-side brain (the default MVP path): POST { perception } and read
 * { action }. The response is still untrusted and goes through the gate.
 */
export class RemoteBrain implements Brain {
  readonly id = 'remote';

  constructor(private readonly url: string) {}

  async decide(perception: Perception, signal: AbortSignal): Promise<unknown> {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ perception }),
      signal,
    });
    if (!res.ok) throw new Error(`brain endpoint returned ${res.status}`);
    const body: unknown = await res.json();
    return typeof body === 'object' && body !== null ? (body as { action?: unknown }).action : undefined;
  }
}
