import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Comment, ServerEvent } from '@nota-bene/shared';
import { AttachmentStore } from './attachments.ts';
import { imageSize, importInbox, InboxError, InboxIncomplete, readStop } from './inbox.ts';
import { MarkFiles } from './marks.ts';
import { fakeBackend } from './agent/fake.ts';
import { agentServer } from './testing.ts';
import WebSocket from 'ws';

/** A PNG's signature and IHDR (all imageSize reads), then a byte. */
const png = (w: number, h: number): Buffer => {
  const b = Buffer.alloc(34);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
};
/** A JPEG: SOI, an APP0 segment, then a baseline SOF0 with the size. */
const jpeg = (w: number, h: number): Buffer => Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]),
  Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, h >> 8, h & 0xff, w >> 8, w & 0xff, 0x01, 0x01, 0x11, 0x00]),
  Buffer.from([0xff, 0xd9]),
]);
const RECT = { kind: 'rect', color: '#ff3b30', x: 0.1, y: 0.2, w: 0.3, h: 0.2 };

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-inbox-')));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A stop of `n` comments on a 64×36 shot; `over` replaces files (undefined drops one). */
function stop(note: unknown = { v: 1, comments: [{ text: 'the ramp hides the mine', shapes: [RECT] }] }, over: Record<string, Buffer | string | undefined> = {}): string {
  const s = path.join(dir, 'stop1');
  fs.mkdirSync(s);
  const n = (note as { comments?: unknown[] }).comments?.length ?? 0;
  const files: Record<string, Buffer | string | undefined> = { 'shot.png': png(64, 36) };
  for (let k = 1; k <= n; k++) Object.assign(files, { [`${k}.jpg`]: jpeg(64, 36), [`${k}.png`]: png(64, 36) });
  Object.assign(files, over, { 'note.json': 'note.json' in over ? over['note.json'] : JSON.stringify(note) });
  for (const [name, body] of Object.entries(files)) if (body !== undefined) fs.writeFileSync(path.join(s, name), body);
  return s;
}

const reason = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    if (e instanceof InboxError) return e.message;
    throw e;
  }
  throw new Error('no error');
};

describe('imageSize', () => {
  it('reads a PNG and a JPEG, null for anything else', () => {
    expect(imageSize(png(1920, 1080))).toEqual({ width: 1920, height: 1080 });
    expect(imageSize(jpeg(1280, 720))).toEqual({ width: 1280, height: 720 });
    expect(imageSize(Buffer.from('GIF89a'))).toBeNull();
    expect(imageSize(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))).toBeNull();
  });
});

describe('readStop', () => {
  it('reads the shot, each comment with its pictures, where and the detail', () => {
    const s = stop({ v: 1, where: 'Depot · seed 7', comments: [{ text: 'a', shapes: [RECT] }, { text: 'b', shapes: [] }] }, { 'detail.md': '# ticks' });
    const r = readStop(s);
    expect(r.picture).toMatchObject({ ext: 'png', width: 64, height: 36 });
    expect(r.where).toBe('Depot · seed 7');
    expect(r.detail?.toString()).toBe('# ticks');
    expect(r.comments.map((c) => [c.text, c.shapes.length, c.frame[0], c.layer[0]])).toEqual([['a', 1, 0xff, 0x89], ['b', 0, 0xff, 0x89]]);
  });

  it('takes a JPEG shot', () => {
    const s = stop(undefined, { 'shot.png': undefined, 'shot.jpg': jpeg(64, 36) });
    expect(readStop(s).picture.ext).toBe('jpg');
  });

  it('a stop without note.json is still being written', () => {
    const s = stop(undefined, { 'note.json': undefined });
    expect(() => readStop(s)).toThrow(InboxIncomplete);
  });

  it('refuses what does not hold', () => {
    const one = (text = 'x', shapes: unknown[] = [RECT]) => ({ v: 1, comments: [{ text, shapes }] });
    expect(reason(() => readStop(stop({ v: 2, comments: [] })))).toMatch(/v/);
    fs.rmSync(path.join(dir, 'stop1'), { recursive: true });
    expect(reason(() => readStop(stop(one(), { 'note.json': '{' })))).toMatch(/json/i);
    fs.rmSync(path.join(dir, 'stop1'), { recursive: true });
    expect(reason(() => readStop(stop(one('x', [{ kind: 'polygon', color: '#ff3b30', points: [0, 0, 1, 0, 1, 1] }]))))).toMatch(/shape/);
    fs.rmSync(path.join(dir, 'stop1'), { recursive: true });
    expect(reason(() => readStop(stop(one('x', [{ ...RECT, color: '#123456' }]))))).toMatch(/shape/);
    fs.rmSync(path.join(dir, 'stop1'), { recursive: true });
    expect(reason(() => readStop(stop({ v: 1, comments: Array.from({ length: 21 }, () => ({ text: 'x', shapes: [] })) })))).toMatch(/comments/);
    fs.rmSync(path.join(dir, 'stop1'), { recursive: true });
    expect(reason(() => readStop(stop({ v: 1, comments: [] })))).toMatch(/comments/);
    fs.rmSync(path.join(dir, 'stop1'), { recursive: true });
    expect(reason(() => readStop(stop(one(''))))).toMatch(/text/);
    fs.rmSync(path.join(dir, 'stop1'), { recursive: true });
    expect(reason(() => readStop(stop(undefined, { 'shot.png': undefined })))).toMatch(/shot/);
    fs.rmSync(path.join(dir, 'stop1'), { recursive: true });
    expect(reason(() => readStop(stop(undefined, { '1.jpg': png(64, 36) })))).toMatch(/1\.jpg/);
    fs.rmSync(path.join(dir, 'stop1'), { recursive: true });
    expect(reason(() => readStop(stop(undefined, { '1.png': jpeg(64, 36) })))).toMatch(/1\.png/);
    fs.rmSync(path.join(dir, 'stop1'), { recursive: true });
    expect(reason(() => readStop(stop(undefined, { '1.jpg': jpeg(32, 18) })))).toMatch(/size/);
  });

  it('never follows a symlink', () => {
    const s = stop(undefined, { '1.png': undefined });
    fs.writeFileSync(path.join(dir, 'outside.png'), png(64, 36));
    fs.symlinkSync(path.join(dir, 'outside.png'), path.join(s, '1.png'));
    expect(reason(() => readStop(s))).toMatch(/1\.png/);
  });
});

describe('importInbox', () => {
  let root: string;
  let state: string;
  let added: Comment[][];
  const run = () => importInbox({
    root, stateDir: () => state, marks: new MarkFiles({ root: () => root }),
    attachments: new AttachmentStore({ dir: path.join(state, 'attachments') }), add: (cs) => added.push(cs), now: () => 42,
  });
  const inbox = () => path.join(root, '.nota-bene', 'inbox');
  /** the test's stop moved into the project's inbox as `name` */
  const drop = (name: string, ...a: Parameters<typeof stop>) => {
    fs.mkdirSync(inbox(), { recursive: true });
    fs.renameSync(stop(...a), path.join(inbox(), name));
  };
  beforeEach(() => {
    root = path.join(dir, 'proj');
    state = path.join(dir, 'state');
    fs.mkdirSync(root);
    added = [];
  });

  it('a stop becomes pending media comments on its picture, the stop goes', () => {
    drop('run-3', { v: 1, where: 'Depot · seed 7', comments: [{ text: 'the ramp hides the mine', shapes: [RECT] }, { text: 'too dark', shapes: [] }] }, { 'detail.md': '# ticks' });
    expect(run()).toEqual({ imported: 1, rejected: [] });
    expect(added).toHaveLength(1);
    const [a, b] = added[0]!;
    expect(a).toMatchObject({
      text: 'the ramp hides the mine\nDepot · seed 7\n`.nota-bene/notes/run-3.md`', status: 'pending', createdAt: 42, genImages: 1,
      anchor: { kind: 'media', source: { kind: 'file', path: '.nota-bene/notes/run-3.png' }, width: 64, height: 36, shapes: [RECT] },
    });
    expect(b!.anchor).toMatchObject({ shapes: [] });
    expect(a!.id).not.toBe(b!.id);
    const notes = path.join(root, '.nota-bene', 'notes');
    expect(fs.readdirSync(notes).sort()).toEqual(['run-3.md', 'run-3.png']);
    for (const c of [a!, b!]) {
      expect(fs.readdirSync(path.join(root, '.nota-bene', 'marks', c.id)).sort()).toEqual(['frame.jpg', 'layer.png']);
      expect(new AttachmentStore({ dir: path.join(state, 'attachments') }).get(c.images![0]!)?.mediaType).toBe('image/jpeg');
    }
    expect(fs.readdirSync(inbox())).toEqual([]);
  });

  it('a stop still being written waits', () => {
    drop('run-1', undefined, { 'note.json': undefined });
    expect(run()).toEqual({ imported: 0, rejected: [] });
    expect(fs.readdirSync(inbox())).toEqual(['run-1']);
  });

  it('a bad stop is set aside with its reason, once', () => {
    drop('run-1', { v: 2, comments: [] });
    expect(run().rejected).toEqual(['run-1: note.json: v must be 1']);
    expect(fs.readFileSync(path.join(inbox(), 'run-1.rejected', 'reason.txt'), 'utf8')).toBe('note.json: v must be 1\n');
    expect(run().rejected).toEqual([]);
    expect(added).toEqual([]);
  });

  it('a name already imported is refused, the first kept', () => {
    drop('run-1');
    run();
    drop('run-1');
    expect(run().rejected).toEqual(['run-1: already imported']);
    expect(added).toHaveLength(1);
  });

  it('a name the server does not make, a symlinked stop or inbox: left alone', () => {
    drop('.hidden');
    fs.symlinkSync(fs.mkdtempSync(path.join(dir, 'x-')), path.join(inbox(), 'linked'));
    expect(run()).toEqual({ imported: 0, rejected: [] });
    fs.rmSync(inbox(), { recursive: true });
    const elsewhere = path.join(dir, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, inbox());
    fs.renameSync(stop(), path.join(elsewhere, 'run-1'));
    expect(run()).toEqual({ imported: 0, rejected: [] });
  });

  it('a project without .nota-bene stays untouched', () => {
    expect(run()).toEqual({ imported: 0, rejected: [] });
    expect(fs.readdirSync(root)).toEqual([]);
  });
});

describe('a window', () => {
  const prevHome = process.env.NOTA_BENE_HOME;
  afterEach(() => {
    if (prevHome === undefined) delete process.env.NOTA_BENE_HOME; else process.env.NOTA_BENE_HOME = prevHome;
  });

  it('takes a stop already in its inbox into the comments its clients see', async () => {
    process.env.NOTA_BENE_HOME = path.join(dir, 'home');
    const dist = path.join(dir, 'dist');
    fs.mkdirSync(dist);
    fs.writeFileSync(path.join(dist, 'index.html'), '<h1>x</h1>');
    const proj = path.join(dir, 'proj');
    fs.mkdirSync(path.join(proj, '.nota-bene', 'inbox'), { recursive: true });
    fs.renameSync(stop(), path.join(proj, '.nota-bene', 'inbox', 'run-1'));
    const s = await agentServer({ insecureNoAuth: true, cwd: proj, port: 0, backend: fakeBackend([{ text: 'hello' }]), webDist: dist });
    try {
      const ws = new WebSocket(s.url.replace('http', 'ws') + '/ws');
      const events: ServerEvent[] = [];
      ws.on('message', (d) => events.push(JSON.parse(String(d)) as ServerEvent));
      const end = Date.now() + 3000;
      const items = () => events.flatMap((e) => (e.kind === 'comments' ? [e.items] : [])).at(-1) ?? [];
      while (!items().length && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
      ws.terminate();
      expect(items().map((c) => c.text)).toEqual(['the ramp hides the mine']);
    } finally {
      await s.close();
    }
  });

  it('a closed window leaves its inbox alone', async () => {
    process.env.NOTA_BENE_HOME = path.join(dir, 'home');
    const dist = path.join(dir, 'dist');
    fs.mkdirSync(dist);
    fs.writeFileSync(path.join(dist, 'index.html'), '<h1>x</h1>');
    const proj = path.join(dir, 'proj');
    const inbox = path.join(proj, '.nota-bene', 'inbox');
    fs.mkdirSync(inbox, { recursive: true });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const s = await agentServer({ insecureNoAuth: true, cwd: proj, port: 0, backend: fakeBackend([{ text: 'hello' }]), webDist: dist });
      await s.close();
      fs.renameSync(stop(), path.join(inbox, 'run-1'));
      vi.advanceTimersByTime(10_000);
      expect(fs.readdirSync(inbox)).toEqual(['run-1']);
    } finally {
      vi.useRealTimers();
    }
  });
});
