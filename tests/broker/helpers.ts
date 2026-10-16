import { attestationRef, type AttestationContent, type AttestationT } from '../../src/intel/attestation';
import { Broker, type BrokerDeps, type RejectEntry } from '../../src/broker/broker';
import { MarketEvent, type MarketEventT, type NewMarketEvent } from '../../src/broker/market';
import { encodePacket, signPacket, type FactT, type PacketContent } from '../../src/intel/packet';
import { MemoryEventStore, type EventStore } from '../../src/mission/store';
import type { KeyObject } from 'node:crypto';
import { attestation, author, content, FACTS, oracle, RESOLVED_AT, SEASON } from '../intel/fixtures';

export { author, oracle, RESOLVED_AT, SEASON };
export const SELLER = 'player_seller';
export const BUYER = 'player_buyer';
export const OTHER = 'player_other';
export const CLOSES_AT = RESOLVED_AT + 30 * 24 * 3_600_000;

const hazard = (node_id: string, time_of_day: 'day' | 'night', intel_class: string, hazard_code: string, severity: string): FactT =>
  ({ intel_type: 'hazard', body: { node_id, time_of_day, weather: 'clear', claim: { intel_class, hazard_code, severity } } }) as FactT;

/** Two fauna hazards at the east mesa (one bundle), an environment hazard elsewhere, and one of each other type. */
export const RUN = {
  predator: hazard('node_east_mesa', 'night', 'fauna_flora', 'burrowing_predator', 'high'),
  mould: hazard('node_east_mesa', 'night', 'fauna_flora', 'spore_mould', 'low'),
  heat: hazard('node_red_sand_sea', 'day', 'environment', 'thermal_extreme', 'high'),
  location: FACTS[0]!,
  event: FACTS[1]!,
  warning: FACTS[3]!,
};
export const RUN_FACTS = Object.values(RUN);

/** An oracle-signed attestation of a run by `author`, with the run's facts. */
export function run(over: Partial<AttestationContent> = {}): { att: AttestationT; ref: string } {
  const att = attestation({ facts: RUN_FACTS, ...over });
  return { att, ref: attestationRef(att) };
}

/** A packet citing `ref`, signed by `key` (the author by default), as it travels on the wire. */
export function wire(fact: FactT, ref: string, over: Partial<PacketContent> = {}, key: KeyObject = author.privateKey): string {
  return encodePacket(signPacket(content(fact, { attestation_ref: ref, ...over }), key));
}

export function market(over: Partial<BrokerDeps> = {}) {
  const clock = { t: RESOLVED_AT + 60_000 };
  const rejects: RejectEntry[] = [];
  const store: EventStore<MarketEventT, NewMarketEvent> = over.store ?? new MemoryEventStore<MarketEventT, NewMarketEvent>(MarketEvent);
  // These tests are about other rules: no stake minimum unless a test sets one (trust.test.ts tests stake).
  const config = { ...over.config, trust: { minStakeBps: 0, ...over.config?.trust } };
  const broker = new Broker({ store, season_id: SEASON, closes_at: CLOSES_AT, oracleKey: oracle.publicKey, now: () => clock.t, logReject: (e) => rejects.push(e), ...over, config });
  return { broker, store, clock, rejects, events: () => store.read(SEASON) };
}

/** A market with the seller's run attested and the buyer funded. */
export function opened(over: Partial<BrokerDeps> = {}, credits = 100) {
  const m = market(over);
  const r = run();
  const held = m.broker.attest(r.att, SELLER);
  if (!held.ok) throw new Error(`attest failed: ${held.reason}`);
  m.broker.fund(BUYER, credits, 'opening:buyer');
  return { ...m, ...r };
}
