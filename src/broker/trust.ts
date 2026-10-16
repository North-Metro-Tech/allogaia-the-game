import { HELIOS_DAY_MS } from '../content/calendar';
import { factOf, type PacketT } from '../intel/packet';
import { canonical } from '../protocol/canonical';
import { backing, forged, witnessKey, type Listing, type MarketState } from './market';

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
  /**
   * A stake goes back to its seller after this long with no slash (a quiet period), or at the season's close if
   * sooner. Null: held until the close. Longer than the time a forgery takes to be caught (NOR-508: 4 to 5 days),
   * shorter than a season, so honest traders' credit is not frozen all season.
   */
  stakeReleaseMs: number | null;
  /** Reputation halves over this much game time. */
  halfLifeMs: number;
  /** Per 100 credits paid by distinct buyers, per 100 credits staked (up to the price), per corroborated claim, per slash (subtracted). */
  weights: { sale: number; stake: number; corroboration: number; slash: number };
}

export const DEFAULT_TRUST: TrustConfig = {
  stake: true,
  slashing: true,
  reputation: true,
  passport: true,
  // Decided 2026-10-16 from the NOR-508 sweep: 50% cuts griefer profit about 30% against 25% at little cost to honest sellers.
  minStakeBps: 5_000,
  // Longer than the 4 to 5 Helios days a forgery takes to sell (NOR-508), so a caught forgery still refunds its buyer.
  stakeReleaseMs: 5 * HELIOS_DAY_MS,
  halfLifeMs: 7 * HELIOS_DAY_MS,
  // sale: 0. ADR-CG-016 does not weigh sales, and the NOR-508 sim shows why: a sybil ring cross-buying its own listings
  // tops the ranking and takes honest sellers' market (sim/results, README "Findings"). The knob stays for experiments.
  weights: { sale: 0, stake: 20, corroboration: 5, slash: 100 },
};

/** Least stake for a price: a ceiling, like the fee. */
export const minStake = (price: number, bps: number) => Math.floor((price * bps + 9999) / 10000);

const decay = (age: number, halfLife: number) => 0.5 ** (Math.max(0, age) / halfLife);

/**
 * What other players' attested runs say about one claim. The seller's runs never count, nor the
 * viewer's: a buyer must not learn whether a claim matches their own run before paying.
 */
export function witnessesOf(s: MarketState, p: PacketT, seller: string, viewer: string | null = null): { corroboration: number; organic: number } {
  const f = factOf(p);
  const body = canonical(f.body);
  const agree = new Set<string>();
  const differ = new Set<string>();
  for (const w of s.witnesses.get(witnessKey(f)) ?? []) {
    if (w.owner === seller || w.owner === viewer) continue;
    (w.body === body ? agree : differ).add(w.owner);
  }
  return { corroboration: agree.size, organic: differ.size };
}

/** Reputation's money terms count per this many credits, so many cheap listings or sybil buyers buy little. */
export const REPUTATION_UNIT = 100;

/**
 * A seller's reputation at `now`: what distinct buyers paid, stake bonded and claims other runs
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
    const paid = (buyers.get(l.listing_id)?.size ?? 0) * l.price;
    const bonded = Math.min(l.stake, l.price);
    score += decay(now - l.listed_at, cfg.halfLifeMs) * ((w.sale * paid + w.stake * bonded) / REPUTATION_UNIT + w.corroboration * corroborated);
  }
  return Math.round(score);
}

/** The passport a buyer reads before paying: one listing, no claim content. */
export interface ListingPassport {
  /** `mismatch` if any claim contradicts the seller's own run. */
  attestation: 'match' | 'mismatch';
  seller_reputation: number | null;
  /** Stake standing behind the listing now: 0 once released or slashed. */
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
  /** Stake standing behind the listing now: 0 once released or slashed. */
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

/** `repOf`: the seller's reputation now; pass a cached one when building many passports at once. */
export function packetPassports(
  s: MarketState,
  l: Listing,
  viewer: string,
  observedAt: number,
  now: number,
  cfg: TrustConfig,
  repOf: (seller: string) => number = (a) => reputationOf(s, a, now, cfg),
): PacketPassport[] {
  const rep = cfg.reputation ? repOf(l.seller) : null;
  return l.packets.map((x) => {
    const w = witnessesOf(s, x.packet, l.seller, viewer);
    return {
      attestation: x.own_run_match,
      seller_reputation: rep,
      stake: backing(s, l, now),
      age_ms: Math.max(0, now - observedAt),
      corroboration: w.corroboration,
      contradictions: { own_log: x.own_run_match === 'mismatch', organic: w.organic },
    };
  });
}

export function listingPassport(
  s: MarketState,
  l: Listing,
  viewer: string,
  observedAt: number,
  now: number,
  cfg: TrustConfig,
  repOf: (seller: string) => number = (a) => reputationOf(s, a, now, cfg),
): ListingPassport {
  const each = packetPassports(s, l, viewer, observedAt, now, cfg, repOf);
  return {
    attestation: forged(l) ? 'mismatch' : 'match',
    seller_reputation: each[0]!.seller_reputation,
    stake: each[0]!.stake,
    age_ms: each[0]!.age_ms,
    corroborated: each.filter((p) => p.corroboration > 0).length,
    contradicted: each.filter((p) => p.contradictions.organic > 0).length,
  };
}
