import { closeSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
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
 * process holds it. Re-entrant within a process. A lock naming a dead process, or no pid at
 * all, is stale and is taken over. Released on exit; a process killed outright leaves a
 * stale lock. Take it on the first write, so a process that only reads never does.
 */
export function acquireWriterLock(lockPath: string): void {
  const lock = resolve(lockPath);
  if (held.has(lock)) return;
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx' });
      break;
    } catch (err) {
      if (code(err) !== 'EEXIST') throw err;
    }
    const pid = holder(lock);
    if (pid === process.pid) break; // ours: another instance here, or an earlier run that had our pid
    if (pid !== null && alive(pid)) throw new Error(`${lock} is held by live process ${pid}: only one process may write here`);
    if (attempt > 0) throw new Error(`${lock} is stale but could not be taken over`);
    try {
      unlinkSync(lock);
    } catch (err) {
      if (code(err) !== 'ENOENT') throw err;
    }
  }
  held.add(lock);
  if (!hooked) {
    process.on('exit', releaseAll);
    hooked = true;
  }
}
