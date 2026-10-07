import { closeSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/**
 * Durability for the file logs: fsync a directory after a create or rename, so the entry
 * survives a power loss along with the data, and a single-writer lock, so two processes
 * never append to one log at once.
 */

/** What platforms that refuse to open or fsync a directory throw. Nothing more can be done there. */
const NO_DIR_SYNC = new Set(['EISDIR', 'EINVAL', 'EBADF', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP']);

const code = (err: unknown) => (err as NodeJS.ErrnoException).code ?? '';

/** Makes a create or rename in `dir` durable. Best-effort: skipped where the platform refuses. */
export function fsyncDir(dir: string): void {
  let fd: number;
  try {
    fd = openSync(dir, 'r');
  } catch (err) {
    if (NO_DIR_SYNC.has(code(err))) return;
    throw err;
  }
  try {
    fsyncSync(fd);
  } catch (err) {
    if (!NO_DIR_SYNC.has(code(err))) throw err;
  } finally {
    closeSync(fd);
  }
}

/** Replaces `file` whole: temp file, fsync, rename, fsync the directory. A crash leaves the old file or the new one. */
export function replaceFile(file: string, data: string): void {
  const tmp = `${file}.tmp`;
  const fd = openSync(tmp, 'w');
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  fsyncDir(dirname(file));
}

/** Locks this process holds, all released by one exit handler. */
const held = new Set<string>();
let hooked = false;

function releaseAll(): void {
  for (const lock of held) {
    try {
      if (holder(lock) === process.pid) unlinkSync(lock);
    } catch {
      // Exiting anyway: a lock left behind is stale, and the next writer takes it over.
    }
  }
}

/** The pid a lock file names, or null if it is gone or holds anything else. */
function holder(lock: string): number | null {
  try {
    const text = readFileSync(lock, 'utf8').trim();
    return /^[1-9][0-9]*$/.test(text) ? Number(text) : null;
  } catch {
    return null;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return code(err) === 'EPERM'; // exists, but is not ours to signal
  }
}

/**
 * Takes the single-writer lock at `lockPath` for this process, or throws if another live
 * process holds it. Re-entrant within a process. Take it on the first write, so a process
 * that only reads never does. Released on exit; a process killed outright leaves a stale lock.
 *
 * The lock is published whole (see `publish`), so a live process's lock is never seen empty:
 * an empty or garbled one can only be left by a crash. That, or a lock naming a dead process,
 * is stale and is taken over. One race is left open: two processes that find the same stale
 * lock at the same moment can both take it over, the second unlinking the first's new lock
 * as if it were the stale one.
 *
 * Limits: processes on one host, in one pid namespace, on a filesystem with hard links.
 * Containers or hosts sharing a volume must not run two writers on it: a pid from another
 * namespace may look dead here, or equal ours.
 */
export function acquireWriterLock(lockPath: string): void {
  const lock = resolve(lockPath);
  if (held.has(lock)) return;
  for (let attempt = 0; ; attempt++) {
    if (publish(lock)) break;
    const pid = holder(lock);
    if (pid === process.pid) break; // ours: another instance here, or an earlier run that had our pid
    if (pid !== null && alive(pid)) throw new Error(`${lock} is held by live process ${pid}: only one process may write here`);
    if (attempt > 0) throw new Error(`${lock} is stale but could not be taken over`);
    unlinkIfThere(lock);
  }
  held.add(lock);
  if (!hooked) {
    process.on('exit', releaseAll);
    hooked = true;
  }
}

/**
 * Creates `lock` naming this process, whole or not at all: the pid goes into a temp file beside
 * it, fsynced, then hard-linked into place, which fails if a lock is already there (false).
 * Opening the lock itself exclusively would leave it empty until the pid was written, and an
 * empty lock reads as stale. The temp file goes either way.
 */
function publish(lock: string): boolean {
  const tmp = `${lock}.${process.pid}`;
  // A leftover from a crash under this pid may still be linked to the live lock: writing through it would empty that.
  unlinkIfThere(tmp);
  try {
    const fd = openSync(tmp, 'wx');
    try {
      writeFileSync(fd, String(process.pid));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tmp, lock);
    } catch (err) {
      if (code(err) === 'EEXIST') return false; // a lock is already there
      throw err;
    }
    return true;
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // Harmless if left: only a later publish under this pid would use the name, and it removes the file first.
    }
  }
}

function unlinkIfThere(file: string): void {
  try {
    unlinkSync(file);
  } catch (err) {
    if (code(err) !== 'ENOENT') throw err;
  }
}
