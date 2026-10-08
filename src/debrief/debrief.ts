import type { KeyObject } from 'node:crypto';
import type { Broker } from '../broker/broker';
import type { Season } from '../content/calendar';
import type { DmLog } from '../dmlog/dmlog';
import { signAttestation, type AttestationT } from '../intel/attestation';
import { MissionError } from '../mission/errors';
import type { NewRouteEvent, RouteEventT } from '../mission/route/events';
import type { RouteState } from '../mission/route/machine';
import type { EventStore } from '../mission/store';
import { ownEntries, runFacts } from './facts';
import { graphWrite, type GraphWriter } from './graph';
import { draftOf, type Draft } from './listing';
import { fieldReport, type FieldReport } from './report';

/**
 * Mission debrief (NOR-514): what a resolved run produces.
 *
 * 1. An oracle-attested outcome: VITRUVIUS signs the run's tier and facts,
 *    and the broker holds the attestation for the run's owner.
 * 2. A field report, built from the mission log and the DM response log.
 * 3. Packets the player can list (see `listing.ts`, player-side).
 * Plus the run's one graph update, through the CLARR-E port (NOR-496).
 *
 * Host-only: it holds the oracle's private key, never a player's. Wire
 * `settle` as the route service's `onResolved`, which runs from `tick`.
 * Idempotent: the broker's held attestation is checked first and, once held,
 * is the only one ever used, so retries, restarts, a grown DM log or a new
 * key never produce a second one. API: README.md here.
 */

export interface DebriefDeps {
  missions: Pick<EventStore<RouteEventT, NewRouteEvent>, 'read'>;
  dmLog: Pick<DmLog, 'all' | 'head' | 'playerRef'>;
  broker: Pick<Broker, 'attest' | 'attestation'>;
  graph: GraphWriter;
  season: Season;
  /** The season the broker serves. A run from another season is left alone (one broker per season, for now). */
  season_id: string;
  /** VITRUVIUS's signing key. */
  oracleKey: KeyObject;
  /** The packet key a player registered, or null. Register before commissioning: a run is attested only once there is one. */
  authorKey: (playerId: string) => string | null;
}

type Commissioned = Extract<RouteEventT, { type: 'mission_commissioned' }>;
type Resolved = Extract<RouteEventT, { type: 'mission_resolved' }>;

export class Debrief {
  constructor(private readonly deps: DebriefDeps) {}

  /** The `onResolved` hook: attest the run (once), then write its graph update (once). Throws to be retried. */
  settle(s: RouteState): void {
    if (s.status !== 'resolved') throw new MissionError('wrong_phase', `${s.mission_id} has not resolved`);
    const events = this.deps.missions.read(s.mission_id);
    const { commissioned } = this.ends(events);
    if (commissioned.season_id !== this.deps.season_id) return;
    const att = this.held(s.mission_id, commissioned.player_id) ?? this.attest(events);
    this.deps.graph.write(graphWrite(att, events, this.deps.season));
  }

  /** The run's attestation, for its owner only. */
  attestation(missionId: string, playerId: string): AttestationT | null {
    const events = this.owned(missionId, playerId);
    return events ? this.held(missionId, playerId) : null;
  }

  /** The field report, for the run's owner only, once the run is attested. */
  report(missionId: string, playerId: string): FieldReport | null {
    const events = this.owned(missionId, playerId);
    const held = events ? this.deps.broker.attestation(missionId) : null;
    if (!events || !held || held.owner !== playerId) return null;
    const dm = ownEntries(this.deps.dmLog.all(), missionId, this.deps.dmLog.playerRef(playerId), held.attestation.dm_log_head);
    return fieldReport({ events, dm, attestation: held.attestation, attestation_ref: held.ref, season: this.deps.season });
  }

  /** The agent's draft listing for the run, for its owner only. */
  draft(missionId: string, playerId: string): Draft | null {
    return this.owned(missionId, playerId) ? draftOf(this.deps.dmLog.all(), missionId, this.deps.dmLog.playerRef(playerId)) : null;
  }

  private attest(events: RouteEventT[]): AttestationT {
    const { commissioned, resolved } = this.ends(events);
    const owner = commissioned.player_id;
    const author_key = this.deps.authorKey(owner);
    if (!author_key) throw new MissionError('invalid_event', `no packet key registered for ${owner}`);
    // Head and entries are read together, so the facts are exactly the log up to the head signed.
    const head = this.deps.dmLog.head();
    const dm = ownEntries(this.deps.dmLog.all(), commissioned.mission_id, this.deps.dmLog.playerRef(owner), head);
    const att = signAttestation(
      {
        season_id: commissioned.season_id,
        mission_id: commissioned.mission_id,
        author_key,
        tier: resolved.tier,
        resolved_at: resolved.at,
        dm_log_head: head,
        facts: runFacts(events, dm, this.deps.season),
      },
      this.deps.oracleKey,
    );
    const r = this.deps.broker.attest(att, owner);
    if (!r.ok) throw new Error(`debrief: the broker refused the attestation of ${commissioned.mission_id} (${r.reason})`);
    return att;
  }

  /** The held attestation, if any. One held for anyone but the run's owner means the logs disagree. */
  private held(missionId: string, owner: string): AttestationT | null {
    const h = this.deps.broker.attestation(missionId);
    if (!h) return null;
    if (h.owner !== owner) throw new MissionError('log_corrupt', `${missionId} is attested for another player`);
    return h.attestation;
  }

  private owned(missionId: string, playerId: string): RouteEventT[] | null {
    const events = this.deps.missions.read(missionId);
    const first = events[0];
    return first?.type === 'mission_commissioned' && first.player_id === playerId && events.at(-1)?.type === 'mission_resolved' ? events : null;
  }

  private ends(events: RouteEventT[]): { commissioned: Commissioned; resolved: Resolved } {
    const first = events[0];
    const last = events.at(-1);
    if (first?.type !== 'mission_commissioned' || last?.type !== 'mission_resolved') throw new MissionError('wrong_phase', 'not a resolved mission');
    return { commissioned: first, resolved: last };
  }
}
