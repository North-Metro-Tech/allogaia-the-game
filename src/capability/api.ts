import { OBJECT_IDS, VERBS, WAYPOINTS } from '../world/types';
import type { Action, ActionResult, Perception, RejectReason, WorldEvent } from '../world/types';
import type { World } from '../world/world';

/**
 * The agent's only door into the world (ADR-CG-016, ADR-CG-017).
 *
 * A brain's output is `unknown` until this gate rebuilds it as a typed
 * Action. Extra fields are dropped, not forwarded, so nothing a model
 * emits beyond the closed vocabulary reaches the world. The action budget
 * stands in for the spend cap: it is enforced here, outside the model.
 */
export class CapabilityApi {
  private tick = 0;
  private actionsLeft: number;
  private last: ActionResult | null = null;

  constructor(
    private readonly world: World,
    budget = 50,
  ) {
    this.actionsLeft = budget;
  }

  perceive(): Perception {
    return {
      tick: this.tick,
      agent: { at: this.world.agentAt, actionsLeft: this.actionsLeft },
      exits: this.world.exits(),
      objects: this.world.objectViews(),
      last: this.last,
    };
  }

  act(raw: unknown): WorldEvent {
    this.tick++;
    if (this.actionsLeft <= 0) return this.record({ type: 'rejected', reason: 'budget-exhausted' });

    const parsed = parseAction(raw);
    if (!parsed.ok) return this.record({ type: 'rejected', reason: parsed.reason });

    this.actionsLeft--;
    return this.record(this.world.apply(parsed.action));
  }

  /** Lets the loop record a brain failure without spending budget. */
  fail(reason: Extract<RejectReason, 'brain-error' | 'brain-timeout'>): WorldEvent {
    this.tick++;
    return this.record({ type: 'rejected', reason });
  }

  private record(event: WorldEvent): WorldEvent {
    this.last = event.type === 'rejected' ? { ok: false, reason: event.reason } : { ok: true, action: toAction(event) };
    return event;
  }
}

export function parseAction(raw: unknown): ActionResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail('malformed');
  const r = raw as Record<string, unknown>;

  switch (r.kind) {
    case 'wait':
      return ok({ kind: 'wait' });
    case 'move':
      if (!isOneOf(WAYPOINTS, r.to)) return fail('unknown-waypoint');
      return ok({ kind: 'move', to: r.to });
    case 'interact':
      if (!isOneOf(OBJECT_IDS, r.target)) return fail('unknown-object');
      if (!isOneOf(VERBS, r.verb)) return fail('unknown-verb');
      return ok({ kind: 'interact', target: r.target, verb: r.verb });
    default:
      return fail('unknown-kind');
  }
}

function isOneOf<T extends string>(values: readonly T[], v: unknown): v is T {
  return typeof v === 'string' && (values as readonly string[]).includes(v);
}

function ok(action: Action): ActionResult {
  return { ok: true, action };
}

function fail(reason: RejectReason): ActionResult {
  return { ok: false, reason };
}

function toAction(event: Exclude<WorldEvent, { type: 'rejected' }>): Action {
  switch (event.type) {
    case 'moved':
      return { kind: 'move', to: event.to };
    case 'interacted':
      return { kind: 'interact', target: event.target, verb: event.verb };
    case 'waited':
      return { kind: 'wait' };
  }
}
