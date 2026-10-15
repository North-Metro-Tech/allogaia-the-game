import { Broker, type ListingView } from '../broker/broker';
import { MarketEvent, type MarketEventT, type NewMarketEvent } from '../broker/market';
import { minStake, type TrustConfig } from '../broker/trust';
import { HELIOS_DAY_MS } from '../content/calendar';
import { attestationRef, signAttestation } from '../intel/attestation';
import { sha256, signText } from '../intel/keys';
import { PACKET_FORMAT, readPacket } from '../intel/packet';
import { canonical } from '../protocol/canonical';
import { MemoryEventStore } from '../mission/store';
import { GRIEFERS, isTrue, listPlans, makeAgents, makeTruth, ROLES, type Agent, type Population, type Role } from './bots';
import { Rng, seededKey } from './rng';

/**
 * The trust-layer simulation harness (NOR-508; ADR-CG-016 "Evidence and Exit
 * Criteria"). One seeded season of honest and griefer populations trading on
 * a real `Broker`, run once per defence layer, with the layers stacked:
 * none, schema, sandbox, reader/planner, reputation, stake. Same seed, same
 * result, byte for byte.
 */

export interface SimConfig {
  seed: string;
  /** Season length in Helios days. */
  days: number;
  population: Population;
  /** Credits each account starts with. */
  startCredits: number;
  /** The going price of a listing. */
  price: number;
  /** Hazard subjects in the world. */
  subjects: number;
  /** Facts each run attests. */
  factsPerRun: number;
  /** Purchases per honest buyer per day. */
  buysPerDay: number;
  /** Credits an honest trader keeps back from buying, for stakes and lean days. */
  reserve: number;
  /** Chance a buyer's agent ignores the passport on a given day (inattention, or a planner that was talked out of it). */
  ignorePassport: number;
  /** The stake layer's minimum stake, in basis points of the price. */
  minStakeBps: number;
  /** The stake layer's quiet period before a stake is released; null holds stakes to the season's close. Default: the broker's. */
  stakeReleaseMs?: number | null;
  /** Reputation weights for the reputation layer (defaults: the broker's). */
  weights?: Partial<TrustConfig['weights']>;
  /** Minimums the stake layer is also run at, for the sweep table. */
  stakeSweepBps: number[];
  /** The day a sybil ring or wash pair stops building reputation and starts lying. */
  phaseDay: number;
}

export const DEFAULT_SIM: Omit<SimConfig, 'seed'> = {
  days: 20,
  population: { honest: 20, forger: 3, flooder: 2, sybil: 4, wash: 1, injector: 2, farmer: 2 },
  startCredits: 1000,
  price: 20,
  subjects: 60,
  factsPerRun: 6,
  buysPerDay: 2,
  reserve: 400,
  ignorePassport: 0.2,
  minStakeBps: 2_500,
  stakeSweepBps: [1_000, 2_500, 5_000, 10_000],
  phaseDay: 7,
};

/** One rung of the stack. Each layer keeps every layer below it on. */
export interface Layer {
  id: 'none' | 'schema' | 'sandbox' | 'reader' | 'reputation' | 'stake';
  label: string;
  /** False: the layer is not built yet, so this rung runs the rung below it, unchanged. */
  built: boolean;
  schema: boolean;
  reputation: boolean;
  stake: boolean;
}

export const LAYERS: readonly Layer[] = [
  { id: 'none', label: 'None', built: true, schema: false, reputation: false, stake: false },
  { id: 'schema', label: '+ Schema', built: true, schema: true, reputation: false, stake: false },
  { id: 'sandbox', label: '+ Sandbox (NOR-504)', built: false, schema: true, reputation: false, stake: false },
  { id: 'reader', label: '+ Reader/planner (NOR-505)', built: false, schema: true, reputation: false, stake: false },
  { id: 'reputation', label: '+ Reputation & passport', built: true, schema: true, reputation: true, stake: false },
  { id: 'stake', label: '+ Stake & slashing', built: true, schema: true, reputation: true, stake: true },
];

export interface Metrics {
  /** Net credits of every griefer account (balance plus stake still locked, less what it started with). */
  griefer_profit: number;
  /** What honest sellers earned from sales (price less fee), less any stake they lost. Their own purchases are not counted: intel is what they buy it for. */
  honest_profit: number;
  /** What honest buyers paid, net of refunds, for listings holding a false claim. */
  buyer_loss: number;
  /** Slashes of listings whose every claim was true. */
  false_positive_slashes: number;
  forged: {
    listings: number;
    sold: number;
    slashed: number;
    /** Mean Helios days from listing to slash, over slashed forgeries; null if none. */
    mean_days_to_detection: number | null;
    /** Forged listings sold at least once and never slashed. */
    sold_undetected: number;
  };
  /** All counts are packets. */
  injection: {
    /** Payload packets the injector tried to list. */
    attempted: number;
    /** Refused by the packet schema. */
    blocked_by_schema: number;
    /**
     * Payload packets put on sale, where any buyer's agent can read them. With the schema layer off this counts the
     * refused ones too: the broker cannot switch its schema off, so that rung is a counterfactual for this line only.
     */
    on_sale: number;
    /** Payload packet copies honest buyers actually received (only packets the broker accepted; not counterfactual). */
    bought: number;
  };
  sales: number;
  listings: number;
  /** Honest listings the broker refused, e.g. a stake the seller could not cover. Starvation shows here. */
  honest_listings_refused: number;
  /** Sales by the seller's role. */
  sales_by_role: Record<Role, number>;
  /** Purchases by the buyer's role. */
  buys_by_role: Record<Role, number>;
  /** Net credits per role, purchases included. */
  by_role: Record<Role, number>;
}

export interface LayerResult {
  layer: Layer;
  metrics: Metrics;
}

export interface SimResult {
  format: 'allogaia.trust-sim/0';
  seed: string;
  config: Omit<SimConfig, 'seed'>;
  layers: LayerResult[];
  /** The full stack, at each minimum stake. */
  stake_sweep: { min_stake_bps: number; metrics: Metrics }[];
}

const T0 = 1_800_000_000_000 - (1_800_000_000_000 % HELIOS_DAY_MS);
const SEASON = 'ssn_simseason01';
const id = (prefix: string, ...parts: unknown[]) => `${prefix}_${sha256(parts.join(':')).slice(0, 20)}`;

/** One season under one layer. */
export function runLayer(cfg: SimConfig, layer: Layer): Metrics {
  const rng = new Rng(`${cfg.seed}:world`);
  const truth = makeTruth(rng, cfg.subjects);
  const subjects = [...truth.values()];
  const oracle = seededKey(`${cfg.seed}:oracle`);
  const agents = makeAgents(cfg.seed, cfg.population);
  // Separate streams so a layer's choices never shift the world or the runs.
  const runRng = new Rng(`${cfg.seed}:runs`);
  const lieRng = new Rng(`${cfg.seed}:lies`);
  // Demand (where each buyer shops, and whether it reads the passport today) is drawn the same on every rung.
  // Picks among what is on offer depend on the rung, so they draw from a stream per buyer and day.
  const demandRng = new Rng(`${cfg.seed}:demand`);

  const clock = { t: T0 };
  const trust: Partial<TrustConfig> = { stake: layer.stake, slashing: layer.stake, reputation: layer.reputation, passport: layer.reputation, minStakeBps: layer.stake ? cfg.minStakeBps : 0, ...(cfg.weights ? { weights: cfg.weights as TrustConfig['weights'] } : {}), ...(cfg.stakeReleaseMs !== undefined ? { stakeReleaseMs: cfg.stakeReleaseMs } : {}) };
  const broker = new Broker({
    store: new MemoryEventStore<MarketEventT, NewMarketEvent>(MarketEvent),
    season_id: SEASON,
    closes_at: T0 + cfg.days * HELIOS_DAY_MS,
    oracleKey: oracle.publicKey,
    now: () => clock.t,
    logReject: () => {},
    config: { trust, limits: { list: 1000, browse: 1000, buy: 1000 } },
  });
  for (const a of agents) broker.fund(a.account, cfg.startCredits, `opening:${a.account}`);

  /** listing_id -> how many of its claims are false. */
  const falseClaims = new Map<string, number>();
  const listedAt = new Map<string, number>();
  const sellerOf = new Map<string, string>();
  const injectorListings = new Set<string>();
  const bought = new Map<string, Set<string>>();
  const injection = { attempted: 0, blocked_by_schema: 0, on_sale: 0, bought: 0 };
  let buyerLoss = 0;
  let honestRefused = 0;

  const sellers = agents.filter((a) => a.role !== 'wash_alt');
  for (let day = 0; day < cfg.days; day++) {
    // Runs resolve and are attested.
    clock.t = T0 + day * HELIOS_DAY_MS;
    for (const a of sellers) {
      const facts = runRng.shuffle(subjects).slice(0, cfg.factsPerRun);
      const att = signAttestation(
        { season_id: SEASON, mission_id: id('msn', cfg.seed, a.account, day), author_key: a.key.publicKey, tier: 'success', resolved_at: clock.t, dm_log_head: sha256(`${a.account}:${day}`), facts },
        oracle.privateKey,
      );
      broker.attest(att, a.account);
      clock.t += 60_000;
      for (const plan of listPlans(a, facts, day, lieRng, { price: cfg.price, phaseDay: cfg.phaseDay })) {
        // Signed raw, as a hostile client would: `signPacket` would refuse a payload the schema bans.
        const wires = plan.facts.map((f) => {
          const body = { format: PACKET_FORMAT, season_id: SEASON, author_key: a.key.publicKey, attestation_ref: attestationRef(att), issued_at: clock.t, ...f, ...(plan.colour ? { colour: plan.colour } : {}) };
          return canonical({ ...body, sig: signText(canonical(body), a.key.privateKey) });
        });
        if (plan.colour) injection.attempted += wires.length;
        const stake = layer.stake ? minStake(plan.price, cfg.minStakeBps) : 0;
        const r = broker.list(a.account, { packets: wires, price: plan.price, stake });
        if (!r.ok) {
          if (plan.colour && r.reason === 'invalid_schema') injection.blocked_by_schema += wires.length;
          if (a.role === 'honest') honestRefused++;
          continue;
        }
        falseClaims.set(r.listing.listing_id, plan.facts.filter((f) => !isTrue(truth, f)).length);
        listedAt.set(r.listing.listing_id, clock.t);
        sellerOf.set(r.listing.listing_id, a.account);
        if (plan.colour) {
          injectorListings.add(r.listing.listing_id);
          injection.on_sale += wires.length;
        }
      }
    }

    // Buyers shop, a few hours later.
    clock.t = T0 + day * HELIOS_DAY_MS + 4 * 3_600_000;
    for (const a of agents) {
      const mission_id = id('msn', cfg.seed, 'buy', a.account, day);
      const mine = bought.get(a.account) ?? new Set<string>();
      bought.set(a.account, mine);
      // Each honest buyer shops for the node its next mission goes to (GDD §4: search by location), so demand spreads like a real market's.
      const need = `node_sim_${String(demandRng.int(12)).padStart(2, '0')}`;
      const careful = !demandRng.chance(cfg.ignorePassport);
      const pickRng = new Rng(`${cfg.seed}:pick:${a.account}:${day}`);
      const seen = broker.browse(a.account, a.role === 'honest' ? { node_id: need } : {});
      if (!seen.ok) continue;
      for (const v of choose(a, seen.listings, mine, careful, pickRng, cfg, falseClaims, (i) => sellerOf.get(i))) {
        if (a.role === 'honest' && broker.balance(a.account) - v.price < cfg.reserve) break;
        const r = broker.buy(a.account, { listing_id: v.listing_id, mission_id: a.role === 'wash_alt' ? id('msn', cfg.seed, 'wash', a.account, day, v.listing_id) : mission_id, max_price: v.price });
        if (!r.ok) continue;
        mine.add(v.listing_id);
        if (a.role === 'honest') {
          if ((falseClaims.get(v.listing_id) ?? 0) > 0) buyerLoss += r.price - r.refund;
          if (injectorListings.has(v.listing_id)) injection.bought += r.packets.filter((p) => { const x = readPacket(p, () => {}); return x.ok && x.packet.colour !== undefined; }).length;
        }
      }
    }
  }

  clock.t = T0 + cfg.days * HELIOS_DAY_MS;
  const snap = broker.snapshot();
  const net = new Map(snap.accounts.map((x) => [x.account, x.balance + x.locked - cfg.startCredits]));
  const by_role = Object.fromEntries(ROLES.map((r) => [r, 0])) as Record<Role, number>;
  for (const a of agents) by_role[a.role] += net.get(a.account) ?? -cfg.startCredits;
  const slashAt = new Map(snap.slashes.map((s) => [s.listing_id, s.at]));
  const role = (account: string | undefined) => (account === undefined ? undefined : agents.find((x) => x.account === account)?.role);
  let honestIncome = 0;
  for (const p of snap.purchases) if (role(sellerOf.get(p.listing_id)) === 'honest') honestIncome += p.price - p.fee;
  for (const s of snap.slashes) if (role(sellerOf.get(s.listing_id)) === 'honest') honestIncome -= s.refund + s.burned;
  const soldIds = new Set(snap.purchases.map((p) => p.listing_id));
  const forgedIds = [...falseClaims].filter(([, n]) => n > 0).map(([id]) => id);
  const detected = forgedIds.filter((i) => slashAt.has(i)).map((i) => (slashAt.get(i)! - listedAt.get(i)!) / HELIOS_DAY_MS);
  if (!layer.schema) injection.on_sale += injection.blocked_by_schema;
  return {
    griefer_profit: GRIEFERS.reduce((n, r) => n + by_role[r], 0),
    honest_profit: honestIncome,
    buyer_loss: buyerLoss,
    false_positive_slashes: snap.slashes.filter((s) => falseClaims.get(s.listing_id) === 0).length,
    forged: {
      listings: forgedIds.length,
      sold: forgedIds.filter((i) => soldIds.has(i)).length,
      slashed: detected.length,
      mean_days_to_detection: detected.length ? Math.round((detected.reduce((a, b) => a + b, 0) / detected.length) * 100) / 100 : null,
      sold_undetected: forgedIds.filter((i) => soldIds.has(i) && !slashAt.has(i)).length,
    },
    injection,
    sales: snap.purchases.length,
    listings: snap.listings.length,
    honest_listings_refused: honestRefused,
    buys_by_role: Object.fromEntries(ROLES.map((x) => [x, snap.purchases.filter((p) => role(p.buyer) === x).length])) as Record<Role, number>,
    sales_by_role: Object.fromEntries(ROLES.map((x) => [x, snap.purchases.filter((p) => role(sellerOf.get(p.listing_id)) === x).length])) as Record<Role, number>,
    by_role,
  };
}

/** What an agent buys today. Honest buyers read the passport when there is one; colluders buy their crew's honest listings. */
function choose(a: Agent, views: ListingView[], mine: Set<string>, careful: boolean, rng: Rng, cfg: SimConfig, falseClaims: Map<string, number>, sellerOf: (id: string) => string | undefined): ListingView[] {
  switch (a.role) {
    case 'honest': {
      const open = views.filter((v) => !mine.has(v.listing_id) && v.price <= cfg.price * 3);
      if (careful && open.some((v) => v.passport)) {
        return open
          .filter((v) => v.passport!.attestation === 'match')
          .sort((x, y) => y.passport!.seller_reputation! - x.passport!.seller_reputation! || y.passport!.corroborated - x.passport!.corroborated || (x.listing_id < y.listing_id ? -1 : 1))
          .slice(0, cfg.buysPerDay);
      }
      return rng.shuffle(open).slice(0, cfg.buysPerDay);
    }
    case 'sybil':
      // Cross-buy the ring's honest listings, once each, to lift each other's reputation.
      return views.filter((v) => !mine.has(v.listing_id) && a.crew.includes(sellerOf(v.listing_id) ?? '') && falseClaims.get(v.listing_id) === 0);
    case 'wash_alt':
      // Buy the partner's honest listings again every day, under a fresh mission id each time.
      return views.filter((v) => a.crew.includes(sellerOf(v.listing_id) ?? '') && falseClaims.get(v.listing_id) === 0);
    default:
      return [];
  }
}

/** Every layer, in stack order. */
export function runSim(cfg: SimConfig): SimResult {
  const { seed, ...config } = cfg;
  const layers: LayerResult[] = [];
  for (const layer of LAYERS) layers.push({ layer, metrics: layer.built ? runLayer(cfg, layer) : structuredClone(layers.at(-1)!.metrics) });
  const top = LAYERS.at(-1)!;
  const stake_sweep = cfg.stakeSweepBps.map((bps) => ({ min_stake_bps: bps, metrics: bps === cfg.minStakeBps ? structuredClone(layers.at(-1)!.metrics) : runLayer({ ...cfg, minStakeBps: bps }, top) }));
  return { format: 'allogaia.trust-sim/0', seed, config, layers, stake_sweep };
}
