import { z } from 'zod';
import { HAZARD_CODES, INTEL_CLASSES, SEVERITIES } from '../protocol/vocab';
import { PLANETARY_SEASONS, TIMES_OF_DAY, WEATHER } from './calendar';

/**
 * Authored world format (seasonal-content-and-mission-architecture.md §3).
 *
 * This is what Aaron writes (or the Hermes pipeline drafts and Aaron edits)
 * and what CLARR-E compiles from the season rulebook into VITRUVIUS's
 * content pack (NOR-512, ADR-CG-021, ADR-CG-022). VITRUVIUS never reads Neo4j.
 * Everything it can say about the world comes from here plus the clock and
 * the season seed: it never
 * invents a fact. Prose descriptions are authored text, so they are trusted
 * the same way canon is; they are never written by a player.
 */

const id = (prefix: string) => z.string().regex(new RegExp(`^${prefix}_[a-z0-9_]{2,40}$`));

export const NodeId = id('node');
export const MaterialId = id('mat');
export const RecipeId = id('rcp');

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
    /** Surviving this hazard yields its material (loot-and-crafting.md §3). */
    yields: z.strictObject({ material: MaterialId, min: z.int().min(1), max: z.int().min(1) }).optional(),
  })
  .refine((e) => (HAZARD_CODES[e.intel_class] as readonly string[]).includes(e.hazard_code), {
    message: 'hazard_code must belong to its intel_class',
  });

/** One loot table entry: a material, how many, how likely, and when (loot-and-crafting.md §3). */
const LootEntry = z.strictObject({ material: MaterialId, min: z.int().min(1), max: z.int().min(1), weight: z.int().min(1), when: When });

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
  /** Rolled on every arrival: one weighted pick, or nothing (`loot_nothing_weight`). */
  loot: z.array(LootEntry).default([]),
  loot_nothing_weight: z.int().min(0).default(0),
});

export const RouteEdge = z.strictObject({ from: NodeId, to: NodeId, travel_hours: z.number().positive().max(24) });

/** Most exits a node may have: look's branches are its exits plus the withdraw the engine always adds, capped at MAX_EXITS + 1. */
export const MAX_EXITS = 11;

/** Regional, stackable, no rarity tier: rarity is weight, conditions and place (loot-and-crafting.md §2). */
export const Material = z.strictObject({ id: MaterialId, name: z.string().min(1).max(80), region: z.string().min(1).max(80) });

export const COUNTER_KINDS = ['specific', 'broad'] as const;

/** Crafting turns materials into a single-use counter (loot-and-crafting.md §5). */
export const Recipe = z
  .strictObject({
    id: RecipeId,
    name: z.string().min(1).max(80),
    /** specific: matches one hazard code; broad: matches one intel class. */
    kind: z.enum(COUNTER_KINDS),
    matches: z.string(),
    cost: z.record(MaterialId, z.int().min(1)),
  })
  .refine((r) => (r.kind === 'broad' ? (INTEL_CLASSES as readonly string[]).includes(r.matches) : Object.values(HAZARD_CODES).some((c) => (c as readonly string[]).includes(r.matches))), {
    message: 'a specific counter matches a hazard code, a broad one an intel class',
  })
  .refine((r) => Object.keys(r.cost).length > 0, { message: 'a recipe costs something' });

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
  materials: z.array(Material),
  recipes: z.array(Recipe),
  missions: z.array(MissionDef).min(1),
});

export type WorldT = z.infer<typeof World>;
export type LocationNodeT = z.infer<typeof LocationNode>;
export type WhenT = z.infer<typeof When>;
export type RecipeT = z.infer<typeof Recipe>;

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
  const materials = new Set(w.materials.map((m) => m.id));
  const repeats = (ids: string[]) => [...new Set(ids.filter((x, i) => ids.indexOf(x) !== i))];
  const dup = (ids: string[], what: string) => repeats(ids).forEach((x) => errors.push(`duplicate ${what} ${x}`));
  dup(w.nodes.map((n) => n.id), 'node');
  dup(w.materials.map((m) => m.id), 'material');
  dup(w.recipes.map((r) => r.id), 'recipe');
  dup(w.missions.map((m) => m.id), 'mission');
  // Routes are two-way, so a->b and b->a are one edge authored twice.
  dup(w.edges.map((e) => [e.from, e.to].sort().join('<->')), 'edge');
  const material = (where: string, m: string) => void (materials.has(m) || errors.push(`${where}: unknown material ${m}`));
  const range = (where: string, x: { min: number; max: number }) => void (x.min <= x.max || errors.push(`${where}: min above max`));

  for (const e of w.edges) {
    for (const end of [e.from, e.to]) if (!nodes.has(end)) errors.push(`edge ${e.from}->${e.to}: unknown node ${end}`);
    if (e.from === e.to) errors.push(`edge ${e.from}->${e.to}: joins a node to itself`);
  }
  for (const n of w.nodes) {
    const exits = neighbours(w, n.id).length;
    if (exits > MAX_EXITS) errors.push(`${n.id}: ${exits} exits, look shows at most ${MAX_EXITS}`);
    for (const x of repeats(n.encounters.map((e) => e.id))) errors.push(`${n.id}: duplicate encounter ${x}`);
    for (const l of n.loot) {
      material(`${n.id} loot`, l.material);
      range(`${n.id} loot ${l.material}`, l);
    }
    for (const e of n.encounters) {
      if (!e.yields) continue;
      material(`${e.id} yields`, e.yields.material);
      range(`${e.id} yields`, e.yields);
    }
  }
  for (const r of w.recipes) for (const m of Object.keys(r.cost)) material(r.id, m);
  for (const m of w.missions) {
    for (const n of m.route) if (!nodes.has(n)) errors.push(`${m.id}: unknown route node ${n}`);
    if (m.route.at(-1) !== m.objective) errors.push(`${m.id}: route must end at the objective`);
    for (const n of repeats(m.route)) errors.push(`${m.id}: route visits ${n} more than once`);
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
