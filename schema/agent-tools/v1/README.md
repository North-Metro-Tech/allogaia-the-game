# Player agent → VITRUVIUS tool calls, v1

Protocol id: `allogaia.agent-tools/1`. Missions are routes through an authored world (seasonal spec §5, NOR-542). The source of truth is `src/protocol/agentToolsV1.ts`. Run `npm run schema:gen` to regenerate these files.

**Changes from v0**

| v0 | v1 |
|---|---|
| Fixed decision points (approach, engage, extract) with generic options (cautious, balanced, committed) | `look` shows the checkpoint's real exits. `choose_branch` takes a server-issued branch id, with the player's single-use approval |
| No timing | `set_departure`: leave now, or wait for day or night |
| No loot | `list_stash`, `craft` and `set_kit` before departure: craft counters from materials and pack them (`loot-and-crafting.md`, NOR-546). Relics are not in the MVP surface |
| Claims without context | Every claim carries its node and conditions (time of day, weather). **Provisional until the NOR-544 study is done** |
| Pre-authorised default relayed by the agent | Standing orders are applied **by the server**. The agent cannot claim one |

**Unchanged rules:** strict objects, no free text sent by the agent, and the only inbound text is the oracle-authored `oracle_text` (tested).

**v0 is retired** (NOR-542 part 3): the authorisation layer and the DM log speak v1 only, and the v0 schema is removed.

**Also changed in part 3:** the passport and packets count `stages_since` (staleness comes from authored stages, not drift), and bought packets carry v1 claims with their node and conditions.
