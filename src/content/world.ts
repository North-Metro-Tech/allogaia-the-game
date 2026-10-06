import { z } from 'zod';
import { HAZARD_CODES, INTEL_CLASSES, SEVERITIES } from '../protocol/vocab';
import { PLANETARY_SEASONS, TIMES_OF_DAY, WEATHER } from './calendar';

/**
 * Authored world format (seasonal-content-and-mission-architecture.md §3).
 *
 * This is what Aaron writes (or the Hermes pipeline drafts and Aaron edits)
 * and what loads into Neo4j (NOR-512). Everything VITRUVIUS can say about
 * the world comes from here plus the clock and the season seed: it never
 * invents a fact. Prose descriptions are authored text, so they are trusted
 * the same way canon is; they are never written by a player.
 */

const id = (prefix: string) => z.string().regex(new RegExp(`^${prefix}_[a-z0-9_]{2,40}$`));

export const NodeId = id('node');
export const RelicId = id('relic');

/** When an entry applies. Omitted fields mean "any". */
export const When = z
  .strictObject({
    time_of_day: z.array(z.enum(TIMES_OF_DAY)).min(1).optional(),
    weather: z.array(z.enum(WEATHER)).min(1).optional(),
    planetary_season: z.array(z.enum(PLANETARY_SEASONS)).min(1).optional(),
  })
  .optional();

const Encounter = z
  .strictObject({
    id: id('enc'),
    intel_class: z.enum(INTEL_CLASSES),
    hazard_code: z.string(),
    severity: z.enum(SEVERITIES),
    weight: z.int().min(1),
    when: When,
  })
  .refine((e) => (HAZARD_CODES[e.intel_class] as readonly string[]).includes(e.hazard_code), {
    message: 'hazard_code must belong to its intel_class',
  });

const Discovery = z.strictObject({ relic_id: RelicId, weight: z.int().min(1), when: When });

export const LocationNode = z.strictObject({
  id: NodeId,
  name: z.string().min(1).max(80),
  region: z.string().min(1).max(80),
  /** Authored description; condition-specific variants override the base. */
  description: z.strictObject({
    base: z.string().min(1).max(1_000),
    night: z.string().max(1_000).optional(),
    solar_storm: z.string().max(1_000).optional(),
  }),
  /** Weight of "nothing happens" against the encounter entries. */
  quiet_weight: z.int().min(0),
  encounters: z.array(Encounter),
  /** Rare finds: rolled against `discovery_odds_in` (1 in N visits). */
  discoveries: z.array(Discovery).default([]),
  discovery_odds_in: z.int().min(1).default(20),
});

export const RouteEdge = z.strictObject({ from: NodeId, to: NodeId, travel_hours: z.number().positive().max(24) });

export const RELIC_TIERS = ['common', 'uncommon', 'rare', 'unique', 'mythic'] as const;
export const RELIC_ACTIONS = ['carry', 'expose', 'study'] as const;

export const Relic = z.strictObject({
  id: RelicId,
  name: z.string().min(1).max(80),
  /** Tier rules come from the NOR-543 study. */
  tier: z.enum(RELIC_TIERS),
  facets: z
    .array(
      z.strictObject({
        id: id('facet'),
        /** Typed property code, e.g. `reacts_to_void`, `active_at_night`. */
        property: z.string().regex(/^[a-z_]{3,40}$/),
        /** The test that reveals it: an action, at a node, under conditions. */
        test: z.strictObject({ action: z.enum(RELIC_ACTIONS), node: NodeId, when: When }),
      }),
    )
    .min(1)
    .max(8),
});

export const MissionDef = z.strictObject({
  id: id('mdef'),
  name: z.string().min(1).max(80),
  type: z.literal('explore'),
  /** The authored path, start to objective. Off-path nodes are anything reachable but not on it. */
  route: z.array(NodeId).min(2).max(8),
  objective: NodeId,
});

export const World = z.strictObject({
  location: z.string().min(1),
  nodes: z.array(LocationNode).min(1),
  edges: z.array(RouteEdge),
  relics: z.array(Relic),
  missions: z.array(MissionDef).min(1),
});

export type WorldT = z.infer<typeof World>;
export type LocationNodeT = z.infer<typeof LocationNode>;
export type WhenT = z.infer<typeof When>;

/**
 * Parses and cross-checks authored content. Returns every problem at once,
 * so a content author gets one list to fix, not one error at a time.
 */
export function loadWorld(raw: unknown): { ok: true; world: WorldT } | { ok: false; errors: string[] } {
  const parsed = World.safeParse(raw);
  if (!parsed.success) return { ok: false, errors: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) };
  const w = parsed.data;
  const errors: string[] = [];
  const nodes = new Set(w.nodes.map((n) => n.id));
  const relics = new Set(w.relics.map((r) => r.id));
  const dup = (ids: string[], what: string) => ids.filter((x, i) => ids.indexOf(x) !== i).forEach((x) => errors.push(`duplicate ${what} ${x}`));
  dup(w.nodes.map((n) => n.id), 'node');
  dup(w.relics.map((r) => r.id), 'relic');

  for (const e of w.edges) for (const end of [e.from, e.to]) if (!nodes.has(end)) errors.push(`edge ${e.from}->${e.to}: unknown node ${end}`);
  for (const n of w.nodes) for (const d of n.discoveries) if (!relics.has(d.relic_id)) errors.push(`${n.id}: unknown relic ${d.relic_id}`);
  for (const r of w.relics) for (const f of r.facets) if (!nodes.has(f.test.node)) errors.push(`${r.id}.${f.id}: unknown test node ${f.test.node}`);
  for (const m of w.missions) {
    for (const n of m.route) if (!nodes.has(n)) errors.push(`${m.id}: unknown route node ${n}`);
    if (m.route.at(-1) !== m.objective) errors.push(`${m.id}: route must end at the objective`);
    for (let i = 1; i < m.route.length; i++) {
      if (!edgeBetween(w, m.route[i - 1]!, m.route[i]!)) errors.push(`${m.id}: no edge ${m.route[i - 1]} -> ${m.route[i]}`);
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, world: w };
}

/** Routes are two-way unless authored otherwise later. */
export function edgeBetween(w: WorldT, a: string, b: string) {
  return w.edges.find((e) => (e.from === a && e.to === b) || (e.from === b && e.to === a));
}

export function neighbours(w: WorldT, nodeId: string): string[] {
  return w.edges.flatMap((e) => (e.from === nodeId ? [e.to] : e.to === nodeId ? [e.from] : []));
}
