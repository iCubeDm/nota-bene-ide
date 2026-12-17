// Issue 776: every agent runs with its folder's profile, and a folder whose profile is gone runs no agent at all.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

// the agents' processes, as their backends start them: the options they get (the environment among them)
const spawned = vi.hoisted(() => [] as { env?: NodeJS.ProcessEnv }[]);
const rpc = vi.hoisted(() => class {
  closed = new Promise(() => {});
  constructor(o: { env?: NodeJS.ProcessEnv }) { spawned.push(o); }
  async request(): Promise<unknown> { return { account: null, requiresOpenaiAuth: false, sessions: [] }; }
  async close(): Promise<void> {}
});
vi.mock('./agent/codex/rpc.ts', () => ({ CodexRpc: rpc }));
vi.mock('./agent/acp/rpc.ts', async (real) => ({ ...await real<object>(), AcpRpc: rpc }));

const { backendFactory } = await import('./main.ts');
const { MAIN, ProfileMissingError, ProfileStore, profileDirs } = await import('./profiles.ts');
const { defaultProjectsDir } = await import('./sessions.ts');

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-profile-agents-')));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A state of its own (profiles.json and the profiles' folders), a Work profile and a project in it. */
function setup(name: string) {
  const base = path.join(tmp, name);
  const project = path.join(base, 'work-project');
  fs.mkdirSync(project, { recursive: true });
  const store = new ProfileStore(base);
  const work = store.create({ name: 'Work', colour: '#2fa37a' });
  store.assign(project, work.id);
  return { base, project, store, work: work.id, dirs: profileDirs(work.id, base)! };
}

describe('issue 776: agents run with their folder\'s profile', () => {
  it("backends builds a Claude agent with the profile's CLAUDE_CONFIG_DIR", () => {
    const { base, project, store, dirs } = setup('claude');
    const backends = backendFactory(store, base);
    expect(backends('claude', project).projectsDir).toBe(path.join(dirs.claude, 'projects'));
    // what its `! cmd` runs and idle check read too
    expect(backends('claude', project).env).toEqual({ CLAUDE_CONFIG_DIR: dirs.claude });
    expect(fs.statSync(dirs.claude).isDirectory()).toBe(true);
    // a folder in main runs in the server's own folders
    const other = path.join(base, 'personal');
    fs.mkdirSync(other);
    expect(store.profileOf(other)).toBe(MAIN);
    expect(backends('claude', other).projectsDir).toBe(defaultProjectsDir());
  });

  it('codex gets CODEX_HOME, omp its folder variable, both on top of the server\'s environment', async () => {
    const { base, project, store, dirs } = setup('native');
    const backends = backendFactory(store, base);
    spawned.length = 0;
    await backends('codex', project).account!();
    await backends('omp', project).listSessions();
    expect([backends('codex', project).env, backends('omp', project).env]).toEqual([{ CODEX_HOME: dirs.codex }, { PI_CODING_AGENT_DIR: dirs.omp }]);
    expect(spawned.map((o) => o.env?.CODEX_HOME)).toEqual([dirs.codex, undefined]);
    expect(spawned.map((o) => o.env?.PI_CODING_AGENT_DIR)).toEqual([undefined, dirs.omp]);
    for (const o of spawned) expect(o.env?.PATH).toBe(process.env.PATH);
  });

  it('a missing profile refuses: no agent of any kind, never main', () => {
    const { base, project, store, work } = setup('missing');
    const backends = backendFactory(store, base);
    // the profile's record is gone while the folder still names it
    const file = path.join(base, 'profiles.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...data, profiles: data.profiles.filter((p: { id: string }) => p.id !== work) }));
    for (const p of ['claude', 'codex', 'omp'] as const) {
      expect(() => backends(p, project)).toThrow(ProfileMissingError);
      expect(() => backends(p, project)).toThrow("This folder's profile is gone. Move the project to a profile from its Profile menu in the project list.");
    }
    // a torn file: every folder refuses, an unassigned one too
    fs.writeFileSync(file, '{');
    expect(() => backends('claude', path.join(base, 'elsewhere'))).toThrow(ProfileMissingError);
  });

  it('a store that cannot be read refuses as well', () => {
    const store = new ProfileStore(path.join(tmp, 'unreadable'));
    vi.spyOn(store, 'profileOf').mockImplementation(() => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); });
    expect(() => backendFactory(store, tmp)('claude', tmp)).toThrow(ProfileMissingError);
  });
});
