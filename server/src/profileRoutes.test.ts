import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodexLogins as CodexGroup, LoginRow, OmpInventory } from '@nota-bene/shared';
import { OmpLogins } from './ompLogins.ts';
import { CodexLogins } from './codexLogins.ts';
import { EventHub } from './hub.ts';
import { NamedError } from './errors.ts';
import { copyMain, mainFolders } from './profileCopy.ts';
import { profileIconRoute, profileRoutes, trashStrayLogins } from './profileRoutes.ts';
import { claudeAuthEnv, MAIN, PALETTE, ProfileStore, profileDirs } from './profiles.ts';
import { ProjectIconStore } from './projectIcon.ts';
import { quiet } from './quiet.ts';

// the SDK's own `claude`, as sign-in finds it (a script here)
const bundled = vi.hoisted(() => ({ path: '' }));
vi.mock('./agent/claude/login.ts', async (orig) => ({ ...await orig<typeof import('./agent/claude/login.ts')>(), claudeBinary: () => bundled.path || null }));

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('body-a')]);

let base: string;
const closers: (() => Promise<void>)[] = [];
const signOuts: [string, Record<string, string>][] = [];
beforeEach(() => { base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-profroutes-'))); signOuts.length = 0; });
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  fs.rmSync(base, { recursive: true, force: true });
});

async function serve(copy?: (to: string) => string[], windowRoot = '/tmp/work') {
  const profiles = new ProfileStore(base);
  const icons = new ProjectIconStore({ dir: path.join(base, 'profile-icons'), plain: true });
  const hub = new EventHub();
  const signOut = async (p: 'claude' | 'codex', env: Record<string, string>) => void signOuts.push([p, env]);
  const routes = { ...profileRoutes({ profiles, icons, base, signOut, ...(copy ? { copyMain: copy } : {}) })(hub), ...profileIconRoute({ store: icons, profiles, root: () => windowRoot, hub }) };
  const srv = http.createServer((req, res) => (routes[new URL(req.url!, 'http://x').pathname] ?? ((_q, r) => { r.writeHead(404); r.end(); }))(req, res));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise<void>((r) => srv.close(() => r())));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const save = (body: unknown) => fetch(`${url}/system/profiles/save`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const list = async () => ((await (await fetch(`${url}/system/profiles`)).json()) as { profiles: { id: string; name: string; colour: string; icon?: string; folder: string | null; logins: LoginRow[] }[] }).profiles;
  const post = (p: string, body: unknown) => fetch(`${url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { url, save, list, post, profiles, icons };
}

it('create, rename and recolour round-trip through the list', async () => {
  const s = await serve();
  expect((await s.list()).map((p) => [p.id, p.folder])).toEqual([[MAIN, null]]);
  const made = (await (await s.save({ name: ' Work ', colour: PALETTE[1] })).json()) as { id: string; name: string };
  expect(made.name).toBe('Work');
  let list = await s.list();
  expect(list.map((p) => p.name)).toEqual(['Personal', 'Work']);
  expect(list[1]!.folder).toBe(profileDirs(made.id, base)!.claude);
  expect((await s.save({ id: made.id, name: 'Office', colour: PALETTE[2] })).status).toBe(200);
  expect((await s.save({ id: MAIN, name: 'Home', colour: PALETTE[3], copyMain: true })).status).toBe(200);
  list = await s.list();
  expect(list.map((p) => [p.name, p.colour])).toEqual([['Home', PALETTE[3]], ['Office', PALETTE[2]]]);
  expect(list[0]!.folder).toBeNull();
  expect((await s.save({ id: 'nope00', name: 'X', colour: PALETTE[0] })).status).toBe(404);
});

it("the list counts each profile's folders and names the Claude logins they run on", async () => {
  const s = await serve();
  const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
  s.profiles.addLogin(work.id, { id: 'l2', name: 'b@example.com' });
  const [a, b, c] = ['a', 'b', 'c'].map((f) => path.join(base, 'projects', f));
  for (const f of [a, b, c]) s.profiles.assign(f!, work.id);
  s.profiles.setPick(a!, 'l2');
  s.profiles.setPick(b!, 'l2');
  const rows = (await (await fetch(`${s.url}/system/profiles`)).json()) as { profiles: { folders: number; claudeInUse: string[] }[] };
  expect(rows.profiles.map((p) => [p.folders, [...p.claudeInUse].sort()])).toEqual([[0, []], [3, ['default', 'l2']]]);
});

it('an empty or duplicate name, or a colour outside the palette, is 400', async () => {
  const s = await serve();
  const made = (await (await s.save({ name: 'Work', colour: PALETTE[1] })).json()) as { id: string };
  expect((await s.save({ name: 'work', colour: PALETTE[1] })).status).toBe(400);
  expect((await s.save({ name: 'personal', colour: PALETTE[1] })).status).toBe(400);
  expect((await s.save({ name: '  ', colour: PALETTE[1] })).status).toBe(400);
  expect((await s.save({ name: 'Other', colour: '#123456' })).status).toBe(400);
  expect((await s.save({ id: made.id, name: 'Work', colour: PALETTE[4] })).status).toBe(200); // its own name is not taken
  expect((await s.list()).length).toBe(2);
});

it('copyMain: true on create copies for the new id only; an update ignores it', async () => {
  const calls: string[] = [];
  const s = await serve((to) => { calls.push(to); return []; });
  const made = (await (await s.save({ name: 'Work', colour: PALETTE[1], copyMain: true })).json()) as { id: string };
  await s.save({ id: made.id, name: 'Work2', colour: PALETTE[1], copyMain: true });
  await s.save({ name: 'Plain', colour: PALETTE[2] });
  expect(calls).toEqual([made.id]);
});

it('a copy of main answers what it left out', async () => {
  const s = await serve(() => ['/home/u/.claude/plugins/p/auth.json']);
  expect(await (await s.save({ name: 'Work', colour: PALETTE[1], copyMain: true })).json()).toMatchObject({ name: 'Work', skipped: ['/home/u/.claude/plugins/p/auth.json'] });
  expect(await (await s.save({ name: 'Plain', colour: PALETTE[2] })).json()).not.toHaveProperty('skipped');
});

it('a copy of main that fails refuses the create and leaves no profile: its partial folder goes to the trash', async () => {
  const printed = quiet();
  const s = await serve((to) => {
    fs.mkdirSync(profileDirs(to, base)!.claude, { recursive: true });
    fs.writeFileSync(path.join(profileDirs(to, base)!.claude, 'CLAUDE.md'), 'half');
    throw Object.assign(new Error('EACCES: skills'), { code: 'EACCES' });
  });
  const r = await s.save({ name: 'Work', colour: PALETTE[1], copyMain: true });
  expect(r.status).toBe(500);
  expect(await r.text()).toBe('copy failed');
  expect((await s.list()).map((p) => p.name)).toEqual(['Personal']);
  expect(fs.readdirSync(path.join(base, 'profiles'))).toEqual([]);
  const trash = path.join(base, 'trash', 'profiles');
  const [stamp] = fs.readdirSync(trash);
  const [id] = fs.readdirSync(path.join(trash, stamp!));
  expect(fs.readFileSync(path.join(trash, stamp!, id!, 'claude', 'CLAUDE.md'), 'utf8')).toBe('half');
  // the name is free again
  expect((await s.save({ name: 'Work', colour: PALETTE[1] })).status).toBe(200);
  expect(printed()).toEqual(['[/system/profiles/save] EACCES: skills']);
});

it('a body that is not an object, or a name over 64 characters, is 400', async () => {
  const s = await serve();
  for (const route of ['save', 'move', 'delete']) {
    const r = await fetch(`${s.url}/system/profiles/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'null' });
    expect(r.status).toBe(400);
  }
  expect((await s.save({ name: ` ${'n'.repeat(64)} `, colour: PALETTE[1] })).status).toBe(200);
  expect((await s.save({ name: 'm'.repeat(65), colour: PALETTE[1] })).status).toBe(400);
  expect((await s.list()).length).toBe(2);
});

it('an icon PUT shows as the profile version in the list; the picture is served, the window route too, and DELETE clears it', async () => {
  const s = await serve(undefined, base);
  const made = (await (await s.save({ name: 'Work', colour: PALETTE[1] })).json()) as { id: string };
  const put = await fetch(`${s.url}/system/profiles/icon?id=${made.id}`, { method: 'PUT', headers: { 'content-type': 'image/png' }, body: PNG });
  expect(put.status).toBe(200);
  const { icon } = (await put.json()) as { icon: string };
  expect((await s.list()).find((p) => p.id === made.id)!.icon).toBe(icon);
  expect(s.profiles.tagOf(base)).toMatchObject({ id: MAIN, icon: null });
  const got = await fetch(`${s.url}/system/profiles/icon?id=${made.id}&v=${icon}`);
  expect(got.status).toBe(200);
  expect(Buffer.from(await got.arrayBuffer())).toEqual(PNG);
  // the window route answers its folder's profile's picture: main has none, then the folder moves to Work
  expect((await fetch(`${s.url}/profile-icon`)).status).toBe(404);
  s.profiles.assign(base, made.id);
  expect((await fetch(`${s.url}/profile-icon`)).status).toBe(200);
  expect((await fetch(`${s.url}/profile-icon`, { method: 'DELETE' })).status).toBe(405);
  expect((await fetch(`${s.url}/system/profiles/icon?id=zzzzzz`)).status).toBe(404);
  expect((await fetch(`${s.url}/system/profiles/icon?id=${made.id}`, { method: 'DELETE' })).status).toBe(204);
  expect((await s.list()).find((p) => p.id === made.id)!.icon).toBeUndefined();
  expect((await fetch(`${s.url}/system/profiles/icon?id=${made.id}`)).status).toBe(404);
});

it('an SVG body is 415, with or without the declared type', async () => {
  const s = await serve();
  const made = (await (await s.save({ name: 'Work', colour: PALETTE[1] })).json()) as { id: string };
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
  expect((await fetch(`${s.url}/system/profiles/icon?id=${made.id}`, { method: 'PUT', headers: { 'content-type': 'image/svg+xml' }, body: svg })).status).toBe(415);
  expect((await fetch(`${s.url}/system/profiles/icon?id=${made.id}`, { method: 'PUT', headers: { 'content-type': 'image/png' }, body: svg })).status).toBe(415);
  expect((await s.list()).find((p) => p.id === made.id)!.icon).toBeUndefined();
});

it('copyMain copies skills and MCP, never credentials', () => {
  const from = { claude: path.join(base, 'main-claude'), claudeJson: path.join(base, 'main-claude.json'), codex: path.join(base, 'main-codex') };
  const put = (f: string, body = 'x') => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); };
  put(path.join(from.claude, 'settings.json'), '{"theme":"dark"}');
  put(path.join(from.claude, 'skills', 'one', 'SKILL.md'));
  put(path.join(from.claude, '.credentials.json'), 'secret');
  put(path.join(from.claude, 'projects', 'p', 's.jsonl'));
  put(from.claudeJson, JSON.stringify({ oauthAccount: { email: 'a@b.c' }, mcpServers: { files: { command: 'x' } } }));
  put(path.join(from.codex, 'config.toml'), 'model = "m"');
  put(path.join(from.codex, 'prompts', 'p.md'));
  put(path.join(from.codex, 'auth.json'), 'secret');
  put(path.join(from.codex, 'sessions', 's.jsonl'));
  const to = 'abc234';
  const dirs = profileDirs(to, base)!;
  copyMain(to, from, base);
  expect(fs.readFileSync(path.join(dirs.claude, 'settings.json'), 'utf8')).toBe('{"theme":"dark"}');
  expect(fs.existsSync(path.join(dirs.claude, 'skills', 'one', 'SKILL.md'))).toBe(true);
  expect(JSON.parse(fs.readFileSync(path.join(dirs.claude, '.claude.json'), 'utf8'))).toEqual({ mcpServers: { files: { command: 'x' } } });
  expect(fs.existsSync(path.join(dirs.codex, 'config.toml'))).toBe(true);
  expect(fs.existsSync(path.join(dirs.codex, 'prompts', 'p.md'))).toBe(true);
  for (const f of [path.join(dirs.claude, '.credentials.json'), path.join(dirs.claude, 'projects'), path.join(dirs.codex, 'auth.json'), path.join(dirs.codex, 'sessions')]) expect(fs.existsSync(f)).toBe(false);
  // a re-run never overwrites what the profile has changed since
  fs.writeFileSync(path.join(dirs.claude, 'settings.json'), 'mine');
  copyMain(to, from, base);
  expect(fs.readFileSync(path.join(dirs.claude, 'settings.json'), 'utf8')).toBe('mine');
  // nothing there to copy is no error
  expect(copyMain('def567', { claude: path.join(base, 'no1'), claudeJson: path.join(base, 'no2'), codex: path.join(base, 'no3') }, base)).toEqual([]);
  expect(() => copyMain(MAIN, from, base)).not.toThrow();
});

it.skipIf(process.platform === 'win32')("copyMain copies what main's links point to, never the link: the copy's skills are its own", () => {
  const from = { claude: path.join(base, 'main-claude'), claudeJson: path.join(base, 'main-claude.json'), codex: path.join(base, 'main-codex') };
  const shared = path.join(base, 'shared-skills');
  fs.mkdirSync(path.join(shared, 'one'), { recursive: true });
  fs.writeFileSync(path.join(shared, 'one', 'SKILL.md'), 'main');
  fs.symlinkSync(path.join(base, 'nowhere'), path.join(shared, 'dangling'));
  fs.symlinkSync(shared, path.join(shared, 'loop')); // a link back to the folder it is in
  fs.mkdirSync(from.claude, { recursive: true });
  fs.symlinkSync(shared, path.join(from.claude, 'skills'));
  fs.symlinkSync(path.join(shared, 'one', 'SKILL.md'), path.join(from.claude, 'CLAUDE.md'));
  const dirs = profileDirs('abc234', base)!;
  expect(copyMain('abc234', from, base)).toEqual([path.join(from.claude, 'skills', 'dangling')]); // the loop's files are copied
  const skills = path.join(dirs.claude, 'skills');
  expect(fs.lstatSync(skills).isDirectory()).toBe(true);
  expect(fs.lstatSync(path.join(dirs.claude, 'CLAUDE.md')).isFile()).toBe(true);
  fs.writeFileSync(path.join(skills, 'one', 'SKILL.md'), 'work');
  expect(fs.readFileSync(path.join(shared, 'one', 'SKILL.md'), 'utf8')).toBe('main');
  expect(fs.readdirSync(skills)).toEqual(['one']); // the dangling link and the loop are skipped
});

it.skipIf(process.platform === 'win32')("copyMain never follows a link into main's own folders, and never copies a sign-in file at any depth", () => {
  const from = { claude: path.join(base, 'main-claude'), claudeJson: path.join(base, 'main-claude.json'), codex: path.join(base, 'main-codex') };
  const put = (f: string, body = 'x') => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); };
  put(path.join(from.claude, '.credentials.json'), 'secret');
  put(path.join(from.claude, 'projects', 'p', 's.jsonl'));
  put(path.join(from.codex, 'auth.json'), 'secret');
  put(path.join(from.claude, 'skills', 'one', 'SKILL.md'));
  put(path.join(from.claude, 'skills', 'one', '.credentials.json'), 'secret');
  put(path.join(from.claude, 'plugins', 'p', 'auth.json'), 'secret');
  fs.symlinkSync(from.claude, path.join(from.claude, 'skills', 'all-of-claude'));
  fs.symlinkSync(path.join(from.claude, 'projects'), path.join(from.claude, 'agents'));
  fs.symlinkSync(from.codex, path.join(from.claude, 'commands'));
  fs.symlinkSync(base, path.join(from.claude, 'skills', 'above')); // a folder main's folders are in
  const dirs = profileDirs('abc234', base)!;
  expect(copyMain('abc234', from, base).sort()).toEqual([
    path.join(from.claude, 'skills', 'all-of-claude'), path.join(from.claude, 'skills', 'above'), path.join(from.claude, 'skills', 'one', '.credentials.json'),
    path.join(from.claude, 'agents'), path.join(from.claude, 'commands'), path.join(from.claude, 'plugins', 'p', 'auth.json'),
  ].sort()); // what is not walked (main's own sign-in at its top) is not reported
  expect(fs.readdirSync(path.join(dirs.claude, 'skills'))).toEqual(['one']);
  expect(fs.readdirSync(path.join(dirs.claude, 'skills', 'one'))).toEqual(['SKILL.md']);
  expect(fs.readdirSync(path.join(dirs.claude, 'plugins', 'p'))).toEqual([]);
  for (const n of ['agents', 'commands', '.credentials.json']) expect(fs.existsSync(path.join(dirs.claude, n))).toBe(false);
});

it("copyMain leaves out main's credentials kept in its settings: the copy signs in on its own", () => {
  const from = { claude: path.join(base, 'main-claude'), claudeJson: path.join(base, 'main-claude.json'), codex: path.join(base, 'main-codex') };
  const put = (f: string, body: string) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); };
  put(path.join(from.claude, 'settings.json'), JSON.stringify({
    theme: 'dark', apiKeyHelper: '/bin/key', awsAuthRefresh: 'aws sso login', awsCredentialExport: '/bin/aws-creds',
    env: { ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 't', CLAUDE_CODE_OAUTH_TOKEN: 'o', AWS_BEARER_TOKEN_BEDROCK: 'b', DISABLE_TELEMETRY: '1' },
  }));
  put(path.join(from.codex, 'config.toml'), 'model = "m"\n\n[model_providers.gw]\nbase_url = "https://gw.example"\nexperimental_bearer_token = "t"\nenv_key = "GW_KEY"\n');
  const dirs = profileDirs('abc234', base)!;
  copyMain('abc234', from, base);
  expect(JSON.parse(fs.readFileSync(path.join(dirs.claude, 'settings.json'), 'utf8'))).toEqual({ theme: 'dark', env: { DISABLE_TELEMETRY: '1' } });
  expect(fs.readFileSync(path.join(dirs.codex, 'config.toml'), 'utf8')).toBe('model = "m"\n\n[model_providers.gw]\nbase_url = "https://gw.example"\nenv_key = "GW_KEY"\n');
  // a settings file that cannot be read cannot be checked: it stays out
  put(path.join(from.claude, 'settings.json'), '{ "apiKeyHelper": ');
  copyMain('def567', from, base);
  expect(fs.existsSync(path.join(profileDirs('def567', base)!.claude, 'settings.json'))).toBe(false);
});

describe.skipIf(process.platform === 'win32')('a profile\'s Claude logins in Settings', () => {
  // `claude auth login` as the CLI does it without a terminal, then `auth status`: both keep the account in the global config,
  // `<CLAUDE_CONFIG_DIR or home>/.claude.json`, as the CLI does (a folder of the test's stands in for the home)
  const fake = (home: string) => `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2).join(' ');
const config = path.join(process.env.CLAUDE_CONFIG_DIR || ${JSON.stringify(home)}, '.claude.json');
if (args === 'auth status --json') {
  let a = null;
  try { a = JSON.parse(fs.readFileSync(config, 'utf8')).oauthAccount; } catch {}
  process.stdout.write(JSON.stringify(a ? { loggedIn: true, apiProvider: 'firstParty', email: a.emailAddress, orgName: a.organizationName, subscriptionType: 'team' } : { loggedIn: false, apiProvider: 'firstParty' }));
  process.exit(a ? 0 : 1);
} else if (args === 'auth login') {
  process.stdout.write("If the browser didn't open, visit:\\nhttps://claude.ai/oauth/authorize?abc\\nPaste code here if prompted > ");
  const signIn = () => {
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, JSON.stringify({ oauthAccount: { emailAddress: 'b@x', organizationName: 'Org' } }));
    process.exit(0);
  };
  if (process.env.FAKE_CALLBACK) setTimeout(signIn, 50); // approved in this computer's browser
  let input = '';
  process.stdin.on('data', (d) => {
    input += d;
    if (!input.includes('\\n')) return;
    if (input.trim() === 'good#s') signIn();
    process.stderr.write("Couldn't log in: That code wasn't accepted.\\n");
    process.exit(1);
  });
} else process.exit(2);
`;
  const home = () => path.join(base, 'home');
  beforeEach(() => {
    bundled.path = path.join(base, 'claude');
    fs.writeFileSync(bundled.path, fake(home()), { mode: 0o755 });
  });
  afterEach(() => { bundled.path = ''; delete process.env.FAKE_CALLBACK; });
  const trashed = (rel: string) => {
    const dir = path.join(base, 'trash', 'logins');
    return fs.existsSync(dir) && fs.readdirSync(dir).some((stamp) => fs.existsSync(path.join(dir, stamp, rel)));
  };

  it('add then code records the login by its identity', async () => {
    const s = await serve();
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    expect((await s.list())[1]!.logins).toEqual([{ id: 'default', name: '' }]);
    const added = await s.post('/system/profiles/logins/add', { id: work.id });
    expect(added.status).toBe(200);
    const { login, url } = (await added.json()) as { login: string; url: string };
    expect(url).toBe('https://claude.ai/oauth/authorize?abc');
    expect((await s.list())[1]!.logins.map((l) => l.id)).toEqual(['default']); // recorded only once signed in
    const code = await s.post('/system/profiles/logins/code', { id: work.id, login, code: 'good#s' });
    expect(code.status).toBe(200);
    expect(await code.json()).toEqual({ login: { id: login, name: 'b@x', org: 'Org', plan: 'team' } });
    expect((await s.list())[1]!.logins.at(-1)).toEqual({ id: login, name: 'b@x', org: 'Org', plan: 'team' });
  });

  it("an added login's sign-in and name keep to its own folder: neither the profile's account record nor the person's is rewritten", async () => {
    const s = await serve();
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    for (const id of [MAIN, work.id]) {
      const { login } = (await (await s.post('/system/profiles/logins/add', { id })).json()) as { login: string };
      expect((await s.post('/system/profiles/logins/code', { id, login, code: 'good#s' })).status).toBe(200);
      expect(s.profiles.logins(id).at(-1)).toEqual({ id: login, name: 'b@x', org: 'Org', plan: 'team' });
      expect(fs.existsSync(path.join(base, 'logins', id, login, '.claude.json'))).toBe(true);
    }
    expect(fs.existsSync(path.join(home(), '.claude.json'))).toBe(false);
    expect(fs.existsSync(path.join(profileDirs(work.id, base)!.claude, '.claude.json'))).toBe(false);
  });

  it('a sign-in approved in this browser ends there: no code is waited for any more', async () => {
    const s = await serve();
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    process.env.FAKE_CALLBACK = '1';
    const { login } = (await (await s.post('/system/profiles/logins/add', { id: work.id })).json()) as { login: string };
    await expect.poll(() => s.profiles.logins(work.id).map((l) => l.id)).toEqual(['default', login]);
    expect((await s.post('/system/profiles/logins/code', { id: work.id, login, code: 'good#s' })).status).toBe(404);
  });

  it('a second login of an account the profile has is refused: signed out, its folder in the trash', async () => {
    const s = await serve();
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    s.profiles.addLogin(work.id, { id: 'l2', name: 'b@x', org: 'Org' });
    const { login } = (await (await s.post('/system/profiles/logins/add', { id: work.id })).json()) as { login: string };
    const dir = path.join(base, 'logins', work.id, login);
    const code = await s.post('/system/profiles/logins/code', { id: work.id, login, code: 'good#s' });
    expect(code.status).toBe(409);
    expect(await code.json()).toEqual({ where: 'login-duplicate', error: 'b@x' });
    expect(signOuts).toEqual([['claude', { CLAUDE_CONFIG_DIR: dir, CLAUDE_SECURESTORAGE_CONFIG_DIR: dir }]]);
    expect(s.profiles.logins(work.id).map((l) => l.id)).toEqual(['default', 'l2']);
    expect(fs.existsSync(dir)).toBe(false);
    expect(trashed(path.join(work.id, login, '.claude.json'))).toBe(true);
  });

  it('deleting a profile ends its sign-in under way first', async () => {
    const s = await serve();
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    const { login } = (await (await s.post('/system/profiles/logins/add', { id: work.id })).json()) as { login: string };
    expect((await s.post('/system/profiles/delete', { id: work.id, projects: 'remove' })).status).toBe(200);
    expect((await s.post('/system/profiles/logins/code', { id: work.id, login, code: 'good#s' })).status).toBe(404);
    expect(fs.existsSync(path.join(base, 'logins', work.id))).toBe(false);
  });

  it('login folders no profile records, older than a sign-in can wait, go to the trash', async () => {
    const profiles = new ProfileStore(base);
    const work = profiles.create({ name: 'Work', colour: PALETTE[1] });
    profiles.addLogin(work.id, { id: 'l2', name: 'b@x' });
    profiles.addLogin(work.id, { id: 'c2', name: 'b@example.com' }, 'codex');
    const old = new Date(Date.now() - 11 * 60_000);
    const codex = (id: string) => path.join('codex', id);
    for (const rel of [[work.id, 'l2'], [work.id, 'x'], [work.id, 'y'], ['gone', 'z'], [work.id, codex('default')], [work.id, codex('c2')], [work.id, codex('cx')]]) {
      const dir = path.join(base, 'logins', ...rel);
      fs.mkdirSync(dir, { recursive: true });
      if (rel[1] !== 'y') fs.utimesSync(dir, old, old); // y: a sign-in still under way
    }
    fs.utimesSync(path.join(base, 'logins', work.id, 'codex'), old, old);
    expect(trashStrayLogins(profiles, base)).toEqual([]);
    expect(fs.readdirSync(path.join(base, 'logins', work.id)).sort()).toEqual(['codex', 'l2', 'y']);
    expect(fs.readdirSync(path.join(base, 'logins', work.id, 'codex')).sort()).toEqual(['c2', 'default']);
    expect([trashed(path.join(work.id, 'x')), trashed(path.join('gone', 'z')), trashed(path.join(work.id, codex('cx')))]).toEqual([true, true, true]);
  });

  it('cancel ends a Claude sign-in under way: its code is no longer taken', async () => {
    const s = await serve();
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    const { login } = (await (await s.post('/system/profiles/logins/add', { id: work.id })).json()) as { login: string };
    expect((await s.post('/system/profiles/cancel', { id: work.id })).status).toBe(200);
    expect((await s.post('/system/profiles/logins/code', { id: work.id, login, code: 'good#s' })).status).toBe(404);
    expect(s.profiles.logins(work.id).map((l) => l.id)).toEqual(['default']);
  });

  it('a bad code leaves no login', async () => {
    const s = await serve();
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    const { login } = (await (await s.post('/system/profiles/logins/add', { id: work.id })).json()) as { login: string };
    const code = await s.post('/system/profiles/logins/code', { id: work.id, login, code: 'bad#s' });
    expect(code.status).toBe(503);
    expect(await code.json()).toEqual({ error: "Couldn't log in: That code wasn't accepted." });
    expect(s.profiles.logins(work.id)).toEqual([{ id: 'default', name: '' }]);
    expect((await s.post('/system/profiles/logins/code', { id: work.id, login, code: 'good#s' })).status).toBe(404); // that sign-in is over
  });

  it("remove signs out with that login's storage and trashes its folder", async () => {
    const s = await serve();
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    s.profiles.addLogin(work.id, { id: 'l2', name: 'b@x' });
    const env = claudeAuthEnv(work.id, 'l2', base);
    fs.writeFileSync(path.join(env.CLAUDE_SECURESTORAGE_CONFIG_DIR!, '.credentials.json'), 'secret');
    expect((await s.post('/system/profiles/logins/remove', { id: work.id, login: 'l2' })).status).toBe(200);
    expect(signOuts).toEqual([['claude', env]]);
    expect(fs.existsSync(env.CLAUDE_SECURESTORAGE_CONFIG_DIR!)).toBe(false);
    expect(trashed(path.join(work.id, 'l2', '.credentials.json'))).toBe(true);
    expect(s.profiles.logins(work.id)).toEqual([{ id: 'default', name: '' }]);
    expect((await s.post('/system/profiles/logins/remove', { id: work.id, login: 'l2' })).status).toBe(404);
  });

  it("removing default signs out the profile's own storage and keeps the row unnamed", async () => {
    const s = await serve();
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    s.profiles.addLogin(work.id, { id: 'default', name: 'a@x' });
    expect((await s.post('/system/profiles/logins/remove', { id: work.id, login: 'default' })).status).toBe(200);
    expect(signOuts).toEqual([['claude', { CLAUDE_CONFIG_DIR: profileDirs(work.id, base)!.claude }]]);
    expect(s.profiles.logins(work.id)).toEqual([{ id: 'default', name: '', signedOut: true }]);
    expect(fs.existsSync(path.join(base, 'trash'))).toBe(false);
    // main's own login is the person's: Settings never signs it out
    expect((await s.post('/system/profiles/logins/remove', { id: MAIN, login: 'default' })).status).toBe(400);
    expect(signOuts).toHaveLength(1);
  });

  it('deleting a profile signs out its extra logins too', async () => {
    const s = await serve();
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    s.profiles.addLogin(work.id, { id: 'l2', name: 'b@x' });
    s.profiles.addLogin(work.id, { id: 'l3', name: 'c@x' });
    expect((await s.post('/system/profiles/delete', { id: work.id, projects: 'remove' })).status).toBe(200);
    const dirs = profileDirs(work.id, base)!;
    const login = (l: string) => ({ CLAUDE_CONFIG_DIR: path.join(base, 'logins', work.id, l), CLAUDE_SECURESTORAGE_CONFIG_DIR: path.join(base, 'logins', work.id, l) });
    expect(signOuts).toEqual([['claude', { CLAUDE_CONFIG_DIR: dirs.claude }], ['claude', login('l2')], ['claude', login('l3')], ['codex', { CODEX_HOME: dirs.codex }]]);
    expect(fs.existsSync(path.join(base, 'logins', work.id))).toBe(false);
    expect(trashed(path.join(work.id, 'l2'))).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')("a profile's ChatGPT accounts in Settings", () => {
  const fixture = path.join(import.meta.dirname, '..', 'test', 'fixtures', 'codex-login.mjs');
  const env = { ...process.env };
  afterEach(() => { for (const k of ['FAKE_CODEX_LOGIN', 'FAKE_CODEX_EMAIL', 'FAKE_CODEX_LOG']) if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; });

  async function serveCodex(installed = true) {
    const profiles = new ProfileStore(base);
    const icons = new ProjectIconStore({ dir: path.join(base, 'profile-icons'), plain: true });
    const hub = new EventHub();
    const errors: string[] = [];
    hub.tap((ev) => { if (ev.kind === 'server-error') errors.push(`${ev.where}: ${ev.message}`); });
    const home = (id: string) => path.join(base, 'homes', id);
    const codex = new CodexLogins({ store: profiles, base, home, command: process.execPath, args: [fixture], installed: async () => installed });
    const busy = new Set<string>();
    // a stop that waits for `gate.hold`: a change held mid-way, the queue behind it
    const gate: { hold: Promise<void> | null } = { hold: null };
    // the profile's Codex agents: each stop ends late, its process writing refreshed tokens back to auth.json as it exits
    const restarts: string[] = [];
    const agents = {
      working: () => false, stop: async () => async () => {},
      profileWorking: (id: string, provider: string) => busy.has(`${id}/${provider}`),
      // as the server's: a busy agent refuses the stop, which ends once their processes have written their last
      profileChange: async <T,>(id: string, provider: string, change: (stop: () => Promise<void>) => T | Promise<T>): Promise<T> => {
        let stopped = false;
        const stop = async () => {
          if (busy.has(`${id}/${provider}`)) throw new NamedError('busy', '');
          await gate.hold;
          restarts.push(`stop ${id}/${provider}`);
          stopped = true;
          await new Promise((r) => setTimeout(r, 40));
          const live = path.join(home(id), 'auth.json');
          if (fs.existsSync(live)) fs.writeFileSync(live, JSON.stringify({ email: `${(JSON.parse(fs.readFileSync(live, 'utf8')) as { email: string }).email}-refreshed` }));
        };
        try { return await change(stop); } finally { if (stopped) restarts.push(`start ${id}/${provider}`); }
      },
    };
    const signOut = async (p: 'claude' | 'codex', e: Record<string, string>) => void signOuts.push([p, e]);
    const routes = profileRoutes({ profiles, icons, base, signOut, codex, agents })(hub);
    const srv = http.createServer((req, res) => (routes[new URL(req.url!, 'http://x').pathname] ?? ((_q, r) => { r.writeHead(404); r.end(); }))(req, res));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    closers.push(() => new Promise<void>((r) => srv.close(() => r())));
    const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    const post = (p: string, body: unknown) => fetch(`${url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const list = async () => ((await (await fetch(`${url}/system/profiles`)).json()) as { profiles: { id: string; codex: CodexGroup | null; codexLogins?: unknown; codexPick?: unknown }[] }).profiles;
    const put = (file: string, email: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ email })); };
    const copy = (id: string, login: string) => path.join(base, 'logins', id, 'codex', login, 'auth.json');
    return { profiles, post, list, put, copy, home, busy, restarts, errors, gate };
  }

  it('the list shows each profile\'s ChatGPT accounts, or none without Codex', async () => {
    let s = await serveCodex();
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    s.profiles.addLogin(work.id, { id: 'c2', name: 'b@example.com' }, 'codex');
    s.profiles.setCodexPick(work.id, 'c2');
    const rows = await s.list();
    // default was never signed in: no account
    expect(rows[1]!.codex).toEqual({ current: 'c2', logins: [{ id: 'c2', name: 'b@example.com' }], canAdd: true });
    expect(rows[1]).not.toHaveProperty('codexLogins');
    expect(rows[1]).not.toHaveProperty('codexPick');
    s = await serveCodex(false);
    expect((await s.list()).map((p) => p.codex)).toEqual([null, null]);
  });

  it('+ Add answers the link and records the account once signed in; the first of a profile signed in to none is switched to', async () => {
    const s = await serveCodex();
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    process.env.FAKE_CODEX_EMAIL = 'new@example.com';
    const r = await s.post('/system/profiles/codex/add', { id: work.id });
    expect(r.status).toBe(200);
    const { login, url } = (await r.json()) as { login: string; url: string };
    expect(url).toBe('https://auth.example.com/oauth');
    await expect.poll(async () => (await s.list())[1]!.codex!.current).toBe(login);
    expect((await s.list())[1]!.codex!.logins.map((l) => l.id)).toEqual([login]);
    expect(fs.readFileSync(path.join(s.home(work.id), 'auth.json'), 'utf8')).toBe('{"email":"new@example.com"}');
    expect(s.restarts).toEqual([`stop ${work.id}/codex`, `start ${work.id}/codex`]);
    // signed in now: the next one is recorded, not switched to
    process.env.FAKE_CODEX_EMAIL = 'next@example.com';
    const next = (await (await s.post('/system/profiles/codex/add', { id: work.id })).json()) as { login: string };
    await expect.poll(async () => (await s.list())[1]!.codex!.logins.map((l) => l.id)).toEqual([login, next.login]);
    expect((await s.list())[1]!.codex!.current).toBe(login);
    expect(s.errors).toEqual([]);
    expect((await s.post('/system/profiles/codex/add', { id: 'nope00' })).status).toBe(404);
  });

  it('a first account queued behind a switch is not switched to once that switch signed the profile in', async () => {
    const s = await serveCodex();
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    s.profiles.addLogin(work.id, { id: 'c2', name: 'b@example.com' }, 'codex');
    s.put(s.copy(work.id, 'c2'), 'b@example.com');
    const release = Promise.withResolvers<void>();
    s.gate.hold = release.promise;
    const use = s.post('/system/profiles/codex/use', { id: work.id, login: 'c2' });
    const { login } = (await (await s.post('/system/profiles/codex/add', { id: work.id })).json()) as { login: string };
    await expect.poll(() => s.profiles.logins(work.id, 'codex').some((l) => l.id === login)).toBe(true);
    await new Promise((r) => setTimeout(r, 300)); // its end is queued behind the held switch
    release.resolve();
    expect((await use).status).toBe(200);
    await new Promise((r) => setTimeout(r, 300));
    expect(s.profiles.codexPick(work.id)).toBe('c2');
    expect(s.restarts).toEqual([`stop ${work.id}/codex`, `start ${work.id}/codex`]);
    expect(s.errors).toEqual([]);
  });

  it('cancel ends a ChatGPT sign-in under way: its folder goes, and nothing is added', async () => {
    const s = await serveCodex();
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    process.env.FAKE_CODEX_LOGIN = 'wait';
    const { login } = (await (await s.post('/system/profiles/codex/add', { id: work.id })).json()) as { login: string };
    expect(fs.existsSync(path.dirname(s.copy(work.id, login)))).toBe(true);
    expect((await s.post('/system/profiles/cancel', { id: MAIN })).status).toBe(200); // another profile's: nothing ends
    expect(fs.existsSync(path.dirname(s.copy(work.id, login)))).toBe(true);
    expect((await s.post('/system/profiles/cancel', { id: work.id })).status).toBe(200);
    await expect.poll(() => fs.existsSync(path.dirname(s.copy(work.id, login)))).toBe(false);
    expect(s.profiles.logins(work.id, 'codex').map((l) => l.id)).toEqual(['default']);
  });

  it('the first account is left unpicked while a Codex agent of the profile works: the refusal is logged', async () => {
    const s = await serveCodex();
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    s.busy.add(`${work.id}/codex`);
    const printed = quiet();
    const { login } = (await (await s.post('/system/profiles/codex/add', { id: work.id })).json()) as { login: string };
    await expect.poll(() => s.errors.length).toBe(1);
    expect(s.errors[0]).toMatch(/^\/system\/profiles\/codex\/add: .*busy/);
    expect(printed()).toHaveLength(1);
    const codex = (await s.list())[1]!.codex!;
    expect([codex.current, codex.logins.map((l) => l.id)]).toEqual(['default', [login]]);
    expect(fs.existsSync(path.join(s.home(work.id), 'auth.json'))).toBe(false);
  });

  it('a Codex that keeps its sign-in in the keychain refuses + Add and a switch', async () => {
    const s = await serveCodex();
    fs.mkdirSync(s.home(MAIN), { recursive: true });
    fs.writeFileSync(path.join(s.home(MAIN), 'config.toml'), 'cli_auth_credentials_store = "keyring"\n');
    const r = await s.post('/system/profiles/codex/add', { id: MAIN });
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ where: 'codex-keyring', error: '' });
    expect((await s.list())[0]!.codex!.canAdd).toBe(false);
  });

  it("a switch is refused while a Codex agent of the profile works; idle, they stop first, the swap waits for their processes' last writes, then they start again", async () => {
    const s = await serveCodex();
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    s.put(path.join(s.home(work.id), 'auth.json'), 'a@example.com');
    s.profiles.addLogin(work.id, { id: 'c2', name: 'b@example.com' }, 'codex');
    s.put(s.copy(work.id, 'c2'), 'b@example.com');
    s.busy.add(`${work.id}/codex`);
    const refused = await s.post('/system/profiles/codex/use', { id: work.id, login: 'c2' });
    expect([refused.status, await refused.json()]).toEqual([409, { where: 'busy', error: '' }]);
    expect(s.profiles.codexPick(work.id)).toBe('default');
    expect(s.restarts).toEqual([]);
    s.busy.clear();
    const r = await s.post('/system/profiles/codex/use', { id: work.id, login: 'c2' });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ current: 'c2' });
    expect(fs.readFileSync(path.join(s.home(work.id), 'auth.json'), 'utf8')).toBe('{"email":"b@example.com"}');
    expect(fs.readFileSync(s.copy(work.id, 'default'), 'utf8')).toBe('{"email":"a@example.com-refreshed"}');
    expect(s.restarts).toEqual([`stop ${work.id}/codex`, `start ${work.id}/codex`]);
    expect((await s.post('/system/profiles/codex/use', { id: work.id, login: 'nope' })).status).toBe(404);
    // a login with no saved sign-in is refused before anything stops
    s.profiles.addLogin(work.id, { id: 'c3', name: 'c@example.com' }, 'codex');
    s.restarts.length = 0;
    const none = await s.post('/system/profiles/codex/use', { id: work.id, login: 'c3' });
    expect([none.status, await none.json()]).toEqual([409, { where: 'codex-signed-out', error: 'c3' }]);
    expect(s.restarts).toEqual([]);
    // a swap that fails after the stop brings them back all the same, on the file it left, which the pick still names; its
    // reason stays in the server's log
    s.put(s.copy(work.id, 'c3'), 'c@example.com');
    const printed = quiet();
    fs.chmodSync(s.home(work.id), 0o500);
    const failed = await s.post('/system/profiles/codex/use', { id: work.id, login: 'c3' }).finally(() => fs.chmodSync(s.home(work.id), 0o700));
    expect([failed.status, await failed.json()]).toEqual([503, { error: '' }]);
    expect(printed().join()).toMatch(/EACCES/);
    expect(s.restarts).toEqual([`stop ${work.id}/codex`, `start ${work.id}/codex`]);
    expect(s.profiles.codexPick(work.id)).toBe('c2');
    expect(fs.readFileSync(path.join(s.home(work.id), 'auth.json'), 'utf8')).toBe('{"email":"b@example.com-refreshed"}');
  });

  it("remove signs an account out and forgets it; the active one only once its agents have stopped, which then start signed out; Personal's own stays", async () => {
    const s = await serveCodex();
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    process.env.FAKE_CODEX_LOG = path.join(base, 'codex.log');
    s.put(path.join(s.home(work.id), 'auth.json'), 'a@example.com');
    s.profiles.addLogin(work.id, { id: 'c2', name: 'b@example.com' }, 'codex');
    s.put(s.copy(work.id, 'c2'), 'b@example.com');
    expect((await s.post('/system/profiles/codex/remove', { id: work.id, login: 'c2' })).status).toBe(200);
    expect(s.restarts).toEqual([]);
    expect(s.profiles.logins(work.id, 'codex').map((l) => l.id)).toEqual(['default']);
    s.busy.add(`${work.id}/codex`);
    const refused = await s.post('/system/profiles/codex/remove', { id: work.id, login: 'default' });
    expect([refused.status, await refused.json()]).toEqual([409, { where: 'busy', error: '' }]);
    s.busy.clear();
    expect((await s.post('/system/profiles/codex/remove', { id: work.id, login: 'default' })).status).toBe(200);
    expect(fs.readFileSync(path.join(base, 'codex.log'), 'utf8')).toContain(`logout ${s.home(work.id)}`);
    expect(fs.existsSync(path.join(s.home(work.id), 'auth.json'))).toBe(false); // the late write came before the sign-out
    expect(s.restarts).toEqual([`stop ${work.id}/codex`, `start ${work.id}/codex`]);
    expect(s.profiles.logins(work.id, 'codex')[0]).toEqual({ id: 'default', name: '', signedOut: true });
    expect((await s.post('/system/profiles/codex/remove', { id: MAIN, login: 'default' })).status).toBe(400);
  });

  it('deleting a profile signs out its saved ChatGPT accounts too', async () => {
    const s = await serveCodex();
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    s.profiles.addLogin(work.id, { id: 'c2', name: 'b@example.com' }, 'codex');
    s.put(s.copy(work.id, 'c2'), 'b@example.com');
    expect((await s.post('/system/profiles/delete', { id: work.id, projects: 'remove' })).status).toBe(200);
    expect(signOuts.filter(([p]) => p === 'codex')).toEqual([['codex', { CODEX_HOME: profileDirs(work.id, base)!.codex }], ['codex', { CODEX_HOME: path.dirname(s.copy(work.id, 'c2')) }]]);
  });
});

describe.skipIf(process.platform === 'win32')("a profile's omp accounts in Settings", () => {
  const fixture = path.join(import.meta.dirname, '..', 'test', 'fixtures', 'omp-rpc.mjs');
  const env = { ...process.env };
  afterEach(() => { for (const k of ['FAKE_OMP', 'FAKE_OMP_LOGIN']) if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; });

  async function serveOmp(command: string = process.execPath) {
    const profiles = new ProfileStore(base);
    const icons = new ProjectIconStore({ dir: path.join(base, 'profile-icons'), plain: true });
    const hub = new EventHub();
    const dir = (id: string) => path.join(base, 'omp', id);
    const omp = new OmpLogins({ env: (id) => { fs.mkdirSync(dir(id), { recursive: true }); return { PI_CODING_AGENT_DIR: dir(id) }; }, command, args: command === process.execPath ? [fixture] : [], timeoutMs: 300 });
    const routes = profileRoutes({ profiles, icons, base, omp })(hub);
    const srv = http.createServer((req, res) => (routes[new URL(req.url!, 'http://x').pathname] ?? ((_q, r) => { r.writeHead(404); r.end(); }))(req, res));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    closers.push(() => new Promise<void>((r) => srv.close(() => r())));
    const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    const post = (p: string, body: unknown) => fetch(`${url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const list = (id: string) => fetch(`${url}/system/profiles/omp?id=${id}`);
    return { profiles, post, list, dir };
  }

  it('lists, signs in with a code and signs out an account of the profile', async () => {
    const s = await serveOmp();
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    let r = await s.list(work.id);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ providers: [{ id: 'anthropic', name: 'Anthropic' }, { id: 'github-copilot', name: 'GitHub Copilot' }], accounts: [] });
    expect((await s.list('nope00')).status).toBe(404);
    process.env.FAKE_OMP_LOGIN = 'code';
    r = await s.post('/system/profiles/omp/login', { id: work.id, provider: 'anthropic' });
    expect(await r.json()).toEqual({ url: 'http://localhost:54545/go', page: 'https://auth.example.com/omp' });
    expect((await s.post('/system/profiles/omp/code', { id: MAIN, code: 'good' })).status).toBe(404);
    expect((await s.post('/system/profiles/omp/code', { id: work.id, code: 'good' })).status).toBe(200);
    const { accounts } = (await (await s.list(work.id)).json()) as OmpInventory;
    expect(accounts).toEqual([{ providerId: 'anthropic', credentialId: 7, label: 'new@example.com', type: 'oauth', active: true }]);
    expect((await s.post('/system/profiles/omp/logout', { id: work.id, provider: 'anthropic', credential: 7 })).status).toBe(200);
    expect(((await (await s.list(work.id)).json()) as OmpInventory).accounts).toEqual([]);
    r = await s.post('/system/profiles/omp/logout', { id: work.id, provider: 'anthropic', credential: 7 });
    expect([r.status, await r.json()]).toEqual([503, { error: 'no such credential' }]);
  });

  it('cancel ends an omp sign-in under way', async () => {
    const s = await serveOmp();
    const work = s.profiles.create({ name: 'Work', colour: PALETTE[1] });
    process.env.FAKE_OMP_LOGIN = 'code';
    expect((await s.post('/system/profiles/omp/login', { id: work.id, provider: 'anthropic' })).status).toBe(200);
    expect((await s.post('/system/profiles/cancel', { id: work.id })).status).toBe(200);
    expect((await s.post('/system/profiles/omp/code', { id: work.id, code: 'good' })).status).toBe(404);
  });

  it('a secret prompt fails naming omp login; no omp lists nothing; a hung one is an error, not a wait', async () => {
    let s = await serveOmp();
    process.env.FAKE_OMP_LOGIN = 'secret';
    const r = await s.post('/system/profiles/omp/login', { id: MAIN, provider: 'anthropic' });
    expect(r.status).toBe(503);
    expect(((await r.json()) as { error: string }).error).toContain('omp login anthropic');
    process.env.FAKE_OMP = 'hang';
    expect((await s.list(MAIN)).status).toBe(503);
    s = await serveOmp(path.join(base, 'no-such-omp'));
    const none = await s.list(MAIN);
    expect([none.status, await none.json()]).toEqual([200, null]);
  });
});

it('the main folders: CLAUDE_CONFIG_DIR holds its own .claude.json, else it sits beside ~/.claude', () => {
  expect(mainFolders({ CLAUDE_CONFIG_DIR: '/x/c', CODEX_HOME: '/x/h' })).toEqual({ claude: '/x/c', claudeJson: path.join('/x/c', '.claude.json'), codex: '/x/h' });
  expect(mainFolders({})).toEqual({ claude: path.join(os.homedir(), '.claude'), claudeJson: path.join(os.homedir(), '.claude.json'), codex: path.join(os.homedir(), '.codex') });
});
