# Player agent → VITRUVIUS tool calls, v0

The contract between a player's agent and the oracle (NOR-497, ADR-CG-013). Protocol id: `allogaia.agent-tools/0`.

**Source of truth:** `src/protocol/agentTools.ts` (Zod) and `src/protocol/vocab.ts` (the closed vocabulary). The JSON files here are generated: run `npm run schema:gen`. A test fails if they drift.

| File | What |
|---|---|
| `tool-call.schema.json` | Every legal call an agent can send (JSON Schema 2020-12) |
| `tool-result.schema.json` | Every result the oracle can return, success or error |
| `examples/explore-hollow-approach.json` | Jace at The Hollow, from pre-departure to the Approach decision, with one refused call |

## Tools

| Tool | Phase | Authority (ADR-CG-017) |
|---|---|---|
| `list_intel` | Pre-departure | Delegated |
| `buy_intel` | Pre-departure | Delegated within the spend cap; above it is reserved |
| `set_loadout` | Pre-departure | Delegated |
| `query_environment` | Field | Delegated, capped per phase |
| `report_action` | Field | Delegated |
| `query_public_lore` | Any | Delegated |
| `recommend_option` | Decision | Advisory only |
| `submit_decision` | Decision | Relays a single-use player approval. Pre-authorised defaults are applied by the server when the hold expires, and an agent relaying one early is refused |
| `raise_uncertainty` | Any | Uncertainty: the agent stops and asks |
| `draft_intel_listing` | Debrief | Draft only; publishing is reserved |

## Rules (tested)

* **No free text from the agent.** Every string in a call is an enum, a literal or a server-issued id matching `^<prefix>_[a-z0-9]{8,26}$`.
* **Strict objects.** Unknown keys are rejected, not dropped.
* **The only text an agent receives is `oracle_text`**, written by VITRUVIUS, never by a player.
* **Hazard codes are scoped to their intel class.** A `sandstorm` cannot be claimed as a `locals` hazard.
* **Bounded decisions.** There are 3 options plus Withdraw, and each loadout axis is capped at 5. This is the decision-space ceiling from ADR-CG-020.

## What the schema does not check

These are checked by the VITRUVIUS authorisation layer (NOR-498, `src/authz/`), against session state:
* whether an id exists and belongs to this player's session
* the phase
* the query cap
* the spend cap
* the mission's total loadout budget
* whether a pre-authorised default is Low-risk and reversible

The last call in the example shows a well-formed call refused for that reason.

## Versioning

Any change to a tool, field or vocabulary value is a new protocol version: `allogaia.agent-tools/1` in `schema/agent-tools/v1/`. v0 is kept for as long as clients use it.

The hazard codes in `vocab.ts` are v0 content placeholders taken from the Locations Bible, for Aaron to tune.
