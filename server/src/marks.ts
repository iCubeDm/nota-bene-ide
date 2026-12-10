import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RequestListener, ServerResponse } from 'node:http';
import { isMediaAnchor, MARK_MAX_BYTES } from '@nota-bene/shared';
import type { Comment } from '@nota-bene/shared';
import { readCapped, refuseTooLarge } from './attachments.ts';
import { writeAtomic } from './atomicFile.ts';
import { reportError } from './errors.ts';
import type { EventHub } from './hub.ts';
import { samePath } from './platform.ts';

/**
 * The marks in the project folder: `<root>/.nota-bene/marks/<comment id>/{frame.jpg,layer.png,mask.png}`
 * (`mask.png`: a drawing with polygons, issue 447).
 * Nothing from the client becomes a path except the id, which must match MARK_ID; the names are fixed.
 */
export const MARK_ID = /^[0-9a-f-]{36}$/;
export type MarkName = 'frame.jpg' | 'layer.png' | 'mask.png';

const NAMES: Record<MarkName, { type: string; magic: readonly number[] }> = {
  'frame.jpg': { type: 'image/jpeg', magic: [0xff, 0xd8, 0xff] },
  'layer.png': { type: 'image/png', magic: [0x89, 0x50, 0x4e, 0x47] },
  'mask.png': { type: 'image/png', magic: [0x89, 0x50, 0x4e, 0x47] },
};

export const isMarkName = (v: string): v is MarkName => Object.hasOwn(NAMES, v);

/** A refusal the client caused (bad input): `status` is the HTTP answer. */
export class MarkError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function checkId(id: string): void {
  if (typeof id !== 'string' || !MARK_ID.test(id)) throw new MarkError(404, `invalid mark id: ${JSON.stringify(id)}`);
}

/** Creates `p` if missing; it must then be a real directory, never a symlink (lstat). */
function ensureDir(p: string): void {
  try {
    fs.mkdirSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  realDir(p);
}

/** Throws unless `p` is a real directory; false when it does not exist. */
function realDir(p: string): boolean {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
  if (!st.isDirectory()) throw new Error(`not a directory (or a symlink): ${p}`);
  return true;
}

/** link() codes of a file system without hard links (exFAT, SMB, some FUSE mounts). */
const NO_LINKS = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS', 'EXDEV']);

/**
 * `.nota-bene/.gitignore` = "*\n", only when missing; the user's own root .gitignore is never touched. Atomic: the
 * content goes to a tmp file first and is hard-linked into place, so a failed write never leaves an empty .gitignore
 * (which would make the marks trackable), and link's EEXIST keeps it once-only, never through a symlink.
 * Without hard links: written in place with O_EXCL (still once-only, still refuses a symlink); a failed write removes
 * the file it created. That path is NOT crash-atomic: a process killed between open and write leaves an empty
 * .gitignore, which is never rewritten (once-only), so the marks become trackable by git. Accepted: the window is two
 * syscalls on file systems (exFAT, SMB) that rarely hold a git work tree, the cost is untracked files showing in
 * `git status` (nothing is lost or leaked), and the alternative (refusing every mark write there) is worse.
 */
function writeGitignore(nb: string): void {
  const file = path.join(nb, '.gitignore');
  const tmp = path.join(nb, `.gitignore.tmp${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    fs.writeFileSync(tmp, '*\n', { flag: 'wx' });
    try {
      fs.linkSync(tmp, file);
    } catch (e) {
      if (!NO_LINKS.has((e as NodeJS.ErrnoException).code ?? '')) throw e;
      writeExclusive(file);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function writeExclusive(file: string): void {
  // Windows: CREATE_NEW follows a dangling symlink and creates its target; an lstat first keeps the symlink refused there
  if (process.platform === 'win32' && fs.lstatSync(file, { throwIfNoEntry: false })) throw Object.assign(new Error(`EEXIST: file already exists, open '${file}'`), { code: 'EEXIST' });
  const fd = fs.openSync(file, 'wx'); // EEXIST (also for a symlink, even a dangling one) → the caller's once-only
  try {
    fs.writeSync(fd, '*\n');
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(file, { force: true });
    throw e;
  }
  fs.closeSync(fd);
}

/** Throws when the (existing, real) `.nota-bene` folder is the server's state folder. Native realpaths on both sides:
 *  the JS one keeps the spelling it was given, so `c:\users\x\.nota-bene` would not equal `C:\Users\x\.nota-bene`. */
function notStateDir(nb: string, own: (() => string) | undefined): void {
  if (!own) return;
  let state: string;
  try {
    state = fs.realpathSync.native(own());
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  if (samePath(fs.realpathSync.native(nb), state)) throw new Error(`the project's .nota-bene is the state folder: ${nb}`);
}

/**
 * `<root>/.nota-bene/<sub>`, made when missing with `.nota-bene/.gitignore` = "*\n": the project's own folder of what the
 * server writes there (the marks, issue 492's reversed copies). The project folder itself may be a symlink (the user chose
 * it); `.nota-bene` and `<sub>` must be real folders. Throws when `.nota-bene` is the state folder (`stateDir`, root = $HOME).
 */
export function projectDir(root: string, sub: string, stateDir?: () => string): string {
  if (!fs.statSync(root).isDirectory()) throw new Error(`project root is not a directory: ${root}`);
  const nb = path.join(root, '.nota-bene');
  ensureDir(nb);
  notStateDir(nb, stateDir);
  writeGitignore(nb);
  const dir = path.join(nb, sub);
  ensureDir(dir);
  return dir;
}

export class MarkFiles {
  private readonly root: () => string;
  private readonly stateDir: (() => string) | undefined;

  /** `stateDir`: the server's own state folder; a project whose `.nota-bene` IS it (root = $HOME) is refused. */
  constructor(o: { root: () => string; stateDir?: () => string }) {
    this.root = o.root;
    this.stateDir = o.stateDir;
  }

  /** Writes `frame.jpg` | `layer.png` | `mask.png` for comment `id` (creates `.nota-bene/.gitignore` = "*\n" if missing). Throws on a bad id/name/type, a symlinked dir, or bytes > MARK_MAX_BYTES. */
  write(id: string, name: MarkName, bytes: Buffer): void {
    checkId(id);
    if (!isMarkName(name)) throw new MarkError(404, `invalid mark name: ${JSON.stringify(name)}`);
    if (bytes.length > MARK_MAX_BYTES) throw new MarkError(413, 'mark too large');
    const { magic } = NAMES[name];
    if (bytes.length < magic.length || magic.some((b, i) => bytes[i] !== b)) throw new MarkError(400, `${name}: not a ${NAMES[name].type}`);

    const root = path.resolve(this.root());
    const dir = path.join(projectDir(root, 'marks', this.stateDir), id);
    ensureDir(dir);
    // belt and braces against a swap between the checks: the folder must resolve to where it claims to be
    if (fs.realpathSync(dir) !== path.join(fs.realpathSync(root), '.nota-bene', 'marks', id)) {
      throw new Error(`mark folder escapes the project: ${dir}`);
    }
    writeAtomic(path.join(dir, name), bytes); // replaces the file itself, even a symlink there, never its target
  }

  /**
   * Keeps a picture of an HTML page (issue 764) as `.nota-bene/snapshots/<stamp>-<6 hex>.png`, to be marked up like any
   * picture of the project; answers that path. Throws on bytes that are not a PNG or above MARK_MAX_BYTES.
   */
  snapshot(bytes: Buffer): string {
    if (bytes.length > MARK_MAX_BYTES) throw new MarkError(413, 'snapshot too large');
    const { magic } = NAMES['layer.png'];
    if (bytes.length < magic.length || magic.some((b, i) => bytes[i] !== b)) throw new MarkError(400, 'snapshot: not a PNG');
    const dir = projectDir(path.resolve(this.root()), 'snapshots', this.stateDir);
    const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}.png`;
    writeAtomic(path.join(dir, name), bytes);
    return `.nota-bene/snapshots/${name}`;
  }

  /** Removes the comment's folder; a missing folder is fine. */
  remove(id: string): void {
    checkId(id);
    const root = path.resolve(this.root());
    const nb = path.join(root, '.nota-bene');
    const marks = path.join(nb, 'marks');
    const dir = path.join(marks, id);
    // every level is lstat-ed: a symlinked .nota-bene or marks must not make us delete elsewhere
    if (!realDir(nb)) return;
    notStateDir(nb, this.stateDir);
    if (!realDir(marks) || !realDir(dir)) return;
    fs.rmSync(dir, { recursive: true, force: true }); // rm -r unlinks symlinks inside, never follows them
  }

  /** Media comments present in `prev` and absent from `next` lose their folder. */
  sync(prev: Comment[], next: Comment[]): void {
    const keep = new Set(next.map((c) => c.id));
    const errors: unknown[] = [];
    for (const c of prev) {
      if (keep.has(c.id) || !c.anchor || !isMediaAnchor(c.anchor) || !MARK_ID.test(c.id)) continue;
      try {
        this.remove(c.id);
      } catch (e) {
        errors.push(e);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, `${errors.length} mark folders not removed`);
  }
}

function plain(res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...headers });
  res.end(body);
}

/**
 * `POST /marks/<id>/<frame.jpg|layer.png|mask.png>` (body = the bytes, Content-Type matching the name) and `DELETE /marks/<id>`,
 * both 204. Host and Origin are checked by httpHandler (any non-GET needs an allowed Origin). The path is not decoded:
 * an encoded id fails MARK_ID.
 */
export function markRoutes(
  marks: MarkFiles,
  hub?: EventHub,
  o: { isSent?: (id: string) => boolean } = {},
): Record<string, RequestListener> {
  // the details (absolute paths) go to the log and the toast, never into the response body
  const fail = (res: ServerResponse, e: unknown, body: string) => {
    if (e instanceof MarkError) return plain(res, e.status, e.message);
    if (hub) reportError(hub, '/marks', e);
    if (!res.headersSent) plain(res, 500, body);
    else res.destroy();
  };
  /** A sent comment keeps its files (as in CommentStore.merge): a late cancel or upload must not change them. */
  const sent = (id: string): boolean => o.isSent?.(id) ?? false;
  return {
    // `POST /snapshot` (issue 764): a PNG of an HTML page; 200 `{ path }`, the project path it is kept at
    '/snapshot': (req, res) => {
      if (req.method !== 'POST') return plain(res, 405, 'method not allowed', { allow: 'POST' });
      const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
      if (type !== 'image/png') return plain(res, 415, 'a snapshot must be image/png');
      void (async () => {
        try {
          const bytes = await readCapped(req, MARK_MAX_BYTES);
          if (bytes === null) return refuseTooLarge(req, res, 'snapshot too large');
          const at = marks.snapshot(bytes);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ path: at }));
        } catch (e) {
          fail(res, e, 'cannot write snapshot');
        }
      })();
    },
    // http.ts matches this key by prefix
    '/marks/': (req, res) => {
      const parts = (req.url ?? '').split('?')[0]!.slice('/marks/'.length).split('/');
      const [id, name] = parts;
      if (parts.length === 1) {
        if (req.method !== 'DELETE') return plain(res, 405, 'method not allowed', { allow: 'DELETE' });
        if (!MARK_ID.test(id!)) return plain(res, 404, 'not found');
        try {
          if (sent(id!)) return plain(res, 409, 'the comment is sent');
          marks.remove(id!);
        } catch (e) {
          return fail(res, e, 'cannot remove mark');
        }
        res.writeHead(204);
        res.end();
        return;
      }
      if (parts.length !== 2) return plain(res, 404, 'not found');
      if (req.method !== 'POST') return plain(res, 405, 'method not allowed', { allow: 'POST' });
      if (!MARK_ID.test(id!) || !isMarkName(name!)) return plain(res, 404, 'not found');
      const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
      if (type !== NAMES[name].type) return plain(res, 415, `${name} must be ${NAMES[name].type}`);
      void (async () => {
        try {
          const bytes = await readCapped(req, MARK_MAX_BYTES);
          if (bytes === null) return refuseTooLarge(req, res, 'mark too large');
          // checked after the body: the send may land while it uploads
          if (sent(id!)) return plain(res, 409, 'the comment is sent');
          marks.write(id!, name, bytes);
          res.writeHead(204);
          res.end();
        } catch (e) {
          fail(res, e, 'cannot write mark');
        }
      })();
    },
  };
}
