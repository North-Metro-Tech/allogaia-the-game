import { z } from 'zod';
import { Attestation, attestationRef, subject, type AttestationT } from '../intel/attestation';
import { Hex64, sha256 } from '../intel/keys';
import { encodePacket, factOf, INTEL_TYPES, Packet, packetId, type FactT, type IntelType, type PacketT } from '../intel/packet';
import { MissionError } from '../mission/errors';
import { PlayerId } from '../mission/route/events';
import type { StreamKey } from '../mission/store';
import { canonical } from '../protocol/canonical';
import { Ids } from '../protocol/ids';
import { INTEL_CLASSES, type IntelClass } from '../protocol/vocab';

/**
 * The Knowledge Broker's ledger (NOR-503): one append-only stream per game
 * season, so a sale moves the buyer, the seller and the platform in one
 * atomic append. Pure: no I/O, no clock. The log is the truth; `check` is the
 * one place a change is judged consistent, run before every append and again
 * on every event folded from storage, so a validation bug can never write
 * credits into the log.
 *
 * Trust layer (NOR-507): a listing locks the seller's stake; a sale of a claim the
 * seller's own oracle log contradicts slashes it (ADR-CG-016 R3) and withdraws the
 * listing. Balances carry from one season into the next (`carried`).
 * Conservation: minted = balances + locked stakes + platform + burned.
 */

export const MAX_LISTING_PACKETS = 12;
export const MAX_PRICE = 1_000_000;
export const MAX_FUND = 1_000_000_000;
export const DEFAULT_FEE_BPS = 1000;

/** A trusted funding reference, e.g. a mission id or `opening:bot_03`. One funding per reference. */
export const FundRef = z.string().regex(/^[a-z0-9_:-]{2,80}$/);
export const OWN_RUN = ['match', 'mismatch'] as const;

const base = { seq: z.int().min(1), season_id: Ids.season, at: z.int().min(0) };

export const MarketEvent = z.discriminatedUnion('type', [
  /** Stub credits minted into an account (trusted). */
  z.strictObject({ ...base, type: z.literal('funded'), account: PlayerId, amount: z.int().min(1).max(MAX_FUND), ref: FundRef }),
  /** The oracle's attestation of a run, held for the player who owns the run. Never shown to anyone. */
  z.strictObject({ ...base, type: z.literal('attested'), ref: Hex64, owner: PlayerId, attestation: Attestation }),
  /** A bundle of one run's packets of one type (and one hazard class), at a fixed price. */
  z.strictObject({
    ...base,
    type: z.literal('listed'),
    listing_id: Ids.listing,
    seller: PlayerId,
    attestation_ref: Hex64,
    intel_type: z.enum(INTEL_TYPES),
    intel_class: z.enum(INTEL_CLASSES).nullable(),
    price: z.int().min(1).max(MAX_PRICE),
    /** Locked from the seller's balance until the season closes, unless slashed. */
    stake: z.int().min(0).max(MAX_PRICE),
    packets: z.array(z.strictObject({ packet: Packet, own_run_match: z.enum(OWN_RUN) })).min(1).max(MAX_LISTING_PACKETS),
  }),
  /** A sale. The fee is stored, so history never depends on later configuration. */
  z.strictObject({ ...base, type: z.literal('bought'), listing_id: Ids.listing, buyer: PlayerId, mission_id: Ids.mission, price: z.int().min(1).max(MAX_PRICE), fee: z.int().min(0).max(MAX_PRICE) }),
  /** A sold listing proven false against the seller's own run: its stake refunds the buyer, up to the price; the rest is burned. The listing is withdrawn. */
  z.strictObject({ ...base, type: z.literal('slashed'), listing_id: Ids.listing, buyer: PlayerId, mission_id: Ids.mission, refund: z.int().min(0).max(MAX_PRICE), burned: z.int().min(0).max(MAX_PRICE) }),
  /** Closing balances of an earlier season, brought in (trusted). Once per season carried from. */
  z.strictObject({ ...base, type: z.literal('carried'), from_season: Ids.season, accounts: z.array(z.strictObject({ account: PlayerId, amount: z.int().min(1).max(MAX_FUND) })) }),
]);

export type MarketEventT = z.infer<typeof MarketEvent>;
export type NewMarketEvent = MarketEventT extends infer E ? (E extends { seq: number } ? Omit<E, 'seq'> : never) : never;

export const MARKET_KEY: StreamKey<MarketEventT> = { pattern: /^ssn_[a-z0-9]{8,26}$/, of: (e) => e.season_id };

export interface Listing {
  listing_id: string;
  seller: string;
  attestation_ref: string;
  intel_type: IntelType;
  intel_class: IntelClass | null;
  price: number;
  stake: number;
  packets: { packet: PacketT; own_run_match: (typeof OWN_RUN)[number] }[];
  listed_at: number;
}

export interface Slash {
  listing_id: string;
  buyer: string;
  mission_id: string;
  refund: number;
  burned: number;
  at: number;
}

/** One attested claim, indexed by subject for the trust passport. */
export interface Witness {
  owner: string;
  mission_id: string;
  /** `canonical(fact.body)`. */
  body: string;
}

export interface Purchase {
  listing_id: string;
  buyer: string;
  mission_id: string;
  price: number;
  fee: number;
  at: number;
}

export interface MarketState {
  season_id: string;
  seq: number;
  /** Every credit ever funded. Conservation: the sum of balances plus `platform` always equals it. */
  minted: number;
  /** Fees taken. Not an account: nobody can spend it. */
  platform: number;
  /** Slashed stake that refunded nobody. Gone. */
  burned: number;
  balances: Map<string, number>;
  /** listing_id -> stake still locked (not slashed). */
  locked: Map<string, number>;
  slashes: Map<string, Slash>;
  /** from_season -> what was carried in. */
  carried: Map<string, { account: string; amount: number }[]>;
  /** `witnessKey` -> every held attestation's claims on that subject. */
  witnesses: Map<string, Witness[]>;
  funds: Map<string, { account: string; amount: number }>;
  attestations: Map<string, { owner: string; attestation: AttestationT }>;
  /** mission_id -> attestation ref: one attestation per run. */
  missions: Map<string, string>;
  /** In log order. */
  listings: Map<string, Listing>;
  /** One listing per run, type and hazard class: `slotKey`. */
  slots: Set<string>;
  purchases: Map<string, Purchase>;
}

export function emptyMarket(season_id: string): MarketState {
  return {
    season_id,
    seq: 0,
    minted: 0,
    platform: 0,
    burned: 0,
    balances: new Map(),
    locked: new Map(),
    slashes: new Map(),
    carried: new Map(),
    witnesses: new Map(),
    funds: new Map(),
    attestations: new Map(),
    missions: new Map(),
    listings: new Map(),
    slots: new Set(),
    purchases: new Map(),
  };
}

/** The platform fee: a ceiling, so no price is too small to pay it. `0 <= fee <= price`; at least 1 for any price when `feeBps >= 1`. */
export function feeOf(price: number, feeBps: number): number {
  return Math.floor((price * feeBps + 9999) / 10000);
}

/**
 * The public id of a bundle: a hash of its signed wire packets, signatures included. A hash of
 * the unsigned fields would let a buyer test guessed claims against it without paying (the claim
 * space is small); nobody but the seller can make the signatures. The same packets make the same
 * listing, in any order. Fits `Ids.listing`.
 */
export function listingIdOf(wires: readonly string[]): string {
  return `lst_${sha256(canonical([...wires].sort())).slice(0, 26)}`;
}

/** A hazard bundle is one class; other types have none. */
export function classOf(p: PacketT): IntelClass | null {
  return p.intel_type === 'hazard' ? p.body.claim.intel_class : null;
}

/** One listing per run, type and hazard class: one run's packet set (mvp-scope), and a bound on how much one run can flood. */
export const slotKey = (ref: string, type: IntelType, cls: IntelClass | null) => `${ref}:${type}:${cls ?? '-'}`;
export const purchaseKey = (buyer: string, missionId: string, listingId: string) => `${buyer}:${missionId}:${listingId}`;

export const balanceOf = (s: MarketState, account: string) => s.balances.get(account) ?? 0;
export const witnessKey = (f: FactT) => `${f.intel_type}:${subject(f)}`;
/** A listing with any claim its seller's own run contradicts: a forgery (ADR-CG-016 R3). */
export const forged = (l: Listing) => l.packets.some((x) => x.own_run_match === 'mismatch');
const bought = (s: MarketState, listingId: string, buyer: string, missionId: string) => s.purchases.has(purchaseKey(buyer, missionId, listingId));

/** Why `e` cannot follow `s`, or null if it can. The ledger's every rule lives here. */
export function check(s: MarketState, e: MarketEventT): string | null {
  if (e.season_id !== s.season_id) return 'event from another season';
  if (e.seq !== s.seq + 1) return `expected seq ${s.seq + 1}, got ${e.seq}`;
  switch (e.type) {
    case 'funded':
      if (s.funds.has(e.ref)) return `fund ref ${e.ref} used twice`;
      if (!Number.isSafeInteger(s.minted + e.amount)) return 'credit supply overflows';
      return null;

    case 'attested':
      if (e.ref !== attestationRef(e.attestation)) return 'ref is not the attestation hash';
      if (e.attestation.season_id !== s.season_id) return 'attestation from another season';
      if (s.attestations.has(e.ref)) return `attestation ${e.ref} held twice`;
      if (s.missions.has(e.attestation.mission_id)) return `mission ${e.attestation.mission_id} attested twice`;
      return null;

    case 'listed': {
      const held = s.attestations.get(e.attestation_ref);
      if (!held) return 'listing cites an attestation the broker does not hold';
      if (held.owner !== e.seller) return 'seller does not own the run';
      if (s.listings.has(e.listing_id)) return `listing ${e.listing_id} listed twice`;
      const ids = e.packets.map((x) => packetId(x.packet));
      if (e.listing_id !== listingIdOf(e.packets.map((x) => encodePacket(x.packet)))) return 'listing id is not the hash of its packets';
      if (ids.some((id, i) => i > 0 && ids[i - 1]! >= id)) return 'packets not sorted by id, or repeated';
      const subjects = new Set(e.packets.map((x) => subject(factOf(x.packet))));
      if (subjects.size !== e.packets.length) return 'two packets on one subject';
      for (const { packet: p } of e.packets) {
        if (p.attestation_ref !== e.attestation_ref || p.season_id !== s.season_id || p.author_key !== held.attestation.author_key) return 'packet from another run';
        if (p.intel_type !== e.intel_type || classOf(p) !== e.intel_class) return 'mixed listing';
      }
      if (s.slots.has(slotKey(e.attestation_ref, e.intel_type, e.intel_class))) return 'run already listed this type and class';
      if (balanceOf(s, e.seller) < e.stake) return 'seller cannot cover the stake';
      return null;
    }

    case 'bought': {
      const l = s.listings.get(e.listing_id);
      if (!l) return `unknown listing ${e.listing_id}`;
      if (e.price !== l.price) return 'price is not the listing price';
      if (e.fee > e.price) return 'fee above price';
      if (e.buyer === l.seller) return 'seller bought own listing';
      if (s.slashes.has(e.listing_id)) return 'listing withdrawn';
      if (s.purchases.has(purchaseKey(e.buyer, e.mission_id, e.listing_id))) return 'purchase made twice';
      if (balanceOf(s, e.buyer) < e.price) return 'buyer overdrawn';
      return null;
    }

    case 'slashed': {
      const l = s.listings.get(e.listing_id);
      if (!l) return `unknown listing ${e.listing_id}`;
      if (s.slashes.has(e.listing_id)) return 'listing slashed twice';
      if (!forged(l)) return 'slashed a listing its own run does not contradict';
      if (!bought(s, e.listing_id, e.buyer, e.mission_id)) return 'slash names a purchase that was not made';
      if (e.refund > l.price || e.refund + e.burned !== l.stake) return 'slash does not split the stake';
      return null;
    }

    case 'carried': {
      if (e.from_season === s.season_id) return 'season carried into itself';
      if (s.carried.has(e.from_season)) return `season ${e.from_season} carried twice`;
      if (e.accounts.some((a, i) => i > 0 && e.accounts[i - 1]!.account >= a.account)) return 'accounts not sorted, or repeated';
      if (!Number.isSafeInteger(e.accounts.reduce((n, a) => n + a.amount, s.minted))) return 'credit supply overflows';
      return null;
    }
  }
}

/** Applies a checked event in place. A log that breaks a rule is corrupt. */
export function apply(s: MarketState, e: MarketEventT): void {
  const why = check(s, e);
  if (why) throw new MissionError('log_corrupt', `${s.season_id} seq ${e.seq}: ${why}`);
  s.seq = e.seq;
  const credit = (account: string, n: number) => s.balances.set(account, balanceOf(s, account) + n);
  switch (e.type) {
    case 'funded':
      s.funds.set(e.ref, { account: e.account, amount: e.amount });
      s.minted += e.amount;
      credit(e.account, e.amount);
      return;
    case 'attested':
      s.attestations.set(e.ref, { owner: e.owner, attestation: e.attestation });
      s.missions.set(e.attestation.mission_id, e.ref);
      for (const f of e.attestation.facts) {
        const key = witnessKey(f);
        s.witnesses.set(key, [...(s.witnesses.get(key) ?? []), { owner: e.owner, mission_id: e.attestation.mission_id, body: canonical(f.body) }]);
      }
      return;
    case 'listed':
      s.listings.set(e.listing_id, {
        listing_id: e.listing_id,
        seller: e.seller,
        attestation_ref: e.attestation_ref,
        intel_type: e.intel_type,
        intel_class: e.intel_class,
        price: e.price,
        stake: e.stake,
        packets: e.packets,
        listed_at: e.at,
      });
      s.slots.add(slotKey(e.attestation_ref, e.intel_type, e.intel_class));
      credit(e.seller, -e.stake);
      s.locked.set(e.listing_id, e.stake);
      return;
    case 'bought': {
      const l = s.listings.get(e.listing_id)!;
      s.purchases.set(purchaseKey(e.buyer, e.mission_id, e.listing_id), { listing_id: e.listing_id, buyer: e.buyer, mission_id: e.mission_id, price: e.price, fee: e.fee, at: e.at });
      credit(e.buyer, -e.price);
      credit(l.seller, e.price - e.fee);
      s.platform += e.fee;
      return;
    }
    case 'slashed':
      s.locked.delete(e.listing_id);
      s.slashes.set(e.listing_id, { listing_id: e.listing_id, buyer: e.buyer, mission_id: e.mission_id, refund: e.refund, burned: e.burned, at: e.at });
      credit(e.buyer, e.refund);
      s.burned += e.burned;
      return;
    case 'carried':
      s.carried.set(e.from_season, e.accounts);
      for (const a of e.accounts) {
        s.minted += a.amount;
        credit(a.account, a.amount);
      }
      return;
  }
}

/** A copy `apply` can change without touching `s`: every collection copied; the values in them are never changed in place. */
export function cloneMarket(s: MarketState): MarketState {
  const c = { ...s } as Record<string, unknown>;
  for (const [k, v] of Object.entries(s)) if (v instanceof Map) c[k] = new Map(v);
  else if (v instanceof Set) c[k] = new Set(v);
  return c as unknown as MarketState;
}

export function foldMarket(season_id: string, events: readonly MarketEventT[]): MarketState {
  const s = emptyMarket(season_id);
  for (const e of events) apply(s, e);
  return s;
}
