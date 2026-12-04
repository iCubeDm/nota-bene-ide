import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isMediaShape, MARK_MAX_BYTES, type Comment, type MediaShape } from '@nota-bene/shared';
import { MAX_ATTACHMENT_BYTES, type AttachmentStore } from './attachments.ts';
import { projectDir, type MarkFiles } from './marks.ts';

/**
 * Notes from a running game (issue 758). The game stops on a picture of its screen, the player marks it and comments
 * each mark, and the game leaves the stop in `<root>/.nota-bene/inbox/<stop>/`:
 * `shot.png|jpg` (the clean picture), `<k>.jpg` and `<k>.png` for comment k (the picture with its marks, the marks
 * alone; both the shot's size), an optional `detail.md`, and `note.json`, written last. The game renders every
 * picture; nothing here draws.
 */

/** the most comments one stop carries, and the longest `where` and comment text */
const COMMENTS_MAX = 20;
const WHERE_MAX = 500;
const TEXT_MAX = 10_000;
const NOTE_MAX_BYTES = 64 * 1024;
const DETAIL_MAX_BYTES = 1024 * 1024;

/** A stop that will never import: the reason goes to the person and beside the stop. */
export class InboxError extends Error {}
/** A stop the game is still writing (no `note.json` yet): left for the next look. */
export class InboxIncomplete extends Error {}

export type Stop = {
  picture: { bytes: Buffer; ext: 'png' | 'jpg'; width: number; height: number };
  where?: string;
  detail?: Buffer;
  comments: { text: string; shapes: MediaShape[]; frame: Buffer; layer: Buffer }[];
};

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const isPng = (b: Buffer) => b.length >= 24 && PNG.every((x, i) => b[i] === x) && b.toString('latin1', 12, 16) === 'IHDR';
const isJpeg = (b: Buffer) => b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;

/** A PNG's or JPEG's size from its header (IHDR; the first SOFn); null for anything else. */
export function imageSize(b: Buffer): { width: number; height: number } | null {
  if (isPng(b)) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (!isJpeg(b)) return null;
  for (let i = 2; i + 3 < b.length;) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1]!;
    if (m === 0xff) { i++; continue; } // fill
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; } // no length
    if (m === 0xd9 || m === 0xda) return null; // the end, or the scan: no frame header before it
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return i + 8 < b.length ? { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) } : null;
    }
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}

/** A regular file of the stop (never through a symlink), at most `max` bytes; undefined when absent. */
function file(dir: string, name: string, max: number): Buffer | undefined {
  const p = path.join(dir, name);
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  if (!st) return undefined;
  if (!st.isFile()) throw new InboxError(`${name}: not a file`);
  if (st.size > max) throw new InboxError(`${name}: too large`);
  return fs.readFileSync(p);
}

function need(dir: string, name: string, max: number): Buffer {
  const b = file(dir, name, max);
  if (!b) throw new InboxError(`${name}: missing`);
  return b;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Reads and checks the stop in `dir`. Throws InboxIncomplete while `note.json` is missing, InboxError when it cannot import. */
export function readStop(dir: string): Stop {
  const raw = file(dir, 'note.json', NOTE_MAX_BYTES);
  if (!raw) throw new InboxIncomplete(dir);
  let note: unknown;
  try {
    note = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new InboxError('note.json: not JSON');
  }
  if (!isObj(note) || note.v !== 1) throw new InboxError('note.json: v must be 1');
  const { where, comments } = note;
  if (where !== undefined && (typeof where !== 'string' || where.length > WHERE_MAX)) throw new InboxError(`note.json: where must be text of at most ${WHERE_MAX}`);
  if (!Array.isArray(comments) || comments.length < 1 || comments.length > COMMENTS_MAX) throw new InboxError(`note.json: comments must hold 1 to ${COMMENTS_MAX}`);

  const png = file(dir, 'shot.png', MARK_MAX_BYTES);
  const jpg = png ? undefined : file(dir, 'shot.jpg', MARK_MAX_BYTES);
  const shot = png ?? jpg;
  const size = shot && (png ? isPng(shot) : isJpeg(shot)) ? imageSize(shot) : null;
  if (!shot || !size) throw new InboxError('shot.png or shot.jpg: missing or not that picture');

  const out: Stop['comments'] = comments.map((c, i) => {
    const k = i + 1;
    if (!isObj(c) || typeof c.text !== 'string' || !c.text.trim() || c.text.length > TEXT_MAX) throw new InboxError(`comment ${k}: text must be 1 to ${TEXT_MAX} characters`);
    // a polygon would need mask.png, which the game does not render
    if (!Array.isArray(c.shapes) || !c.shapes.every((s) => isMediaShape(s) && s.kind !== 'polygon')) throw new InboxError(`comment ${k}: a shape is not a rect, ellipse, arrow or pen of the palette`);
    const frame = need(dir, `${k}.jpg`, MAX_ATTACHMENT_BYTES);
    const layer = need(dir, `${k}.png`, MARK_MAX_BYTES);
    if (!isJpeg(frame)) throw new InboxError(`${k}.jpg: not a JPEG`);
    if (!isPng(layer)) throw new InboxError(`${k}.png: not a PNG`);
    for (const [name, b] of [[`${k}.jpg`, frame], [`${k}.png`, layer]] as const) {
      const s = imageSize(b);
      if (s?.width !== size.width || s.height !== size.height) throw new InboxError(`${name}: not the size of the shot`);
    }
    return { text: c.text, shapes: c.shapes as MediaShape[], frame, layer };
  });
  const detail = file(dir, 'detail.md', DETAIL_MAX_BYTES);
  return {
    picture: { bytes: shot, ext: png ? 'png' : 'jpg', ...size },
    ...(where ? { where } : {}),
    ...(detail ? { detail } : {}),
    comments: out,
  };
}

/** a stop's folder name: the only part of a path the game chooses (no dot, so `<stop>.rejected` is never read again) */
const STOP = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const realDir = (p: string): boolean => fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;

/** Moves a stop that cannot import to `<stop>.rejected/` with its reason in `reason.txt`. */
function setAside(dir: string, why: string): void {
  const to = `${dir}.rejected`;
  fs.rmSync(to, { recursive: true, force: true });
  fs.renameSync(dir, to);
  fs.writeFileSync(path.join(to, 'reason.txt'), `${why}\n`);
}

/**
 * Imports every complete stop of `<root>/.nota-bene/inbox/`: the shot goes to `.nota-bene/notes/<stop>.<ext>` (the
 * detail beside it as `<stop>.md`), each comment's pictures become its marks and its attached image, `add` takes the
 * stop's comments, and the stop goes. A stop that cannot import is set aside and named in `rejected` (once); one being
 * written is left for the next call. Nothing is created in a project without an inbox.
 */
export function importInbox(o: {
  root: string; stateDir: () => string; marks: MarkFiles; attachments: AttachmentStore;
  add: (comments: Comment[]) => void; now?: () => number;
}): { imported: number; rejected: string[] } {
  const inbox = path.join(o.root, '.nota-bene', 'inbox');
  const out = { imported: 0, rejected: [] as string[] };
  if (!realDir(path.join(o.root, '.nota-bene')) || !realDir(inbox)) return out;
  for (const name of fs.readdirSync(inbox).sort()) {
    const dir = path.join(inbox, name);
    if (!STOP.test(name) || !realDir(dir)) continue;
    let stop: Stop;
    try {
      stop = readStop(dir);
    } catch (e) {
      if (e instanceof InboxIncomplete) continue;
      if (!(e instanceof InboxError)) throw e;
      setAside(dir, e.message);
      out.rejected.push(`${name}: ${e.message}`);
      continue;
    }
    const notes = projectDir(o.root, 'notes', o.stateDir);
    const shot = `${name}.${stop.picture.ext}`;
    if (['png', 'jpg', 'md'].some((x) => fs.lstatSync(path.join(notes, `${name}.${x}`), { throwIfNoEntry: false }))) {
      setAside(dir, 'already imported');
      out.rejected.push(`${name}: already imported`);
      continue;
    }
    const written = [path.join(notes, shot)];
    fs.writeFileSync(written[0]!, stop.picture.bytes, { flag: 'wx' });
    if (stop.detail) {
      written.push(path.join(notes, `${name}.md`));
      fs.writeFileSync(written[1]!, stop.detail, { flag: 'wx' });
    }
    const tail = [stop.where, stop.detail && `\`.nota-bene/notes/${name}.md\``].filter(Boolean).join('\n');
    const comments = stop.comments.map((c): Comment => {
      const id = randomUUID();
      o.marks.write(id, 'frame.jpg', c.frame);
      o.marks.write(id, 'layer.png', c.layer);
      return {
        id, text: tail ? `${c.text}\n${tail}` : c.text, status: 'pending', createdAt: (o.now ?? Date.now)(),
        anchor: { kind: 'media', source: { kind: 'file', path: `.nota-bene/notes/${shot}` }, width: stop.picture.width, height: stop.picture.height, shapes: c.shapes },
        images: [o.attachments.put(c.frame, 'image/jpeg')], genImages: 1,
      };
    });
    try {
      o.add(comments);
    } catch (e) {
      // nothing was added: undo the files, so the next call tries the stop again
      for (const f of written) fs.rmSync(f, { force: true });
      for (const c of comments) o.marks.remove(c.id);
      throw e;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    out.imported++;
  }
  return out;
}
