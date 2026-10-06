import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Conditions } from '../../src/content/calendar';
import { describe as describeNode, discover, encounter, testRelic } from '../../src/content/dm';
import { loadWorld, type WorldT } from '../../src/content/world';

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
    expect(world.relics[0]!.facets).toHaveLength(3);
  });

  it('reports every content error at once', () => {
    const broken = structuredClone(raw) as { edges: unknown[]; relics: { facets: { test: { node: string } }[] }[]; nodes: { encounters: { hazard_code: string }[] }[] };
    broken.edges.splice(2, 1); // breaks the mission route
    broken.relics[0]!.facets[0]!.test.node = 'node_nowhere';
    const r = loadWorld(broken);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.errors).toEqual(expect.arrayContaining([
      expect.stringMatching(/no edge node_deepcore_claim -> node_shaft_seven/),
      expect.stringMatching(/unknown test node node_nowhere/),
    ]));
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

  it('the relic is found only at night, at about the authored odds', () => {
    const day = Array.from({ length: 400 }, (_, i) => discover(world, 'node_crater_ruins', at('day'), SEED, `v${i}`));
    const night = Array.from({ length: 400 }, (_, i) => discover(world, 'node_crater_ruins', at('night'), SEED, `v${i}`));
    expect(day.every((d) => d === null)).toBe(true);
    const found = night.filter((d) => d === 'relic_hollow_lens').length / 400;
    expect(found).toBeGreaterThan(0.18);
    expect(found).toBeLessThan(0.32);
  });

  it('each relic facet is revealed only by its own test', () => {
    const t = (node: string, action: string, c: Conditions) => testRelic(world as WorldT, 'relic_hollow_lens', node, action, c).map((f) => f.facet_id);
    expect(t('node_crater_ruins', 'study', at('night'))).toEqual(['facet_lens_night']);
    expect(t('node_crater_ruins', 'study', at('day'))).toEqual([]);
    expect(t('node_red_sand_sea', 'expose', at('day', 'solar_storm'))).toEqual(['facet_lens_storm']);
    expect(t('node_red_sand_sea', 'expose', at('day'))).toEqual([]);
    expect(t('node_ancient_chamber', 'carry', at('day'))).toEqual(['facet_lens_chamber']);
    expect(t('node_ancient_chamber', 'study', at('day'))).toEqual([]);
  });
});
