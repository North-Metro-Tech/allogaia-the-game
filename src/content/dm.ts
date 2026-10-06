import { createHmac } from 'node:crypto';
import type { Conditions } from './calendar';
import { edgeBetween, neighbours, type LocationNodeT, type WhenT, type WorldT } from './world';

/**
 * The Dungeon Master's deterministic lookup (seasonal spec §10, NOR-316
 * scripted stage). Given the authored world, the conditions and a seed, it
 * says what is there. No model is involved: narration is layered on top of
 * these typed facts later, and is never a source of them.
 *
 * Every roll is HMAC(seed, label), so the same visit always resolves the
 * same way: replays, restarts and audits agree.
 */

export function matches(when: WhenT, c: Conditions): boolean {
  if (!when) return true;
  return (
    (!when.time_of_day || when.time_of_day.includes(c.time_of_day)) &&
    (!when.weather || when.weather.includes(c.weather)) &&
    (!when.planetary_season || when.planetary_season.includes(c.planetary_season))
  );
}

export function roll(seed: string, label: string): number {
  return createHmac('sha256', seed).update(label).digest().readUInt32BE(0) / 2 ** 32;
}

function node(w: WorldT, id: string): LocationNodeT {
  const n = w.nodes.find((x) => x.id === id);
  if (!n) throw new Error(`unknown node ${id}`);
  return n;
}

export interface Exit {
  to: string;
  name: string;
  travel_hours: number;
  /** On the mission's authored path, or a step off it. */
  on_path: boolean;
}

/** What the agent is told on arrival: the authored text for these conditions, and the ways out. */
export function describe(w: WorldT, nodeId: string, c: Conditions, missionRoute: readonly string[] = []) {
  const n = node(w, nodeId);
  const text = (c.weather === 'solar_storm' && n.description.solar_storm) || (c.time_of_day === 'night' && n.description.night) || n.description.base;
  const exits: Exit[] = neighbours(w, nodeId).map((to) => ({
    to,
    name: node(w, to).name,
    travel_hours: edgeBetween(w, nodeId, to)!.travel_hours,
    on_path: missionRoute.includes(to),
  }));
  return { node_id: n.id, name: n.name, text, exits };
}

/**
 * What a visit meets: one weighted pick from the entries that apply under
 * these conditions, or nothing. `visitKey` identifies the visit (mission and
 * step), so each visit rolls once and only once.
 */
export function encounter(w: WorldT, nodeId: string, c: Conditions, seed: string, visitKey: string) {
  const n = node(w, nodeId);
  const live = n.encounters.filter((e) => matches(e.when, c));
  const total = n.quiet_weight + live.reduce((a, e) => a + e.weight, 0);
  if (total === 0) return null;
  let r = roll(seed, `encounter:${visitKey}:${nodeId}`) * total;
  for (const e of live) {
    if ((r -= e.weight) < 0) return { encounter_id: e.id, intel_class: e.intel_class, hazard_code: e.hazard_code, severity: e.severity };
  }
  return null;
}

export interface Drop {
  material: string;
  qty: number;
}

/**
 * What a visit picks up (loot-and-crafting.md §3): one weighted pick from the
 * node's loot table under these conditions (or nothing), plus the material
 * the met encounter yields, if any. Seeded per visit, like `encounter`.
 */
export function loot(w: WorldT, nodeId: string, c: Conditions, seed: string, visitKey: string, encounterId: string | null = null): Drop[] {
  const n = node(w, nodeId);
  const qty = (label: string, x: { min: number; max: number }) => x.min + Math.floor(roll(seed, `${label}:${visitKey}:${nodeId}`) * (x.max - x.min + 1));
  const out: Drop[] = [];
  const live = n.loot.filter((l) => matches(l.when, c));
  const total = n.loot_nothing_weight + live.reduce((a, l) => a + l.weight, 0);
  let r = roll(seed, `loot:${visitKey}:${nodeId}`) * total;
  for (const l of live) {
    if ((r -= l.weight) < 0) {
      out.push({ material: l.material, qty: qty('loot-qty', l) });
      break;
    }
  }
  const yields = encounterId ? n.encounters.find((e) => e.id === encounterId)?.yields : undefined;
  if (yields) out.push({ material: yields.material, qty: qty('yield-qty', yields) });
  return out;
}
