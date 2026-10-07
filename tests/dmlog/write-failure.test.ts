import { closeSync, fsyncSync, mkdtempSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { DmRecord } from '../../src/authz/gate';
import type { Session } from '../../src/authz/session';
import { DmLog } from '../../src/dmlog/dmlog';
import { PROTOCOL, type ToolCallT } from '../../src/protocol/agentTools';

// The real thing, unless a test makes a write, an fsync or a close fail; and as on Windows, a handle opened to append cannot truncate.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const { appendCannotTruncate } = await import('../helpers/fs');
  return { ...appendCannotTruncate(actual), writeFileSync: vi.fn(actual.writeFileSync), fsyncSync: vi.fn(actual.fsyncSync), closeSync: vi.fn(actual.closeSync) };
});

const KEY = 'player-pseudonym-key';
const session: Session = { session_id: 'ses_jace', player_id: 'player_aaron', agent_id: 'agt_jacecalder', clearance: 0, missions: new Map(), calls: new Map() };
const tmpFile = () => join(mkdtempSync(join(tmpdir(), 'allogaia-dmlog-')), 'dm.jsonl');
const fail = (code: string, what: string) => Object.assign(new Error(`${code}: ${what}`), { code });

let n = 0;
/** A refused lore query: any call will do, so long as each is its own. */
function lore(): DmRecord {
  const call: ToolCallT = { protocol: PROTOCOL, call_id: `call_${String(++n).padStart(8, '0')}`, tool: 'query_public_lore', args: { topic_id: 'lore_valcorecourt' } };
  return { session, call, response: { protocol: PROTOCOL, call_id: call.call_id, tool: call.tool, ok: false, error: 'wrong_phase' }, window: 'pre_departure:0', checkpoint: 0, context: null, at: 0 };
}

describe('a write that fails', () => {
  it('partway leaves a torn tail, which the next record cuts off, as after a load', () => {
    const file = tmpFile();
    const log = new DmLog({ file, playerKey: KEY });
    log.record(lore());
    const before = readFileSync(file);
    vi.mocked(writeFileSync).mockImplementationOnce((fd, data) => {
      writeSync(fd as number, String(data).slice(0, 40)); // the disk fills partway through the line
      throw fail('ENOSPC', 'no space left on device, write');
    });
    expect(() => log.record(lore())).toThrow(/ENOSPC/);
    expect(readFileSync(file).length).toBe(before.length + 40);
    expect(log.all()).toHaveLength(1);
    expect(log.check()).toMatchObject({ ok: true, length: 1 }); // a torn write it knows of
    log.record(lore());
    expect(log.all()).toMatchObject([{ seq: 1 }, { seq: 2 }]);
    expect(readFileSync(file).subarray(0, before.length)).toEqual(before);
    expect(log.check()).toMatchObject({ ok: true, length: 2 });
    expect(new DmLog({ file, playerKey: KEY }).head()).toBe(log.head());
  });

  it('after its whole line landed, so the entry may or may not be durable, refuses to record again and says why', () => {
    const file = tmpFile();
    const log = new DmLog({ file, playerKey: KEY });
    log.record(lore());
    vi.mocked(fsyncSync).mockImplementationOnce(() => {
      throw fail('EIO', 'i/o error, fsync');
    });
    expect(() => log.record(lore())).toThrow(/EIO/);
    const landed = readFileSync(file, 'utf8');
    expect(landed.trimEnd().split('\n')).toHaveLength(2);
    expect(log.all()).toHaveLength(1);
    let refusal = '';
    try {
      log.record(lore());
    } catch (err) {
      refusal = (err as Error).message;
    }
    expect(refusal).toMatch(/earlier write failed \(EIO: i\/o error, fsync\)/);
    expect(refusal).toMatch(/reload the log/);
    expect(refusal).not.toMatch(/another writer/);
    expect(readFileSync(file, 'utf8')).toBe(landed); // nothing more written
    const reloaded = new DmLog({ file, playerKey: KEY });
    expect(reloaded.all()).toHaveLength(2);
    reloaded.record(lore());
    expect(reloaded.check()).toMatchObject({ ok: true, length: 3 });
  });

  it('reports the first failure, not a close that fails after it', () => {
    const file = tmpFile();
    const log = new DmLog({ file, playerKey: KEY });
    log.record(lore());
    const close = vi.mocked(closeSync).getMockImplementation()!;
    vi.mocked(fsyncSync).mockImplementationOnce(() => {
      throw fail('EIO', 'i/o error, fsync');
    });
    vi.mocked(closeSync).mockImplementationOnce((fd) => {
      close(fd);
      throw fail('EBADF', 'bad file descriptor, close');
    });
    expect(() => log.record(lore())).toThrow(/EIO/);
    expect(() => log.record(lore())).toThrow(/earlier write failed \(EIO/);
  });
});
