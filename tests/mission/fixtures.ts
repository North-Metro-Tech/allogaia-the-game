// Plain fixtures with no test-runner imports, so the SIGKILL runner can bundle them.
import { readFileSync } from 'node:fs';
import type { Season } from '../../src/content/calendar';
import { loadWorld, type WorldT } from '../../src/content/world';
import type { MissionRequestT } from '../../src/mission/route/service';

export const HOLLOW = new URL('../../content/hollow.sample.json', import.meta.url);

/** Takes a path so the bundled runner, which lives elsewhere, can be pointed at the file. */
export function loadHollow(path: string | URL = HOLLOW): WorldT {
  const r = loadWorld(JSON.parse(readFileSync(path, 'utf8')));
  if (!r.ok) throw new Error(r.errors.join('\n'));
  return r.world;
}
export const season: Season = { start: Date.UTC(2026, 9, 6), seed: 'season-1-seed', solarStormChance: 0 };
export const MINE = 'msn_crashtest01';
export const request = (mission_id: string): MissionRequestT => ({
  mission_id, mission_def_id: 'mdef_explore_shaft_seven', season_id: 'ssn_s01hollow', player_id: 'player_aaron', stake: 50,
  loadout: { survivability: 5, firepower: 5, charisma: 5, resistance: 5, utility: 5 }, depart: 'now', standing_orders: null,
});
