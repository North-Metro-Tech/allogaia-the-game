# Knowledge Broker v0

NOR-503 (ADR-CG-016, GDD §4) built this headless market. Players list, browse and buy intel packets with stub credits. There is no chain and no HTTP layer: the host calls it in-process. Today the host is the sim harness (NOR-508); later it will be the Gate.

| | What happens |
|---|---|
| **Validate** | Every packet goes through `readPacket`, the strict door from NOR-502. Every run is backed by the oracle's signed attestation. |
| **Store** | Each game season has one append-only event stream (`market.ts`). |
| **Relay** | A buyer receives the seller's exact signed bytes. |
| **Settle** | The buyer pays the price. The seller gets the price minus the platform fee. |

The broker proves that a claim came from a real run that saw it. It never judges whether the claim is true. A claim that contradicts the seller's own run is accepted and flagged `mismatch` (lying is legal, and the market judges).

## Trust boundary

| Caller | Methods |
|---|---|
| Host only (trusted) | `fund`, `attest`, `attestation`, `snapshot`, `client`, `closing`, `carry`, `reputation`, `locked` |
| Per account | `list`, `browse`, `buy`, `balance` |

Per-account methods take an account the host has already authenticated. Give each player or bot only its own `broker.client(account)`; a bot must never hold the `Broker`.

A refusal is returned as a value and writes nothing. The detailed reason goes to `logReject`. A thrown error means one of three things: a host bug, a storage failure, or a corrupt log.

## Setup

```ts
import { Broker } from './broker';
import { MARKET_KEY, MarketEvent } from './market';
import { MemoryEventStore, FileEventStore } from '../mission/store';
import { seasonEndsAt } from '../content/calendar';

const broker = new Broker({
  store: new MemoryEventStore(MarketEvent),           // or new FileEventStore(dir, MarketEvent, MARKET_KEY)
  season_id: 'ssn_hollow0001',
  closes_at: seasonEndsAt(season),                    // the market closes with the season
  oracleKey: vitruviusPublicKey,                      // attestations it did not sign are refused
  now: clock,                                         // the game clock missions use (scaledClock in playtests)
  logReject: (e) => rejects.push(e),                  // required
  config: { feeBps: 1000, windowMs: 3_600_000, limits: { list: 30, browse: 240, buy: 120 } }, // the defaults
});
```

All times are milliseconds on the game clock. Packet `issued_at` and attestation `resolved_at` use the same clock. Sign packets with the clock you pass as `now`, not with `Date.now()`.

## Operations

**`fund(account, amount, ref)` → `{ balance, replayed }`** (trusted)
* Mints stub credits. `amount` is an integer from 1 to 10⁹.
* Happens once per `ref` (pattern `[a-z0-9_:-]{2,80}`, for example `opening:bot_03`). The same call again is a replay.
* Reusing a ref with different terms throws.
* New funding at or after `closes_at` throws (NOR-507: closing balances are final). A replay of an earlier ref still returns.

**`attest(attestation, owner)` → `{ ref, replayed }`** (trusted)
* Holds the oracle's attestation of a resolved run (NOR-514) for the player who owns the run. Only that player may list the run.
* Checks in order: `invalid_request` (owner), `attestation_invalid`, `attestation_forged`, `wrong_season`, `owner_conflict`, `mission_already_attested`.
* The same attestation for the same owner again is a replay.

**`list(seller, { packets, price })` → `{ listing, replayed }`**
* Takes 1 to 12 wire packets (string or bytes) from one run the seller owns, at a fixed integer price from 1 to 10⁶.
* Checks in order:
  1. `rate_limited`
  2. `invalid_request`
  3. `season_closed`
  4. each packet through `readPacket` (`oversize`, `not_utf8`, `not_json`, `invalid_schema`, `not_canonical`, `bad_signature`)
  5. `wrong_season`
  6. `issued_in_future` (more than 60 s ahead of `now`)
  7. `mixed_listing`
  8. `duplicate_claim`
  9. `unknown_attestation`
  10. `not_owner`
  11. the replay check
  12. per-packet provenance against the held attestation (`author_mismatch`, `issued_before_resolution`, and the rest of `PROVENANCE_FAILURES`)
  13. `claim_not_attested`
  14. `already_listed`
* A refusal tied to one packet carries `packet_index`.

**`browse(account, { intel_type?, intel_class?, node_id? })` → `{ listings }`**
* Returns open listings without the caller's own, ordered by listing id. Ordering by listing time would place one seller's listings side by side.
* Each `ListingView` holds: id, type, hazard class, nodes, claim count, price, `own_run_match` (`mismatch` if any claim in the bundle disagrees with the seller's run), `observed_at` (the run's `resolved_at`) and `listed_at`.
* Both times are rounded down to a bucket one Helios day long (`SHOWN_TIME_BUCKET_MS`, 5 h 40 m). An exact `resolved_at` is shared by every listing from one run, so it would link them, and after one purchase it would tie them to the seller. Listings from one run can still be partly linked by their nodes; full unlinkability is not a v0 goal.
* A view never shows the seller, the packet ids, the author key, the attestation ref, the bodies, the colour or `issued_at`. Any of these would let a buyer confirm what they have not paid for, or identify the seller.
* The `listing_id` is a hash of the signed wire packets, signatures included. A hash of the unsigned fields would let a buyer test guessed claims against it for free, because the claim space is small (tested).

**`buy(buyer, { listing_id, mission_id, max_price })` → `Receipt`**
* A purchase is once per buyer, mission and listing.
* Checks in order:
  1. `rate_limited`
  2. `invalid_request`
  3. the replay check, which returns the first receipt for free even after the season closes
  4. `season_closed`
  5. `unknown_listing`
  6. `self_purchase`
  7. `price_above_max`
  8. `insufficient_credits`
* The receipt holds the price, the fee, the buyer's current balance, `observed_at` (rounded down to a Helios-day-long bucket), and `packets`: the seller's signed wire bytes. Run each one through `readPacket` before use.
* The receipt never names the seller.

**`attestation(missionId)`** (trusted)
* The attestation held for a mission, with its ref and owner, or null. The debrief uses it so a run is attested once.

**`balance(account)`, `snapshot()`, `client(account)`**
* `balance` returns 0 for an unknown account.
* `snapshot` is trusted and plain JSON. It holds seq, minted, platform, the accounts, the listings (with seller, `own_run_match` per packet and sales) and the purchases. It never holds packets or attestations.
* `client` binds `list`, `browse`, `buy` and `balance` to one account.

## Rejection reasons

| Reason | Meaning |
|---|---|
| `invalid_request` | The request or account is malformed: bad shape, an unknown key, a non-integer, out of range, more than 12 packets, or price 0 |
| `rate_limited` | Over this account's calls for this operation in the current window |
| `season_closed` | `now >= closes_at` |
| `oversize` … `bad_signature` | `readPacket` dropped the packet (see `schema/intel-packet/v0/README.md`) |
| `wrong_season` | The packet or attestation belongs to another season |
| `issued_in_future` | The packet is dated more than 60 s ahead of the broker's clock |
| `mixed_listing` | The bundle mixes runs, intel types, or hazard classes |
| `duplicate_claim` | The bundle repeats a packet, or makes two claims on one subject (for example, hedged severities) |
| `unknown_attestation` | The broker does not hold the cited run |
| `not_owner` | The seller does not own the cited run, so they cannot relay another player's packets |
| `author_mismatch`, `issued_before_resolution` | The packet was not signed by the run's author, or is dated before the run ended. The other provenance failures cannot be reached here, because `attest` already checked them |
| `claim_not_attested` | The run never observed anything on this subject (`unchecked`) |
| `already_listed` | This run already listed this type and class, possibly at another price |
| `attestation_invalid`, `attestation_forged` | The attestation is malformed, or was not signed by the oracle key |
| `owner_conflict`, `mission_already_attested` | The run belongs to someone else, or the mission already has an attestation |
| `unknown_listing`, `self_purchase`, `price_above_max`, `insufficient_credits` | Buy refusals |
| `stake_below_minimum`, `stake_disabled` | List refusals for the stake (NOR-507). `insufficient_credits` also refuses a stake the seller cannot cover |
| `listing_withdrawn` | The listing was slashed (NOR-507) |

## Rules decided here

These are the four broker rules that NOR-502 left open:

* **One listing per run, type and hazard class.** This is one run's packet set (mvp-scope). It also caps one run at 9 listings, which bounds flooding. Listing the same packets at the same price again is a replay. Changing the price, or listing another slice of the same set, is `already_listed`.
* **Claims must be within what the run observed.** An `unchecked` claim is refused. A `mismatch` is accepted and flagged. In the MVP nothing attests a price, so price packets cannot be listed.
* A packet dated more than 60 s ahead of the clock is refused.
* **The market closes with the season.** `list` and `browse` stop at `closes_at`. `buy` stops too, except for replays.

## Fees and conservation

* All amounts are integers.
* `fee = ceil(price × feeBps / 10000)`. At the default 1000 bps a price of 1 pays 1, 10 pays 1, 11 pays 2 and 100 pays 10. Every paid sale costs at least 1 credit, which makes wash trading cost something.
* The seller gets `price - fee`, and the platform gets `fee`. The fee is stored on the sale event, so history never depends on a later configuration.
* After every event, balances plus locked stakes plus `platform` plus `burned` equal `minted`. `check()` in `market.ts` enforces this. It runs before every append and again on every event loaded from storage.

## Trust layer (NOR-507)

ADR-CG-016 R2 and R3. Code: `trust.ts` (pure), wired in `broker.ts`. Every number below is a placeholder; the simulation sets them (NOR-508).

| Part | What it does | Switch (`config.trust`) |
|---|---|---|
| **Stake** | `list` takes `stake` (default 0). It is locked from the seller's balance for a quiet period (`stakeReleaseMs`, default 5 Helios days, capped at the season's close; `null` holds it until the close). With no slash in that time it goes back to the seller and stops backing the listing: the passport then shows stake 0. The listing's `release_at` is stored on the event. Must be at least `ceil(price × minStakeBps / 10000)`; default minimum 50% of the price. Both defaults were chosen on 2026-10-16 from the NOR-508 sweep. | `stake`: off refuses any stake (`stake_disabled`) |
| **Slashing** | A listing with any claim the seller's own run contradicts (`own_run_match: mismatch`) is a forgery (R3). Its first sale carries the slash on the same `bought` event, so a crash can never store one without the other: the stake still standing behind the listing refunds that buyer, exactly `min(stake, price)`, the rest is burned (a forgery sold after its release refunds nothing, but is still withdrawn and still costs reputation), and the listing is withdrawn (`listing_withdrawn`, hidden from `browse`). The buyer's retry is still a free replay and shows the refund. | `slashing` |
| **Reputation** | Per seller, at `now`: for each unslashed listing, `(sale × distinct buyers × price + stake × min(stake, price)) / 100 + corroboration × claims another player's run attested exactly`; less `slash` per slash. Money counts per 100 credits, so cheap listings earn little; with `sale` above 0, ten 1-credit sybil buys at sale 10 add +1. Each term halves every `halfLifeMs` since the listing (or the slash). Rounded; can be negative. Defaults: sale 0 (the NOR-508 sim showed a sybil ring buys the sales term; see `src/sim/README.md`), stake 20, corroboration 5, slash 100; half-life 7 Helios days. | `reputation`: off shows `null` |
| **Passport** | `ListingView.passport`: attestation (`match`/`mismatch`), seller reputation, stake, age, claims corroborated, claims contradicted. `Receipt.passports`, one per packet: the same plus the corroboration count and `contradictions: { own_log, organic }`. | `passport`: off shows `null` |

* **Corroboration and organic contradiction** count *other players* whose held attestations carry the same subject with the same body, or with a different one. The seller's own runs never count, nor the viewer's: otherwise a buyer could test a claim against their own run before paying. An organic contradiction is lore, never slashed (R3).
* **A forgery caught after its stake is released still pays its seller** `price - fee`, and its buyer gets nothing back. The 5-day quiet period is longer than the 4 to 5 days a forgery takes to sell in the sim, so this is rare. Its `own_run_match: mismatch` shows before purchase, and the slash costs reputation.
* The log records whether a sale was slashed, not the `slashing` switch, so a log edited to drop a slash still folds. The log is not hash-chained (see below).
* **Proof is the oracle's record only.** Slashing reads the seller's attestation, which the oracle signed from the DM response log (NOR-514). No agent judges anything. A claim with no attestation is already refused (`claim_not_attested`), so nothing is ever "clean" by default.
* **Distinct buyers, not sales.** A purchase's `mission_id` is not verified, so one buyer buying again adds nothing to reputation. A sybil ring of buyers still can, at the cost of the fee each time; that is what NOR-506 and NOR-508 measure.
* **Reputation is visible before purchase.** That is the point of it, and it means two listings with the same reputation may be the same seller. Accepted.
* Passports are computed as of the call, so a replayed receipt shows the current passport.

## Seasons and carried balances

Credit balances carry from one season to the next (decision 2026-10-09). Listings, purchases, attestations and reputation stay in their season.

* `closing()` (host only) returns, once `now >= closes_at`, each account's balance; every stake has been released by then. `fund` refuses new funding from the close, so the closing balances are final.
* The next season's broker takes them with `carry(closing)` (host only): one `carried` event, from one predecessor only, since a season's closing already holds everything it carried in. The same balances again are a replay; anything else throws.
* Carried credits count as minted in the new season, so conservation holds per season.

## Rate limits

* Each account has a fixed window for each operation (`list`, `browse`, `buy`) on the game clock.
* Every call counts, including refusals and replays. Only the first refusal per window is logged.
* Trusted operations are exempt.
* Counters live in memory, so a restart resets them, as with the Gate's off-mission limit.
* The defaults are placeholders for NOR-508 to tune.

## Idempotency, retries and races

* Every operation is synchronous. It reads `now()` once, decides, checks, then appends at the expected sequence.
* If an append fails (a conflict or an I/O error), the broker rebuilds its cache from the log and rethrows. The caller retries, and the retry is idempotent:

  | Operation | Retry key |
  |---|---|
  | `fund` | the ref |
  | `attest` | the attestation ref |
  | `list` | the packet set at the same price |
  | `buy` | buyer, mission and listing |

* Run one `Broker` per store. A second process is refused by the store's writer lock.

## Determinism and durability

* The same calls on the same clock produce the same events and the same snapshot. With `FileEventStore` they also produce a byte-identical `<season_id>.jsonl` (tested).
* This holds for four reasons: ids are content hashes, Ed25519 is deterministic, maps keep log order, and the broker never reads the wall clock or a random source (a test scans the source). Seeding keys and bot order is the harness's job.
* `FileEventStore` gives one fsync per append, torn-tail recovery and a writer lock. A season's file is its archive.
* `FileEventStore` re-reads and re-validates the whole season stream on every append. Cost grows with the season, which is fine for playtests and archives. Large sim runs should use `MemoryEventStore`. If file-backed throughput matters later, a store that keeps its tail offset in memory fixes it.
* Loading a log that breaks a ledger rule fails with `log_corrupt`. That covers overdrafts, sequence gaps, non-owner listings and repeated sales. The log is not hash-chained, so an edit that keeps every rule (such as a changed colour) is not detected. Anchoring the log is planned for M6.

## For the next issues

* **Gate wiring** (follow-up, after NOR-507 provides a real passport):
  * `browse` maps to `list_intel`.
  * `buy` maps to `buy_intel`, which reads each packet and maps hazard bodies to `ClaimV1`.
  * Broker refusals map to the Gate's public error codes in `gate.ts`.
  * One draft (up to 12 claims, any mix of classes) publishes as one listing per class present.
  * A draft must not repeat a subject: the broker refuses hedged severities as `duplicate_claim`. The Gate should refuse such drafts at `draft_intel_listing`.
* **NOR-514 (done):** the debrief builds the attestation and holds it here at resolution; its facts cover everything the Gate lets a run draft (tested). See `src/debrief/README.md`.
* **NOR-507 (done):** see "Trust layer" above. The Gate's `draft_intel_listing` already carries a `bond`; map it to `stake` when wiring.

**Not built here:**

| Item | Owner |
|---|---|
| Griefer bots | NOR-506 |
| The harness and seeded keys | NOR-508 |
| The colour reader | NOR-505 |
| Session keys | NOR-523 |
| HTTP or P2P transport | NOR-527 |
| SQLite, chain and real money | M6 |
