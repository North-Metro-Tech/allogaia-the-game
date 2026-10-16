# Allogaia — The Game

Browser client for the Allogaia epistolary agent game. **Phaser 4 + TypeScript + Vite.** Unity was dropped on 2026-10-04 (NOR-491); design and decisions live in [`allogaia-docs`](https://github.com/North-Metro-Tech/allogaia-docs), task state in Linear (project *Allogaia — Core Game*).

## Current state: NOR-491 runtime prototype

One agent sprite, one interactable (the STA HQ Mission Terminal), a typed capability API and a swappable brain.

```
brain (untrusted) ──unknown──▶ CapabilityApi ──Action──▶ World ──WorldEvent──▶ HqScene (Phaser)
      ▲                         parse + cap                rules                 render only
      └──────────── Perception (ids and enums only) ◀───────┘
```

| Path | Role |
|---|---|
| `src/world/` | Headless world model and the closed vocabulary. No Phaser import, so it can run server-side as the authority. |
| `src/capability/api.ts` | The agent's only door. Rebuilds brain output as a typed `Action`, drops extra fields, enforces the action budget (stand-in for the spend cap). |
| `src/brain/` | `Brain` interface plus `stub` (deterministic), `rogue` (red-team output) and `remote` (server-side model over HTTP). |
| `src/agent/loop.ts` | perceive → decide → act, with a timeout. Records brain latency for the NOR-491 measurements. |
| `src/scene/HqScene.ts` | Presentation only. Reads events, decides nothing. A reset aborts and drops the step in flight. |
| `src/protocol/` | The agent → VITRUVIUS tool-call contract, `allogaia.agent-tools/1` (NOR-497, NOR-542): typed ids and enums only, strict objects. v0 is retired. Published as JSON Schema in `schema/agent-tools/v1/`; run `npm run schema:gen` after changes. |
| `src/mission/` | The durable event store (NOR-500): append-only JSON Lines per stream, fsync, torn-tail recovery and optimistic concurrency, shared by missions and stashes. One process writes a log directory at a time (a writer lock taken on the first append; one host only, on a filesystem with hard links), and reads never write. Also the seed commit-and-reveal. |
| `src/mission/route/` | Route missions (NOR-542): depart now or at a day/night window, arrive node by node (encounters and loot rolled from the authored world under the conditions then), checkpoints with the real exits, off-path detours, crafted counters that cancel strain, one pack shared by kit and loot, failure that keeps the loot, standing orders and a persistent mission queue for AFK play. |
| `src/authz/` | VITRUVIUS authorisation layer (NOR-498, NOR-542). `Gate.handle` is the single door: parse, then authorise against session and mission state, then execute, then commit counters. Branch ids must have been offered by `look` at the open checkpoint; approvals are single use and bound to one branch; crafting and the pack are capped; a listing may only claim what the run was told or met, where and when. A listing sells to a mission once. Every answered call counts against the rate limits, refusals included. Denial reasons go to the denial log only, which holds the pseudonymous agent and session ids but never the player id or agent text; agents get a coarse public code. |
| `src/dmlog/` | DM response log (NOR-499): append-only, hash-chained record of every oracle answer, with the node and conditions it was given under. Evidence for forgery checks, and the source for rebuilding session caps after a restart. Privacy and retention notes in its README. |
| `src/content/` | The authored world and the DM's deterministic lookup (NOR-542, seasonal spec): Helios IV game clock (5 h 40 m day, 8-week year, 4 planetary seasons), solar storms from the season seed, `scaledClock` for playtests (game time runs faster, everything stays consistent), the world format and loader (nodes, edges, loot tables, materials, recipes; it reports every authoring problem at once, including duplicate ids and edges and more exits than `look` can show), and `describe` / `encounter` / `loot`. No model involved. |
| `src/intel/` | Intel packets v0 (NOR-502): one typed claim (location, event, hazard, price, warning) per packet, signed with Ed25519 by its seller over canonical JSON, citing VITRUVIUS's signed attestation of the run it came from. `readPacket` is the only way in: size cap, UTF-8, strict schema, one canonical spelling, then the signature; anything else is dropped and logged, never parsed best-effort (fuzz-tested). `checkProvenance` binds a packet to its attestation and reports the own-run match. Spec and format decision in `schema/intel-packet/v0/`. |
| `src/broker/` | Knowledge Broker v0 (NOR-503): a headless market for intel packets with stub credits, event-sourced on the same store as missions (one stream per season). The host attests runs (oracle-signed) and funds accounts; players list one run's packets per type and class, browse typed previews that reveal nothing paid for, and buy at the listed price, the seller getting it less a configurable platform fee (10%, rounded up). Every packet goes through `readPacket` and is checked against the run's attestation; refusals write nothing and are logged. Trust layer (NOR-507): per-listing stake, slashing of sold forgeries (claims the seller's own oracle log contradicts), decaying seller reputation and a trust passport per packet, each switchable for the simulation; balances carry across seasons. Deterministic for the sim harness; API in its README. |
| `src/debrief/` | Mission debrief (NOR-514): what a resolved run produces. From `tick`, once per run: VITRUVIUS signs the run's tier and facts (exactly what the oracle told or showed the owner's run, or what it met) and the broker holds the attestation; then the run's one graph update goes through the typed CLARR-E port (NOR-496 implements it). On demand: a plain-text field report built from the mission log and the DM response log, for the owner only. Player side: draft claims become exact attested packet bundles, signed only with the attested key; colour stays outside the body, marked untrusted. Grades are mission spec §5 placeholders; nothing is paid yet (NOR-507). API in its README. |
| `src/sim/` | Trust-layer simulation (NOR-508) with the griefer bots (NOR-506): seeded seasons of honest traders, forgers, flooders, a sybil ring, a wash pair, injectors and contradiction farmers on a real broker, run with each defence layer stacked in turn. Same seed, same bytes. `npm run sim`; results and findings in `sim/results/` and its README. |
| `src/stash/` | A player's stash (NOR-546): materials brought home and counters crafted from them, as an event-sourced ledger per player. Packing and payouts happen once per mission, so a crash or retry never pays twice; a resolved run whose payout was lost is settled on the next tick. |
| `content/` | Authored world files. `hollow.sample.json` is placeholder content for The Hollow (NOR-512 replaces it). |

Pinned: `phaser@4.2.1`.

## Run

```bash
npm install
npm run dev          # http://localhost:5173/?brain=stub   (also: rogue, remote)
npm test
npm run build
```

In the browser: `1`/`2`/`3` swap brains live, `r` resets the world.

CI (`.github/workflows/ci.yml`) runs the build (typecheck included) and the tests on every pull request and every push to `main`.

`?brain=remote` posts `{ perception }` to `VITE_BRAIN_URL` (see `.env.example`) and expects `{ action }` back. No server ships in this repo yet, so without one it logs `brain-error` and the world stays put.

## Not done yet (NOR-491)

* In-browser model brain (WebLLM / transformers.js / wllama) and the size, load time, memory, tokens/sec and WebGPU measurements on a mid-range laptop and a phone. These need real hardware.
* Server-side brain endpoint (ElizaOS or a thin model call).
