import { z } from 'zod';
import { HELIOS_DAY_MS } from '../content/calendar';
import { NodeId } from '../content/world';
import { checkProvenance, PROVENANCE_FAILURES, readAttestation, subject, type AttestationT } from '../intel/attestation';
import { PublicKey } from '../intel/keys';
import { DROP_REASONS, encodePacket, factOf, INTEL_TYPES, packetId, readPacket, type IntelType, type PacketDrop, type PacketT } from '../intel/packet';
import { MissionError } from '../mission/errors';
import { PlayerId } from '../mission/route/events';
import type { EventStore } from '../mission/store';
import { Ids } from '../protocol/ids';
import { INTEL_CLASSES, type IntelClass } from '../protocol/vocab';
import {
  apply,
  backing,
  check,
  classOf,
  DEFAULT_FEE_BPS,
  feeOf,
  foldMarket,
  forged,
  FundRef,
  listingIdOf,
  MarketEvent,
  MAX_FUND,
  MAX_LISTING_PACKETS,
  MAX_PRICE,
  purchaseKey,
  slotKey,
  spendable,
  type Listing,
  type MarketEventT,
  type MarketState,
  type NewMarketEvent,
  type Purchase,
} from './market';
import { DEFAULT_TRUST, listingPassport, minStake, packetPassports, reputationOf, type ListingPassport, type PacketPassport, type TrustConfig } from './trust';

/**
 * Knowledge Broker v0 (NOR-503; ADR-CG-016): a headless market where players
 * list, browse and buy intel packets with stub credits. No chain, no HTTP: the
 * host (the sim harness now, the Gate later) calls it in-process.
 *
 * Validates (every packet through `readPacket`, every run through the
 * oracle's attestation), stores (the season's event stream), relays (a buyer
 * gets the seller's exact signed bytes) and settles (buyer pays the price,
 * seller gets it less the platform fee). It proves a claim came from a real
 * run that saw it; it never judges whether a claim is true.
 *
 * Trust boundary: `fund`, `attest`, `snapshot` and `client` are for the host
 * only. The account passed to `list`, `browse` and `buy` is an identity the
 * host has authenticated; hand each player or bot only `client(account)`.
 * Rejections write nothing and are returned as values, with the detailed
 * reason logged; a thrown error is a host bug, a storage failure or a corrupt log.
 * API for the sim harness: README.md in this directory.
 */

/** How far ahead of the broker's clock a packet may be dated. */
export const MAX_CLOCK_SKEW_MS = 60_000;
/**
 * Times a buyer sees are rounded down to a bucket this long (one Helios day). An exact time is a fingerprint:
 * every listing from one run shares its `resolved_at`, so it would link them to each other and,
 * after one purchase, to the seller.
 */
export const SHOWN_TIME_BUCKET_MS = HELIOS_DAY_MS;
const coarse = (t: number) => t - (t % SHOWN_TIME_BUCKET_MS);

export const REJECT_REASONS = [
  ...DROP_REASONS,
  ...PROVENANCE_FAILURES,
  'invalid_request',
  'rate_limited',
  'season_closed',
  'wrong_season',
  'issued_in_future',
  'mixed_listing',
  'duplicate_claim',
  'already_listed',
  'unknown_attestation',
  'not_owner',
  'owner_conflict',
  'mission_already_attested',
  'claim_not_attested',
  'unknown_listing',
  'self_purchase',
  'price_above_max',
  'insufficient_credits',
  'stake_below_minimum',
  'stake_disabled',
  'listing_withdrawn',
] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

export type Outcome<T> = ({ ok: true } & T) | { ok: false; reason: RejectReason; packet_index: number | null };

export type BrokerOp = 'attest' | 'list' | 'browse' | 'buy';

/** What the reject log keeps: never input bytes, and an account only once it is a well-formed one. */
export interface RejectEntry {
  at: number;
  op: BrokerOp;
  account: string | null;
  reason: RejectReason;
  /** Which packet of a listing, when one packet is to blame. */
  packet_index: number | null;
  /** From the packet drop record, when `readPacket` dropped it. */
  bytes: number | null;
  sha256: string | null;
}

export interface BrokerConfig {
  /** Platform fee in basis points (1000 = 10%, GDD §4). Set by simulation (NOR-508). */
  feeBps: number;
  /** Rate-limit window on the game clock. */
  windowMs: number;
  /** Calls per account per window, refusals and replays included. */
  limits: { list: number; browse: number; buy: number };
  /** The trust layer (NOR-507), each part switchable for the simulation. */
  trust: TrustConfig;
}

export const DEFAULT_CONFIG: BrokerConfig = { feeBps: DEFAULT_FEE_BPS, windowMs: 3_600_000, limits: { list: 30, browse: 240, buy: 120 }, trust: DEFAULT_TRUST };

export interface BrokerDeps {
  store: EventStore<MarketEventT, NewMarketEvent>;
  season_id: string;
  /** When the season ends, on the game clock (`seasonEndsAt`). The market closes then. */
  closes_at: number;
  /** VITRUVIUS's public key: an attestation it did not sign is refused. */
  oracleKey: string;
  /** The game clock missions run on. Packet `issued_at` and attestation `resolved_at` use it too. */
  now: () => number;
  /** Required: every rejection is logged (ADR-CG-016 R1). */
  logReject: (e: RejectEntry) => void;
  config?: { feeBps?: number; windowMs?: number; limits?: Partial<BrokerConfig['limits']>; trust?: Partial<Omit<TrustConfig, 'weights'>> & { weights?: Partial<TrustConfig['weights']> } };
}

const Wire = z.union([z.string(), z.instanceof(Uint8Array)]);
export const ListRequest = z.strictObject({ packets: z.array(Wire).min(1).max(MAX_LISTING_PACKETS), price: z.int().min(1).max(MAX_PRICE), stake: z.int().min(0).max(MAX_PRICE).default(0) });
/** GDD §4 buyer flow: search by location and type. */
export const BrowseQuery = z.strictObject({ intel_type: z.enum(INTEL_TYPES).optional(), intel_class: z.enum(INTEL_CLASSES).optional(), node_id: NodeId.optional() });
/** One purchase per buyer, mission and listing: the Gate's per-mission rule, so a retried call is a free replay. */
export const BuyRequest = z.strictObject({ listing_id: Ids.listing, mission_id: Ids.mission, max_price: z.int().min(0).max(MAX_PRICE) });

/** What a buyer sees before paying: nothing that names the seller or lets them confirm the content by hashing. */
export interface ListingView {
  listing_id: string;
  intel_type: IntelType;
  intel_class: IntelClass | null;
  /** Where the claims are, sorted. */
  nodes: string[];
  claim_count: number;
  price: number;
  /** The worst across the bundle: `mismatch` if any claim disagrees with the seller's own run. */
  own_run_match: 'match' | 'mismatch';
  /** When the run resolved (the attestation's `resolved_at`), never the seller's own date. Rounded down to a `SHOWN_TIME_BUCKET_MS` bucket. */
  observed_at: number;
  /** Rounded down to a `SHOWN_TIME_BUCKET_MS` bucket. */
  listed_at: number;
  /** Null with the passport switched off. */
  passport: ListingPassport | null;
}

export interface Receipt {
  listing_id: string;
  mission_id: string;
  price: number;
  fee: number;
  /** The buyer's balance now, on a replay too. */
  balance: number;
  observed_at: number;
  /** The seller's signed packets, byte for byte: run each through `readPacket` before use. */
  packets: string[];
  /** One per packet, in the same order. Null with the passport switched off. */
  passports: PacketPassport[] | null;
  /** Paid back from the seller's stake when this purchase proved the listing forged. */
  refund: number;
  replayed: boolean;
}

/** An ended season's balances, stakes released, as the next season's broker takes them in. */
export interface ClosingBalances {
  season_id: string;
  accounts: { account: string; amount: number }[];
}

export interface MarketSnapshot {
  season_id: string;
  seq: number;
  minted: number;
  platform: number;
  burned: number;
  /** `locked`: stake bonded on listings and not slashed. */
  accounts: { account: string; balance: number; locked: number; reputation: number }[];
  listings: { listing_id: string; seller: string; intel_type: IntelType; intel_class: IntelClass | null; price: number; stake: number; own_run_match: ('match' | 'mismatch')[]; listed_at: number; sales: number; slashed: boolean }[];
  purchases: Purchase[];
  slashes: { listing_id: string; buyer: string; refund: number; burned: number; at: number }[];
}

/** One account's door to the market: what a player, an agent's host or a sim bot is given. */
export interface AccountClient {
  readonly account: string;
  list(req: unknown): Outcome<{ listing: ListingView; replayed: boolean }>;
  browse(query?: unknown): Outcome<{ listings: ListingView[] }>;
  buy(req: unknown): Outcome<Receipt>;
  balance(): number;
}

type Fail = Extract<Outcome<object>, { ok: false }>;

export class Broker {
  private state: MarketState;
  private readonly cfg: BrokerConfig;
  /** Calls per `op:account` in the current window. In memory only, like the Gate's limits. */
  private counts = new Map<string, number>();
  private window = -1;

  constructor(private readonly deps: BrokerDeps) {
    const c = deps.config ?? {};
    this.cfg = {
      feeBps: c.feeBps ?? DEFAULT_CONFIG.feeBps,
      windowMs: c.windowMs ?? DEFAULT_CONFIG.windowMs,
      limits: { ...DEFAULT_CONFIG.limits, ...c.limits },
      trust: { ...DEFAULT_TRUST, ...c.trust, weights: { ...DEFAULT_TRUST.weights, ...c.trust?.weights } },
    };
    const t = this.cfg.trust;
    const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
    if (!Ids.season.safeParse(deps.season_id).success) throw new Error('broker: season_id must be a season id');
    if (!Number.isSafeInteger(deps.closes_at) || deps.closes_at < 0) throw new Error('broker: closes_at must be a non-negative integer');
    if (!PublicKey.safeParse(deps.oracleKey).success) throw new Error('broker: oracleKey must be an Ed25519 public key');
    if (!Number.isInteger(this.cfg.feeBps) || this.cfg.feeBps < 0 || this.cfg.feeBps > 10_000) throw new Error('broker: feeBps must be an integer from 0 to 10000');
    if (!positive(this.cfg.windowMs) || !Object.values(this.cfg.limits).every(positive)) throw new Error('broker: windowMs and limits must be positive integers');
    if (!Number.isInteger(t.minStakeBps) || t.minStakeBps < 0 || t.minStakeBps > 10_000) throw new Error('broker: trust.minStakeBps must be an integer from 0 to 10000');
    if (t.stakeReleaseMs !== null && !positive(t.stakeReleaseMs)) throw new Error('broker: trust.stakeReleaseMs must be a positive integer or null');
    if (!positive(t.halfLifeMs) || !Object.values(t.weights).every((w) => Number.isFinite(w) && w >= 0)) throw new Error('broker: trust.halfLifeMs must be a positive integer and weights non-negative');
    this.state = this.reload();
  }

  // ------------------------------------------------------------ trusted

  /** Mints stub credits (host only), until the season closes. Once per `ref`: a retry after a crash never mints twice. */
  fund(account: string, amount: number, ref: string): { balance: number; replayed: boolean } {
    if (!PlayerId.safeParse(account).success) throw new MissionError('invalid_event', 'fund: account must be a player id');
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > MAX_FUND) throw new MissionError('invalid_event', `fund: amount must be an integer from 1 to ${MAX_FUND}`);
    if (!FundRef.safeParse(ref).success) throw new MissionError('invalid_event', 'fund: bad ref');
    const prior = this.state.funds.get(ref);
    if (!prior && this.deps.now() >= this.deps.closes_at) throw new MissionError('invalid_event', 'fund: the season has closed; its closing balances are final');
    if (prior) {
      if (prior.account !== account || prior.amount !== amount) throw new MissionError('invalid_event', `fund: ref ${ref} already used with other terms`);
      return { balance: this.balance(account), replayed: true };
    }
    this.commit({ type: 'funded', season_id: this.deps.season_id, at: this.deps.now(), account, amount, ref });
    return { balance: this.balance(account), replayed: false };
  }

  /**
   * Holds the oracle's attestation of a resolved run for the player who owns it (host only;
   * NOR-514 calls it at resolution). Only that player may list the run's packets.
   */
  attest(attestation: unknown, owner: string): Outcome<{ ref: string; replayed: boolean }> {
    const at = this.deps.now();
    const fail = (reason: RejectReason) => this.reject('attest', PlayerId.safeParse(owner).success ? owner : null, at, reason);
    if (!PlayerId.safeParse(owner).success) return fail('invalid_request');
    const read = readAttestation(attestation, this.deps.oracleKey);
    if (!read.ok) return fail(read.reason);
    const { attestation: a, ref } = read;
    if (a.season_id !== this.deps.season_id) return fail('wrong_season');
    const held = this.state.attestations.get(ref);
    if (held) return held.owner === owner ? { ok: true, ref, replayed: true } : fail('owner_conflict');
    if (this.state.missions.has(a.mission_id)) return fail('mission_already_attested');
    this.commit({ type: 'attested', season_id: this.deps.season_id, at, ref, owner, attestation: a });
    return { ok: true, ref, replayed: false };
  }

  /** The whole market for metrics (host only). Plain JSON, a fresh copy; no packets or attestations. */
  snapshot(): MarketSnapshot {
    const s = this.state;
    const sales = new Map<string, number>();
    for (const p of s.purchases.values()) sales.set(p.listing_id, (sales.get(p.listing_id) ?? 0) + 1);
    const now = this.deps.now();
    return {
      season_id: s.season_id,
      seq: s.seq,
      minted: s.minted,
      platform: s.platform,
      burned: s.burned,
      accounts: [...s.balances.entries()]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([account]) => ({ account, balance: this.balance(account), locked: this.locked(account), reputation: reputationOf(s, account, now, this.cfg.trust) })),
      listings: [...s.listings.values()].map((l) => ({
        listing_id: l.listing_id,
        seller: l.seller,
        intel_type: l.intel_type,
        intel_class: l.intel_class,
        price: l.price,
        stake: l.stake,
        own_run_match: l.packets.map((x) => x.own_run_match),
        listed_at: l.listed_at,
        sales: sales.get(l.listing_id) ?? 0,
        slashed: s.slashes.has(l.listing_id),
      })),
      purchases: [...s.purchases.values()].map((p) => ({ ...p })),
      slashes: [...s.slashes.values()].map(({ listing_id, buyer, refund, burned, at }) => ({ listing_id, buyer, refund, burned, at })),
    };
  }

  /**
   * The season's closing balances (host only), once it has closed: each account's balance plus
   * its stakes still locked, which are released. Hand them to the next season's `carry`.
   */
  closing(): ClosingBalances {
    if (this.deps.now() < this.deps.closes_at) throw new MissionError('invalid_event', 'closing: the season has not closed');
    const accounts = new Set([...this.state.balances.keys(), ...[...this.state.locked.keys()].map((id) => this.state.listings.get(id)!.seller)]);
    return {
      season_id: this.deps.season_id,
      accounts: [...accounts]
        .sort()
        .map((account) => ({ account, amount: this.balance(account) + this.locked(account) }))
        .filter((a) => a.amount > 0),
    };
  }

  /** Brings the previous season's closing balances in (host only). Once per season: the same balances again are a replay; any other season is refused. */
  carry(closing: ClosingBalances): { replayed: boolean } {
    const c = z.strictObject({ season_id: Ids.season, accounts: z.array(z.strictObject({ account: PlayerId, amount: z.int().min(1) })) }).safeParse(closing);
    if (!c.success) throw new MissionError('invalid_event', 'carry: bad closing balances');
    if (c.data.season_id === this.deps.season_id) throw new MissionError('invalid_event', 'carry: a season cannot carry into itself');
    const prior = this.state.carried.get(c.data.season_id);
    if (prior) {
      if (JSON.stringify(prior) !== JSON.stringify(c.data.accounts)) throw new MissionError('invalid_event', `carry: ${c.data.season_id} already carried with other balances`);
      return { replayed: true };
    }
    if (this.state.carried.size > 0) throw new MissionError('invalid_event', 'carry: this season already carries another season in');
    this.commit({ type: 'carried', season_id: this.deps.season_id, at: this.deps.now(), from_season: c.data.season_id, accounts: c.data.accounts });
    return { replayed: false };
  }

  /** A seller's reputation now (host only; buyers read it from the passport). */
  reputation(account: string): number {
    return this.cachedReputation(account);
  }

  /** Reputation is a pure function of the log and the clock, so it is cached until either moves (a browse builds one passport per listing). */
  private repCache = { seq: -1, at: -1, map: new Map<string, number>() };
  private cachedReputation(account: string): number {
    const now = this.deps.now();
    if (this.repCache.seq !== this.state.seq || this.repCache.at !== now) this.repCache = { seq: this.state.seq, at: now, map: new Map() };
    let rep = this.repCache.map.get(account);
    if (rep === undefined) this.repCache.map.set(account, (rep = reputationOf(this.state, account, now, this.cfg.trust)));
    return rep;
  }

  /** Stake an account has bonded on listings and not yet had back: neither slashed nor past its release. */
  locked(account: string): number {
    const now = this.deps.now();
    let n = 0;
    for (const [id, stake] of this.state.locked) {
      const l = this.state.listings.get(id)!;
      if (l.seller === account && l.release_at > now) n += stake;
    }
    return n;
  }

  /** The door for one authenticated account. */
  client(account: string): AccountClient {
    if (!PlayerId.safeParse(account).success) throw new MissionError('invalid_event', 'client: account must be a player id');
    return {
      account,
      list: (req) => this.list(account, req),
      browse: (query) => this.browse(account, query),
      buy: (req) => this.buy(account, req),
      balance: () => this.balance(account),
    };
  }

  /** The attestation held for a mission, or null (host only: it is the seller's whole run). */
  attestation(missionId: string): { ref: string; owner: string; attestation: AttestationT } | null {
    const ref = this.state.missions.get(missionId);
    const held = ref === undefined ? undefined : this.state.attestations.get(ref);
    return ref !== undefined && held ? { ref, owner: held.owner, attestation: held.attestation } : null;
  }

  /** What an account can spend now, stakes already released included. */
  balance(account: string): number {
    return spendable(this.state, account, this.deps.now());
  }

  // ------------------------------------------------------------ per account

  /**
   * Lists 1 to 12 signed packets from one run the seller owns, of one type (and one hazard class),
   * at a fixed price. One listing per run, type and class. Listing the same packets again at the
   * same price is a replay.
   */
  list(seller: string, req: unknown): Outcome<{ listing: ListingView; replayed: boolean }> {
    const at = this.deps.now();
    if (!PlayerId.safeParse(seller).success) return this.reject('list', null, at, 'invalid_request');
    const limited = this.limit('list', seller, at);
    if (limited) return limited;
    const fail = (reason: RejectReason, packet_index: number | null = null, drop: PacketDrop | null = null) => this.reject('list', seller, at, reason, packet_index, drop);

    const packetsIn = (req as { packets?: unknown } | null)?.packets;
    if (Array.isArray(packetsIn) && packetsIn.length > MAX_LISTING_PACKETS) return fail('invalid_request');
    const parsed = ListRequest.safeParse(req);
    if (!parsed.success) return fail('invalid_request');
    if (at >= this.deps.closes_at) return fail('season_closed');

    const packets: PacketT[] = [];
    for (const [i, raw] of parsed.data.packets.entries()) {
      let drop: PacketDrop | null = null;
      const read = readPacket(raw, (d) => (drop = d));
      if (!read.ok) return fail(read.reason, i, drop);
      packets.push(read.packet);
    }
    const first = packets[0]!;
    for (const [i, p] of packets.entries()) {
      if (p.season_id !== this.deps.season_id) return fail('wrong_season', i);
      if (p.issued_at > at + MAX_CLOCK_SKEW_MS) return fail('issued_in_future', i);
      if (p.attestation_ref !== first.attestation_ref || p.intel_type !== first.intel_type || classOf(p) !== classOf(first)) return fail('mixed_listing', i);
    }
    const ids = new Set<string>();
    const subjects = new Set<string>();
    for (const [i, p] of packets.entries()) {
      const id = packetId(p);
      const subj = subject(factOf(p));
      if (ids.has(id) || subjects.has(subj)) return fail('duplicate_claim', i);
      ids.add(id);
      subjects.add(subj);
    }

    const held = this.state.attestations.get(first.attestation_ref);
    if (!held) return fail('unknown_attestation');
    if (held.owner !== seller) return fail('not_owner');

    const { price, stake } = parsed.data;
    const listing_id = listingIdOf(packets.map(encodePacket));
    const existing = this.state.listings.get(listing_id);
    if (existing) return existing.price === price && existing.stake === stake ? { ok: true, listing: this.view(existing, seller), replayed: true } : fail('already_listed');
    const t = this.cfg.trust;
    if (!t.stake && stake > 0) return fail('stake_disabled');
    if (t.stake && stake < minStake(price, t.minStakeBps)) return fail('stake_below_minimum');

    const checked: { packet: PacketT; own_run_match: 'match' | 'mismatch' }[] = [];
    for (const [i, p] of packets.entries()) {
      const prov = checkProvenance(p, held.attestation, this.deps.oracleKey);
      if (!prov.ok) return fail(prov.reason, i);
      // Claims must be within what the run observed (mvp-scope); a claim that contradicts it is legal and flagged.
      if (prov.own_run_match === 'unchecked') return fail('claim_not_attested', i);
      checked.push({ packet: p, own_run_match: prov.own_run_match });
    }
    const intel_class = classOf(first);
    if (this.state.slots.has(slotKey(first.attestation_ref, first.intel_type, intel_class))) return fail('already_listed');
    if (this.balance(seller) < stake) return fail('insufficient_credits');

    checked.sort((a, b) => (packetId(a.packet) < packetId(b.packet) ? -1 : 1));
    this.commit({
      type: 'listed',
      season_id: this.deps.season_id,
      at,
      listing_id,
      seller,
      attestation_ref: first.attestation_ref,
      intel_type: first.intel_type,
      intel_class,
      price,
      stake,
      release_at: t.stakeReleaseMs === null ? this.deps.closes_at : Math.min(at + t.stakeReleaseMs, this.deps.closes_at),
      packets: checked,
    });
    return { ok: true, listing: this.view(this.state.listings.get(listing_id)!, seller), replayed: false };
  }

  /** Open listings, without the caller's own, ordered by listing id (not by when they were listed, which would group a seller's listings). */
  browse(account: string, query: unknown = {}): Outcome<{ listings: ListingView[] }> {
    const at = this.deps.now();
    if (!PlayerId.safeParse(account).success) return this.reject('browse', null, at, 'invalid_request');
    const limited = this.limit('browse', account, at);
    if (limited) return limited;
    const q = BrowseQuery.safeParse(query);
    if (!q.success) return this.reject('browse', account, at, 'invalid_request');
    if (at >= this.deps.closes_at) return this.reject('browse', account, at, 'season_closed');
    const { intel_type, intel_class, node_id } = q.data;
    const listings = [...this.state.listings.values()]
      .filter((l) => l.seller !== account && !this.state.slashes.has(l.listing_id) && (!intel_type || l.intel_type === intel_type) && (!intel_class || l.intel_class === intel_class))
      .map((l) => this.view(l, account))
      .filter((v) => !node_id || v.nodes.includes(node_id))
      .sort((a, b) => (a.listing_id < b.listing_id ? -1 : 1));
    return { ok: true, listings };
  }

  /** Buys a listing for a mission. The same buyer, mission and listing again returns the first receipt, free. */
  buy(buyer: string, req: unknown): Outcome<Receipt> {
    const at = this.deps.now();
    if (!PlayerId.safeParse(buyer).success) return this.reject('buy', null, at, 'invalid_request');
    const limited = this.limit('buy', buyer, at);
    if (limited) return limited;
    const fail = (reason: RejectReason) => this.reject('buy', buyer, at, reason);
    const parsed = BuyRequest.safeParse(req);
    if (!parsed.success) return fail('invalid_request');
    const { listing_id, mission_id, max_price } = parsed.data;

    // Before every other check: a retry after a crash is never charged twice, even after the season closes.
    const prior = this.state.purchases.get(purchaseKey(buyer, mission_id, listing_id));
    if (prior) return this.receipt(prior, true);

    if (at >= this.deps.closes_at) return fail('season_closed');
    const l = this.state.listings.get(listing_id);
    if (!l) return fail('unknown_listing');
    if (l.seller === buyer) return fail('self_purchase');
    if (this.state.slashes.has(listing_id)) return fail('listing_withdrawn');
    if (l.price > max_price) return fail('price_above_max');
    if (this.balance(buyer) < l.price) return fail('insufficient_credits');
    // The sale delivers a claim the seller's own oracle log contradicts: proven false (R3).
    // Only the stake still standing behind the listing pays: none once its quiet period has passed.
    const b = backing(this.state, l, at);
    const refund = Math.min(b, l.price);
    const slash = this.cfg.trust.slashing && forged(l) ? { refund, burned: b - refund } : null;
    this.commit({ type: 'bought', season_id: this.deps.season_id, at, listing_id, buyer, mission_id, price: l.price, fee: feeOf(l.price, this.cfg.feeBps), slash });
    return this.receipt(this.state.purchases.get(purchaseKey(buyer, mission_id, listing_id))!, false);
  }

  // ------------------------------------------------------------ internals

  /** `viewer`: whose runs the passport leaves out, so a buyer cannot test a claim against their own run before paying. */
  private view(l: Listing, viewer: string): ListingView {
    const nodes = new Set<string>();
    for (const { packet: p } of l.packets) if ('node_id' in p.body) nodes.add(p.body.node_id);
    return {
      listing_id: l.listing_id,
      intel_type: l.intel_type,
      intel_class: l.intel_class,
      nodes: [...nodes].sort(),
      claim_count: l.packets.length,
      price: l.price,
      own_run_match: l.packets.some((x) => x.own_run_match === 'mismatch') ? 'mismatch' : 'match',
      observed_at: this.observedAt(l),
      listed_at: coarse(l.listed_at),
      passport: this.cfg.trust.passport ? listingPassport(this.state, l, viewer, this.observedAt(l), this.deps.now(), this.cfg.trust, (a) => this.cachedReputation(a)) : null,
    };
  }

  private observedAt(l: Listing): number {
    return coarse(this.state.attestations.get(l.attestation_ref)!.attestation.resolved_at);
  }

  private receipt(p: Purchase, replayed: boolean): Outcome<Receipt> {
    const l = this.state.listings.get(p.listing_id)!;
    const slash = this.state.slashes.get(p.listing_id);
    return {
      ok: true,
      listing_id: p.listing_id,
      mission_id: p.mission_id,
      price: p.price,
      fee: p.fee,
      balance: this.balance(p.buyer),
      observed_at: this.observedAt(l),
      packets: l.packets.map((x) => encodePacket(x.packet)),
      passports: this.cfg.trust.passport ? packetPassports(this.state, l, p.buyer, this.observedAt(l), this.deps.now(), this.cfg.trust) : null,
      refund: slash && slash.buyer === p.buyer && slash.mission_id === p.mission_id ? slash.refund : 0,
      replayed,
    };
  }

  /** Counts the call, refusals and replays included. Only the first refusal per window is logged. */
  private limit(op: 'list' | 'browse' | 'buy', account: string, at: number): Fail | null {
    const w = Math.floor(at / this.cfg.windowMs);
    if (w !== this.window) {
      this.window = w;
      this.counts.clear();
    }
    const key = `${op}:${account}`;
    const n = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, n);
    const cap = this.cfg.limits[op];
    if (n <= cap) return null;
    if (n === cap + 1) return this.reject(op, account, at, 'rate_limited');
    return { ok: false, reason: 'rate_limited', packet_index: null };
  }

  private reject(op: BrokerOp, account: string | null, at: number, reason: RejectReason, packet_index: number | null = null, drop: PacketDrop | null = null): Fail {
    this.deps.logReject({ at, op, account, reason, packet_index, bytes: drop?.bytes ?? null, sha256: drop?.sha256 ?? null });
    return { ok: false, reason, packet_index };
  }

  /** Checks, appends at the expected seq, then applies. On any storage failure the cache is rebuilt from the log. */
  private commit(e: NewMarketEvent): void {
    const next = MarketEvent.parse({ ...e, seq: this.state.seq + 1 });
    const why = check(this.state, next);
    if (why) throw new Error(`broker: refused to write an inconsistent event (${why})`);
    try {
      const [stored] = this.deps.store.append(this.deps.season_id, this.state.seq, [e]);
      apply(this.state, stored!);
    } catch (err) {
      this.state = this.reload();
      throw err;
    }
  }

  private reload(): MarketState {
    return foldMarket(this.deps.season_id, this.deps.store.read(this.deps.season_id));
  }
}
