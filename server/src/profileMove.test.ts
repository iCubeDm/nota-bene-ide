import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { projectFolder } from './agent/claude/times.ts';
import { EventHub } from './hub.ts';
import { moveSessions } from './profileMove.ts';
import { profileRoutes } from './profileRoutes.ts';
import { MAIN, PALETTE, ProfileStore, profileDirs } from './profiles.ts';
import { ProjectIconStore } from './projectIcon.ts';
import { readRecent, recordRecent } from './recent.ts';
import { markSeen, readSeen } from './seen.ts';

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

async function serve(o: { working?: (root: string) => boolean; signOut?: (p: 'claude' | 'codex', env: Record<string, string>) => Promise<void> } = {}) {
  const profiles = new ProfileStore(base);
  const icons = new ProjectIconStore({ dir: path.join(base, 'profile-icons'), plain: true });
  const hub = new EventHub();
  const calls: string[] = [];
  const signOuts: [string, Record<string, string>][] = [];
  const routes = profileRoutes({
    hub, profiles, icons, base, main,
    agents: {
      working: (r) => o.working?.(r) ?? false,
      stop: async (r) => { calls.push(`stop ${r}`); return async (again) => void (again && calls.push(`reopen ${r}`)); },
    },
    signOut: async (p, env) => { signOuts.push([p, env]); await o.signOut?.(p, env); },
  });
  const srv = http.createServer((req, res) => (routes[new URL(req.url!, 'http://x').pathname] ?? ((_q, r) => { r.writeHead(404); r.end(); }))(req, res));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise<void>((r) => srv.close(() => r())));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const post = (p: string, body: unknown) => fetch(`${url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { url, post, profiles, icons, calls, signOuts };
}

it('moveSessions moves a Claude transcript and its subagent folder, leaves none behind', () => {
  const work = new ProfileStore(base).create({ name: 'Work', colour: PALETTE[1] });
  const from = path.join(main.claude, 'projects', projectFolder(root));
  put(path.join(from, `${S1}.jsonl`), 'transcript');
  put(path.join(from, S1, 'subagents', 'agent-a.jsonl'), 'sub');
  put(path.join(main.claude, 'projects', projectFolder('/tmp/other'), 'o.jsonl')); // another folder's stays
  const moved = moveSessions(root, MAIN, work.id, { base, main });
  expect(moved).toMatchObject({ claude: 1, codex: 0 });
  const to = path.join(profileDirs(work.id, base)!.claude, 'projects', projectFolder(root));
  expect(fs.readFileSync(path.join(to, `${S1}.jsonl`), 'utf8')).toBe('transcript');
  expect(fs.readFileSync(path.join(to, S1, 'subagents', 'agent-a.jsonl'), 'utf8')).toBe('sub');
  expect(fs.existsSync(from)).toBe(false);
  expect(fs.existsSync(path.join(main.claude, 'projects', projectFolder('/tmp/other'), 'o.jsonl'))).toBe(true);
  // a same-named file in the target is never overwritten: the source stays and is reported
  put(path.join(from, `${S1}.jsonl`), 'again');
  const again = moveSessions(root, MAIN, work.id, { base, main });
  expect(again.claude).toBe(0);
  expect(again.kept).toEqual([path.join(from, `${S1}.jsonl`)]);
  expect(fs.readFileSync(path.join(to, `${S1}.jsonl`), 'utf8')).toBe('transcript');
});

it('leaves the Codex rollouts in place and counts only that folder\'s', () => {
  const work = new ProfileStore(base).create({ name: 'Work', colour: PALETTE[1] });
  const day = path.join('sessions', '2026', '12', '17');
  put(path.join(main.codex, day, 'rollout-a.jsonl'), rollout(root, 'a'));
  put(path.join(main.codex, day, 'rollout-b.jsonl'), rollout('/tmp/other', 'b'));
  const moved = moveSessions(root, MAIN, work.id, { base, main });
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
});
