import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { breakLock, createOnce, LOCK, olderThan, settled, tryLock, updateJson, withLock, writeJsonAtomic } from './atomicFile.ts';

let dir: string;
const times = { ...LOCK };
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-atomic-')); });
afterEach(() => { Object.assign(LOCK, times); fs.rmSync(dir, { recursive: true, force: true }); });

const N = 150;
const self = new URL('./atomicFile.ts', import.meta.url).href;

/** A separate process adding `N` entries named `tag` to the list in `file`, one locked update each. */
const adder = (file: string, tag: string) => new Promise<number | null>((resolve) => {
  const code = `import { updateJson } from ${JSON.stringify(self)};
for (let i = 0; i < ${N}; i++) updateJson(${JSON.stringify(file)}, (d) => [...(Array.isArray(d) ? d : []), ${JSON.stringify(tag)} + i]);`;
  spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'inherit' }).on('exit', resolve);
});

it('two processes updating one file lose none of each other\'s entries', async () => {
  const file = path.join(dir, 'list.json');
  expect(await Promise.all([adder(file, 'a'), adder(file, 'b')])).toEqual([0, 0]);
  const got = JSON.parse(fs.readFileSync(file, 'utf8')) as string[];
  expect(got).toHaveLength(2 * N);
  expect(new Set(got).size).toBe(2 * N);
  expect(fs.readdirSync(dir)).toEqual(['list.json']); // no lock or tmp file left behind
}, 60_000);

it('a lock left by a dead holder, or held too long, is taken over', async () => {
  const file = path.join(dir, 'x.json');
  const dead = await new Promise<number>((resolve) => {
    const c = spawn(process.execPath, ['-e', '']);
    c.on('exit', () => resolve(c.pid!));
  });
  fs.writeFileSync(`${file}.lock`, `${dead} t0`);
  updateJson(file, () => ({ n: 1 }));
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ n: 1 });

  fs.writeFileSync(`${file}.lock`, `${process.ppid} t1`); // alive, but its lock is a minute old
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(`${file}.lock`, old, old);
  updateJson(file, (d) => ({ n: (d as { n: number }).n + 1 }));
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ n: 2 });
  expect(fs.existsSync(`${file}.lock`)).toBe(false);
});

it('update reads a missing or corrupt file as undefined, writes nothing for undefined, and releases on a throw', () => {
  const file = path.join(dir, 'p.json');
  const seen: unknown[] = [];
  updateJson(file, (d) => void seen.push(d));
  expect(fs.existsSync(file)).toBe(false);
  fs.writeFileSync(file, '{oops');
  updateJson(file, (d) => { seen.push(d); return { a: 1 }; }, { space: 2 });
  expect(seen).toEqual([undefined, undefined]);
  expect(fs.readFileSync(file, 'utf8')).toBe('{\n  "a": 1\n}');
  expect(() => updateJson(file, () => { throw new Error('no'); })).toThrow('no');
  expect(fs.existsSync(`${file}.lock`)).toBe(false);
});

it('writeJsonAtomic keeps the format asked for and leaves no tmp file', () => {
  const file = path.join(dir, 'w.json');
  writeJsonAtomic(file, [1], { space: 2, newline: true, mode: 0o600 });
  expect(fs.readFileSync(file, 'utf8')).toBe('[\n  1\n]\n');
  if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(fs.readdirSync(dir)).toEqual(['w.json']);
});

it('a lock with an mtime in the future counts as stale', () => {
  const file = path.join(dir, 'f.json');
  fs.writeFileSync(`${file}.lock`, `${process.ppid} t2`);
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(`${file}.lock`, later, later);
  updateJson(file, () => 1);
  expect(fs.readFileSync(file, 'utf8')).toBe('1');
});

it('a release leaves a lock that is no longer its own', () => {
  const file = path.join(dir, 'o.json');
  withLock(file, () => fs.writeFileSync(`${file}.lock`, `${process.ppid} theirs`)); // taken over meanwhile
  expect(fs.readFileSync(`${file}.lock`, 'utf8')).toBe(`${process.ppid} theirs`);
});

it('breaking a stale lock never touches the live one that replaced it', () => {
  const lock = path.join(dir, 'b.json.lock');
  fs.writeFileSync(lock, `${process.ppid} live`);
  const ino = fs.statSync(lock).ino;
  breakLock(lock, '999999 judged-stale');
  expect(fs.readFileSync(lock, 'utf8')).toBe(`${process.ppid} live`);
  expect(fs.statSync(lock).ino).toBe(ino); // not even moved aside and back
  expect(fs.readdirSync(dir)).toEqual(['b.json.lock']);
  breakLock(lock, `${process.ppid} live`);
  expect(fs.existsSync(lock)).toBe(false);
});

it('a wait is bounded: a lock that stays live past the cap is an error, not a hang', () => {
  Object.assign(LOCK, { waitMs: 200 });
  const file = path.join(dir, 'w.json');
  fs.writeFileSync(`${file}.lock`, `${process.ppid} busy`);
  const t = Date.now();
  expect(() => updateJson(file, () => 1)).toThrow(/lock/);
  expect(Date.now() - t).toBeLessThan(2000);
  expect(fs.existsSync(file)).toBe(false);
});

const noLinks = (code: string) => vi.spyOn(fs, 'linkSync').mockImplementation(() => { throw Object.assign(new Error(code), { code }); });
const deadPid = () => new Promise<number>((resolve) => {
  const c = spawn(process.execPath, ['-e', '']);
  c.on('exit', () => resolve(c.pid!));
});
const age = (file: string, ms: number) => {
  const t = new Date(Date.now() - ms);
  fs.utimesSync(file, t, t);
};

describe('createOnce', () => {
  for (const code of [null, 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS', 'EXDEV']) {
    it(`creates a file once, whole, never through a symlink${code ? ` (no hard links: link() → ${code})` : ''}`, () => {
      const spy = code ? noLinks(code) : null;
      try {
        const file = path.join(dir, 'secret');
        expect(createOnce(file, 'first', 0o600)).toBe(true);
        expect(createOnce(file, 'second', 0o600)).toBe(false);
        expect(fs.readFileSync(file, 'utf8')).toBe('first');
        if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        const out = path.join(dir, 'target');
        const link = path.join(dir, 'link');
        fs.symlinkSync(out, link); // dangling: an O_EXCL create must not make its target
        expect(createOnce(link, 'x')).toBe(false);
        expect(fs.existsSync(out)).toBe(false);
        expect(fs.readdirSync(dir).sort()).toEqual(['link', 'secret']); // no tmp file left
      } finally {
        spy?.mockRestore();
      }
    });
  }

  it('Windows: without hard links, anything already there (a dangling symlink too) is refused before the O_EXCL open', () => {
    const file = path.join(dir, 'w');
    fs.symlinkSync(path.join(dir, 'target'), file);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const spy = noLinks('ENOTSUP');
    const open = vi.spyOn(fs, 'openSync');
    try {
      expect(createOnce(file, 'x')).toBe(false);
      expect(open.mock.calls.filter(([p]) => p === file)).toEqual([]); // CREATE_NEW there would make the target
    } finally {
      Object.defineProperty(process, 'platform', platform);
      spy.mockRestore();
      open.mockRestore();
    }
    expect(fs.existsSync(path.join(dir, 'target'))).toBe(false);
  });

  it.each([0, 1])('a failed write (%i writes in) leaves no file behind, and an error other than "it is there" is thrown', (ok) => {
    const file = path.join(dir, 'f');
    const spy = noLinks('ENOTSUP');
    const real = fs.writeSync;
    let n = 0;
    const write = vi.spyOn(fs, 'writeSync').mockImplementation(((...a: Parameters<typeof fs.writeSync>) => {
      if (n++ < ok) return (real as (...b: unknown[]) => number)(...a);
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    }) as typeof fs.writeSync);
    try {
      expect(() => createOnce(file, 'x')).toThrow('ENOSPC');
    } finally {
      spy.mockRestore();
      write.mockRestore();
    }
    expect(n).toBe(ok + 1);
    expect(fs.readdirSync(dir)).toEqual([]);
    const busy = noLinks('EIO');
    try {
      expect(() => createOnce(file, 'x')).toThrow('EIO');
    } finally {
      busy.mockRestore();
    }
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('settled reads at once, waits about a second while the file is empty (being written), and throws what a bad read throws', () => {
    const file = path.join(dir, 's');
    const read = () => {
      const t = fs.readFileSync(file, 'utf8');
      if (!t) throw new Error('empty');
      return t;
    };
    fs.writeFileSync(file, 'done');
    expect(settled(file, read)).toBe('done');
    expect(() => settled(file, () => { throw new Error('bad'); })).toThrow('bad');
    fs.writeFileSync(file, '');
    const t = Date.now();
    expect(() => settled(file, read)).toThrow('empty');
    expect(Date.now() - t).toBeGreaterThan(800);
  });
});

describe('tryLock', () => {
  const lock = () => path.join(dir, 'x.lock');

  it('takes a free lock; its release removes it only while it is still its own', () => {
    const release = tryLock(lock(), 'mine');
    expect(release).toBeTypeOf('function');
    expect(fs.readFileSync(lock(), 'utf8')).toBe('mine');
    expect(tryLock(lock(), 'other')).toBeNull(); // this process lives: held
    fs.writeFileSync(lock(), `${process.ppid} theirs`); // taken over meanwhile
    release!();
    expect(fs.readFileSync(lock(), 'utf8')).toBe(`${process.ppid} theirs`);
    fs.rmSync(lock());
    const again = tryLock(lock())!;
    again();
    again();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('breaks the lock of a dead pid at once, and one past the limit or dated ahead either way', async () => {
    fs.writeFileSync(lock(), `${await deadPid()} t`);
    tryLock(lock(), 'a')!();
    fs.writeFileSync(lock(), `${process.ppid} t`);
    age(lock(), 61_000);
    expect(tryLock(lock(), 'b', olderThan(60_000))).toBeTypeOf('function');
    fs.writeFileSync(lock(), `${process.ppid} t`);
    age(lock(), -61_000);
    expect(tryLock(lock(), 'c', olderThan(60_000))).toBeTypeOf('function');
  });

  it.each(['', 'garbage', '0 t'])('a fresh lock holding %j is held (being written, or not ours to judge), and broken once old', (text) => {
    fs.writeFileSync(lock(), text);
    expect(tryLock(lock(), 'a', olderThan(60_000))).toBeNull();
    expect(fs.readFileSync(lock(), 'utf8')).toBe(text);
    age(lock(), 61_000);
    expect(tryLock(lock(), 'a', olderThan(60_000))).toBeTypeOf('function');
  });

  it('a directory there (an older launcher\'s lock) is held while fresh and broken once old', () => {
    fs.mkdirSync(lock());
    fs.writeFileSync(path.join(lock(), 'pid'), String(process.ppid));
    expect(tryLock(lock(), 'a', olderThan(60_000))).toBeNull();
    age(lock(), 61_000);
    expect(tryLock(lock(), 'a', olderThan(60_000))).toBeTypeOf('function');
    expect(fs.readFileSync(lock(), 'utf8')).toBe('a');
  });

  it('an older launcher\'s directory lock of a dead owner is broken at once', async () => {
    fs.mkdirSync(lock());
    fs.writeFileSync(path.join(lock(), 'pid'), String(await deadPid()));
    expect(tryLock(lock(), 'a', olderThan(60_000))).toBeTypeOf('function');
  });

  it('breaking never removes a directory lock that holds another pid than the one judged', () => {
    fs.mkdirSync(lock());
    fs.writeFileSync(path.join(lock(), 'pid'), String(process.ppid)); // recreated by a live older launcher
    expect(breakLock(lock(), null)).toBe(false);
    expect(breakLock(lock(), '999999')).toBe(false);
    expect(fs.readFileSync(path.join(lock(), 'pid'), 'utf8')).toBe(String(process.ppid));
    expect(breakLock(lock(), String(process.ppid))).toBe(true);
    expect(fs.existsSync(lock())).toBe(false);
  });

  it('a judge of its own decides what is stale', () => {
    fs.writeFileSync(lock(), '{"pid":1}');
    expect(tryLock(lock(), 'a', () => false)).toBeNull();
    expect(tryLock(lock(), 'a', (text) => text === '{"pid":1}')).toBeTypeOf('function');
  });

  it('works without hard links (EXDEV)', () => {
    const spy = noLinks('EXDEV');
    try {
      const release = tryLock(lock(), 'mine')!;
      expect(tryLock(lock(), 'other')).toBeNull();
      release();
      expect(fs.readdirSync(dir)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});
