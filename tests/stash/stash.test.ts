import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadWorld, type WorldT } from '../../src/content/world';
import type { MissionError } from '../../src/mission/errors';
import { FileEventStore, MemoryEventStore } from '../../src/mission/store';
import { CRAFTS_PER_PREP, STASH_CAP, STASH_KEY, StashEvent, StashService, type NewStashEvent, type StashEventT } from '../../src/stash/stash';

const world: WorldT = (() => {
  const r = loadWorld(JSON.parse(readFileSync(new URL('../../content/hollow.sample.json', import.meta.url), 'utf8')));
  if (!r.ok) throw new Error(r.errors.join('\n'));
  return r.world;
})();
const P = 'player_aaron';
const PREP = 'msn_prep000001';

function setup(store: MemoryEventStore<StashEventT, NewStashEvent> | FileEventStore<StashEventT, NewStashEvent> = new MemoryEventStore(StashEvent)) {
  const svc = new StashService({ store, world, now: () => 1_000 });
  return { svc, store };
}
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as MissionError).code;
  }
  return 'no error';
};

describe('stash', () => {
  it('crafting spends the recipe cost and adds the counter', () => {
    const { svc } = setup();
    svc.settle(P, 'msn_run0000001', { mat_scrap_alloy: 7, mat_deepcore_ore: 2 });
    const s = svc.craft(P, PREP, 'rcp_lift_brace', 2); // 3 scrap + 1 ore each
    expect(s.items).toEqual({ mat_scrap_alloy: 1, rcp_lift_brace: 2 });
  });

  it('refuses a craft the stash cannot pay for, and writes nothing', () => {
    const { svc, store } = setup();
    svc.settle(P, 'msn_run0000001', { mat_sand_glass: 2 });
    expect(code(() => svc.craft(P, PREP, 'rcp_thermal_liner', 1))).toBe('insufficient_materials');
    expect(store.read(P)).toHaveLength(1);
  });

  it(`caps crafting at ${CRAFTS_PER_PREP} per mission prep`, () => {
    const { svc } = setup();
    svc.settle(P, 'msn_run0000001', { mat_court_token: 20 });
    svc.craft(P, PREP, 'rcp_valcores_favour', 3);
    expect(code(() => svc.craft(P, PREP, 'rcp_valcores_favour', 2))).toBe('craft_cap');
    svc.craft(P, PREP, 'rcp_valcores_favour', 1);
    svc.craft(P, 'msn_prep000002', 'rcp_valcores_favour', 4); // a new prep, a new allowance
    expect(svc.get(P).items).toEqual({ mat_court_token: 4, rcp_valcores_favour: 8 });
  });

  it('no crafting for a mission once it has packed', () => {
    const { svc } = setup();
    svc.settle(P, 'msn_run0000001', { mat_court_token: 4, rcp_lift_brace: 1 });
    svc.pack(P, PREP, { rcp_lift_brace: 1 });
    expect(code(() => svc.craft(P, PREP, 'rcp_valcores_favour', 1))).toBe('wrong_phase');
  });

  it('packing happens once per mission: a retry gets the same kit', () => {
    const { svc, store } = setup();
    svc.settle(P, 'msn_run0000001', { rcp_lift_brace: 2 });
    expect(svc.pack(P, PREP, { rcp_lift_brace: 1 })).toEqual({ rcp_lift_brace: 1 });
    expect(svc.pack(P, PREP, { rcp_lift_brace: 2 })).toEqual({ rcp_lift_brace: 1 });
    expect(store.read(P).filter((e) => e.type === 'packed')).toHaveLength(1);
    expect(svc.get(P).items).toEqual({ rcp_lift_brace: 1 });
  });

  it(`pays out up to the ${STASH_CAP}-unit cap and records what was dropped`, () => {
    const { svc, store } = setup();
    svc.settle(P, 'msn_run0000001', { mat_scrap_alloy: 95 });
    svc.settle(P, 'msn_run0000002', { mat_void_shard: 3, mat_sand_glass: 4 });
    const last = store.read(P).at(-1) as Extract<StashEventT, { type: 'credited' }>;
    expect(last.items).toEqual({ mat_sand_glass: 4, mat_void_shard: 1 }); // sorted order, deterministic
    expect(last.dropped).toBe(2);
    svc.settle(P, 'msn_run0000002', { mat_void_shard: 3 }); // settled once only
    expect(store.read(P)).toHaveLength(2);
  });

  it('survives a restart from its file log, one stream per player', () => {
    const dir = mkdtempSync(join(tmpdir(), 'allogaia-stash-'));
    const a = setup(new FileEventStore<StashEventT, NewStashEvent>(dir, StashEvent, STASH_KEY));
    a.svc.settle(P, 'msn_run0000001', { mat_scrap_alloy: 4, mat_deepcore_ore: 1 });
    a.svc.craft(P, PREP, 'rcp_lift_brace', 1);
    const b = setup(new FileEventStore<StashEventT, NewStashEvent>(dir, StashEvent, STASH_KEY));
    expect(b.svc.get(P).items).toEqual(a.svc.get(P).items);
    expect(existsSync(join(dir, '.writer.lock'))).toBe(true);
    expect(b.store.missionIds()).toEqual([P]); // the writer's lock is not a stream
  });
});
