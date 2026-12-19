import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { projectFolder } from './agent/claude/times.ts';
import { readArchived, setArchived } from './archivedSessions.ts';
import { EventHub } from './hub.ts';
import { behind, copySession, moveBlockers, moveSessions } from './profileMove.ts';
import { profileRoutes } from './profileRoutes.ts';
import { MAIN, PALETTE, ProfileStore, profileDirs } from './profiles.ts';
import { ProjectIconStore } from './projectIcon.ts';
import { readRecent, recordRecent } from './recent.ts';
import { markSeen, readSeen } from './seen.ts';
import { lastSession, saveSession } from './state.ts';
import { claudeSource, importUsage } from './usage/importer.ts';
import { UsageStore } from './usage/store.ts';
import { quiet } from './quiet.ts';

// the SDK's own `claude`, as sign-in finds it (a script here)
const bundled = vi.hoisted(() => ({ path: '' }));
vi.mock('./agent/claude/login.ts', async (orig) => ({ ...await orig<typeof import('./agent/claude/login.ts')>(), claudeBinary: () => bundled.path || null }));
const usageForgotten = vi.hoisted(() => [] as string[]);
vi.mock('./usage/routes.ts', async (orig) => ({ ...await orig<typeof import('./usage/routes.ts')>(), forgetUsage: (id: string) => void usageForgotten.push(id) }));

const S1 = '11111111-1111-4111-8111-111111111111';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('body-a')]);

let tmp: string;
let base: string;
let root: string;
let main: { claude: string; claudeJson: string; codex: string };
const closers: (() => Promise<void>)[] = [];
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-profmove-')));
  base = path.join(tmp, 'state');
  root = path.join(tmp, 'proj');
  fs.mkdirSync(root, { recursive: true });
  main = { claude: path.join(tmp, 'main-claude'), claudeJson: path.join(tmp, 'main-claude.json'), codex: path.join(tmp, 'main-codex') };
});
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const put = (f: string, body = 'x') => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); };
const rollout = (cwd: string, id: string) => `${JSON.stringify({ timestamp: '2026-12-17T00:00:00Z', type: 'session_meta', payload: { id, cwd } })}\n{"type":"turn_context"}\n`;
/** where `kind` went in the trash: `<base>/trash/<kind>/<stamp>/` */
const trashed = (kind: string, name: string) => {
  const dir = path.join(base, 'trash', kind);
  return fs.existsSync(dir) && fs.readdirSync(dir).some((stamp) => fs.existsSync(path.join(dir, stamp, name)));
};

async function serve(o: { working?: (root: string) => boolean; stopFails?: string; signOut?: (p: 'claude' | 'codex', env: Record<string, string>) => Promise<void>; cli?: true } = {}) {
  const profiles = new ProfileStore(base);
  const icons = new ProjectIconStore({ dir: path.join(base, 'profile-icons'), plain: true });
  const hub = new EventHub();
  const calls: string[] = [];
  const signOuts: [string, Record<string, string>][] = [];
  const routes = profileRoutes({
    profiles, icons, base, main,
    agents: {
      working: (r) => o.working?.(r) ?? false,
      stop: async (r) => {
        if (r === o.stopFails) throw new Error('the agent did not stop');
        calls.push(`stop ${r}`);
        return async (again) => void (again && calls.push(`reopen ${r}`));
      },
    },
    ...(o.cli ? {} : { signOut: async (p: 'claude' | 'codex', env: Record<string, string>) => { signOuts.push([p, env]); await o.signOut?.(p, env); } }),
  })(hub);
  const srv = http.createServer((req, res) => (routes[new URL(req.url!, 'http://x').pathname] ?? ((_q, r) => { r.writeHead(404); r.end(); }))(req, res));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise<void>((r) => srv.close(() => r())));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const post = (p: string, body: unknown) => fetch(`${url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { url, post, profiles, icons, calls, signOuts };
}

it('moveSessions moves a Claude transcript and its subagent folder, leaves none behind', async () => {
  const work = new ProfileStore(base).create({ name: 'Work', colour: PALETTE[1] });
  const from = path.join(main.claude, 'projects', projectFolder(root));
  put(path.join(from, `${S1}.jsonl`), 'transcript');
  put(path.join(from, S1, 'subagents', 'agent-a.jsonl'), 'sub');
  put(path.join(main.claude, 'projects', projectFolder('/tmp/other'), 'o.jsonl')); // another folder's stays
  const moved = await moveSessions(root, MAIN, work.id, { base, main });
  expect(moved).toMatchObject({ claude: 1, codex: 0 });
  const to = path.join(profileDirs(work.id, base)!.claude, 'projects', projectFolder(root));
  expect(fs.readFileSync(path.join(to, `${S1}.jsonl`), 'utf8')).toBe('transcript');
  expect(fs.readFileSync(path.join(to, S1, 'subagents', 'agent-a.jsonl'), 'utf8')).toBe('sub');
  expect(fs.existsSync(from)).toBe(false);
  expect(fs.existsSync(path.join(main.claude, 'projects', projectFolder('/tmp/other'), 'o.jsonl'))).toBe(true);
  // a same-named file in the target is never overwritten: the source stays and is reported
  put(path.join(from, `${S1}.jsonl`), 'again');
  const again = await moveSessions(root, MAIN, work.id, { base, main });
  expect(again.claude).toBe(0);
  expect(again.kept).toEqual([path.join(from, `${S1}.jsonl`)]);
  expect(fs.readFileSync(path.join(to, `${S1}.jsonl`), 'utf8')).toBe('transcript');
  // and the target account's mark of it stays the one of the file that came in
  expect(new UsageStore('claude', profileDirs(work.id, base)!.usage).readMoved()[path.join(to, `${S1}.jsonl`)]).toBe('transcript'.length);
});

it('leaves the Codex rollouts in place and counts only that folder\'s', async () => {
  const work = new ProfileStore(base).create({ name: 'Work', colour: PALETTE[1] });
  const day = path.join('sessions', '2026', '12', '17');
  put(path.join(main.codex, day, 'rollout-a.jsonl'), rollout(root, 'a'));
  put(path.join(main.codex, day, 'rollout-b.jsonl'), rollout('/tmp/other', 'b'));
  const moved = await moveSessions(root, MAIN, work.id, { base, main });
  // Codex indexes its threads in its own database: a moved file would not be listed (issue 781)
  expect(moved).toEqual({ claude: 0, codex: 0, codexKept: 1, kept: [] });
  expect(fs.existsSync(path.join(profileDirs(work.id, base)!.codex, day, 'rollout-a.jsonl'))).toBe(false);
  expect(fs.existsSync(path.join(main.codex, day, 'rollout-a.jsonl'))).toBe(true);
  expect(fs.existsSync(path.join(main.codex, day, 'rollout-b.jsonl'))).toBe(true);
});

it('move refuses a working folder with 409 and moves nothing', async () => {
  let working = true;
  const s = await serve({ working: () => working });
  const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
  const transcript = path.join(main.claude, 'projects', projectFolder(root), `${S1}.jsonl`);
  put(transcript);
  put(path.join(main.codex, 'sessions', 'rollout-a.jsonl'), rollout(root, 'a'));
  const r = await s.post('/system/profiles/move', { root, id: work.id });
  expect(r.status).toBe(409);
  expect(await r.text()).toBe('busy');
  expect(fs.existsSync(transcript)).toBe(true);
  expect(s.profiles.profileOf(root)).toBe(MAIN);
  expect(s.calls).toEqual([]);
  // idle: its agents stop, the sessions move, the folder is assigned, the agents come back
  working = false;
  const ok = await s.post('/system/profiles/move', { root, id: work.id });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ moved: { claude: 1, codex: 0 }, codexKept: 1 });
  expect(fs.existsSync(transcript)).toBe(false);
  expect(s.profiles.profileOf(root)).toBe(work.id);
  expect(s.calls).toEqual([`stop ${root}`, `reopen ${root}`]);
  // to its own profile: nothing to do; to an unknown one: 404
  expect(await (await s.post('/system/profiles/move', { root, id: work.id })).json()).toEqual({ moved: { claude: 0, codex: 0 }, codexKept: 0 });
  expect(s.calls.length).toBe(2);
  expect((await s.post('/system/profiles/move', { root, id: 'zzzzzz' })).status).toBe(404);
  expect((await s.post('/system/profiles/move', { root: 'rel', id: work.id })).status).toBe(400);
});

it('delete with main moves the sessions and reassigns', async () => {
  const s = await serve();
  const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
  s.profiles.assign(root, work.id);
  const dirs = profileDirs(work.id, base)!;
  put(path.join(dirs.claude, 'projects', projectFolder(root), `${S1}.jsonl`), 'transcript');
  const codex = path.join(dirs.codex, 'sessions', '2026', '12', '17', 'rollout-a.jsonl');
  put(codex, rollout(root, 'a'));
  expect((await s.post('/system/profiles/delete', { id: MAIN, projects: 'main' })).status).toBe(400);
  expect((await s.post('/system/profiles/delete', { id: 'zzzzzz', projects: 'main' })).status).toBe(404);
  expect((await s.post('/system/profiles/delete', { id: work.id, projects: 'elsewhere' })).status).toBe(400);
  // a Codex conversation of the folder cannot move: the profile stays, nothing is touched
  const held = await s.post('/system/profiles/delete', { id: work.id, projects: 'main' });
  expect(held.status).toBe(409);
  expect(await held.json()).toEqual({ codexKept: 1 });
  expect(s.profiles.get(work.id)).not.toBeNull();
  expect(fs.existsSync(codex)).toBe(true);
  expect(s.signOuts).toEqual([]);
  expect(s.calls).toEqual([]);
  fs.writeFileSync(codex, rollout('/tmp/other', 'a')); // now another folder's: it goes to the trash with the profile
  const r = await s.post('/system/profiles/delete', { id: work.id, projects: 'main' });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ moved: { claude: 1, codex: 0 } });
  expect(fs.readFileSync(path.join(main.claude, 'projects', projectFolder(root), `${S1}.jsonl`), 'utf8')).toBe('transcript');
  expect(s.profiles.profileOf(root)).toBe(MAIN);
  expect(s.profiles.get(work.id)).toBeNull();
  expect(fs.existsSync(path.join(base, 'profiles', work.id))).toBe(false);
  expect(trashed('profiles', work.id)).toBe(true);
  expect(s.signOuts).toEqual([['claude', { CLAUDE_CONFIG_DIR: dirs.claude }], ['codex', { CODEX_HOME: dirs.codex }]]);
  expect(s.calls).toEqual([`stop ${root}`, `reopen ${root}`]);
  expect(s.profiles.foldersOf(work.id)).toEqual([]);
});

it('delete with main keeps the profile when a file of the folder cannot move, says what, and moves nothing', async () => {
  const s = await serve();
  const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
  s.profiles.assign(root, work.id);
  const from = path.join(profileDirs(work.id, base)!.claude, 'projects', projectFolder(root));
  put(path.join(from, `${S1}.jsonl`), 'transcript');
  put(path.join(from, 'memory', 'MEMORY.md'), 'work');
  put(path.join(main.claude, 'projects', projectFolder(root), 'memory', 'MEMORY.md'), 'personal');
  const r = await s.post('/system/profiles/delete', { id: work.id, projects: 'main' });
  expect(r.status).toBe(409);
  expect(await r.json()).toEqual({ kept: [path.join(from, 'memory', 'MEMORY.md')] });
  expect(fs.readFileSync(path.join(from, `${S1}.jsonl`), 'utf8')).toBe('transcript'); // the agent's own stays with it
  expect(fs.existsSync(path.join(main.claude, 'projects', projectFolder(root), `${S1}.jsonl`))).toBe(false);
  expect(fs.readFileSync(path.join(from, 'memory', 'MEMORY.md'), 'utf8')).toBe('work');
  expect(fs.readFileSync(path.join(main.claude, 'projects', projectFolder(root), 'memory', 'MEMORY.md'), 'utf8')).toBe('personal');
  expect(s.profiles.get(work.id)).not.toBeNull();
  expect(s.profiles.profileOf(root)).toBe(work.id);
  expect(fs.existsSync(path.join(base, 'trash'))).toBe(false);
  expect(s.signOuts).toEqual([]);
  expect(s.calls).toEqual([]); // no agent stopped
});

it('a move with a file the target already has moves nothing and says what', async () => {
  const s = await serve();
  const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
  const from = path.join(main.claude, 'projects', projectFolder(root));
  const to = path.join(profileDirs(work.id, base)!.claude, 'projects', projectFolder(root));
  put(path.join(from, `${S1}.jsonl`), 'transcript');
  put(path.join(from, 'memory', 'MEMORY.md'), 'personal');
  put(path.join(to, 'memory', 'MEMORY.md'), 'work');
  const r = await s.post('/system/profiles/move', { root, id: work.id });
  expect(r.status).toBe(409);
  expect(await r.json()).toEqual({ kept: [path.join(from, 'memory', 'MEMORY.md')] });
  expect(fs.readFileSync(path.join(from, `${S1}.jsonl`), 'utf8')).toBe('transcript');
  expect(fs.existsSync(path.join(to, `${S1}.jsonl`))).toBe(false);
  expect(fs.readFileSync(path.join(to, 'memory', 'MEMORY.md'), 'utf8')).toBe('work');
  expect(s.profiles.profileOf(root)).toBe(MAIN);
  expect(s.calls).toEqual([]);
});

it('delete with remove trashes the profile folder (under the trash of the test\'s state folder) and forgets the folders', async () => {
  const printed = quiet();
  const s = await serve({ signOut: async (p) => { if (p === 'codex') throw new Error('codex: not found'); } });
  const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
  s.profiles.assign(root, work.id);
  const dirs = profileDirs(work.id, base)!;
  put(path.join(dirs.claude, 'projects', projectFolder(root), `${S1}.jsonl`), 'transcript');
  put(path.join(dirs.claude, '.credentials.json'), 'secret');
  put(path.join(base, 'history', `${S1}.jsonl`), 'archive');
  put(path.join(base, 'comments', `${S1}.v2.json`), '{}');
  markSeen(S1, 1, base);
  recordRecent(base, root, 'claude');
  const icon = s.icons.put(work.id, PNG, 'image/png');
  const r = await s.post('/system/profiles/delete', { id: work.id, projects: 'remove' });
  expect(r.status).toBe(200); // the failed sign-out is reported, the delete goes on
  expect(s.profiles.get(work.id)).toBeNull();
  expect(usageForgotten).toContain(work.id);
  expect(fs.existsSync(path.join(base, 'profiles', work.id))).toBe(false);
  expect(trashed('profiles', path.join(work.id, 'claude', '.credentials.json'))).toBe(true);
  expect(trashed('history', `${S1}.jsonl`)).toBe(true);
  expect(trashed('comments', `${S1}.v2.json`)).toBe(true);
  expect(readSeen(base)[S1]).toBeUndefined();
  expect(readRecent(base).some((e) => e.root === root)).toBe(false);
  expect(s.icons.version(work.id)).toBeNull();
  expect(fs.existsSync(path.join(base, 'trash', 'profile-icons'))).toBe(true);
  expect(icon).toBeTruthy();
  // the person asked to forget its projects: no assignment to the gone profile is left, the folder is main's again
  expect(s.profiles.profileOf(root)).toBe(MAIN);
  expect(s.profiles.foldersOf(work.id)).toEqual([]);
  expect(s.calls).toEqual([`stop ${root}`]); // nothing to reopen: its sessions are in the trash
  expect(printed()).toEqual(['[/system/profiles/delete] codex: not found']);
});

it("delete with remove takes every record of the projects' sessions, and none of another session's", async () => {
  const s = await serve();
  const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
  s.profiles.assign(root, work.id);
  const dirs = profileDirs(work.id, base)!;
  const S2 = '22222222-2222-4222-8222-222222222222', C1 = '33333333-3333-4333-8333-333333333333';
  put(path.join(dirs.claude, 'projects', projectFolder(root), `${S1}.jsonl`), 'transcript');
  put(path.join(dirs.codex, 'sessions', 'rollout.jsonl'), rollout(root, C1));
  const codex = path.join(base, 'providers', 'codex');
  const files = [['history', '.jsonl'], ['comments', '.json'], ['comments', '.v2.json'], ['prompts', '.jsonl'], ['drafts', '.json'], ['compact-pending', '.json'], ['turns-open', '']] as const;
  const records = (dir: string, id: string) => files.map(([kind, ext]) => path.join(dir, kind, `${id}${ext}`));
  // S2 is a session of another project; under Codex's folder S1 is no session of this one
  for (const f of [...records(base, S1), ...records(base, S2), ...records(codex, C1), ...records(codex, S1)]) put(f, '{}');
  for (const [dir, id, folder] of [[base, S1, root], [base, S2, tmp], [codex, C1, root], [codex, S1, tmp]] as const) {
    markSeen(id, 1, dir);
    setArchived(id, true, dir);
    saveSession(dir, folder, id);
  }
  expect((await s.post('/system/profiles/delete', { id: work.id, projects: 'remove' })).status).toBe(200);
  const left = (dir: string, id: string, folder: string) => ({
    files: records(dir, id).filter((f) => fs.existsSync(f)).length,
    seen: readSeen(dir)[id],
    archived: readArchived(dir).has(id),
    last: lastSession(dir, folder) === id,
  });
  const gone = { files: 0, seen: undefined, archived: false, last: false }, whole = { files: files.length, seen: 1, archived: true, last: true };
  expect(left(base, S1, root)).toEqual(gone);
  expect(left(codex, C1, root)).toEqual(gone);
  expect(left(base, S2, tmp)).toEqual(whole);
  expect(left(codex, S1, tmp)).toEqual(whole);
  // moved, not erased
  for (const [kind, ext] of files) expect(trashed(kind, `${S1}${ext}`)).toBe(true);
  expect(fs.readdirSync(path.join(codex, 'trash')).sort()).toEqual([...new Set(files.map(([kind]) => kind))].sort());
});

it('delete with remove spares the records of a session whose copy (a /nb fork) lives on in another profile', async () => {
  const s = await serve();
  const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
  s.profiles.assign(root, work.id);
  const S2 = '22222222-2222-4222-8222-222222222222';
  for (const id of [S1, S2]) put(path.join(profileDirs(work.id, base)!.claude, 'projects', projectFolder(root), `${id}.jsonl`), 'transcript');
  put(path.join(main.claude, 'projects', projectFolder(root), `${S1}.jsonl`), 'transcript');
  for (const id of [S1, S2]) {
    put(path.join(base, 'drafts', `${id}.json`), '{}');
    setArchived(id, true, base);
  }
  expect((await s.post('/system/profiles/delete', { id: work.id, projects: 'remove' })).status).toBe(200);
  expect([S1, S2].map((id) => fs.existsSync(path.join(base, 'drafts', `${id}.json`)))).toEqual([true, false]);
  expect([S1, S2].map((id) => readArchived(base).has(id))).toEqual([true, false]);
});

it('delete with remove that fails part-way leaves the folders in the profile: their agents never come back under main', async () => {
  const s = await serve();
  const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
  s.profiles.assign(root, work.id);
  s.profiles.remove = () => { throw new Error('profiles.json cannot be read'); };
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const r = await s.post('/system/profiles/delete', { id: work.id, projects: 'remove' });
  expect(r.status).toBe(500);
  expect(s.profiles.profileOf(root)).toBe(work.id);
  expect(s.calls).toEqual([`stop ${root}`, `reopen ${root}`]);
});

it('a delete whose stop fails part-way brings back the agents it stopped', async () => {
  const other = path.join(tmp, 'other');
  const s = await serve({ stopFails: other });
  const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
  s.profiles.assign(root, work.id);
  s.profiles.assign(other, work.id);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const r = await s.post('/system/profiles/delete', { id: work.id, projects: 'remove' });
  expect(r.status).toBe(500);
  expect(s.profiles.get(work.id)).not.toBeNull();
  expect(s.calls).toEqual([`stop ${root}`, `reopen ${root}`]);
});

it.skipIf(process.platform === 'win32')('delete signs Claude out with the binary its sign-in runs, not a `claude` on PATH', async () => {
  const said = path.join(tmp, 'said');
  const script = (name: string) => {
    const f = path.join(tmp, name);
    fs.writeFileSync(f, `#!/bin/sh\necho "${name} $* $CLAUDE_CONFIG_DIR$CODEX_HOME" >> "${said}"\n`, { mode: 0o755 });
    return f;
  };
  bundled.path = script('bundled-claude');
  const codex = process.env.NOTA_BENE_CODEX;
  process.env.NOTA_BENE_CODEX = script('codex');
  try {
    const s = await serve({ cli: true });
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    const dirs = profileDirs(work.id, base)!;
    expect((await s.post('/system/profiles/delete', { id: work.id, projects: 'remove' })).status).toBe(200);
    expect(fs.readFileSync(said, 'utf8').trim().split('\n')).toEqual([`bundled-claude auth logout ${dirs.claude}`, `codex logout ${dirs.codex}`]);
  } finally {
    bundled.path = '';
    if (codex === undefined) delete process.env.NOTA_BENE_CODEX; else process.env.NOTA_BENE_CODEX = codex;
  }
});

it("a moved or copied session counts once: the target account's usage reads only what is written after", async () => {
  const S2 = '22222222-2222-4222-8222-222222222222';
  const work = new ProfileStore(base).create({ name: 'Work', colour: PALETTE[1] });
  const call = (id: string) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-17T10:00:00.000Z', cwd: '/work/app', message: { id, model: 'opus', usage: { input_tokens: 1, output_tokens: 2 } } }) + '\n';
  const from = path.join(main.claude, 'projects', projectFolder(root));
  put(path.join(from, `${S1}.jsonl`), call('m1'));
  put(path.join(from, S1, 'subagents', 'agent-a.jsonl'), call('m2'));
  put(path.join(from, `${S2}.jsonl`), call('m3'));
  const ids = async (store: UsageStore) => (await store.load()).flatMap((r) => (r.k === 'c' ? [r.id] : [])).sort();
  const personal = new UsageStore('claude', path.join(base, 'usage'));
  expect(await importUsage(personal, claudeSource(path.join(main.claude, 'projects')))).toBe(true);
  expect(copySession(root, MAIN, work.id, S2, { base, main })).toEqual([]);
  await moveSessions(root, MAIN, work.id, { base, main }, S1);
  const dirs = profileDirs(work.id, base)!;
  const to = path.join(dirs.claude, 'projects', projectFolder(root));
  fs.appendFileSync(path.join(to, `${S1}.jsonl`), call('m4'));
  fs.appendFileSync(path.join(to, `${S2}.jsonl`), call('m5'));
  const store = new UsageStore('claude', dirs.usage);
  expect(await importUsage(store, claudeSource(path.join(dirs.claude, 'projects')))).toBe(true);
  expect(await ids(store)).toEqual(['m4', 'm5']);
  // and back: what Work counted there is not Personal's
  await moveSessions(root, work.id, MAIN, { base, main }, S1);
  fs.appendFileSync(path.join(from, `${S1}.jsonl`), call('m6'));
  expect(await importUsage(personal, claudeSource(path.join(main.claude, 'projects')))).toBe(true);
  expect(await ids(new UsageStore('claude', path.join(base, 'usage')))).toEqual(['m1', 'm2', 'm3', 'm6']);
});

it('copySession copies the transcript, its subagent folder and its checkpoints, all or nothing; the source stays', () => {
  const S2 = '22222222-2222-4222-8222-222222222222';
  const work = new ProfileStore(base).create({ name: 'Work', colour: PALETTE[1] });
  const from = path.join(main.claude, 'projects', projectFolder(root));
  const w = profileDirs(work.id, base)!.claude;
  const to = path.join(w, 'projects', projectFolder(root));
  put(path.join(from, `${S1}.jsonl`), 'transcript');
  put(path.join(from, S1, 'subagents', 'agent-a.jsonl'), 'sub');
  put(path.join(main.claude, 'file-history', S1, 'a@v1'), 'before');
  put(path.join(main.claude, 'tasks', S1, '1.json'), '{}');
  put(path.join(from, `${S2}.jsonl`), 'other');
  put(path.join(main.claude, 'file-history', S2, 'b@v1'), 'other');
  expect(copySession(root, MAIN, work.id, S1, { base, main })).toEqual([]);
  expect(fs.readFileSync(path.join(to, `${S1}.jsonl`), 'utf8')).toBe('transcript');
  expect(fs.readFileSync(path.join(to, S1, 'subagents', 'agent-a.jsonl'), 'utf8')).toBe('sub');
  expect(fs.readFileSync(path.join(w, 'file-history', S1, 'a@v1'), 'utf8')).toBe('before');
  expect(fs.existsSync(path.join(w, 'tasks', S1, '1.json'))).toBe(true);
  expect([fs.existsSync(path.join(to, `${S2}.jsonl`)), fs.existsSync(path.join(w, 'file-history', S2))]).toEqual([false, false]);
  expect(fs.readFileSync(path.join(from, `${S1}.jsonl`), 'utf8')).toBe('transcript');
  expect(fs.existsSync(path.join(main.claude, 'file-history', S1, 'a@v1'))).toBe(true);
  // a later copy brings what the source has now over the older copy (a terminal went on with it)
  fs.appendFileSync(path.join(from, `${S1}.jsonl`), ' and more');
  put(path.join(main.claude, 'file-history', S1, 'a@v2'), 'after');
  expect(copySession(root, MAIN, work.id, S1, { base, main })).toEqual([]);
  expect(fs.readFileSync(path.join(to, `${S1}.jsonl`), 'utf8')).toBe('transcript and more');
  expect(fs.readFileSync(path.join(w, 'file-history', S1, 'a@v2'), 'utf8')).toBe('after');
  // a copy that went its own way is not overwritten: nothing is copied, and what is in the way comes back
  fs.writeFileSync(path.join(to, `${S1}.jsonl`), 'its own');
  fs.appendFileSync(path.join(from, S1, 'subagents', 'agent-a.jsonl'), ' and more');
  expect(copySession(root, MAIN, work.id, S1, { base, main })).toEqual([path.join(from, `${S1}.jsonl`)]);
  expect(fs.readFileSync(path.join(to, `${S1}.jsonl`), 'utf8')).toBe('its own');
  expect(fs.readFileSync(path.join(to, S1, 'subagents', 'agent-a.jsonl'), 'utf8')).toBe('sub');
});

it("moveSessions moves the sessions' checkpoints and tasks with them, another session's stay", async () => {
  const S2 = '22222222-2222-4222-8222-222222222222';
  const S3 = '33333333-3333-4333-8333-333333333333';
  const work = new ProfileStore(base).create({ name: 'Work', colour: PALETTE[1] });
  const from = path.join(main.claude, 'projects', projectFolder(root));
  const w = profileDirs(work.id, base)!.claude;
  for (const id of [S1, S2]) {
    put(path.join(from, `${id}.jsonl`), 'transcript');
    put(path.join(main.claude, 'file-history', id, 'a@v1'), id);
    put(path.join(main.claude, 'tasks', id, '1.json'), id);
  }
  put(path.join(main.claude, 'file-history', S3, 'a@v1'), 'another folder');
  await moveSessions(root, MAIN, work.id, { base, main }, S1);
  expect(fs.readFileSync(path.join(w, 'file-history', S1, 'a@v1'), 'utf8')).toBe(S1);
  expect(fs.readFileSync(path.join(w, 'tasks', S1, '1.json'), 'utf8')).toBe(S1);
  expect(fs.existsSync(path.join(main.claude, 'file-history', S1))).toBe(false);
  expect(fs.existsSync(path.join(w, 'file-history', S2))).toBe(false);
  await moveSessions(root, MAIN, work.id, { base, main });
  expect(fs.readFileSync(path.join(w, 'file-history', S2, 'a@v1'), 'utf8')).toBe(S2);
  expect(fs.readFileSync(path.join(w, 'tasks', S2, '1.json'), 'utf8')).toBe(S2);
  expect(fs.existsSync(path.join(main.claude, 'tasks', S2))).toBe(false);
  expect(fs.existsSync(path.join(main.claude, 'file-history', S3, 'a@v1'))).toBe(true);
  expect(fs.existsSync(path.join(w, 'file-history', S3))).toBe(false);
});

it('moveBlockers: a source folder on another volume than the target blocks the move', () => {
  const work = new ProfileStore(base).create({ name: 'Work', colour: PALETTE[1] });
  const from = path.join(main.claude, 'projects', projectFolder(root));
  put(path.join(from, `${S1}.jsonl`), 'transcript');
  expect(moveBlockers(root, MAIN, work.id, { base, main })).toEqual([]);
  const stat = fs.statSync;
  vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, o?: fs.StatSyncOptions) => {
    const st = stat(p, o)!;
    return p === from ? Object.assign(Object.create(Object.getPrototypeOf(st) as object) as fs.Stats, st, { dev: Number(st.dev) + 1 }) : st;
  }) as typeof fs.statSync);
  try {
    expect(moveBlockers(root, MAIN, work.id, { base, main })).toEqual([from]);
  } finally {
    vi.restoreAllMocks();
  }
});

it('a move marks for the target account only what moved, and the source account counts what it had not read yet', async () => {
  const work = new ProfileStore(base).create({ name: 'Work', colour: PALETTE[1] });
  const call = (id: string) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-17T10:00:00.000Z', cwd: '/work/app', message: { id, model: 'opus', usage: { input_tokens: 1, output_tokens: 2 } } }) + '\n';
  const from = path.join(main.claude, 'projects', projectFolder(root));
  const dirs = profileDirs(work.id, base)!;
  const to = path.join(dirs.claude, 'projects', projectFolder(root));
  put(path.join(from, `${S1}.jsonl`), call('m1')); // Personal never imported it
  put(path.join(from, S1, 'subagents', 'agent-a.jsonl'), call('m2'));
  put(path.join(to, S1), 'in the way'); // the subagent folder cannot land: a file has its name
  const moved = await moveSessions(root, MAIN, work.id, { base, main });
  expect(moved.kept).toEqual([path.join(from, S1)]);
  expect(Object.keys(new UsageStore('claude', dirs.usage).readMoved())).toEqual([path.join(to, `${S1}.jsonl`)]);
  const personal = new UsageStore('claude', path.join(base, 'usage'));
  expect((await personal.load()).flatMap((r) => (r.k === 'c' ? [r.id] : [])).sort()).toEqual(['m1', 'm2']);
});

it("a session that moves on leaves no mark in the account it left", async () => {
  const work = new ProfileStore(base).create({ name: 'Work', colour: PALETTE[1] });
  put(path.join(main.claude, 'projects', projectFolder(root), `${S1}.jsonl`), 'transcript\n');
  const dirs = profileDirs(work.id, base)!;
  await moveSessions(root, MAIN, work.id, { base, main });
  expect(Object.keys(new UsageStore('claude', dirs.usage).readMoved())).toHaveLength(1);
  await moveSessions(root, work.id, MAIN, { base, main });
  expect(new UsageStore('claude', dirs.usage).readMoved()).toEqual({});
  expect(Object.keys(new UsageStore('claude', path.join(base, 'usage')).readMoved())).toEqual([path.join(main.claude, 'projects', projectFolder(root), `${S1}.jsonl`)]);
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a copy that fails part-way marks only what it copied: a mark of a file not copied is what it was', () => {
  const work = new ProfileStore(base).create({ name: 'Work', colour: PALETTE[1] });
  const from = path.join(main.claude, 'projects', projectFolder(root));
  const to = path.join(profileDirs(work.id, base)!.claude, 'projects', projectFolder(root));
  const store = new UsageStore('claude', profileDirs(work.id, base)!.usage);
  const sub = (dir: string, n: string) => path.join(dir, S1, 'subagents', n);
  put(path.join(from, `${S1}.jsonl`), 'transcript');
  put(sub(from, 'agent-a.jsonl'), 'sub');
  expect(copySession(root, MAIN, work.id, S1, { base, main })).toEqual([]);
  // the terminal went on; the older copy of one file cannot be written, and a new one cannot be made
  fs.appendFileSync(path.join(from, `${S1}.jsonl`), ' and more');
  fs.appendFileSync(sub(from, 'agent-a.jsonl'), ' and more');
  put(sub(from, 'agent-b.jsonl'), 'new');
  fs.chmodSync(sub(to, 'agent-a.jsonl'), 0o400);
  fs.chmodSync(path.dirname(sub(to, 'agent-a.jsonl')), 0o500);
  try {
    expect(() => copySession(root, MAIN, work.id, S1, { base, main })).toThrow();
  } finally {
    fs.chmodSync(path.dirname(sub(to, 'agent-a.jsonl')), 0o700);
    fs.chmodSync(sub(to, 'agent-a.jsonl'), 0o600);
  }
  const marks = store.readMoved();
  expect(marks[sub(to, 'agent-a.jsonl')]).toBe('sub'.length);
  expect(marks[sub(to, 'agent-b.jsonl')]).toBeUndefined();
  expect(marks[path.join(to, `${S1}.jsonl`)]).toBe(fs.statSync(path.join(to, `${S1}.jsonl`)).size);
});

it('a hand-over of one session replaces an older copy of it in the target; a copy that went its own way stays and blocks', async () => {
  const work = new ProfileStore(base).create({ name: 'Work', colour: PALETTE[1] });
  const from = path.join(main.claude, 'projects', projectFolder(root));
  const w = profileDirs(work.id, base)!.claude;
  const to = path.join(w, 'projects', projectFolder(root));
  put(path.join(from, `${S1}.jsonl`), 'transcript');
  put(path.join(main.claude, 'tasks', S1, '1.json'), '{"done":false}');
  expect(copySession(root, MAIN, work.id, S1, { base, main })).toEqual([]);
  fs.appendFileSync(path.join(from, `${S1}.jsonl`), ' and more');
  fs.writeFileSync(path.join(main.claude, 'tasks', S1, '1.json'), '{"done":true}');
  expect(behind(root, S1, MAIN, work.id, { base, main })).toBe(true);
  expect(moveBlockers(root, MAIN, work.id, { base, main }, S1)).toEqual([]);
  expect((await moveSessions(root, MAIN, work.id, { base, main }, S1)).kept).toEqual([]);
  expect(fs.readFileSync(path.join(to, `${S1}.jsonl`), 'utf8')).toBe('transcript and more');
  expect(fs.readFileSync(path.join(w, 'tasks', S1, '1.json'), 'utf8')).toBe('{"done":true}');
  expect(fs.existsSync(path.join(from, `${S1}.jsonl`))).toBe(false);
  // the target's own went on: it is not behind, and a move of the source's is blocked
  put(path.join(from, `${S1}.jsonl`), 'transcript');
  fs.appendFileSync(path.join(to, `${S1}.jsonl`), ' here');
  expect(behind(root, S1, MAIN, work.id, { base, main })).toBe(false);
  expect(moveBlockers(root, MAIN, work.id, { base, main }, S1)).toEqual([path.join(from, `${S1}.jsonl`)]);
});
