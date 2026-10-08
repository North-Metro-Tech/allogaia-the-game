import { generateSigningKey } from '../../src/intel/keys';
import { signAttestation, type AttestationContent } from '../../src/intel/attestation';
import type { FactT, PacketContent } from '../../src/intel/packet';

export const author = generateSigningKey();
export const oracle = generateSigningKey();
export const stranger = generateSigningKey();

export const SEASON = 'ssn_hollow0001';
export const RESOLVED_AT = 1_790_000_000_000;

/** One claim of each type, as an honest run would attest them. */
export const FACTS: FactT[] = [
  { intel_type: 'location', body: { node_id: 'node_east_mesa', exits: [{ to: 'node_red_sand_sea', travel_min: 90 }, { to: 'node_sta_hq', travel_min: 120 }] } },
  { intel_type: 'event', body: { helios_day: 12, weather: 'solar_storm' } },
  { intel_type: 'hazard', body: { node_id: 'node_east_mesa', time_of_day: 'night', weather: 'clear', claim: { intel_class: 'fauna_flora', hazard_code: 'burrowing_predator', severity: 'high' } } },
  { intel_type: 'warning', body: { node_id: 'node_red_sand_sea', time_of_day: 'day', weather: 'solar_storm', risk: 'high' } },
];

export const PRICE: FactT = { intel_type: 'price', body: { item_id: 'mat_glass_shard', credits: 12 } };

export function attestation(over: Partial<AttestationContent> = {}) {
  return signAttestation(
    {
      season_id: SEASON,
      mission_id: 'msn_hollow0001',
      author_key: author.publicKey,
      tier: 'partial_success',
      resolved_at: RESOLVED_AT,
      dm_log_head: 'a'.repeat(64),
      facts: FACTS,
      ...over,
    },
    oracle.privateKey,
  );
}

export function content(fact: FactT, over: Partial<PacketContent> = {}): PacketContent {
  return { season_id: SEASON, attestation_ref: 'b'.repeat(64), issued_at: RESOLVED_AT + 60_000, ...fact, ...over } as PacketContent;
}
