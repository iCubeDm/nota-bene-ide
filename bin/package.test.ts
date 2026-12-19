import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { toSlash } from '@nota-bene/shared/paths';
import { BIN, buildPackage, NODE_RANGE, PACKAGE_NAME } from '../scripts/build-package.mjs';
import { HostClient } from '../server/src/dictation/hostClient.ts';
import { encodeFrame, FrameDecoder, HOST_PINS, HOST_PROTO, hostSocketPath } from '../server/src/dictation/hostWire.ts';
import { WHISPER_MODEL, WHISPER_PACKAGE, WHISPER_REVISION, WHISPER_VERSION } from '../server/src/dictation/whisper.ts';
import { makeWav } from '../server/src/dictation/wavFixture.ts';

// The published package: built by scripts/build-package.mjs (without the web build: a stub index.html), made read-only like
// an install under a root-owned global prefix, then run for real. Ports: the launcher range 4791-4795 of this project.
const FAKE = fileURLToPath(new URL('../server/test/fixtures/hello.json', import.meta.url));
// Every folder of this file is a short one: a unix socket path (the Whisper host's) must fit sun_path (~104 bytes), which a folder
// under os.tmpdir() does not on macOS.
const SHORT = process.platform === 'win32' ? os.tmpdir() : '/tmp';
/**
 * This file's own state home, from the first line to the last: what NOTA_BENE_HOME is between two tests and after one that timed out,
 * so that a call that outlives its test can never reach the real ~/.nota-bene (a host once ran there, started by a test).
 */
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(SHORT, 'nbw-')));
vi.stubEnv('NOTA_BENE_HOME', sandbox);
vi.stubEnv('NOTA_BENE_TEST_WHISPER_IDLE_MS', '60000'); // a host that a failed test leaves behind goes by itself
let tmp: string;
let pkg: string;
let home: string;
let project: string;
const run = (args: string[]) => spawnSync(process.execPath, [path.join(pkg, 'bin/nota-bene.mjs'), ...args], {
  encoding: 'utf8', env: { ...process.env, NOTA_BENE_HOME: home, NOTA_BENE_PORT_RANGE: '4791-4795', CLAUDE_CONFIG_DIR: path.join(tmp, 'claude') },
});

function tree(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tree(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}
const snapshot = (dir: string) => tree(dir).map((f) => `${f} ${fs.statSync(f).mtimeMs}`).sort();

beforeAll(async () => {
  // the native realpath, the spelling the launcher records: on Windows the JS one keeps an 8.3 TEMP (`C:\Users\RUNNER~1\...`)
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(SHORT, 'nbw-pkg-')));
  pkg = path.join(tmp, 'node_modules', PACKAGE_NAME);
  home = path.join(tmp, 'home');
  project = path.join(tmp, 'project');
  fs.mkdirSync(home);
  fs.mkdirSync(project);
  await buildPackage({ out: pkg, skipWeb: true });
  fs.writeFileSync(path.join(pkg, 'web/dist/index.html'), '<!doctype html><title>Nota Bene</title>');
  fs.chmodSync(path.join(pkg, 'package.json'), 0o444);
  for (const f of tree(pkg)) fs.chmodSync(f, 0o444);
  fs.chmodSync(path.join(pkg, 'bin/nota-bene.mjs'), 0o555);
  for (const d of [...new Set(tree(pkg).map((f) => path.dirname(f)))]) fs.chmodSync(d, 0o555);
  fs.chmodSync(pkg, 0o555);
});

afterAll(() => {
  // Windows: a read-only file (0o444 sets its read-only attribute) cannot be deleted, so the files are made writable again too
  const open = (d: string) => { fs.chmodSync(d, 0o755); for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) open(path.join(d, e.name)); else if (process.platform === 'win32') fs.chmodSync(path.join(d, e.name), 0o644); };
  if (pkg) open(pkg);
  fs.rmSync(tmp, { recursive: true, force: true });
  vi.unstubAllEnvs();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

// What a test starts and nothing else ends is ended after it, whether it passed, failed or timed out, and before the environment is
// touched: clients closed, their hosts and the processes the test spawned killed.
const started: ChildProcess[] = [];
const clients: HostClient[] = [];
const hostPids: number[] = [];
/** State homes a test used: every host that logged `listening` in one of them is ended too (a host is detached, nothing else holds it). */
const hostHomes = new Set<string>();
/** Is `pid` a host of this package's (its command line names the package's host.js)? Nothing else is ever signalled by pid. */
const commandLine = (pid: number): string => (process.platform === 'win32'
  ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: 'utf8', windowsHide: true }).stdout
  : spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout) ?? '';
const isPackagedHost = (pid: number): boolean => commandLine(pid).includes(path.join(pkg, 'server/src/host.js'));
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** The pids of the hosts that logged `listening` in this home's host.log and host.log.1: the logs name every host a window started there. */
function loggedHostPids(base: string): number[] {
  const pids: number[] = [];
  for (const name of ['host.log', 'host.log.1']) {
    let log = '';
    try { log = fs.readFileSync(path.join(base, 'whisper-host', name), 'utf8'); } catch { continue; }
    for (const m of log.matchAll(/whisper-host (\d+): listening/g)) pids.push(Number(m[1]));
  }
  return pids;
}
function endStarted(): void {
  for (const c of clients.splice(0)) c.close();
  for (const base of hostHomes) hostPids.push(...loggedHostPids(base));
  for (const pid of hostPids.splice(0)) if (alive(pid) && isPackagedHost(pid)) process.kill(pid, 'SIGKILL'); // only after its command line is checked
  for (const child of started.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}
afterEach(() => {
  endStarted();
  vi.stubEnv('NOTA_BENE_HOME', sandbox); // not unstubbed: back to this file's own folder, never to what a real run would have
  vi.stubEnv('NOTA_BENE_TEST_WHISPER_IDLE_MS', '60000');
});

/** A package in place of transformers.js under <base>/whisper, and an install that reads as ready: the worker thread loads it and answers `heard <samples>`. */
function stubWhisper(base: string): void {
  const dir = path.join(base, 'whisper', 'node_modules', ...WHISPER_PACKAGE.split('/'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: WHISPER_PACKAGE, version: '0.0.0', type: 'module', main: 'index.js' }));
  fs.writeFileSync(path.join(dir, 'index.js'), "export const env = {};\nexport const pipeline = async () => async (audio) => ({ text: `heard ${audio.length}` });\n");
  fs.writeFileSync(path.join(base, 'whisper', 'ready.json'), JSON.stringify({ version: WHISPER_VERSION, model: WHISPER_MODEL, revision: WHISPER_REVISION }));
}

it('the generated package.json: unscoped name, one bin, exact runtime deps only, no shared, no publishConfig, an engines floor', () => {
  const j = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')) as Record<string, any>;
  expect(j.name).toBe(PACKAGE_NAME);
  expect(j.name).not.toMatch(/^@/);
  expect(j.bin).toEqual({ [BIN]: 'bin/nota-bene.mjs' });
  expect(j.version).toBe((JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version);
  expect(Object.keys(j.dependencies).sort()).toEqual(['@anthropic-ai/claude-agent-sdk', 'uqr', 'ws']);
  for (const v of Object.values(j.dependencies)) expect(v).toMatch(/^\d+\.\d+\.\d+$/);
  expect(j.private).toBeUndefined();
  expect(j.publishConfig).toBeUndefined();
  expect(j.devDependencies).toBeUndefined();
  expect(j.engines).toEqual({ node: NODE_RANGE });
  expect(j.files).toEqual(expect.arrayContaining(['server/src/main.js', 'server/src/host.js', 'server/src/dictation'])); // the Whisper host ships
  const root = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { private?: boolean; engines: { node: string } };
  expect(root.private).toBe(true); // the repo root stays private, its engines untouched
  expect(root.engines.node).toBe('>=23.6');
});

it('ships compiled JS with the shared protocol inlined, and no TypeScript', () => {
  const files = tree(pkg).map((f) => toSlash(path.relative(pkg, f)));
  expect(files).toEqual(expect.arrayContaining(['bin/nota-bene.mjs', 'server/src/main.js', 'server/src/host.js', 'server/src/profileSdkWorker.js', 'server/src/dictation/pipelineWorker.mjs', 'server/src/dictation/npm-shrinkwrap.json', 'web/dist/index.html', 'LICENSE', 'THIRD-PARTY-NOTICES.md', 'README.md', 'package.json']));
  expect(files.filter((f) => /\.tsx?$/.test(f))).toEqual([]);
  for (const f of ['bin/nota-bene.mjs', 'server/src/main.js', 'server/src/host.js']) expect(fs.readFileSync(path.join(pkg, f), 'utf8')).not.toContain('@nota-bene/shared');
  expect(fs.readFileSync(path.join(pkg, 'bin/nota-bene.mjs'), 'utf8').startsWith('#!/usr/bin/env node')).toBe(true);
});

it("issue 776: a profile's Claude sessions are read by the worker bundled beside main.js, under the profile's folder", () => {
  fs.mkdirSync(path.join(tmp, 'node_modules'), { recursive: true });
  const link = path.join(tmp, 'node_modules', '@anthropic-ai');
  if (!fs.existsSync(link)) fs.symlinkSync(fileURLToPath(new URL('../node_modules/@anthropic-ai', import.meta.url)), link);
  expect(fs.readFileSync(path.join(pkg, 'server/src/main.js'), 'utf8')).toContain('profileSdkWorker.js'); // workerFile() in the bundle
  const config = path.join(tmp, 'profile-claude'), id = '0123abcd-0000-4000-8000-000000000776';
  const dir = path.join(config, 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), `${JSON.stringify({ type: 'user', sessionId: id, cwd: project, uuid: '0123abcd-0000-4000-8000-000000000001', parentUuid: null, timestamp: '2026-12-17T10:00:00.000Z', message: { role: 'user', content: 'hello' } })}\n`);
  // what profileSdk.ts asks of it, from a process of its own
  const ask = path.join(tmp, 'ask-profile-worker.mjs');
  fs.writeFileSync(ask, `import { Worker } from 'node:worker_threads';
    const [worker, config, dir] = process.argv.slice(2);
    const w = new Worker(worker, { env: { ...process.env, CLAUDE_CONFIG_DIR: config } });
    w.on('message', (m) => { console.log(JSON.stringify(m)); process.exit(0); });
    w.postMessage({ id: 1, fn: 'listSessions', args: [{ dir }] });`);
  const r = spawnSync(process.execPath, [ask, path.join(pkg, 'server/src/profileSdkWorker.js'), config, project], { encoding: 'utf8', timeout: 15_000 });
  expect(r.stderr).toBe('');
  const reply = JSON.parse(r.stdout) as { ok: boolean; value: { sessionId: string }[] };
  expect(reply.ok).toBe(true);
  expect(reply.value.map((x) => x.sessionId)).toEqual([id]);
});

it('nota-bene remote runs from the package, its runtime deps installed beside it', () => {
  // as npm lays out an install: the dependencies next to the package in node_modules
  for (const dep of ['ws', 'uqr']) fs.symlinkSync(fileURLToPath(new URL(`../node_modules/${dep}`, import.meta.url)), path.join(tmp, 'node_modules', dep));
  const r = run(['remote', '--help']);
  expect(r.stderr).toBe('');
  expect(r.status).toBe(0);
  expect(r.stdout).toMatch(/nota-bene remote pair/);
  const j = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
  expect(j.dependencies.uqr).toBe('0.1.3');
  expect(fs.existsSync(path.join(pkg, 'server/src/remote/cli.js'))).toBe(true);
});

it('a read-only install runs: --find / --last answer, a window serves /info and the page and starts the packaged Whisper host for a dictation, codeChanged stays false, nothing is written to it', { timeout: 30_000 }, async () => {
  // the dependencies live in the repo; make them reachable from the package directory the way npm would
  fs.mkdirSync(path.join(tmp, 'node_modules'), { recursive: true });
  for (const d of ['ws', '@anthropic-ai']) {
    const link = path.join(tmp, 'node_modules', d);
    if (!fs.existsSync(link)) fs.symlinkSync(fileURLToPath(new URL(`../node_modules/${d}`, import.meta.url)), link);
  }
  expect(fs.readFileSync(path.join(pkg, 'codex/skills/nb/SKILL.md'), 'utf8')).toContain('name: nb');
  expect(fs.existsSync(path.join(pkg, 'codex/skills/nb/open.mjs'))).toBe(true);
  expect(fs.readFileSync(path.join(pkg, 'omp/skills/nb/SKILL.md'), 'utf8')).toContain('name: nb');
  expect(fs.existsSync(path.join(pkg, 'omp/skills/nb/open.mjs'))).toBe(true);
  const before = snapshot(pkg);

  expect(run(['--find', project]).status).toBe(1); // no window yet
  const lastBefore = run(['--last', project]);
  expect(lastBefore.status).toBe(1);
  const id = '0123abcd-0000-4000-8000-000000000000';
  fs.writeFileSync(path.join(home, 'sessions.json'), JSON.stringify({ [project]: id }));
  fs.mkdirSync(path.join(tmp, 'claude/projects/x'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'claude/projects/x', `${id}.jsonl`), '');
  const lastAfter = run(['--last', project]);
  expect([lastAfter.status, lastAfter.stdout.trim()]).toEqual([0, id]);

  hostHomes.add(home); // whatever the packaged server starts here is ended after the test, whatever happened in it
  // Whisper is installed (a stub package) and on, so that the window's own dictation route has a job for the packaged host
  stubWhisper(home);
  fs.writeFileSync(path.join(home, 'prefs.json'), JSON.stringify({ whisper: true }));

  const child = spawn(process.execPath, [path.join(pkg, 'bin/nota-bene.mjs'), project, '--no-open', '--fake', FAKE], {
    env: { ...process.env, NOTA_BENE_HOME: home, NOTA_BENE_PORT_RANGE: '4791-4795', CLAUDE_CONFIG_DIR: path.join(tmp, 'claude'), NOTA_BENE_TEST_WHISPER_IDLE_MS: '3000' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  started.push(child);
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  try {
    const url = await new Promise<string>((res, rej) => {
      const t = setTimeout(() => rej(new Error(`no start line:\n${out}`)), 15_000);
      const iv = setInterval(() => {
        const m = /Nota Bene: (http:\/\/\S+)/.exec(out);
        if (m) { clearTimeout(t); clearInterval(iv); res(m[1]!); }
      }, 100);
    });
    const token = fs.readFileSync(path.join(home, 'token'), 'utf8').trim();
    const auth = { headers: { authorization: `Bearer ${token}` } };
    expect((await fetch(`${url}/info`)).status).toBe(401); // the packaged server wants the token too
    const info = await (await fetch(`${url}/info`, auth)).json() as { codeChanged: boolean; agents: { id: string }[] };
    expect(info.codeChanged).toBe(false);
    const at = `${url}/a/${info.agents[0]!.id}`; // its agent's routes (issue 639: the top is the server's home)
    expect(await (await fetch(`${url}/`)).text()).toContain('Nota Bene');
    const about = await (await fetch(`${at}/system/about`, auth)).json() as { version: string };
    expect(about.version).toBe(JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')).version);
    let found = run(['--find', project]);
    for (let n = 0; n < 50 && found.status !== 0; n++) { // the registry entry is written just after the listen
      await new Promise((r) => setTimeout(r, 100));
      found = run(['--find', project]);
    }
    expect([found.status, found.stdout.trim(), found.stderr]).toEqual([0, new URL(url).port, '']);
    expect(out).not.toMatch(/building|npm run build/i); // the launcher never tries to build

    // a dictation: the packaged server finds host.js beside its own bundle (hostEntryFile), starts it, and the stub model answers
    // (a non-GET request carries the window's own Origin)
    const spoken = await fetch(`${at}/dictation/transcribe?lang=en`, { method: 'POST', headers: { ...auth.headers, origin: new URL(url).origin, 'content-type': 'audio/wav' }, body: new Uint8Array(makeWav()) });
    expect([spoken.status, await spoken.json()]).toEqual([200, { text: 'heard 8000', lang: 'en' }]);
    const log = fs.readFileSync(path.join(home, 'whisper-host', 'host.log'), 'utf8');
    const pid = Number(/whisper-host (\d+): listening/.exec(log)?.[1]);
    expect(pid).toBeGreaterThan(1);
    hostPids.push(pid);
    expect(isPackagedHost(pid)).toBe(true); // the process that served it runs the package's host.js, not a checkout's hostEntry.ts
    const state = await (await fetch(`${at}/dictation`, auth)).json() as { host: unknown };
    expect(state.host).toEqual({ loaded: true, queued: 0, running: false }); // and GET /dictation sees it
    process.kill(pid, 'SIGTERM'); // its own idle exit is 3 s away: this one asks it to go now (it is ours: its log, its home)
    for (let n = 0; n < 200 && alive(pid); n++) await new Promise((r) => setTimeout(r, 50));
    expect(alive(pid)).toBe(false);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
  }
  expect(snapshot(pkg)).toEqual(before); // nothing created or touched in the install, by the window or by its host
});

// The Whisper host, started the way a window starts it: `node host.js` beside the server bundle. A unix socket path must fit
// sun_path (~104 bytes), which the package's own folder under os.tmpdir() does not on macOS: the host's home is a short /tmp one.
describe.skipIf(process.platform === 'win32')('the Whisper host in the package', { timeout: 30_000 }, () => {
  let base: string;
  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(SHORT, 'nbw-')));
    hostHomes.add(base);
    vi.stubEnv('NOTA_BENE_HOME', base);
    vi.stubEnv('NOTA_BENE_TEST_WHISPER_IDLE_MS', '2000');
  });
  // a describe's hook runs before the file's: the processes are ended first here too, then the folder they used goes
  afterEach(() => {
    endStarted();
    hostHomes.delete(base);
    fs.rmSync(base, { recursive: true, force: true });
  });

  const hostJs = () => path.join(pkg, 'server/src/host.js');
  const until = async (cond: () => boolean, ms = 10_000) => {
    const stop = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > stop) throw new Error('timed out waiting for a condition');
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const hello = (socketPath: string) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const s = net.connect(socketPath);
    const decoder = new FrameDecoder();
    s.setTimeout(5000, () => { s.destroy(); reject(new Error('the host did not answer hello')); });
    s.once('error', reject);
    s.once('connect', () => s.write(encodeFrame({ type: 'hello', proto: HOST_PROTO })));
    s.on('data', (d: Buffer) => { for (const f of decoder.push(d)) { s.destroy(); resolve(f.header); } });
  });

  it('starts, publishes its socket (private), answers hello with its own pid, loads no model, and exits 0 when idle', async () => {
    const child = spawn(process.execPath, [hostJs()], { cwd: base, env: { ...process.env, NOTA_BENE_HOME: base, NOTA_BENE_TEST_WHISPER_IDLE_MS: '2000' }, stdio: ['ignore', 'ignore', 'pipe'] });
    started.push(child);
    let log = '';
    child.stderr!.on('data', (d) => (log += d));
    const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => child.once('exit', (code, signal) => resolve([code, signal])));
    const socketPath = hostSocketPath();
    await until(() => fs.existsSync(socketPath));
    expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(socketPath)).mode & 0o777).toBe(0o700);
    expect(await hello(socketPath)).toMatchObject({ type: 'hello', proto: HOST_PROTO, pins: HOST_PINS, pid: child.pid, loaded: false, queued: 0 });
    expect(await exited).toEqual([0, null]); // idle: the model was never loaded, and the process ends by itself
    expect(fs.existsSync(socketPath)).toBe(false);
    expect(log).toContain('listening on');
    expect(log).toContain('stopping (idle)');
  });

  it('a window starts it from the package and a job reaches the model worker: host.js finds pipelineWorker.mjs beside the bundle', async () => {
    stubWhisper(base);
    const told: unknown[] = [];
    const c = new HostClient({ entry: hostJs(), report: (_where, e) => { told.push(e); } });
    clients.push(c); // closed, and its host ended, after the test whatever happened in it
    expect(await c.transcribe(new Float32Array(160).fill(0.25), 'en', false)).toEqual({ text: 'heard 160', lang: 'en' });
    const status = await c.status();
    expect(status).toMatchObject({ loaded: true, running: false });
    expect(loggedHostPids(base)).toEqual([status!.pid]); // one host started: the one that answers
    expect(told).toEqual([]);
  });

  it('a host that nothing in the test holds (detached, its pid never learned by the test) is ended through the log of its home', async () => {
    stubWhisper(base);
    vi.stubEnv('NOTA_BENE_TEST_WHISPER_IDLE_MS', '60000'); // it does not idle out by itself within the test: only the log can end it
    const c = new HostClient({ entry: hostJs(), report: () => {} }); // not in `clients`, its child not in `started`
    let pid = 0;
    try {
      expect(await c.transcribe(new Float32Array(160).fill(0.25), 'en', false)).toEqual({ text: 'heard 160', lang: 'en' });
      pid = loggedHostPids(base)[0]!;
      expect(isPackagedHost(pid)).toBe(true);
      endStarted(); // what a failed test's afterEach does
      await until(() => !alive(pid), 10_000);
    } finally {
      c.close();
      if (pid && alive(pid) && isPackagedHost(pid)) process.kill(pid, 'SIGKILL'); // the test's own net: the one under test did not end it
    }
  });
});

it('after the tests above the environment is this file\'s own again: the sandbox home and the one-minute idle time, never the real home', () => {
  expect(process.env.NOTA_BENE_HOME).toBe(sandbox);
  expect(path.basename(sandbox)).toMatch(/^nbw-/);
  expect(process.env.NOTA_BENE_TEST_WHISPER_IDLE_MS).toBe('60000');
});
