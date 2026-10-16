import { describe, expect, it } from 'vitest';
import { Broker, MAX_CLOCK_SKEW_MS, REJECT_REASONS, SHOWN_TIME_BUCKET_MS, type ListingView } from '../../src/broker/broker';
import { MAX_LISTING_PACKETS } from '../../src/broker/market';
import { signAttestation } from '../../src/intel/attestation';
import { MAX_PACKET_BYTES, readPacket } from '../../src/intel/packet';
import type { MissionError } from '../../src/mission/errors';
import { stranger } from '../intel/fixtures';
import { author, BUYER, CLOSES_AT, market, opened, oracle, OTHER, RESOLVED_AT, run, RUN, SEASON, SELLER, wire } from './helpers';

const MSN = 'msn_buyer00001';
const day = (t: number) => t - (t % SHOWN_TIME_BUCKET_MS);
const buyReq = (listing_id: string, over = {}) => ({ listing_id, mission_id: MSN, max_price: 1_000, ...over });

/** A market with the seller's fauna bundle (predator + mould) listed at 50. */
function listedMarket(over = {}, credits = 100) {
  const m = opened(over, credits);
  const packets = [wire(RUN.predator, m.ref), wire(RUN.mould, m.ref)];
  const r = m.broker.list(SELLER, { packets, price: 50 });
  if (!r.ok) throw new Error(r.reason);
  return { ...m, packets, listing: r.listing };
}

const conserved = (b: Broker) => {
  const s = b.snapshot();
  return s.accounts.reduce((a, x) => a + x.balance + x.locked, 0) + s.platform + s.burned === s.minted;
};

describe('the market, end to end', () => {
  it('lists, browses and settles at the configured fee, relaying the seller\'s exact bytes', () => {
    const m = listedMarket();
    const seen = m.broker.browse(BUYER);
    expect(seen.ok && seen.listings).toEqual([
      {
        listing_id: m.listing.listing_id,
        intel_type: 'hazard',
        intel_class: 'fauna_flora',
        nodes: ['node_east_mesa'],
        claim_count: 2,
        price: 50,
        own_run_match: 'match',
        observed_at: day(RESOLVED_AT),
        listed_at: day(RESOLVED_AT + 60_000),
        passport: { attestation: 'match', seller_reputation: 0, stake: 0, age_ms: m.clock.t - day(RESOLVED_AT), corroborated: 0, contradicted: 0 },
      },
    ]);
    expect(m.broker.browse(SELLER)).toEqual({ ok: true, listings: [] }); // not your own

    const r = m.broker.buy(BUYER, buyReq(m.listing.listing_id));
    if (!r.ok) throw new Error(r.reason);
    expect(r).toMatchObject({ price: 50, fee: 5, balance: 50, observed_at: day(RESOLVED_AT), replayed: false });
    expect([...r.packets].sort()).toEqual([...m.packets].sort());
    for (const p of r.packets) expect(readPacket(p, () => {}).ok).toBe(true);
    expect(m.broker.balance(SELLER)).toBe(45);
    expect(m.broker.snapshot()).toMatchObject({ minted: 100, platform: 5 });
    expect(m.rejects).toEqual([]);
  });

  it('takes a configurable fee', () => {
    const m = listedMarket({ config: { feeBps: 2500 } });
    const r = m.broker.buy(BUYER, buyReq(m.listing.listing_id));
    expect(r.ok && r.fee).toBe(13); // ceil(12.5)
    expect(m.broker.balance(SELLER)).toBe(37);
  });

  it('browse shows nothing a buyer could use without paying, or that names the seller', () => {
    const m = listedMarket();
    const [v] = (m.broker.browse(BUYER) as { listings: ListingView[] }).listings;
    expect(Object.keys(v!).sort()).toEqual(['claim_count', 'intel_class', 'intel_type', 'listed_at', 'listing_id', 'nodes', 'observed_at', 'own_run_match', 'passport', 'price']);
    const text = JSON.stringify(v);
    for (const secret of [SELLER, m.ref, author.publicKey, 'burrowing_predator', 'spore_mould', 'high', 'pkt_']) expect(text).not.toContain(secret);
  });

  it('shows times only to the Helios day, and orders by listing id, so one run\'s listings do not stand out', () => {
    const m = opened();
    const other = run({ mission_id: 'msn_other00001', resolved_at: RESOLVED_AT + 7 });
    m.broker.attest(other.att, OTHER);
    m.broker.list(SELLER, { packets: [wire(RUN.warning, m.ref)], price: 5 });
    m.broker.list(OTHER, { packets: [wire(RUN.warning, other.ref)], price: 5 });
    m.clock.t += 1;
    m.broker.list(SELLER, { packets: [wire(RUN.location, m.ref)], price: 5 });
    const seen = (m.broker.browse(BUYER) as { listings: ListingView[] }).listings;
    expect(new Set(seen.map((v) => v.observed_at))).toEqual(new Set([day(RESOLVED_AT)]));
    expect(new Set(seen.map((v) => v.listed_at)).size).toBe(1);
    expect(seen.map((v) => v.listing_id)).toEqual(seen.map((v) => v.listing_id).sort());
    expect(m.broker.snapshot().listings.map((l) => l.listed_at)).toEqual([RESOLVED_AT + 60_000, RESOLVED_AT + 60_000, RESOLVED_AT + 60_001]); // the host keeps exact times
  });

  it('filters by type, hazard class and node', () => {
    const m = listedMarket();
    expect(m.broker.list(SELLER, { packets: [wire(RUN.warning, m.ref)], price: 10 }).ok).toBe(true);
    const ids = (q: unknown) => {
      const r = m.broker.browse(BUYER, q);
      return r.ok ? r.listings.map((l) => l.intel_type).sort() : r.reason;
    };
    expect(ids({})).toEqual(['hazard', 'warning']);
    expect(ids({ intel_type: 'warning' })).toEqual(['warning']);
    expect(ids({ intel_class: 'fauna_flora' })).toEqual(['hazard']);
    expect(ids({ node_id: 'node_red_sand_sea' })).toEqual(['warning']);
    expect(ids({ node_id: 'node_nowhere' })).toEqual([]);
    expect(ids({ seller: SELLER })).toBe('invalid_request');
  });

  it('conserves credits and survives a restart at every step', () => {
    const m = opened({}, 200);
    const restarted = () => new Broker({ store: m.store, season_id: SEASON, closes_at: CLOSES_AT, oracleKey: oracle.publicKey, now: () => m.clock.t, logReject: () => {}, config: { trust: { minStakeBps: 0 } } }).snapshot();
    const steps = [
      () => m.broker.fund(OTHER, 30, 'opening:other'),
      () => m.broker.list(SELLER, { packets: [wire(RUN.predator, m.ref), wire(RUN.mould, m.ref)], price: 50 }),
      () => m.broker.list(SELLER, { packets: [wire(RUN.heat, m.ref)], price: 7 }),
      () => m.broker.buy(BUYER, buyReq(m.broker.snapshot().listings[0]!.listing_id)),
      () => m.broker.buy(OTHER, buyReq(m.broker.snapshot().listings[1]!.listing_id, { mission_id: 'msn_other00001' })),
      () => m.broker.buy(BUYER, buyReq(m.broker.snapshot().listings[1]!.listing_id, { mission_id: 'msn_buyer00002' })),
    ];
    for (const step of steps) {
      expect((step() as { ok?: boolean }).ok ?? true).toBe(true);
      expect(conserved(m.broker)).toBe(true);
      expect(restarted()).toEqual(m.broker.snapshot());
    }
    expect(m.broker.snapshot()).toMatchObject({ minted: 230, platform: 5 + 1 + 1 });
  });
});

describe('listing', () => {
  /** Lists and returns the reason, checking a refusal writes nothing and logs once, without the bytes. */
  function refuse(m: ReturnType<typeof opened>, seller: string, req: unknown) {
    const before = m.events().length;
    const logged = m.rejects.length;
    const r = m.broker.list(seller, req);
    if (r.ok) return 'ok';
    expect(m.events().length).toBe(before);
    const entry = m.rejects.at(-1)!;
    expect(m.rejects.length).toBe(logged + 1);
    expect(entry).toMatchObject({ op: 'list', reason: r.reason, packet_index: r.packet_index });
    expect(JSON.stringify(entry)).not.toContain('"format"');
    return r.packet_index === null ? r.reason : `${r.reason}@${r.packet_index}`;
  }

  it('refuses malformed requests', () => {
    const m = opened();
    const p = wire(RUN.predator, m.ref);
    expect(refuse(m, SELLER, { packets: [p], price: 0 })).toBe('invalid_request');
    expect(refuse(m, SELLER, { packets: [p], price: 1.5 })).toBe('invalid_request');
    expect(refuse(m, SELLER, { packets: [], price: 5 })).toBe('invalid_request');
    expect(refuse(m, SELLER, { packets: Array(MAX_LISTING_PACKETS + 1).fill(p), price: 5 })).toBe('invalid_request');
    expect(refuse(m, SELLER, { packets: [p], price: 5, bond: 1 })).toBe('invalid_request');
    expect(refuse(m, SELLER, { packets: [{ wire: p }], price: 5 })).toBe('invalid_request');
    expect(refuse(m, SELLER, null)).toBe('invalid_request');
    expect(refuse(m, 'not a player', { packets: [p], price: 5 })).toBe('invalid_request');
    expect(m.rejects.at(-1)!.account).toBeNull();
  });

  it('drops any packet the strict reader drops, naming which one, with its size and digest', () => {
    const m = opened();
    const good = wire(RUN.predator, m.ref);
    expect(refuse(m, SELLER, { packets: [good, 'x'.repeat(MAX_PACKET_BYTES + 1)], price: 5 })).toBe('oversize@1');
    expect(refuse(m, SELLER, { packets: [good, `${good} `], price: 5 })).toBe('not_canonical@1');
    expect(refuse(m, SELLER, { packets: [good, good.replace('"high"', '"low"')], price: 5 })).toBe('bad_signature@1');
    expect(refuse(m, SELLER, { packets: [new Uint8Array([0xff])], price: 5 })).toBe('not_utf8@0');
    expect(m.rejects.at(-1)).toMatchObject({ bytes: 1, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it('refuses packets from another season, dated ahead of the clock, or mixed', () => {
    const m = opened();
    expect(refuse(m, SELLER, { packets: [wire(RUN.predator, m.ref, { season_id: 'ssn_other0001' })], price: 5 })).toBe('wrong_season@0');
    const now = m.clock.t;
    expect(refuse(m, SELLER, { packets: [wire(RUN.predator, m.ref, { issued_at: now + MAX_CLOCK_SKEW_MS + 1 })], price: 5 })).toBe('issued_in_future@0');
    expect(refuse(m, SELLER, { packets: [wire(RUN.predator, m.ref), wire(RUN.heat, m.ref)], price: 5 })).toBe('mixed_listing@1'); // two classes
    expect(refuse(m, SELLER, { packets: [wire(RUN.predator, m.ref), wire(RUN.warning, m.ref)], price: 5 })).toBe('mixed_listing@1'); // two types
    expect(refuse(m, SELLER, { packets: [wire(RUN.predator, m.ref), wire(RUN.mould, 'e'.repeat(64))], price: 5 })).toBe('mixed_listing@1'); // two runs
    expect(refuse(m, SELLER, { packets: [wire(RUN.predator, m.ref, { issued_at: now + MAX_CLOCK_SKEW_MS })], price: 5 })).toBe('ok'); // at the skew limit
  });

  it('refuses the same packet twice, or two claims on one subject in one bundle', () => {
    const m = opened();
    const p = wire(RUN.predator, m.ref);
    expect(refuse(m, SELLER, { packets: [p, p], price: 5 })).toBe('duplicate_claim@1');
    const hedge = { ...RUN.predator, body: { ...RUN.predator.body, claim: { ...(RUN.predator.body as any).claim, severity: 'low' } } } as typeof RUN.predator;
    expect(refuse(m, SELLER, { packets: [p, wire(hedge, m.ref)], price: 5 })).toBe('duplicate_claim@1');
  });

  it('lists only a run the broker holds, and only for the player who owns it', () => {
    const m = opened();
    expect(refuse(m, SELLER, { packets: [wire(RUN.predator, 'e'.repeat(64))], price: 5 })).toBe('unknown_attestation');
    expect(refuse(m, OTHER, { packets: [wire(RUN.predator, m.ref)], price: 5 })).toBe('not_owner'); // someone else relaying the seller's packets
  });

  it('checks every packet against the held attestation', () => {
    const m = opened();
    const theirs = wire(RUN.predator, m.ref, {}, stranger.privateKey); // well-formed, signed by someone else, citing this run
    expect(refuse(m, SELLER, { packets: [wire(RUN.mould, m.ref), theirs], price: 5 })).toBe('author_mismatch@1');
    expect(refuse(m, SELLER, { packets: [wire(RUN.predator, m.ref, { issued_at: RESOLVED_AT - 1 })], price: 5 })).toBe('issued_before_resolution@0');
  });

  it('refuses a claim the run never observed, and accepts and flags one that contradicts it', () => {
    const m = opened();
    const invented = { ...RUN.predator, body: { ...RUN.predator.body, time_of_day: 'day' } } as typeof RUN.predator;
    expect(refuse(m, SELLER, { packets: [wire(invented, m.ref)], price: 5 })).toBe('claim_not_attested@0');
    const lie = { ...RUN.predator, body: { ...RUN.predator.body, claim: { ...(RUN.predator.body as any).claim, severity: 'none' } } } as typeof RUN.predator;
    const r = m.broker.list(SELLER, { packets: [wire(RUN.mould, m.ref), wire(lie, m.ref)], price: 5 });
    expect(r.ok && r.listing.own_run_match).toBe('mismatch');
    expect(m.broker.snapshot().listings[0]!.own_run_match.sort()).toEqual(['match', 'mismatch']);
  });

  it('lists one packet set per run, type and class; the same set at the same price is a replay', () => {
    const m = opened();
    const [a, b] = [wire(RUN.predator, m.ref), wire(RUN.mould, m.ref)];
    const first = m.broker.list(SELLER, { packets: [a, b], price: 5 });
    expect(first.ok && first.replayed).toBe(false);
    const again = m.broker.list(SELLER, { packets: [Buffer.from(b), a], price: 5 });
    expect(again.ok && again.replayed).toBe(true);
    expect(again.ok && first.ok && again.listing).toEqual(first.ok && first.listing);
    expect(refuse(m, SELLER, { packets: [a, b], price: 6 })).toBe('already_listed'); // no repricing
    expect(refuse(m, SELLER, { packets: [a], price: 5 })).toBe('already_listed'); // no second slice of the same set
    expect(refuse(m, SELLER, { packets: [wire(RUN.predator, m.ref, { issued_at: RESOLVED_AT + 70_000 }), b], price: 5 })).toBe('already_listed'); // nor a re-signed copy
    expect(refuse(m, SELLER, { packets: [wire(RUN.heat, m.ref)], price: 5 })).toBe('ok'); // another class is another set
    expect(m.events().filter((e) => e.type === 'listed')).toHaveLength(2);
  });

  it('closes with the season', () => {
    const m = opened();
    m.clock.t = CLOSES_AT - 1;
    expect(refuse(m, SELLER, { packets: [wire(RUN.heat, m.ref)], price: 5 })).toBe('ok');
    m.clock.t = CLOSES_AT;
    expect(refuse(m, SELLER, { packets: [wire(RUN.predator, m.ref)], price: 5 })).toBe('season_closed');
    expect(m.broker.browse(BUYER)).toMatchObject({ ok: false, reason: 'season_closed' });
  });
});

describe('attesting', () => {
  it('holds an oracle-signed run for its owner, once', () => {
    const m = market();
    const r = run();
    expect(m.broker.attest(r.att, SELLER)).toEqual({ ok: true, ref: r.ref, replayed: false });
    expect(m.broker.attest(r.att, SELLER)).toEqual({ ok: true, ref: r.ref, replayed: true });
    expect(m.events()).toHaveLength(1);
  });

  it.each<[string, () => [unknown, string], string]>([
    ['a bad owner', () => [run().att, 'nobody'], 'invalid_request'],
    ['junk', () => [{ hello: 1 }, SELLER], 'attestation_invalid'],
    ['one the oracle did not sign', () => [signAttestation({ ...strip(run().att) }, stranger.privateKey), SELLER], 'attestation_forged'],
    ['another season', () => [run({ season_id: 'ssn_other0001' }).att, SELLER], 'wrong_season'],
  ])('refuses %s', (_what, args, reason) => {
    const m = market();
    const [att, owner] = args();
    expect(m.broker.attest(att, owner)).toEqual({ ok: false, reason, packet_index: null });
    expect(m.events()).toHaveLength(0);
    expect(m.rejects.at(-1)).toMatchObject({ op: 'attest', reason });
  });

  it('tells the host which attestation it holds for a mission, and never a client', () => {
    const m = market();
    const r = run();
    expect(m.broker.attestation('msn_hollow0001')).toBeNull();
    m.broker.attest(r.att, SELLER);
    expect(m.broker.attestation('msn_hollow0001')).toEqual({ ref: r.ref, owner: SELLER, attestation: r.att });
    expect(Object.keys(m.broker.client(SELLER))).not.toContain('attestation');
  });

  it('gives a run one owner and a mission one attestation', () => {
    const m = market();
    m.broker.attest(run().att, SELLER);
    expect(m.broker.attest(run().att, OTHER)).toMatchObject({ ok: false, reason: 'owner_conflict' });
    expect(m.broker.attest(run({ tier: 'failure' }).att, SELLER)).toMatchObject({ ok: false, reason: 'mission_already_attested' });
    expect(m.events()).toHaveLength(1);
  });
});

function strip<T extends { sig: string; format: string }>(a: T): Omit<T, 'sig' | 'format'> {
  const { sig: _sig, format: _format, ...rest } = a;
  return rest;
}

describe('buying', () => {
  function refuse(m: ReturnType<typeof listedMarket>, buyer: string, req: unknown) {
    const before = m.events().length;
    const r = m.broker.buy(buyer, req);
    expect(m.events().length).toBe(before);
    return r.ok ? 'ok' : r.reason;
  }

  it('refuses what it should, writing nothing', () => {
    const m = listedMarket({}, 30);
    const id = m.listing.listing_id;
    expect(refuse(m, BUYER, { listing_id: id, mission_id: MSN })).toBe('invalid_request');
    expect(refuse(m, BUYER, buyReq(id, { max_price: -1 }))).toBe('invalid_request');
    expect(refuse(m, 'nobody', buyReq(id))).toBe('invalid_request');
    expect(refuse(m, BUYER, buyReq('lst_aaaaaaaa'))).toBe('unknown_listing');
    expect(refuse(m, SELLER, buyReq(id))).toBe('self_purchase');
    expect(refuse(m, BUYER, buyReq(id, { max_price: 49 }))).toBe('price_above_max');
    expect(refuse(m, BUYER, buyReq(id))).toBe('insufficient_credits');
    m.clock.t = CLOSES_AT;
    expect(refuse(m, BUYER, buyReq(id))).toBe('season_closed');
  });

  it('sells once per buyer, mission and listing: a retry is a free replay, even after the close', () => {
    const m = listedMarket({}, 120);
    const id = m.listing.listing_id;
    const first = m.broker.buy(BUYER, buyReq(id));
    m.clock.t = CLOSES_AT + 1;
    const retry = m.broker.buy(BUYER, buyReq(id, { max_price: 0 }));
    // The same receipt; only the passports, which are as of now, may move.
    expect({ ...retry, passports: null }).toEqual({ ...first, passports: null, replayed: true });
    m.clock.t = CLOSES_AT - 1;
    const second = m.broker.buy(BUYER, buyReq(id, { mission_id: 'msn_buyer00002' }));
    expect(second.ok && second.balance).toBe(20);
    expect(m.events().filter((e) => e.type === 'bought')).toHaveLength(2);
  });

  it('cannot overdraw on back-to-back buys', () => {
    const m = listedMarket({}, 60);
    expect(m.broker.buy(BUYER, buyReq(m.listing.listing_id)).ok).toBe(true);
    expect(m.broker.buy(BUYER, buyReq(m.listing.listing_id, { mission_id: 'msn_buyer00002' }))).toMatchObject({ ok: false, reason: 'insufficient_credits' });
    expect(m.broker.balance(BUYER)).toBe(10);
  });
});

describe('funding', () => {
  const code = (fn: () => unknown) => {
    try {
      fn();
      return 'ok';
    } catch (e) {
      return (e as MissionError).code;
    }
  };

  it('mints once per ref; a reused ref with other terms is a host bug', () => {
    const m = market();
    expect(m.broker.fund(BUYER, 10, 'opening:buyer')).toEqual({ balance: 10, replayed: false });
    expect(m.broker.fund(BUYER, 10, 'opening:buyer')).toEqual({ balance: 10, replayed: true });
    expect(code(() => m.broker.fund(BUYER, 11, 'opening:buyer'))).toBe('invalid_event');
    expect(code(() => m.broker.fund(OTHER, 10, 'opening:buyer'))).toBe('invalid_event');
    expect(code(() => m.broker.fund('nobody', 10, 'opening:x'))).toBe('invalid_event');
    expect(code(() => m.broker.fund(BUYER, 0, 'opening:x'))).toBe('invalid_event');
    expect(code(() => m.broker.fund(BUYER, 1.5, 'opening:x'))).toBe('invalid_event');
    expect(code(() => m.broker.fund(BUYER, 5, 'Bad Ref'))).toBe('invalid_event');
    expect(m.broker.snapshot().minted).toBe(10);
  });
});

describe('rate limits', () => {
  it('count every call per account and operation, refusals and replays included, and log the first refusal only', () => {
    const m = listedMarket({ config: { limits: { buy: 3, browse: 2 } } });
    const id = m.listing.listing_id;
    expect(m.broker.buy(BUYER, buyReq(id)).ok).toBe(true);
    expect(m.broker.buy(BUYER, buyReq(id)).ok).toBe(true); // replay, still counted
    expect(m.broker.buy(BUYER, 'junk')).toMatchObject({ reason: 'invalid_request' }); // refusal, still counted
    const logged = m.rejects.length;
    expect(m.broker.buy(BUYER, buyReq(id))).toMatchObject({ ok: false, reason: 'rate_limited' });
    expect(m.broker.buy(BUYER, buyReq(id))).toMatchObject({ ok: false, reason: 'rate_limited' });
    expect(m.rejects.slice(logged).map((e) => e.reason)).toEqual(['rate_limited']);
    expect(m.broker.browse(BUYER).ok).toBe(true); // another operation
    expect(m.broker.buy(OTHER, buyReq(id))).toMatchObject({ reason: 'insufficient_credits' }); // another account
    m.clock.t += 3_600_000; // next window
    expect(m.broker.buy(BUYER, buyReq(id)).ok).toBe(true);
  });

  it('cover list and browse too, each in its own bucket', () => {
    const m = opened({ config: { limits: { list: 2, browse: 2 } } });
    const listing = { packets: [wire(RUN.heat, m.ref)], price: 5 };
    expect(m.broker.list(SELLER, 'junk')).toMatchObject({ reason: 'invalid_request' });
    expect(m.broker.list(SELLER, listing).ok).toBe(true);
    const before = m.events().length;
    expect(m.broker.list(SELLER, { packets: [wire(RUN.warning, m.ref)], price: 5 })).toMatchObject({ ok: false, reason: 'rate_limited' });
    expect(m.events().length).toBe(before);
    expect(m.broker.browse(BUYER).ok).toBe(true);
    expect(m.broker.browse(BUYER).ok).toBe(true);
    expect(m.broker.browse(BUYER)).toMatchObject({ ok: false, reason: 'rate_limited' });
    expect(m.broker.browse(OTHER).ok).toBe(true); // another account
    expect(m.broker.browse(SELLER).ok).toBe(true); // the seller's list calls are another bucket
    m.clock.t += 3_600_000;
    expect(m.broker.list(SELLER, { packets: [wire(RUN.warning, m.ref)], price: 5 }).ok).toBe(true);
    expect(m.broker.browse(BUYER).ok).toBe(true);
  });

  it('leave the host\'s trusted calls alone', () => {
    const m = market({ config: { limits: { list: 1, browse: 1, buy: 1 } } });
    for (let i = 0; i < 5; i++) m.broker.fund(BUYER, 1, `grant:${i}`);
    for (let i = 0; i < 5; i++) expect(m.broker.attest(run().att, SELLER).ok).toBe(true);
  });
});

describe('the boundary', () => {
  it('a client is bound to one account', () => {
    const m = listedMarket();
    const buyer = m.broker.client(BUYER);
    expect(buyer.browse().ok).toBe(true);
    expect(buyer.buy(buyReq(m.listing.listing_id)).ok).toBe(true);
    expect(buyer.balance()).toBe(50);
    expect(() => m.broker.client('nobody')).toThrow();
  });

  it('refuses a bad configuration', () => {
    const deps = { store: market().store, season_id: SEASON, closes_at: CLOSES_AT, oracleKey: oracle.publicKey, now: () => 0, logReject: () => {} };
    expect(() => new Broker({ ...deps, season_id: 'season one' })).toThrow(/season_id/);
    expect(() => new Broker({ ...deps, closes_at: -1 })).toThrow(/closes_at/);
    expect(() => new Broker({ ...deps, oracleKey: 'k' })).toThrow(/oracleKey/);
    expect(() => new Broker({ ...deps, config: { feeBps: 10_001 } })).toThrow(/feeBps/);
    expect(() => new Broker({ ...deps, config: { limits: { buy: 0 } } })).toThrow(/limits/);
  });

  it('never throws on hostile input, and every refusal is a known reason', () => {
    const m = listedMarket();
    const junk: unknown[] = [undefined, null, 0, -1, NaN, 'x', [], [1], {}, { packets: 'x', price: 1 }, { packets: [null], price: 1 }, { listing_id: 1 }, { __proto__: { price: 1 } }, Object.create(null), new Uint8Array(8)];
    const reasons = new Set<string>();
    for (const j of junk) {
      for (const r of [m.broker.list(SELLER, j), m.broker.buy(BUYER, j), m.broker.attest(j, SELLER)]) {
        expect(r.ok).toBe(false);
        if (!r.ok) reasons.add(r.reason);
      }
      if (j !== undefined) {
        const b = m.broker.browse(BUYER, j);
        if (!b.ok) reasons.add(b.reason);
      }
    }
    expect([...reasons].every((r) => (REJECT_REASONS as readonly string[]).includes(r))).toBe(true);
  });
});
