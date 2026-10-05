import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, truncateSync, writeSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { MissionEvent, type MissionEventT, type NewEvent } from './events';
import { MissionError } from './machine';

/** Append-only per-mission event log with optimistic concurrency. */
export interface EventStore {
  read(missionId: string): MissionEventT[];
  /** Appends after `expectedSeq`. Throws `conflict` if another writer got there first. Returns the stored events. */
  append(missionId: string, expectedSeq: number, events: NewEvent[]): MissionEventT[];
  missionIds(): string[];
}

function stamp(expectedSeq: number, events: NewEvent[]): MissionEventT[] {
  return events.map((e, i) => MissionEvent.parse({ ...e, seq: expectedSeq + i + 1 }));
}

export class MemoryEventStore implements EventStore {
  private logs = new Map<string, MissionEventT[]>();

  read(missionId: string): MissionEventT[] {
    return [...(this.logs.get(missionId) ?? [])];
  }

  append(missionId: string, expectedSeq: number, events: NewEvent[]): MissionEventT[] {
    const log = this.logs.get(missionId) ?? [];
    if (log.length !== expectedSeq) throw new MissionError('conflict', `expected seq ${expectedSeq}, log at ${log.length}`);
    const stored = stamp(expectedSeq, events);
    this.logs.set(missionId, [...log, ...stored]);
    return stored;
  }

  missionIds(): string[] {
    return [...this.logs.keys()];
  }
}

/**
 * One JSON Lines file per mission. Each append is a single write followed
 * by fsync, so a crash leaves either the whole batch or a torn final line.
 * A torn final line (no trailing newline) is a write that never completed:
 * it is truncated away on read. Any other bad line is corruption and throws.
 */
export class FileEventStore implements EventStore {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  private path(missionId: string): string {
    if (!/^msn_[a-z0-9]{8,26}$/.test(missionId)) throw new MissionError('unknown_mission', 'bad mission id');
    return join(this.dir, `${missionId}.jsonl`);
  }

  read(missionId: string): MissionEventT[] {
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
          const e = MissionEvent.parse(JSON.parse(line));
          if (e.seq !== i + 1 || e.mission_id !== missionId) throw new Error('sequence or id mismatch');
          return e;
        } catch (err) {
          throw new MissionError('log_corrupt', `${missionId} line ${i + 1}: ${(err as Error).message}`);
        }
      });
  }

  append(missionId: string, expectedSeq: number, events: NewEvent[]): MissionEventT[] {
    const current = this.read(missionId).length;
    if (current !== expectedSeq) throw new MissionError('conflict', `expected seq ${expectedSeq}, log at ${current}`);
    const stored = stamp(expectedSeq, events);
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
