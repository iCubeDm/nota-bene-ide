import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Limit, LoginUsage, Stats } from '@nota-bene/shared';
import { SecretError, isNonce } from './auth.ts';
import { fakeFromScript } from './agent/fake.ts';
import { codexBackend } from './agent/codex/backend.ts';
import { ompBackend } from './agent/acp/omp.ts';
import { sdkBackend } from './agent/claude/sdk.ts';
import type { ProviderBackend as AgentBackend } from './agent/types.ts';
import { RemoteKeeper } from './remote/keeper.ts';
import { startServer } from './server.ts';
import { HANDOVER } from './updater.ts';
import { hitRecorder, limitRecorder } from './usage/routes.ts';
import { usageDir, UsageStore } from './usage/store.ts';
import { launchTarget } from './sessions.ts';
import { migratePrefs } from './prefsMigration.ts';
import { AGENT_ID, agentContext, randomId, serverStateDir, stateBaseDir } from './state.ts';
import { DEFAULT_LOGIN, ProfileStore, agentEnv, claudeAuthEnv, claudeEnv, type LoginAgent, type ProfileId } from './profiles.ts';
import { CodexLogins } from './codexLogins.ts';
import { OmpLogins } from './ompLogins.ts';
import { dropLogin, trashStrayLogins } from './profileRoutes.ts';
import { NamedError } from './errors.ts';
import { claudeIdentity, claudeSignOut } from './agent/claude/login.ts';
import { parseProvider, type AgentProvider } from './agent/provider.ts';
import { pidAlive, realpathNative, samePath } from './platform.ts';

const USAGE =
  'Usage: node server/src/main.ts [dir | --home] [--agent claude|codex|omp] [--port N] [--resume ID [--fork]] [--new] [--continue] [--fake script.json] [--id AGENT_ID] [--allow-origin URL]';

export function parseArgs(
  argv: string[],
  cwd: string,
): {
  dir: string; port: number; resume?: string; fork: boolean; new: boolean; continue: boolean; fake?: string; id?: string; home?: true; allowOrigins: string[]; agent?: AgentProvider;
} {
  let dirArg: string | undefined;
  let port = 4777;
  let resume: string | undefined;
  let cont = false;
  let fork = false;
  let fresh = false;
  let fake: string | undefined;
  let id: string | undefined;
  let home = false;
  let agent: AgentProvider | undefined;
  const allowOrigins: string[] = [];
  const value = (i: number): string => {
    const v = argv[i];
    if (v === undefined) throw new Error(`${USAGE}\nMissing value for ${argv[i - 1]}`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--port') {
      const v = value(++i);
      if (!/^\d+$/.test(v) || Number(v) > 65535) throw new Error(`${USAGE}\nInvalid port: ${v}`);
      port = Number(v);
    } else if (a === '--agent') agent = parseProvider(value(++i));
    else if (a === '--resume') resume = value(++i);
    else if (a === '--continue') cont = true;
    else if (a === '--fork') fork = true;
    else if (a === '--new') fresh = true;
    else if (a === '--fake') fake = path.resolve(cwd, value(++i)); // same base as the project dir
    else if (a === '--home') home = true; // no agent: the server's home page (the launcher's start with no folder)
    else if (a === '--id') id = value(++i); // the e2e fixtures: their page address is fixed in the Playwright config
    else if (a === '--allow-origin') allowOrigins.push(value(++i));
    else if (a.startsWith('--')) throw new Error(`${USAGE}\nUnknown option: ${a}`);
    else if (dirArg === undefined) dirArg = a;
    else throw new Error(`${USAGE}\nUnexpected argument: ${a}`);
  }
  if (home && (dirArg !== undefined || resume !== undefined || fresh || id !== undefined)) throw new Error(`${USAGE}\n--home opens no agent: it takes no folder, session or id`);
  const dir = fs.realpathSync.native(home ? os.homedir() : path.resolve(cwd, dirArg ?? '.'));
  if (fork && resume === undefined) throw new Error(`${USAGE}\n--fork needs --resume`);
  if (fresh && resume !== undefined) throw new Error(`${USAGE}\n--new cannot be combined with --resume`);
  if (id !== undefined && (!AGENT_ID.test(id) || !id.startsWith(`${agent ?? 'claude'}-`))) throw new Error(`${USAGE}\nInvalid agent id: ${id}`);
  return { dir, port, resume, fork, new: fresh, continue: cont, fake, ...(id ? { id } : {}), ...(home ? { home } : {}), allowOrigins, ...(agent ? { agent } : {}) };
}

/**
 * What to resume. An explicit --resume wins (with --fork it branches); --new starts fresh; otherwise (also with
 * --continue, which is the same thing) the project's last session, but only while its transcript still exists.
 */
export { launchTarget };

// `npm start -- ../proj` runs with cwd = package root; INIT_CWD is where npm was invoked.
export function invocationCwd(env: NodeJS.ProcessEnv, cwd: string): string {
  return env.INIT_CWD || cwd;
}

/** The startup log line that says which state dir this server uses (dev mode has its own). */
export function stateLine(): string {
  return `state: ${serverStateDir()}`;
}

/** Exit code for a failed listen (port taken): the launcher retries its first start on another port. */
export const LISTEN_FAILED = 98;
export const NO_AGENT_BINARY = 76; // bin/nota-bene.mjs: no relaunch
export { HANDOVER }; // updater.ts: a newer version is current, the launcher hands the window over (only with NOTA_BENE_HANDOVER=1)
/** The launcher's "stop as on SIGTERM" over the IPC channel (bin/nota-bene.mjs STOP_MESSAGE): Windows has no signals to send. */
export const STOP_MESSAGE = 'nota-bene:stop';

/**
 * The launcher's env vars are ours only if that launcher is our parent right now. Anything started from a shell inside
 * an agent (e2e, npm start, npm run dev, an agent's own test server) inherits them from its server; trusting
 * them would make it watch someone else's launcher and stop at once, and claim to be supervised. Drop them then.
 */
export function dropInheritedLauncherEnv(env: NodeJS.ProcessEnv, ppid: number): boolean {
  const pid = Number(env.NOTA_BENE_LAUNCHER_PID);
  if (env.NOTA_BENE_LAUNCHER_PID === undefined || pid === ppid) return false;
  delete env.NOTA_BENE_LAUNCHER_PID;
  delete env.NOTA_BENE_SUPERVISED;
  delete env.NOTA_BENE_NONCE; // that launcher's launch, not ours
  delete env.NOTA_BENE_HANDOVER; // nobody would hand us over
  delete env.NOTA_BENE_UPDATED_FROM;
  delete env.NOTA_BENE_PLUGIN_VERSION; // that launcher's plugin, not ours
  return true;
}

/**
 * The /nb plugin version the launcher passed (bin/nota-bene.mjs pluginOriginEnv; '' is "not a plugin's"), taken out of
 * `env`: the agent and the `! cmd` runs spawned with this process's environment would otherwise pass it to a launcher they start.
 */
export function takePluginVersion(env: NodeJS.ProcessEnv): string | undefined {
  const v = env.NOTA_BENE_PLUGIN_VERSION;
  delete env.NOTA_BENE_PLUGIN_VERSION;
  return v || undefined;
}

/**
 * A backend per agent, as a window had its own (the ACP one keeps a session slot per instance), running in the folders of
 * the profile `cwd` belongs to. A folder whose profile cannot be resolved gets none: ProfileMissingError,
 * never the main profile's folders. `base`: the state folder the profiles' folders are in.
 */
export function backendFactory(store: ProfileStore, base: string = stateBaseDir(), codex: CodexLogins = new CodexLogins({ store, base })): (p: AgentProvider, cwd: string) => AgentBackend {
  return (p, cwd) => {
    const id = store.resolve(cwd);
    switch (p) {
      case 'claude': return claudeBackend(store, id, cwd, base);
      case 'codex': return codexAgent(store, codex, id, base);
      case 'omp': return ompBackend(agentEnv(id, p, base));
    }
  };
}

/** A Codex agent on its profile's ChatGPT account: one auth.json for the profile, so a switch is the whole profile's. */
function codexAgent(store: ProfileStore, codex: CodexLogins, id: ProfileId, base: string): AgentBackend {
  const backend = codexBackend({ stateDir: agentContext('codex').stateDir, env: agentEnv(id, 'codex', base) });
  // the account in CODEX_HOME can change outside Nota Bene (a terminal `codex login`, a window's sign-in after the active
  // login was signed out): the pick follows it to its login, or to a new one, so a switch saves it as that account's
  const name = async () => {
    const at = store.codexPick(id), who = await backend.who();
    if (!who) return;
    const rows = store.logins(id, 'codex'), row = rows.find((l) => l.id === at);
    const twin = rows.find((l) => l.id !== at && l.name === who.name && (l.org ?? '') === (who.org ?? ''));
    if (twin) return store.setCodexPick(id, twin.id);
    if (!row || (row.name !== '' && row.name !== who.name)) {
      const login = randomId();
      store.addLogin(id, { id: login, ...who }, 'codex');
      return store.setCodexPick(id, login);
    }
    const same = row.name === who.name && row.org === who.org;
    if (same && row.plan === who.plan && !row.signedOut) return;
    store.addLogin(id, { id: at, ...who, ...(same && row.usage ? { usage: row.usage } : {}) }, 'codex');
  };
  return {
    ...backend,
    start: (s) => {
      void name().catch((e) => console.error('[logins] naming the ChatGPT account:', e));
      return backend.start(s);
    },
    logins: {
      list: () => { const { current, logins } = codex.inventory(id); return { current, logins }; },
      use: (l) => codex.use(id, l),
      check: (l) => codex.check(id, l),
      wide: true,
    },
  };
}

/** A Claude agent on its folder's login, read at every start: a switch is a restart. */
function claudeBackend(store: ProfileStore, id: ProfileId, cwd: string, base: string): AgentBackend {
  // `pending`: the login + Add login signs into, recorded and picked once signed in; `used`: the login of the agent's last start
  let pending: string | null = null;
  let used: string | null = null;
  const signingInto = () => pending ?? store.pick(cwd);
  const backend: AgentBackend = sdkBackend({
    env: () => claudeEnv(id, store.pick(cwd), base),
    authEnv: () => claudeAuthEnv(id, store.pick(cwd), base),
    loginEnv: () => claudeAuthEnv(id, signingInto(), base),
  });
  const signedIn = async (at: string) => {
    const env = claudeAuthEnv(id, at, base);
    const who = await claudeIdentity(env);
    const twin = who && store.twinOf(id, at, who);
    if (pending === at && !twin) store.setPick(cwd, at);
    if (pending === at) pending = null;
    if (twin) {
      const errors = await dropLogin(base, id, at, claudeSignOut);
      if (errors.length) console.error('[logins] a second login of the same account was left:', errors.join(', '));
      throw new NamedError('login-duplicate', twin.name);
    }
    store.addLogin(id, { id: at, name: '', ...(who ?? {}) });
  };
  // the profile's own login can be signed into another account outside Nota Bene (Personal's by `claude` in a terminal)
  const renameOwn = async () => {
    const who = await claudeIdentity(claudeAuthEnv(id, DEFAULT_LOGIN, base));
    const rows = store.logins(id), own = rows[0]!;
    // a run on an added login writes its account into the shared record that names this one
    if (!who || rows.some((l) => l.id !== DEFAULT_LOGIN && l.name === who.name && (l.org ?? '') === (who.org ?? ''))) return;
    const same = own.name === who.name && own.org === who.org;
    if (same && own.plan === who.plan && !own.signedOut) return;
    store.addLogin(id, { id: DEFAULT_LOGIN, ...who, ...(same && own.usage ? { usage: own.usage } : {}) });
  };
  return {
    ...backend,
    start: (s) => {
      used = store.pick(cwd);
      if (used === DEFAULT_LOGIN) void renameOwn().catch((e) => console.error('[logins] naming the own login:', e));
      return backend.start(s);
    },
    // the login is the one the sign-in starts for, whatever is picked by the time it ends
    login: (done) => {
      const at = signingInto();
      return backend.login!(() => void signedIn(at).then(() => done(), done));
    },
    logins: {
      list: () => ({ current: used ?? store.pick(cwd), logins: store.logins(id) }),
      use: (l) => {
        pending = null;
        store.setPick(cwd, l);
      },
      add: () => (pending = randomId()),
    },
  };
}

/**
 * What records a Claude agent's limit readings and hits: one pair per profile, on its own usage store (its account's), shared
 * by its agents: each remembers the last reading, so a pair per agent would record the account's twice.
 */
export function claudeUsage(store: ProfileStore) {
  type Pair = { onStats: ReturnType<typeof limitRecorder>; onLimit: ReturnType<typeof hitRecorder> };
  const pairs = new Map<ProfileId, Pair>();
  // `backend`: the agent's, whose last start names the login the readings are of
  return (cwd: string, backend?: AgentBackend): Partial<Pair> => {
    let id: ProfileId;
    try { id = store.resolve(cwd); } catch { return {}; } // its agent has not started either
    let pair = pairs.get(id);
    if (!pair) {
      const usage = () => new UsageStore('claude', usageDir(id));
      pairs.set(id, pair = { onStats: limitRecorder(usage()), onLimit: hitRecorder(usage()) });
    }
    const { onStats, onLimit } = pair;
    const login = () => backend?.logins?.list().current ?? store.pick(cwd);
    return {
      onStats: (s) => (onStats(s), noteLogin(store, id, login, s)),
      onLimit: (info) => (onLimit(info), blockLogin(store, id, login, info)),
    };
  };
}

/** The shortest window: how long a refusal that names no reset keeps its login without room. */
const H5_MS = 5 * 3_600_000;
const READING = ['h5', 'h5Reset', 'week', 'weekReset'] as const;

/**
 * What records a Codex agent's limit readings and refusals on its profile's ChatGPT account: the one in CODEX_HOME, which
 * every Codex agent of the profile runs on.
 */
export function codexUsage(store: ProfileStore) {
  return (cwd: string): { onStats?: (s: Stats) => void; onLimit?: (info: unknown) => void } => {
    let id: ProfileId;
    try { id = store.resolve(cwd); } catch { return {}; } // its agent has not started either
    const login = () => store.codexPick(id);
    return { onStats: (s) => noteLogin(store, id, login, s, 'codex'), onLimit: (info) => blockLogin(store, id, login, info, 'codex') };
  };
}

/** A day: a Codex window up to it is its short one, a longer one its week. */
const DAY_MIN = 24 * 60;

/** The short and the weekly window of `s`: Claude's by name, Codex's by length (by order when it is not said). */
function windowsOf(s: Stats): { five?: Limit | null; seven?: Limit | null } {
  if (s.limits) return { five: s.limits.five_hour, seven: s.limits.seven_day };
  const w = s.windows ?? [];
  const short = (x: (typeof w)[number], i: number) => (x.minutes === null ? i === 0 : x.minutes <= DAY_MIN);
  return { five: w.find(short) ?? null, seven: w.find((x, i) => !short(x, i)) ?? null };
}

/** Keeps the reading, with each window's reset, as the last of the agent's login, for the limit card's choice of the next one; an unchanged one is not written again. */
function noteLogin(store: ProfileStore, id: ProfileId, login: () => string, s: Stats, agent: LoginAgent = 'claude'): void {
  const { five, seven } = windowsOf(s);
  if (!five && !seven) return;
  try {
    const at = login(), now = Date.now();
    const last = store.logins(id, agent).find((l) => l.id === at)?.usage;
    const u: LoginUsage = { at: now };
    const set = (k: (typeof READING)[number], v: number | undefined) => { if (v !== undefined && !Number.isNaN(v)) u[k] = v; };
    const reset = (l: typeof five) => (l?.resets_at ? Date.parse(l.resets_at) : undefined);
    set('h5', five?.utilization); set('h5Reset', reset(five)); set('week', seven?.utilization); set('weekReset', reset(seven));
    if (last && READING.every((k) => last[k] === u[k])) return;
    if (last?.blocked !== undefined && last.blocked > now) u.blocked = last.blocked;
    store.noteUsage(id, at, u, agent);
  } catch { /* the meters go on without it */ }
}

/** A refused turn leaves its login without room until the refusal's reset, whatever its last reading said. */
function blockLogin(store: ProfileStore, id: ProfileId, login: () => string, info: unknown, agent: LoginAgent = 'claude'): void {
  const { status, resetsAt } = (info ?? {}) as { status?: unknown; resetsAt?: unknown };
  if (status !== 'rejected') return;
  try {
    const at = login(), now = Date.now();
    const last = store.logins(id, agent).find((l) => l.id === at)?.usage;
    store.noteUsage(id, at, { at: now, ...last, blocked: typeof resetsAt === 'number' ? resetsAt * 1000 : now + H5_MS }, agent);
  } catch { /* the card still asks */ }
}

async function main(): Promise<void> {
  dropInheritedLauncherEnv(process.env, process.ppid);
  let args: ReturnType<typeof parseArgs>;
  try {
    args = parseArgs(process.argv.slice(2), invocationCwd(process.env, process.cwd()));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }
  process.env.NOTA_BENE_AGENT = args.agent ?? 'claude'; // child launches still read it
  try {
    migratePrefs();
  } catch (e) {
    console.error('[prefs] could not bring in the older settings:', e);
  }
  const agent = agentContext(parseProvider(args.agent));
  const profiles = new ProfileStore();
  try {
    profiles.migrate(); // the projects opened before are main's by record
  } catch (e) {
    console.error('[profiles] could not bring in the projects opened before:', e);
  }
  try {
    const left = trashStrayLogins(profiles, stateBaseDir());
    if (left.length) console.error('[logins] not moved to the trash:', left.join(', '));
  } catch (e) {
    console.error('[logins] could not clear the folders of unfinished sign-ins:', e);
  }
  // --fake (the launcher's tests): every agent plays the same script
  const script = args.fake ? JSON.parse(fs.readFileSync(args.fake, 'utf8')) : undefined;
  const codex = new CodexLogins({ store: profiles });
  const backends = script ? (p: AgentProvider) => fakeFromScript(script, args.dir, p) : backendFactory(profiles, stateBaseDir(), codex);
  // the launcher's launch nonce (public, but it stays out of the agent's and the `!` commands' environment all the same)
  const nonce = isNonce(process.env.NOTA_BENE_NONCE) ? process.env.NOTA_BENE_NONCE : undefined;
  delete process.env.NOTA_BENE_NONCE;
  const pluginVersion = takePluginVersion(process.env);
  const webDist = fileURLToPath(new URL('../../web/dist', import.meta.url));
  const usageOf = claudeUsage(profiles);
  const codexUsageOf = codexUsage(profiles);
  let started: Awaited<ReturnType<typeof startServer>>;
  try {
    started = await startServer({
      cwd: args.dir,
      port: args.port,
      ...(args.id ? { id: args.id } : {}),
      ...(args.home ? { home: true } : {}),
      // a named session; else the folder's last one, found by the server in its profile's transcripts
      ...(args.resume ? { resume: args.resume, ...(args.fork ? { fork: true } : {}) } : args.new ? {} : { last: true }),
      agent,
      backends,
      profiles,
      webDist,
      allowedOrigins: args.allowOrigins,
      ...(args.fake ? {} : { usage: (provider, cwd, backend) => (provider === 'claude' ? usageOf(cwd, backend) : provider === 'codex' ? codexUsageOf(cwd) : {}), codex, omp: new OmpLogins({ env: (id) => agentEnv(id, 'omp') }) }),
      ...(nonce ? { nonce } : {}),
      ...(pluginVersion ? { pluginVersion } : {}),
      audit: {},
      // remote access is a launcher's server's: one outside it (npm run dev, a test server) must not take it over
      ...(process.env.NOTA_BENE_SUPERVISED === '1' ? { remote: new RemoteKeeper(), keep: { launcherPid: Number(process.env.NOTA_BENE_LAUNCHER_PID) } } : {}),
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).syscall !== 'listen') throw e;
    console.error(`Nota Bene: cannot listen on 127.0.0.1:${args.port}: ${(e as Error).message}`);
    process.exit(LISTEN_FAILED);
  }
  const { url, close } = started;
  console.log(`Nota Bene: ${url}  project: ${args.dir}`);
  console.log(stateLine());
  const stop = () => {
    close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  // SIGHUP (the terminal closed) and SIGQUIT end the process by default without running anything: stop through close(), so a
  // `! cmd` run's process group goes with us
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const) process.on(sig, stop);
  watchLauncher(process.env.NOTA_BENE_LAUNCHER_PID, stop);
}

type Channel = { channel?: unknown; once(e: 'disconnect', f: () => void): unknown; on(e: 'message', f: (m: unknown) => void): unknown };

/**
 * Under the launcher: once it is gone (SIGKILLed, or its Claude Code background task killed hard), nobody would stop us,
 * so close and exit, with a hard exit if the close hangs. The launcher spawns us with an IPC channel, which the OS closes
 * however the launcher ends ('disconnect'); it also carries the launcher's STOP_MESSAGE (Windows: no signals). Without
 * the channel (a launcher of an older version) the launcher is polled: gone once we are reparented (POSIX) or its pid is
 * dead (Windows never reparents).
 */
export function watchLauncher(launcherPid: string | undefined, stop: () => void, everyMs = 2000, proc: Channel = process): void {
  const pid = Number(launcherPid);
  if (!launcherPid || !Number.isInteger(pid) || pid <= 0) return;
  const gone = () => {
    console.error(`Nota Bene: the launcher (pid ${pid}) is gone — stopping`);
    setTimeout(() => process.exit(0), 3000).unref();
    stop();
  };
  if (proc.channel) {
    proc.once('disconnect', gone);
    proc.on('message', (m) => { if (m === STOP_MESSAGE) stop(); });
    return;
  }
  const timer = setInterval(() => {
    if (process.ppid === pid && pidAlive(pid)) return;
    clearInterval(timer);
    gone();
  }, everyMs);
  timer.unref();
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && samePath(realpathNative(process.argv[1]), realpathNative(self))) {

  // TEST-ONLY: bin/nota-bene.test.ts injects exit loops with it: exit with this code (1 = crash, 75 = restart) before
  // anything starts. Never set it otherwise.
  if (process.env.NOTA_BENE_TEST_CRASH) process.exit(Number(process.env.NOTA_BENE_TEST_CRASH) || 1);
  main().catch((e) => {
    if (e instanceof SecretError) {
      console.error(`Nota Bene: ${e.message}`); // one clear line, not a stack: the user has to fix a file
      process.exit(1);
    }
    if (e instanceof Error && /^Native CLI binary .* not found/.test(e.message)) { // the SDK's word for a missing optional binary
      console.error('Nota Bene: this install has no Claude Code binary (it was installed with --omit=optional). Reinstall without that flag, or start a Codex window with --agent codex.');
      process.exit(NO_AGENT_BINARY);
    }
    console.error(e);
    process.exit(1);
  });
}
