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
| `src/scene/HqScene.ts` | Presentation only. Reads events, decides nothing. |
| `src/protocol/` | Agent → VITRUVIUS tool-call contracts: v0 (NOR-497) and v1 for route missions (NOR-542). Published as JSON Schema in `schema/agent-tools/`; run `npm run schema:gen` after changes. |
| `src/mission/` | Mission state machine on a durable event log (NOR-500). Server-side: state is a fold over the log, time-driven transitions are deterministic, and a restarted process resumes from the log. `timeScale` is the test clock. |
| `src/mission/route/` | Route missions (NOR-542): depart now or at a day/night window, arrive node by node (encounters and loot rolled from the authored world under the conditions then), checkpoints with the real exits, off-path detours, crafted counters that cancel strain, one pack shared by kit and loot, failure that keeps the loot, standing orders and a persistent mission queue for AFK play. |
| `src/authz/` | VITRUVIUS authorisation layer (NOR-498). `Gate.handle` is the single door: parse, then authorise against session state, then execute, then commit counters. Denial reasons go to the log only; agents get a coarse public code. |
| `src/dmlog/` | DM response log (NOR-499): append-only, hash-chained record of every oracle answer. Evidence for forgery checks, and the source for rebuilding session caps after a restart. Privacy and retention notes in its README. |
| `src/content/` | The authored world and the DM's deterministic lookup (NOR-542, seasonal spec): Helios IV game clock (5 h 40 m day, 8-week year, 4 planetary seasons), solar storms from the season seed, the world format and loader (nodes, edges, loot tables, materials, recipes), and `describe` / `encounter` / `loot`. No model involved. |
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

`?brain=remote` posts `{ perception }` to `VITE_BRAIN_URL` (see `.env.example`) and expects `{ action }` back. No server ships in this repo yet, so without one it logs `brain-error` and the world stays put.

## Not done yet (NOR-491)

* In-browser model brain (WebLLM / transformers.js / wllama) and the size, load time, memory, tokens/sec and WebGPU measurements on a mid-range laptop and a phone. These need real hardware.
* Server-side brain endpoint (ElizaOS or a thin model call).
