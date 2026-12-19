import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CutError, findFfmpeg } from './ffmpeg.ts';
import { CutReverse } from './reverse.ts';

let root: string;
const made: CutReverse[] = [];
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-cut-reverse-'))); });
afterEach(() => {
  vi.useRealTimers();
  while (made.length) made.pop()!.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});
const make = (o: Partial<ConstructorParameters<typeof CutReverse>[0]> = {}) => {
  const r = new CutReverse({ root: () => root, ffmpeg: () => findFfmpeg(), ...o });
  made.push(r);
  return r;
};
const refused = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof CutError) return [e.status, e.code];
    throw e;
  }
  throw new Error('not refused');
};
const until = async <T,>(f: () => Promise<T | null>, ms = 10_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v !== null) return v;
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
};

// a stand-in ffmpeg: asked for a file's streams (no output) it names them by the file's text (AV, A; BIG: a 4K picture at 60 fps); making a copy it
// logs the call and writes its arguments as the copy, or hangs (HANG), fails (FAIL) or waits for a file `go` beside it (WAIT)
const FAKE = `#!/usr/bin/env node
const fs = require('fs'); const path = require('path');
const a = process.argv.slice(2);
const body = fs.readFileSync(a[a.indexOf('-i') + 1], 'utf8');
if (!a.includes('-f')) {
  if (body.startsWith('[')) { process.stderr.write('  Stream #0:0: Video: h264\\n  Stream #0:1: Audio: aac\\n'); process.exit(1); } // a copy it made
  process.stderr.write((body.includes('V') ? '  Stream #0:0: Video: h264' + (body.includes('BIG') ? ', yuv420p, 3840x2160, 60 fps' : '') + '\\n' : '') + (body.includes('A') ? '  Stream #0:1: Audio: aac\\n' : ''));
  process.exit(1);
}
fs.appendFileSync(path.join(__dirname, 'copies.log'), process.pid + '\\n');
if (body.startsWith('HANG')) setInterval(() => {}, 1000);
else if (body.startsWith('FAIL')) process.exit(1);
else if (body.startsWith('WAIT')) { const t = setInterval(() => { if (fs.existsSync(path.join(__dirname, 'go'))) { clearInterval(t); fs.writeFileSync(a[a.length - 1], JSON.stringify(a)); } }, 10); }
else fs.writeFileSync(a[a.length - 1], JSON.stringify(a));
`;

describe('CutReverse', () => {
  it('refuses a bad part, a path outside the project, a file that is not video or sound, a missing one; nothing runs without ffmpeg', async () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'x');
    fs.writeFileSync(path.join(root, 'a.mp4'), 'x');
    const r = make();
    expect(await refused(r.get('a.mp4', 2, 1))).toEqual([400, 'bad-part']);
    expect(await refused(r.get('a.mp4', -1, 1))).toEqual([400, 'bad-part']);
    expect(await refused(r.get('../x.mp4', 0, 1))).toEqual([403, 'outside-project']);
    expect(await refused(r.get('a.txt', 0, 1))).toEqual([400, 'not-media']);
    expect(await refused(r.get('gone.mp4', 0, 1))).toEqual([404, 'not-found']);
    expect(await refused(make({ ffmpeg: () => null }).get('a.mp4', 0, 1))).toEqual([501, 'no-ffmpeg']);
    expect(fs.existsSync(path.join(root, '.nota-bene'))).toBe(false);
  });

  describe('with a stand-in ffmpeg', () => {
    let bin: string;
    const copies = () => { try { return fs.readFileSync(path.join(path.dirname(bin), 'copies.log'), 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };
    const media = (name: string, body: string) => fs.writeFileSync(path.join(root, name), body);
    beforeEach(() => {
      bin = path.join(root, 'bin', 'ffmpeg');
      fs.mkdirSync(path.dirname(bin));
      fs.writeFileSync(bin, FAKE, { mode: 0o755 });
    });

    it('makes a copy once per source version and part, into the project\'s .nota-bene kept out of git', async () => {
      media('a.mp4', 'AV');
      const r = make({ ffmpeg: () => bin });
      expect(await r.get('a.mp4', 1, 3)).toBeNull(); // started
      expect(await r.get('a.mp4', 1, 3)).toBeNull(); // still making: no second copy
      const out = await until(() => r.get('a.mp4', 1, 3));
      expect(out).toMatch(/^\.nota-bene\/reverse\/[0-9a-f]{32}\.mp4$/);
      expect(fs.readFileSync(path.join(root, '.nota-bene', '.gitignore'), 'utf8')).toBe('*\n');
      const args = JSON.parse(fs.readFileSync(path.join(root, out), 'utf8')) as string[];
      expect(args.slice(args.indexOf('-ss'), args.indexOf('-i') + 2)).toEqual(['-ss', '1', '-t', '2', '-i', path.join(root, 'a.mp4')]);
      // scaled down to fit 1280×720 before reverse holds the frames
      expect(args[args.indexOf('-vf') + 1]).toMatch(/^scale=.*1280.*720.*,format=yuv420p,reverse$/); // 8-bit before it holds the frames
      expect(args[args.indexOf('-af') + 1]).toBe('areverse');
      expect(await r.get('a.mp4', 1, 3)).toBe(out);
      expect(copies()).toBe(1);
      // a server started again finds it on disk
      expect(await make({ ffmpeg: () => bin }).get('a.mp4', 1, 3)).toBe(out);
      expect(copies()).toBe(1);
      // another part, or the source changed: another copy
      const other = await until(() => r.get('a.mp4', 0, 3));
      expect(other).not.toBe(out);
      const t = new Date(Date.now() + 5000);
      fs.utimesSync(path.join(root, 'a.mp4'), t, t);
      expect(await until(() => r.get('a.mp4', 1, 3))).not.toBe(out);
      expect(copies()).toBe(3);
    });

    it('a sound gets an m4a without picture; a failed copy is remembered for that source version; the newest 24 stay', async () => {
      media('s.wav', 'A');
      media('bad.mp4', 'FAIL AV');
      const r = make({ ffmpeg: () => bin });
      const s = await until(() => r.get('s.wav', 0, 1));
      expect(s).toMatch(/\.m4a$/);
      const args = JSON.parse(fs.readFileSync(path.join(root, s), 'utf8')) as string[];
      expect(args).toContain('-vn');
      expect(args).not.toContain('-ss'); // from 0
      await r.get('bad.mp4', 0, 1);
      expect(await until(() => refused(r.get('bad.mp4', 0, 1)).catch(() => null))).toEqual([422, 'failed']);
      expect(await refused(r.get('bad.mp4', 0, 1))).toEqual([422, 'failed']);
      expect(copies()).toBe(2);
      // 23 older copies fill the folder up to 24: the next copy pushes out the oldest
      const dir = path.join(root, '.nota-bene', 'reverse');
      const hourAgo = Date.now() / 1000 - 3600;
      for (let i = 0; i < 23; i++) {
        fs.writeFileSync(path.join(dir, `old${i}.mp4`), '');
        fs.utimesSync(path.join(dir, `old${i}.mp4`), hourAgo + i, hourAgo + i);
      }
      await until(() => r.get('s.wav', 0, 2));
      expect(fs.readdirSync(dir).filter((n) => !n.startsWith('.'))).toHaveLength(24);
      expect(fs.existsSync(path.join(dir, 'old0.mp4'))).toBe(false);
      expect(fs.existsSync(path.join(root, s))).toBe(true);
    });

    it('a waiting part no longer asked for is dropped: only the parts the page still polls are made', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      media('slow.mp4', 'WAIT AV');
      media('b.mp4', 'AV');
      const r = make({ ffmpeg: () => bin });
      await r.get('slow.mp4', 0, 1);
      for (const to of [1, 1.5, 2, 2.5, 3]) expect(await r.get('b.mp4', 0, to)).toBeNull();
      vi.setSystemTime(Date.now() + 6000); // past the 5 s a waiting part lives without being asked for
      // two parts of one source still asked for (two halves of a split) are both made
      for (const to of [2.5, 3]) expect(await r.get('b.mp4', 0, to)).toBeNull();
      fs.writeFileSync(path.join(path.dirname(bin), 'go'), '');
      const [a, b] = await Promise.all([until(() => r.get('b.mp4', 0, 3)), until(() => r.get('b.mp4', 0, 2.5))]);
      expect([a, b].every((x) => /\.mp4$/.test(x))).toBe(true);
      expect(copies()).toBe(3); // the slow one and the two still asked for
    });

    it('a part too long to hold in memory is refused; a video on an audio track gets its sound alone', async () => {
      media('big.mp4', 'BIG AV');
      media('a.mp4', 'AV');
      const r = make({ ffmpeg: () => bin });
      await r.get('big.mp4', 0, 600);
      expect(await until(() => refused(r.get('big.mp4', 0, 600)).catch(() => null))).toEqual([422, 'too-long']);
      expect(copies()).toBe(0);
      const s = await until(() => r.get('a.mp4', 0, 1, true));
      expect(s).toMatch(/\.m4a$/);
      expect(JSON.parse(fs.readFileSync(path.join(root, s), 'utf8'))).toContain('-vn');
      expect(await until(() => r.get('a.mp4', 0, 1))).toMatch(/\.mp4$/); // its picture too: another copy
    });

    it('one copy at a time; a copy that takes too long is stopped and answers timeout', async () => {
      media('slow.mp4', 'HANG AV');
      media('b.mp4', 'AV');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      const r = make({ ffmpeg: () => bin });
      await r.get('slow.mp4', 0, 1);
      await r.get('b.mp4', 0, 1);
      await until(async () => (copies() > 0 ? true : null)); // the first copy has started, however slow a cold start is
      expect(copies()).toBe(1); // b waits
      await vi.advanceTimersByTimeAsync(10 * 60_000); // a copy's time is up
      expect(await until(() => refused(r.get('slow.mp4', 0, 1)).catch(() => null))).toEqual([504, 'timeout']);
      expect(await until(() => r.get('b.mp4', 0, 1))).toMatch(/\.mp4$/);
    });
  });

  const real = findFfmpeg();
  it.skipIf(!real)('the copy runs the part backwards, picture and sound', async () => {
    const ff = (...args: string[]) => execFileSync(real!, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
    // 1 s red then 1 s blue, with a tone that is quiet then loud
    ff('-f', 'lavfi', '-i', 'color=c=red:size=32x32:rate=10:duration=1', '-f', 'lavfi', '-i', 'color=c=blue:size=32x32:rate=10:duration=1',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-filter_complex', '[0][1]concat=n=2:v=1:a=0[v];[2]volume=0.05[q];[3]volume=0.9[l];[q][l]concat=n=2:v=0:a=1[a]',
      '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(root, 'rb.mp4'));
    const r = make();
    // a part past the source's end: ffmpeg writes a copy without frames, which is refused, not served
    await r.get('rb.mp4', 30, 35);
    expect(await until(() => refused(r.get('rb.mp4', 30, 35)).catch(() => null), 60_000)).toEqual([422, 'failed']);
    expect(fs.readdirSync(path.join(root, '.nota-bene', 'reverse'))).toEqual([]);
    const out = path.join(root, await until(() => r.get('rb.mp4', 0, 2), 60_000));
    const firstPixel = execFileSync(real!, ['-hide_banner', '-loglevel', 'error', '-i', out, '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']);
    expect(firstPixel[2]!).toBeGreaterThan(firstPixel[0]!); // blue first
    // loud first now
    const peak = (...at: string[]) => {
      const pcm = execFileSync(real!, ['-hide_banner', '-loglevel', 'error', ...at, '-i', out, '-t', '0.5', '-ac', '1', '-f', 's16le', 'pipe:1']);
      let max = 0;
      for (let i = 0; i + 1 < pcm.length; i += 2) max = Math.max(max, Math.abs(pcm.readInt16LE(i)));
      return max;
    };
    expect(peak()).toBeGreaterThan(5 * peak('-ss', '1.4'));
  }, 60_000);
});
