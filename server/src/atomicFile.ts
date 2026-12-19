// Whole-file writes and read-modify-writes of the files every window shares (prefs.json, sessions.json, ...): a write is a
// tmp file renamed over the old one, so a reader never sees half of it; an update holds `<file>.lock` across its read and
// write, so two windows updating one file at once both keep their change (issue 562). Sync: the critical part is short.
// Also the one way to create a file once (a secret, a key) and to take a lock across processes (the launcher's too).
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pidAlive, renameRetry, sleepSync } from './platform.ts';

/** JSON.stringify's indent, a final newline, the file's mode: what each file has always been written with. */
export type JsonFormat = { space?: number; newline?: boolean; mode?: number };

/**
 * `staleMs`: a lock older than this (or dated this far ahead: a clock that jumped) is a holder that hung or slept, or a
 * reused pid; an update takes well under it, even a retried rename. `waitMs`: a wait longer than this is an error.
 */
export const LOCK = { staleMs: 10_000, waitMs: 15_000 };

/**
 * Writes `file` whole: a hidden tmp file in the same folder, renamed over the old one (over `file` itself, even a symlink
 * there, never its target); a failed write leaves no tmp file.
 */
export function writeAtomic(file: string, data: string | Buffer, mode?: number): void {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    fs.writeFileSync(tmp, data, { mode, flag: 'wx' });
    renameRetry(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

export function writeJsonAtomic(file: string, value: unknown, f: JsonFormat = {}): void {
  writeAtomic(file, JSON.stringify(value, null, f.space) + (f.newline ? '\n' : ''), f.mode);
}

/** link() codes of a file system without hard links (exFAT, SMB, some FUSE mounts, a mount that links nowhere: EXDEV). */
const NO_LINKS = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS', 'EXDEV']);

/**
 * Creates `file` holding `content`, once: false when it is there already, even as a symlink (never followed). Written
 * whole to a tmp file and hard-linked in, so the name appears only with its content. Without hard links: created in
 * place with O_EXCL, still once-only, but a reader may see it empty for a moment (`settled` waits that out), and a crash
 * between the open and the write leaves it empty; a failed write removes it.
 */
export function createOnce(file: string, content: string, mode?: number): boolean {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    fs.writeFileSync(tmp, content, { mode, flag: 'wx' });
    try {
      fs.linkSync(tmp, file);
    } catch (e) {
      if (!NO_LINKS.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
      writeExclusive(file, content, mode);
    }
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    return false;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function writeExclusive(file: string, content: string, mode?: number): void {
  // Windows: CREATE_NEW follows a dangling symlink and creates its target; an lstat first keeps the symlink refused there
  if (process.platform === 'win32' && fs.lstatSync(file, { throwIfNoEntry: false })) throw Object.assign(new Error(`EEXIST: file already exists, open '${file}'`), { code: 'EEXIST' });
  const fd = fs.openSync(file, 'wx', mode);
  try {
    fs.writeSync(fd, content);
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(file, { force: true });
    throw e;
  }
  fs.closeSync(fd);
}

/** `read` of a file another process has just made with `createOnce`: while it is empty, its read is retried (~1 s). */
export function settled<T>(file: string, read: () => T): T {
  for (let i = 0; ; i++) {
    try {
      return read();
    } catch (e) {
      let empty = false;
      try { empty = fs.lstatSync(file).size === 0; } catch { /* gone: the read says so */ }
      if (!empty || i >= 40) throw e;
      sleepSync(25);
    }
  }
}

const token = (): string => `${process.pid} ${randomBytes(8).toString('hex')}`;
/** What a lock holds; a directory is an older launcher's lock, and holds what its `pid` file does ('' before it is written). */
const readText = (file: string): string | null => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EISDIR') return null;
    try { return fs.readFileSync(path.join(file, 'pid'), 'utf8'); } catch { return ''; }
  }
};

/** Whether a lock holding `text` (null: unreadable), `ageMs` old, is left by a holder that is gone or hung. */
export type Stale = (text: string | null, ageMs: number) => boolean;

/**
 * Stale: the pid its text starts with is dead, or it is older than `ms` either way (a clock that jumped). One with no pid
 * (empty: being written; garbled) is judged by its age alone.
 */
export const olderThan = (ms: number): Stale => (text, ageMs) => {
  if (Math.abs(ageMs) > ms) return true;
  const pid = Number(text?.split(' ')[0]);
  return Number.isInteger(pid) && pid > 0 && !pidAlive(pid);
};

/**
 * One try at `lock`: made holding `content` (createOnce), or, when `stale` judges the one there stale, broken and tried
 * again. Returns its release (removes it only while it still holds `content`), or null while another holds it.
 */
export function tryLock(lock: string, content = token(), stale = olderThan(LOCK.staleMs)): (() => void) | null {
  for (let tries = 0; tries < 3; tries++) {
    if (createOnce(lock, content, 0o600)) return () => { if (readText(lock) === content) fs.rmSync(lock, { force: true }); };
    let ageMs: number;
    try { ageMs = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; } // gone meanwhile
    const seen = readText(lock);
    if (!stale(seen, ageMs)) return null;
    breakLock(lock, seen);
  }
  return null;
}

/**
 * Removes `lock` (true) only while it still holds `judged`, the text found stale; a lock that has changed since (a new
 * holder's) is never moved or removed. One breaker at a time, under `<lock>.break`: with no other breaker, the text can
 * only change by its own holder releasing it, so the check and the removal see one lock. A break lock left by a crash
 * (it is held for two syscalls) goes after LOCK.staleMs.
 */
export function breakLock(lock: string, judged: string | null): boolean {
  const brk = `${lock}.break`;
  try {
    fs.writeFileSync(brk, '', { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    try {
      if (Math.abs(Date.now() - fs.statSync(brk).mtimeMs) > LOCK.staleMs) fs.rmSync(brk, { force: true });
    } catch { /* gone */ }
    return false;
  }
  try {
    if (readText(lock) !== judged) return false;
    fs.rmSync(lock, { recursive: true, force: true });
    return true;
  } finally {
    fs.rmSync(brk, { force: true });
  }
}

/**
 * Runs `fn` holding `<file>.lock` (tryLock: naming this pid and a token of its own), across processes; never nest it on
 * one file. Throws when the wait passes LOCK.waitMs.
 */
export function withLock<T>(file: string, fn: () => T): T {
  const lock = `${file}.lock`, until = Date.now() + LOCK.waitMs;
  for (let wait = 1; ; wait = Math.min(wait * 2, 20)) {
    const release = tryLock(lock);
    if (release) {
      try {
        return fn();
      } finally {
        release();
      }
    }
    if (Date.now() > until) throw new Error(`timed out waiting for the lock ${lock}`);
    sleepSync(wait);
  }
}

/**
 * Read-modify-write of the JSON `file` under its lock: `fn` gets what it holds (undefined when missing or corrupt) and
 * returns what to write, or undefined to leave the file as it is.
 */
export function updateJson(file: string, fn: (data: unknown) => unknown, f: JsonFormat = {}): void {
  withLock(file, () => {
    let data: unknown;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { data = undefined; }
    const next = fn(data);
    if (next !== undefined) writeJsonAtomic(file, next, f);
  });
}
