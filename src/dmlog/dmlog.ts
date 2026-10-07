import { createHash, createHmac } from 'node:crypto';
import { closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { TIMES_OF_DAY, WEATHER } from '../content/calendar';
import { NodeId } from '../content/world';
import { applySuccess, commitCounters, type DmRecord } from '../authz/gate';
import { countCall, type MissionGrant } from '../authz/session';
import { acquireWriterLock, fsyncDir } from '../mission/durable';
import { ToolCall } from '../protocol/agentTools';

/**
 * DM response log (NOR-499): an append-only, hash-chained record of every
 * answer VITRUVIUS gave an agent, refusals included.
 *
 * What it is for:
 * - Evidence for the organic-versus-forged rule and seller slashing
 *   (ADR-CG-016 R3, NOR-518): "did agent X receive fact F on mission M?"
 * - The source of truth for session counters, so a restart cannot reset a
 *   spend, query or approval cap (NOR-498 follow-up).
 *
 * What it stores (privacy): the agent's call, which is typed ids and enums
 * only by construction (NOR-497); the oracle's result with `oracle_text`
 * removed; and hashes of both. The player is stored as a keyed hash
 * (`player_ref`). Deleting the key or the player-to-ref mapping
 * de-identifies a player without breaking the chain. See README.md here.
 *
 * Tamper evidence: each entry commits to the previous entry's hash. Editing,
 * removing or reordering any entry breaks every hash after it. Publishing
 * the head hash somewhere outside our control (planned: the Chronicle, later
 * on-chain) is what stops a full rewrite of the chain going unnoticed.
 */

export const GENESIS = '0'.repeat(64);
/** `error` on an entry where the oracle acted but its result broke the contract, so the agent was sent nothing. */
export const WITHHELD = 'oracle_result_withheld';
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);

export const DmEntry = z.strictObject({
  seq: z.int().min(1),
  at: z.int().min(0),
  agent_id: z.string().regex(/^agt_[a-z0-9]{8,26}$/),
  player_ref: hex64,
  session_id: z.string().max(64),
  mission_id: z.string().nullable(),
  /** Phase window the call was made in, e.g. `checkpoint:2`, `pre_departure:0`. */
  phase: z.string().max(40),
  /** Which checkpoint of the run (0 before the first). */
  checkpoint: z.int().min(0),
  /** Where the run was and under which conditions, when at a checkpoint (seasonal spec §7). */
  context: z.strictObject({ node_id: NodeId, time_of_day: z.enum(TIMES_OF_DAY), weather: z.enum(WEATHER) }).nullable(),
  call: ToolCall,
  ok: z.boolean(),
  error: z.string().nullable(),
  /** The oracle's result, minus `oracle_text`. Typed data only. */
  result: z.unknown().nullable(),
  request_hash: hex64,
  response_hash: hex64,
  prev_hash: hex64,
  hash: hex64,
});
export type DmEntryT = z.infer<typeof DmEntry>;

export type Verification = { ok: true; length: number; head: string } | { ok: false; broken_at: number; reason: string };

/** Canonical JSON: keys sorted at every level, so the same data always hashes the same. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export function entryHash(e: Omit<DmEntryT, 'hash'>): string {
  return sha256(canonical(e));
}

function redact(result: unknown): unknown {
  if (!result || typeof result !== 'object') return result ?? null;
  const { oracle_text: _dropped, ...rest } = result as Record<string, unknown>;
  return rest;
}

export function verify(entries: readonly DmEntryT[]): Verification {
  let prev = GENESIS;
  for (const [i, e] of entries.entries()) {
    if (e.seq !== i + 1) return { ok: false, broken_at: i + 1, reason: 'sequence gap' };
    if (e.prev_hash !== prev) return { ok: false, broken_at: e.seq, reason: 'prev_hash does not match' };
    const { hash, ...body } = e;
    if (entryHash(body) !== hash) return { ok: false, broken_at: e.seq, reason: 'entry hash does not match its contents' };
    prev = hash;
  }
  return { ok: true, length: entries.length, head: prev };
}

/** A fact, optionally pinned to where and when it was given. */
export type FactQuery = ({ observation_id: string } | { intel_class: string; hazard_code: string; severity?: string }) & {
  node_id?: string;
  time_of_day?: string;
  weather?: string;
};

export interface DmLogOptions {
  /**
   * JSON Lines file, written by one process at a time (`<file>.lock`): processes on one host in one
   * pid namespace (see `acquireWriterLock`), so never two writers across containers or hosts sharing it.
   * Omit for an in-memory log (tests).
   */
  file?: string;
  /** Key for pseudonymising player ids. Keep it out of the log's storage. */
  playerKey: string;
}

export class DmLog {
  private entries: DmEntryT[] = [];
  /** Bytes of the file this instance has loaded or written: whole lines only. */
  private bytes = 0;
  /** A torn final line, found on load or left by a failed write, left in place until `record` cuts it off. */
  private torn = 0;
  /** Why `record` refuses: a failed write may have left a whole line, so what the file should hold is unknown. */
  private halted: string | null = null;

  constructor(private readonly opts: DmLogOptions) {
    if (opts.file && existsSync(opts.file)) this.entries = this.load(opts.file);
  }

  /** Chain head: publish this outside our control to make a full rewrite detectable. */
  head(): string {
    return this.entries.at(-1)?.hash ?? GENESIS;
  }

  all(): readonly DmEntryT[] {
    return this.entries;
  }

  playerRef(playerId: string): string {
    return createHmac('sha256', this.opts.playerKey).update(playerId).digest('hex');
  }

  record(e: DmRecord): DmEntryT {
    const body: Omit<DmEntryT, 'hash'> = {
      seq: this.entries.length + 1,
      at: e.at,
      agent_id: e.session.agent_id,
      player_ref: this.playerRef(e.session.player_id),
      session_id: e.session.session_id,
      mission_id: 'mission_id' in e.call.args ? e.call.args.mission_id : null,
      phase: e.window,
      checkpoint: e.checkpoint,
      context: e.context,
      call: e.call,
      ok: e.response?.ok ?? false,
      error: e.response === null ? WITHHELD : e.response.ok ? null : e.response.error,
      result: e.response?.ok ? redact(e.response.result) : null,
      request_hash: sha256(canonical(e.call)),
      response_hash: sha256(canonical(e.response)),
      prev_hash: this.head(),
    };
    const entry = DmEntry.parse({ ...body, hash: entryHash(body) });
    const line = `${JSON.stringify(entry)}\n`;
    if (this.opts.file) this.append(this.opts.file, line);
    // Together, once the line is on disk: the fork check in `append` holds only while `bytes` covers exactly `entries`.
    this.bytes += Buffer.byteLength(line);
    this.entries.push(entry);
    return entry;
  }

  /**
   * Writes one line, under the single-writer lock. The file must hold exactly what this
   * instance loaded or wrote (plus the torn tail it knows of, cut off here first); anything
   * else means another writer has extended the chain, so writing would fork it.
   * Every step that can fail comes before the write, bar the write itself, its fsync and the
   * close: if one of those throws, `failedWrite` works out what reached the file.
   */
  private append(file: string, line: string): void {
    if (this.halted) throw new Error(this.halted);
    acquireWriterLock(`${file}.lock`);
    if (this.torn > 0) this.cutTorn(file);
    const fd = openSync(file, 'a');
    let writing = false;
    let failure: { err: unknown } | null = null;
    try {
      const size = fstatSync(fd).size;
      if (size !== this.bytes) throw new Error(`DM response log ${file} is ${size} bytes, expected ${this.bytes}: another writer has used it, so nothing was written`);
      // The file's first line: its directory entry must survive a power loss too. Synced before the
      // write, so if that fails nothing is written and the next record, still on an empty file, tries again.
      if (this.bytes === 0) fsyncDir(dirname(file));
      writing = true;
      writeFileSync(fd, line); // all of it or a throw: a short write must not pass for a whole line
      fsyncSync(fd);
    } catch (err) {
      failure = { err };
    }
    try {
      closeSync(fd);
    } catch (err) {
      failure ??= { err }; // a failed close must not hide the error before it
    }
    if (failure) {
      if (writing) this.failedWrite(file, failure.err);
      throw failure.err;
    }
  }

  /**
   * Cuts off the torn tail, through a handle that may truncate (on Windows, one opened to append
   * may not), while it is still just that: the same length, with no line end in it. Same length
   * is not enough: another writer's line can be exactly as long. Anything else was written
   * since, and is left in place for `append` to refuse.
   */
  private cutTorn(file: string): void {
    let fd: number;
    try {
      fd = openSync(file, 'r+');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      this.torn = 0; // gone, tail and all: `append` recreates the file and its size check decides
      return;
    }
    try {
      const size = fstatSync(fd).size;
      if (size === this.bytes + this.torn && stillTorn(fd, this.bytes, this.torn)) ftruncateSync(fd, this.bytes);
      else if (size !== this.bytes) return; // neither the torn tail nor gone: kept, so `append` refuses
    } finally {
      closeSync(fd);
    }
    this.torn = 0;
  }

  /**
   * After the write, its fsync or the close threw. Part of a line in the file is a torn tail, cut
   * off by the next record as after a load. A whole line may or may not be durable, so this
   * instance can no longer say what the file should hold: it records nothing more, and says why.
   */
  private failedWrite(file: string, err: unknown): void {
    let tail: Buffer | null = null;
    try {
      tail = readFrom(file, this.bytes);
    } catch {
      // Unreadable: no telling what landed.
    }
    if (tail && !tail.includes(0x0a)) this.torn = tail.length;
    else this.halted = `DM response log ${file}: an earlier write failed (${(err as Error).message}) after its line may have reached the file, so this log cannot tell whether that entry is durable and records nothing more; reload the log`;
  }

  /**
   * Re-reads the file and verifies the whole chain, and that the file still
   * holds exactly what this process wrote (a cut or extended chain can verify
   * on its own). Reports problems; never throws. The scheduled check (pairs with NOR-315).
   */
  check(): Verification {
    if (!this.opts.file) return verify(this.entries);
    let buf: Buffer;
    try {
      buf = readFileSync(this.opts.file);
    } catch (err) {
      return { ok: false, broken_at: 0, reason: `log unreadable: ${(err as Error).message}` };
    }
    const whole = buf.lastIndexOf(0x0a) + 1;
    const lines = buf.subarray(0, whole).toString('utf8').split('\n').filter((l) => l.length > 0);
    const entries: DmEntryT[] = [];
    for (const [i, line] of lines.entries()) {
      const e = parseLine(line);
      if (!e) return { ok: false, broken_at: i + 1, reason: 'not a valid log entry' };
      entries.push(e);
    }
    const v = verify(entries);
    if (!v.ok) return v;
    for (let i = 0; i < Math.max(entries.length, this.entries.length); i++) {
      if (entries[i]?.hash !== this.entries[i]?.hash) return { ok: false, broken_at: i + 1, reason: 'file differs from the entries written' };
    }
    // A partial final line is a write that never completed, not an entry, but only the torn tail this
    // instance knows of and has yet to cut off passes: any other was written, or grown, since.
    if (whole < buf.length && (whole !== this.bytes || buf.length !== this.bytes + this.torn)) {
      return { ok: false, broken_at: entries.length + 1, reason: 'unterminated final line that is not the torn write this log found' };
    }
    return v;
  }

  /**
   * "Did agent X receive fact F on mission M?" Returns the entries that
   * delivered it: the evidence. Only oracle-attested observations count;
   * intel bought from another player is testimony, not a fact from the oracle.
   */
  received(agentId: string, missionId: string, fact: FactQuery): DmEntryT[] {
    return this.entries.filter(
      (e) =>
        e.ok &&
        e.agent_id === agentId &&
        e.mission_id === missionId &&
        (fact.node_id === undefined || e.context?.node_id === fact.node_id) &&
        (fact.time_of_day === undefined || e.context?.time_of_day === fact.time_of_day) &&
        (fact.weather === undefined || e.context?.weather === fact.weather) &&
        observationsOf(e.result).some((o) =>
          'observation_id' in fact
            ? o.observation_id === fact.observation_id
            : o.claim.intel_class === fact.intel_class &&
              o.claim.hazard_code === fact.hazard_code &&
              (fact.severity === undefined || o.claim.severity === fact.severity),
        ),
    );
  }

  /**
   * Rebuilds a mission grant's counters and issued ids from the log, so a
   * restarted server enforces the same caps. Every logged call counts against
   * the rate limit; successful ones also restore spend, crafts, issued ids and
   * spent approvals. Approvals themselves are issued by the player and can be
   * loaded back before or after this.
   */
  rebuildGrant(sessionId: string, missionId: string, fresh: MissionGrant): MissionGrant {
    for (const e of this.entries) {
      if (e.session_id !== sessionId || e.mission_id !== missionId) continue;
      countCall(fresh.calls, e.phase);
      if (e.ok) applySuccess(e.call, e.result, fresh, e.checkpoint, e.context);
      else if (e.error === WITHHELD) commitCounters(e.call, fresh, e.checkpoint);
    }
    return fresh;
  }

  /** Reads and verifies the chain. Writes nothing: a torn final line is ignored here and cut off by the next `record`. */
  private load(file: string): DmEntryT[] {
    const buf = readFileSync(file);
    // A torn final write from a crash: it was never acknowledged, so it is not an entry.
    this.bytes = buf.lastIndexOf(0x0a) + 1;
    this.torn = buf.length - this.bytes;
    const entries = this.parse(buf.subarray(0, this.bytes).toString('utf8'));
    const v = verify(entries);
    if (!v.ok) throw new Error(`DM response log failed verification at entry ${v.broken_at}: ${v.reason}`);
    return entries;
  }

  private parse(text: string): DmEntryT[] {
    return text
      .split('\n')
      .filter((l) => l.length > 0)
      .map((l) => DmEntry.parse(JSON.parse(l)));
  }
}

/** The file's bytes from `at` on. */
function readFrom(file: string, at: number): Buffer {
  const fd = openSync(file, 'r');
  try {
    const tail = Buffer.alloc(Math.max(0, fstatSync(fd).size - at));
    return tail.subarray(0, readSync(fd, tail, 0, tail.length, at));
  } finally {
    closeSync(fd);
  }
}

/** Whether the `length` bytes at `at` are still part of one unfinished line, not lines another writer has since added. */
function stillTorn(fd: number, at: number, length: number): boolean {
  const tail = Buffer.alloc(length);
  return readSync(fd, tail, 0, length, at) === length && !tail.includes(0x0a);
}

function parseLine(line: string): DmEntryT | null {
  try {
    return DmEntry.parse(JSON.parse(line));
  } catch {
    return null;
  }
}

function observationsOf(result: unknown): { observation_id: string; claim: { intel_class: string; hazard_code: string; severity: string } }[] {
  const obs = (result as { observations?: unknown } | null)?.observations;
  return Array.isArray(obs) ? obs : [];
}

/**
 * Scheduled verification (NOR-499; pairs with the lore-integrity monitor,
 * NOR-315). Re-reads the file and verifies the whole chain on an interval.
 * Returns a stop function.
 */
export function scheduleChainCheck(log: DmLog, everyMs: number, onBroken: (v: Extract<Verification, { ok: false }>) => void): () => void {
  const timer = setInterval(() => {
    const v = log.check();
    if (!v.ok) onBroken(v);
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
