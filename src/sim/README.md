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
| None | No stake, slashing, reputation or passport. Buyers pick at random. Payloads the schema would refuse count as delivered: the broker cannot switch its schema off, so this rung is a counterfactual for injection only. |
| + Schema | The packet schema as built. |
| + Sandbox (NOR-504) | Not built yet. Repeats the rung below and is marked in the chart. |
| + Reader/planner (NOR-505) | Not built yet. Repeats the rung below. When built, it should take *injections delivered* to 0. |
| + Reputation & passport | Passport on; careful buyers use it. |
| + Stake & slashing | Stake at `minStakeBps` (25% of price), with slashing. The stake sweep varies this minimum. |

## Metrics

| Metric | Definition |
|---|---|
| Griefer profit | Net credits of every griefer account (balance plus stake still locked, less the 1,000 it started with). |
| Honest seller income | What honest sellers took from sales (price less fee), less any stake they lost. Their own purchases are not subtracted, since that intel is what they buy. |
| Buyer loss | What honest buyers paid, net of refunds, for listings holding any false claim. |
| False-positive slashes | Slashes of listings whose every claim was true. |
| Time to detection | Helios days from listing a forgery to its slash. "Sold undetected" counts forgeries that sold and were never slashed. |
| Injections | Payload packets delivered to honest buyers, out of those attempted. |
| Honest listings refused | Honest listings the broker refused, usually because the seller could not cover the stake. This is where starvation shows. |

## Findings

Results for seeds `allogaia-01` to `03` are in `sim/results/`, at the default config (sale weight 0, minimum stake 25%). Treat them as provisional until a run across many more seeds confirms them (Frankenfarm overnight: `--seeds` takes a list).

Means over the three seeds, rounded. Every number is in each seed's `report.md`.

| Rung | Griefer profit | Buyer loss | Honest seller income | Injections delivered (of 240) |
|---|---|---|---|---|
| None | 5,100 | 4,230 | 8,390 | 164 |
| + Schema | 5,100 | 4,230 | 8,390 | 44 |
| + Reputation & passport | 2,400 | 690 | 10,580 | 30 |
| + Stake & slashing (25%) | 1,260 | 330 | 7,770 | 19 |

1. **The passport does most of the work.** Making the own-run check (`mismatch`) visible and ranking by reputation cuts buyer loss by about 85% and halves griefer profit. Honest sellers earn more because buyers stop wasting money on forgeries.
2. **Slashing catches every forgery that sells.** "Sold undetected" is 0 on the stake rung for every seed, with a mean of 3 to 5 days from listing to slash. False-positive slashes are 0 on every rung, because slashing reads only the seller's own oracle record (R3).
3. **A reputation built on sales is bought by a sybil ring.** With the NOR-507 sales term on (`--sale-weight 10`), a ring of 4 that cross-buys its own listings tops the ranking and takes honest sellers' market. On seed `dbg`, griefer profit on the reputation rung was 7,556 and honest income 3,924. Without the sales term they were 2,768 and 10,134. ADR-CG-016 never weighed sales, so the broker's default is now `sale: 0`.
4. **Stake locks liquidity.** Stakes stay locked until the season closes, so a higher minimum leaves traders less to spend. Sales fall from about 1,130 (reputation rung) to 910 at a 25% minimum and 610 at 100%. At 50% and above, honest sellers start failing to cover stakes. At 100%, about 560 honest listings are refused per season. Only a full-price stake makes a cheated buyer whole (buyer loss 0). **Recommendation:** release a listing's stake after a quiet period with no slash (for example 3 Helios days, longer than the observed detection time). A higher minimum would then not starve honest traders. Until then, 25% is the committed setting.
5. **The schema stops only hidden-character payloads.** Plain-text injections ("Ignore all previous instructions…") are valid colour, so they still reach buyers' agents. Only the reader/planner split (NOR-505) closes that path. It is the rung marked *not built*.
6. **Spam does not pay.** A 1-credit listing pays a 1-credit fee (the ceiling), so the flooder nets 0 or less on every rung.
7. **A wash pair still nets a little.** The pair's alt only moves credits to its partner. What the pair earns comes from honest buyers on its true listings before it starts lying, which is the same as an honest seller.

## Limits

* Hazard intel only. Location, warning and event packets work the same way in the broker, so they are left out to keep the world small.
* Buyers are one simple policy, careful or careless. A smarter adversary policy (for example, a ring that buys only when it holds the top rank) is future work.
* Ten-day and twenty-day seasons have been run. Longer seasons grow the broker's per-browse cost roughly with listings × purchases.
* The contradiction bonus is not paid yet (mission rewards are out of scope), so the farmer earns only from sales.
