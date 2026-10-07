// For vi.mock('node:fs') factories: takes the real module rather than importing it.
import type * as fs from 'node:fs';

/**
 * `node:fs` as on Windows, where a handle opened to append lacks the right to truncate:
 * ftruncateSync on one throws EPERM. Everything else is the real thing.
 */
export function appendCannotTruncate(actual: typeof fs): typeof fs {
  const appending = new Set<number>();
  const openSync = (path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
    const fd = actual.openSync(path, flags, mode);
    const append = typeof flags === 'string' ? flags.startsWith('a') : (flags & actual.constants.O_APPEND) !== 0;
    if (append) appending.add(fd);
    else appending.delete(fd); // a number reused after a close
    return fd;
  };
  const ftruncateSync = (fd: number, len?: number) => {
    if (appending.has(fd)) throw Object.assign(new Error('EPERM: operation not permitted, ftruncate'), { code: 'EPERM' });
    actual.ftruncateSync(fd, len);
  };
  return { ...actual, openSync, ftruncateSync };
}
