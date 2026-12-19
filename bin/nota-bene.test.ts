// Spawns the real launcher (bin/nota-bene.mjs) with the fake agent, a temp NOTA_BENE_HOME and ports 4791-4795.
// Every launcher runs in its own process group; afterEach SIGKILLs the groups, so no server outlives a test.
import { type ChildProcess, execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WS from 'ws';
import { killTree, pidAlive } from '../server/src/platform.ts';
import { MAIN, PALETTE, ProfileStore } from '../server/src/profiles.ts';
import { recordRecent } from '../server/src/recent.ts';
import { shellEnv } from '../server/src/session/shellText.ts';
import { stateBaseDir } from '../server/src/state.ts';
import { acquireLaunchLock, buildLock, candidatePorts, ensureBuild, ensureBuildAsync, handoverTarget, needsBuild, pluginOriginEnv, portFree, serverEnv } from './nota-bene.mjs';

const BIN = fileURLToPath(new URL('./nota-bene.mjs', import.meta.url));
const DEV_BIN = fileURLToPath(new URL('./nota-bene-dev.mjs', import.meta.url));
const FAKE = fileURLToPath(new URL('../server/test/fixtures/hello.json', import.meta.url));
const WIN = process.platform === 'win32';
// a build command that does nothing, in the shell `shell: true` runs (cmd.exe has no `true`)
const NOOP = WIN ? 'exit 0' : 'true';

let tmp: string;
let home: string;
let project: string;
const groups = new Set<number>();
const servers: net.Server[] = [];
const sockets = new Set<net.Socket>();

beforeEach(() => {
  // the native realpath, the spelling the launcher records: on Windows the JS one keeps an 8.3 TEMP (`C:\Users\RUNNER~1\...`)
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-bin-')));
  home = path.join(tmp, 'home');
  project = path.join(tmp, 'project');
  fs.mkdirSync(home);
  fs.mkdirSync(project);
});

afterEach(async () => {
  // the detached (--detach) launcher has a group of its own: find it through the registry
  for (const w of Object.values(windows())) {
    if (w.launcherPid) groups.add(w.launcherPid);
    groups.add(w.pid);
  }
  for (const g of groups) if (g <= 1) groups.delete(g); // never 1: see killTree
  for (const g of groups) killTree(g, 'SIGKILL'); // the group, or the process alone; Windows: its tree (taskkill /T)
  // SIGKILL is asynchronous: wait until each group is really gone, or a process may still write into tmp while it is removed
  for (const g of groups) {
    if (WIN) {
      while (pidAlive(g)) await new Promise((r) => setTimeout(r, 20));
      continue;
    }
    for (const id of [-g, g]) {
      for (;;) {
        try {
          process.kill(id, 0);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ESRCH') break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    }
  }
  groups.clear();
  for (const sock of sockets) sock.destroy();
  sockets.clear();
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Win = { root: string; pid: number; launcherPid?: number; startedAt: number; building?: boolean };
function windows(): Record<string, Win> {
  const out: Record<string, Win> = {};
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(home, 'windows'));
  } catch {
    return out;
  }
  for (const n of names) {
    const m = /^(\d+)\.json$/.exec(n);
    if (!m) continue;
    try {
      out[m[1]!] = JSON.parse(fs.readFileSync(path.join(home, 'windows', n), 'utf8'));
    } catch {
      // mid-write: absent this round
    }
  }
  return out;
}

const env = (extra: Record<string, string> = {}) => ({
  ...process.env,
  NOTA_BENE_HOME: home,
  NOTA_BENE_BUILD_CMD: NOOP, // never run the real vite build from a test
  CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'),
  NOTA_BENE_PORT_RANGE: '4791-4795', // a picked port never lands on a live window's or the dev server's
  TMPDIR: tmp, // the --detach log and the build lock stay out of the real TMPDIR
  NOTA_BENE_TEST_CRASH_PAUSE_MS: '100', // not the real 1 s before a crash relaunch (issue 472)
  ...(WIN ? { TEMP: tmp, TMP: tmp } : {}), // os.tmpdir() there
  ...extra,
});

type Run = { p: ChildProcess; out: () => string; err: () => string; exited: Promise<number | null> };
function launch(args: string[], extra: Record<string, string> = {}, fake = FAKE, dir = project): Run {
  const p = spawn(process.execPath, [BIN, dir, ...args, '--fake', fake, '--no-open'], {
    env: env(extra),
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  groups.add(p.pid!);
  let out = '';
  let err = '';
  p.stdout!.on('data', (d) => (out += d));
  p.stderr!.on('data', (d) => (err += d));
  const exited = new Promise<number | null>((r) => p.on('exit', (code) => r(code)));
  return { p, out: () => out, err: () => err, exited };
}

async function waitFor<T>(fn: () => T | Promise<T>, ms = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function hold(port: number, host = '127.0.0.1'): Promise<void> {
  // a port holder that never answers; afterEach destroys its sockets (a probe's open connection would hang close)
  const s = net.createServer((sock) => {
    sock.on('error', () => {});
    sockets.add(sock);
  });
  await new Promise<void>((r) => s.listen(port, host, () => r()));
  servers.push(s);
}

async function firstFree(from: number, to: number): Promise<number> {
  for (let p = from; p <= to; p++) if (await portFree(p)) return p;
  throw new Error(`no free port in ${from}-${to}`);
}

const FAKE_NONCE = 'f0'.repeat(16);
/** A request handler for a fake window: proves itself on /hello as a window of this state dir would, then answers /info with `root`. */
async function fakeWindowHandler(root: string, seen: string[] = []) {
  const { proofFor } = await import('../server/src/auth.ts');
  return (req: http.IncomingMessage, res: http.ServerResponse) => {
    seen.push(`${req.url} ${req.headers.authorization}`);
    const m = /^\/hello\?c=([0-9a-f]+)$/.exec(req.url ?? '');
    const port = (req.socket.address() as net.AddressInfo | null)?.port ?? req.socket.localPort!;
    if (m) return void res.setHeader('content-type', 'application/json').end(JSON.stringify({ proof: proofFor(tokenOf(), port, FAKE_NONCE, m[1]!), n: FAKE_NONCE }));
    res.setHeader('content-type', 'application/json').end(JSON.stringify({ root }));
  };
}

/** The access token of the test's state dir (the real server creates it at start). */
const tokenOf = () => fs.readFileSync(path.join(home, 'token'), 'utf8').trim();
const authHeaders = () => ({ authorization: `Bearer ${tokenOf()}` });
const loginRe = '#t=[0-9a-f]{64}';

/**
 * A stub browser opener in `d` that logs its argument to `log` (or exits 1); returns the env that makes the launcher use it.
 * POSIX: `open`/`xdg-open` first in PATH. Windows, where PATH cannot stub cmd's `start`: the launcher's TEST-ONLY
 * NOTA_BENE_TEST_OPENER, a script run with node.
 */
function openerStub(d: string, log: string, fail = false): Record<string, string> {
  fs.mkdirSync(d, { recursive: true });
  if (WIN) {
    const f = path.join(d, 'opener.mjs');
    fs.writeFileSync(f, fail ? 'process.exit(1);\n' : `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(log)}, process.argv[2] + '\\n');\n`);
    return { NOTA_BENE_TEST_OPENER: f };
  }
  for (const n of ['open', 'xdg-open']) {
    fs.writeFileSync(path.join(d, n), fail ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\necho "$1" >> "${log}"\n`);
    fs.chmodSync(path.join(d, n), 0o755);
  }
  return { PATH: `${d}:${process.env.PATH}` };
}

describe('checkout dev command', () => {
  it('defaults to dev state even when the production state is inherited, and forwards the provider', () => {
    const r = spawnSync(process.execPath, [DEV_BIN, '--agent', 'codex', '--last', project], {
      env: env({ HOME: tmp, USERPROFILE: tmp, NOTA_BENE_DEV_HOME: '' }), encoding: 'utf8', // Windows: the home is USERPROFILE
    });
    expect(r.status).toBe(1); // no session yet
    expect(r.stderr).toBe('');
    expect(fs.existsSync(path.join(tmp, '.nota-bene-dev', 'providers', 'codex'))).toBe(true);
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it('launches from a symlink on the caller folder, detaches, discovers and stops the owned window', async () => {
    const link = path.join(tmp, 'nota-bene-dev');
    fs.symlinkSync(DEV_BIN, link);
    const cwd = path.join(project, 'folder with spaces');
    fs.mkdirSync(cwd);
    const prod = path.join(tmp, 'production');
    const e = env({ NOTA_BENE_HOME: prod, NOTA_BENE_DEV_HOME: path.relative(cwd, home) });
    // Windows runs no script by its shebang: node runs the link
    const r = spawnSync(WIN ? process.execPath : link, [...(WIN ? [link] : []), '.', '--agent', 'claude', '--port', '4793', '--detach', '--fake', FAKE, '--no-open'], {
      cwd, env: e, encoding: 'utf8', timeout: 20000,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(new RegExp(`^opened http://127\\.0\\.0\\.1:4793/a/claude-[a-z2-7]{6}/${loginRe}\\n$`)); // its agent's page, not the server's home (issue 639)
    expect(await info(4793)).toMatchObject({ root: cwd, supervised: true });
    const found = spawnSync(process.execPath, [link, '--find', cwd], { cwd, env: e, encoding: 'utf8' });
    expect(found.status).toBe(0);
    expect(found.stdout.trim()).toBe('4793');
    expect(fs.existsSync(prod)).toBe(false);
    const w = windows()['4793']!;
    if (WIN) await stopWindow(4793); // no SIGTERM to send there: the window's own Stop
    else process.kill(w.launcherPid!, 'SIGTERM');
    await waitFor(async () => !windows()['4793'] && await portFree(4793));
  }, 25000);
});
/** The login value the launcher puts in a window's URL: HMAC of its port and the launch's nonce (asked of the window itself). */
async function loginOf(port: number): Promise<string> {
  const { loginCredential } = await import('../server/src/auth.ts');
  const n = ((await (await fetch(`http://127.0.0.1:${port}/hello?c=${'ab'.repeat(16)}`)).json()) as { n: string }).n;
  return loginCredential(tokenOf(), port, n);
}

/** The window's own Stop (POST /stop, the header's ⏻): its server exits 0, its launcher unregisters it and exits. */
async function stopWindow(port: number): Promise<void> {
  const origin = `http://127.0.0.1:${port}`;
  const r = await fetch(`${origin}/stop`, { method: 'POST', headers: { origin, ...authHeaders() } });
  expect(r.status).toBe(200);
}

async function info(port: number): Promise<{ root: string; supervised: boolean; agents: { id: string; root: string }[] } | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/info`, { headers: authHeaders(), signal: AbortSignal.timeout(500) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

/** The base URL of the server's first agent (issue 639: the top is the server's home; a page is an agent's). */
const agentAt = async (port: number) => `http://127.0.0.1:${port}/a/${(await waitFor(() => info(port)))!.agents[0]!.id}`;
/** The URL a launch prints and opens: its folder's agent's page, logged in */
const loginUrlOf = async (port: number) => `${await agentAt(port)}/#t=${await loginOf(port)}`;

/** Windows has no ps: the process table through CIM (PowerShell), one `pid<TAB>ppid<TAB>command line` row per process. */
const winProcs = (): { pid: number; ppid: number; cmd: string }[] =>
  execFileSync('powershell.exe', ['-NoProfile', '-Command',
    'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.CommandLine)" }'],
  { encoding: 'utf8', windowsHide: true }).split(/\r?\n/).filter(Boolean).map((l) => {
    const [pid, ppid, ...cmd] = l.split('\t');
    return { pid: Number(pid), ppid: Number(ppid), cmd: cmd.join('\t') };
  });
const argsOf = (pid: number) => WIN
  ? winProcs().find((x) => x.pid === pid)?.cmd ?? ''
  : execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' });
/** Every process's command line (ps -axo command=). */
const allArgs = (): string[] => WIN ? winProcs().map((x) => x.cmd) : execFileSync('ps', ['-axo', 'args='], { encoding: 'utf8' }).split('\n');
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const launchLock = () => path.join(home, 'locks', 'server'); // one for the server (epic 383): two cold launches end with one
const deadPid = () => Number(execFileSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }));
const bin = (args: string[], extra: Record<string, string> = {}) =>
  spawnSync(process.execPath, [BIN, ...args], { env: env(extra), encoding: 'utf8', timeout: 10000 });

describe('nota-bene launcher', () => {
  it('issue 706: one registry and one token, so a Codex launch of a folder a server holds opens there as its agent', async () => {
    launch(['--port', '4791']);
    await waitFor(() => windows()['4791']);
    const codex = launch(['--port', '4792', '--agent', 'codex']);
    expect(await codex.exited).toBe(0);
    expect(codex.out()).toMatch(/^nota-bene: opened at http:\/\/127\.0\.0\.1:4791\/a\/codex-[a-z2-7]{6}\/\n$/);
    expect(Object.keys(windows())).toEqual(['4791']);
    expect(bin(['--find', project, '--agent', 'codex']).stdout.trim()).toBe('4791');
    expect(fs.existsSync(path.join(home, 'providers', 'codex', 'token'))).toBe(false);
    expect(fs.existsSync(path.join(home, 'providers', 'codex', 'windows'))).toBe(false);
  }, 15000);

  it('starts, /info answers supervised, the registry has the entry with both pids; --find reports it', async () => {
    const r = launch(['--port', '4791']);
    const w = await waitFor(() => windows()['4791']);
    expect(w.root).toBe(project);
    expect(w.launcherPid).toBe(r.p.pid);
    expect(w.pid).not.toBe(r.p.pid);
    expect(await info(4791)).toMatchObject({ root: project, supervised: true });
    // in the foreground (a terminal) the server's URL line reaches the launcher's stdout
    expect(r.out().split('\n')[0]).toBe(`Nota Bene: http://127.0.0.1:4791  project: ${project}`);

    const found = bin(['--find', project]);
    expect(found.status).toBe(0);
    expect(found.stdout.trim()).toBe('4791');
    expect(bin(['--find', tmp]).status).toBe(1);
  }, 15000);

  it('POST /restart-server brings the server back on the same port with --continue (and without --new)', async () => {
    launch(['--port', '4792', '--new']);
    const first = await waitFor(() => windows()['4792']);
    expect(argsOf(first.pid)).toContain('--new');
    const res = await fetch(`${await agentAt(4792)}/restart-server`, {
      method: 'POST',
      headers: { origin: 'http://127.0.0.1:4792', ...authHeaders() },
    });
    expect(res.status).toBe(200);
    const next = await waitFor(() => {
      const w = windows()['4792'];
      return w && w.pid !== first.pid ? w : null;
    });
    expect(await info(4792)).toMatchObject({ root: project });
    const a = argsOf(next.pid);
    expect(a).toContain('--continue');
    expect(a).not.toContain('--new');
    expect(next.launcherPid).toBe(first.launcherPid);
  }, 15000);

  it('a child killed by a signal counts as a crash and is relaunched with --continue', async () => {
    const r = launch(['--port', '4793', '--resume', 'abc-1', '--fork']);
    const first = await waitFor(() => windows()['4793']);
    process.kill(first.pid, 'SIGKILL');
    const next = await waitFor(() => {
      const w = windows()['4793'];
      return w && w.pid !== first.pid ? w : null;
    });
    const a = argsOf(next.pid);
    expect(a).toContain('--continue');
    expect(a).not.toContain('--resume');
    expect(a).not.toContain('--fork');
    expect(r.err()).toMatch(/relaunching \(1 crash/);
    expect(alive(r.p.pid!)).toBe(true);
  }, 15000);

  it('5 fast crashes give up with the crash code, the crash pause between each', async () => {
    const pause = 600; // longer than a crashing server's start (~0.2 s): each gap below is the pause plus that start
    const r = launch(['--port', '4794'], { NOTA_BENE_TEST_CRASH: '1', NOTA_BENE_TEST_CRASH_PAUSE_MS: String(pause) });
    const told: number[] = []; // when each "relaunching" line arrives
    r.p.stderr!.on('data', (d) => { for (const _ of String(d).matchAll(/relaunching/g)) told.push(Date.now()); });
    expect(await r.exited).toBe(1);
    expect(r.err().match(/relaunching/g)).toHaveLength(4);
    expect(r.err()).toMatch(/giving up/);
    const gaps = told.slice(1).map((t, i) => t - told[i]!);
    for (const g of gaps) expect(g).toBeGreaterThanOrEqual(pause);
    expect(windows()['4794']).toBeUndefined();
  }, 15000);

  it('an install with no agent binary stops at once, with no relaunch', async () => {
    const r = launch(['--port', '4794'], { NOTA_BENE_TEST_CRASH: '76' });
    expect(await r.exited).toBe(76);
    expect(r.err()).not.toMatch(/relaunching/);
    expect(windows()['4794']).toBeUndefined();
  }, 15000);

  // what Claude Code sends when a background task running the launcher is stopped
  // SIGTERM takes the same handler (the parent-shell test below goes through it)
  // Windows: a signal cannot be sent to one process (kill() is TerminateProcess, Ctrl+C reaches a whole console); the stop it
  // takes is the parent-shell test's
  it.skipIf(WIN)('SIGINT stops the child, removes the entry and exits 0 without a relaunch', async () => {
    const r = launch(['--port', '4795']);
    const w = await waitFor(() => windows()['4795']);
    r.p.kill('SIGINT');
    expect(await r.exited).toBe(0);
    expect(windows()['4795']).toBeUndefined();
    expect(alive(w.pid)).toBe(false);
    await new Promise((res) => setTimeout(res, 1500)); // no relaunch shows up
    expect(await info(4795)).toBeNull();
  }, 15000);

  it('a SIGKILLed launcher takes its server with it: gone within 5 s, port free (the IPC channel to the server closes)', async () => {
    const r = launch(['--port', '4794']);
    const w = await waitFor(() => windows()['4794']);
    await waitFor(() => info(4794));
    r.p.kill('SIGKILL');
    expect(await r.exited).toBeNull();
    const t0 = Date.now();
    await waitFor(() => !alive(w.pid), 5000);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(await portFree(4794)).toBe(true);
    // the stale entry (launcher and server dead) is pruned by the next --find
    expect(bin(['--find', project]).status).toBe(1);
    expect(windows()['4794']).toBeUndefined();
  }, 15000);

  it('a launcher whose parent shell is SIGKILLed stops with its server: gone within 6 s, port free', async () => {
    // `; true`: the shell stays the launcher's parent instead of exec-ing it. Windows: a node process stands in for the shell,
    // its child detached (libuv puts a node's other children in a job that dies with it), and the launcher stops its server
    // through the IPC stop message, not a signal
    const q = (a: string) => `'${a.replace(/'/g, `'\\''`)}'`;
    const argv = [BIN, project, '--port', '4793', '--fake', FAKE, '--no-open'];
    const cmd = [process.execPath, ...argv].map(q).join(' ');
    const wrapper = WIN
      ? spawn(process.execPath, ['-e', `require('node:child_process').spawn(process.execPath, ${JSON.stringify(argv)}, { stdio: 'inherit', detached: true }); setInterval(() => {}, 60000);`], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn('/bin/sh', ['-c', `${cmd}; true`], { env: env(), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    groups.add(wrapper.pid!);
    let err = '';
    wrapper.stderr!.on('data', (d) => (err += d));
    const w = await waitFor(() => windows()['4793']);
    await waitFor(() => info(4793));
    expect(w.launcherPid).not.toBe(wrapper.pid);
    process.kill(wrapper.pid!, 'SIGKILL'); // the shell only, not its group
    const t0 = Date.now();
    await waitFor(() => !alive(w.launcherPid!) && !alive(w.pid), 6000);
    expect(Date.now() - t0).toBeLessThan(6000);
    expect(await portFree(4793)).toBe(true);
    expect(windows()['4793']).toBeUndefined(); // stopped as on SIGTERM: unregistered
    expect(err).toMatch(/the parent process \(pid \d+\) is gone — stopping/);
  }, 15000);

  it('without --port takes the first free port of the range, by a real bind test (loopback and wildcard holders)', async () => {
    await hold(4791);
    await hold(4792, '0.0.0.0');
    const expected = await firstFree(4793, 4795);
    launch([], { NOTA_BENE_PORT_RANGE: '4791-4795' });
    const w = await waitFor(() => windows()[String(expected)]);
    expect(w.root).toBe(project);
    expect(Object.keys(windows())).toEqual([String(expected)]);
  }, 15000);

  it('a first start that loses the port (server exits 98) retries once on a free port when the port was picked', async () => {
    await hold(4791); // passes no bind test, but the launcher was told the port was auto-picked (as --detach does)
    const r = launch(['--port', '4791'], { NOTA_BENE_AUTOPORT: '1', NOTA_BENE_PORT_RANGE: '4791-4795' });
    const expected = await firstFree(4792, 4795);
    const w = await waitFor(() => windows()[String(expected)]);
    expect(w.root).toBe(project);
    expect(r.err()).toMatch(new RegExp(`port 4791 was taken meanwhile, retrying on ${expected}`));
    expect(windows()['4791']).toBeUndefined();
  }, 15000);

  it('an explicit busy --port is an error (98), not a crash loop', async () => {
    await hold(4791);
    const t0 = Date.now();
    const r = launch(['--port', '4791']);
    expect(await r.exited).toBe(98);
    expect(r.err()).toMatch(/port 4791 is in use/);
    expect(r.err()).not.toMatch(/relaunching/);
    expect(Date.now() - t0).toBeLessThan(5000);
  }, 15000);

  it('a relaunch reopens the folder the window switched to', async () => {
    const projB = path.join(tmp, 'projB');
    fs.mkdirSync(projB);
    // a session lives in projB, so the server lets a new session open there
    const fake = path.join(tmp, 'fake.json');
    fs.writeFileSync(fake, JSON.stringify({
      sessions: [{ id: '33333333-3333-4333-8333-333333333333', cwd: '../projB', lastModified: 1, fileSize: 1, history: [] }],
      turns: [{ text: 'hi' }],
    }));
    launch(['--port', '4792'], {}, fake);
    const first = await waitFor(() => windows()['4792']);
    const ws = new WS(`${(await agentAt(4792)).replace('http', 'ws')}/ws`, { headers: authHeaders() });
    await new Promise((res, rej) => {
      ws.onopen = res;
      ws.onerror = rej;
    });
    ws.send(JSON.stringify({ type: 'switch', id: null, dir: projB }));
    // the supervised server re-registers itself with the new root
    await waitFor(async () => (await info(4792))?.root === projB && windows()['4792']?.root === projB);
    ws.close();
    const res = await fetch(`${await agentAt(4792)}/restart-server`, {
      method: 'POST',
      headers: { origin: 'http://127.0.0.1:4792', ...authHeaders() },
    });
    expect(res.status).toBe(200);
    const next = await waitFor(() => {
      const w = windows()['4792'];
      return w && w.pid !== first.pid ? w : null;
    });
    expect(await info(4792)).toMatchObject({ root: projB });
    expect(next.root).toBe(projB);
    expect(argsOf(next.pid)).toContain(projB);
  }, 15000);

  it('a launch during the restart gap waits for the server: another folder opens in it, a folder it holds gets its agent back, no folder its home', async () => {
    launch(['--port', '4791'], { NOTA_BENE_TEST_CRASH_PAUSE_MS: '2000' });
    const projB = path.join(tmp, 'projB');
    fs.mkdirSync(projB);
    const crash = async () => {
      const w = await waitFor(() => { const x = windows()['4791']; return x && alive(x.pid) ? x : null; });
      process.kill(w.pid, 'SIGKILL');
      await waitFor(() => !alive(w.pid));
    };
    await crash();
    const b = launch([], {}, FAKE, projB);
    expect(await b.exited, b.err()).toBe(0);
    const m = /^nota-bene: opened at http:\/\/127\.0\.0\.1:4791\/a\/(claude-[a-z2-7]{6})\/\n$/.exec(b.out());
    expect(m, b.out()).not.toBeNull();
    await crash();
    const again = launch([], {}, FAKE, projB);
    expect(await again.exited, again.err()).toBe(0);
    expect(again.out()).toBe(`nota-bene: already open at http://127.0.0.1:4791/a/${m![1]}/\n`);
    expect((await info(4791))!.agents.filter((a) => a.root === projB)).toHaveLength(1);
    await crash();
    const top = spawnSync(process.execPath, [BIN, '--detach', '--no-open'], { env: env(), encoding: 'utf8', timeout: 20000 });
    expect(top.stdout, top.stderr).toBe(`already-open http://127.0.0.1:4791/#t=${await loginOf(4791)}\n`);
    expect(Object.keys(windows())).toEqual(['4791']);
  }, 60000);

  it('a server that is not back in time: the launch starts one of its own, on another port (the restarting one keeps its)', async () => {
    const a = launch(['--port', '4791'], { NOTA_BENE_TEST_CRASH_PAUSE_MS: '3000' });
    const first = await waitFor(() => windows()['4791']);
    const projB = path.join(tmp, 'projB');
    fs.mkdirSync(projB);
    process.kill(first.pid, 'SIGKILL');
    const b = launch([], { NOTA_BENE_TEST_RESTART_WAIT_MS: '300' }, FAKE, projB); // 10 s for real
    const bPort = await waitFor(() => Object.entries(windows()).find(([, w]) => w.root === projB)?.[0]);
    expect(bPort).not.toBe('4791');
    const back = await waitFor(() => {
      const w = windows()['4791'];
      return w && w.pid !== first.pid && w.root === project ? w : null;
    });
    expect(back.launcherPid).toBe(a.p.pid);
    expect(await info(4791)).toMatchObject({ root: project });
    expect(await info(Number(bPort))).toMatchObject({ root: projB });
    expect(alive(b.p.pid!)).toBe(true);
  }, 20000);

  it('a launch of the same folder during the restart gap waits for the window instead of opening a second one', async () => {
    launch(['--port', '4792']);
    const first = await waitFor(() => windows()['4792']);
    process.kill(first.pid, 'SIGKILL');
    await waitFor(() => !alive(first.pid));
    const r = launch([]);
    expect(await r.exited, r.err()).toBe(0);
    expect(r.out()).toBe(`nota-bene: already open at ${await agentAt(4792)}/\n`);
    expect(Object.keys(windows())).toEqual(['4792']);
  }, 20000);

  it('a window stuck "building" is waited for only up to the cap, with one notice on stderr (--find too)', () => {
    const dead = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);
    const launcher = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' }); // a live "launcher" the cleanup may kill
    groups.add(launcher.pid!);
    fs.mkdirSync(path.join(home, 'windows'), { recursive: true });
    fs.writeFileSync(path.join(home, 'windows', '4793.json'), JSON.stringify({ root: project, pid: dead, launcherPid: launcher.pid, startedAt: Date.now(), building: true }));
    const t0 = Date.now();
    const r = bin(['--find', project], { NOTA_BENE_REBUILD_WAIT_MAX_MS: '1500' });
    expect(r.status).toBe(1);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1400);
    expect(r.stderr.match(/waiting for a rebuild/g)).toHaveLength(1);
  }, 20000);

  it('an entry from before the last boot is no restart, whatever process has its launcher pid now: a launch starts a server at once', async () => {
    const other = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' }); // an unrelated live process on the launcher's pid
    groups.add(other.pid!);
    fs.mkdirSync(path.join(home, 'windows'), { recursive: true });
    fs.writeFileSync(path.join(home, 'windows', '4793.json'), JSON.stringify({ root: path.join(tmp, 'gone'), pid: deadPid(), launcherPid: other.pid, startedAt: Date.now() - os.uptime() * 1000 - 60_000, building: true }));
    const r = launch(['--detach'], { NOTA_BENE_REBUILD_WAIT_MAX_MS: '3000' });
    expect(await r.exited, r.err()).toBe(0);
    expect(r.out()).toMatch(/^opened /);
    expect(r.err()).not.toMatch(/waiting for a rebuild/);
  }, 30000);

  it('a relaunch that finds its port taken gives up at once, not after 5 crashes', async () => {
    const r = launch(['--port', '4793'], { NOTA_BENE_TEST_CRASH_PAUSE_MS: '1000' });
    const first = await waitFor(() => windows()['4793']);
    process.kill(first.pid, 'SIGKILL');
    // take the port inside the real 1 s crash pause (retry while the dead server's socket is being released)
    await waitFor(() => new Promise<boolean>((res) => {
      const s = net.createServer((sock) => {
        sock.on('error', () => {});
        sockets.add(sock);
      });
      s.once('error', () => res(false));
      s.listen(4793, '127.0.0.1', () => {
        servers.push(s);
        res(true);
      });
    }), 900);
    expect(await r.exited).toBe(98);
    expect(r.err()).toMatch(/port 4793 was taken during the restart/);
    expect(r.err().match(/relaunching/g)).toHaveLength(1); // the SIGKILL crash only
    expect(windows()['4793']).toBeUndefined();
  }, 15000);

  it('more than 10 restarts (75) within a minute give up', async () => {
    const r = launch(['--port', '4794'], { NOTA_BENE_TEST_CRASH: '75' });
    expect(await r.exited).toBe(75);
    expect(r.err()).toMatch(/11 restarts in the last minute — restarting in a loop, giving up/);
  }, 15000);

  it('--detach prints exactly the URL and exits 0 while the window keeps running', async () => {
    const r = spawnSync(process.execPath, [BIN, project, '--port', '4793', '--detach', '--fake', FAKE, '--no-open'], {
      env: env(),
      encoding: 'utf8',
      timeout: 25000,
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`opened ${await loginUrlOf(4793)}\n`);
    const w = windows()['4793']!; // the URL comes only after the registry has the window
    expect(w.root).toBe(project);
    expect(alive(w.launcherPid!)).toBe(true);
    expect(fs.existsSync(path.join(tmp, 'nota-bene-4793.log'))).toBe(true);
    expect(await info(4793)).toMatchObject({ root: project });
    // a second launch on the same folder, plain and --detach, gives way to the window
    const r2 = launch([]);
    expect(await r2.exited, r2.err()).toBe(0);
    expect(r2.out()).toBe(`nota-bene: already open at ${await agentAt(4793)}/\n`);
    const d2 = launch(['--detach']);
    expect(await d2.exited, d2.err()).toBe(0);
    expect(d2.out()).toBe(`already-open ${await agentAt(4793)}/#t=${await loginOf(4793)}\n`);
    expect(Object.keys(windows())).toEqual(['4793']);
    // a window missing from the registry (a failed registry write) is found by /info
    const other = path.join(tmp, 'project-b');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(home, 'token'), 'e'.repeat(64), { mode: 0o600 }); // the fake window needs a token to prove with
    const s2 = http.createServer(await fakeWindowHandler(other));
    await new Promise<void>((r) => s2.listen(4792, '127.0.0.1', () => r()));
    try {
      const d3 = launch(['--detach'], {}, FAKE, other);
      expect(await d3.exited, d3.err()).toBe(0);
      expect(d3.out()).toBe(`already-open http://127.0.0.1:4792/#t=${(await import('../server/src/auth.ts')).loginCredential(tokenOf(), 4792, FAKE_NONCE)}\n`);
      expect(Object.keys(windows())).toEqual(['4793']);
    } finally {
      s2.closeAllConnections();
      await new Promise((r) => s2.close(r));
    }
  }, 40000);

  it('a second folder opens as an agent of the running server (epic 383), not as a window of its own', async () => {
    const a = launch(['--detach']);
    expect(await a.exited, a.err()).toBe(0);
    const port = Number(Object.keys(windows())[0]);
    const other = path.join(tmp, 'project-b');
    fs.mkdirSync(other);
    const b = launch(['--detach'], {}, FAKE, other);
    expect(await b.exited, b.err()).toBe(0);
    const m = new RegExp(`^opened http://127\\.0\\.0\\.1:${port}/a/(claude-[a-z2-7]{6})/${loginRe}\\n$`).exec(b.out());
    expect(m, b.out()).not.toBeNull();
    expect(Object.keys(windows())).toEqual([String(port)]);
    // again: the same agent, and a plain launch says where it is without the login
    const c = launch(['--detach'], {}, FAKE, other);
    expect(await c.exited, c.err()).toBe(0);
    expect(c.out()).toMatch(new RegExp(`^already-open http://127\\.0\\.0\\.1:${port}/a/${m![1]}/${loginRe}\\n$`));
    const d = launch([], {}, FAKE, other);
    expect(await d.exited, d.err()).toBe(0);
    expect(d.out()).toBe(`nota-bene: already open at http://127.0.0.1:${port}/a/${m![1]}/\n`);
    expect(fs.existsSync(launchLock())).toBe(false);
    // with the browser (as /nb runs it: --detach, no --no-open), the page opened logs in to that agent
    const log = path.join(tmp, 'opened-attach.log');
    const e = spawnSync(process.execPath, [BIN, other, '--detach', '--fake', FAKE], { env: env(openerStub(path.join(tmp, 'opener-attach'), log)), encoding: 'utf8', timeout: 20000 });
    expect(e.status, e.stderr).toBe(0);
    const pages = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
    await waitFor(() => pages().length > 0);
    expect(fs.readFileSync(pages()[0]!, 'utf8')).toMatch(new RegExp(`http://127\\.0\\.0\\.1:${port}/a/${m![1]}/${loginRe}`));
  }, 40000);

  it('the launcher hint puts a new folder in the hinted profile, and a server it spawns has no CLAUDE_CONFIG_DIR from the hint', async () => {
    const known = path.join(tmp, 'known');
    fs.mkdirSync(known);
    recordRecent(home, known, 'claude'); // opened before profiles: main's, whatever the shell says
    const work = new ProfileStore(home).create({ name: 'Work', colour: PALETTE[1]! });
    const hint = { CLAUDE_CONFIG_DIR: path.join(home, 'profiles', work.id, 'claude') };
    const a = launch(['--detach'], hint);
    expect(await a.exited, a.err()).toBe(0);
    const b = launch(['--detach'], hint, FAKE, known);
    expect(await b.exited, b.err()).toBe(0);
    expect([new ProfileStore(home).profileOf(project), new ProfileStore(home).profileOf(known)]).toEqual([work.id, MAIN]);
    // the server goes without the hint's folder variables (main stays main); any other one stays as it is
    const under = (v: string) => path.join(stateBaseDir(), 'profiles', 'abc234', v);
    const env = serverEnv({ CLAUDE_CONFIG_DIR: under('claude'), CODEX_HOME: under('codex'), KEEP: '1' }, 1);
    expect([env.CLAUDE_CONFIG_DIR, env.CODEX_HOME, env.KEEP]).toEqual([undefined, undefined, '1']);
    expect(serverEnv({ CLAUDE_CONFIG_DIR: '/x/claude' }, 1).CLAUDE_CONFIG_DIR).toBe('/x/claude');
  }, 40000);

  it('with no hint, the launcher puts a new folder in the profile its neighbours share', async () => {
    const work = new ProfileStore(home).create({ name: 'Work', colour: PALETTE[1]! });
    const parent = path.join(tmp, 'work-repos');
    for (const n of ['a', 'b', 'new']) fs.mkdirSync(path.join(parent, n), { recursive: true });
    new ProfileStore(home).assign(path.join(parent, 'a'), work.id);
    new ProfileStore(home).assign(path.join(parent, 'b'), work.id);
    const a = launch(['--detach'], {}, FAKE, path.join(parent, 'new'));
    expect(await a.exited, a.err()).toBe(0);
    expect(new ProfileStore(home).profileOf(path.join(parent, 'new'))).toBe(work.id);
  }, 40000);

  it('issue 642: a folder whose agent was closed opens a new agent there, not the server\'s home', async () => {
    const a = launch(['--detach']);
    expect(await a.exited, a.err()).toBe(0);
    const port = Number(Object.keys(windows())[0]);
    const other = path.join(tmp, 'project-b');
    fs.mkdirSync(other);
    const b = launch(['--detach'], {}, FAKE, other);
    expect(await b.exited, b.err()).toBe(0);
    const first = (await info(port))!.agents.find((x) => x.root === project)!.id;
    const close = await fetch(`http://127.0.0.1:${port}/a/${first}/control/close`, { method: 'POST', headers: { 'x-nota-bene-control': fs.readFileSync(path.join(home, 'control-token'), 'utf8').trim() } });
    expect(close.status).toBe(200);
    expect((await info(port))!.root).toBe(project); // the server keeps the folder (issue 639)
    const c = launch(['--detach']);
    expect(await c.exited, c.err()).toBe(0);
    const m = new RegExp(`^opened http://127\\.0\\.0\\.1:${port}/a/(claude-[a-z2-7]{6})/${loginRe}\\n$`).exec(c.out());
    expect(m, c.out()).not.toBeNull();
    expect(m![1]).not.toBe(first);
    expect(Object.keys(windows())).toEqual([String(port)]);
  }, 40000);

  it('two parallel --detach launches on one folder end with ONE window: one says opened, the other already-open', async () => {
    const [a, b] = [launch(['--detach']), launch(['--detach'])];
    expect(await a.exited, a.err()).toBe(0);
    expect(await b.exited, b.err()).toBe(0);
    const [verbA, urlA] = a.out().trim().split(' ');
    const [verbB, urlB] = b.out().trim().split(' ');
    expect([verbA, verbB].sort()).toEqual(['already-open', 'opened']);
    const entries = Object.entries(windows()).filter(([, w]) => w.root === project);
    expect(entries).toHaveLength(1);
    // the new window's home, and its agent of the folder (issue 642)
    const port = Number(entries[0]![0]);
    const [opened, again] = verbA === 'opened' ? [urlA, urlB] : [urlB, urlA];
    expect(opened).toBe(await loginUrlOf(port));
    expect(again).toBe(`${await agentAt(port)}/#t=${await loginOf(port)}`);
    const roots = [];
    for (let p = 4791; p <= 4795; p++) roots.push((await info(p))?.root);
    expect(roots.filter((r) => r === project)).toHaveLength(1);
    expect(fs.existsSync(launchLock())).toBe(false); // released once the window was registered
  }, 30000);

  it.each([
    ['its owner is dead', (lock: string) => fs.writeFileSync(lock, String(deadPid()))],
    ['it is older than 60 s', (lock: string) => {
      fs.writeFileSync(lock, String(process.pid)); // alive, but stuck
      const old = (Date.now() - 61_000) / 1000;
      fs.utimesSync(lock, old, old);
    }],
  ])('a stale launch lock (%s) is broken', async (_, make) => {
    fs.mkdirSync(path.dirname(launchLock()), { recursive: true });
    make(launchLock());
    const t0 = Date.now();
    const r = launch(['--detach']);
    expect(await r.exited, r.err()).toBe(0);
    expect(Date.now() - t0).toBeLessThan(10_000); // not the 30 s wait-then-go-unguarded
    expect(r.out()).toMatch(new RegExp(`^opened http://127\\.0\\.0\\.1:\\d+/a/[a-z]+-[a-z2-7]{6}/${loginRe}\\n$`));
    expect(fs.existsSync(launchLock())).toBe(false);
  }, 20000);

  it.each(['', 'garbage'])('a fresh lock holding %j is held, not taken for dead', async (content) => {
    fs.mkdirSync(path.dirname(launchLock()), { recursive: true });
    fs.writeFileSync(launchLock(), content);
    const saved = process.env.NOTA_BENE_HOME;
    process.env.NOTA_BENE_HOME = home;
    try {
      const t0 = Date.now();
      const release = await acquireLaunchLock(300);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(300); // waited, then went on unguarded
      release();
      expect(fs.readFileSync(launchLock(), 'utf8')).toBe(content); // not ours: untouched
    } finally {
      if (saved === undefined) delete process.env.NOTA_BENE_HOME;
      else process.env.NOTA_BENE_HOME = saved;
    }
  });

  it('a --detach timeout kills the detached launcher and its server, then releases the lock', async () => {
    const r = launch(['--detach'], { NOTA_BENE_DETACH_WAIT_MS: '1' });
    expect(await r.exited).toBe(1);
    expect(r.err()).toMatch(/the server did not come up in 0\.001s/);
    expect(fs.existsSync(launchLock())).toBe(false);
    await new Promise((res) => setTimeout(res, 500));
    expect(allArgs().filter((l) => l.includes(project))).toEqual([]);
    for (let p = 4791; p <= 4795; p++) expect((await info(p))?.root).not.toBe(project);
  }, 15000);

  it('a picked port avoids the dev port 4780 and the smoke/test ports 4790-4795, unless the range is set', () => {
    const ports: number[] = candidatePorts({});
    expect(ports[0]).toBe(4777);
    expect(ports.at(-1)).toBe(4799);
    for (const p of [4780, 4790, 4791, 4792, 4793, 4794, 4795]) expect(ports).not.toContain(p);
    expect(ports).toContain(4781);
    expect(ports).toContain(4796);
    expect(candidatePorts({ NOTA_BENE_PORT_RANGE: '4791-4795' })).toEqual([4791, 4792, 4793, 4794, 4795]);
  });

  it('refuses $HOME and /', () => {
    for (const dir of [tmp, '/']) { // Windows: `/` is the current drive's root
      const r = bin([dir, '--no-open'], { HOME: tmp, USERPROFILE: tmp });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/refusing to open the whole .* as a project — name a project folder/);
    }
  });

  it('no folder (--app: the app icon) opens the home page: a server with no agent, which the next start finds; a folder opens in it', async () => {
    const r = spawnSync(process.execPath, [BIN, '--app', '--port', '4793', '--fake', FAKE, '--no-open'], { env: env(), encoding: 'utf8', timeout: 25000 });
    expect(r.status, r.stderr).toBe(0);
    const top = `http://127.0.0.1:4793/#t=${await loginOf(4793)}`;
    expect(r.stdout).toBe(`opened ${top}\n`);
    expect((await info(4793))!.agents).toEqual([]);
    expect(bin(['--detach', '--no-open']).stdout).toBe(`already-open ${top}\n`);
    expect(bin([project, '--detach', '--no-open']).stdout).toMatch(/^opened http:\/\/127\.0\.0\.1:4793\/a\/claude-[a-z2-7]{6}\/#t=/);
    // a session is a folder's
    for (const a of [['--new'], ['--continue'], ['--resume', 'x']]) expect(bin(a).status, a.join(' ')).toBe(2);
  }, 30000);

  it.skipIf(WIN)('shortcut installs the app icon and prints where (this checkout\'s: Nota Bene Dev)', () => {
    const r = bin(['shortcut'], { HOME: tmp, XDG_DATA_HOME: path.join(tmp, 'data') });
    expect(r.status, r.stderr).toBe(0);
    const at = process.platform === 'darwin' ? path.join(tmp, 'Applications', 'Nota Bene Dev.app') : path.join(tmp, 'data', 'applications', 'nota-bene-dev.desktop');
    expect(r.stdout).toBe(`nota-bene: app icon installed: ${at}\n`);
    expect(fs.existsSync(at)).toBe(true);
  });

  it('--last prints the saved session only while its transcript exists', () => {
    const id = '0123abcd-0000-4000-8000-000000000000';
    fs.writeFileSync(path.join(home, 'sessions.json'), JSON.stringify({ [project]: id }));
    expect(bin(['--last', project]).status).toBe(1);
    fs.mkdirSync(path.join(tmp, 'claude/projects/x'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'claude/projects/x', `${id}.jsonl`), '');
    const r = bin(['--last', project]);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(id);
  });

  it("--last looks for the transcript in the folder's profile", () => {
    const id = '0123abcd-0000-4000-8000-000000000001';
    const work = new ProfileStore(home).create({ name: 'Work', colour: PALETTE[1]! });
    new ProfileStore(home).assign(project, work.id);
    fs.writeFileSync(path.join(home, 'sessions.json'), JSON.stringify({ [project]: id }));
    fs.mkdirSync(path.join(tmp, 'claude/projects/x'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'claude/projects/x', `${id}.jsonl`), '');
    expect(bin(['--last', project]).status).toBe(1); // main's has it, the profile's not
    const own = path.join(home, 'profiles', work.id, 'claude', 'projects', 'x');
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, `${id}.jsonl`), '');
    expect(bin(['--last', project]).stdout.trim()).toBe(id);
  });
});

describe('handoverTarget', () => {
  it('is current only when published, both plain x.y.z, and current is newer', () => {
    const t = (own: string, current: string | null, published: boolean) => handoverTarget({ own, current, published });
    expect(t('1.6.0', '1.7.0', true)).toBe('1.7.0');
    expect(t('1.7.0', '1.6.0', true)).toBeNull();
    expect(t('1.7.0', '1.7.0', true)).toBeNull();
    expect(t('1.6.0', '1.7.0', false)).toBeNull();
    expect(t('1.6.0', null, true)).toBeNull();
    expect(t('1.6.0', '1.7.0-rc.1', true)).toBeNull();
    expect(t('v1.6.0-3-gabc', '1.7.0', true)).toBeNull(); // a checkout's git describe never compares
  });
});

describe('handover to the current version', () => {
  const OWN = (JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
  // the newer version a handover goes to: one that never ships, so no release of ours is ever newer (1.99.0 was, at 2.0.0)
  const FUTURE = '999.999.999';
  const runtime = () => path.join(home, 'runtime');
  const stubLog = () => path.join(tmp, 'stub.log');
  const serverLog = () => path.join(tmp, 'server.log');
  /** runtime/<v>/ with a stub launcher that appends its argv and env to stub.log and exits with `code` (a JS expression) */
  function installStub(v: string, code: number | string): void {
    const bin = path.join(runtime(), v, 'node_modules', 'nota-bene-ide', 'bin', 'nota-bene.mjs');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, `import fs from 'node:fs';\nconst code = ${code};\nfs.appendFileSync(${JSON.stringify(stubLog())}, JSON.stringify({ argv: process.argv.slice(2), env: process.env }) + '\\n');\nprocess.exit(code);\n`);
  }
  const setCurrent = (v: string) => {
    fs.mkdirSync(runtime(), { recursive: true });
    fs.writeFileSync(path.join(runtime(), 'current'), v);
  };
  const stubRuns = (): { argv: string[]; env: Record<string, string> }[] =>
    fs.existsSync(stubLog()) ? fs.readFileSync(stubLog(), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  /**
   * NODE_OPTIONS preload: in each checkout server (not the launchers, not the stub) records the env it got to server.log,
   * and in the first one, with `thenCurrent`, points runtime/current at it (so the launcher's first start runs itself).
   */
  function serverPreload(thenCurrent?: string): Record<string, string> {
    const f = path.join(tmp, 'preload.mjs');
    const main = fileURLToPath(new URL('../server/src/main.ts', import.meta.url));
    fs.writeFileSync(f, `import fs from 'node:fs';
if (process.argv[1] === ${JSON.stringify(main)}) {
  const first = !fs.existsSync(${JSON.stringify(serverLog())});
  fs.appendFileSync(${JSON.stringify(serverLog())}, JSON.stringify({ env: process.env }) + '\\n');
  ${thenCurrent ? `if (first) fs.writeFileSync(${JSON.stringify(path.join(runtime(), 'current'))}, ${JSON.stringify(thenCurrent)});` : ''}
}
`);
    return { NODE_OPTIONS: `--import ${WIN ? pathToFileURL(f).href : f}` }; // Windows: a drive path would read as a URL scheme
  }
  const serverRuns = (): { env: Record<string, string> }[] =>
    fs.existsSync(serverLog()) ? fs.readFileSync(serverLog(), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];

  it('a server exit 77 starts the current launcher on the same port with the same nonce', async () => {
    installStub(FUTURE, 0);
    fs.mkdirSync(runtime(), { recursive: true });
    const r = launch(['--port', '4791'], { NOTA_BENE_TEST_PUBLISHED: '1', NOTA_BENE_TEST_CRASH: '77', ...serverPreload(FUTURE) });
    expect(await r.exited).toBe(0);
    const [srv] = serverRuns();
    expect(serverRuns()).toHaveLength(1);
    expect(srv!.env.NOTA_BENE_HANDOVER).toBe('1'); // a published launcher's server may exit 77
    const runs = stubRuns();
    expect(runs).toHaveLength(1);
    const { argv, env: e } = runs[0]!;
    expect(argv[0]).toBe(project);
    expect(argv.slice(argv.indexOf('--port'), argv.indexOf('--port') + 2)).toEqual(['--port', '4791']);
    expect(argv).toContain('--no-open');
    expect(e.NOTA_BENE_INNER).toBe('1');
    expect(e.NOTA_BENE_HANDOVER_NONCE).toMatch(/^[0-9a-f]{32}$/);
    expect(e.NOTA_BENE_HANDOVER_NONCE).toBe(srv!.env.NOTA_BENE_NONCE);
    expect(e.NOTA_BENE_UPDATED_FROM).toBe(OWN);
    expect(e.NOTA_BENE_TEST_CRASH).toBeUndefined(); // the test hook fires once per outer part
  }, 20000);

  it('an inner launcher exit 77 runs the current launcher again, updated from the version that exited', async () => {
    installStub(FUTURE, `fs.existsSync(${JSON.stringify(stubLog())}) ? 0 : 77`);
    setCurrent(FUTURE);
    const r = launch(['--port', '4794'], { NOTA_BENE_TEST_PUBLISHED: '1' });
    expect(await r.exited).toBe(0);
    const runs = stubRuns();
    expect(runs).toHaveLength(2);
    expect(runs[0]!.env.NOTA_BENE_UPDATED_FROM).toBeUndefined(); // the first start is no update
    expect(runs[1]!.env.NOTA_BENE_UPDATED_FROM).toBe(FUTURE);
    // the stub recorded no nonce: a fresh one (the recorded-nonce case has its own test)
    expect(runs[1]!.env.NOTA_BENE_HANDOVER_NONCE).not.toBe(runs[0]!.env.NOTA_BENE_HANDOVER_NONCE);
    expect(runs[1]!.argv).toContain('4794');
    expect(fs.readFileSync(path.join(runtime(), 'current'), 'utf8')).toBe(FUTURE); // a 77 is no failure
  }, 20000);

  it('a new version that exits at once is rolled back', async () => {
    installStub(FUTURE, 1);
    setCurrent(OWN); // what the update replaced
    setCurrent(FUTURE);
    fs.writeFileSync(path.join(runtime(), 'state.json'), JSON.stringify({ auto: false, previous: OWN }));
    const r = launch(['--port', '4792'], { NOTA_BENE_TEST_PUBLISHED: '1' });
    await waitFor(async () => (await info(4792))?.root === project, 15000);
    expect(stubRuns()).toHaveLength(1); // the first start went to the new version, with the user's own args
    expect(stubRuns()[0]!.argv).toContain('--fake');
    expect(fs.readFileSync(path.join(runtime(), 'current'), 'utf8').trim()).toBe(OWN);
    const state = JSON.parse(fs.readFileSync(path.join(runtime(), 'state.json'), 'utf8'));
    expect(state.rolledBack.version).toBe(FUTURE);
    expect(fs.readFileSync(path.join(runtime(), 'update.log'), 'utf8')).toMatch(/999\.999\.999.*rolled back/);
    expect(r.err()).toMatch(/rolled back/);
    const w = await waitFor(() => windows()['4792']);
    expect(w.launcherPid).toBe(r.p.pid); // the outer part runs the window itself now
    expect((w as Win & { version?: string }).version).toBe(OWN);
    expect(alive(r.p.pid!)).toBe(true);
  }, 30000);

  it('--detach with a handover prints the URL of the window the new version runs (its registry entry is the inner launcher\'s)', async () => {
    // runtime FUTURE's launcher is this checkout's (a symlink): a real window, run by an inner launcher
    const v = path.join(runtime(), FUTURE, 'node_modules', 'nota-bene-ide', 'bin');
    fs.mkdirSync(v, { recursive: true });
    fs.symlinkSync(BIN, path.join(v, 'nota-bene.mjs'));
    setCurrent(FUTURE);
    const r = spawnSync(process.execPath, [BIN, project, '--port', '4795', '--detach', '--fake', FAKE, '--no-open'], {
      env: env({ NOTA_BENE_TEST_PUBLISHED: '1' }), encoding: 'utf8', timeout: 25000,
    });
    const w = windows()['4795'];
    if (w?.launcherPid) { // the outer part, the inner launcher's parent: only when that is this test's own launcher
      // an orphan's parent is 1 (launchd, init), and stopping its group is kill(-1): every process of the user
      const outer = WIN ? winProcs().find((x) => x.pid === w.launcherPid)?.ppid : Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(w.launcherPid)], { encoding: 'utf8' }).trim());
      let args = '';
      try { if (outer && outer > 1) args = argsOf(outer); } catch { /* gone */ }
      if (args.includes(BIN) && args.includes(project)) groups.add(outer!);
    }
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`opened ${await loginUrlOf(4795)}\n`);
    expect(argsOf(w!.launcherPid!)).toContain(path.join(v, 'nota-bene.mjs'));
    expect(await info(4795)).toMatchObject({ root: project });
  }, 30000);

  it('a new version whose window hangs (no /info, SIGTERM ignored, port held) is stopped with its whole group and rolled back', async () => {
    const bin = path.join(runtime(), FUTURE, 'node_modules', 'nota-bene-ide', 'bin', 'nota-bene.mjs');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    const held = path.join(tmp, 'held.pid');
    // the "server": holds the port, never answers, ignores SIGTERM; the "launcher" ignores SIGTERM too
    const server = `process.on('SIGTERM', () => {}); require('node:net').createServer(() => {}).listen(Number(process.argv[1]), '127.0.0.1', () => require('node:fs').writeFileSync(${JSON.stringify(held)}, String(process.pid)));`;
    fs.writeFileSync(bin, `import { spawn } from 'node:child_process';
process.on('SIGTERM', () => {});
const port = process.argv[process.argv.indexOf('--port') + 1];
spawn(process.execPath, ['-e', ${JSON.stringify(server)}, port], { stdio: 'ignore' });
setInterval(() => {}, 1000);
`);
    setCurrent(FUTURE);
    const r = launch(['--port', '4791'], { NOTA_BENE_TEST_PUBLISHED: '1', NOTA_BENE_TEST_HANDOVER_INFO_MS: '1500' });
    const hung = Number(await waitFor(() => fs.existsSync(held) && fs.readFileSync(held, 'utf8')));
    groups.add(hung);
    await waitFor(async () => (await info(4791))?.root === project, 20000);
    expect(alive(hung)).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(runtime(), 'state.json'), 'utf8')).rolledBack.version).toBe(FUTURE);
    expect(r.err()).toMatch(/no answer on \/info.*rolled back/);
    expect(alive(r.p.pid!)).toBe(true);
  }, 30000);

  // a signal to one process: none on Windows
  it.skipIf(WIN)('a signal while a failed new version\'s port is still held stops the launcher: the previous version is not started', async () => {
    const go = path.join(tmp, 'go');
    // the new version: records its run, then exits 1 (a failure within 60 s) once the test holds the port
    const bin = path.join(runtime(), FUTURE, 'node_modules', 'nota-bene-ide', 'bin', 'nota-bene.mjs');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(stubLog())}, JSON.stringify({ argv: process.argv.slice(2), env: {} }) + '\\n');
setInterval(() => { if (fs.existsSync(${JSON.stringify(go)})) process.exit(1); }, 20);
`);
    setCurrent(FUTURE);
    const r = launch(['--port', '4793'], { NOTA_BENE_TEST_PUBLISHED: '1', ...serverPreload() });
    await waitFor(() => stubRuns().length === 1);
    await hold(4793); // the port stays taken: the launcher waits for it before it would start the previous version
    fs.writeFileSync(go, '');
    await new Promise((res) => setTimeout(res, 1000)); // it exited: the launcher waits (up to 5 s) for the port
    const at = Date.now();
    r.p.kill('SIGTERM');
    expect(await r.exited).toBe(0);
    expect(Date.now() - at).toBeLessThan(3000);
    expect(serverRuns()).toHaveLength(0); // the previous version never ran
    expect(JSON.parse(fs.readFileSync(path.join(runtime(), 'state.json'), 'utf8')).rolledBack.version).toBe(FUTURE); // it failed all the same
  }, 30000);

  it('a new version whose server finds no agent binary (76) is not rolled back: the launcher exits 76', async () => {
    installStub(FUTURE, 76);
    setCurrent(FUTURE);
    const r = launch(['--port', '4792'], { NOTA_BENE_TEST_PUBLISHED: '1' });
    expect(await r.exited).toBe(76);
    expect(fs.readFileSync(path.join(runtime(), 'current'), 'utf8')).toBe(FUTURE);
    expect(fs.existsSync(path.join(runtime(), 'state.json')) ? JSON.parse(fs.readFileSync(path.join(runtime(), 'state.json'), 'utf8')).rolledBack : undefined).toBeUndefined();
  }, 20000);

  it('a handover loop ends on the own version, whose server may not exit 77: the window keeps running', async () => {
    installStub(FUTURE, 77);
    setCurrent(FUTURE);
    const r = launch(['--port', '4793'], { NOTA_BENE_TEST_PUBLISHED: '1', ...serverPreload() });
    await waitFor(async () => (await info(4793))?.root === project, 20000);
    expect(stubRuns()).toHaveLength(11);
    expect(r.err()).toMatch(/handing over in a loop/);
    expect(serverRuns().at(-1)!.env.NOTA_BENE_HANDOVER).toBeUndefined();
    expect(alive(r.p.pid!)).toBe(true);
  }, 30000);

  it('after a 77 the window is handed over with the nonce the exiting launcher recorded, else a fresh one', async () => {
    const entry = path.join(home, 'windows', '4794.json');
    const recorded = 'ab'.repeat(16);
    // run 1 exits 77 with an entry naming its nonce; run 2 exits 77 with an entry without one; run 3 exits 0
    installStub(FUTURE, `(() => {
      const n = fs.existsSync(${JSON.stringify(stubLog())}) ? fs.readFileSync(${JSON.stringify(stubLog())}, 'utf8').trim().split('\\n').length : 0;
      if (n >= 2) return 0;
      fs.mkdirSync(${JSON.stringify(path.dirname(entry))}, { recursive: true });
      fs.writeFileSync(${JSON.stringify(entry)}, JSON.stringify({ root: ${JSON.stringify(project)}, pid: process.pid, launcherPid: process.pid, startedAt: Date.now(), ...(n === 0 ? { nonce: '${recorded}' } : {}) }));
      return 77;
    })()`);
    setCurrent(FUTURE);
    const r = launch(['--port', '4794'], { NOTA_BENE_TEST_PUBLISHED: '1' });
    expect(await r.exited).toBe(0);
    const runs = stubRuns();
    expect(runs).toHaveLength(3);
    expect(runs[0]!.env.NOTA_BENE_HANDOVER_NONCE).not.toBe(recorded);
    expect(runs[1]!.env.NOTA_BENE_HANDOVER_NONCE).toBe(recorded);
    expect(runs[2]!.env.NOTA_BENE_HANDOVER_NONCE).toMatch(/^[0-9a-f]{32}$/);
    expect(runs[2]!.env.NOTA_BENE_HANDOVER_NONCE).not.toBe(recorded); // not confirmed: a fresh one, never the stale one
  }, 20000);

  it('an inner launcher whose server exits 77 records its nonce, and the next version gets it', async () => {
    const v = path.join(runtime(), FUTURE, 'node_modules', 'nota-bene-ide', 'bin');
    fs.mkdirSync(v, { recursive: true });
    fs.symlinkSync(BIN, path.join(v, 'nota-bene.mjs'));
    setCurrent(FUTURE);
    const r = launch(['--port', '4795'], { NOTA_BENE_TEST_PUBLISHED: '1', NOTA_BENE_TEST_CRASH: '77', ...serverPreload() });
    await waitFor(async () => (await info(4795))?.root === project, 20000);
    const [first, second] = serverRuns();
    expect(serverRuns()).toHaveLength(2);
    expect(second!.env.NOTA_BENE_NONCE).toBe(first!.env.NOTA_BENE_NONCE);
    expect(second!.env.NOTA_BENE_UPDATED_FROM).toBe(FUTURE);
    r.p.kill('SIGTERM'); // a clean stop: nothing is still writing into tmp when the hook removes it
    await r.exited;
  }, 30000);

  it('a checkout never hands over', async () => {
    installStub(FUTURE, 0);
    setCurrent(FUTURE);
    const r = launch(['--port', '4793'], serverPreload());
    await waitFor(async () => (await info(4793))?.root === project, 15000);
    expect(stubRuns()).toHaveLength(0);
    expect(serverRuns()[0]!.env.NOTA_BENE_HANDOVER).toBeUndefined();
    expect((await waitFor(() => windows()['4793']) as Win & { version?: string }).version).toBe(OWN);
    expect(alive(r.p.pid!)).toBe(true);
  }, 20000);
});

describe('web/dist freshness', () => {
  const touch = (f: string, t: number) => {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, '');
    fs.utimesSync(f, t / 1000, t / 1000);
  };
  const repo = () => {
    const r = path.join(tmp, 'repo');
    const now = Date.now();
    touch(path.join(r, 'web/src/deep/a.tsx'), now - 60_000);
    touch(path.join(r, 'web/index.html'), now - 60_000);
    touch(path.join(r, 'shared/src/x.ts'), now - 60_000);
    return r;
  };

  const built = (r: string, t: number) => {
    touch(path.join(r, 'web/dist/index.html'), t);
    touch(path.join(r, 'web/dist/.nb-built'), t);
  };

  it('needs a build when dist or its stamp is missing, or a source is newer than the stamp', () => {
    const r = repo();
    expect(needsBuild(r)).toBe(true);
    touch(path.join(r, 'web/dist/index.html'), Date.now() - 30_000);
    expect(needsBuild(r)).toBe(true); // no stamp: not built by us, or the build did not finish
    built(r, Date.now() - 30_000);
    expect(needsBuild(r)).toBe(false);
    for (const f of ['shared/src/new.ts', 'web/vite.config.ts', 'web/package.json', 'package-lock.json']) {
      built(r, Date.now() - 30_000);
      touch(path.join(r, f), Date.now());
      expect(needsBuild(r), f).toBe(true);
    }
  });

  it('runs the build command only when stale, and stamps only a build that wrote dist (NOTA_BENE_BUILD_CMD stub)', () => {
    const r = repo();
    built(r, Date.now() - 30_000);
    const marker = path.join(tmp, 'built');
    const stub = { ...process.env, NOTA_BENE_BUILD_CMD: `touch '${marker}'` };
    ensureBuild(r, stub, 'ignore');
    expect(fs.existsSync(marker)).toBe(false);
    touch(path.join(r, 'web/src/deep/a.tsx'), Date.now());
    ensureBuild(r, stub, 'ignore');
    expect(fs.existsSync(marker)).toBe(true);
    expect(needsBuild(r)).toBe(true); // the stub wrote no dist/index.html: no stamp
    ensureBuild(r, { ...process.env, NOTA_BENE_BUILD_CMD: 'touch web/dist/index.html' }, 'ignore');
    expect(needsBuild(r)).toBe(false);
  });

  it('a held build lock is waited for, then taken as stale: it builds anyway and leaves no lock', () => {
    const r = repo();
    const lock = buildLock(r);
    fs.writeFileSync(lock, '');
    try {
      const marker = path.join(tmp, 'built');
      const t0 = Date.now();
      ensureBuild(r, { ...process.env, NOTA_BENE_BUILD_CMD: `touch '${marker}'` }, 'ignore', 300);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(300);
      expect(fs.existsSync(marker)).toBe(true);
      // a lock we did not take is not ours to remove
      expect(fs.existsSync(lock)).toBe(true);
      fs.rmSync(lock);
      ensureBuild(r, { ...process.env, NOTA_BENE_BUILD_CMD: NOOP }, 'ignore', 300);
      expect(fs.existsSync(lock)).toBe(false);
    } finally {
      fs.rmSync(lock, { recursive: true, force: true });
    }
  });

  it.each([false, true])('a build lock taken over during the build is not removed by its first owner (async: %s)', async (async) => {
    const r = repo();
    const lock = buildLock(r);
    const env = { ...process.env, NOTA_BENE_BUILD_CMD: `printf theirs > '${lock}'` };
    try {
      if (async) await ensureBuildAsync(r, env, 'ignore', 300).done;
      else ensureBuild(r, env, 'ignore', 300);
      expect(fs.readFileSync(lock, 'utf8')).toBe('theirs');
    } finally {
      fs.rmSync(lock, { force: true });
    }
  });
});

describe('a build lock of a dead owner (gh-275)', () => {
  const deadPid = () => {
    const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
    return Number(r.stdout);
  };
  const lockedBy = (lock: string, pid: number) => fs.writeFileSync(lock, String(pid));
  const mk = () => {
    const r = path.join(tmp, 'deadlock-repo');
    fs.mkdirSync(path.join(r, 'web/src'), { recursive: true });
    fs.writeFileSync(path.join(r, 'web/src/a.tsx'), '');
    return r;
  };

  it('ensureBuild breaks it at once and builds', () => {
    const r = mk();
    const lock = buildLock(r);
    lockedBy(lock, deadPid());
    try {
      const marker = path.join(tmp, 'built-sync');
      const t0 = Date.now();
      ensureBuild(r, { ...process.env, NOTA_BENE_BUILD_CMD: `touch '${marker}'` }, 'ignore', 20_000);
      expect(Date.now() - t0).toBeLessThan(5000);
      expect(fs.existsSync(marker)).toBe(true);
      expect(fs.existsSync(lock)).toBe(false);
    } finally {
      fs.rmSync(lock, { recursive: true, force: true });
    }
  });

  it('ensureBuildAsync breaks it at once and builds', async () => {
    const r = mk();
    const lock = buildLock(r);
    lockedBy(lock, deadPid());
    try {
      const marker = path.join(tmp, 'built-async');
      const t0 = Date.now();
      await ensureBuildAsync(r, { ...process.env, NOTA_BENE_BUILD_CMD: `touch '${marker}'` }, 'ignore', 20_000).done;
      expect(Date.now() - t0).toBeLessThan(5000);
      expect(fs.existsSync(marker)).toBe(true);
      expect(fs.existsSync(lock)).toBe(false);
    } finally {
      fs.rmSync(lock, { recursive: true, force: true });
    }
  });

  it('a lock with no pid (or a reused one) is broken once older than the stale limit', () => {
    const r = mk();
    const lock = buildLock(r);
    fs.writeFileSync(lock, '');
    const old = (Date.now() - 120_000) / 1000;
    fs.utimesSync(lock, old, old);
    try {
      const marker = path.join(tmp, 'built-old');
      const t0 = Date.now();
      ensureBuild(r, { ...process.env, NOTA_BENE_BUILD_CMD: `touch '${marker}'` }, 'ignore', 20_000);
      expect(Date.now() - t0).toBeLessThan(5000);
      expect(fs.existsSync(marker)).toBe(true);
      expect(fs.existsSync(lock)).toBe(false);
    } finally {
      fs.rmSync(lock, { recursive: true, force: true });
    }
  });

  it('a live owner keeps the lock: the build waits for it', () => {
    const r = mk();
    const lock = buildLock(r);
    lockedBy(lock, process.pid);
    try {
      const t0 = Date.now();
      ensureBuild(r, { ...process.env, NOTA_BENE_BUILD_CMD: NOOP }, 'ignore', 600);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(600);
      expect(fs.existsSync(lock)).toBe(true); // not ours to remove
    } finally {
      fs.rmSync(lock, { recursive: true, force: true });
    }
  });
});

// issue 457: the /nb plugin version that opened the window reaches its server, across a handover too
describe('pluginOriginEnv', () => {
  const parentNever = () => { throw new Error('asked the parent'); };
  it('an outer launcher from a plugin install says its version; any other says none, over an inherited one', () => {
    const env: Record<string, string> = {};
    pluginOriginEnv(env, { inner: false, own: '1.7.1', parent: parentNever });
    expect(env.NOTA_BENE_PLUGIN_VERSION).toBe('1.7.1');
    pluginOriginEnv(env, { inner: false, own: null, parent: parentNever });
    expect(env.NOTA_BENE_PLUGIN_VERSION).toBe('');
  });
  it('an inner launcher whose outer part said none does not look the parent up', () => {
    const env: Record<string, string> = { NOTA_BENE_PLUGIN_VERSION: '' };
    pluginOriginEnv(env, { inner: true, own: null, parent: parentNever });
    expect(env.NOTA_BENE_PLUGIN_VERSION).toBe('');
  });
  it('an inner launcher keeps what its outer part passed on', () => {
    const env: Record<string, string> = { NOTA_BENE_PLUGIN_VERSION: '2.0.1' };
    pluginOriginEnv(env, { inner: true, own: null, parent: parentNever });
    expect(env.NOTA_BENE_PLUGIN_VERSION).toBe('2.0.1');
  });
  it('an inner launcher under an outer part too old to pass it on asks that parent', () => {
    const env: Record<string, string> = {};
    pluginOriginEnv(env, { inner: true, own: null, parent: () => '1.7.1' });
    expect(env.NOTA_BENE_PLUGIN_VERSION).toBe('1.7.1');
    const none: Record<string, string> = {};
    pluginOriginEnv(none, { inner: true, own: null, parent: () => null });
    expect('NOTA_BENE_PLUGIN_VERSION' in none).toBe(false);
  });
});

describe('serverEnv', () => {
  it('strips from the server child what the `! cmd` environment strips (server/src/session/shellText.ts shellEnv)', () => {
    for (const base of [
      { npm_execpath: '/x/npm', npm_lifecycle_event: 'start', npm_config_registry: 'r', INIT_CWD: '/w', PATH: '/p/node_modules/.bin:/q/node-gyp-bin:/usr/bin:/bin', HOME: '/h' },
      { NPM_TOKEN: 't', npm_config_registry: 'r', INIT_CWD: '/w', PATH: '/p/node_modules/.bin:/usr/bin' },
    ]) {
      const theirs = serverEnv(base, 1);
      delete theirs.NOTA_BENE_SUPERVISED;
      delete theirs.NOTA_BENE_LAUNCHER_PID;
      expect(shellEnv(base)).toEqual(theirs);
    }
  });
  it('drops npm_* and INIT_CWD and the node_modules/.bin PATH prefix npm adds, keeps the rest of PATH', () => {
    const e = serverEnv({
      npm_execpath: '/x/npx-cli.js', npm_config_cache: 'x', npm_lifecycle_event: 'npx', NPM_CONFIG_X: 'y', INIT_CWD: '/z', KEEP: '1', NOTA_BENE_AUTOPORT: undefined,
      PATH: ['/a/b/node_modules/.bin', '/usr/lib/node_modules/npm/node_modules/@npmcli/run-script/lib/node-gyp-bin', '/usr/bin', '/proj/node_modules/.bin', '/bin'].join(path.delimiter),
    }, 42);
    expect(Object.keys(e).filter((k) => /^npm_/.test(k) || k === 'INIT_CWD')).toEqual([]);
    expect(e.NPM_CONFIG_X).toBe('y'); // upper-case ones are the user's own (NPM_TOKEN ...)
    expect(e.KEEP).toBe('1');
    expect(e.PATH).toBe(['/usr/bin', '/proj/node_modules/.bin', '/bin'].join(path.delimiter)); // only the leading npm prefix goes
    expect(e.NOTA_BENE_SUPERVISED).toBe('1');
    expect(e.NOTA_BENE_LAUNCHER_PID).toBe('42');
  });
  it('a plain shell launch (no npm_execpath / npm_lifecycle_event) keeps NPM_TOKEN, npm_config_* and the whole PATH', () => {
    const base = { NPM_TOKEN: 't', npm_config_registry: 'https://r.example/', INIT_CWD: '/z', PATH: ['/a/node_modules/.bin', '/usr/bin'].join(path.delimiter) };
    const e = serverEnv(base, 7);
    expect(e).toMatchObject({ NPM_TOKEN: 't', npm_config_registry: 'https://r.example/', INIT_CWD: '/z', PATH: base.PATH, NOTA_BENE_LAUNCHER_PID: '7' });
  });
  it('leaves a PATH without the prefix alone and copes with none', () => {
    expect(serverEnv({ npm_execpath: 'x', PATH: '/usr/bin:/bin' }, 1).PATH).toBe('/usr/bin:/bin');
    expect('PATH' in serverEnv({ npm_execpath: 'x' }, 1)).toBe(false);
  });
});

describe('--help, --version and a stray dash', () => {
  it('--help / -h print the usage and exit 0; --version / -v print the package version and exit 0', () => {
    const version = (JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
    for (const a of ['--help', '-h']) {
      const r = bin([a]);
      expect([a, r.status]).toEqual([a, 0]);
      expect(r.stdout).toContain('Usage: nota-bene');
    }
    for (const a of ['--version', '-v']) {
      const r = bin([a]);
      expect([a, r.status, r.stdout.trim()]).toEqual([a, 0, version]);
    }
  });
  it('an unknown leading-dash argument is a usage error (exit 2), not an ENOENT on a folder of that name', () => {
    for (const a of ['-x', '-p']) {
      const r = bin([a]);
      expect([a, r.status]).toEqual([a, 2]);
      expect(r.stderr).toContain(`Unknown option: ${a}`);
      expect(r.stderr).toContain('Usage: nota-bene');
    }
  });
});

describe('the access token', () => {
  /** a stub opener that records its argument instead of starting a browser (`openerStub`) */
  function stubOpener(): { env: Record<string, string>; log: string } {
    const log = path.join(tmp, 'opened.log');
    return { env: openerStub(path.join(tmp, 'opener'), log), log };
  }
  const logLines = (log: string) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);

  it('two first launches at once (two folders, a fresh state dir) agree on one token', async () => {
    const other = path.join(tmp, 'project-b');
    fs.mkdirSync(other);
    launch(['--port', '4791']);
    launch(['--port', '4792'], {}, FAKE, other);
    await waitFor(() => windows()['4791'] && windows()['4792']);
    expect(await info(4791)).toMatchObject({ root: project });
    expect(await info(4792)).toMatchObject({ root: other });
    if (!WIN) expect(fs.statSync(path.join(home, 'token')).mode & 0o777).toBe(0o600);
    if (!WIN) expect(fs.statSync(home).mode & 0o777).toBe(0o700);
  }, 20000);

  it('the foreground output, the log, and every process\'s argv are free of the token, the login value and the credentials', async () => {
    const r = launch(['--port', '4791']);
    const w = await waitFor(() => windows()['4791']);
    const token = tokenOf();
    const { helperCredential } = await import('../server/src/auth.ts');
    const n = ((await (await fetch(`http://127.0.0.1:4791/hello?c=${'ab'.repeat(16)}`)).json()) as { n: string }).n;
    const secrets = [token, helperCredential(token, 4791, n), await loginOf(4791)];
    const other = path.join(tmp, 'project-b');
    fs.mkdirSync(other);
    const d = spawnSync(process.execPath, [BIN, other, '--port', '4793', '--detach', '--fake', FAKE, '--no-open'], { env: env(), encoding: 'utf8', timeout: 25000 });
    expect(d.status).toBe(0);
    expect(d.stdout).toBe(`opened ${await loginUrlOf(4793)}\n`); // the one place the URL carries the login value (never the token)
    expect(d.stdout).not.toContain(token);
    const log = fs.readFileSync(path.join(tmp, 'nota-bene-4793.log'), 'utf8');
    if (!WIN) expect(fs.statSync(path.join(tmp, 'nota-bene-4793.log')).mode & 0o777).toBe(0o600); // $TMPDIR may be a shared /tmp
    const ps = allArgs().join('\n');
    for (const secret of secrets) {
      expect(r.out()).not.toContain(secret);
      expect(r.err()).not.toContain(secret);
      expect(log).not.toContain(secret);
      expect(ps).not.toContain(secret);
    }
    expect(argsOf(w.pid)).not.toContain(token);
  }, 40000);

  describe('the detach log', () => {
    const logPath = () => path.join(tmp, 'nota-bene-4793.log');
    const detachOther = () => {
      const other = path.join(tmp, 'project-b');
      fs.mkdirSync(other, { recursive: true });
      return spawnSync(process.execPath, [BIN, other, '--port', '4793', '--detach', '--fake', FAKE, '--no-open'], { env: env(), encoding: 'utf8', timeout: 25000 });
    };

    it.skipIf(WIN)('an old 644 log becomes 600 and is emptied', async () => { // POSIX modes
      fs.writeFileSync(logPath(), 'STALE-LOG-LINE\n', { mode: 0o644 });
      fs.chmodSync(logPath(), 0o644);
      const d = detachOther();
      expect(d.status, d.stderr).toBe(0);
      if (!WIN) expect(fs.statSync(logPath()).mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(logPath(), 'utf8')).not.toContain('STALE-LOG-LINE');
    }, 40000);

    it('a symlink is not followed: the window still starts, there is no log, one line says so', async () => {
      const victim = path.join(tmp, 'victim');
      fs.writeFileSync(victim, 'keep');
      fs.symlinkSync(victim, logPath());
      const d = detachOther();
      expect(d.status, d.stderr).toBe(0);
      expect(d.stdout).toMatch(/^opened http:\/\/127\.0\.0\.1:4793\/a\/[a-z]+-[a-z2-7]{6}\/#t=[0-9a-f]{64}\n$/);
      expect(d.stderr).toMatch(/no log: cannot open .*nota-bene-4793\.log/);
      expect(fs.readFileSync(victim, 'utf8')).toBe('keep');
    }, 40000);

    it.skipIf(WIN)('a FIFO does not hang --detach', async () => { // no mkfifo on Windows
      execFileSync('mkfifo', [logPath()]);
      const t0 = Date.now();
      const d = detachOther();
      expect(Date.now() - t0).toBeLessThan(20000);
      expect(d.status, d.stderr).toBe(0);
      expect(d.stderr).toMatch(/no log:/);
    }, 40000);
  });

  it('--url prints the login URL (the launch\'s login value, never the token); --front opens a page in the state dir (mode 600), never the URL in argv', async () => {
    launch(['--port', '4791']);
    await waitFor(() => windows()['4791']);
    const token = tokenOf();
    const login = await loginOf(4791);
    const u = bin(['--url', '4791']);
    expect([u.status, u.stdout]).toEqual([0, `http://127.0.0.1:4791/#t=${login}\n`]);
    expect(u.stdout).not.toContain(token);
    expect(bin(['--url', 'http://localhost:5173']).status).toBe(1); // a dev page that cannot prove itself gets nothing
    for (const bad of ['http://evil.example:80', 'file:///etc/passwd', 'abc', '99999']) expect(bin(['--url', bad]).status, bad).toBe(2);

    const op = stubOpener();
    const f = bin(['--front', '4791'], op.env);
    expect(f.status, f.stderr).toBe(0);
    await waitFor(() => logLines(op.log).length > 0);
    const [arg] = logLines(op.log);
    expect(arg).not.toContain(token);
    expect(arg).not.toContain(login);
    expect(arg).not.toMatch(/^https?:/);
    expect(path.dirname(arg!)).toBe(path.join(home, 'open'));
    expect(path.basename(arg!)).toMatch(/^open-[0-9a-f]+\.html$/);
    if (!WIN) expect(fs.statSync(arg!).mode & 0o777).toBe(0o600);
    if (!WIN) expect(fs.statSync(path.join(home, 'open')).mode & 0o777).toBe(0o700);
    const page = fs.readFileSync(arg!, 'utf8');
    expect(page).toContain(`http://127.0.0.1:4791/#t=${login}`);
    expect(page).not.toContain(token);
  }, 20000);

  it('<state>/open: a symlinked dir is refused (nothing written through it), and only open-*.html pages are swept', async () => {
    launch(['--port', '4791']);
    await waitFor(() => windows()['4791']);
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(home, 'open'));
    const op = stubOpener();
    const f = bin(['--front', '4791'], op.env);
    expect(f.status).toBe(0); // it still opens the window, without a login page
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    expect(f.stderr).toMatch(/cannot write the page/);
    await waitFor(() => logLines(op.log).length > 0);
    expect(logLines(op.log)[0]).toBe('http://127.0.0.1:4791'); // plain: no login value in it
    fs.rmSync(path.join(home, 'open'));
    fs.mkdirSync(path.join(home, 'open'), { mode: 0o700 });
    const old = (Date.now() - 20 * 60_000) / 1000;
    for (const n of ['open-aaaa.html', 'keep-me.txt', 'open-bbbb.txt']) {
      fs.writeFileSync(path.join(home, 'open', n), 'x');
      fs.utimesSync(path.join(home, 'open', n), old, old);
    }
    expect(bin(['--front', '4791'], op.env).status).toBe(0);
    expect(fs.readdirSync(path.join(home, 'open')).filter((n) => !/^open-[0-9a-f]{12}\.html$/.test(n)).sort()).toEqual(['keep-me.txt', 'open-bbbb.txt']);
  }, 20000);

  it('the browser the launcher opens gets that page too (first start, and an already-open window)', async () => {
    const op = stubOpener();
    const run = spawn(process.execPath, [BIN, project, '--port', '4791', '--fake', FAKE], { env: env(op.env), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    groups.add(run.pid!);
    await waitFor(() => windows()['4791'] && logLines(op.log).length > 0);
    const second = spawnSync(process.execPath, [BIN, project, '--fake', FAKE], { env: env(op.env), encoding: 'utf8', timeout: 15000 });
    expect([second.stdout, second.stderr]).toEqual([`nota-bene: already open at ${await agentAt(4791)}/\n`, '']); // the foreground line has no token
    await waitFor(() => logLines(op.log).length === 2);
    for (const arg of logLines(op.log)) {
      expect(arg).not.toMatch(/^https?:/);
      if (!WIN) expect(fs.statSync(arg).mode & 0o777).toBe(0o600);
    }
  }, 30000);

  it('--find --scan also finds a window the registry does not know; the credential goes only after the proof', async () => {
    fs.writeFileSync(path.join(home, 'token'), 'd'.repeat(64), { mode: 0o600 });
    const seen: string[] = [];
    const s = http.createServer(await fakeWindowHandler(project, seen));
    await new Promise<void>((r) => s.listen(4794, '127.0.0.1', () => r()));
    try {
      expect(bin(['--find', project]).status).toBe(1); // the registry alone does not
      // async: the fake window lives in this process and must be able to answer while the launcher asks
      const f = await new Promise<{ code: number; out: string }>((resolve) => {
        execFile(process.execPath, [BIN, '--find', project, '--scan'], { env: env() }, (e, out) => resolve({ code: e ? ((e as { code?: number }).code ?? -1) : 0, out }));
      });
      expect([f.code, f.out.trim()]).toEqual([0, '4794']);
      const { helperCredential } = await import('../server/src/auth.ts');
      expect(seen[0]).toMatch(/^\/hello\?c=[0-9a-f]{32} undefined$/); // the challenge first, with no Authorization
      expect(seen.at(-1)).toBe(`/info Bearer ${helperCredential(tokenOf(), 4794, FAKE_NONCE)}`);
    } finally {
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
    }
  }, 20000);

  it('an impostor on a range port sees no Authorization header from --find --scan, --url or --front', async () => {
    fs.writeFileSync(path.join(home, 'token'), 'd'.repeat(64), { mode: 0o600 });
    const seen: string[] = [];
    const s = http.createServer((req, res) => { seen.push(`${req.url} ${req.headers.authorization} ${req.headers.cookie}`); res.setHeader('content-type', 'application/json').end(JSON.stringify({ root: project, proof: 'ab'.repeat(32) })); });
    await new Promise<void>((r) => s.listen(4794, '127.0.0.1', () => r()));
    const op = stubOpener();
    try {
      const run = (args: string[]) => new Promise<{ code: number; out: string }>((resolve) => {
        execFile(process.execPath, [BIN, ...args], { env: env(op.env) }, (e, out) => resolve({ code: e ? ((e as { code?: number }).code ?? -1) : 0, out }));
      });
      expect((await run(['--find', project, '--scan'])).code).toBe(1);
      const u = await run(['--url', '4794']);
      expect([u.code, u.out]).toEqual([1, '']); // the token is not printed for a port that did not prove itself
      expect((await run(['--front', '4794'])).code).toBe(1);
      expect(logLines(op.log)).toEqual([]); // no page was opened for it
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((x) => x.startsWith('/hello?c=') && x.endsWith(' undefined undefined'))).toBe(true);
    } finally {
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
    }
  }, 20000);
});

describe('the launch nonce and the two tiers, through the real launcher', () => {
  const helloN = async (port: number) => ((await (await fetch(`http://127.0.0.1:${port}/hello?c=${'ab'.repeat(16)}`)).json()) as { n: string }).n;
  const loginAt = async (port: number) => {
    const origin = `http://127.0.0.1:${port}`;
    const r = await fetch(`${origin}/auth`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ login: await loginOf(port) }) });
    return { cookie: r.headers.get('set-cookie')!.split(';')[0]!, key: ((await r.json()) as { key: string }).key, origin };
  };
  const socket = async (port: number, headers: Record<string, string>, protocols: string[] = []) => {
    const url = `${(await agentAt(port)).replace('http', 'ws')}/ws`;
    return socketAt(url, headers, protocols);
  };
  const socketAt = (url: string, headers: Record<string, string>, protocols: string[]) => new Promise<{ ok: boolean; env?: string }>((resolve) => {
    const ws = new WS(url, protocols, { headers });
    ws.on('message', () => resolve({ ok: true }));
    ws.on('unexpected-response', () => resolve({ ok: false }));
    ws.on('error', () => resolve({ ok: false }));
    setTimeout(() => { ws.terminate(); resolve({ ok: false }); }, 3000).unref();
    ws.on('open', () => setTimeout(() => ws.close(), 200));
  });

  it('exit 75 relaunches with the same nonce: the same cookie and key still work; a new launch has another nonce and kills the old ones', async () => {
    launch(['--port', '4791']);
    const first = await waitFor(() => windows()['4791']);
    const n1 = await helloN(4791);
    const login = await loginAt(4791);
    expect((await socket(4791, { cookie: login.cookie, origin: login.origin }, [`nb.${login.key}`])).ok).toBe(true);
    expect((await socket(4791, { cookie: login.cookie, origin: login.origin })).ok).toBe(false); // the cookie alone: no socket
    const res = await fetch(`${await agentAt(4791)}/restart-server`, { method: 'POST', headers: { origin: login.origin, ...authHeaders() } });
    expect(res.status).toBe(200);
    await waitFor(() => { const w = windows()['4791']; return w && w.pid !== first.pid ? w : null; });
    await waitFor(async () => (await info(4791)) !== null);
    expect(await helloN(4791)).toBe(n1);
    expect((await socket(4791, { cookie: login.cookie, origin: login.origin }, [`nb.${login.key}`])).ok).toBe(true); // an open tab keeps working
    const withCookie = await fetch('http://127.0.0.1:4791/info', { headers: { cookie: login.cookie, 'x-nota-bene-key': login.key } });
    expect(withCookie.status).toBe(200);
    expect((await fetch('http://127.0.0.1:4791/info', { headers: { cookie: login.cookie } })).status).toBe(401); // the cookie alone opens only /file
    // a second launcher on another port has its own launch
    launch(['--port', '4792'], {}, FAKE, (() => { const d = path.join(tmp, 'project-b'); fs.mkdirSync(d); return d; })());
    await waitFor(() => windows()['4792']);
    expect(await helloN(4792)).not.toBe(n1);
    expect((await fetch('http://127.0.0.1:4792/info', { headers: { cookie: login.cookie.replace('4791', '4792'), 'x-nota-bene-key': login.key } })).status).toBe(401);
  }, 40000);

  // the build command stubs are /bin/sh scripts (wc, ps -o pgid, trap, a process group)
  describe.skipIf(WIN)('a restart rebuilds a stale web/dist (gh-275)', () => {
    // The launcher builds NOTA_BENE_BUILD_ROOT (a temp tree with its own web/src), never the checkout, and its build lock
    // is named after that tree. NOTA_BENE_BUILD_CMD stub: logs each run to a marker; `body` runs after the log line.
    const marker = () => path.join(tmp, 'builds');
    const builds = () => (fs.existsSync(marker()) ? fs.readFileSync(marker(), 'utf8').split('\n').filter(Boolean).length : 0);
    const source = () => path.join(tmp, 'buildroot/web/src/a.tsx');
    const setup = (body: string, sourceTime = Date.now()) => {
      fs.mkdirSync(path.dirname(source()), { recursive: true });
      fs.writeFileSync(source(), '');
      fs.utimesSync(source(), sourceTime / 1000, sourceTime / 1000);
      const script = path.join(tmp, 'build.sh');
      fs.writeFileSync(script, `#!/bin/sh\necho x >> '${marker()}'\n${body}\n`);
      fs.chmodSync(script, 0o755);
      return { NOTA_BENE_BUILD_ROOT: path.join(tmp, 'buildroot'), NOTA_BENE_BUILD_CMD: script };
    };
    const lines = (n: number) => `[ "$(wc -l < '${marker()}')" -le ${n} ]`; // true for the first n runs
    const restart = async (port: number) => {
      const first = await waitFor(() => windows()[String(port)]);
      const login = await loginAt(port);
      const res = await fetch(`${await agentAt(port)}/restart-server`, { method: 'POST', headers: { origin: login.origin, ...authHeaders() } });
      expect(res.status).toBe(200);
      await waitFor(() => { const w = windows()[String(port)]; return w && w.pid !== first.pid ? w : null; });
      await waitFor(async () => (await info(port)) !== null);
    };

    it('exit 75 with a stale source runs the build before the relaunch', async () => {
      const r = launch(['--port', '4791'], setup('true')); // writes no dist: the source stays stale
      await waitFor(() => windows()['4791']);
      expect(builds()).toBe(1); // the launcher's own build
      await restart(4791);
      expect(builds()).toBe(2);
      expect(r.err()).not.toMatch(/failed/);
    }, 40000);

    it('exit 75 with a fresh stamp does not build again', async () => {
      launch(['--port', '4792'], setup('mkdir -p web/dist && touch web/dist/index.html', Date.now() - 60_000));
      await waitFor(() => windows()['4792']);
      expect(builds()).toBe(1);
      await restart(4792);
      expect(builds()).toBe(1);
    }, 40000);

    it('a failing build is logged, keeps the old dist and still relaunches (same port)', async () => {
      const r = launch(['--port', '4793'], setup(lines(1) + ' || exit 1'));
      await waitFor(() => windows()['4793']);
      await restart(4793);
      expect(builds()).toBe(2);
      expect(r.err()).toMatch(/building web\/dist failed .* relaunching with the old web\/dist/);
      expect(await info(4793)).not.toBeNull();
    }, 40000);

    it('a failed build is not repeated on the next restart until a source changes', async () => {
      const r = launch(['--port', '4794'], setup(lines(1) + ' || exit 1'));
      await waitFor(() => windows()['4794']);
      await restart(4794);
      expect(builds()).toBe(2); // failed
      await restart(4794);
      expect(builds()).toBe(2); // sources unchanged since the failure: skipped
      expect(r.err()).toMatch(/skipping the build/);
      const later = Date.now() + 60_000;
      fs.utimesSync(source(), later / 1000, later / 1000);
      await restart(4794);
      expect(builds()).toBe(3); // a changed source is tried again
    }, 60000);

    it('a crash relaunch does not build (a crash loop still reaches its give-up)', async () => {
      const r = launch(['--port', '4791'], setup('true'));
      const first = await waitFor(() => windows()['4791']);
      expect(builds()).toBe(1);
      process.kill(first.pid, 'SIGKILL');
      await waitFor(() => { const w = windows()['4791']; return w && w.pid !== first.pid ? w : null; });
      await waitFor(async () => (await info(4791)) !== null);
      expect(r.err()).toMatch(/relaunching \(1 crash/);
      expect(builds()).toBe(1);
    }, 40000);

    it('SIGTERM during the relaunch build stops the launcher at once: no server is started, no "failed" message', async () => {
      const r = launch(['--port', '4792'], setup(`${lines(1)} || { ps -o pgid= -p $$ | tr -d ' ' > '${tmp}/buildgroup'; sh -c "trap '' TERM; exec sleep 600" & wait; }`));
      await waitFor(() => windows()['4792']);
      const login = await loginAt(4792);
      const res = await fetch(`${await agentAt(4792)}/restart-server`, { method: 'POST', headers: { origin: login.origin, ...authHeaders() } });
      expect(res.status).toBe(200);
      await waitFor(() => builds() === 2); // the slow build is running
      const buildGroup = Number(await waitFor(() => (fs.existsSync(`${tmp}/buildgroup`) ? fs.readFileSync(`${tmp}/buildgroup`, 'utf8').trim() : '')));
      process.kill(r.p.pid!, 'SIGTERM');
      expect(await r.exited).toBe(0);
      await new Promise((res) => setTimeout(res, 500)); // well inside the 3 s grace: the group must die with the leader, not later
      expect(() => process.kill(-buildGroup, 0)).toThrow(); // the build's whole group (a TERM-ignoring grandchild too) is gone
      expect(r.err()).not.toMatch(/failed/);
      expect(r.out().match(/Nota Bene: /g)).toHaveLength(1); // the first server only
      expect(windows()['4792']).toBeUndefined();
    }, 40000);

    it('another launch on the folder keeps waiting past the usual restart wait while the restarting window builds', async () => {
      const gate = path.join(tmp, 'go');
      launch(['--port', '4793'], setup(`${lines(1)} || { while [ ! -e '${gate}' ]; do sleep 0.1; done; }`));
      await waitFor(() => windows()['4793']);
      const login = await loginAt(4793);
      await fetch(`${await agentAt(4793)}/restart-server`, { method: 'POST', headers: { origin: login.origin, ...authHeaders() } });
      await waitFor(() => windows()['4793']?.building);
      const second = launch([], { NOTA_BENE_TEST_RESTART_WAIT_MS: '1000' }); // the same folder, in the gap; 10 s for real
      await waitFor(() => /waiting for a rebuild/.test(second.err()));
      await new Promise((r) => setTimeout(r, 1500)); // longer than the 1 s a restart gap is waited for
      expect(second.p.exitCode).toBeNull(); // still waiting, not a second window
      fs.writeFileSync(gate, '');
      expect(await second.exited, second.err()).toBe(0);
      expect(second.out()).toBe(`nota-bene: already open at ${await agentAt(4793)}/\n`);
      expect(Object.keys(windows())).toEqual(['4793']);
      expect(windows()['4793']?.building).toBeUndefined();
    }, 60000);
  });

  it('after a CRASH relaunch the nonce is new and the browser is opened on a fresh login: the old cookie, key and login value are dead', async () => {
    const op = (() => {
      const log = path.join(tmp, 'opened.log');
      return { env: openerStub(path.join(tmp, 'opener'), log), log };
    })();
    const run = spawn(process.execPath, [BIN, project, '--port', '4791', '--fake', FAKE], { env: env(op.env), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    groups.add(run.pid!);
    const first = await waitFor(() => windows()['4791']);
    const pages = () => (fs.existsSync(op.log) ? fs.readFileSync(op.log, 'utf8').trim().split('\n').filter(Boolean) : []);
    await waitFor(() => pages().length === 1);
    const n1 = await helloN(4791);
    const old = await loginAt(4791);
    const oldLogin = await loginOf(4791);
    process.kill(first.pid, 'SIGKILL'); // a crash, not the user's restart
    const next = await waitFor(() => { const w = windows()['4791']; return w && w.pid !== first.pid ? w : null; }, 15000);
    expect(next.pid).not.toBe(first.pid);
    await waitFor(async () => (await info(4791)) !== null, 15000);
    const n2 = await helloN(4791);
    expect(n2).not.toBe(n1);
    expect((await fetch('http://127.0.0.1:4791/info', { headers: { cookie: old.cookie, 'x-nota-bene-key': old.key } })).status).toBe(401);
    expect((await socket(4791, { cookie: old.cookie, origin: old.origin }, [`nb.${old.key}`])).ok).toBe(false);
    const stale = await fetch('http://127.0.0.1:4791/auth', { method: 'POST', headers: { origin: old.origin, 'content-type': 'application/json' }, body: JSON.stringify({ login: oldLogin }) });
    expect(stale.status).toBe(401);
    await waitFor(() => pages().length === 2); // the user is offered a fresh login
    const fresh = fs.readFileSync(pages()[1]!, 'utf8');
    expect(fresh).toContain(`${await agentAt(4791)}/#t=${await loginOf(4791)}`);
    expect(fresh).not.toContain(oldLogin);
  }, 40000);

  it('the nonce is not in the environment a `!` command sees', async () => {
    launch(['--port', '4791']);
    await waitFor(() => windows()['4791']);
    const n = await helloN(4791);
    const at = (await agentAt(4791)).replace('http', 'ws');
    const out = await new Promise<string>((resolve) => {
      const ws = new WS(`${at}/ws`, { headers: authHeaders() });
      ws.on('open', () => ws.send(JSON.stringify({ type: 'shell-run', id: 'e', cmd: 'env' })));
      ws.on('message', (d) => { const e = JSON.parse(String(d)); if (e.kind === 'shell-end') { ws.close(); resolve(String(e.output)); } });
      setTimeout(() => resolve('timeout'), 8000).unref();
    });
    expect(out).toContain('NOTA_BENE_HOME'); // the command ran
    expect(out).not.toContain(n);
    expect(out).not.toContain('NOTA_BENE_NONCE');
  }, 20000);

  it('--url and --front with a localhost URL to an impostor send nothing and open nothing', async () => {
    fs.writeFileSync(path.join(home, 'token'), 'd'.repeat(64), { mode: 0o600 });
    const seen: string[] = [];
    const mk = async (port: number) => {
      const srv = http.createServer((req, res) => { seen.push(`${port}${req.url} ${req.headers.authorization} ${req.headers.cookie}`); res.setHeader('content-type', 'application/json').end(JSON.stringify({ proof: 'ab'.repeat(32), n: 'ab'.repeat(16) })); });
      await new Promise<void>((r) => srv.listen(port, '127.0.0.1', () => r()));
      return srv;
    };
    const imps = [await mk(4793), await mk(4794)];
    const log = path.join(tmp, 'opened.log');
    const opener = openerStub(path.join(tmp, 'opener'), log);
    try {
      const run = (args: string[]) => new Promise<{ code: number; out: string }>((resolve) => {
        execFile(process.execPath, [BIN, ...args], { env: env(opener) }, (e, out) => resolve({ code: e ? ((e as { code?: number }).code ?? -1) : 0, out }));
      });
      for (const args of [['--url', 'http://localhost:4793'], ['--front', 'http://localhost:4794'], ['--url', 'http://127.0.0.1:4793'], ['--front', '4794']]) {
        const r = await run(args);
        expect([args.join(' '), r.code, r.out]).toEqual([args.join(' '), 1, '']);
      }
      expect(fs.existsSync(log)).toBe(false);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((x) => x.includes('/hello?c=') && x.endsWith(' undefined undefined'))).toBe(true);
    } finally {
      for (const s of imps) { s.closeAllConnections(); await new Promise((r) => s.close(r)); }
    }
  }, 30000);
});

describe('a refused secret is reported once, at once, and never as a crash loop', () => {
  // Windows has no mode bits to loosen: a folder in place of the token file is the refused secret there
  const seedLoose = () => {
    if (WIN) return void fs.mkdirSync(path.join(home, 'token'));
    fs.writeFileSync(path.join(home, 'token'), 'a'.repeat(64), { mode: 0o644 });
    fs.chmodSync(path.join(home, 'token'), 0o644);
  };
  const LOOSE = WIN ? /not a regular file|cannot read/ : /readable by other users/;

  it('the launcher exits 1 before spawning anything, with the one message once', async () => {
    seedLoose();
    const r = launch(['--port', '4791']);
    expect(await r.exited).toBe(1);
    const err = r.err();
    expect(err).toContain(path.join(home, 'token'));
    expect(err).toMatch(LOOSE);
    if (!WIN) expect(err).toMatch(/chmod 600/);
    expect(err).not.toMatch(/relaunching|crash/);
    expect(windows()).toEqual({});
    expect(err.trim().split('\n')).toHaveLength(1);
  }, 20000);

  it('control-token too', async () => {
    fs.writeFileSync(path.join(home, 'control-token'), 'junk', { mode: 0o600 });
    const r = launch(['--port', '4791']);
    expect(await r.exited).toBe(1);
    expect(r.err()).toMatch(/control-token.*does not hold a token/);
  }, 20000);

  it('--find, --find --scan, --url and --front report the secret error (exit 3), not "not found" or "not proved"', () => {
    seedLoose();
    for (const args of [['--find', project], ['--find', project, '--scan'], ['--url', '4791'], ['--front', '4791'], ['--url', 'http://localhost:5173']]) {
      const r = bin(args);
      expect([args.join(' '), r.status]).toEqual([args.join(' '), 3]);
      expect(r.stderr).toMatch(LOOSE);
      expect(r.stdout).toBe('');
    }
  });

  it('a refused open-source of the token never reaches a window either (probeInfo throws)', async () => {
    const { probeInfo } = await import('../server/src/windows.ts');
    seedLoose();
    const prev = process.env.NOTA_BENE_HOME;
    process.env.NOTA_BENE_HOME = home;
    try {
      await expect(probeInfo(4791)).rejects.toThrow(LOOSE);
    } finally {
      if (prev === undefined) delete process.env.NOTA_BENE_HOME; else process.env.NOTA_BENE_HOME = prev;
    }
  });

  it('an opener that exits non-zero makes --front fail', async () => {
    launch(['--port', '4791']);
    await waitFor(() => windows()['4791']);
    const f = bin(['--front', '4791'], openerStub(path.join(tmp, 'badopener'), '', true));
    expect(f.status).toBe(1);
    expect(f.stderr).toMatch(/nota-bene --url 4791/);
  }, 20000);
});
