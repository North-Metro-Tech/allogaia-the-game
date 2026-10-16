import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Broker } from '../../src/broker/broker';
import { MARKET_KEY, MarketEvent, type MarketEventT, type NewMarketEvent } from '../../src/broker/market';
import type { MissionError } from '../../src/mission/errors';
import { FileEventStore } from '../../src/mission/store';
import { BUYER, CLOSES_AT, market, oracle, OTHER, run, RUN, SEASON, SELLER, wire } from './helpers';

const fileStore = (dir = mkdtempSync(join(tmpdir(), 'broker-'))) => ({ dir, store: new FileEventStore<MarketEventT, NewMarketEvent>(dir, MarketEvent, MARKET_KEY) });
const reopen = (store: FileEventStore<MarketEventT, NewMarketEvent>, now = () => 0) =>
  new Broker({ store, season_id: SEASON, closes_at: CLOSES_AT, oracleKey: oracle.publicKey, now, logReject: () => {}, config: { trust: { minStakeBps: 0 } } });

/** The same scripted season, on whatever store it is given. */
function season(store: FileEventStore<MarketEventT, NewMarketEvent>) {
  const m = market({ store });
  const r = run();
  m.broker.attest(r.att, SELLER);
  m.broker.fund(BUYER, 100, 'opening:buyer');
  m.broker.fund(OTHER, 100, 'opening:other');
  const a = m.broker.list(SELLER, { packets: [wire(RUN.predator, r.ref), wire(RUN.mould, r.ref)], price: 50 });
  m.clock.t += 1_000;
  const b = m.broker.list(SELLER, { packets: [wire(RUN.warning, r.ref)], price: 9 });
  if (!a.ok || !b.ok) throw new Error('listing failed');
  m.broker.buy(BUYER, { listing_id: a.listing.listing_id, mission_id: 'msn_buyer00001', max_price: 50 });
  m.clock.t += 1_000;
  m.broker.buy(OTHER, { listing_id: b.listing.listing_id, mission_id: 'msn_other00001', max_price: 9 });
  return m;
}

describe('on disk', () => {
  it('a restart replays the season file to the same market', () => {
    const { store } = fileStore();
    const m = season(store);
    expect(reopen(store).snapshot()).toEqual(m.broker.snapshot());
  });

  it('the same calls on the same clock write byte-identical files', () => {
    const one = fileStore();
    const two = fileStore();
    season(one.store);
    season(two.store);
    const bytes = (dir: string) => readFileSync(join(dir, `${SEASON}.jsonl`));
    expect(bytes(one.dir).equals(bytes(two.dir))).toBe(true);
    expect(readdirSync(one.dir).filter((f) => f.endsWith('.jsonl'))).toEqual([`${SEASON}.jsonl`]);
  });

  it('a log edited to break the ledger refuses to load', () => {
    const { dir, store } = fileStore();
    season(store);
    const file = join(dir, `${SEASON}.jsonl`);
    writeFileSync(file, readFileSync(file, 'utf8').replace('"amount":100,', '"amount":10,'));
    const code = (() => {
      try {
        reopen(store);
        return 'loaded';
      } catch (e) {
        return (e as MissionError).code;
      }
    })();
    expect(code).toBe('log_corrupt');
  });

  it('a stale broker loses the race, rebuilds from the log, and its retry lands', () => {
    const { store } = fileStore();
    const first = reopen(store);
    const stale = reopen(store);
    first.fund(BUYER, 10, 'grant:first');
    expect(() => stale.fund(OTHER, 10, 'grant:stale')).toThrow(expect.objectContaining({ code: 'conflict' }));
    expect(stale.fund(OTHER, 10, 'grant:stale')).toEqual({ balance: 10, replayed: false });
    expect(reopen(store).snapshot()).toMatchObject({ minted: 20, seq: 2 });
  });
});

describe('source rules', () => {
  const dir = new URL('../../src/broker/', import.meta.url);
  const sources = readdirSync(dir).filter((f) => f.endsWith('.ts')).map((f) => readFileSync(new URL(f, dir), 'utf8'));

  it('nothing in the broker reads the wall clock or a random source, so the sim replays exactly', () => {
    expect(sources.length).toBeGreaterThan(0);
    for (const src of sources) expect(src).not.toMatch(/Math\.random|Date\.now|new Date\(|randomUUID|randomBytes|performance\.now/);
  });

  it('the browser client does not import the broker', () => {
    const main = readFileSync(new URL('../../src/main.ts', import.meta.url), 'utf8');
    expect(main).not.toMatch(/broker/);
  });
});
