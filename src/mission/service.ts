import type { DECISION_OPTIONS, DECISION_POINTS } from '../protocol/vocab';
import type { DecisionAuthorityT, MissionEventT } from './events';
import { advance, fold, MissionError, submitDecision, type MissionState, type Resolve, type Timing } from './machine';
import { commit, placeholderResolver, seedFor } from './resolver';
import type { EventStore } from './store';

export interface MissionConfig {
  /** Real durations (mission spec: 6-12 h over 3 legs; 24 h hold window). */
  legMs: number;
  holdMs: number;
  minDurationMs: number;
  /**
   * Test clock (mvp-scope.md Must): divides every duration. 1 in production.
   * At 48, a 9-hour mission runs in about 11 minutes.
   */
  timeScale: number;
}

export const DEFAULT_CONFIG: MissionConfig = {
  legMs: 3 * 60 * 60 * 1000,
  holdMs: 24 * 60 * 60 * 1000,
  minDurationMs: 6 * 60 * 60 * 1000,
  timeScale: 1,
};

export interface MissionDeps {
  store: EventStore;
  now: () => number;
  secret: string;
  config?: Partial<MissionConfig>;
  resolve?: Resolve;
  /** Called for every stored event, e.g. to notify the player at `decision_requested`. */
  onEvent?: (e: MissionEventT) => void;
}

/**
 * Runs missions from the event log. Holds no mission state of its own, so a
 * restarted process picks up exactly where the log ends: call `tick()` on
 * boot and on an interval.
 */
export class MissionService {
  private readonly timing: Timing;
  private readonly minDurationMs: number;
  private readonly resolve: Resolve;

  constructor(private readonly deps: MissionDeps) {
    const c = { ...DEFAULT_CONFIG, ...deps.config };
    this.timing = { legMs: c.legMs / c.timeScale, holdMs: c.holdMs / c.timeScale };
    this.minDurationMs = c.minDurationMs / c.timeScale;
    this.resolve = deps.resolve ?? placeholderResolver(deps.secret);
  }

  get(missionId: string): MissionState {
    const events = this.deps.store.read(missionId);
    if (events.length === 0) throw new MissionError('unknown_mission', missionId);
    return fold(events);
  }

  commission(input: {
    mission_id: string;
    season_id: string;
    stake: number;
    default_rule?: { rule_id: string; option: 'cautious' } | null;
  }): MissionState {
    if (this.deps.store.read(input.mission_id).length > 0) throw new MissionError('conflict', 'mission exists');
    const now = this.deps.now();
    this.write(input.mission_id, 0, [
      {
        type: 'mission_commissioned',
        mission_id: input.mission_id,
        at: now,
        season_id: input.season_id,
        stake: input.stake,
        seed_commit: commit(seedFor(this.deps.secret, input.mission_id)),
        default_rule: input.default_rule ?? null,
        min_resolve_at: now + this.minDurationMs,
      },
    ]);
    return this.step(input.mission_id);
  }

  decide(
    missionId: string,
    cmd: { point: (typeof DECISION_POINTS)[number]; option: (typeof DECISION_OPTIONS)[number]; authority: DecisionAuthorityT },
  ): MissionState {
    const now = this.deps.now();
    const s = this.step(missionId); // apply anything already due, e.g. an expired hold
    this.write(missionId, s.seq, [submitDecision(s, cmd, now)]);
    return this.step(missionId);
  }

  /** Advance every unresolved mission to the current time. Safe to call at any rate. */
  tick(): MissionState[] {
    return this.deps.store
      .missionIds()
      .map((id) => this.get(id))
      .filter((s) => s.status !== 'resolved')
      .map((s) => this.step(s.mission_id));
  }

  private step(missionId: string): MissionState {
    const s = this.get(missionId);
    const due = advance(s, this.deps.now(), this.timing, this.resolve);
    if (due.length > 0) this.write(missionId, s.seq, due);
    return due.length > 0 ? this.get(missionId) : s;
  }

  private write(missionId: string, expectedSeq: number, events: Parameters<EventStore['append']>[2]): void {
    for (const e of this.deps.store.append(missionId, expectedSeq, events)) this.deps.onEvent?.(e);
  }
}
