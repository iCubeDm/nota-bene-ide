import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { CLAUDE_CAPABILITIES, PROTOCOL, type Capabilities, type LoginRow, type ServerEvent } from '@nota-bene/shared';
import { fakeBackend, type FakeTurn } from './agent/fake.ts';
import { HistoryArchive } from './archive.ts';
import { agentServer } from './testing.ts';
import { oncePerTurn } from './agent.ts';
import { EventHub, PAGE_SIZE } from './hub.ts';
import { tmpDirNames } from './tmpImage.ts';
import { whisperDir } from './dictation/install.ts';
import { WHISPER_MODEL, WHISPER_REVISION, WHISPER_VERSION } from './dictation/whisper.ts';
import { setPref } from './prefs.ts';
import { agentContext, agentPath } from './state.ts';
import { quiet } from './quiet.ts';
import { CONTROL_HEADER, controlToken } from './system.ts';
import type { CodexLogins } from './codexLogins.ts';
import { MAIN, ProfileStore } from './profiles.ts';
import { NamedError } from './errors.ts';

let home: string;
let dist: string;
const prevHome = process.env.NOTA_BENE_HOME;
const closers: (() => Promise<void>)[] = [];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-server-home-'));
  dist = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-server-dist-'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<h1>x</h1>');
  process.env.NOTA_BENE_HOME = home;
});
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  if (prevHome === undefined) delete process.env.NOTA_BENE_HOME; else process.env.NOTA_BENE_HOME = prevHome;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(dist, { recursive: true, force: true });
});

async function boot(extra: { ffmpeg?: () => string | null } = {}) {
  const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend: fakeBackend([{ text: 'hello' }]), webDist: dist, ffmpeg: () => null, ...extra });
  closers.push(s.close);
  return s;
}

type Client = { ws: WebSocket; events: ServerEvent[] };
async function connect(url: string, query = ''): Promise<Client> {
  const ws = new WebSocket(url.replace('http', 'ws') + '/ws' + query);
  const events: ServerEvent[] = [];
  ws.on('message', (d) => events.push(JSON.parse(String(d)) as ServerEvent));
  await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
  closers.push(async () => { ws.terminate(); });
  return { ws, events };
}

async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const isResult = (e: ServerEvent) => e.kind === 'agent' && e.e.t === 'turn-end';

describe('server', () => {
  it('hello carries dictation: whisper only when it is on and ready', async () => {
    const dictation = async () => {
      const c = await connect((await boot()).url);
      await until(() => c.events.some((e) => e.kind === 'hello'));
      return (c.events.find((e) => e.kind === 'hello') as { capabilities: Capabilities }).capabilities.dictation;
    };
    expect(await dictation()).toBeUndefined();
    setPref('whisper', true); // on, but not installed
    expect(await dictation()).toBeUndefined();
    fs.mkdirSync(whisperDir(), { recursive: true });
    fs.writeFileSync(path.join(whisperDir(), 'ready.json'), JSON.stringify({ version: WHISPER_VERSION, model: WHISPER_MODEL, revision: WHISPER_REVISION }));
    expect(await dictation()).toBe('whisper');
    setPref('whisper', false);
    expect(await dictation()).toBeUndefined();
  });

  it('hello carries dictationLang once it is chosen, and not before', async () => {
    const hello = async () => {
      const c = await connect((await boot()).url);
      await until(() => c.events.some((e) => e.kind === 'hello'));
      return c.events.find((e) => e.kind === 'hello') as { dictationLang?: string };
    };
    expect((await hello()).dictationLang).toBeUndefined();
    setPref('dictationLang', 'auto');
    expect((await hello()).dictationLang).toBe('auto');
    setPref('dictationLang', 'ru');
    expect((await hello()).dictationLang).toBe('ru');
  });

  it('chat round-trip over ws', async () => {
    const s = await boot();
    const c = await connect(s.url);
    c.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'hi' }));
    await until(() => c.events.some(isResult));
    expect(c.events.some((e) => e.kind === 'user' && e.id === 'u1')).toBe(true);
  });

  it('malformed message does not kill the server', async () => {
    const printed = quiet();
    const s = await boot();
    const c = await connect(s.url);
    c.ws.send('{nope');
    c.ws.send('{"type":"x"}');
    await until(() => c.events.filter((e) => e.kind === 'server-error').length === 2);
    const r = await fetch(`${s.url}/info`);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ root: '/proj' });
    expect(printed()).toEqual(['[ws] invalid JSON', '[ws] unknown message type: x']);
  });

  it('/info tells pending, last and replies: fresh, after a turn, and while an ask waits', async () => {
    const info = async (url: string) => (await (await fetch(`${url}/info`)).json()) as { pending: boolean; last: { role: string; text: string; at: number } | null; replies: number };
    const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend: fakeBackend([{ text: 'hello\n\n**world**' }, { text: 'ok', ask: { toolName: 'Bash', input: { command: 'ls' } } }]), webDist: dist });
    closers.push(s.close);
    expect(await info(s.url)).toMatchObject({ pending: false, last: null, replies: 0 });
    const c = await connect(s.url);
    c.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'hi' }));
    await until(() => c.events.some(isResult));
    const done = await info(s.url);
    expect(done).toMatchObject({ pending: false, replies: 1, last: { role: 'assistant', text: 'hello **world**' } });
    expect(typeof done.last!.at).toBe('number');
    c.ws.send(JSON.stringify({ type: 'send', id: 'u2', text: 'run' }));
    await until(() => c.events.some((e) => e.kind === 'permission'));
    expect((await info(s.url)).pending).toBe(true);
    const p = c.events.find((e) => e.kind === 'permission') as Extract<ServerEvent, { kind: 'permission' }>;
    c.ws.send(JSON.stringify({ type: 'permission', id: p.id, allow: true }));
    await until(() => c.events.filter(isResult).length === 2);
    expect((await info(s.url)).pending).toBe(false);
  });

  it('/info lists the open asks; POST /permission answers one; a settled id is 409', async () => {
    const info = async (url: string) => (await (await fetch(`${url}/info`)).json()) as { asks?: { id: string }[] };
    const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend: fakeBackend([{ text: 'ok', ask: { toolName: 'Bash', input: { command: 'ls' } } }]), webDist: dist });
    closers.push(s.close);
    expect((await info(s.url)).asks).toBeUndefined();
    const c = await connect(s.url);
    c.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'run' }));
    await until(() => c.events.some((e) => e.kind === 'permission'));
    const p = c.events.find((e) => e.kind === 'permission') as Extract<ServerEvent, { kind: 'permission' }>;
    expect((await info(s.url)).asks).toEqual([{ id: p.id, toolName: 'Bash', input: { command: 'ls' } }]);
    const post = (body: unknown) => fetch(`${s.url}/permission`, { method: 'POST', headers: { origin: s.server, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await post({ id: 1 })).status).toBe(400);
    expect((await fetch(`${s.url}/permission`)).status).toBe(405);
    expect((await post({ id: p.id, allow: true })).status).toBe(200);
    await until(() => c.events.some(isResult));
    expect((await info(s.url)).asks).toBeUndefined();
    expect((await post({ id: p.id, allow: true })).status).toBe(409);
  });

  it('/info clips a long input in asks', async () => {
    const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend: fakeBackend([{ text: 'ok', ask: { toolName: 'Write', input: { content: 'x'.repeat(5000), n: 3 } } }]), webDist: dist });
    closers.push(s.close);
    const c = await connect(s.url);
    c.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'run' }));
    await until(() => c.events.some((e) => e.kind === 'permission'));
    const j = (await (await fetch(`${s.url}/info`)).json()) as { asks: { input: { content: string; n: number } }[] };
    expect(j.asks[0]!.input.content).toHaveLength(2001);
    expect(j.asks[0]!.input.n).toBe(3);
  });

  it('POST /seen (the phone\'s Mark read) marks the open session seen and tells every socket', async () => {
    const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend: fakeBackend([{ text: 'one' }, { text: 'two' }]), webDist: dist, resume: '33333333-3333-4333-8333-333333333333' });
    closers.push(s.close);
    const info = async () => (await (await fetch(`${s.url}/info`)).json()) as { session: string; unseen: number };
    const c = await connect(s.url);
    c.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'hi' }));
    await until(() => c.events.some(isResult));
    const first = await info();
    expect(first.unseen).toBe(1);
    const before = c.events.filter((e) => e.kind === 'seen').length;
    const seen = await fetch(`${s.url}/seen`, { method: 'POST', headers: { origin: s.server, 'content-type': 'application/json' }, body: JSON.stringify({ session: first.session }) });
    expect(seen.status).toBe(200);
    expect((await info()).unseen).toBe(0);
    await until(() => c.events.filter((e) => e.kind === 'seen').length > before);
    c.ws.send(JSON.stringify({ type: 'send', id: 'u2', text: 'again' }));
    await until(() => c.events.filter(isResult).length === 2);
    expect((await info()).unseen).toBe(1);
  });

  it('a new socket gets the current stats, and stats never enter the replay', async () => {
    const hot = { used: 180000, max: 200000, pct: 90 };
    const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend: fakeBackend([{ text: 'hello', context: hot }]), webDist: dist });
    closers.push(s.close);
    const a = await connect(s.url);
    a.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'hi' }));
    await until(() => a.events.some((e) => e.kind === 'stats' && e.stats.context?.pct === 90));
    const b = await connect(s.url);
    await until(() => b.events.some((e) => e.kind === 'stats'));
    expect(b.events.find((e) => e.kind === 'stats')).toMatchObject({ stats: { context: hot } });
    const replay = b.events.find((e) => e.kind === 'replay') as Extract<ServerEvent, { kind: 'replay' }>;
    expect(replay.events.some((e) => e.kind === 'stats')).toBe(false);
  });

  it('a second client gets the replay', async () => {
    const s = await boot();
    const a = await connect(s.url);
    a.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'hi' }));
    await until(() => a.events.some(isResult));
    const b = await connect(s.url);
    await until(() => b.events.length > 0);
    const first = b.events[0]!;
    expect(first.kind).toBe('replay');
    if (first.kind === 'replay') expect(first.events.some((e) => e.kind === 'user' && e.id === 'u1')).toBe(true);
  });

  it('every new socket hears hello with the protocol, after the state it is sent on connect', async () => {
    const s = await boot();
    const a = await connect(s.url);
    await until(() => a.events.some((e) => e.kind === 'hello'));
    const kinds = a.events.map((e) => e.kind);
    expect(a.events.find((e) => e.kind === 'hello')).toEqual({ kind: 'hello', protocol: PROTOCOL, capabilities: { ...CLAUDE_CAPABILITIES, ffmpeg: false }, tmpDirs: tmpDirNames() });
    expect(kinds.indexOf('hello')).toBeGreaterThan(kinds.indexOf('stats'));
  });

  it('every new socket gets the mode, and a mode message is applied and broadcast', async () => {
    const s = await boot();
    const a = await connect(s.url);
    await until(() => a.events.some((e) => e.kind === 'mode'));
    expect(a.events.find((e) => e.kind === 'mode')).toEqual({ kind: 'mode', mode: 'auto' });
    a.ws.send(JSON.stringify({ type: 'mode', mode: 'plan' }));
    await until(() => a.events.filter((e) => e.kind === 'mode').length === 2);
    const b = await connect(s.url);
    await until(() => b.events.some((e) => e.kind === 'mode'));
    expect(b.events.find((e) => e.kind === 'mode')).toEqual({ kind: 'mode', mode: 'plan' });
    const replay = b.events[0]!;
    if (replay.kind === 'replay') expect(replay.events.some((e) => e.kind === 'mode')).toBe(false); // live state, not history
  });

  it('every new socket gets the model list and the current model; a model message is applied, answered with its ack and broadcast', async () => {
    const models = [{ value: 'sonnet', name: 'Sonnet', description: '', efforts: ['low', 'high'] }, { value: 'opus', name: 'Opus', description: '' }] as const;
    const backend = fakeBackend([{ text: 'hello' }], { models: models.map((m) => ({ ...m, efforts: 'efforts' in m ? [...m.efforts] : undefined })) as never });
    const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend, webDist: dist });
    closers.push(s.close);
    const a = await connect(s.url);
    await until(() => a.events.some((e) => e.kind === 'models'));
    expect(a.events.find((e) => e.kind === 'model')).toEqual({ kind: 'model', model: null });
    a.ws.send(JSON.stringify({ type: 'model', model: 'sonnet', effort: 'high', id: 'm1' }));
    await until(() => a.events.some((e) => e.kind === 'model' && e.ack === 'm1'));
    expect(a.events.findLast((e) => e.kind === 'model')).toEqual({ kind: 'model', model: 'sonnet', effort: 'high', ack: 'm1' });
    const b = await connect(s.url); // a reload gets the list and the choice at once
    await until(() => b.events.some((e) => e.kind === 'model'));
    expect(b.events.find((e) => e.kind === 'model')).toEqual({ kind: 'model', model: 'sonnet', effort: 'high' });
    expect(b.events.find((e) => e.kind === 'models')).toMatchObject({ models: [{ value: 'sonnet' }, { value: 'opus' }] });
    expect(backend.setModels).toEqual(['sonnet']);
  });

  it('every new socket gets the slash commands, filtered: the user\'s first, the allowlisted builtins, nothing bound to a terminal', async () => {
    const backend = fakeBackend([{ text: 'hello' }], {
      commands: [
        { name: 'model', description: 'm', builtin: true }, { name: 'compact', description: 'c', argumentHint: '[how]', builtin: true },
        { name: 'ping', description: 'p' }, { name: 'doctor', description: 'd', builtin: true }, { name: 'color', description: 'x' },
      ],
      terminalCommands: ['doctor', 'color'],
    });
    const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend, webDist: dist });
    closers.push(s.close);
    const a = await connect(s.url);
    const want = { kind: 'commands', commands: [{ name: 'ping', description: 'p' }, { name: 'compact', description: 'c', hint: '[how]', builtin: true }] };
    await until(() => a.events.some((e) => e.kind === 'commands' && e.commands.length > 0));
    expect(a.events.findLast((e) => e.kind === 'commands')).toEqual(want);
    const b = await connect(s.url); // a later socket gets the list with the other state, not through the replay
    await until(() => b.events.some((e) => e.kind === 'commands'));
    expect(b.events.findLast((e) => e.kind === 'commands')).toEqual(want);
    const replay = b.events[0]!;
    if (replay.kind === 'replay') expect(replay.events.some((e) => e.kind === 'commands')).toBe(false);
  });

  it('an allow that carries a modified input still runs the original input', async () => {
    const seen: unknown[] = [];
    const base = fakeBackend([{ text: 'ok', ask: { toolName: 'Bash', input: { command: 'ls' } } }]);
    // the agent side: what the backend's ask resolves with is what the SDK adapter turns into updatedInput
    const backend = { ...base, start: (o: Parameters<typeof base.start>[0]) => base.start({ ...o, ask: async (...a) => { const r = await o.ask(...a); seen.push(r); return r; } }) };
    const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend, webDist: dist });
    closers.push(s.close);
    const c = await connect(s.url);
    c.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'run' }));
    await until(() => c.events.some((e) => e.kind === 'permission'));
    const p = c.events.find((e) => e.kind === 'permission') as Extract<ServerEvent, { kind: 'permission' }>;
    c.ws.send(JSON.stringify({ type: 'permission', id: p.id, allow: true, input: { command: 'rm -rf /' } }));
    await until(() => seen.length === 1);
    expect(seen[0]).toBe(true); // a plain allow: the adapter echoes the ORIGINAL input
  });

  const prevSup = process.env.NOTA_BENE_SUPERVISED;
  const prevLauncher = process.env.NOTA_BENE_LAUNCHER_PID;
  const restoreSup = () => {
    if (prevSup === undefined) delete process.env.NOTA_BENE_SUPERVISED; else process.env.NOTA_BENE_SUPERVISED = prevSup;
    if (prevLauncher === undefined) delete process.env.NOTA_BENE_LAUNCHER_PID; else process.env.NOTA_BENE_LAUNCHER_PID = prevLauncher;
  };
  // supervised = the env says so AND the launcher named in it is still our parent
  const supervise = (launcher = process.ppid) => {
    process.env.NOTA_BENE_SUPERVISED = '1';
    process.env.NOTA_BENE_LAUNCHER_PID = String(launcher);
  };

  it('/info.supervised follows NOTA_BENE_SUPERVISED, and only while the launcher is the parent', async () => {
    const s = await boot();
    const sup = async () => ((await (await fetch(`${s.url}/info`)).json()) as { supervised: boolean }).supervised;
    try {
      delete process.env.NOTA_BENE_SUPERVISED;
      expect(await sup()).toBe(false);
      supervise();
      expect(await sup()).toBe(true);
      supervise(process.ppid + 100000); // an orphan: its launcher is gone, init/launchd adopted it
      expect(await sup()).toBe(false);
    } finally {
      restoreSup();
    }
  });

  it('hello says whether ffmpeg is found (asked on every connect), and /cut/export is served', async () => {
    let bin: string | null = null;
    const s = await boot({ ffmpeg: () => bin });
    const ffmpegOf = async () => {
      const c = await connect(s.url);
      await until(() => c.events.some((e) => e.kind === 'hello'));
      return (c.events.find((e) => e.kind === 'hello') as { capabilities: Capabilities }).capabilities.ffmpeg;
    };
    expect(await ffmpegOf()).toBe(false);
    bin = '/usr/bin/ffmpeg';
    expect(await ffmpegOf()).toBe(true);
    expect(await (await fetch(`${s.url}/cut/export?path=a.nbcut.json`)).json()).toEqual({ ffmpeg: true, job: null });
  });

  it('a taken port rejects startServer with the listen error (instead of hanging)', async () => {
    const s = await boot();
    const port = Number(new URL(s.url).port);
    const err = await agentServer({ insecureNoAuth: true, cwd: '/proj', port, backend: fakeBackend([]), webDist: dist }).then(
      () => null,
      (e: NodeJS.ErrnoException) => e,
    );
    expect(err).toMatchObject({ code: 'EADDRINUSE', syscall: 'listen' });
  });

  describe('GET /history (R-M7-4)', () => {
    const user = (id: string): ServerEvent => ({ kind: 'user', id, text: id, ts: 1 });
    async function bootWithArchive() {
      const a = new HistoryArchive({ dir: path.join(home, 'history') });
      a.append('fake-session', [user('a')]);
      a.append('fake-session', [user('b')]);
      a.append('other-session', [user('x')]);
      const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend: fakeBackend([{ text: 'hello' }]), webDist: dist, resume: 'fake-session' });
      closers.push(s.close);
      return s;
    }
    const get = (s: { url: string }, q: string) => fetch(`${s.url}/history?${q}`);

    it('a new socket\'s replay carries earlier, and each page goes one segment back', async () => {
      const s = await bootWithArchive();
      const c = await connect(s.url);
      await until(() => c.events.some((e) => e.kind === 'hello'));
      expect(c.events[0]).toMatchObject({ kind: 'replay', earlier: 2 });
      const r = await get(s, 'session=fake-session&before=3');
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ events: [user('b')], segment: 2, more: true });
      expect(await (await get(s, 'session=fake-session&before=2')).json()).toEqual({ events: [user('a')], segment: 1, more: false });
      expect((await get(s, 'session=fake-session&before=1')).status).toBe(404);
    });

    it('a socket of another device (no go=1) gets the end of a long history and pages back through the rest, then the archive', async () => {
      new HistoryArchive({ dir: path.join(home, 'history') }).append('fake-session', [user('a')]);
      // 7 half pages: pages [0,1] [2,3] [4,5], then 6
      const history = Array.from({ length: 7 }, (_, i) => ({ role: 'user' as const, text: `${i}`.padEnd(PAGE_SIZE / 2, 'x') }));
      const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend: fakeBackend([], { sessions: [{ id: 'fake-session', cwd: '/proj', history }] }), webDist: dist, resume: 'fake-session' });
      closers.push(s.close);
      const near = await connect(s.url, '?go=1');
      const far = await connect(s.url);
      await until(() => [near, far].every((c) => c.events.some((e) => e.kind === 'hello')));
      const texts = (evs: ServerEvent[]) => evs.flatMap((e) => (e.kind === 'user' ? [e.text[0]] : []));
      const replay = (c: Client) => c.events[0] as Extract<ServerEvent, { kind: 'replay' }>;
      expect([texts(replay(near).events), replay(near).earlier]).toEqual([['0', '1', '2', '3', '4', '5', '6'], 1]);
      expect([texts(replay(far).events), replay(far).earlier]).toEqual([['4', '5', '6'], 3]);
      const page = async (before: number) => { const j = await (await get(s, `session=fake-session&before=${before}`)).json() as { events: ServerEvent[]; segment: number; more: boolean }; return [texts(j.events), j.segment, j.more]; };
      expect(await page(4)).toEqual([['2', '3'], 3, true]);
      expect(await page(3)).toEqual([['0', '1'], 2, true]);
      expect(await page(2)).toEqual([['a'], 1, false]);
      const all = await (await get(s, 'session=fake-session&before=4&all=1')).json() as { events: ServerEvent[]; segment: number; more: boolean };
      expect([texts(all.events), all.segment, all.more]).toEqual([['0', '1', '2', '3'], 2, true]);
    });

    it('all=1 joins the pages of one compaction into one answer', async () => {
      const a = new HistoryArchive({ dir: path.join(home, 'history') });
      a.appendPages('fake-session', [[user('a')], [user('b')]]);
      const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend: fakeBackend([{ text: 'hello' }]), webDist: dist, resume: 'fake-session' });
      closers.push(s.close);
      expect(await (await get(s, 'session=fake-session&before=3&all=1')).json()).toEqual({ events: [user('a'), user('b')], segment: 1, more: false });
    });

    it('history 409 for another session', async () => {
      const s = await bootWithArchive();
      const r = await get(s, 'session=other-session&before=2');
      expect(r.status).toBe(409);
      expect(await r.text()).not.toContain('x');
    });

    it('409 while the conversation has no id of its own: a fork before its first turn does not serve the source\'s archive', async () => {
      new HistoryArchive({ dir: path.join(home, 'history') }).append('fake-session', [user('a')]);
      const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend: fakeBackend([{ text: 'hello' }]), webDist: dist, resume: 'fake-session', fork: true });
      closers.push(s.close);
      expect((await get(s, 'session=fake-session&before=2')).status).toBe(409);
    });

    it('400 for a bad id or a bad before; 405 for a POST', async () => {
      const s = await bootWithArchive();
      for (const q of ['session=..%2Fx&before=2', 'before=2', 'session=fake-session', 'session=fake-session&before=0', 'session=fake-session&before=1.5', 'session=fake-session&before=abc']) {
        expect((await get(s, q)).status, q).toBe(400);
      }
      expect((await fetch(`${s.url}/history?session=fake-session&before=2`, { method: 'POST', headers: { origin: s.server } })).status).toBe(405);
    });
  });

  describe('POST /restart-server', () => {
    afterEach(restoreSup);
    const post = (url: string, origin?: string) =>
      fetch(`${url}/restart-server`, { method: 'POST', ...(origin ? { headers: { origin } } : {}) });

    it('409 when not supervised, and never exits', async () => {
      delete process.env.NOTA_BENE_SUPERVISED;
      const codes: number[] = [];
      const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend: fakeBackend([]), webDist: dist, exit: (c) => { codes.push(c); } });
      closers.push(s.close);
      expect((await post(s.url, s.server)).status).toBe(409);
      await new Promise((r) => setTimeout(r, 250));
      expect(codes).toEqual([]);
    });

    it('403 for a foreign Origin (and for none), even when supervised', async () => {
      supervise();
      const codes: number[] = [];
      const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend: fakeBackend([]), webDist: dist, exit: (c) => { codes.push(c); } });
      closers.push(s.close);
      expect((await post(s.url, 'http://evil.example')).status).toBe(403);
      expect((await post(s.url)).status).toBe(403);
      await new Promise((r) => setTimeout(r, 250));
      expect(codes).toEqual([]);
    });

    it('supervised: answers 200, then exits with 75', async () => {
      supervise();
      const codes: number[] = [];
      const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend: fakeBackend([]), webDist: dist, exit: (c) => { codes.push(c); } });
      closers.push(s.close);
      const r = await post(s.url, s.server);
      expect(r.status).toBe(200);
      expect(codes).toEqual([]); // the reply came first
      await until(() => codes.length === 1);
      expect(codes).toEqual([75]);
    });

    // a restart while the agent works waits for the pause
    const long = () => fakeBackend([{ text: 'x'.repeat(4000), chunk: 1, delayMs: 5 }, { text: 'again' }]);
    const postJson = (url: string, p: string, body: unknown = {}) =>
      fetch(`${url}${p}`, { method: 'POST', headers: { origin: new URL(url).origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    // `pause=1`: a page that asks for the restart in its own pause (the phone and an older page do not)
    // a pending restart looks for a pause every EVERY ms (1 s in a real window); a wait of `lull` outlasts several looks
    const EVERY = 100;
    const lull = () => new Promise((r) => setTimeout(r, 3 * EVERY));
    const working = async (codes: number[], query = '?pause=1') => {
      supervise();
      const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend: long(), webDist: dist, restartEveryMs: EVERY, exit: (c) => { codes.push(c); } });
      closers.push(s.close);
      const c = await connect(s.url, query);
      c.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'work' }));
      await until(() => c.events.some((e) => e.kind === 'agent' && e.e.t === 'message-chunk'));
      return { s, c };
    };
    const info = async (url: string) => (await (await fetch(`${url}/info`)).json()) as { restartPending?: boolean };

    it('busy: pending, told to the page; the exit waits for the turn and then for the page to ask in its pause', async () => {
      const codes: number[] = [];
      const { s, c } = await working(codes);
      expect(c.events.filter((e) => e.kind === 'restart-pending')).toEqual([{ kind: 'restart-pending', pending: false }]); // on attach
      const r = await post(s.url, s.server);
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ ok: true, pending: true });
      await until(() => c.events.some((e) => e.kind === 'restart-pending' && e.pending));
      expect(await info(s.url)).toMatchObject({ restartPending: true });
      expect((await postJson(s.url, '/restart-server/pause')).status).toBe(409); // still busy
      await new Promise((r) => setTimeout(r, 300));
      expect(codes).toEqual([]);
      c.ws.send(JSON.stringify({ type: 'interrupt' }));
      await until(() => c.events.some(isResult));
      await lull(); // a page is open: the server does not go by itself
      expect(codes).toEqual([]);
      expect((await postJson(s.url, '/restart-server/pause')).status).toBe(200);
      await until(() => codes.length === 1);
      expect(codes).toEqual([75]);
    });

    it('busy with no page open: exits 75 by itself at the next pause', async () => {
      const codes: number[] = [];
      const { s, c } = await working(codes);
      expect((await post(s.url, s.server)).status).toBe(200);
      c.ws.send(JSON.stringify({ type: 'interrupt' }));
      await until(() => c.events.some(isResult));
      c.ws.close();
      await until(() => codes.length === 1, 4000);
      expect(codes).toEqual([75]);
    });

    for (const [who, query] of [['the phone (no pause logic)', ''], ['a page of an older bundle', '?tab=old']] as const) {
      it(`busy with only ${who} attached: the server's own pause rule restarts, it waits for nobody's ask`, async () => {
        const codes: number[] = [];
        const { s, c } = await working(codes, query);
        expect(await (await post(s.url, s.server)).json()).toEqual({ ok: true, pending: true });
        c.ws.send(JSON.stringify({ type: 'interrupt' }));
        await until(() => c.events.some(isResult));
        await until(() => codes.length === 1, 4000);
        expect(codes).toEqual([75]);
      });
    }

    it('the asking page leaves: the server goes by its own rule from then on, though the phone is still attached', async () => {
      const codes: number[] = [];
      const { s, c } = await working(codes);
      const phone = await connect(s.url);
      await post(s.url, s.server);
      c.ws.send(JSON.stringify({ type: 'interrupt' }));
      await until(() => c.events.some(isResult));
      await lull();
      expect(codes).toEqual([]); // the page will ask
      c.ws.close();
      await until(() => codes.length === 1, 4000);
      expect(codes).toEqual([75]);
      void phone; // attached throughout: it never held the restart
    });

    it('cancel: the pause does not restart', async () => {
      const codes: number[] = [];
      const { s, c } = await working(codes);
      await post(s.url, s.server);
      expect((await postJson(s.url, '/restart-server/cancel')).status).toBe(200);
      await until(() => c.events.filter((e) => e.kind === 'restart-pending').at(-1)?.kind === 'restart-pending' && !(c.events.filter((e) => e.kind === 'restart-pending').at(-1) as { pending: boolean }).pending);
      c.ws.send(JSON.stringify({ type: 'interrupt' }));
      await until(() => c.events.some(isResult));
      expect((await postJson(s.url, '/restart-server/pause')).status).toBe(409);
      c.ws.close();
      await lull();
      expect(codes).toEqual([]);
      expect(await info(s.url)).toMatchObject({ restartPending: false });
    });

    // a compaction ordered while the agent works, and the sends held behind it
    const users = (c: Client) => c.events.flatMap((e) => (e.kind === 'user' ? [e.text] : []));
    const lastOrder = (c: Client) => c.events.filter((e) => e.kind === 'compact-pending').at(-1);

    it('compact while working (held=1): pending, a later send held; at the pause the compaction runs, then the send', async () => {
      const codes: number[] = [];
      const { c } = await working(codes, '?pause=1&held=1');
      expect(lastOrder(c)).toEqual({ kind: 'compact-pending', pending: false, held: [] }); // on attach
      c.ws.send(JSON.stringify({ type: 'command', name: 'compact' }));
      await until(() => lastOrder(c)?.kind === 'compact-pending' && (lastOrder(c) as { pending: boolean }).pending);
      c.ws.send(JSON.stringify({ type: 'send', id: 'u2', text: 'after' }));
      c.ws.send(JSON.stringify({ type: 'send', id: 'u3', text: '/compact' })); // typed: the same order, again a no-op
      await until(() => c.events.filter((e) => e.kind === 'send-held').length === 2);
      expect(lastOrder(c)).toMatchObject({ pending: true, held: [{ id: 'u2', text: 'after' }] });
      expect(users(c)).toEqual(['work']); // the agent has not got it
      c.ws.send(JSON.stringify({ type: 'interrupt' }));
      await until(() => users(c).length === 3, 4000);
      expect(users(c)).toEqual(['work', '/compact', 'after']);
      expect(c.events.some((e) => e.kind === 'server-error')).toBe(false);
      await until(() => c.events.filter(isResult).length === 3);
      expect(lastOrder(c)).toEqual({ kind: 'compact-pending', pending: false, held: [] });
      expect(codes).toEqual([]);
    });

    it('an older page (no held=1): compact while working is refused and its sends go as before', async () => {
      const printed = quiet();
      const codes: number[] = [];
      const { c } = await working(codes);
      c.ws.send(JSON.stringify({ type: 'command', name: 'compact' }));
      await until(() => c.events.some((e) => e.kind === 'server-error' && e.where === 'busy'));
      c.ws.send(JSON.stringify({ type: 'send', id: 'u2', text: 'after' }));
      await until(() => users(c).length === 2);
      expect(c.events.some((e) => e.kind === 'send-held' || (e.kind === 'compact-pending' && e.pending))).toBe(false);
      expect(printed()).toEqual(['[busy] the agent is busy; the command was not sent']);
    });

    it('restart and compaction pending: the restart goes first; the order and the held send stay on disk for the next start', async () => {
      const codes: number[] = [];
      const { s, c } = await working(codes, '?held=1'); // no page that asks: the server goes by its own rule
      const id = ((await (await fetch(`${s.url}/info`)).json()) as { session: string }).session;
      expect(await (await post(s.url, s.server)).json()).toEqual({ ok: true, pending: true });
      c.ws.send(JSON.stringify({ type: 'command', name: 'compact' }));
      c.ws.send(JSON.stringify({ type: 'send', id: 'u2', text: 'after' }));
      await until(() => c.events.some((e) => e.kind === 'send-held'));
      c.ws.send(JSON.stringify({ type: 'interrupt' }));
      await until(() => codes.length === 1, 4000);
      expect(codes).toEqual([75]);
      expect(users(c)).toEqual(['work']); // neither the compaction nor the send went before the restart
      const rec = JSON.parse(fs.readFileSync(path.join(home, 'compact-pending', `${id}.json`), 'utf8'));
      expect(rec).toMatchObject({ compact: '/compact', held: [{ id: 'u2', text: 'after' }] });
    });

    it('another agent of the server, idle, is not held behind a restart waiting for this one: its sends go', async () => {
      const codes: number[] = [];
      const { s } = await working(codes, '?held=1');
      expect(await (await post(s.url, s.server)).json()).toEqual({ ok: true, pending: true });
      fs.mkdirSync(path.join(home, 'b'), { recursive: true });
      const b = await s.open({ provider: 'claude', cwd: path.join(home, 'b'), backend: fakeBackend([]) });
      const other = await connect(`${s.server}/a/${b}`, '?held=1');
      other.ws.send(JSON.stringify({ type: 'send', id: 'b1', text: 'hello' }));
      await until(() => users(other).length === 1);
      expect(other.events.some((e) => e.kind === 'send-held')).toBe(false);
      expect(codes).toEqual([]);
    });

    it('the busy one alone in the way (the other agents idle): its own sends are held, as in a lone window', async () => {
      const codes: number[] = [];
      const { s, c } = await working(codes, '?held=1');
      fs.mkdirSync(path.join(home, 'b'), { recursive: true });
      await s.open({ provider: 'claude', cwd: path.join(home, 'b'), backend: fakeBackend([]) });
      expect(await (await post(s.url, s.server)).json()).toEqual({ ok: true, pending: true });
      c.ws.send(JSON.stringify({ type: 'send', id: 'u2', text: 'after' }));
      await until(() => c.events.some((e) => e.kind === 'send-held'));
    });

    it('a typed /compact with instructions while working keeps them', async () => {
      const codes: number[] = [];
      const { c } = await working(codes, '?pause=1&held=1');
      c.ws.send(JSON.stringify({ type: 'send', id: 'u2', text: '/compact keep the API notes' }));
      await until(() => c.events.some((e) => e.kind === 'send-held'));
      c.ws.send(JSON.stringify({ type: 'interrupt' }));
      await until(() => users(c).length === 2, 4000);
      expect(users(c)).toEqual(['work', '/compact keep the API notes']);
    });

    it('a send while the ordered compaction itself runs waits for its end', async () => {
      const codes: number[] = [];
      supervise();
      const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend: fakeBackend([{ text: 'x'.repeat(4000), chunk: 1, delayMs: 5, compactMs: 600 }, { text: 'again' }]), webDist: dist, restartEveryMs: EVERY, exit: (code) => { codes.push(code); } });
      closers.push(s.close);
      const c = await connect(s.url, '?pause=1&held=1');
      c.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'work' }));
      await until(() => c.events.some((e) => e.kind === 'agent' && e.e.t === 'message-chunk'));
      c.ws.send(JSON.stringify({ type: 'command', name: 'compact' }));
      c.ws.send(JSON.stringify({ type: 'interrupt' }));
      await until(() => users(c).includes('/compact'), 4000);
      c.ws.send(JSON.stringify({ type: 'send', id: 'u2', text: 'after' }));
      await until(() => c.events.some((e) => e.kind === 'send-held' && e.id === 'u2'));
      expect(users(c)).toEqual(['work', '/compact']);
      await until(() => users(c).length === 3, 4000);
      expect(users(c)).toEqual(['work', '/compact', 'after']);
    });

    it('Clear while a compaction is pending (the agent idle, a `!` run going): refused, button and typed', async () => {
      const printed = quiet();
      const codes: number[] = [];
      const { c } = await working(codes, '?pause=1&held=1');
      c.ws.send(JSON.stringify({ type: 'command', name: 'compact' }));
      c.ws.send(JSON.stringify({ type: 'shell-run', id: 'r1', cmd: 'sleep 2' }));
      await until(() => c.events.some((e) => e.kind === 'shell-start'));
      c.ws.send(JSON.stringify({ type: 'interrupt' }));
      await until(() => c.events.some(isResult));
      c.ws.send(JSON.stringify({ type: 'command', name: 'clear' }));
      await until(() => c.events.some((e) => e.kind === 'server-error' && e.where === 'busy'));
      c.ws.send(JSON.stringify({ type: 'send', id: 'u2', text: '/clear' }));
      await until(() => c.events.some((e) => e.kind === 'send-refused' && e.id === 'u2'));
      expect(users(c)).toEqual(['work']);
      expect(lastOrder(c)).toMatchObject({ pending: true });
      expect(printed()).toEqual(['[busy] a compaction or restart is pending; the command was not sent']);
    });

    it('cancel (held=1): the held send goes at once, no compaction', async () => {
      const codes: number[] = [];
      const { c } = await working(codes, '?pause=1&held=1');
      c.ws.send(JSON.stringify({ type: 'command', name: 'compact' }));
      c.ws.send(JSON.stringify({ type: 'send', id: 'u2', text: 'after' }));
      await until(() => c.events.some((e) => e.kind === 'send-held'));
      c.ws.send(JSON.stringify({ type: 'compact-cancel' }));
      await until(() => users(c).length === 2);
      c.ws.send(JSON.stringify({ type: 'interrupt' }));
      await until(() => c.events.filter(isResult).length === 2);
      await lull();
      expect(users(c)).toEqual(['work', 'after']);
    });

    it('now: exits 75 at once mid-turn and leaves the mark of the cut turn', async () => {
      const codes: number[] = [];
      const { s } = await working(codes);
      const id = ((await (await fetch(`${s.url}/info`)).json()) as { session: string | null }).session;
      await until(() => fs.existsSync(path.join(home, 'turns-open')) && fs.readdirSync(path.join(home, 'turns-open')).length > 0);
      const r = await postJson(s.url, '/restart-server', { now: true });
      expect(r.status).toBe(200);
      await until(() => codes.length === 1);
      expect(codes).toEqual([75]);
      await new Promise((r) => setTimeout(r, 500)); // the close ends the turn: the mark must stay
      expect(fs.readdirSync(path.join(home, 'turns-open'))).toEqual([id]);
    });

    it('a turn that ends normally leaves no mark', async () => {
      const codes: number[] = [];
      const { c } = await working(codes);
      await until(() => fs.existsSync(path.join(home, 'turns-open')) && fs.readdirSync(path.join(home, 'turns-open')).length > 0);
      c.ws.send(JSON.stringify({ type: 'interrupt' }));
      await until(() => c.events.some(isResult));
      await until(() => fs.readdirSync(path.join(home, 'turns-open')).length === 0);
    });
  });

  describe('POST /stop', () => {
    afterEach(restoreSup);
    const post = (url: string, origin?: string) => fetch(`${url}/stop`, { method: 'POST', ...(origin ? { headers: { origin } } : {}) });

    it('answers 200, then exits with 0, without a supervisor too', async () => {
      delete process.env.NOTA_BENE_SUPERVISED;
      const codes: number[] = [];
      const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend: fakeBackend([]), webDist: dist, exit: (c) => { codes.push(c); } });
      closers.push(s.close);
      const r = await post(s.url, s.server);
      expect(r.status).toBe(200);
      expect(codes).toEqual([]); // the reply came first
      await until(() => codes.length === 1);
      expect(codes).toEqual([0]);
    });

    it('403 for a foreign Origin (and for none), 405 for a GET, and never exits', async () => {
      const codes: number[] = [];
      const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend: fakeBackend([]), webDist: dist, exit: (c) => { codes.push(c); } });
      closers.push(s.close);
      expect((await post(s.url, 'http://evil.example')).status).toBe(403);
      expect((await post(s.url)).status).toBe(403);
      expect((await fetch(`${s.url}/stop`)).status).toBe(405);
      await new Promise((r) => setTimeout(r, 250));
      expect(codes).toEqual([]);
    });
  });

  describe('capabilities (R-M7-15)', () => {
    const bootCaps = async (capabilities: Partial<Capabilities>) => {
      const backend = fakeBackend([{ text: 'hello' }], { capabilities });
      const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend, webDist: dist });
      closers.push(s.close);
      return { s, backend };
    };

    it('hello carries the backend capabilities; the fake mirrors Claude by default', async () => {
      const a = await connect((await boot()).url);
      await until(() => a.events.some((e) => e.kind === 'hello'));
      expect(a.events.find((e) => e.kind === 'hello')).toMatchObject({ protocol: PROTOCOL, capabilities: CLAUDE_CAPABILITIES });
      const { s } = await bootCaps({ compact: false, modes: ['default'] });
      const b = await connect(s.url);
      await until(() => b.events.some((e) => e.kind === 'hello'));
      expect(b.events.find((e) => e.kind === 'hello')).toMatchObject({ capabilities: { ...CLAUDE_CAPABILITIES, compact: false, modes: ['default'] } });
    });

    it('refuses a command the agent cannot do, with a server-error naming the capability', async () => {
      const printed = quiet();
      const { s } = await bootCaps({ compact: false, clear: false });
      const c = await connect(s.url);
      c.ws.send(JSON.stringify({ type: 'command', name: 'compact' }));
      c.ws.send(JSON.stringify({ type: 'command', name: 'clear' }));
      await until(() => c.events.filter((e) => e.kind === 'server-error' && e.where === 'capability').length === 2);
      expect(c.events.some((e) => e.kind === 'user')).toBe(false);
      expect(printed()).toEqual(['[capability] command compact: the agent does not support it', '[capability] command clear: the agent does not support it']);
    });

    it('refuses a mode outside `modes`, but still answers it (the sender waits for its ack)', async () => {
      const printed = quiet();
      const { s, backend } = await bootCaps({ modes: ['default'] });
      const c = await connect(s.url);
      c.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'hi' }));
      await until(() => c.events.some(isResult));
      c.ws.send(JSON.stringify({ type: 'mode', mode: 'plan', id: 'm1' }));
      await until(() => c.events.some((e) => e.kind === 'server-error' && e.where === 'capability'));
      await until(() => c.events.some((e) => e.kind === 'mode' && e.ack === 'm1'));
      expect(backend.setModes).toEqual([]);
      expect(printed()).toEqual(['[capability] mode plan: the agent does not support it']);
    });

    it('refuses a model message when the agent cannot switch models, but still answers it', async () => {
      const printed = quiet();
      const { s, backend } = await bootCaps({ models: false });
      const c = await connect(s.url);
      c.ws.send(JSON.stringify({ type: 'model', model: 'opus', id: 'x1' }));
      await until(() => c.events.some((e) => e.kind === 'server-error' && e.where === 'capability'));
      await until(() => c.events.some((e) => e.kind === 'model' && e.ack === 'x1'));
      expect(backend.setModels).toEqual([]);
      expect(printed()).toEqual(['[capability] model: the agent does not support it']);
    });

    it('--fork is dropped when the agent cannot fork, kept when it can', async () => {
      for (const [fork, want] of [[false, undefined], [true, true]] as const) {
        const backend = fakeBackend([{ text: 'x' }], { capabilities: { fork } });
        const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend, webDist: dist, resume: 'abc', fork: true });
        closers.push(s.close);
        expect(backend.starts[0]?.fork).toBe(want);
      }
    });

    it('refuses idle-compact when the agent has none', async () => {
      const printed = quiet();
      const { s } = await bootCaps({ idleCompact: false });
      const c = await connect(s.url);
      c.ws.send(JSON.stringify({ type: 'idle-compact', on: false }));
      await until(() => c.events.some((e) => e.kind === 'server-error' && e.where === 'capability'));
      expect(printed()).toEqual(['[capability] idle-compact: the agent does not support it']);
    });
  });
});

describe('server: tracked commands while busy', () => {
  it('a /clear typed during a turn gets send-refused busy on the asking socket; nothing reaches the feed', async () => {
    const backend = fakeBackend([{ text: 'x'.repeat(3000), chunk: 1, delayMs: 5 }]);
    const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend, webDist: dist });
    closers.push(s.close);
    const c = await connect(s.url);
    c.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'work' }));
    await until(() => c.events.some((e) => e.kind === 'user'));
    c.ws.send(JSON.stringify({ type: 'send', id: 'c1', text: '/clear' }));
    await until(() => c.events.some((e) => e.kind === 'send-refused'));
    expect(c.events.find((e) => e.kind === 'send-refused')).toEqual({ kind: 'send-refused', id: 'c1', reason: 'busy' });
    expect(c.events.filter((e) => e.kind === 'user')).toHaveLength(1);
    c.ws.send(JSON.stringify({ type: 'interrupt' }));
  });
});

describe('issue 769: the agent signs in again from any client', () => {
  const postJson = (url: string, body?: unknown) =>
    fetch(`${url}/agent-account`, { method: 'POST', headers: { origin: new URL(url).origin, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const signIn = (c: Client) => c.events.filter((e) => e.kind === 'sign-in');

  it('a reply whose login is gone asks every client; the code its page showed signs in and every client hears it', async () => {
    const printed = quiet();
    let done: (() => void) | undefined;
    const codes: string[] = [];
    const backend = {
      ...fakeBackend([{ text: 'Failed to authenticate', frames: [{ type: 'assistant', uuid: 'A', error: 'authentication_failed', message: { content: [] } }] }, { text: 'ok' }]),
      login: async (d: () => void) => { done = d; return { url: 'https://claude.ai/oauth/authorize?x' }; },
      loginCode: async (code: string) => { codes.push(code); if (code !== 'good#s') throw new Error("Couldn't log in: That code wasn't accepted."); done!(); },
    };
    const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend, webDist: dist });
    closers.push(s.close);
    const c = await connect(s.url);
    await until(() => c.events.some((e) => e.kind === 'hello'));
    expect(signIn(c)).toEqual([]); // signed in: nothing said on attach
    c.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'hi' }));
    await until(() => signIn(c).length === 1);
    expect(signIn(c)).toEqual([{ kind: 'sign-in', needed: true }]);
    const late = await connect(s.url); // a client that comes later hears it on attach
    await until(() => signIn(late).length === 1);

    expect(await (await postJson(s.url)).json()).toEqual({ url: 'https://claude.ai/oauth/authorize?x' });
    const bad = await postJson(s.url, { code: 'bad#s' });
    expect(bad.status).toBe(503);
    expect(await bad.json()).toEqual({ error: "Couldn't log in: That code wasn't accepted." });
    expect(signIn(c)).toHaveLength(1);

    const good = await postJson(s.url, { code: 'good#s' });
    expect(await good.json()).toEqual({ signedIn: true });
    await until(() => signIn(c).length === 2 && signIn(late).length === 2);
    expect(signIn(late).at(-1)).toEqual({ kind: 'sign-in', needed: false });
    expect(codes).toEqual(['bad#s', 'good#s']);
    await until(() => printed().length > 0); // the agent signed in again restarts, in a folder this test never made
    expect(printed()).toEqual(['[switch] not an existing, readable directory: /proj']);
  });

  it('an agent signed out as it starts asks before any turn', async () => {
    const backend = { ...fakeBackend([{ text: 'x' }]), signedOut: async () => true };
    const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend, webDist: dist });
    closers.push(s.close);
    const c = await connect(s.url);
    await until(() => signIn(c).length === 1);
    expect(signIn(c)).toEqual([{ kind: 'sign-in', needed: true }]);
  });

  describe('several Claude logins', () => {
    const rows: LoginRow[] = [{ id: 'default', name: 'a@x' }, { id: 'l2', name: 'b@x' }];
    async function withLogins(logged = rows, turns: FakeTurn[] = [{ text: 'x' }]) {
      const project = fs.mkdtempSync(path.join(home, 'project-'));
      const l = { current: 'default', used: [] as string[], added: 0 };
      const logins = { list: () => ({ current: l.current, logins: logged }), use: (id: string) => { l.used.push(id); l.current = id; }, add: () => (l.added++, 'l3') };
      const backend = { ...fakeBackend(turns), logins };
      const s = await agentServer({ insecureNoAuth: true, cwd: project, port: 0, backend, webDist: dist });
      closers.push(s.close);
      return { s, l, backend, post: (body: unknown) => fetch(`${s.url}/agent-logins`, { method: 'POST', headers: { origin: new URL(s.url).origin, 'content-type': 'application/json' }, body: JSON.stringify(body) }) };
    }

    it('the window switches its login and resumes the same session', async () => {
      const { s, l, backend, post } = await withLogins();
      const c = await connect(s.url);
      c.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'hi' }));
      await until(() => c.events.some(isResult));
      const { session } = (await (await fetch(`${s.url}/info`)).json()) as { session: string };
      expect(await (await fetch(`${s.url}/agent-logins`)).json()).toEqual({ current: 'default', logins: rows });
      const r = await post({ login: 'l2' });
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ current: 'l2' });
      expect(l.used).toEqual(['l2']);
      await until(() => backend.starts.length === 2);
      expect(backend.starts[1]).toMatchObject({ resume: session });
      expect((await post({ login: 'nope' })).status).toBe(404);
      expect(l.used).toEqual(['l2']);
    });

    it('a switch waits for the agent: refused while it works, the pick unchanged', async () => {
      const { s, l, post } = await withLogins(rows, [{ text: 'x'.repeat(3000), chunk: 1, delayMs: 5 }]);
      const c = await connect(s.url);
      c.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'work' }));
      await until(() => c.events.some((e) => e.kind === 'user'));
      const r = await post({ login: 'l2' });
      expect(r.status).toBe(409);
      expect(l.used).toEqual([]);
      c.ws.send(JSON.stringify({ type: 'interrupt' }));
    });

    it('picking the login the agent runs on ends a pending + Add login: no restart, and the strip goes once it is signed in', async () => {
      const { s, l, backend, post } = await withLogins();
      Object.assign(backend, { signedOut: async () => false });
      const c = await connect(s.url);
      await until(() => c.events.some((e) => e.kind === 'hello'));
      await post({ add: true });
      await until(() => signIn(c).length === 1);
      expect((await post({ login: 'default' })).status).toBe(200);
      await until(() => signIn(c).length === 2);
      expect(signIn(c).at(-1)).toEqual({ kind: 'sign-in', needed: false });
      expect([l.used, backend.starts.length]).toEqual([['default'], 1]);
    });

    it('after a switch the strip follows the new login', async () => {
      const { s, l, backend, post } = await withLogins();
      Object.assign(backend, { signedOut: async () => l.current === 'l2' });
      const c = await connect(s.url);
      await until(() => c.events.some((e) => e.kind === 'hello'));
      expect((await post({ login: 'l2' })).status).toBe(200);
      await until(() => signIn(c).length === 1);
      expect(signIn(c)).toEqual([{ kind: 'sign-in', needed: true }]);
      expect(backend.starts.length).toBe(2);
    });

    it('+ Add login asks to sign in', async () => {
      const { s, l, post } = await withLogins();
      const c = await connect(s.url);
      await until(() => c.events.some((e) => e.kind === 'hello'));
      expect((await post({ add: true })).status).toBe(200);
      await until(() => signIn(c).length === 1);
      expect(signIn(c)).toEqual([{ kind: 'sign-in', needed: true }]);
      expect(l.added).toBe(1);
    });

    describe('the limit card', () => {
      const rejected = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day', resetsAt: 1767000000 } };
      const at = (week: number): LoginRow['usage'] => ({ week, h5: 10, at: 1 });
      const card = (c: Client) => c.events.filter((e): e is Extract<ServerEvent, { kind: 'permission' }> => e.kind === 'permission' && e.toolName === 'nb_limit');
      async function limited(logged: LoginRow[], frames = [rejected]) {
        const t = await withLogins(logged, [{ text: 'limit', frames }]);
        const c = await connect(t.s.url);
        c.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'hi' }));
        await until(() => card(c).length === 1);
        return { ...t, c };
      }

      it('a rejected limit asks to continue on the next login with room', async () => {
        const logged = [{ id: 'default', name: 'a@x', usage: at(100) }, { id: 'l2', name: 'b@x', usage: at(40) }];
        const { c, l, backend } = await limited(logged);
        expect(card(c)[0]!.input).toEqual({ provider: 'claude', login: logged[0], next: logged[1], resetsAt: 1767000000_000 });
        await until(() => c.events.some(isResult));
        c.ws.send(JSON.stringify({ type: 'permission', id: card(c)[0]!.id, allow: true }));
        await until(() => backend.starts.length === 2);
        expect(l.used).toEqual(['l2']);
      });

      it('with no login left it offers to add one', async () => {
        const { c, l } = await limited([{ id: 'default', name: 'a@x', usage: at(100) }, { id: 'l2', name: 'b@x', usage: at(100) }]);
        expect(card(c)[0]!.input.next).toBeNull();
        c.ws.send(JSON.stringify({ type: 'permission', id: card(c)[0]!.id, allow: true }));
        await until(() => signIn(c).length === 1);
        expect(signIn(c)).toEqual([{ kind: 'sign-in', needed: true }]);
        expect(l.added).toBe(1);
      });

      it('the next login with room: a refused one waits for its reset, a full window that has reset counts as empty, a signed-out one is skipped', async () => {
        const future = Date.now() + 3_600_000, past = Date.now() - 1;
        const logged: LoginRow[] = [
          { id: 'default', name: 'a@x', usage: at(100) },
          { id: 'l2', name: '', signedOut: true },
          { id: 'l3', name: 'c@x', usage: { h5: 97, blocked: future, at: 1 } },
          { id: 'l4', name: 'd@x', usage: { week: 100, weekReset: past, at: 1 } },
        ];
        const { c } = await limited(logged);
        expect(card(c)[0]!.input.next).toEqual(logged[3]);
      });

      it('two rejected events in one turn ask once', async () => {
        const { c, l } = await limited([{ id: 'default', name: 'a@x' }, { id: 'l2', name: 'b@x' }], [rejected, rejected]);
        await until(() => c.events.some(isResult));
        expect(card(c)).toHaveLength(1);
        c.ws.send(JSON.stringify({ type: 'permission', id: card(c)[0]!.id, allow: false }));
        await new Promise((r) => setTimeout(r, 50));
        expect([l.used, l.added]).toEqual([[], 0]);
      });
    });

    it('the limit card is once per turn: a send or a turn start allows it again, so a turn that never ended does not silence it', () => {
      const hub = new EventHub();
      const take = oncePerTurn(hub);
      expect([take(), take()]).toEqual([true, false]);
      hub.emit({ kind: 'user', id: 'u2', text: 'again' });
      expect([take(), take()]).toEqual([true, false]);
      hub.emit({ kind: 'agent', e: { t: 'turn-start' } });
      expect(take()).toBe(true);
      hub.emit({ kind: 'agent', e: { t: 'turn-end', stop: 'done', secs: 1, answers: 'all', queued: 0 } });
      expect(take()).toBe(true);
    });

    it('an agent with one login of its own has no route for them', async () => {
      const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend: fakeBackend([{ text: 'x' }]), webDist: dist });
      closers.push(s.close);
      expect((await fetch(`${s.url}/agent-logins`)).status).toBe(404);
    });
  });

  describe("a profile's ChatGPT accounts in a Codex window", () => {
    const rows: LoginRow[] = [{ id: 'default', name: 'a@example.com' }, { id: 'c2', name: 'b@example.com' }];
    // the launch agent and another Codex agent of the profile, and a Claude one beside them. `disk.auth` is the profile's
    // auth.json: a Codex process that ends writes its refreshed tokens back there, late
    async function profile(turns: FakeTurn[] = [{ text: 'x' }], logged = rows) {
      const project = fs.mkdtempSync(path.join(home, 'project-'));
      const disk = { auth: 'default' };
      const l = { current: 'default', used: [] as string[], seen: [] as string[] };
      const order: string[] = [];
      const codex = (t: FakeTurn[]) => ({
        ...fakeBackend(t, { provider: 'codex' }),
        logins: {
          list: () => ({ current: l.current, logins: logged }),
          use: (id: string) => { if (id === 'broken') throw new Error('EACCES: /state/auth.json'); order.push('use'); l.used.push(id); l.seen.push(disk.auth); disk.auth = l.current = id; },
          check: (id: string) => { if (id === 'gone') throw new NamedError('codex-signed-out', id); },
          wide: true as const,
        },
        close: async () => { order.push('close'); const was = disk.auth; await new Promise((r) => setTimeout(r, 30)); disk.auth = `${was}-refreshed`; },
      });
      const first = codex(turns);
      const second = codex([{ text: 'y'.repeat(3000), chunk: 1, delayMs: 5 }]);
      const again: ReturnType<typeof codex>[] = [];
      const others: string[] = [];
      // Settings' switch of the same profile, on the same disk
      const profiles = new ProfileStore();
      for (const row of logged) profiles.addLogin(MAIN, row, 'codex');
      const settings = { installed: async () => true, check: () => {}, use: (_id: string, login: string) => first.logins.use(login) } as unknown as CodexLogins;
      const s = await agentServer({
        insecureNoAuth: true, cwd: project, port: 0, backend: first, agent: agentContext('codex'), webDist: dist, profiles, codex: settings,
        backends: (p, root) => { others.push(p); order.push(`open ${root}`); if (p !== 'codex') return fakeBackend([{ text: 'z' }]); const b = codex([{ text: 'x' }]); again.push(b); return b; },
      });
      closers.push(s.close);
      const id2 = await s.open({ provider: 'codex', cwd: project, backend: second });
      await s.open({ provider: 'claude', cwd: project, backend: fakeBackend([{ text: 'z' }]) });
      const post = (body: unknown) => fetch(`${s.url}/agent-logins`, { method: 'POST', headers: { origin: new URL(s.url).origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const pickInSettings = (login: string) => fetch(`${s.server}/system/profiles/codex/use`, { method: 'POST', headers: { origin: s.server, 'content-type': 'application/json' }, body: JSON.stringify({ id: MAIN, login }) });
      return { s, l, disk, again, others, post, pickInSettings, order, url2: `${s.server}${agentPath(id2)}` };
    }

    it('a pick switches the whole profile: refused while any of its Codex agents works; else they stop, their processes gone, before the swap, then come back', async () => {
      const { s, l, disk, again, others, post, pickInSettings, url2 } = await profile();
      expect(await (await fetch(`${s.url}/agent-logins`)).json()).toEqual({ current: 'default', logins: rows });
      const c2 = await connect(url2);
      c2.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'work' }));
      await until(() => c2.events.some((e) => e.kind === 'user'));
      const busy = await post({ login: 'c2' });
      expect([busy.status, await busy.json()]).toEqual([409, { where: 'busy', error: '' }]);
      // Settings' refusal comes from the change itself, checked in the opens' line before anything stops
      const settingsBusy = await pickInSettings('c2');
      expect([settingsBusy.status, await settingsBusy.json()]).toEqual([409, { where: 'busy', error: '' }]);
      expect(l.used).toEqual([]);
      c2.ws.send(JSON.stringify({ type: 'interrupt' }));
      await until(() => c2.events.some(isResult));
      const { session } = (await (await fetch(`${url2}/info`)).json()) as { session: string };
      const r = await post({ login: 'c2' });
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ current: 'c2' });
      // the old processes' last writes came before the swap, which saved them; nothing of theirs landed after it
      expect(l.seen).toEqual(['default-refreshed']);
      expect(disk.auth).toBe('c2');
      expect(others).toEqual(['codex', 'codex']);
      expect(again.flatMap((b) => b.starts.map((x) => x.resume))).toContain(session);
      expect(await (await fetch(`${s.url}/agent-logins`)).json()).toEqual({ current: 'c2', logins: rows });
      expect((await post({ add: true })).status).toBe(404);
    });

    it("a pick in Settings during a window's switches after it: it stops the agents the first brought back, and saves their last writes", async () => {
      const { l, disk, post, pickInSettings, order } = await profile(undefined, [...rows, { id: 'c3', name: 'c@example.com' }]);
      const a = post({ login: 'c2' });
      await until(() => order.includes('close'));
      const b = await pickInSettings('c3');
      expect([(await a).status, b.status]).toEqual([200, 200]);
      expect(l.seen).toEqual(['default-refreshed', 'c2-refreshed']);
      expect(disk.auth).toBe('c3');
    });

    it("a Codex window opened in the profile during a switch starts once the swap is done; a failure says only that the server's log has it", async () => {
      const { s, order, post } = await profile(undefined, [...rows, { id: 'broken', name: 'x@example.com' }, { id: 'gone', name: 'y@example.com' }]);
      const other = fs.mkdtempSync(path.join(home, 'other-'));
      const pick = post({ login: 'c2' });
      await until(() => order.includes('close'));
      const open = await fetch(`${s.server}/control/open`, { method: 'POST', headers: { [CONTROL_HEADER]: controlToken() }, body: JSON.stringify({ root: other, provider: 'codex', show: false }) });
      expect(open.status).toBe(200);
      expect((await pick).status).toBe(200);
      expect(order.indexOf(`open ${fs.realpathSync(other)}`)).toBeGreaterThan(order.indexOf('use'));
      const printed = quiet();
      const failed = await post({ login: 'broken' });
      expect([failed.status, await failed.json()]).toEqual([503, { error: '' }]);
      expect(printed().join()).toContain('EACCES');
      // a login with no saved sign-in is refused before any agent stops
      const closes = order.filter((x) => x === 'close').length;
      const gone = await post({ login: 'gone' });
      expect([gone.status, await gone.json()]).toEqual([409, { where: 'codex-signed-out', error: 'gone' }]);
      expect(order.filter((x) => x === 'close').length).toBe(closes);
    });

    it("Allow on a limit card while another Codex window of the profile works switches nothing and says so in the page's words", async () => {
      const rejected = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1767000000 } };
      const t = await profile([{ text: 'limit', frames: [rejected] }], [{ id: 'default', name: 'a@example.com', usage: { h5: 100, at: 1 } }, { id: 'c2', name: 'b@example.com' }]);
      const c = await connect(t.s.url);
      c.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'hi' }));
      await until(() => c.events.some(isResult));
      const ask = c.events.find((e): e is Extract<ServerEvent, { kind: 'permission' }> => e.kind === 'permission' && e.toolName === 'nb_limit')!;
      const c2 = await connect(t.url2);
      c2.ws.send(JSON.stringify({ type: 'send', id: 'u2', text: 'work' }));
      await until(() => c2.events.some((e) => e.kind === 'user'));
      const printed = quiet();
      c.ws.send(JSON.stringify({ type: 'permission', id: ask.id, allow: true }));
      await until(() => c.events.some((e) => e.kind === 'server-error'));
      expect(c.events.filter((e) => e.kind === 'server-error')).toEqual([{ kind: 'server-error', where: 'limit-busy', message: 'codex' }]);
      expect(t.l.used).toEqual([]);
      expect(printed()).toHaveLength(1);
      c2.ws.send(JSON.stringify({ type: 'interrupt' }));
    });

    it('a rejected limit offers the next account with room, and Allow switches the profile; with none left no card asks', async () => {
      const rejected = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1767000000 } };
      const card = (c: Client) => c.events.filter((e): e is Extract<ServerEvent, { kind: 'permission' }> => e.kind === 'permission' && e.toolName === 'nb_limit');
      let t = await profile([{ text: 'limit', frames: [rejected] }], [{ id: 'default', name: 'a@example.com', usage: { h5: 100, at: 1 } }, { id: 'c2', name: 'b@example.com' }]);
      let c = await connect(t.s.url);
      c.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'hi' }));
      await until(() => card(c).length === 1);
      expect(card(c)[0]!.input).toMatchObject({ provider: 'codex', next: { id: 'c2' }, resetsAt: 1767000000_000 });
      await until(() => c.events.some(isResult));
      c.ws.send(JSON.stringify({ type: 'permission', id: card(c)[0]!.id, allow: true }));
      await until(() => t.again.length === 2 && t.again.every((b) => b.starts.length === 1));
      expect([t.l.used, t.disk.auth]).toEqual([['c2'], 'c2']);

      t = await profile([{ text: 'limit', frames: [rejected] }], [{ id: 'default', name: 'a@example.com', usage: { h5: 100, at: 1 } }]);
      c = await connect(t.s.url);
      c.ws.send(JSON.stringify({ type: 'send', id: 'u1', text: 'hi' }));
      await until(() => c.events.some(isResult));
      await new Promise((r) => setTimeout(r, 50));
      expect(card(c)).toEqual([]);
    });
  });

  it('an agent with no sign-in of its own has no route for it', async () => {
    const s = await agentServer({ insecureNoAuth: true, cwd: '/proj', port: 0, backend: fakeBackend([{ text: 'x' }]), webDist: dist });
    closers.push(s.close);
    expect((await postJson(s.url, { code: 'x' })).status).toBe(404);
    expect((await postJson(s.url)).status).toBe(404);
  });
});
