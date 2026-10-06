# DM response log (NOR-499)

An append-only, hash-chained record of every answer VITRUVIUS gives a player agent, refusals included. It is written by `Gate` (`src/authz/gate.ts`) on every well-formed call.

## Used for

* **Evidence.** `received(agent, mission, fact)` answers "did agent X receive fact F on mission M?" with the entries that delivered it. A fact can be pinned to a node, time of day and weather: each entry records the `context` (where the run was, under which conditions) when it was answered at a checkpoint. Forgery checks (NOR-518) and seller slashing (NOR-507) are built on this. Only oracle-attested observations count. Intel bought from another player is testimony, not oracle fact.
* **Caps that survive restarts.** `rebuildGrant` replays successful calls to restore spend, queries per checkpoint, calls per phase, crafts, issued listings and branches, and observed hazards with their node and conditions (NOR-498).

## Integrity

* Each entry carries `prev_hash` and its own `hash`: sha256 over canonical JSON with sorted keys. Editing, removing or reordering any entry breaks the chain from that point.
* `check()` re-reads the file and verifies the chain. `scheduleChainCheck` runs it on an interval. The log refuses to load if verification fails.
* A torn final line from a crash was never acknowledged, so it is dropped on load.
* **Limit:** whoever controls the file can rewrite the whole chain consistently. To make that detectable, publish `head()` somewhere outside our control on a schedule. Candidates are the Chronicle and later an on-chain anchor. This is not done yet.

## Privacy and retention

Logs hold player activity, so:

* **No prose.**
  * Agent calls are typed ids and enums by construction (NOR-497).
  * The oracle's `oracle_text` is not stored; only its hash is, inside `response_hash`.
* **Pseudonymous players.** The player is stored as `player_ref` = HMAC(key, player_id). The key is kept outside the log's storage.
  * The agent and session ids are pseudonymous game ids.
  * To erase a player, delete their mapping (or rotate the key for retired seasons). The chain stays verifiable, but the entries can no longer be tied to a person.
* **Retention (proposed, Aaron to confirm):**
  * Keep the full log for the season plus a dispute window of 90 days.
  * After that, archive it with the season, keeping only the chain and the facts needed for disputes and for promoting frontier stories to canon (seasonal spec §2.1).
  * Australian Privacy Act obligations apply once real players are involved. Review this before the first external playtest.
