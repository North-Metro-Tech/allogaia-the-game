import { describe, expect, it } from 'vitest';
import { feeOf, foldMarket, listingIdOf, type MarketEventT } from '../../src/broker/market';
import type { MissionError } from '../../src/mission/errors';
import { Ids } from '../../src/protocol/ids';
import { BUYER, OTHER, opened, RUN, SEASON, SELLER, wire } from './helpers';

describe('fee', () => {
  it.each([
    [0, 0],
    [1, 1],
    [9, 1],
    [10, 1],
    [11, 2],
    [50, 5],
    [100, 10],
    [101, 11],
    [1_000_000, 100_000],
  ])('at 10%%, a price of %i pays a fee of %i', (price, fee) => {
    expect(feeOf(price, 1000)).toBe(fee);
  });

  it('is a ceiling: never above the price, at least 1 on any paid sale, exact integers', () => {
    for (const bps of [0, 1, 250, 1000, 3333, 9999, 10_000]) {
      for (const price of [1, 2, 3, 7, 99, 1234, 999_999, 1_000_000]) {
        const fee = feeOf(price, bps);
        expect(Number.isSafeInteger(fee)).toBe(true);
        expect(fee).toBeGreaterThanOrEqual(bps === 0 ? 0 : 1);
        expect(fee).toBeLessThanOrEqual(price);
        expect(fee).toBe(Math.ceil((price * bps) / 10000));
      }
    }
  });
});

describe('listing id', () => {
  it('is the same for the same packets in any order, and fits the protocol', () => {
    const ids = ['pkt_bbbbbbbb', 'pkt_aaaaaaaa', 'pkt_cccccccc'];
    expect(listingIdOf(ids)).toBe(listingIdOf([...ids].reverse()));
    expect(Ids.listing.safeParse(listingIdOf(ids)).success).toBe(true);
    expect(listingIdOf(ids.slice(1))).not.toBe(listingIdOf(ids));
  });
});

describe('a stored log that breaks a rule is corrupt', () => {
  const log = (() => {
    const m = opened();
    const listed = m.broker.list(SELLER, { packets: [wire(RUN.predator, m.ref), wire(RUN.mould, m.ref)], price: 50 });
    if (!listed.ok) throw new Error(listed.reason);
    const bought = m.broker.buy(BUYER, { listing_id: listed.listing.listing_id, mission_id: 'msn_buyer00001', max_price: 50 });
    if (!bought.ok) throw new Error(bought.reason);
    return m.events(); // attested, funded, listed, bought
  })();
  const at = (type: MarketEventT['type']) => log.findIndex((e) => e.type === type);
  const renumber = (events: MarketEventT[]) => events.map((e, i) => ({ ...e, seq: i + 1 }) as MarketEventT);
  const edit = (type: MarketEventT['type'], change: (e: any) => void) => {
    const copy = structuredClone(log);
    change(copy[at(type)]);
    return copy;
  };
  const code = (events: MarketEventT[]) => {
    try {
      foldMarket(SEASON, events);
      return 'folds';
    } catch (e) {
      return `${(e as MissionError).code}: ${(e as Error).message}`;
    }
  };

  it('the honest log folds, and conserves credits', () => {
    const s = foldMarket(SEASON, log);
    expect([...s.balances.values()].reduce((a, b) => a + b, 0) + s.platform).toBe(s.minted);
    expect(s.platform).toBe(5);
  });

  it.each<[string, () => MarketEventT[], RegExp]>([
    ['a sequence gap', () => log.filter((_, i) => i !== 1), /expected seq/],
    ['an event from another season', () => edit('funded', (e) => (e.season_id = 'ssn_other0001')), /another season/],
    ['a fund ref used twice', () => renumber([...log, log[at('funded')]!]), /fund ref/],
    ['an attestation that is not its ref', () => edit('attested', (e) => (e.ref = 'c'.repeat(64))), /attestation hash/],
    ['a listing by someone who does not own the run', () => edit('listed', (e) => (e.seller = OTHER)), /does not own/],
    ['a listing whose id is not its packets', () => edit('listed', (e) => (e.listing_id = 'lst_aaaaaaaa')), /hash of its packets/],
    ['a second listing of the same packets', () => renumber([...log.slice(0, 3), log[2]!]), /listed twice/],
    ['a sale at another price', () => edit('bought', (e) => (e.price = 49)), /listing price/],
    ['a fee above the price', () => edit('bought', (e) => (e.fee = 51)), /fee above price/],
    ['a seller buying their own listing', () => edit('bought', (e) => (e.buyer = SELLER)), /own listing/],
    ['an overdrawn buyer', () => edit('funded', (e) => (e.amount = 10)), /overdrawn/],
    ['the same purchase twice', () => renumber([...log, log[at('bought')]!]), /twice/],
  ])('%s', (_what, events, why) => {
    expect(code(events())).toMatch(new RegExp(`^log_corrupt: .*${why.source}`));
  });
});
