import { spawn } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'rolldown';
import { describe, expect, it } from 'vitest';
import type { MissionError } from '../../src/mission/machine';
import { MissionService } from '../../src/mission/service';
import { FileEventStore } from '../../src/mission/store';

const H = 60 * 60 * 1000;
const T0 = Date.UTC(2026, 9, 5);
const M = 'msn_crashtest01';
const approve = { kind: 'player_approval', approval_id: 'apr_9z8y7x6w' } as const;

const tmp = () => mkdtempSync(join(tmpdir(), 'allogaia-missions-'));
const service = (dir: string, t: number) => {
  const clock = { t };
  return { clock, svc: new MissionService({ store: new FileEventStore(dir), now: () => clock.t, secret: 'test-secret' }) };
};

describe('FileEventStore', () => {
  it('drops a torn final write and keeps going', () => {
    const dir = tmp();
    const { svc } = service(dir, T0);
    svc.commission({ mission_id: M, season_id: 'ssn_s01hollow', stake: 50 });
    const file = join(dir, `${M}.jsonl`);
    const before = readFileSync(file, 'utf8');
    appendFileSync(file, '{"seq":3,"mission_id":"msn_crash'); // crash mid-write

    const restarted = service(dir, T0 + 3 * H);
    expect(restarted.svc.get(M).seq).toBe(2);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(restarted.svc.tick()[0]!.status).toBe('decision_pending');
  });

  it('throws on corruption that is not a torn final write', () => {
    const dir = tmp();
    service(dir, T0).svc.commission({ mission_id: M, season_id: 'ssn_s01hollow', stake: 50 });
    const file = join(dir, `${M}.jsonl`);
    const [first, second] = readFileSync(file, 'utf8').split('\n');
    writeFileSync(file, `${first}\n${second!.replace('"leg":1', '"leg":2')}\n`);
    expect(() => service(dir, T0).svc.get(M)).toThrow(/invalid_event|not allowed/);
  });

  it('rejects a stale writer', () => {
    const dir = tmp();
    service(dir, T0).svc.commission({ mission_id: M, season_id: 'ssn_s01hollow', stake: 50 });
    const store = new FileEventStore(dir);
    try {
      store.append(M, 1, []);
    } catch (e) {
      expect((e as MissionError).code).toBe('conflict');
      return;
    }
    throw new Error('expected a conflict');
  });
});

describe('crash resilience', () => {
  it('a mission survives SIGKILL and resumes from its log', async () => {
    const dir = tmp();
    const runner = join(dir, 'runner.mjs');
    await build({
      input: new URL('./crash-runner.ts', import.meta.url).pathname,
      platform: 'node',
      output: { file: runner, format: 'esm' },
      logLevel: 'silent',
    });

    const child = spawn(process.execPath, [runner, dir, String(T0)], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise<void>((resolve, reject) => {
      child.stdout.on('data', (b: Buffer) => b.toString().includes('READY') && resolve());
      child.on('exit', (c) => reject(new Error(`runner exited early (${c})`)));
    });
    child.kill('SIGKILL');
    await new Promise((r) => child.once('exit', r));

    // Restart: a fresh process-equivalent with no memory, same log, 2 hours later.
    const { clock, svc } = service(dir, T0 + 5 * H);
    expect(svc.get(M)).toMatchObject({ status: 'deployed', leg: 2, decisions: [{ point: 'approach', option: 'balanced' }] });

    for (const point of ['engage', 'extract'] as const) {
      clock.t += 3 * H;
      svc.tick();
      svc.decide(M, { point, option: 'cautious', authority: approve });
    }
    expect(svc.get(M).status).toBe('resolved');
  }, 20_000);
});
