import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { projectFolder } from './agent/claude/times.ts';
import { fakeBackend } from './agent/fake.ts';
import { attachAgent } from './attach.ts';
import { accessToken, proofFor } from './auth.ts';
import { MAIN, PALETTE, ProfileStore, profileDirs } from './profiles.ts';
import { CONTROL_HEADER, controlToken } from './system.ts';
import { registerWindow } from './windows.ts';
import { launchServer } from './testing.ts';

// The launcher's attach (epic 383, step 2c): a folder opens as an agent of the running server.

let tmp: string;
const prev = { home: process.env.NOTA_BENE_HOME, agent: process.env.NOTA_BENE_AGENT, claude: process.env.CLAUDE_CONFIG_DIR };
const closers: (() => Promise<void>)[] = [];

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-attach-')));
  for (const d of ['home', 'dist', 'a', 'b']) fs.mkdirSync(path.join(tmp, d));
  fs.writeFileSync(path.join(tmp, 'dist', 'index.html'), '<h1>x</h1>');
  process.env.NOTA_BENE_HOME = path.join(tmp, 'home');
  process.env.NOTA_BENE_AGENT = 'claude';
  process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'main-claude'); // the main profile's folder: never the real ~/.claude
  controlToken();
});
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  for (const [k, v] of [['NOTA_BENE_HOME', prev.home], ['NOTA_BENE_AGENT', prev.agent], ['CLAUDE_CONFIG_DIR', prev.claude]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function server(): Promise<number> {
  const s = await launchServer({
    cwd: path.join(tmp, 'a'), port: 0, backend: fakeBackend([]), webDist: path.join(tmp, 'dist'),
    backends: () => fakeBackend([]),
  });
  closers.push(s.close);
  const port = Number(new URL(s.url).port);
  registerWindow(port, path.join(tmp, 'a'), process.pid);
  return port;
}

it('no running server: null', async () => {
  expect(await attachAgent({ root: path.join(tmp, 'b'), provider: 'codex', mode: 'resume' })).toBeNull();
});

it('an older server (no /control/open: 404) is passed over', async () => {
  const token = accessToken();
  const old = http.createServer((req, res) => {
    const m = /^\/hello\?c=([0-9a-f]+)$/.exec(req.url ?? '');
    if (m) res.setHeader('content-type', 'application/json').end(JSON.stringify({ proof: proofFor(token, port, 'f0'.repeat(16), m[1]!), n: 'f0'.repeat(16) }));
    else res.writeHead(404).end();
  });
  await new Promise<void>((r) => old.listen(0, '127.0.0.1', () => r()));
  closers.push(() => new Promise((r) => old.close(() => r())));
  const port = (old.address() as { port: number }).port;
  registerWindow(port, path.join(tmp, 'a'), process.pid);
  expect(await attachAgent({ root: path.join(tmp, 'b'), provider: 'codex', mode: 'resume' })).toBeNull();
});

it('opens the folder as an agent of the running server, then finds it there', async () => {
  const port = await server();
  const first = await attachAgent({ root: path.join(tmp, 'b'), provider: 'codex', mode: 'resume' });
  expect(first).toMatchObject({ port, opened: true, shown: false });
  expect(first!.agent).toMatch(/^codex-[a-z2-7]{6}$/);
  expect(first!.url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${port}/a/${first!.agent}/#t=[0-9a-f]{64}$`));
  const again = await attachAgent({ root: path.join(tmp, 'b'), provider: 'codex', mode: 'resume' });
  expect(again).toMatchObject({ port, agent: first!.agent, opened: false });
});

it('a tab of the server shows the agent (shown): the launcher opens no browser', async () => {
  const token = accessToken();
  const srv = http.createServer((req, res) => {
    const m = /^\/hello\?c=([0-9a-f]+)$/.exec(req.url ?? '');
    if (m) res.setHeader('content-type', 'application/json').end(JSON.stringify({ proof: proofFor(token, port, 'f0'.repeat(16), m[1]!), n: 'f0'.repeat(16) }));
    else if (req.url === '/control/open') res.setHeader('content-type', 'application/json').end(JSON.stringify({ agent: 'codex-abcdef', opened: true, shown: true }));
    else res.writeHead(404).end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  closers.push(() => new Promise((r) => srv.close(() => r())));
  const port = (srv.address() as { port: number }).port;
  registerWindow(port, path.join(tmp, 'a'), process.pid);
  expect(await attachAgent({ root: path.join(tmp, 'b'), provider: 'codex', mode: 'resume' })).toMatchObject({ port, agent: 'codex-abcdef', opened: true, shown: true });
});

it('port: only that server is asked; another one opens nothing', async () => {
  const port = await server();
  expect(await attachAgent({ root: path.join(tmp, 'b'), provider: 'codex', mode: 'resume', port: port + 1 })).toBeNull();
  expect(await attachAgent({ root: path.join(tmp, 'b'), provider: 'codex', mode: 'resume', under: port })).toBeNull();
  expect(await attachAgent({ root: path.join(tmp, 'b'), provider: 'codex', mode: 'resume', port })).toMatchObject({ port, opened: true });
});

it('a refused ask (no such folder) throws', async () => {
  await server();
  await expect(attachAgent({ root: path.join(tmp, 'gone'), provider: 'codex', mode: 'resume' })).rejects.toThrow(/no such folder/);
});

it('a /nb session from another profile opens behind nb_move_session; allow moves the transcript and resumes it; deny starts a fresh one', async () => {
  const work = new ProfileStore().create({ name: 'Work', colour: PALETTE[1]! });
  const b = path.join(tmp, 'b');
  const transcript = (claude: string, id: string) => path.join(claude, 'projects', projectFolder(b), `${id}.jsonl`);
  const put = (f: string) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '{}\n'); };
  const [held, refused, here] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
  const workClaude = profileDirs(work.id)!.claude, mainClaude = process.env.CLAUDE_CONFIG_DIR!;
  put(transcript(workClaude, held));
  put(path.join(workClaude, 'projects', projectFolder(b), held, 'subagents', 'agent-1.jsonl'));
  put(transcript(workClaude, refused));
  put(transcript(mainClaude, here));
  const fakes = [held, refused, here].map(() => fakeBackend([], { sessions: [held, refused, here].map((id) => ({ id, cwd: b })) }));
  let n = 0;
  const s = await launchServer({ insecureNoAuth: true, cwd: path.join(tmp, 'a'), port: 0, backend: fakeBackend([]), webDist: path.join(tmp, 'dist'), backends: () => fakes[n++]! });
  closers.push(s.close);
  const open = async (session: string) => {
    const r = await fetch(`${s.url}/control/open`, { method: 'POST', headers: { [CONTROL_HEADER]: controlToken() }, body: JSON.stringify({ root: b, provider: 'claude', session, fork: true }) });
    return ((await r.json()) as { agent: string }).agent;
  };
  type Ask = { id: string; toolName: string; input: unknown };
  const asks = async (agent: string) => ((await (await fetch(`${s.url}/a/${agent}/info`)).json()) as { asks?: Ask[] }).asks ?? [];
  const answer = (agent: string, id: string, allow: boolean) => fetch(`${s.url}/a/${agent}/permission`, { method: 'POST', headers: { origin: s.url, 'content-type': 'application/json' }, body: JSON.stringify({ id, allow }) });
  const until = async (ok: () => boolean) => { for (let i = 0; !ok(); i++) { if (i > 200) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 10)); } };

  // Move: a new conversation in the folder's profile (main) with the card, then that session's files come over and it is forked
  const one = await open(held);
  expect(fakes[0]!.starts).toEqual([expect.not.objectContaining({ resume: expect.anything() })]);
  const [ask] = await asks(one);
  expect(ask).toEqual({ id: expect.any(String), toolName: 'nb_move_session', input: { from: { id: work.id, name: 'Work', colour: PALETTE[1], icon: null }, to: { id: MAIN, name: 'Personal', colour: PALETTE[0], icon: null }, session: held } });
  expect((await answer(one, ask!.id, true)).status).toBe(200);
  await until(() => fakes[0]!.starts.length === 2);
  expect(fakes[0]!.starts[1]).toMatchObject({ cwd: b, resume: held, fork: true });
  expect(fs.existsSync(transcript(mainClaude, held)) && !fs.existsSync(transcript(workClaude, held))).toBe(true);
  expect(fs.existsSync(path.join(mainClaude, 'projects', projectFolder(b), held, 'subagents', 'agent-1.jsonl'))).toBe(true);
  expect(fs.existsSync(transcript(workClaude, refused))).toBe(true); // the other session stays where it is

  // New conversation: the session stays where it is, the agent on the new one
  const two = await open(refused);
  const [no] = await asks(two);
  expect(no!.toolName).toBe('nb_move_session');
  expect((await answer(two, no!.id, false)).status).toBe(200);
  expect(await asks(two)).toEqual([]);
  expect(fakes[1]!.starts).toHaveLength(1);
  expect(fs.existsSync(transcript(workClaude, refused)) && !fs.existsSync(transcript(mainClaude, refused))).toBe(true);

  // a session already in the folder's profile opens as asked, with no card
  const three = await open(here);
  expect(await asks(three)).toEqual([]);
  expect(fakes[2]!.starts).toEqual([expect.objectContaining({ resume: here, fork: true })]);
});
