import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { agentEnv, claudeAuthEnv, claudeEnv, MAIN, OMP_DIR_VAR, PALETTE, profileDirs, ProfileStore } from './profiles.ts';
import { forgetRecent, recordRecent } from './recent.ts';

// a folder under `denied` cannot be resolved (EACCES on an ancestor, as some systems answer)
const denied = vi.hoisted(() => ({ path: '' }));
vi.mock('./platform.ts', async (orig) => {
  const real = await orig<typeof import('./platform.ts')>();
  return {
    ...real,
    realpathNative: (p: string) => {
      if (denied.path && p.startsWith(denied.path)) throw Object.assign(new Error(`EACCES: ${p}`), { code: 'EACCES' });
      return real.realpathNative(p);
    },
  };
});

let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.NOTA_BENE_HOME;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-profiles-')));
  process.env.NOTA_BENE_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.NOTA_BENE_HOME; else process.env.NOTA_BENE_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true });
});
const file = () => path.join(home, 'profiles.json');

it('list() on a fresh state has only main', () => {
  expect(new ProfileStore().list()).toEqual([{ id: 'main', name: 'Personal', colour: PALETTE[0] }]);
});

it('create then profileOf after assign', () => {
  const s = new ProfileStore();
  const w = s.create({ name: 'Work', colour: PALETTE[1] });
  expect(w.id).toMatch(/^[a-z2-7]{6}$/);
  expect(s.list().map((p) => p.id)).toEqual(['main', w.id]);
  s.assign('/tmp/x/work-api', w.id);
  expect(s.profileOf('/tmp/x/work-api')).toBe(w.id);
  expect(s.profileOf('/tmp/x/other')).toBe('main');
  expect(s.foldersOf(w.id)).toEqual([path.join(fs.realpathSync.native('/tmp'), 'x', 'work-api')]);
  s.assign('/tmp/x/work-api', 'main');
  expect(s.profileOf('/tmp/x/work-api')).toBe('main');
  expect(s.foldersOf(w.id)).toEqual([]);
});

it('profileOf follows the real path', () => {
  const s = new ProfileStore();
  const w = s.create({ name: 'Work', colour: PALETTE[1] });
  const target = path.join(home, 'target');
  const link = path.join(home, 'link');
  fs.mkdirSync(target);
  fs.symlinkSync(target, link);
  s.assign(link, w.id);
  expect(s.profileOf(target)).toBe(w.id);
  expect(s.profileOf(link)).toBe(w.id);
});

it('a folder assigned before it exists keeps its profile once it is created, under a symlinked ancestor', () => {
  const s = new ProfileStore();
  const w = s.create({ name: 'Work', colour: PALETTE[1] });
  const real = path.join(home, 'real');
  const link = path.join(home, 'link');
  fs.mkdirSync(real);
  fs.symlinkSync(real, link);
  const via = path.join(link, 'sub', 'new');
  s.assign(via, w.id);
  fs.mkdirSync(via, { recursive: true });
  expect(s.profileOf(via)).toBe(w.id);
  expect(s.profileOf(path.join(real, 'sub', 'new'))).toBe(w.id);
});

it('profileOf is missing for a removed profile or a torn file', () => {
  const s = new ProfileStore();
  const w = s.create({ name: 'Work', colour: PALETTE[1] });
  s.assign('/tmp/x/work-api', w.id);
  s.remove(w.id);
  expect(s.get(w.id)).toBeNull();
  expect(s.profileOf('/tmp/x/work-api')).toBe('missing');
  expect(s.profileOf('/tmp/x/other')).toBe('main');
  fs.writeFileSync(file(), '{');
  expect(s.profileOf('/tmp/x/work-api')).toBe('missing');
  expect(s.profileOf('/tmp/x/other')).toBe('missing'); // refuse rather than guess
  expect(() => s.create({ name: 'Play', colour: PALETTE[2] })).toThrow();
  expect(fs.readFileSync(file(), 'utf8')).toBe('{'); // a write never overwrites what it could not read
});

it('remove(main) throws; main can be renamed', () => {
  const s = new ProfileStore();
  expect(() => s.remove('main')).toThrow();
  expect(s.update('main', { name: 'Home' })).toEqual({ id: 'main', name: 'Home', colour: PALETTE[0] });
  expect(s.list()[0].name).toBe('Home');
  expect(s.update(s.create({ name: 'Work', colour: PALETTE[1] }).id, { colour: PALETTE[2] }).colour).toBe(PALETTE[2]);
  expect(() => s.update('nope', { name: 'x' })).toThrow();
  expect(() => s.assign('/tmp/x/a', 'nope')).toThrow();
});

it('propose: siblings agree', () => {
  const s = new ProfileStore();
  const w = s.create({ name: 'Work', colour: PALETTE[1] });
  const p = s.create({ name: 'Play', colour: PALETTE[2] });
  expect(s.propose('/tmp/x/new')).toBe('main');
  s.assign('/tmp/x/a', w.id);
  expect(s.propose('/tmp/x/new')).toBe(w.id);
  s.assign('/tmp/x/b', w.id);
  s.assign('/tmp/y/c', p.id);
  expect(s.propose('/tmp/x/new')).toBe(w.id);
  s.assign('/tmp/x/c', p.id);
  expect(s.propose('/tmp/x/new')).toBe('main');
});

it('migrate: every project opened before is main\'s by record, once; a folder opened later has none until placed', () => {
  recordRecent(home, '/tmp/x/old', 'claude');
  const s = new ProfileStore();
  expect(s.fixed('/tmp/x/old')).toBeNull(); // not yet: reads never write
  s.migrate();
  expect(s.fixed('/tmp/x/old')).toBe(MAIN);
  recordRecent(home, '/tmp/x/later', 'claude');
  s.migrate();
  expect(s.fixed('/tmp/x/later')).toBeNull();
  s.place('/tmp/x/later', MAIN);
  expect(s.fixed('/tmp/x/later')).toBe(MAIN);
});

it('migrate: a forgotten project gets no record (a delete may have released it from a work profile): it reopens as new', () => {
  recordRecent(home, '/tmp/x/old', 'claude');
  forgetRecent(home, '/tmp/x/old');
  const s = new ProfileStore();
  s.migrate();
  expect(s.fixed('/tmp/x/old')).toBeNull();
});

it('the first write migrates before it changes anything: an old project keeps main', () => {
  recordRecent(home, '/tmp/x/old', 'claude');
  const s = new ProfileStore();
  const w = s.create({ name: 'Work', colour: PALETTE[1] });
  s.place('/tmp/x/old', w.id);
  s.place('/tmp/x/new', w.id);
  expect([s.profileOf('/tmp/x/old'), s.profileOf('/tmp/x/new')]).toEqual([MAIN, w.id]);
});

it('main keeps a record; a remove that releases folders drops theirs: they reopen as new, their profile chosen again', () => {
  const s = new ProfileStore();
  const w = s.create({ name: 'Work', colour: PALETTE[1] });
  const p = s.create({ name: 'Play', colour: PALETTE[2] });
  s.assign('/tmp/x/a', w.id);
  s.assign('/tmp/x/b', w.id);
  s.assign('/tmp/x/a', MAIN);
  s.assign('/tmp/x/c', p.id);
  s.remove(w.id, ['/tmp/x/b']);
  expect([s.fixed('/tmp/x/a'), s.fixed('/tmp/x/b')]).toEqual([MAIN, null]);
  expect(s.profileOf('/tmp/x/b')).toBe(MAIN); // nothing runs it meanwhile; if it did, as a folder with no record
  s.assign('/tmp/x/a', p.id);
  expect(s.propose('/tmp/x/b')).toBe(p.id); // its neighbours decide
});

it('sameAs: a folder of the same profile; never one of a gone profile or an unreadable store', () => {
  const s = new ProfileStore();
  const w = s.create({ name: 'Work', colour: PALETTE[1] });
  s.assign('/tmp/x/a', w.id);
  s.assign('/tmp/x/b', w.id);
  s.assign('/tmp/x/c', MAIN);
  const work = s.sameAs('/tmp/x/a');
  expect([work('/tmp/x/b'), work('/tmp/x/c'), work('/tmp/x/new')]).toEqual([true, false, false]);
  expect(s.sameAs('/tmp/x/c')('/tmp/x/new')).toBe(true);
  s.remove(w.id);
  expect(s.sameAs('/tmp/x/a')('/tmp/x/b')).toBe(false);
  fs.writeFileSync(file(), '{');
  expect(s.sameAs('/tmp/x/c')('/tmp/x/c')).toBe(false);
});

it('a folder that cannot be resolved has no profile: profileOf, sameAs and tagOf answer so, never throw', () => {
  const s = new ProfileStore();
  s.assign('/tmp/x/c', MAIN);
  const locked = path.join(home, 'locked', 'a');
  fs.mkdirSync(locked, { recursive: true });
  denied.path = path.dirname(locked);
  try {
    expect(s.profileOf(locked)).toBe('missing');
    expect(s.sameAs('/tmp/x/c')(locked)).toBe(false);
    expect(s.sameAs(locked)('/tmp/x/c')).toBe(false);
    expect(s.tagOf(locked)).toBeUndefined();
    expect(() => s.resolve(locked)).toThrow(/profile is gone/);
  } finally {
    denied.path = '';
  }
});

it('tagOf: none from an unreadable store', () => {
  const s = new ProfileStore();
  expect(s.tagOf('/tmp/x/a')).toMatchObject({ id: MAIN });
  fs.writeFileSync(file(), '{');
  expect(s.tagOf('/tmp/x/a')).toBeUndefined();
});

it('agentEnv', () => {
  const s = new ProfileStore();
  const w = s.create({ name: 'Work', colour: PALETTE[1] });
  expect(agentEnv('main', 'claude')).toEqual({});
  expect(profileDirs('main')).toBeNull();
  const base = path.join(home, 'profiles', w.id);
  expect(profileDirs(w.id)).toEqual({ claude: `${base}/claude`, codex: `${base}/codex`, omp: `${base}/omp`, usage: `${base}/usage` });
  expect(agentEnv(w.id, 'claude')).toEqual({ CLAUDE_CONFIG_DIR: `${base}/claude` });
  expect(fs.statSync(`${base}/claude`).isDirectory()).toBe(true);
  expect(agentEnv(w.id, 'codex')).toEqual({ CODEX_HOME: `${base}/codex` });
  expect(OMP_DIR_VAR).toBe('PI_CODING_AGENT_DIR');
  expect(agentEnv(w.id, 'omp')).toEqual({ [OMP_DIR_VAR]: `${base}/omp` });
  expect(fs.statSync(`${base}/omp`).isDirectory()).toBe(true);
  expect(() => profileDirs('../x')).toThrow();
});

it('logins start with an unnamed default', () => {
  expect(new ProfileStore().logins(MAIN)).toEqual([{ id: 'default', name: '' }]);
});

it('claudeEnv: default has no storage variable; another login has its own folder', () => {
  const s = new ProfileStore();
  const work = s.create({ name: 'Work', colour: PALETTE[1] });
  const base = home;
  expect(claudeEnv(MAIN, 'default', base)).toEqual({});
  expect(Object.keys(claudeEnv(work.id, 'default', base))).toEqual(['CLAUDE_CONFIG_DIR']);
  const dir = claudeEnv(work.id, 'l2', base).CLAUDE_SECURESTORAGE_CONFIG_DIR;
  expect(dir).toBe(path.join(base, 'logins', work.id, 'l2'));
  expect(fs.statSync(dir).isDirectory()).toBe(true);
  expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  expect(claudeEnv(MAIN, 'l2', base)).toEqual({ CLAUDE_SECURESTORAGE_CONFIG_DIR: path.join(base, 'logins', MAIN, 'l2') });
  expect(() => claudeEnv(MAIN, '../x', base)).toThrow();
});

it("claudeAuthEnv: an added login's account record stays in its own folder; default signs in as the agent runs", () => {
  const s = new ProfileStore();
  const work = s.create({ name: 'Work', colour: PALETTE[1] });
  const base = home;
  expect(claudeAuthEnv(MAIN, 'default', base)).toEqual({});
  expect(claudeAuthEnv(work.id, 'default', base)).toEqual(claudeEnv(work.id, 'default', base));
  for (const id of [MAIN, work.id]) {
    const dir = path.join(base, 'logins', id, 'l2');
    expect(claudeAuthEnv(id, 'l2', base)).toEqual({ CLAUDE_CONFIG_DIR: dir, CLAUDE_SECURESTORAGE_CONFIG_DIR: dir });
  }
});

it('a pick of a removed login is default', () => {
  const s = new ProfileStore();
  s.addLogin(MAIN, { id: 'l2', name: 'b@x' });
  s.setPick('/tmp/p', 'l2');
  expect(s.pick('/tmp/p')).toBe('l2');
  s.removeLogin(MAIN, 'l2');
  expect(s.pick('/tmp/p')).toBe('default');
  s.setPick('/tmp/q', 'never');
  expect(s.pick('/tmp/q')).toBe('default');
});

it('removing default keeps it, unnamed and signed out until a sign-in names it again', () => {
  const s = new ProfileStore();
  s.addLogin(MAIN, { id: 'default', name: 'a@x' });
  s.addLogin(MAIN, { id: 'l2', name: 'b@x' });
  expect(s.logins(MAIN).map((l) => l.name)).toEqual(['a@x', 'b@x']);
  s.removeLogin(MAIN, 'default');
  expect(s.logins(MAIN)[0]).toEqual({ id: 'default', name: '', signedOut: true });
  expect(s.logins(MAIN)).toHaveLength(2);
  s.addLogin(MAIN, { id: 'default', name: 'c@x' });
  expect(s.logins(MAIN)[0]).toEqual({ id: 'default', name: 'c@x' });
});

it('noteUsage keeps the last reading', () => {
  const s = new ProfileStore();
  s.noteUsage(MAIN, 'default', { h5: 10, week: 20, at: 1 });
  s.noteUsage(MAIN, 'default', { h5: 30, at: 2 });
  expect(s.logins(MAIN)[0].usage).toEqual({ h5: 30, at: 2 });
});

it('a torn logins field reads as phase 1', () => {
  const s = new ProfileStore();
  fs.writeFileSync(file(), '{"version":2,"profiles":[{"id":"w","name":"W","colour":"#c7457a","logins":[{"id":"../x"}]}],"folders":{}}');
  expect(s.list()).toEqual([{ id: 'main', name: 'Personal', colour: PALETTE[0] }]);
  expect(s.profileOf('/tmp/x/a')).toBe('missing');
});

it('Codex logins are a list of their own, picked for the whole profile', () => {
  const s = new ProfileStore();
  expect(s.logins(MAIN, 'codex')).toEqual([{ id: 'default', name: '' }]);
  s.addLogin(MAIN, { id: 'c2', name: 'b@example.com', plan: 'plus' }, 'codex');
  expect(s.logins(MAIN).map((l) => l.id)).toEqual(['default']);
  expect(s.codexPick(MAIN)).toBe('default');
  s.setCodexPick(MAIN, 'c2');
  expect(s.codexPick(MAIN)).toBe('c2');
  s.noteUsage(MAIN, 'c2', { h5: 5, at: 1 }, 'codex');
  expect(s.logins(MAIN, 'codex')[1]!.usage).toEqual({ h5: 5, at: 1 });
  expect(s.twinOf(MAIN, 'c3', { name: 'b@example.com' }, 'codex')?.id).toBe('c2');
  expect(s.twinOf(MAIN, 'c3', { name: 'b@example.com' })).toBeUndefined();
  // the active one signed out leaves none picked, not default, whose sign-in is not what CODEX_HOME holds
  s.removeLogin(MAIN, 'c2', 'codex');
  expect(s.codexPick(MAIN)).toBe('');
  expect(s.logins(MAIN, 'codex')).toEqual([{ id: 'default', name: '' }]);
  s.setCodexPick(MAIN, 'gone');
  expect(s.codexPick(MAIN)).toBe('default');
});

it('a file of before Codex logins reads; a torn Codex field does not', () => {
  const s = new ProfileStore();
  fs.writeFileSync(file(), '{"version":2,"profiles":[{"id":"w","name":"W","colour":"#c7457a","logins":[{"id":"default","name":"a@x"}]}],"folders":{}}');
  expect(s.logins('w', 'codex')).toEqual([{ id: 'default', name: '' }]);
  expect(s.codexPick('w')).toBe('default');
  fs.writeFileSync(file(), '{"version":2,"profiles":[{"id":"w","name":"W","colour":"#c7457a","codexLogins":[{"id":"../x","name":""}]}],"folders":{}}');
  expect(s.profileOf('/tmp/x/a')).toBe('missing');
  fs.writeFileSync(file(), '{"version":2,"profiles":[{"id":"w","name":"W","colour":"#c7457a","codexPick":7}],"folders":{}}');
  expect(s.profileOf('/tmp/x/a')).toBe('missing');
});
