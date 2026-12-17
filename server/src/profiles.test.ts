import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { agentEnv, OMP_DIR_VAR, PALETTE, profileDirs, ProfileStore } from './profiles.ts';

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
