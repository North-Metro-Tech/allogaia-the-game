import { describe, expect, it } from 'vitest';
import { feeOf, foldMarket, listingIdOf, type MarketEventT } from '../../src/broker/market';
import type { MissionError } from '../../src/mission/errors';
import { Ids } from '../../src/protocol/ids';
import { attestationRef } from '../../src/intel/attestation';
import { encodePacket, packetId, readPacket } from '../../src/intel/packet';
import { canonical } from '../../src/protocol/canonical';
import { stranger } from '../intel/fixtures';
import { BUYER, OTHER, opened, run, RUN, SEASON, SELLER, wire } from './helpers';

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
    const r = run();
    const wires = [wire(RUN.predator, r.ref), wire(RUN.mould, r.ref)];
    expect(listingIdOf(wires)).toBe(listingIdOf([...wires].reverse()));
    expect(Ids.listing.safeParse(listingIdOf(wires)).success).toBe(true);
    expect(listingIdOf(wires.slice(1))).not.toBe(listingIdOf(wires));
  });

  it('cannot be recomputed from a guessed claim: it covers the seller\'s signatures', () => {
    const m = opened();
    const listed = m.broker.list(SELLER, { packets: [wire(RUN.warning, m.ref)], price: 500 });
    if (!listed.ok) throw new Error(listed.reason);
    // Everything but the signature is public or guessable (one cheap purchase gives the envelope; the claim space is small).
    const guessed = readPacket(wire(RUN.warning, m.ref), () => {});
    if (!guessed.ok) throw new Error(guessed.reason);
    const { sig: _sig, ...unsigned } = guessed.packet;
    expect(listed.listing.listing_id).not.toBe(listingIdOf([guessed.packet_id]));
    expect(listed.listing.listing_id).not.toBe(listingIdOf([canonical(unsigned)]));
    expect(listed.listing.listing_id).toBe(listingIdOf([wire(RUN.warning, m.ref)])); // only the signed bytes reproduce it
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
    ['an attestation held twice', () => renumber([log[0]!, log[0]!, ...log.slice(1)]), /held twice/],
    ['an attestation from another season', () => edit('attested', (e) => ((e.attestation.season_id = 'ssn_other0001'), (e.ref = attestationRef(e.attestation)))), /attestation from another season/],
    ['packets out of order', () => edit('listed', (e) => e.packets.reverse()), /not sorted/],
    ['a packet signed by someone other than the run\'s author', () => edit('listed', (e) => {
      e.packets[0].packet.author_key = stranger.publicKey;
      e.packets.sort((a: any, b: any) => (packetId(a.packet) < packetId(b.packet) ? -1 : 1));
      e.listing_id = listingIdOf(e.packets.map((x: any) => encodePacket(x.packet)));
    }), /another run/],
    ['a second listing from the same run, type and class', () => {
      const second = structuredClone(log[at('listed')]!) as any;
      second.packets = second.packets.slice(0, 1);
      second.listing_id = listingIdOf([encodePacket(second.packets[0].packet)]);
      return renumber([...log.slice(0, 3), second]);
    }, /already listed this type and class/],
    ['a sale at another price', () => edit('bought', (e) => (e.price = 49)), /listing price/],
    ['a fee above the price', () => edit('bought', (e) => (e.fee = 51)), /fee above price/],
    ['a seller buying their own listing', () => edit('bought', (e) => (e.buyer = SELLER)), /own listing/],
    ['an overdrawn buyer', () => edit('funded', (e) => (e.amount = 10)), /overdrawn/],
    ['the same purchase twice', () => renumber([...log, log[at('bought')]!]), /twice/],
  ])('%s', (_what, events, why) => {
    expect(code(events())).toMatch(new RegExp(`^log_corrupt: .*${why.source}`));
  });
});
