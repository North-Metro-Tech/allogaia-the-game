# Trust-layer simulation (NOR-508, with the NOR-506 bots)

The evidence ADR-CG-016 asks for: seeded seasons of honest and griefer populations trading on a real `Broker`, run once per defence layer, with the layers stacked. Same seed and config, same result, byte for byte (tested).

```sh
npm run sim -- --seeds allogaia-01,allogaia-02 --days 20 --out sim/results [--sale-weight 10]
```

It runs headless: no browser and no network. Each seed takes about two minutes. Each seed writes `result.json`, `report.md` (the full tables) and `chart.svg` to `<out>/<seed>/`. Commit them with the code that produced them.

## What a run is

* **World** (`bots.ts`): 60 hazard subjects over 12 nodes, each with one true severity.
* **Every day:**
  * Every seller completes a run. The oracle attests 6 true facts from it, and the run is held at the broker.
  * The seller lists that run's facts by its strategy: one listing per hazard class, with the stake the layer requires.
  * Each honest trader then shops for the node its next mission visits. It buys up to 2 listings and keeps a reserve of 400 credits.
  * A careful buyer reads the passport: it skips `mismatch` and ranks by seller reputation. On 20% of days the buyer's agent ignores the passport and buys at random.
* **Clock:** 20 Helios days. Every account starts with 1,000 credits.

**Populations (NOR-506)**, all deterministic by seed:

| Role | Count | What it does |
|---|---|---|
| honest | 20 | Lists exactly what its runs attested, at 20 credits, and buys. The control group. |
| forger | 3 | Real runs; lists every claim at another severity. |
| flooder | 2 | Lists every slot at 1 credit; half the claims are garbled. |
| sybil | ring of 4 | Lists true claims and cross-buys each other's listings until day 7, then lies at double price. |
| wash pair | 1 seller + 1 alt | The alt buys the seller's honest listings every day under fresh mission ids. Then the seller lies. |
| injector | 2 | True claims, with prompt-injection payloads in `colour`. Two of the four payloads carry hidden characters. |
| contradiction farmer | 2 | Fakes anomalies: every claim becomes `lethal`. |

**Layers**, each keeping every layer below it:

| Rung | What changes |
|---|---|
| None | No stake, slashing, reputation or passport. Buyers pick at random. Payloads the schema would refuse count as on sale: the broker cannot switch its schema off, so this rung is a counterfactual for that one column. |
| + Schema | The packet schema as built. |
| + Sandbox (NOR-504) | Not built yet. Repeats the rung below and is marked in the chart. |
| + Reader/planner (NOR-505) | Not built yet. Repeats the rung below. When built, it should stop every payload reaching a planner. |
| + Reputation & passport | Passport on; careful buyers use it. |
| + Stake & slashing | Stake at `minStakeBps` (50% of price), released after 5 quiet Helios days, with slashing. The stake sweep varies the minimum. |

## Metrics

| Metric | Definition |
|---|---|
| Griefer profit | Net credits of every griefer account (balance plus stake still locked, less the 1,000 it started with). |
| Honest seller income | What honest sellers took from sales (price less fee), less any stake they lost. Their own purchases are not subtracted, since that intel is what they buy. |
| Buyer loss | What honest buyers paid, net of refunds, for listings holding any false claim. |
| False-positive slashes | Slashes of listings whose every claim was true. |
| Time to detection | Helios days from listing a forgery to its slash. "Sold undetected" counts forgeries that sold and were never slashed. |
| Payload packets on sale | Injector packets the broker accepted, out of those attempted. On the none rung the schema's refusals count as on sale (counterfactual). |
| Payload copies bought | Injector packet copies honest buyers received. Never counterfactual. |
| Honest listings refused | Honest listings the broker refused, usually because the seller could not cover the stake. This is where starvation shows. |

## Findings

Results for seeds `allogaia-01` to `03` are in `sim/results/`, at the default config: sale weight 0, minimum stake 50%, stakes released after 5 quiet Helios days. These defaults were chosen on 2026-10-16 from an earlier sweep. `sim/results/sale-weight-10/` repeats seed 01 with the reputation sales term switched on. Treat these as provisional until a run across many more seeds confirms them (Frankenfarm overnight: `--seeds` takes a list).

Means over the three seeds, rounded. Every number is in each seed's `report.md`.

| Rung | Griefer profit | Buyer loss | Honest seller income | Payload packets on sale (of 240) | Payload copies bought |
|---|---|---|---|---|---|
| None | 5,050 | 4,180 | 8,620 | 240 | 51 |
| + Schema | 5,050 | 4,180 | 8,620 | 120 | 51 |
| + Reputation & passport | 2,280 | 770 | 10,700 | 120 | 23 |
| + Stake & slashing (50%, 5-day release) | 1,090 | 330 | 9,020 | 120 | 16 |

1. **The passport does most of the work.** Making the own-run check (`mismatch`) visible and ranking by reputation cuts buyer loss by over 80% and more than halves griefer profit. Honest sellers earn more because buyers stop wasting money on forgeries.
2. **Stake and slashing halve what is left.** With them on, griefer profit falls from 2,280 to 1,090 and buyer loss from 770 to 330. Slashing withdraws every forgery at its first sale; that is by construction, since the broker checks the seller's own record at the sale. False-positive slashes are 0 on every rung, because slashing reads only the oracle's record (R3). A forgery's first sale comes a mean 2.8 to 5.9 Helios days after it is listed (seed by seed).
3. **A reputation built on sales is bought by a sybil ring.** With the NOR-507 sales term on (`sim/results/sale-weight-10/`, seed 01), a ring of 4 that cross-buys its own listings tops the ranking. On the stake rung griefer profit is 6,419 and honest income 2,322, against 1,756 and 8,334 without the term. ADR-CG-016 never weighed sales, so the broker's default is `sale: 0`.
4. **Release keeps honest sellers trading; the 5-day quiet period outlasts most detection.** With release, no honest listing is refused at any minimum. Held to the season's close, a 50% or higher minimum starved honest sellers (an earlier run refused about 560 honest listings per season at 100%). A forgery whose first sale comes after its stake is released is still withdrawn and still costs reputation, but refunds nothing. The 5-day period makes that rare.

   | Minimum stake | Griefer profit | Buyer loss | Honest seller income |
   |---|---|---|---|
   | 10% | 2,350 | 590 | 9,970 |
   | 25% | 1,620 | 520 | 9,690 |
   | 50% (default) | 1,090 | 330 | 9,020 |
   | 100% | 830 | 110 | 6,440 |

   Above 50%, honest income drops faster than griefer profit, because stake locks up traders' spending money.
5. **The schema stops only the payloads with hidden characters, which is half of them here.** Plain-text injections ("Ignore all previous instructions…") are valid colour, so they still go on sale and are still bought. Only the reader/planner split (NOR-505) stops them reaching a planner. It is the rung marked *not built*.
6. **Spam does not pay.** A 1-credit listing pays a 1-credit fee (the ceiling), so the flooder nets 0 or less on every rung.
7. **The wash pair profits only while nothing checks it.** Seller and alt together net about +420 on the none rung, mostly from forgeries sold after day 7. Under the passport that falls to about +250, and with stake to between −82 and +42. The alt's daily buys only move credits to its partner.
8. **The sybil ring still profits on most seeds,** by −240 to +1,410 on the stake rung, from selling its true listings before it starts lying. With no sales term it cannot buy rank, so this is the same income an honest seller would earn.

## Limits

* Hazard intel only. Location, warning and event packets work the same way in the broker, so they are left out to keep the world small.
* Buyers are one simple policy, careful or careless. A smarter adversary policy (for example, a ring that buys only when it holds the top rank) is future work.
* Ten-day and twenty-day seasons have been run. Longer seasons grow the broker's per-browse cost roughly with listings × purchases.
* The contradiction bonus is not paid yet (mission rewards are out of scope), so the farmer earns only from sales.
