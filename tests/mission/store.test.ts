import { spawn } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'rolldown';
import { describe, expect, it } from 'vitest';
import type { MissionError } from '../../src/mission/errors';
import { RouteEvent, type NewRouteEvent, type RouteEventT } from '../../src/mission/route/events';
import { RouteMissionService } from '../../src/mission/route/service';
import { FileEventStore } from '../../src/mission/store';
import { fileURLToPath } from 'node:url';
import { HOLLOW, loadHollow, MINE, request, season } from './fixtures';

const world = loadHollow();

const H = 60 * 60 * 1000;
const T0 = season.start + 30 * 60 * 1000;
const approve = (n: number) => ({ kind: 'player_approval', approval_id: `apr_crash${String(n).padStart(4, '0')}` }) as const;

const tmp = () => mkdtempSync(join(tmpdir(), 'allogaia-missions-'));
const fileStore = (dir: string) => new FileEventStore<RouteEventT, NewRouteEvent>(dir, RouteEvent);
const service = (dir: string, t: number) => {
  const clock = { t };
  return { clock, svc: new RouteMissionService({ store: fileStore(dir), world, season, now: () => clock.t, secret: 'test-secret' }) };
};

describe('FileEventStore', () => {
  it('drops a torn final write and keeps going', () => {
    const dir = tmp();
    service(dir, T0).svc.commission(request(MINE)); // commissioned, arrived, checkpoint_opened
    const file = join(dir, `${MINE}.jsonl`);
    const before = readFileSync(file, 'utf8');
    appendFileSync(file, '{"seq":4,"mission_id":"msn_crash'); // crash mid-write

    const restarted = service(dir, T0 + 25 * H); // past the hold window
    expect(restarted.svc.get(MINE).seq).toBe(3);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(restarted.svc.tick()[0]!.outcome!.reason).toBe('withdrew'); // the missed check-in
  });

  it('throws on corruption that is not a torn final write', () => {
    const dir = tmp();
    service(dir, T0).svc.commission(request(MINE));
    const file = join(dir, `${MINE}.jsonl`);
    const [first, second, third] = readFileSync(file, 'utf8').split('\n');
    writeFileSync(file, `${first}\n${second!.replace('"node":"node_drift_market"', '"node":"node_red_sand_sea"')}\n${third}\n`);
    expect(() => service(dir, T0).svc.get(MINE)).toThrow(/not allowed/);
  });

  it('rejects a stale writer', () => {
    const dir = tmp();
    service(dir, T0).svc.commission(request(MINE));
    try {
      fileStore(dir).append(MINE, 1, []);
    } catch (e) {
      expect((e as MissionError).code).toBe('conflict');
      return;
    }
    throw new Error('expected a conflict');
  });

  it('refuses a stream id that could escape the directory', () => {
    expect(() => fileStore(tmp()).read('../../etc/passwd')).toThrow(/bad stream id/);
  });
});

describe('crash resilience', () => {
  it('a route mission survives SIGKILL and resumes from its log', async () => {
    const dir = tmp();
    const runner = join(dir, 'runner.mjs');
    await build({
      input: new URL('./crash-runner.ts', import.meta.url).pathname,
      platform: 'node',
      output: { file: runner, format: 'esm' },
      logLevel: 'silent',
    });

    const child = spawn(process.execPath, [runner, dir, String(T0), fileURLToPath(HOLLOW)], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise<void>((resolve, reject) => {
      child.stdout.on('data', (b: Buffer) => b.toString().includes('READY') && resolve());
      child.on('exit', (c) => reject(new Error(`runner exited early (${c})`)));
    });
    child.kill('SIGKILL');
    await new Promise((r) => child.once('exit', r));

    // Restart: a fresh process-equivalent with no memory, same log.
    const { clock, svc } = service(dir, T0);
    expect(svc.get(MINE)).toMatchObject({ status: 'travelling', travelling_to: 'node_red_sand_sea' });
    for (let n = 1; svc.get(MINE).status !== 'resolved' && n < 20; n++) {
      const s = svc.get(MINE);
      if (s.status === 'at_checkpoint') svc.decide(MINE, s.checkpoint!.branches.find((b) => b.kind === 'continue')!.branch_id, approve(n));
      else {
        clock.t = s.arrive_at ?? clock.t;
        svc.tick();
      }
    }
    expect(svc.get(MINE).outcome!.reason).toBe('objective_reached');
  }, 20_000);
});
