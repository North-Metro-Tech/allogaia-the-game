import type { Perception } from '../world/types';

/**
 * Swappable decision-maker. Returns `unknown` on purpose: whatever a brain
 * says is untrusted until the capability API has parsed it.
 *
 * Planned implementations (NOR-491): stub, server-side cheap model,
 * optional in-browser model (WebLLM / transformers.js / wllama).
 */
export interface Brain {
  readonly id: string;
  decide(perception: Perception, signal: AbortSignal): Promise<unknown>;
}
