import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Conditions } from '../../src/content/calendar';
import { describe as describeNode, encounter, loot } from '../../src/content/dm';
import { loadWorld } from '../../src/content/world';

const raw = JSON.parse(readFileSync(new URL('../../content/hollow.sample.json', import.meta.url), 'utf8'));
const world = (() => {
  const r = loadWorld(raw);
  if (!r.ok) throw new Error(r.errors.join('\n'));
  return r.world;
})();

const at = (time_of_day: 'day' | 'night', weather: 'clear' | 'solar_storm' = 'clear'): Conditions => ({ helios_day: 0, time_of_day, weather, planetary_season: 'quarter_1' });
const SEED = 'season-1-seed';

describe('authored world', () => {
  it('the sample Hollow loads and matches the MVP slice', () => {
    const m = world.missions[0]!;
    const offPath = world.nodes.filter((n) => !m.route.includes(n.id));
    expect(m.route).toHaveLength(5);
    expect(offPath.map((n) => n.id)).toEqual(['node_magnificent_court', 'node_crater_ruins']);
    expect(world.materials).toHaveLength(5);
    expect(world.recipes).toHaveLength(4);
  });

  it('reports every content error at once', () => {
    const broken = structuredClone(raw) as { edges: unknown[]; recipes: { cost: Record<string, number> }[]; nodes: { loot: { material: string; min: number; max: number }[] }[] };
    broken.edges.splice(2, 1); // breaks the mission route
    broken.recipes[0]!.cost = { mat_unobtainium: 1 };
    broken.nodes[0]!.loot[0]!.min = 9;
    const r = loadWorld(broken);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.errors).toEqual(expect.arrayContaining([
      expect.stringMatching(/no edge node_deepcore_claim -> node_shaft_seven/),
      expect.stringMatching(/rcp_thermal_liner: unknown material mat_unobtainium/),
      expect.stringMatching(/node_drift_market loot mat_scrap_alloy: min above max/),
    ]));
  });

  it('a specific counter must match a real hazard code, a broad one an intel class', () => {
    const bad = structuredClone(raw);
    bad.recipes[0].matches = 'environment';
    expect(loadWorld(bad).ok).toBe(false);
    bad.recipes[0].kind = 'broad';
    expect(loadWorld(bad).ok).toBe(true);
  });

  it('rejects a hazard filed under the wrong class', () => {
    const bad = structuredClone(raw);
    bad.nodes[1].encounters[0].intel_class = 'locals';
    expect(loadWorld(bad).ok).toBe(false);
  });
});

describe('DM lookup', () => {
  it('describes a node with the text for the conditions and marks off-path exits', () => {
    const route = world.missions[0]!.route;
    expect(describeNode(world, 'node_red_sand_sea', at('night'), route).text).toMatch(/Frost forms/);
    expect(describeNode(world, 'node_red_sand_sea', at('night', 'solar_storm'), route).text).toMatch(/suit alarm/);
    const exits = describeNode(world, 'node_red_sand_sea', at('day'), route).exits;
    expect(exits.find((e) => e.to === 'node_magnificent_court')).toMatchObject({ on_path: false, travel_hours: 2 });
    expect(exits.find((e) => e.to === 'node_deepcore_claim')!.on_path).toBe(true);
  });

  it('only meets what the conditions allow: no daytime sandstorm at night', () => {
    const night = new Set(Array.from({ length: 300 }, (_, i) => encounter(world, 'node_red_sand_sea', at('night'), SEED, `v${i}`)?.encounter_id));
    expect(night.has('enc_sand_storm')).toBe(false);
    expect(night.has('enc_sand_cold')).toBe(true);
  });

  it('a solar storm adds its own hazard', () => {
    const ids = new Set(Array.from({ length: 300 }, (_, i) => encounter(world, 'node_red_sand_sea', at('day', 'solar_storm'), SEED, `v${i}`)?.encounter_id));
    expect(ids.has('enc_sand_radiation')).toBe(true);
  });

  it('the same visit always resolves the same way', () => {
    const a = encounter(world, 'node_shaft_seven', at('day'), SEED, 'msn_x:step3');
    expect(encounter(world, 'node_shaft_seven', at('day'), SEED, 'msn_x:step3')).toEqual(a);
  });

  it('weights hold: quiet_weight 2 against 7 means roughly 2 in 9 visits are quiet', () => {
    const quiet = Array.from({ length: 3000 }, (_, i) => encounter(world, 'node_shaft_seven', at('day'), SEED, `v${i}`)).filter((e) => e === null).length;
    expect(quiet / 3000).toBeGreaterThan(0.18);
    expect(quiet / 3000).toBeLessThan(0.27);
  });

  it('loot follows its table: void shards at the ruins only at night, scrap only by day', () => {
    const pick = (c: Conditions) => new Set(Array.from({ length: 300 }, (_, i) => loot(world, 'node_crater_ruins', c, SEED, `v${i}`).map((d) => d.material)).flat());
    expect([...pick(at('night'))]).toEqual(['mat_void_shard']);
    expect([...pick(at('day'))]).toEqual(['mat_scrap_alloy']);
  });

  it('drops at about the authored odds and within the authored quantities', () => {
    const drops = Array.from({ length: 3000 }, (_, i) => loot(world, 'node_drift_market', at('day'), SEED, `v${i}`));
    const rate = drops.filter((d) => d.length > 0).length / 3000;
    expect(rate).toBeGreaterThan(0.65); // weight 7 against nothing 3
    expect(rate).toBeLessThan(0.75);
    const qty = new Set(drops.flat().map((d) => d.qty));
    expect([...qty].sort()).toEqual([1, 2, 3]);
  });

  it('off-path nodes pay better than the path', () => {
    const mean = (node: string) => Array.from({ length: 2000 }, (_, i) => loot(world, node, at('night'), SEED, `v${i}`)).flat().reduce((a, d) => a + d.qty, 0) / 2000;
    expect(mean('node_crater_ruins')).toBeGreaterThan(1.5 * mean('node_drift_market')) // about 2.7 a visit against 1.4;
  });

  it('a hazard that yields adds its material on top of the table', () => {
    const plain = loot(world, 'node_shaft_seven', at('day'), SEED, 'v1');
    const withTremor = loot(world, 'node_shaft_seven', at('day'), SEED, 'v1', 'enc_shaft_tremor');
    expect(withTremor).toEqual([...plain, { material: 'mat_deepcore_ore', qty: 1 }]);
    expect(loot(world, 'node_shaft_seven', at('day'), SEED, 'v1', 'enc_shaft_lift')).toEqual(plain);
  });

  it('the same visit always picks up the same loot', () => {
    expect(loot(world, 'node_red_sand_sea', at('day', 'solar_storm'), SEED, 'msn_x:2')).toEqual(loot(world, 'node_red_sand_sea', at('day', 'solar_storm'), SEED, 'msn_x:2'));
  });
});
