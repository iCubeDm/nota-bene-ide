// Every agent runs with its folder's profile, and a folder whose profile is gone runs no agent at all.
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
// Claude's sign-ins, as its backend starts them: the environment each reads and its `done`
const signIns = vi.hoisted(() => [] as { env?: () => Record<string, string>; done: () => void }[]);
vi.mock('./agent/claude/login.ts', async (real) => ({
  ...await real<object>(),
  claudeLogin: (_bin: unknown, env?: () => Record<string, string>) => ({
    start: async (done: () => void) => (signIns.push({ env, done }), { url: 'https://claude.ai/x' }),
    code: async () => {},
  }),
  claudeIdentity: async () => ({ name: 'b@x', org: 'Org', plan: 'team' }),
}));

const { backendFactory, claudeUsage } = await import('./main.ts');
const { MAIN, ProfileMissingError, ProfileStore, profileDirs } = await import('./profiles.ts');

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
    // what its sessions, its `! cmd` runs and its idle check read
    expect(backends('claude', project).env!()).toEqual({ CLAUDE_CONFIG_DIR: dirs.claude });
    expect(fs.statSync(dirs.claude).isDirectory()).toBe(true);
    // a folder in main runs in the server's own folders
    const other = path.join(base, 'personal');
    fs.mkdirSync(other);
    expect(store.profileOf(other)).toBe(MAIN);
    expect(backends('claude', other).env!()).toEqual({});
  });

  it('codex gets CODEX_HOME, omp its folder variable, both on top of the server\'s environment', async () => {
    const { base, project, store, dirs } = setup('native');
    const backends = backendFactory(store, base);
    spawned.length = 0;
    await backends('codex', project).account!();
    await backends('omp', project).listSessions();
    expect([backends('codex', project).env!(), backends('omp', project).env!()]).toEqual([{ CODEX_HOME: dirs.codex }, { PI_CODING_AGENT_DIR: dirs.omp }]);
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

describe('a Claude agent runs on its folder\'s login', () => {
  it('a picked login gives its storage folder at the next start', () => {
    const { base, project, store, work } = setup('pick');
    const backend = backendFactory(store, base)('claude', project);
    store.addLogin(work, { id: 'l2', name: 'b@x' });
    store.setPick(project, 'l2');
    expect(backend.env!().CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(path.join(base, 'logins', work, 'l2'));
    expect(backend.logins!.list()).toEqual({ current: 'l2', logins: [{ id: 'default', name: '' }, { id: 'l2', name: 'b@x' }] });
    // main's own login stays the person's own storage
    const other = path.join(base, 'personal');
    fs.mkdirSync(other);
    expect(backendFactory(store, base)('claude', other).env!()).toEqual({});
  });

  it('a pending login signs into its own storage and is picked only once signed in', async () => {
    const { base, project, store, work } = setup('pending');
    const backend = backendFactory(store, base)('claude', project);
    const id = backend.logins!.add();
    const dir = path.join(base, 'logins', work, id);
    expect(backend.env!().CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(dir);
    expect(store.pick(project)).toBe('default');
    signIns.length = 0;
    await backend.login!(() => {});
    expect(signIns[0]!.env!().CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(dir);
    expect(store.logins(work).map((l) => l.id)).toEqual(['default']);
    signIns[0]!.done();
    await expect.poll(() => store.pick(project)).toBe(id);
    expect(store.logins(work).at(-1)).toEqual({ id, name: 'b@x', org: 'Org', plan: 'team' });
    expect(backend.env!().CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(dir);
  });

  it("each limit reading is noted on the folder's login", () => {
    const { project, store, work } = setup('usage');
    store.addLogin(work, { id: 'l2', name: 'b@x' });
    store.setPick(project, 'l2');
    const limits = (h5: number, week: number) => ({ context: null, cost: null, limits: { five_hour: { utilization: h5, resets_at: null }, seven_day: { utilization: week, resets_at: null } } });
    claudeUsage(store)(project).onStats!(limits(10, 40));
    expect(store.logins(work)[1]!.usage).toEqual({ h5: 10, week: 40, at: expect.any(Number) });
    expect(store.logins(work)[0]!.usage).toBeUndefined();
  });

  it('use() picks a recorded login for the folder', () => {
    const { base, project, store, work } = setup('use');
    const backend = backendFactory(store, base)('claude', project);
    store.addLogin(work, { id: 'l2', name: 'b@x' });
    backend.logins!.use('l2');
    expect(store.pick(project)).toBe('l2');
    backend.logins!.use('default');
    expect(store.pick(project)).toBe('default');
  });
});
