import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, truncateSync, writeSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { MissionEvent, type MissionEventT, type NewEvent } from './events';
import { MissionError } from './machine';

/** Append-only per-stream event log (one stream per mission, or per player's stash) with optimistic concurrency. Generic over the event schema. */
export interface EventStore<E extends { seq: number } = MissionEventT, N = NewEvent> {
  read(missionId: string): E[];
  /** Appends after `expectedSeq`. Throws `conflict` if another writer got there first. Returns the stored events. */
  append(missionId: string, expectedSeq: number, events: N[]): E[];
  missionIds(): string[];
}

export interface Parser<E> {
  parse(raw: unknown): E;
}

const defaultParser = MissionEvent as unknown as Parser<never>;

function stamp<E, N>(schema: Parser<E>, expectedSeq: number, events: N[]): E[] {
  return events.map((e, i) => schema.parse({ ...e, seq: expectedSeq + i + 1 }));
}

export class MemoryEventStore<E extends { seq: number } = MissionEventT, N = NewEvent> implements EventStore<E, N> {
  private logs = new Map<string, E[]>();

  constructor(private readonly schema: Parser<E> = defaultParser) {}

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
 * A torn final line (no trailing newline) is a write that never completed:
 * it is truncated away on read. Any other bad line is corruption and throws.
 */
export class FileEventStore<E extends { seq: number } = MissionEventT, N = NewEvent> implements EventStore<E, N> {
  constructor(
    private readonly dir: string,
    private readonly schema: Parser<E> = defaultParser,
    private readonly key: StreamKey<E> = MISSION_KEY as unknown as StreamKey<E>,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  private path(missionId: string): string {
    if (!this.key.pattern.test(missionId)) throw new MissionError('unknown_mission', 'bad stream id');
    return join(this.dir, `${missionId}.jsonl`);
  }

  read(missionId: string): E[] {
    const file = this.path(missionId);
    if (!existsSync(file)) return [];
    let text = readFileSync(file, 'utf8');
    if (text.length > 0 && !text.endsWith('\n')) {
      const keep = text.lastIndexOf('\n') + 1;
      truncateSync(file, Buffer.byteLength(text.slice(0, keep)));
      text = text.slice(0, keep);
    }
    return text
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
  }

  append(missionId: string, expectedSeq: number, events: N[]): E[] {
    const current = this.read(missionId).length;
    if (current !== expectedSeq) throw new MissionError('conflict', `expected seq ${expectedSeq}, log at ${current}`);
    const stored = stamp(this.schema, expectedSeq, events);
    const fd = openSync(this.path(missionId), 'a');
    try {
      writeSync(fd, stored.map((e) => `${JSON.stringify(e)}\n`).join(''));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return stored;
  }

  missionIds(): string[] {
    return readdirSync(this.dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => f.slice(0, -'.jsonl'.length));
  }
}
