// Every agent runs with its folder's profile, and a folder whose profile is gone runs no agent at all.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

// the agents' processes, as their backends start them: the options they get (the environment among them)
const spawned = vi.hoisted(() => [] as { env?: NodeJS.ProcessEnv }[]);
// the account a Codex app-server reads in its CODEX_HOME
const codexAccount = vi.hoisted(() => ({ value: null as Record<string, unknown> | null }));
const rpc = vi.hoisted(() => class {
  closed = new Promise(() => {});
  constructor(o: { env?: NodeJS.ProcessEnv }) { spawned.push(o); }
  async request(method?: string): Promise<unknown> {
    return method === 'account/read' && codexAccount.value ? { account: codexAccount.value, requiresOpenaiAuth: true } : { account: null, requiresOpenaiAuth: false, sessions: [] };
  }
  async close(): Promise<void> {}
  onNotification() { return () => {}; }
  onRequest() {}
});
vi.mock('./agent/codex/rpc.ts', () => ({ CodexRpc: rpc }));
vi.mock('./agent/acp/rpc.ts', async (real) => ({ ...await real<object>(), AcpRpc: rpc }));
// Claude's sign-ins, as its backend starts them: the environment each reads and its `done`; the auth commands' environments
const signIns = vi.hoisted(() => [] as { env?: () => Record<string, string>; done: () => void }[]);
const auth = vi.hoisted(() => ({ who: { name: 'b@x', org: 'Org', plan: 'team' } as { name: string; org?: string; plan?: string } | null, named: [] as Record<string, string>[], asked: [] as Record<string, string>[], out: [] as Record<string, string>[] }));
vi.mock('./agent/claude/login.ts', async (real) => ({
  ...await real<object>(),
  claudeLogin: (_bin: unknown, env?: () => Record<string, string>) => ({
    start: async (done: () => void) => (signIns.push({ env, done }), { url: 'https://claude.ai/x' }),
    code: async () => {},
  }),
  claudeIdentity: async (env: Record<string, string>) => (auth.named.push(env), auth.who),
  claudeSignedOut: async (env: Record<string, string>) => (auth.asked.push(env), false),
  claudeSignOut: async (env: Record<string, string>) => void auth.out.push(env),
}));
// the CLI a start would run: what each start was given
const starts = vi.hoisted(() => [] as (Record<string, string> | undefined)[]);
vi.mock('./agent/claude/sdk.ts', async (real) => {
  const r = await real<typeof import('./agent/claude/sdk.ts')>();
  return { ...r, sdkBackend: (o: Parameters<typeof r.sdkBackend>[0]) => ({ ...r.sdkBackend(o), start: () => (starts.push(o?.env?.()), {} as never) }) };
});

const { backendFactory, claudeUsage, codexUsage } = await import('./main.ts');
const { MAIN, ProfileMissingError, ProfileStore, claudeAuthEnv, claudeEnv, profileDirs } = await import('./profiles.ts');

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

  it('a pending login signs into its own folder and is picked only once signed in; the agent stays on its pick meanwhile', async () => {
    const { base, project, store, work } = setup('pending');
    const backend = backendFactory(store, base)('claude', project);
    const id = backend.logins!.add!();
    expect(backend.env!()).toEqual(claudeEnv(work, 'default', base));
    expect(store.pick(project)).toBe('default');
    signIns.length = 0;
    auth.named.length = 0;
    await backend.login!(() => {});
    expect(signIns[0]!.env!()).toEqual(claudeAuthEnv(work, id, base));
    expect(store.logins(work).map((l) => l.id)).toEqual(['default']);
    signIns[0]!.done();
    await expect.poll(() => store.pick(project)).toBe(id);
    expect(auth.named).toEqual([claudeAuthEnv(work, id, base)]); // named from its own account record
    expect(store.logins(work).at(-1)).toEqual({ id, name: 'b@x', org: 'Org', plan: 'team' });
    expect(backend.env!().CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(path.join(base, 'logins', work, id));
  });

  it("main's added login signs in and is named in its own folder; main's own login keeps the person's", async () => {
    const { base, store } = setup('main-add');
    const personal = path.join(base, 'personal');
    fs.mkdirSync(personal);
    const backend = backendFactory(store, base)('claude', personal);
    signIns.length = 0;
    auth.asked.length = 0;
    await backend.login!(() => {});
    await backend.signedOut!();
    expect([signIns[0]!.env!(), auth.asked]).toEqual([{}, []]); // the person's own: nothing set, nothing asked
    const id = backend.logins!.add!();
    await backend.login!(() => {});
    const dir = path.join(base, 'logins', MAIN, id);
    expect(signIns[1]!.env!()).toEqual({ CLAUDE_CONFIG_DIR: dir, CLAUDE_SECURESTORAGE_CONFIG_DIR: dir });
    expect(backend.env!()).toEqual({});
    signIns[1]!.done();
    await expect.poll(() => store.pick(personal)).toBe(id);
    await backend.signedOut!();
    expect(auth.asked).toEqual([{ CLAUDE_CONFIG_DIR: dir, CLAUDE_SECURESTORAGE_CONFIG_DIR: dir }]);
    expect(backend.env!()).toEqual({ CLAUDE_SECURESTORAGE_CONFIG_DIR: dir }); // the agent itself runs in main's own folders
  });

  it('an abandoned + Add login leaves the agent on its pick; picking a login ends it', async () => {
    const { base, project, store, work } = setup('abandoned');
    store.addLogin(work, { id: 'l2', name: 'c@x' });
    const backend = backendFactory(store, base)('claude', project);
    backend.logins!.add!();
    signIns.length = 0;
    await backend.login!(() => {}); // the sign-in times out: its `done` never runs
    expect(backend.env!()).toEqual(claudeEnv(work, 'default', base));
    backend.start({} as never);
    expect(starts.at(-1)).toEqual(claudeEnv(work, 'default', base));
    backend.logins!.use('default');
    await backend.login!(() => {});
    expect(signIns[1]!.env!()).toEqual(claudeAuthEnv(work, 'default', base));
  });

  it('a sign-in records on the login it started for, whatever is picked meanwhile', async () => {
    const { base, project, store, work } = setup('started');
    store.addLogin(work, { id: 'l2', name: 'c@x' });
    const backend = backendFactory(store, base)('claude', project);
    const id = backend.logins!.add!();
    signIns.length = 0;
    auth.named.length = 0;
    let done = 0;
    await backend.login!(() => done++);
    backend.logins!.use('l2');
    signIns[0]!.done();
    await expect.poll(() => done).toBe(1);
    expect(auth.named).toEqual([claudeAuthEnv(work, id, base)]);
    expect(store.logins(work).map((l) => [l.id, l.name])).toEqual([['default', ''], ['l2', 'c@x'], [id, 'b@x']]);
    expect(store.pick(project)).toBe('l2');
  });

  it('a new login of an account the profile has already is refused: signed out, its folder in the trash', async () => {
    const { base, project, store, work } = setup('twin');
    store.addLogin(work, { id: 'l2', name: 'b@x', org: 'Org' });
    const backend = backendFactory(store, base)('claude', project);
    const id = backend.logins!.add!();
    signIns.length = 0;
    auth.out.length = 0;
    const failed: unknown[] = [];
    await backend.login!((e?: unknown) => failed.push(e));
    const env = signIns[0]!.env!();
    signIns[0]!.done();
    await expect.poll(() => failed.length).toBe(1);
    expect(failed[0]).toMatchObject({ where: 'login-duplicate', message: 'b@x' });
    expect(auth.out).toEqual([env]);
    expect(store.logins(work).map((l) => l.id)).toEqual(['default', 'l2']);
    expect(store.pick(project)).toBe('default');
    expect(fs.existsSync(path.join(base, 'logins', work, id))).toBe(false);
    expect(fs.readdirSync(path.join(base, 'trash', 'logins')).some((stamp) => fs.existsSync(path.join(base, 'trash', 'logins', stamp, work, id)))).toBe(true);
    // the same account under another organisation is another login
    auth.who = { name: 'b@x', org: 'Other' };
    try {
      const other = backend.logins!.add!();
      await backend.login!(() => {});
      signIns[1]!.done();
      await expect.poll(() => store.pick(project)).toBe(other);
    } finally {
      auth.who = { name: 'b@x', org: 'Org', plan: 'team' };
    }
  });

  it("the login of the agent's last start is its own: another window's switch moves neither its menu nor its readings", () => {
    const { base, project, store, work } = setup('used');
    store.addLogin(work, { id: 'l2', name: 'b@x' });
    store.setPick(project, 'l2');
    const backend = backendFactory(store, base)('claude', project);
    backend.start({} as never);
    store.setPick(project, 'default'); // another window of the folder
    expect(backend.logins!.list().current).toBe('l2');
    const limits = { context: null, cost: null, limits: { five_hour: { utilization: 10, resets_at: null }, seven_day: { utilization: 40, resets_at: null } } };
    claudeUsage(store)(project, backend).onStats!(limits);
    expect(store.logins(work).map((l) => l.usage?.week)).toEqual([undefined, 40]);
  });

  it("a profile's own login is named again at each start: another account drops its reading; another login's name is not taken", async () => {
    const { base, project, store, work } = setup('renamed');
    store.addLogin(work, { id: 'default', name: 'a@x', org: 'Org', usage: { week: 90, at: 1 } });
    store.addLogin(work, { id: 'l2', name: 'b@x', org: 'Org' });
    const backend = backendFactory(store, base)('claude', project);
    auth.named.length = 0;
    auth.who = { name: 'a@x', org: 'Org', plan: 'max' };
    backend.start({} as never);
    await expect.poll(() => store.logins(work)[0]).toEqual({ id: 'default', name: 'a@x', org: 'Org', plan: 'max', usage: { week: 90, at: 1 } });
    expect(auth.named).toEqual([claudeAuthEnv(work, 'default', base)]);
    auth.who = { name: 'b@x', org: 'Org' }; // a run on l2 rewrote the profile's account record
    backend.start({} as never);
    await expect.poll(() => auth.named.length).toBe(2);
    expect(store.logins(work)[0]!.name).toBe('a@x');
    auth.who = { name: 'c@x', org: 'Other' }; // signed in elsewhere as another account
    backend.start({} as never);
    await expect.poll(() => store.logins(work)[0]).toEqual({ id: 'default', name: 'c@x', org: 'Other' });
    store.setPick(project, 'l2');
    backend.start({} as never);
    expect(auth.named.length).toBe(3); // an added login keeps the name of its own sign-in
    auth.who = { name: 'b@x', org: 'Org', plan: 'team' };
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

  it('a reading keeps each window\'s reset; a refusal leaves the login without room until its reset', () => {
    const { project, store, work } = setup('resets');
    store.addLogin(work, { id: 'l2', name: 'b@x' });
    store.setPick(project, 'l2');
    const recorder = claudeUsage(store)(project);
    const h5Reset = '2030-01-01T05:00:00.000Z', weekReset = '2030-01-07T00:00:00.000Z';
    recorder.onStats!({ context: null, cost: null, limits: { five_hour: { utilization: 97, resets_at: h5Reset }, seven_day: { utilization: 40, resets_at: weekReset } } });
    expect(store.logins(work)[1]!.usage).toEqual({ h5: 97, h5Reset: Date.parse(h5Reset), week: 40, weekReset: Date.parse(weekReset), at: expect.any(Number) });
    recorder.onLimit!({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1893474000 });
    expect(store.logins(work)[1]!.usage).toMatchObject({ h5: 97, blocked: 1893474000_000 });
    // a later reading keeps the refusal while it lasts
    recorder.onStats!({ context: null, cost: null, limits: { five_hour: { utilization: 98, resets_at: h5Reset }, seven_day: null } });
    expect(store.logins(work)[1]!.usage).toMatchObject({ h5: 98, blocked: 1893474000_000 });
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

describe("a Codex agent runs on its profile's ChatGPT account", () => {
  const put = (file: string, email: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ email })); };

  it("its logins are the profile's ChatGPT accounts, added in Settings; use() swaps the profile's auth.json", () => {
    const { base, project, store, work, dirs } = setup('codex-logins');
    put(path.join(dirs.codex, 'auth.json'), 'a@example.com');
    store.addLogin(work, { id: 'c2', name: 'b@example.com' }, 'codex');
    put(path.join(base, 'logins', work, 'codex', 'c2', 'auth.json'), 'b@example.com');
    const { logins } = backendFactory(store, base)('codex', project);
    expect(logins!.list()).toEqual({ current: 'default', logins: store.logins(work, 'codex') });
    expect([logins!.wide, logins!.add]).toEqual([true, undefined]);
    logins!.use('c2');
    expect(fs.readFileSync(path.join(dirs.codex, 'auth.json'), 'utf8')).toContain('b@example.com');
    expect(logins!.list().current).toBe('c2');
  });

  it('a start names the account the profile runs on; one another login has, or none has, moves the pick to its own login', async () => {
    const { base, project, store, work } = setup('codex-named');
    store.addLogin(work, { id: 'c2', name: 'b@example.com' }, 'codex');
    const backend = backendFactory(store, base)('codex', project);
    try {
      codexAccount.value = { type: 'chatgpt', email: 'a@example.com', planType: 'plus', workspaceName: 'Team' };
      backend.start({ cwd: project } as never);
      await expect.poll(() => store.logins(work, 'codex')[0]).toEqual({ id: 'default', name: 'a@example.com', org: 'Team', plan: 'plus' });
      codexAccount.value = { type: 'chatgpt', email: 'b@example.com', planType: 'pro', workspaceName: null };
      backend.start({ cwd: project } as never);
      await expect.poll(() => store.codexPick(work)).toBe('c2');
      expect(store.logins(work, 'codex')[0]!.name).toBe('a@example.com');
      // signed in outside Nota Bene as an account no login has: a login of its own, not b's renamed
      codexAccount.value = { type: 'chatgpt', email: 'c@example.com', planType: 'plus', workspaceName: null };
      backend.start({ cwd: project } as never);
      await expect.poll(() => store.logins(work, 'codex').map((l) => l.name)).toEqual(['a@example.com', 'b@example.com', 'c@example.com']);
      expect(store.codexPick(work)).toBe(store.logins(work, 'codex')[2]!.id);
      // the active login signed out leaves none picked: the next sign-in is a login of its own too
      store.removeLogin(work, store.codexPick(work), 'codex');
      codexAccount.value = { type: 'chatgpt', email: 'd@example.com', planType: 'plus', workspaceName: null };
      backend.start({ cwd: project } as never);
      await expect.poll(() => store.logins(work, 'codex').map((l) => l.name)).toEqual(['a@example.com', 'b@example.com', 'd@example.com']);
      expect(store.codexPick(work)).toBe(store.logins(work, 'codex')[2]!.id);
    } finally {
      codexAccount.value = null;
    }
  });

  it("each reading is noted on the profile's account; a refusal leaves it without room until the full window resets", () => {
    const { project, store, work } = setup('codex-usage');
    store.addLogin(work, { id: 'c2', name: 'b@example.com' }, 'codex');
    store.setCodexPick(work, 'c2');
    const recorder = codexUsage(store)(project);
    const h5Reset = '2030-01-01T05:00:00.000Z', weekReset = '2030-01-07T00:00:00.000Z';
    recorder.onStats!({ context: null, cost: null, limits: null, windows: [{ label: 'primary', minutes: 300, utilization: 97, resets_at: h5Reset }, { label: 'secondary', minutes: 10080, utilization: 40, resets_at: weekReset }] });
    expect(store.logins(work, 'codex')[1]!.usage).toEqual({ h5: 97, h5Reset: Date.parse(h5Reset), week: 40, weekReset: Date.parse(weekReset), at: expect.any(Number) });
    recorder.onLimit!({ status: 'rejected', resetsAt: 1893474000 });
    expect(store.logins(work, 'codex')[1]!.usage).toMatchObject({ h5: 97, blocked: 1893474000_000 });
    expect(store.logins(work)[0]!.usage).toBeUndefined();
  });
});
