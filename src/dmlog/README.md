# DM response log (NOR-499)

An append-only, hash-chained record of every answer VITRUVIUS gives a player agent, refusals included. It is written by `Gate` (`src/authz/gate.ts`) on every well-formed call, except refusals once the rate limit is hit: those go to the denial log only, so a flooding agent cannot grow this log past the cap.

## Used for

* **Evidence.** `received(agent, mission, fact)` answers "did agent X receive fact F on mission M?" with the entries that delivered it. A fact can be pinned to a node, time of day and weather: each entry records the `context` (where the run was, under which conditions) when it was answered at a checkpoint. Forgery checks (NOR-518) and seller slashing (NOR-507) are built on this. Only oracle-attested observations count. Intel bought from another player is testimony, not oracle fact.
* **Caps that survive restarts.** `rebuildGrant` counts every logged call against the per-phase rate limit, and replays successful ones to restore spend, queries per checkpoint, crafts, spent approvals, bought and issued listings, issued branches, and observed hazards with their node and conditions (NOR-498). Spent approvals are rebuilt on their own, so the player's approvals can be loaded back before or after.
* **Withheld answers.** If the oracle acts but its result breaks the contract, nothing is sent to the agent. The call is still logged, with `error: oracle_result_withheld`, and its counters still count, because the action happened.

## Integrity

* Each entry carries `prev_hash` and its own `hash`: sha256 over canonical JSON with sorted keys. Editing, removing or reordering any entry breaks the chain from that point.
* `check()` re-reads the file, verifies the chain, and checks the file still holds exactly what this process wrote (a chain cut short still verifies on its own). It reports problems and never throws. `scheduleChainCheck` runs it on an interval. The log refuses to load if verification fails.
* A torn final line from a crash was never acknowledged, so it is not an entry: loading ignores it without writing, and the next `record` cuts it off. `check()` accepts a partial final line only if it is that torn write.
* A write that fails partway leaves a torn tail, which the next `record` cuts off. One that fails after a whole line may have landed (its fsync or close failed) stops the log recording, with an error saying so, until it is reloaded: it cannot tell whether that entry is durable.
* **One writer.** `record` takes a writer lock (`<file>.lock`) for this process, and refuses to write if the file holds anything other than what this instance loaded or wrote, so two writers can never fork the chain. Reading, loading and `check()` need no lock. The lock is pid-based and published with a hard link, so it holds on one host, in one pid namespace, on a filesystem with hard links: containers or hosts sharing a volume must not run two writers.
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
