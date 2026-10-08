# Mission debrief

NOR-514 builds what a resolved run produces:

1. **An oracle-attested outcome.** VITRUVIUS signs the run's tier and facts, and the broker holds the attestation for the run's owner.
2. **A field report** in plain text, built from the mission log and the DM response log.
3. **Packets the player can list.** Every body is a fact the run attested. The player signs and lists them.

The run also gets **its one graph update**, written through the CLARR-E port to the season ledger; it reaches Neo4j only if canonised at season end (ADR-CG-021, ADR-CG-022). NOR-496 implements that port. Until then, `MemoryGraphWriter` stands in.

| File | Side | Role |
|---|---|---|
| `facts.ts` | host | `GRADES` and `gradeOf`, `ownEntries`, `metHazards`, `runFacts` |
| `graph.ts` | contract | `MissionGraphWrite`, the `GraphWriter` port, `MemoryGraphWriter`, `graphWrite` |
| `report.ts` | host | `fieldReport`, `renderFieldReport` |
| `listing.ts` | player | `claimFact`, `draftOf`, `listingDrafts`, `sealBundle`. Holds no oracle key and never imports the host side |
| `debrief.ts` | host | `Debrief`: `settle` (the hook), plus owner-only `attestation`, `report` and `draft` |

## Wiring

```ts
const debrief = new Debrief({
  missions: routeStore,          // the route missions' event store
  dmLog, broker, graph,          // graph: CLARR-E's GraphWriter (MemoryGraphWriter until NOR-496)
  season, season_id,             // the season the broker serves
  oracleKey: vitruviusPrivateKey,
  authorKey: (playerId) => registeredPacketKey(playerId) ?? null,
});
const missions = new RouteMissionService({ ..., onResolved: (s) => debrief.settle(s), onError });
```

* **Register a player's packet key before commissioning.** A run is attested only once its owner has a key. Until then the run is retried, and reported to `onError`, on every tick.
* `tests/helpers/stack.ts` wires the whole server side on one clock, for tests and the NOR-508 harness.

## When it runs, and retries

`settle` runs from `RouteMissionService.tick` only, after the stash payout. A run can resolve inside a Gate call (a withdrawal), but its debrief never runs there, so a debrief failure can never change what the DM log records for that call. The run counts as settled only once every step has landed.

| Step | Happens once because |
|---|---|
| Stash payout | It is keyed by mission (as before) |
| Attestation | The broker is asked first. Once it holds one for the mission, that exact attestation is used for everything, forever: a grown DM log, a new player key, or new derivation code never produce a second one. Before anything is held, a rebuild is free |
| Graph update | The port keeps the first write per mission. A later write is a replay, whatever it holds, so a change to the placeholder grades never wedges old runs |

| A crash here | The next tick does |
|---|---|
| After resolution, before payout | Payout, attest, graph |
| After payout, before the broker holds the attestation | Rebuild and attest. Debrief entries are never fact sources, so the facts are the same. Then graph |
| After attest, before the graph | Reuse the held attestation, then graph |
| After the graph | Replays only |

A run from a season other than the broker's is left alone and still counts as settled; a per-season broker is a follow-up. A held attestation whose owner is not the run's owner throws `log_corrupt` on every tick, on purpose.

## What a run attests

The facts come from the run's own mission log, and from the oracle's answers to the run's owner on this mission (DM entries with `ok`, this `mission_id`, the owner's `player_ref`, up to the head that is signed). Each logged result is re-parsed strictly; one that does not parse is `log_corrupt`.

| Type | Source |
|---|---|
| hazard, met | Each `arrived` encounter, at its arrival conditions and authored severity |
| hazard, told | Each `query_environment` observation, at the node and conditions it was answered at (the Gate's `grant.observed`) |
| location | Each `look`: the node and every exit it showed, with travel time in game minutes |
| warning | Each `look` branch: the risk band for arriving at that exit, at the conditions on arrival |
| event | The weather on each Helios day the run arrived somewhere |
| price | Never (no market in the MVP) |

**Never attested:**
* anything an agent sent (draft, recommendation and choice arguments)
* bought intel, which is testimony
* refusals and withheld answers
* other players' entries
* entries after the head
* checkpoint risk bands `look` never showed
* days only travelled through
* oracle prose and colour

Facts are deduped by canonical form. The same subject with two bodies (for example, met at moderate and told at high) keeps both, because both happened. They are capped at 256, with hazards dropped last.

**Completeness.** The Gate lets a run draft only hazards it was told of or met, and both are attested, so a draft the Gate allows never meets the broker's `claim_not_attested` (tested over seeded runs).

**For NOR-316 (the real handlers):** `look` must rate exits at the time the Gate logs, so the warnings match what was shown. Hosts give the Gate and the route service the same clock.

## The field report

`debrief.report(missionId, playerId)` returns a typed `FieldReport`, and `renderFieldReport(report, world)` turns it into plain text with a fixed template. It uses only authored names, enums, numbers and ids. It never includes oracle prose, colour, agent text or player ids.

| Section | What it holds |
|---|---|
| Route | Each node arrived at, its conditions, the hazard met, strain, loot, and how the run left (and on whose authority) |
| Oracle | Answers and refusals, looks and queries, and the hazards the oracle reported |
| Agent | Recommendations and raised uncertainty |
| Grade | Placeholder values; nothing is settled yet |
| Carried out | Loot and unused kit |
| Intel | The attested claims by type, and the attestation ref |

* The report counts the owner's entries up to the attested head, leaving out the debrief phase, so the same run always reads the same.
* It is owner-only: it is the whole run, and would let others confirm listings for free.
* An agent may retell it in character on the client (ADR-CG-020). That retelling is never stored and never checked.

## Graded outcome

The tier comes from the route machine (placeholder, NOR-520) and is signed into the attestation. The report also checks the seed reveal against the commitment made at commissioning.

`GRADES`, mission spec §5 starting values (PLACEHOLDER, NOR-520):

| Tier | Stake back | Reward | Graph facts | Consequence |
|---|---|---|---|---|
| critical_success | 100% | x1.5 | 5 | Reputation up |
| success | 100% | x1.0 | 5 | Reputation up |
| partial_success | 100% | x0.4 | 3 | None |
| failure | 50% | — | 1, the worst hazard met (above none) | Short cooldown |
| critical_failure | 25% | — | 1, the worst hazard met (above none) | Compromised |

**Nothing moves yet.** No stake is held in escrow, so paying a "return" would mint credits. NOR-507 adds escrow at commissioning, and a final settle step paying `stake_returned` once per mission.

## The graph update (contract for NOR-496)

`MissionGraphWrite`, strict, with ids, enums and integers only:

**summary**
* mission_id (the idempotency key), season_id, mission_def_id
* tier, reason
* resolved_day: the season's Helios day it resolved on (not an exact time)
* the nodes visited

**facts**: at most 5 `{ source: met | told | shown | lived, fact }`. Each is one of the run's attested facts, never invented:
* Ordered as hazards met, then hazards told (strongest severity first), then the rest in attestation order. A hazard of severity none ranks with the rest.
* As many as the tier yields. Failure tiers write only the worst hazard met above none (their one "attested negative fact", spec §5), or nothing.

It holds no player id, no `player_ref` and no attestation ref. The host finds the attestation by mission id, so the graph cannot join a run to its listings.

**The port:**
* `write(w)` re-validates, and is durable when it returns (back it with an outbox and MERGE on mission_id).
* It keeps the first write per mission.
* A storage failure throws, and the next tick retries.

**Read policy for NOR-496 and NOR-316:** do not serve run observations to agents while the season's market is open, or the top facts become free.

## Listing a run's intel (player side)

1. In the debrief phase, the agent calls `draft_intel_listing`. The Gate allows only claims the run was told or met. The DM log is the draft's only store, and `debrief.draft(missionId, playerId)` reads it back.
2. `listingDrafts(attestation, facts, { price, issued_at, untrustedColour? })`:
   * Bundles the facts, one per type and hazard class, which is one broker listing each.
   * Every fact must be one the run attested, exactly, and each subject may appear once. A refusal comes back as a value.
   * The envelope (season, attestation ref) comes from the attestation. `issued_at` is on the game clock, not before resolution.
   * `claimFact` maps an agent's draft claim.
3. **Colour is the player's, and untrusted.** It is taken only as `untrustedColour` and checked against the colour schema. It sits outside the body, comes back separately as `untrusted`, and is never read by attestation, graph or report code. Buyers see it only through the quarantined reader (NOR-505).
4. `sealBundle(draft, attestation, playerPrivateKey)` refuses any key but the one the run was attested for, then signs. The player lists with `broker.client(player).list(...)`.

A player who wants to lie can still sign a packet by hand. The broker lists it and flags it `mismatch`, because lying is legal and the market judges.

## Not built here

| Item | Owner |
|---|---|
| Stake escrow and payout, reputation, cooldowns | NOR-507 |
| Real grade values and a reward base | NOR-520 |
| The season-ledger writer (a file log, not a Neo4j adapter; ADR-CG-022) and the Pratchett contradiction bonus | NOR-496, M5 |
| Real oracle handlers | NOR-316 |
| Automatic publishing of an approved draft through the Gate | Gate wiring |
| The forgery check (it reuses `runFacts`, `ownEntries` and the signed head) | NOR-518 |
| A player key registry and browser signing | NOR-523, NOR-525 |
