import { HELIOS_DAY_MS } from '../content/calendar';
import { factOf, type PacketT } from '../intel/packet';
import { canonical } from '../protocol/canonical';
import { forged, witnessKey, type Listing, type MarketState } from './market';

/**
 * Trust layer v0 (NOR-507; ADR-CG-016 R2): reputation and the trust passport, read
 * from the market's ledger. Pure: no I/O, no clock of its own. Every number here is
 * a placeholder that the simulation sets (NOR-508), and each layer can be switched
 * off so the simulation can measure what it buys.
 */

export interface TrustConfig {
  /** Sellers may bond stake on a listing. Off: any stake is refused. */
  stake: boolean;
  /** A sold forgery slashes its stake and is withdrawn. */
  slashing: boolean;
  /** Seller reputation is computed and shown. Off: the passport shows null. */
  reputation: boolean;
  /** Listings and receipts carry a trust passport. Off: null. */
  passport: boolean;
  /** Least stake a listing must bond, in basis points of its price (with `stake` on). */
  minStakeBps: number;
  /** Reputation halves over this much game time. */
  halfLifeMs: number;
  /** Per distinct buyer of a listing, per listing fully staked, per corroborated claim, per slash (subtracted). */
  weights: { sale: number; stake: number; corroboration: number; slash: number };
}

export const DEFAULT_TRUST: TrustConfig = {
  stake: true,
  slashing: true,
  reputation: true,
  passport: true,
  minStakeBps: 0,
  halfLifeMs: 7 * HELIOS_DAY_MS,
  weights: { sale: 10, stake: 20, corroboration: 5, slash: 100 },
};

/** Least stake for a price: a ceiling, like the fee. */
export const minStake = (price: number, bps: number) => Math.floor((price * bps + 9999) / 10000);

const decay = (age: number, halfLife: number) => 0.5 ** (Math.max(0, age) / halfLife);

/** What other players' attested runs say about one claim. The seller's own runs never count. */
export function witnessesOf(s: MarketState, p: PacketT, seller: string): { corroboration: number; organic: number } {
  const f = factOf(p);
  const body = canonical(f.body);
  const agree = new Set<string>();
  const differ = new Set<string>();
  for (const w of s.witnesses.get(witnessKey(f)) ?? []) {
    if (w.owner === seller) continue;
    (w.body === body ? agree : differ).add(w.owner);
  }
  return { corroboration: agree.size, organic: differ.size };
}

/**
 * A seller's reputation at `now`: recent buyers, stake bonded and claims other runs
 * corroborate, less recent slashes, each weighted by how long ago it happened.
 * A slashed listing earns nothing. Rounded to an integer; can be negative.
 */
export function reputationOf(s: MarketState, seller: string, now: number, cfg: TrustConfig): number {
  // Distinct buyers, not sales: a purchase's mission id is not verified here, so one buyer could buy again and again.
  const buyers = new Map<string, Set<string>>();
  for (const p of s.purchases.values()) buyers.set(p.listing_id, (buyers.get(p.listing_id) ?? new Set()).add(p.buyer));
  const w = cfg.weights;
  let score = 0;
  for (const l of s.listings.values()) {
    if (l.seller !== seller) continue;
    const slash = s.slashes.get(l.listing_id);
    if (slash) {
      score -= w.slash * decay(now - slash.at, cfg.halfLifeMs);
      continue;
    }
    const corroborated = l.packets.filter((x) => witnessesOf(s, x.packet, seller).corroboration > 0).length;
    score += decay(now - l.listed_at, cfg.halfLifeMs) * (w.sale * (buyers.get(l.listing_id)?.size ?? 0) + w.stake * Math.min(1, l.stake / l.price) + w.corroboration * corroborated);
  }
  return Math.round(score);
}

/** The passport a buyer reads before paying: one listing, no claim content. */
export interface ListingPassport {
  /** `mismatch` if any claim contradicts the seller's own run. */
  attestation: 'match' | 'mismatch';
  seller_reputation: number | null;
  stake: number;
  /** Since the run resolved, from the coarse `observed_at`. */
  age_ms: number;
  /** Claims at least one other player's run attested exactly. */
  corroborated: number;
  /** Claims at least one other player's run attested differently: lore, not fraud (R3). */
  contradicted: number;
}

/** The passport on each packet a buyer receives. */
export interface PacketPassport {
  attestation: 'match' | 'mismatch';
  seller_reputation: number | null;
  stake: number;
  age_ms: number;
  /** Other players whose runs attested exactly this. */
  corroboration: number;
  contradictions: {
    /** The seller's own oracle log says otherwise: forgery. */
    own_log: boolean;
    /** Other players whose runs attested otherwise: world texture. */
    organic: number;
  };
}

export function packetPassports(s: MarketState, l: Listing, observedAt: number, now: number, cfg: TrustConfig): PacketPassport[] {
  const rep = cfg.reputation ? reputationOf(s, l.seller, now, cfg) : null;
  return l.packets.map((x) => {
    const w = witnessesOf(s, x.packet, l.seller);
    return {
      attestation: x.own_run_match,
      seller_reputation: rep,
      stake: l.stake,
      age_ms: Math.max(0, now - observedAt),
      corroboration: w.corroboration,
      contradictions: { own_log: x.own_run_match === 'mismatch', organic: w.organic },
    };
  });
}

export function listingPassport(s: MarketState, l: Listing, observedAt: number, now: number, cfg: TrustConfig): ListingPassport {
  const each = packetPassports(s, l, observedAt, now, cfg);
  return {
    attestation: forged(l) ? 'mismatch' : 'match',
    seller_reputation: each[0]!.seller_reputation,
    stake: l.stake,
    age_ms: each[0]!.age_ms,
    corroborated: each.filter((p) => p.corroboration > 0).length,
    contradicted: each.filter((p) => p.contradictions.organic > 0).length,
  };
}
