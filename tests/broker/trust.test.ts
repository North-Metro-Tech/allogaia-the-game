import { describe, expect, it } from 'vitest';
import { Broker, type ListingView } from '../../src/broker/broker';
import { foldMarket, MarketEvent, type MarketEventT, type NewMarketEvent } from '../../src/broker/market';
import { DEFAULT_TRUST } from '../../src/broker/trust';
import type { FactT } from '../../src/intel/packet';
import { MemoryEventStore } from '../../src/mission/store';
import type { MissionError } from '../../src/mission/errors';
import { BUYER, CLOSES_AT, opened, oracle, OTHER, run, RUN, SEASON, SELLER, wire } from './helpers';

const MSN = 'msn_buyer00001';
const buyReq = (listing_id: string, over = {}) => ({ listing_id, mission_id: MSN, max_price: 1_000, ...over });
/** The predator hazard at another severity than the seller's run attested: a forgery (R3). */
const LIE = { ...RUN.predator, body: { ...RUN.predator.body, claim: { ...(RUN.predator.body as { claim: object }).claim, severity: 'low' } } } as FactT;

/** A market with the seller's run attested, the seller and the buyer funded. */
function staked(over = {}, seller = 100, buyer = 100) {
  const m = opened(over, buyer);
  m.broker.fund(SELLER, seller, 'opening:seller');
  return m;
}

function list(m: ReturnType<typeof staked>, facts: FactT[], price: number, stake: number) {
  const r = m.broker.list(SELLER, { packets: facts.map((f) => wire(f, m.ref)), price, stake });
  if (!r.ok) throw new Error(r.reason);
  return r.listing;
}

const conserved = (b: Broker) => {
  const s = b.snapshot();
  return s.accounts.reduce((a, x) => a + x.balance + x.locked, 0) + s.platform + s.burned === s.minted;
};

const code = (fn: () => unknown) => {
  try {
    fn();
    return 'ok';
  } catch (e) {
    return (e as MissionError).code;
  }
};

describe('stake', () => {
  it('is locked from the seller\'s balance for the season', () => {
    const m = staked();
    const l = list(m, [RUN.warning], 20, 30);
    expect(m.broker.balance(SELLER)).toBe(70);
    expect(m.broker.locked(SELLER)).toBe(30);
    expect(l.passport).toMatchObject({ stake: 30 });
    expect(m.broker.snapshot().listings[0]).toMatchObject({ stake: 30, slashed: false });
    expect(conserved(m.broker)).toBe(true);
  });

  it('must be covered, and meet the minimum', () => {
    const m = staked({ config: { trust: { minStakeBps: 5000 } } }, 40);
    expect(m.broker.list(SELLER, { packets: [wire(RUN.warning, m.ref)], price: 51, stake: 25 })).toMatchObject({ ok: false, reason: 'stake_below_minimum' }); // ceil(25.5)
    expect(m.broker.list(SELLER, { packets: [wire(RUN.warning, m.ref)], price: 90, stake: 45 })).toMatchObject({ ok: false, reason: 'insufficient_credits' });
    expect(m.broker.list(SELLER, { packets: [wire(RUN.warning, m.ref)], price: 51, stake: 26 }).ok).toBe(true);
    expect(m.events().filter((e) => e.type === 'listed')).toHaveLength(1);
  });

  it('is refused when switched off; free when there is no minimum', () => {
    const off = staked({ config: { trust: { stake: false } } });
    expect(off.broker.list(SELLER, { packets: [wire(RUN.warning, off.ref)], price: 10, stake: 1 })).toMatchObject({ ok: false, reason: 'stake_disabled' });
    expect(off.broker.list(SELLER, { packets: [wire(RUN.warning, off.ref)], price: 10 }).ok).toBe(true);
    expect(staked().broker.list(SELLER, { packets: [wire(RUN.warning, staked().ref)], price: 10 }).ok).toBe(true);
  });

  it('is part of the listing: the same packets with another stake are not a replay', () => {
    const m = staked();
    list(m, [RUN.warning], 10, 5);
    expect(m.broker.list(SELLER, { packets: [wire(RUN.warning, m.ref)], price: 10, stake: 5 })).toMatchObject({ ok: true, replayed: true });
    expect(m.broker.list(SELLER, { packets: [wire(RUN.warning, m.ref)], price: 10, stake: 6 })).toMatchObject({ ok: false, reason: 'already_listed' });
    expect(m.broker.locked(SELLER)).toBe(5);
  });
});

describe('slashing', () => {
  it('a sold forgery refunds the buyer from the stake and withdraws the listing', () => {
    const m = staked({}, 100, 200);
    const l = list(m, [LIE], 50, 30);
    expect(l.own_run_match).toBe('mismatch');
    const r = m.broker.buy(BUYER, buyReq(l.listing_id));
    expect(r).toMatchObject({ ok: true, price: 50, fee: 5, refund: 30, balance: 180 });
    expect(m.broker.balance(SELLER)).toBe(70 + 45);
    expect(m.broker.locked(SELLER)).toBe(0);
    // One event: a sale is never stored without its slash, whatever a crash tears.
    expect(m.events().at(-1)).toMatchObject({ type: 'bought', listing_id: l.listing_id, slash: { refund: 30, burned: 0 } });
    // Withdrawn: hidden, and no second sale; the first buyer's retry is still a free replay.
    expect((m.broker.browse(OTHER) as { listings: ListingView[] }).listings).toEqual([]);
    m.broker.fund(OTHER, 100, 'opening:other');
    expect(m.broker.buy(OTHER, buyReq(l.listing_id))).toMatchObject({ ok: false, reason: 'listing_withdrawn' });
    expect(m.broker.buy(BUYER, buyReq(l.listing_id))).toMatchObject({ ok: true, replayed: true, refund: 30, balance: 180 });
    expect(m.broker.buy(BUYER, buyReq(l.listing_id, { mission_id: 'msn_buyer00002' }))).toMatchObject({ ok: false, reason: 'listing_withdrawn' });
    expect(conserved(m.broker)).toBe(true);
  });

  it('refunds at most the price; the rest of the stake is burned', () => {
    const m = staked();
    const l = list(m, [LIE], 20, 50);
    expect(m.broker.buy(BUYER, buyReq(l.listing_id))).toMatchObject({ ok: true, refund: 20, balance: 100 });
    expect(m.broker.snapshot()).toMatchObject({ burned: 30, slashes: [{ listing_id: l.listing_id, buyer: BUYER, refund: 20, burned: 30 }] });
    expect(conserved(m.broker)).toBe(true);
  });

  it('with no stake still withdraws the forgery', () => {
    const m = staked();
    const l = list(m, [LIE], 20, 0);
    expect(m.broker.buy(BUYER, buyReq(l.listing_id))).toMatchObject({ ok: true, refund: 0 });
    expect(m.broker.snapshot().listings[0]!.slashed).toBe(true);
  });

  it('never touches an honest listing, nor anything when switched off', () => {
    const honest = staked();
    const l = list(honest, [RUN.predator], 20, 10);
    expect(honest.broker.buy(BUYER, buyReq(l.listing_id))).toMatchObject({ ok: true, refund: 0 });
    expect(honest.events().some((e) => e.type === 'bought' && e.slash)).toBe(false);
    const off = staked({ config: { trust: { slashing: false } } });
    const lie = list(off, [LIE], 20, 10);
    expect(off.broker.buy(BUYER, buyReq(lie.listing_id))).toMatchObject({ ok: true, refund: 0 });
    expect(off.events().some((e) => e.type === 'bought' && e.slash)).toBe(false);
    expect(off.broker.locked(SELLER)).toBe(10);
  });
});

describe('stake release', () => {
  const QUIET = DEFAULT_TRUST.stakeReleaseMs!;

  it('goes back to the seller after the quiet period with no slash, and stops backing the listing', () => {
    const m = staked();
    const l = list(m, [RUN.warning], 20, 30);
    m.clock.t += QUIET - 1;
    expect(m.broker.locked(SELLER)).toBe(30);
    expect(m.broker.balance(SELLER)).toBe(70);
    m.clock.t += 1;
    expect(m.broker.locked(SELLER)).toBe(0);
    expect(m.broker.balance(SELLER)).toBe(100);
    expect((m.broker.browse(BUYER) as { listings: ListingView[] }).listings.find((v) => v.listing_id === l.listing_id)!.passport).toMatchObject({ stake: 0 });
    // Spendable at once, before any event moves it: the released stake covers the next listing's.
    expect(m.broker.list(SELLER, { packets: [wire(RUN.location, m.ref)], price: 100, stake: 100 }).ok).toBe(true);
    expect(conserved(m.broker)).toBe(true);
  });

  it('a forgery sold after release is still withdrawn, with nothing left to refund', () => {
    const m = staked();
    const l = list(m, [LIE], 20, 30);
    m.clock.t += QUIET;
    expect(m.broker.buy(BUYER, buyReq(l.listing_id))).toMatchObject({ ok: true, refund: 0, balance: 80 });
    expect(m.events().at(-1)).toMatchObject({ slash: { refund: 0, burned: 0 } });
    expect(m.broker.balance(SELLER)).toBe(100 + 18);
    expect(m.broker.snapshot().listings[0]!.slashed).toBe(true);
    expect(conserved(m.broker)).toBe(true);
  });

  it('is capped at the season close, and can be switched off to hold until it', () => {
    const late = staked();
    late.clock.t = CLOSES_AT - 1000;
    list(late, [RUN.warning], 20, 30);
    expect(late.events().at(-1)).toMatchObject({ type: 'listed', release_at: CLOSES_AT });
    const held = staked({ config: { trust: { stakeReleaseMs: null } } });
    list(held, [RUN.warning], 20, 30);
    held.clock.t += 10 * QUIET;
    expect(held.broker.locked(SELLER)).toBe(30);
    expect(held.events().at(-1)).toMatchObject({ release_at: CLOSES_AT });
  });

  it('the ledger refuses a refund paid from a stake already released, and a release dated before its listing', () => {
    const m = staked();
    const l = list(m, [LIE], 20, 30);
    m.clock.t += QUIET;
    m.broker.buy(BUYER, buyReq(l.listing_id));
    const log = m.events();
    const fold = (x: MarketEventT[]) => code(() => foldMarket(SEASON, x));
    expect(fold(log)).toBe('ok');
    expect(fold(log.map((e) => (e.type === 'bought' ? { ...e, slash: { refund: 20, burned: 10 } } : e)))).toBe('log_corrupt');
    expect(fold(log.map((e) => (e.type === 'listed' ? { ...e, release_at: e.at - 1 } : e)))).toBe('log_corrupt');
  });
});

describe('the ledger refuses', () => {
  /** A slashed sale's log, to tamper with. */
  function slashedLog() {
    const m = staked();
    list(m, [LIE], 20, 30);
    const honest = list(m, [RUN.warning], 5, 5);
    m.broker.buy(BUYER, buyReq((m.broker.browse(BUYER) as { listings: ListingView[] }).listings.find((v) => v.own_run_match === 'mismatch')!.listing_id));
    m.broker.buy(BUYER, buyReq(honest.listing_id));
    return { log: m.events(), honest: honest.listing_id };
  }
  const fold = (log: MarketEventT[]) => code(() => foldMarket(SEASON, log.map((e, i) => ({ ...e, seq: i + 1 }))));
  type Sale = Extract<MarketEventT, { type: 'bought' }>;
  const isSlash = (e: MarketEventT): e is Sale => e.type === 'bought' && e.slash !== null;
  const edit = (log: MarketEventT[], f: (e: Sale) => void, which: (e: MarketEventT) => e is Sale = isSlash) =>
    log.map((e) => {
      if (!which(e)) return e;
      const c = structuredClone(e);
      f(c);
      return c;
    });
  const honestSale = (honest: string) => (e: MarketEventT): e is Sale => e.type === 'bought' && e.listing_id === honest;

  it.each([
    // Honest listing: price 5, stake 5, so the split is right and only the forgery rule can catch it.
    ['an honest listing slashed', (l: MarketEventT[], honest: string) => edit(l, (e) => (e.slash = { refund: 5, burned: 0 }), honestSale(honest))],
    ['a stake split wrong', (l: MarketEventT[]) => edit(l, (e) => (e.slash!.burned += 1))],
    ['a refund short of min(stake, price)', (l: MarketEventT[]) => edit(l, (e) => (e.slash = { refund: 0, burned: 30 }))],
    ['a refund above the price', (l: MarketEventT[]) => edit(l, (e) => (e.slash = { refund: 25, burned: 5 }))],
    ['a sale of a withdrawn listing', (l: MarketEventT[]) => [...l, { ...l.find(isSlash)!, mission_id: 'msn_buyer00009', slash: null }]],
  ])('%s', (_, tamper) => {
    const { log, honest } = slashedLog();
    expect(fold(log)).toBe('ok');
    expect(fold(tamper(log, honest))).toBe('log_corrupt');
  });

  it('a listed stake the seller cannot cover', () => {
    const listed = staked();
    list(listed, [RUN.warning], 5, 5);
    const log = listed.events().filter((e) => !(e.type === 'funded' && e.account === SELLER));
    expect(fold(log)).toBe('log_corrupt');
  });
});

describe('reputation', () => {
  // The sales term is off by default (the NOR-508 sim showed a sybil ring buys it); switched on here to test it.
  const SALES = { config: { trust: { weights: { sale: 10 } } } };
  const w = { ...DEFAULT_TRUST.weights, sale: 10 };

  it('ignores sales by default', () => {
    expect(DEFAULT_TRUST.weights.sale).toBe(0);
    const m = staked({}, 300, 300);
    const l = list(m, [RUN.warning], 100, 0);
    m.broker.buy(BUYER, buyReq(l.listing_id));
    expect(m.broker.reputation(SELLER)).toBe(0);
  });

  it('grows with what distinct buyers paid, stake bonded and corroborated claims, per 100 credits', () => {
    const m = staked({}, 300);
    list(m, [RUN.warning], 100, 0);
    expect(m.broker.reputation(SELLER)).toBe(0);
    const bonded = staked({}, 300);
    list(bonded, [RUN.warning], 100, 250);
    expect(bonded.broker.reputation(SELLER)).toBe(w.stake); // counted up to the price
    const sold = staked(SALES, 300, 300);
    const l = list(sold, [RUN.warning], 100, 0);
    sold.broker.buy(BUYER, buyReq(l.listing_id));
    sold.broker.buy(BUYER, buyReq(l.listing_id, { mission_id: 'msn_buyer00002' })); // the same buyer again: no more reputation
    expect(sold.broker.reputation(SELLER)).toBe(w.sale);
    sold.broker.fund(OTHER, 100, 'opening:other');
    sold.broker.buy(OTHER, buyReq(l.listing_id));
    expect(sold.broker.reputation(SELLER)).toBe(2 * w.sale);
    const seen = staked();
    seen.broker.attest(run({ mission_id: 'msn_other00001' }).att, OTHER); // another player's run attested the same facts
    list(seen, [RUN.warning], 10, 0);
    expect(seen.broker.reputation(SELLER)).toBe(w.corroboration);
  });

  it('is dear to farm: cheap listings and sybil buyers earn almost nothing', () => {
    const m = staked(SALES, 300);
    for (const f of [RUN.warning, RUN.location, RUN.event]) list(m, [f], 1, 1);
    const id = (m.broker.browse(BUYER) as { listings: ListingView[] }).listings[0]!.listing_id;
    for (let i = 0; i < 10; i++) {
      const sybil = `player_sybil${i}`;
      m.broker.fund(sybil, 1, `opening:sybil${i}`);
      m.broker.buy(sybil, buyReq(id));
    }
    // 10 sybils × 1 credit × sale/100 + 3 stakes × 1 credit × stake/100 = 1.6. It was 140 with flat per-listing terms.
    expect(m.broker.reputation(SELLER)).toBe(2);
  });

  it('falls on a slash, below zero, and every part decays over the half-life', () => {
    const m = staked(SALES, 300, 300);
    const honest = list(m, [RUN.warning], 100, 100);
    m.broker.buy(BUYER, buyReq(honest.listing_id));
    const lie = list(m, [LIE], 100, 100);
    m.broker.buy(BUYER, buyReq(lie.listing_id));
    expect(m.broker.reputation(SELLER)).toBe(w.sale + w.stake - w.slash);
    m.clock.t += DEFAULT_TRUST.halfLifeMs;
    expect(m.broker.reputation(SELLER)).toBe(Math.round((w.sale + w.stake - w.slash) / 2));
  });

  it('is null in the passport when switched off', () => {
    const m = staked({ config: { trust: { reputation: false } } });
    expect(list(m, [RUN.warning], 10, 10).passport).toMatchObject({ seller_reputation: null, stake: 10 });
  });
});

describe('the trust passport', () => {
  it('counts other players\' runs that agree and that differ, per packet; the seller\'s own runs never count', () => {
    const m = staked();
    m.broker.attest(run({ mission_id: 'msn_other00001' }).att, OTHER);
    m.broker.attest(run({ mission_id: 'msn_selftwo0001' }).att, SELLER);
    const l = list(m, [LIE, RUN.mould], 20, 5);
    expect(l.passport).toEqual({ attestation: 'mismatch', seller_reputation: Math.round((DEFAULT_TRUST.weights.stake * 5) / 100 + DEFAULT_TRUST.weights.corroboration), stake: 5, age_ms: l.passport!.age_ms, corroborated: 1, contradicted: 1 });
    const r = m.broker.buy(BUYER, buyReq(l.listing_id));
    if (!r.ok) throw new Error(r.reason);
    // Receipt order is packet-id order; match by the own-log flag.
    const byLie = Object.fromEntries(r.passports!.map((p) => [p.contradictions.own_log ? 'lie' : 'mould', p]));
    expect(byLie.lie).toMatchObject({ attestation: 'mismatch', corroboration: 0, contradictions: { own_log: true, organic: 1 } });
    expect(byLie.mould).toMatchObject({ attestation: 'match', corroboration: 1, contradictions: { own_log: false, organic: 0 } });
  });

  it('leaves the viewer\'s own runs out, so a buyer cannot test a claim against their run before paying', () => {
    const m = staked();
    m.broker.attest(run({ mission_id: 'msn_buyerrun001' }).att, BUYER);
    m.broker.fund(OTHER, 10, 'opening:other');
    const l = list(m, [RUN.mould], 20, 0);
    const seen = (who: string) => (m.broker.browse(who) as { listings: ListingView[] }).listings.find((v) => v.listing_id === l.listing_id)!.passport;
    expect(seen(BUYER)).toMatchObject({ corroborated: 0 });
    expect(seen(OTHER)).toMatchObject({ corroborated: 1 });
  });

  it('is absent when switched off', () => {
    const m = staked({ config: { trust: { passport: false } } });
    const l = list(m, [RUN.warning], 10, 0);
    expect(l.passport).toBeNull();
    expect(m.broker.buy(BUYER, buyReq(l.listing_id))).toMatchObject({ ok: true, passports: null });
  });
});

describe('balances carry across seasons', () => {
  const NEXT = 'ssn_s02second';

  it('closing is the balance plus stake still locked, once the season has closed', () => {
    const m = staked();
    list(m, [RUN.warning], 10, 30);
    const lie = list(m, [LIE], 20, 40);
    m.broker.buy(BUYER, buyReq(lie.listing_id)); // slashed: 20 back to the buyer, 20 burned
    expect(code(() => m.broker.closing())).toBe('invalid_event');
    m.clock.t = CLOSES_AT;
    expect(m.broker.closing()).toEqual({
      season_id: SEASON,
      accounts: [
        { account: BUYER, amount: 100 - 20 + 20 },
        { account: SELLER, amount: 100 - 30 - 40 + 18 + 30 },
      ],
    });
  });

  it('come into the next season once, conserved', () => {
    const m = staked();
    m.clock.t = CLOSES_AT;
    const closing = m.broker.closing();
    const store = new MemoryEventStore<MarketEventT, NewMarketEvent>(MarketEvent);
    const next = new Broker({ store, season_id: NEXT, closes_at: CLOSES_AT * 2, oracleKey: oracle.publicKey, now: () => CLOSES_AT, logReject: () => {} });
    expect(next.carry(closing)).toEqual({ replayed: false });
    expect(next.balance(SELLER)).toBe(100);
    expect(next.balance(BUYER)).toBe(100);
    expect(next.carry(closing)).toEqual({ replayed: true });
    expect(code(() => next.carry({ ...closing, accounts: [{ account: BUYER, amount: 1 }] }))).toBe('invalid_event');
    expect(code(() => next.carry({ ...closing, season_id: NEXT }))).toBe('invalid_event');
    expect(next.snapshot().minted).toBe(200);
    expect(conserved(next)).toBe(true);
    expect(code(() => foldMarket(NEXT, [...store.read(NEXT), { ...store.read(NEXT)[0]!, seq: 2 }]))).toBe('log_corrupt'); // carried twice
  });

  it('take one predecessor only: a second season carried in would mint its balances twice', () => {
    const third = new Broker({ store: new MemoryEventStore<MarketEventT, NewMarketEvent>(MarketEvent), season_id: 'ssn_s03third0', closes_at: CLOSES_AT * 3, oracleKey: oracle.publicKey, now: () => CLOSES_AT * 2, logReject: () => {} });
    expect(third.carry({ season_id: NEXT, accounts: [{ account: BUYER, amount: 100 }] })).toEqual({ replayed: false });
    expect(code(() => third.carry({ season_id: SEASON, accounts: [{ account: BUYER, amount: 100 }] }))).toBe('invalid_event');
    expect(third.balance(BUYER)).toBe(100);
  });

  it('carry any balance, however large', () => {
    const next = new Broker({ store: new MemoryEventStore<MarketEventT, NewMarketEvent>(MarketEvent), season_id: NEXT, closes_at: CLOSES_AT * 2, oracleKey: oracle.publicKey, now: () => CLOSES_AT, logReject: () => {} });
    expect(next.carry({ season_id: SEASON, accounts: [{ account: BUYER, amount: 1_000_000_001 }] })).toEqual({ replayed: false });
    expect(next.balance(BUYER)).toBe(1_000_000_001);
  });

  it('are final at the close: no funding after it', () => {
    const m = staked();
    m.clock.t = CLOSES_AT;
    expect(code(() => m.broker.fund(BUYER, 5, 'late:buyer'))).toBe('invalid_event');
    expect(m.broker.fund(BUYER, 100, 'opening:buyer')).toMatchObject({ replayed: true }); // a retry of an earlier funding still replays
  });
});

it('every switch is on by default', () => {
  expect(DEFAULT_TRUST).toMatchObject({ stake: true, slashing: true, reputation: true, passport: true });
});
