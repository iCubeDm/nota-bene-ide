import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STOP_MESSAGE, claudeUsage, dropInheritedLauncherEnv, takeFold, invocationCwd, launchTarget, parseArgs, stateLine, takePluginVersion, watchLauncher } from './main.ts';
import { saveSession, serverStateDir } from './state.ts';

const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-main-')));
// --continue reads the session registry: keep it in a temp NOTA_BENE_HOME, never the real ~/.nota-bene
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-main-home-'));
const prevHome = process.env.NOTA_BENE_HOME;
beforeAll(() => { process.env.NOTA_BENE_HOME = home; });
afterAll(() => {
  if (prevHome === undefined) delete process.env.NOTA_BENE_HOME; else process.env.NOTA_BENE_HOME = prevHome;
  fs.rmSync(cwd, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

describe('parseArgs', () => {
  it('defaults: cwd and 4777', () => {
    expect(parseArgs([], cwd)).toEqual({
      dir: cwd,
      port: 4777,
      resume: undefined,
      fork: false,
      new: false,
      continue: false,
      fake: undefined,
      allowOrigins: [],
    });
  });

  it('parses --port --resume --fake', () => {
    const r = parseArgs(['.', '--port', '4790', '--resume', 'abc', '--fake', 's.json'], cwd);
    expect(r).toMatchObject({ dir: cwd, port: 4790, resume: 'abc', fake: path.join(cwd, 's.json'), continue: false });
  });

  it('resolves --fake against the invocation cwd, like the project dir', () => {
    expect(parseArgs(['--fake', 'f/s.json'], cwd).fake).toBe(path.join(cwd, 'f/s.json'));
    expect(parseArgs(['--fake', '/abs/s.json'], cwd).fake).toBe(path.resolve(cwd, '/abs/s.json')); // Windows: on the drive of that cwd
  });

  it('rejects a non-numeric port', () => {
    expect(() => parseArgs(['--port', 'x'], cwd)).toThrow(/usage/i);
  });

  it('collects repeatable --allow-origin and --continue', () => {
    const r = parseArgs(['--allow-origin', 'http://a', '--allow-origin', 'http://b', '--continue'], cwd);
    expect(r.allowOrigins).toEqual(['http://a', 'http://b']);
    expect(r.continue).toBe(true);
  });
});

describe('launch options', () => {
  it('parses --fork and --new, and rejects --fork without --resume and --new with --resume', () => {
    expect(parseArgs(['--resume', 'a', '--fork'], cwd)).toMatchObject({ resume: 'a', fork: true });
    expect(parseArgs(['--new'], cwd)).toMatchObject({ new: true });
    expect(() => parseArgs(['--fork'], cwd)).toThrow(/--fork needs --resume/);
    expect(() => parseArgs(['--new', '--resume', 'a'], cwd)).toThrow(/--new/);
    // --home: no agent, so no folder and no session; a relaunch's --continue is let through
    expect(parseArgs(['--home', '--continue'], cwd)).toMatchObject({ home: true, dir: fs.realpathSync.native(os.homedir()) });
    for (const bad of [['--home', '.'], ['--home', '--new'], ['--home', '--resume', 'a']]) expect(() => parseArgs(bad, cwd)).toThrow(/--home/);
  });

  describe('launchTarget', () => {
    const projects = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-main-projects-'));
    fs.mkdirSync(path.join(projects, 'p1'));
    fs.writeFileSync(path.join(projects, 'p1', 'saved-id.jsonl'), '{}\n');
    afterAll(() => fs.rmSync(projects, { recursive: true, force: true }));
    const args = (extra: string[] = []) => parseArgs(extra, cwd);

    it('default resumes the saved session when its transcript exists', () => {
      saveSession(serverStateDir(), cwd, 'saved-id');
      expect(launchTarget(args(), serverStateDir(), projects)).toEqual({ resume: 'saved-id' });
      expect(launchTarget(args(['--continue']), serverStateDir(), projects)).toEqual({ resume: 'saved-id' });
    });

    it('default starts new when the transcript is gone, or nothing is saved', () => {
      saveSession(serverStateDir(), cwd, 'gone-id');
      expect(launchTarget(args(), serverStateDir(), projects)).toEqual({});
      saveSession(serverStateDir(), cwd, null);
      expect(launchTarget(args(), serverStateDir(), projects)).toEqual({});
    });

    it('a native provider (Codex, omp) resumes its saved session with no Claude transcript to check', () => {
      saveSession(serverStateDir(), cwd, 'gone-id');
      expect(launchTarget({ ...args(), native: true }, serverStateDir(), projects)).toEqual({ resume: 'gone-id' });
      expect(launchTarget({ ...args(['--new']), native: true }, serverStateDir(), projects)).toEqual({});
    });

    it('--new ignores the saved session', () => {
      saveSession(serverStateDir(), cwd, 'saved-id');
      expect(launchTarget(args(['--new']), serverStateDir(), projects)).toEqual({});
    });

    it('--resume wins over the saved session, and --fork rides along', () => {
      saveSession(serverStateDir(), cwd, 'saved-id');
      expect(launchTarget(args(['--resume', 'other']), serverStateDir(), projects)).toEqual({ resume: 'other' });
      expect(launchTarget(args(['--resume', 'other', '--fork']), serverStateDir(), projects)).toEqual({ resume: 'other', fork: true });
    });
  });
});

describe('invocationCwd', () => {
  it('prefers npm INIT_CWD, else cwd', () => {
    expect(invocationCwd({ INIT_CWD: '/x' }, '/y')).toBe('/x');
    expect(invocationCwd({}, '/y')).toBe('/y');
  });
});

describe('stateLine', () => {
  it('names the state dir taken from NOTA_BENE_HOME', () => {
    expect(stateLine()).toBe(`state: ${home}`);
  });
});

// issue 457: the server keeps the /nb plugin version for itself; the agent and `! cmd` runs it spawns do not inherit it
describe('takePluginVersion', () => {
  it('returns the version and takes it out of the environment', () => {
    const env: NodeJS.ProcessEnv = { NOTA_BENE_PLUGIN_VERSION: '1.7.1', OTHER: 'x' };
    expect(takePluginVersion(env)).toBe('1.7.1');
    expect(env).toEqual({ OTHER: 'x' });
  });
  it('undefined when the launcher said none or nothing', () => {
    const env: NodeJS.ProcessEnv = { NOTA_BENE_PLUGIN_VERSION: '' };
    expect(takePluginVersion(env)).toBeUndefined();
    expect(env).toEqual({});
    expect(takePluginVersion({})).toBeUndefined();
  });
});

describe('dropInheritedLauncherEnv', () => {
  it('keeps the launcher env when the launcher is our parent', () => {
    const env = { NOTA_BENE_LAUNCHER_PID: '100', NOTA_BENE_SUPERVISED: '1' };
    expect(dropInheritedLauncherEnv(env, 100)).toBe(false);
    expect(env).toEqual({ NOTA_BENE_LAUNCHER_PID: '100', NOTA_BENE_SUPERVISED: '1' });
  });
  it('drops env inherited from a window (a server started from a shell inside it)', () => {
    const env: NodeJS.ProcessEnv = { NOTA_BENE_LAUNCHER_PID: '100', NOTA_BENE_SUPERVISED: '1', NOTA_BENE_PLUGIN_VERSION: '1.0.0', OTHER: 'x' };
    expect(dropInheritedLauncherEnv(env, 555)).toBe(true);
    expect(env).toEqual({ OTHER: 'x' });
  });
  it('does nothing without a launcher pid', () => {
    const env: NodeJS.ProcessEnv = { NOTA_BENE_SUPERVISED: '1' };
    expect(dropInheritedLauncherEnv(env, 1)).toBe(false);
    expect(env).toEqual({ NOTA_BENE_SUPERVISED: '1' });
  });
});

describe('watchLauncher', () => {
  // the launcher's IPC channel, as a stand-in: no real process.exit may run in the test process
  const channel = () => Object.assign(new EventEmitter(), { channel: {} });
  it('with the IPC channel: stops on the stop message of the launcher, not on another message', () => {
    const proc = channel();
    let stops = 0;
    watchLauncher('100', () => stops++, 2000, proc);
    proc.emit('message', 'something else');
    expect(stops).toBe(0);
    proc.emit('message', STOP_MESSAGE);
    expect(stops).toBe(1);
  });
  it('without a launcher pid: watches nothing', () => {
    const proc = channel();
    watchLauncher(undefined, () => { throw new Error('stopped'); }, 2000, proc);
    expect(proc.listenerCount('disconnect') + proc.listenerCount('message')).toBe(0);
  });
});

it('epic 383: takeFold says whether the launcher asked for folding, and takes it out of the env', () => {
  const env: NodeJS.ProcessEnv = { NOTA_BENE_FOLD: '1' };
  expect(takeFold(env)).toBe(true);
  expect(env.NOTA_BENE_FOLD).toBeUndefined();
  expect(takeFold(env)).toBe(false);
});

describe('claudeUsage', () => {
  it('limit records of a work agent land in the work store', async () => {
    const { ProfileStore, profileDirs } = await import('./profiles.ts');
    const { UsageStore } = await import('./usage/store.ts');
    const store = new ProfileStore();
    const work = store.create({ name: 'Work', colour: '#336699' });
    const folder = path.join(cwd, 'work-app');
    fs.mkdirSync(folder);
    store.assign(folder, work.id);
    const stats = { context: null, cost: null, limits: { five_hour: { utilization: 42, resets_at: null } }, extra: null } as never;
    const usageOf = claudeUsage(store);
    usageOf(folder).onStats?.(stats);
    usageOf(cwd).onStats?.(stats);
    const records = async (dir: string) => (await new UsageStore('claude', dir).load()).map((r) => r.k);
    expect(await records(profileDirs(work.id)!.usage)).toEqual(['l']);
    expect(await records(path.join(home, 'usage'))).toEqual(['l']);
  });
});
