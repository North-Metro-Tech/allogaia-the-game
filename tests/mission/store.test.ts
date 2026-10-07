import { spawn } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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

/** A process that has already exited, so its pid is free. */
const deadPid = async () => {
  const child = spawn(process.execPath, ['-e', '']);
  await new Promise((r) => child.once('exit', r));
  return child.pid!;
};

describe('FileEventStore', () => {
  it('drops a torn final write and keeps going', () => {
    const dir = tmp();
    service(dir, T0).svc.commission(request(MINE)); // commissioned, arrived, checkpoint_opened
    const file = join(dir, `${MINE}.jsonl`);
    const before = readFileSync(file, 'utf8');
    const torn = '{"seq":4,"mission_id":"msn_crash';
    appendFileSync(file, torn); // crash mid-write

    const restarted = service(dir, T0 + 25 * H); // past the hold window
    expect(restarted.svc.get(MINE).seq).toBe(3);
    expect(readFileSync(file, 'utf8')).toBe(before + torn); // reading writes nothing
    expect(restarted.svc.tick()[0]!.outcome!.reason).toBe('withdrew'); // the missed check-in
    const after = readFileSync(file, 'utf8');
    expect(after.startsWith(before) && after.endsWith('\n')).toBe(true); // the append cut the torn tail first
    const seqs = after.slice(before.length).trimEnd().split('\n').map((l) => JSON.parse(l).seq);
    expect(seqs).toEqual(Array.from({ length: restarted.svc.get(MINE).seq - 3 }, (_, i) => i + 4));
  });

  it('reading a torn tail leaves the file untouched and takes no lock', () => {
    const dir = tmp();
    service(dir, T0).svc.commission(request(MINE));
    const copy = tmp();
    const file = join(copy, `${MINE}.jsonl`);
    copyFileSync(join(dir, `${MINE}.jsonl`), file);
    appendFileSync(file, '{"seq":4,"mission_id":"msn_crash');
    const bytes = readFileSync(file, 'utf8');
    expect(fileStore(copy).read(MINE)).toHaveLength(3);
    expect(readFileSync(file, 'utf8')).toBe(bytes);
    expect(existsSync(join(copy, '.writer.lock'))).toBe(false);
  });

  it('refuses to append while another live process holds the lock; reads still work', () => {
    const dir = tmp();
    service(dir, T0).svc.commission(request(MINE));
    const other = tmp();
    const file = join(other, `${MINE}.jsonl`);
    copyFileSync(join(dir, `${MINE}.jsonl`), file);
    writeFileSync(join(other, '.writer.lock'), String(process.ppid)); // our parent: alive, and not us
    const bytes = readFileSync(file, 'utf8');
    const store = fileStore(other);
    expect(() => store.append(MINE, 3, [])).toThrow(`held by live process ${process.ppid}`);
    expect(store.read(MINE)).toHaveLength(3);
    expect(service(other, T0).svc.get(MINE).status).toBe('at_checkpoint');
    expect(readFileSync(file, 'utf8')).toBe(bytes);
    expect(store.missionIds()).toEqual([MINE]);
  });

  it('takes over a stale lock: a dead process, or no pid at all', async () => {
    for (const holder of [String(await deadPid()), '']) {
      const dir = tmp();
      writeFileSync(join(dir, '.writer.lock'), holder);
      service(dir, T0).svc.commission(request(MINE));
      expect(readFileSync(join(dir, '.writer.lock'), 'utf8')).toBe(String(process.pid));
    }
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
