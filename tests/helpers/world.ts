import { readFileSync } from 'node:fs';
import { phaseOf } from '../../src/authz/authorise';
import { conditionsAt, type Season } from '../../src/content/calendar';
import { describe as describeNode } from '../../src/content/dm';
import { loadWorld, type WorldT } from '../../src/content/world';
import { GAME_HOUR_MS, packCapacity } from '../../src/mission/route/machine';
import type { RouteMissionService } from '../../src/mission/route/service';
import type { ToolCallT } from '../../src/protocol/agentTools';
import type { StashService } from '../../src/stash/stash';

/** Shared test fixtures: the sample Hollow, a clear season, and a canned oracle over the real engine. */
export const world: WorldT = (() => {
  const r = loadWorld(JSON.parse(readFileSync(new URL('../../content/hollow.sample.json', import.meta.url), 'utf8')));
  if (!r.ok) throw new Error(r.errors.join('\n'));
  return r.world;
})();
export const season: Season = { start: Date.UTC(2026, 9, 6), seed: 'season-1-seed', solarStormChance: 0 };
export const MINE = 'msn_jacerun0001';
export const THEIRS = 'msn_otherrun001';
export const PLAYER = 'player_aaron';
export const FULL = { survivability: 2, firepower: 2, charisma: 2, resistance: 2, utility: 2 };

const listing = (id: string, price: number) => ({
  listing_id: id, intel_class: 'route_access', claim_count: 1, price,
  passport: { age_hours: 1, stages_since: 0, first_hand: true, own_run_match: 'match', buyer_hits: 0, buyer_misses: 0, corroboration: 0, seller_accuracy: 1, bond: 0 },
});
const obs = (id: string, intel_class: string, hazard_code: string) => ({ observation_id: id, claim: { intel_class, hazard_code, severity: 'high' }, attested: true });

/** A canned oracle over the real route engine and stash. The real handlers are NOR-316; the gate does not care. */
export function oracle(svc: RouteMissionService, stash: StashService, now: () => number) {
  return (call: ToolCallT): unknown => {
    switch (call.tool) {
      case 'list_intel': return { listings: [listing('lst_cheap0001', 20), listing('lst_pricey001', 90)] };
      case 'buy_intel': return { packet: { packet_id: 'pkt_q8w2e4r6', season_id: 'ssn_s01hollow', first_hand: true, observed_at_s: 1, stages_since: 0, claims: [{ kind: 'observation', node_id: 'node_shaft_seven', time_of_day: 'day', weather: 'clear', claim: { intel_class: 'route_access', hazard_code: 'unstable_lift', severity: 'high' } }] }, spent: 20, spend_remaining: 80 };
      case 'set_loadout': return { budget: 10, used: Object.values(call.args.allocation).reduce((a, b) => a + b, 0) };
      case 'list_stash': {
        const items = stash.get(PLAYER).items;
        return { items: Object.entries(items).map(([item_id, qty]) => ({ item_id, qty })), units: Object.values(items).reduce((a, b) => a + b, 0), cap: 100 };
      }
      case 'craft': {
        stash.craft(PLAYER, call.args.mission_id, call.args.recipe_id, call.args.count);
        return { crafted: call.args.count, crafts_left: 4 - (stash.get(PLAYER).crafts[call.args.mission_id] ?? 0) };
      }
      case 'set_kit': return { kit_units: call.args.kit.reduce((a, k) => a + k.count, 0), pack_capacity: packCapacity(FULL) };
      case 'set_departure': return { depart_at_s: 0 };
      case 'look': {
        const s = svc.get(call.args.mission_id);
        const c = conditionsAt(season, now());
        return {
          node_id: s.node, oracle_text: describeNode(world, s.node!, c).text, time_of_day: c.time_of_day, weather: c.weather,
          branches: svc.exits(call.args.mission_id).map((b) => ({ branch_id: b.branch_id, kind: b.kind, to: b.to, risk: b.risk, travel_hours: b.travel_ms / GAME_HOUR_MS })),
        };
      }
      case 'query_environment': return { observations: [obs('obs_a1b2c3d4', 'environment', 'sandstorm')], queries_remaining: 9 };
      case 'recommend_branch': return { recorded: true };
      case 'choose_branch': {
        const s = svc.decide(call.args.mission_id, call.args.branch_id, { kind: 'player_approval', approval_id: call.args.approval_id });
        return { next_phase: phaseOf(s) };
      }
      case 'query_public_lore': return { topic_id: call.args.topic_id, oracle_text: 'Public record.', related: [] };
      case 'raise_uncertainty': return { parked: true };
      case 'draft_intel_listing': return { draft_id: 'dft_abcd1234', requires_player_approval: true };
    }
  };
}

