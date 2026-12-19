import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { ServerEvent } from '@nota-bene/shared';
import { projectFolder } from './agent/claude/times.ts';
import { fakeBackend, type FakeTurn } from './agent/fake.ts';
import { attachAgent } from './attach.ts';
import { accessToken, proofFor } from './auth.ts';
import { MAIN, PALETTE, ProfileStore, profileDirs } from './profiles.ts';
import { CONTROL_HEADER, controlToken } from './system.ts';
import { registerWindow } from './windows.ts';
import { launchServer } from './testing.ts';
import { quiet } from './quiet.ts';

// The launcher's attach (epic 383, step 2c): a folder opens as an agent of the running server.

// a move's usage import (profileMove.ts) waits for `gate` when one is set: a turn can come in meanwhile
const usage = vi.hoisted(() => ({ gate: null as Promise<void> | null, waiting: false }));
vi.mock('./usage/importer.ts', async (orig) => {
  const real = await orig<typeof import('./usage/importer.ts')>();
  return {
    ...real,
    importUsage: async (...a: Parameters<typeof real.importUsage>) => {
      if (usage.gate) { usage.waiting = true; await usage.gate; }
      return real.importUsage(...a);
    },
  };
});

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
  expect(await attachAgent({ root: path.join(tmp, 'b'), provider: 'codex', mode: 'resume', port })).toMatchObject({ port, opened: true });
});

it('a refused ask (no such folder) throws', async () => {
  await server();
  await expect(attachAgent({ root: path.join(tmp, 'gone'), provider: 'codex', mode: 'resume' })).rejects.toThrow(/no such folder/);
});

/**
 * A server with folder `b` in main and sessions `ids` of `b` under profile Work; `put` writes one of their files under a
 * profile's Claude folder. Each agent opened on `b` gets the next fake (with `turns`).
 */
async function nbServer(ids: string[], turns: FakeTurn[] = []) {
  const work = new ProfileStore().create({ name: 'Work', colour: PALETTE[1]! });
  const b = path.join(tmp, 'b');
  const claude = { work: profileDirs(work.id)!.claude, main: process.env.CLAUDE_CONFIG_DIR! };
  const file = (where: keyof typeof claude, ...rest: string[]) => path.join(claude[where], 'projects', projectFolder(b), ...rest);
  const put = (where: keyof typeof claude, ...rest: string[]) => {
    fs.mkdirSync(path.dirname(file(where, ...rest)), { recursive: true });
    fs.writeFileSync(file(where, ...rest), `${where} ${rest.join('/')}\n`);
  };
  const fakes = ids.map(() => fakeBackend(turns, { sessions: ids.map((id) => ({ id, cwd: b })) }));
  let n = 0;
  const s = await launchServer({ insecureNoAuth: true, cwd: path.join(tmp, 'a'), port: 0, backend: fakeBackend([]), webDist: path.join(tmp, 'dist'), backends: () => fakes[n++]! });
  closers.push(s.close);
  const open = async (session: string, fork: boolean) => {
    const r = await fetch(`${s.url}/control/open`, { method: 'POST', headers: { [CONTROL_HEADER]: controlToken() }, body: JSON.stringify({ root: b, provider: 'claude', session, fork }) });
    return ((await r.json()) as { agent: string }).agent;
  };
  type Ask = { id: string; toolName: string; input: Record<string, unknown> };
  const card = async (agent: string) => ((await (await fetch(`${s.url}/a/${agent}/info`)).json()) as { asks?: Ask[] }).asks?.find((x) => x.toolName === 'nb_move_session');
  const answer = (agent: string, id: string, allow: boolean) => fetch(`${s.url}/a/${agent}/permission`, { method: 'POST', headers: { origin: s.url, 'content-type': 'application/json' }, body: JSON.stringify({ id, allow }) });
  /** a page of `agent`: what it hears */
  const page = async (agent: string) => {
    const ws = new WebSocket(`${s.url.replace('http', 'ws')}/a/${agent}/ws`);
    const events: ServerEvent[] = [];
    ws.on('message', (d) => events.push(JSON.parse(String(d)) as ServerEvent));
    await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
    closers.push(async () => { ws.terminate(); });
    return { ws, events };
  };
  return { url: s.url, work, b, file, put, fakes, open, card, answer, page };
}
const until = async (ok: () => boolean) => { for (let i = 0; !ok(); i++) { if (i > 300) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 10)); } };
const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444'] as const;

it('a /nb session from another profile opens behind nb_move_session; allow moves the transcript and resumes it; deny starts a fresh one', async () => {
  const [forked, handed, refused, here] = ids;
  const t = await nbServer([...ids]);
  for (const id of [forked, handed, refused]) {
    t.put('work', `${id}.jsonl`);
    t.put('work', id, 'subagents', 'agent-1.jsonl');
  }
  t.put('main', `${here}.jsonl`);
  const at = (where: 'work' | 'main', id: string) => fs.existsSync(t.file(where, `${id}.jsonl`)) && fs.existsSync(t.file(where, id, 'subagents', 'agent-1.jsonl'));

  // /nb fork: a new conversation in the folder's profile (main) with the card; Allow copies the session over, its
  // terminal's own files untouched, and forks the copy
  const one = await t.open(forked, true);
  expect(t.fakes[0]!.starts).toEqual([expect.not.objectContaining({ resume: expect.anything() })]);
  const ask = await t.card(one);
  expect(ask).toEqual({ id: expect.any(String), toolName: 'nb_move_session', input: { from: { id: t.work.id, name: 'Work', colour: PALETTE[1], icon: null }, to: { id: MAIN, name: 'Personal', colour: PALETTE[0], icon: null }, session: forked, fork: true } });
  expect((await t.answer(one, ask!.id, true)).status).toBe(200);
  await until(() => t.fakes[0]!.starts.length === 2);
  expect(t.fakes[0]!.starts[1]).toMatchObject({ cwd: t.b, resume: forked, fork: true });
  expect([at('main', forked), at('work', forked)]).toEqual([true, true]);
  expect(fs.readFileSync(t.file('work', `${forked}.jsonl`), 'utf8')).toBe(`work ${forked}.jsonl\n`);
  expect(fs.readFileSync(t.file('main', `${forked}.jsonl`), 'utf8')).toBe(`work ${forked}.jsonl\n`);

  // a hand-over (no fork): Allow moves it, then resumes it
  const two = await t.open(handed, false);
  const move = await t.card(two);
  expect(move!.input.fork).toBe(false);
  expect((await t.answer(two, move!.id, true)).status).toBe(200);
  await until(() => t.fakes[1]!.starts.length === 2);
  expect(t.fakes[1]!.starts[1]).toMatchObject({ cwd: t.b, resume: handed });
  expect(t.fakes[1]!.starts[1]!.fork).toBeUndefined();
  expect([at('main', handed), fs.existsSync(t.file('work', `${handed}.jsonl`))]).toEqual([true, false]);

  // New conversation: the session stays where it is, the agent on the new one
  const three = await t.open(refused, false);
  const no = await t.card(three);
  expect((await t.answer(three, no!.id, false)).status).toBe(200);
  expect(await t.card(three)).toBeUndefined();
  expect(t.fakes[2]!.starts).toHaveLength(1);
  expect([at('work', refused), fs.existsSync(t.file('main', `${refused}.jsonl`))]).toEqual([true, false]);

  // a session already in the folder's profile opens as asked, with no card
  const four = await t.open(here, true);
  expect(await t.card(four)).toBeUndefined();
  expect(t.fakes[3]!.starts).toEqual([expect.objectContaining({ resume: here, fork: true })]);
});

it('a later /nb fork of the same terminal session brings what the terminal has now, not the older copy', async () => {
  const [forked, spare] = ids;
  const t = await nbServer([forked, spare]);
  t.put('work', `${forked}.jsonl`);
  const agents: string[] = [];
  const fork = async (n: number) => {
    const agent = await t.open(forked, true);
    agents.push(agent);
    const ask = await t.card(agent);
    expect(ask?.input.fork).toBe(true);
    expect((await t.answer(agent, ask!.id, true)).status).toBe(200);
    await until(() => t.fakes[n]!.starts.length === 2);
    expect(t.fakes[n]!.starts[1]).toMatchObject({ resume: forked, fork: true });
  };
  await fork(0);
  fs.appendFileSync(t.file('work', `${forked}.jsonl`), 'the terminal went on\n');
  await fork(1); // the first fork's agent is still open: every fork is a new conversation, never that one
  expect(agents[1]).not.toBe(agents[0]);
  expect(fs.readFileSync(t.file('main', `${forked}.jsonl`), 'utf8')).toBe(`work ${forked}.jsonl\nthe terminal went on\n`);
});

it('a /nb fork onto a copy that went its own way forks that copy, with no card, as a hand-over does', async () => {
  const [forked, spare] = ids;
  const t = await nbServer([forked, spare]);
  t.put('work', `${forked}.jsonl`);
  const one = await t.open(forked, true);
  expect((await t.answer(one, (await t.card(one))!.id, true)).status).toBe(200);
  await until(() => t.fakes[0]!.starts.length === 2);
  expect((await fetch(`${t.url}/a/${one}/control/close`, { method: 'POST', headers: { [CONTROL_HEADER]: controlToken() } })).status).toBe(200);
  fs.appendFileSync(t.file('main', `${forked}.jsonl`), 'resumed here\n');
  fs.appendFileSync(t.file('work', `${forked}.jsonl`), 'the terminal went on\n');
  const two = await t.open(forked, true);
  expect(await t.card(two)).toBeUndefined();
  expect(t.fakes[1]!.starts).toEqual([expect.objectContaining({ resume: forked, fork: true })]);
});

it('a /nb hand-over after an earlier fork brings the terminal\'s session, not the older copy', async () => {
  const [forked, spare] = ids;
  const t = await nbServer([forked, spare]);
  t.put('work', `${forked}.jsonl`);
  const open = async (n: number, fork: boolean) => {
    const agent = await t.open(forked, fork);
    const ask = await t.card(agent);
    expect(ask?.input.fork).toBe(fork);
    expect((await t.answer(agent, ask!.id, true)).status).toBe(200);
    await until(() => t.fakes[n]!.starts.length === 2);
    return agent;
  };
  const first = await open(0, true);
  expect((await fetch(`${t.url}/a/${first}/control/close`, { method: 'POST', headers: { [CONTROL_HEADER]: controlToken() } })).status).toBe(200);
  fs.appendFileSync(t.file('work', `${forked}.jsonl`), 'the terminal went on\n');
  await open(1, false);
  expect(t.fakes[1]!.starts[1]).toMatchObject({ resume: forked });
  expect(fs.readFileSync(t.file('main', `${forked}.jsonl`), 'utf8')).toBe(`work ${forked}.jsonl\nthe terminal went on\n`);
  expect(fs.existsSync(t.file('work', `${forked}.jsonl`))).toBe(false);
});

it('nb_move_session: a turn that comes in while the source account counts the session brings nothing over', async () => {
  const printed = quiet();
  const [busy, spare] = ids;
  const t = await nbServer([busy, spare], [{ text: 'ok', ask: { toolName: 'Bash', input: { command: 'ls' } } }]);
  t.put('work', `${busy}.jsonl`);
  const refusal = (events: ServerEvent[]) => events.find((e) => e.kind === 'server-error' && e.where === 'nb_move_session');
  const one = await t.open(busy, false);
  const p = await t.page(one);
  let open!: () => void;
  usage.gate = new Promise<void>((r) => { open = r; });
  try {
    expect((await t.answer(one, (await t.card(one))!.id, true)).status).toBe(200);
    await until(() => usage.waiting);
    p.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'run' }));
    await until(() => p.events.some((e) => e.kind === 'permission' && e.toolName === 'Bash'));
  } finally {
    usage.gate = null;
    usage.waiting = false;
    open();
  }
  await until(() => !!refusal(p.events));
  expect(refusal(p.events)).toMatchObject({ message: 'the agent is busy; the conversation was not brought over' });
  expect([fs.existsSync(t.file('work', `${busy}.jsonl`)), fs.existsSync(t.file('main', `${busy}.jsonl`))]).toEqual([true, false]);
  expect(t.fakes[0]!.starts).toHaveLength(1);
  expect(printed()).toEqual(['[nb_move_session] the agent is busy; the conversation was not brought over']);
});

it('nb_move_session: a clash, or an agent busy when Allow comes, brings nothing over and says so', async () => {
  const printed = quiet();
  const [clash, busy] = ids;
  const t = await nbServer([clash, busy], [{ text: 'ok', ask: { toolName: 'Bash', input: { command: 'ls' } } }]);
  for (const id of [clash, busy]) t.put('work', `${id}.jsonl`);
  t.put('work', clash, 'subagents', 'agent-1.jsonl');
  t.put('main', clash, 'subagents', 'agent-1.jsonl'); // main has a file of that name already: all or nothing
  const refusal = (events: ServerEvent[]) => events.find((e) => e.kind === 'server-error' && e.where === 'nb_move_session');

  const one = await t.open(clash, false);
  const p1 = await t.page(one);
  expect((await t.answer(one, (await t.card(one))!.id, true)).status).toBe(200);
  await until(() => !!refusal(p1.events));
  expect(fs.existsSync(t.file('work', `${clash}.jsonl`)) && fs.existsSync(t.file('work', clash, 'subagents', 'agent-1.jsonl'))).toBe(true);
  expect(fs.existsSync(t.file('main', `${clash}.jsonl`))).toBe(false);
  expect(fs.readFileSync(t.file('main', clash, 'subagents', 'agent-1.jsonl'), 'utf8')).toBe(`main ${clash}/subagents/agent-1.jsonl\n`);
  expect(t.fakes[0]!.starts).toHaveLength(1);

  // a turn typed while the card waited (here it waits on its own ask): the switch could not follow, so nothing moves
  const two = await t.open(busy, false);
  const p2 = await t.page(two);
  p2.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'run' }));
  await until(() => p2.events.some((e) => e.kind === 'permission' && e.toolName === 'Bash'));
  expect((await t.answer(two, (await t.card(two))!.id, true)).status).toBe(200);
  await until(() => !!refusal(p2.events));
  expect([fs.existsSync(t.file('work', `${busy}.jsonl`)), fs.existsSync(t.file('main', `${busy}.jsonl`))]).toEqual([true, false]);
  expect(t.fakes[1]!.starts).toHaveLength(1);
  expect(printed()).toEqual([expect.stringContaining('[nb_move_session] the conversation cannot be brought over'), '[nb_move_session] the agent is busy; the conversation was not brought over']);
});
