# Player agent → VITRUVIUS tool calls, v1

Protocol id: `allogaia.agent-tools/1`. Missions are routes through an authored world (seasonal spec §5, NOR-542). The source of truth is `src/protocol/agentToolsV1.ts`. Run `npm run schema:gen` to regenerate these files.

**Changes from v0**

| v0 | v1 |
|---|---|
| Fixed decision points (approach, engage, extract) with generic options (cautious, balanced, committed) | `look` shows the checkpoint's real exits. `choose_branch` takes a server-issued branch id, with the player's single-use approval |
| No timing | `set_departure`: leave now, or wait for day or night |
| No relics | `test_relic` reveals a facet, and claims gain the `artifact` intel class |
| Claims without context | Every claim carries its node and conditions (time of day, weather). **Provisional until the NOR-544 study is done** |
| Pre-authorised default relayed by the agent | Standing orders are applied **by the server**. The agent cannot claim one |

**Unchanged rules:** strict objects, no free text sent by the agent, and the only inbound text is the oracle-authored `oracle_text` (tested).

**Coexistence:** v0 stays until the authorisation layer and the DM log move to v1 (NOR-542 part 3).
