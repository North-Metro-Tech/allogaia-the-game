import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, truncateSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { acquireWriterLock, fsyncDir } from './durable';
import { MissionError } from './errors';

/** Append-only per-stream event log (one stream per mission, or per player's stash) with optimistic concurrency. Generic over the event schema. */
export interface EventStore<E extends { seq: number }, N> {
  read(missionId: string): E[];
  /** Appends after `expectedSeq`. Throws `conflict` if another writer got there first. Returns the stored events. */
  append(missionId: string, expectedSeq: number, events: N[]): E[];
  missionIds(): string[];
}

export interface Parser<E> {
  parse(raw: unknown): E;
}

function stamp<E, N>(schema: Parser<E>, expectedSeq: number, events: N[]): E[] {
  return events.map((e, i) => schema.parse({ ...e, seq: expectedSeq + i + 1 }));
}

export class MemoryEventStore<E extends { seq: number }, N> implements EventStore<E, N> {
  private logs = new Map<string, E[]>();

  constructor(private readonly schema: Parser<E>) {}

  read(missionId: string): E[] {
    return [...(this.logs.get(missionId) ?? [])];
  }

  append(missionId: string, expectedSeq: number, events: N[]): E[] {
    const log = this.logs.get(missionId) ?? [];
    if (log.length !== expectedSeq) throw new MissionError('conflict', `expected seq ${expectedSeq}, log at ${log.length}`);
    const stored = stamp(this.schema, expectedSeq, events);
    this.logs.set(missionId, [...log, ...stored]);
    return stored;
  }

  missionIds(): string[] {
    return [...this.logs.keys()];
  }
}

export interface StreamKey<E> {
  /** Stream ids allowed as file names; anything else is refused. */
  pattern: RegExp;
  /** The stream id each event carries, checked on read. */
  of: (e: E) => string;
}

const MISSION_KEY: StreamKey<{ mission_id: string }> = { pattern: /^msn_[a-z0-9]{8,26}$/, of: (e) => e.mission_id };

/**
 * One JSON Lines file per stream (mission by default). Each append is a single write followed
 * by fsync, so a crash leaves either the whole batch or a torn final line.
 * A torn final line (no trailing newline) is a write that never completed: read ignores it
 * and never writes; the next append cuts it off first. Any other bad line is corruption and throws.
 * One process writes a directory at a time: its first append takes `.writer.lock` there. That
 * holds for processes on one host in one pid namespace only (see `acquireWriterLock`): containers
 * or hosts sharing the directory must not run two writers.
 */
export class FileEventStore<E extends { seq: number }, N> implements EventStore<E, N> {
  constructor(
    private readonly dir: string,
    private readonly schema: Parser<E>,
    private readonly key: StreamKey<E> = MISSION_KEY as unknown as StreamKey<E>,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  private path(missionId: string): string {
    if (!this.key.pattern.test(missionId)) throw new MissionError('unknown_mission', 'bad stream id');
    return join(this.dir, `${missionId}.jsonl`);
  }

  read(missionId: string): E[] {
    return this.scan(missionId).events;
  }

  append(missionId: string, expectedSeq: number, events: N[]): E[] {
    acquireWriterLock(join(this.dir, '.writer.lock'));
    const { file, events: current, whole, size } = this.scan(missionId);
    if (current.length !== expectedSeq) throw new MissionError('conflict', `expected seq ${expectedSeq}, log at ${current.length}`);
    const stored = stamp(this.schema, expectedSeq, events);
    // A torn tail: the new lines must not glue onto it. Cut by path, as a handle opened to append may not truncate (Windows).
    if (size > whole) truncateSync(file, whole);
    const fd = openSync(file, 'a');
    try {
      writeFileSync(fd, stored.map((e) => `${JSON.stringify(e)}\n`).join('')); // all of it or a throw: a short write must not pass for a whole batch
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // The stream's first lines: the file's directory entry must survive too. If this throws, the
    // batch is already written and fsynced, so a retry sees it (a conflict) rather than writing it twice.
    if (whole === 0) fsyncDir(this.dir);
    return stored;
  }

  /** The stream's complete lines, the bytes they span, and the file size (-1 if there is no file). */
  private scan(missionId: string): { file: string; events: E[]; whole: number; size: number } {
    const file = this.path(missionId);
    if (!existsSync(file)) return { file, events: [], whole: 0, size: -1 };
    const buf = readFileSync(file);
    const whole = buf.lastIndexOf(0x0a) + 1;
    const events = buf
      .subarray(0, whole)
      .toString('utf8')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line, i) => {
        try {
          const e = this.schema.parse(JSON.parse(line));
          if (e.seq !== i + 1 || this.key.of(e) !== missionId) throw new Error('sequence or id mismatch');
          return e;
        } catch (err) {
          throw new MissionError('log_corrupt', `${missionId} line ${i + 1}: ${(err as Error).message}`);
        }
      });
    return { file, events, whole, size: buf.length };
  }

  missionIds(): string[] {
    return readdirSync(this.dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => f.slice(0, -'.jsonl'.length));
  }
}
