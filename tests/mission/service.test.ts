import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fold, MissionError } from '../../src/mission/machine';
import { MissionService, type MissionConfig } from '../../src/mission/service';
import { MemoryEventStore } from '../../src/mission/store';

const H = 60 * 60 * 1000;
const T0 = Date.UTC(2026, 9, 5);
const M = 'msn_hollow0001';
const approve = { kind: 'player_approval', approval_id: 'apr_9z8y7x6w' } as const;

function setup(config: Partial<MissionConfig> = {}) {
  const clock = { t: T0 };
  const store = new MemoryEventStore();
  const seen: string[] = [];
  const svc = new MissionService({ store, now: () => clock.t, secret: 'test-secret', config, onEvent: (e) => seen.push(e.type) });
  return { clock, store, svc, seen };
}

describe('mission lifecycle', () => {
  it('runs commission -> 3 legs and decisions -> resolved, with the seed matching its commit', () => {
    const { clock, svc, seen } = setup();
    expect(svc.commission({ mission_id: M, season_id: 'ssn_s01hollow', stake: 50 }).status).toBe('deployed');

    for (const point of ['approach', 'engage', 'extract'] as const) {
      clock.t += 3 * H;
      const parked = svc.tick()[0]!;
      expect(parked).toMatchObject({ status: 'decision_pending', pending_point: point });
      clock.t += H / 2;
      svc.decide(M, { point, option: 'balanced', authority: approve });
    }

    const s = svc.get(M);
    expect(s.status).toBe('resolved');
    expect(createHash('sha256').update(s.outcome!.seed).digest('hex')).toBe(s.seed_commit);
    expect(seen.filter((t) => t === 'decision_requested')).toHaveLength(3);
  });

  it('parks at a decision point and does nothing until the player answers', () => {
    const { clock, svc } = setup();
    svc.commission({ mission_id: M, season_id: 'ssn_s01hollow', stake: 50 });
    clock.t += 3 * H;
    const parked = svc.tick()[0]!;
    clock.t += 23 * H;
    expect(svc.tick()[0]).toEqual(parked);
  });

  it('a missed check-in with no default withdraws (never a riskier option)', () => {
    const { clock, svc } = setup();
    svc.commission({ mission_id: M, season_id: 'ssn_s01hollow', stake: 50 });
    clock.t += 3 * H + 24 * H;
    const s = svc.tick()[0]!;
    expect(s.decisions).toEqual([{ point: 'approach', option: 'withdraw', authority: { kind: 'hold_expired' }, at: T0 + 27 * H }]);
    expect(s.status).toBe('resolved');
    expect(['partial_success', 'failure']).toContain(s.outcome!.tier);
  });

  it('a missed check-in with a pre-authorised default takes the Low-risk option and carries on', () => {
    const { clock, svc } = setup();
    svc.commission({ mission_id: M, season_id: 'ssn_s01hollow', stake: 50, default_rule: { rule_id: 'rule_lowrisk01', option: 'cautious' } });
    clock.t += 27 * H;
    const s = svc.tick()[0]!;
    expect(s.decisions[0]).toMatchObject({ option: 'cautious', authority: { kind: 'pre_authorised_default', rule_id: 'rule_lowrisk01' } });
    expect(s).toMatchObject({ status: 'deployed', leg: 2 });
  });

  it('resolution waits for the minimum duration', () => {
    const { clock, svc } = setup({ legMs: H, minDurationMs: 10 * H });
    svc.commission({ mission_id: M, season_id: 'ssn_s01hollow', stake: 50 });
    for (const point of ['approach', 'engage', 'extract'] as const) {
      clock.t += H;
      svc.tick();
      svc.decide(M, { point, option: 'cautious', authority: approve });
    }
    expect(svc.get(M)).toMatchObject({ status: 'resolving', resolve_at: T0 + 10 * H });
    clock.t = T0 + 10 * H;
    expect(svc.tick()[0]!.status).toBe('resolved');
  });

  it('the test clock scales every duration', () => {
    const { clock, svc } = setup({ timeScale: 48 });
    svc.commission({ mission_id: M, season_id: 'ssn_s01hollow', stake: 50 });
    clock.t += (3 * H) / 48;
    expect(svc.tick()[0]!.status).toBe('decision_pending');
  });
});

describe('determinism', () => {
  it('catching up after 4 days of downtime writes the same log as running live', () => {
    const live = setup();
    const late = setup();
    for (const x of [live, late]) x.svc.commission({ mission_id: M, season_id: 'ssn_s01hollow', stake: 50, default_rule: { rule_id: 'rule_lowrisk01', option: 'cautious' } });

    for (let i = 0; i < 96 * 4; i++) {
      live.clock.t += H / 4;
      live.svc.tick();
    }
    late.clock.t = live.clock.t;
    late.svc.tick();

    expect(late.store.read(M)).toEqual(live.store.read(M));
    expect(late.svc.get(M).status).toBe('resolved');
  });
});

describe('guards', () => {
  function atApproach() {
    const x = setup({});
    x.svc.commission({ mission_id: M, season_id: 'ssn_s01hollow', stake: 50, default_rule: { rule_id: 'rule_lowrisk01', option: 'cautious' } });
    x.clock.t += 3 * H;
    x.svc.tick();
    return x;
  }
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return (e as MissionError).code;
    }
    return 'no error';
  };

  it('rejects a decision for the wrong point', () => {
    const { svc } = atApproach();
    expect(code(() => svc.decide(M, { point: 'engage', option: 'cautious', authority: approve }))).toBe('wrong_phase');
  });

  it('rejects deciding the same point twice', () => {
    const { svc } = atApproach();
    svc.decide(M, { point: 'approach', option: 'cautious', authority: approve });
    expect(code(() => svc.decide(M, { point: 'approach', option: 'committed', authority: approve }))).toBe('wrong_phase');
  });

  it('a default rule cannot be used for a riskier option, and hold_expired is system-only', () => {
    const { svc } = atApproach();
    const rule = { kind: 'pre_authorised_default', rule_id: 'rule_lowrisk01' } as const;
    expect(code(() => svc.decide(M, { point: 'approach', option: 'committed', authority: rule }))).toBe('approval_required');
    expect(code(() => svc.decide(M, { point: 'approach', option: 'withdraw', authority: { kind: 'hold_expired' } }))).toBe('approval_required');
    expect(svc.decide(M, { point: 'approach', option: 'cautious', authority: rule }).leg).toBe(2);
  });

  it('a tampered log fails to fold', () => {
    const { store } = atApproach();
    const log = store.read(M);
    const forged = [...log.slice(0, 2), { ...log[2]!, type: 'mission_resolved', tier: 'critical_success', seed: 'f'.repeat(64) }];
    expect(code(() => fold(forged as never))).toBe('invalid_event');
  });
});
