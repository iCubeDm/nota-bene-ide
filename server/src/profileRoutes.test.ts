import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { EventHub } from './hub.ts';
import { copyMain, mainFolders } from './profileCopy.ts';
import { profileIconRoute, profileRoutes } from './profileRoutes.ts';
import { MAIN, PALETTE, ProfileStore, profileDirs } from './profiles.ts';
import { ProjectIconStore } from './projectIcon.ts';
import { quiet } from './quiet.ts';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('body-a')]);

let base: string;
const closers: (() => Promise<void>)[] = [];
beforeEach(() => { base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-profroutes-'))); });
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  fs.rmSync(base, { recursive: true, force: true });
});

async function serve(copy?: (to: string) => string[], windowRoot = '/tmp/work') {
  const profiles = new ProfileStore(base);
  const icons = new ProjectIconStore({ dir: path.join(base, 'profile-icons'), plain: true });
  const hub = new EventHub();
  const routes = { ...profileRoutes({ profiles, icons, base, ...(copy ? { copyMain: copy } : {}) })(hub), ...profileIconRoute({ store: icons, profiles, root: () => windowRoot, hub }) };
  const srv = http.createServer((req, res) => (routes[new URL(req.url!, 'http://x').pathname] ?? ((_q, r) => { r.writeHead(404); r.end(); }))(req, res));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise<void>((r) => srv.close(() => r())));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const save = (body: unknown) => fetch(`${url}/system/profiles/save`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const list = async () => ((await (await fetch(`${url}/system/profiles`)).json()) as { profiles: { id: string; name: string; colour: string; icon?: string; folder: string | null }[] }).profiles;
  return { url, save, list, profiles, icons };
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

it('the main folders: CLAUDE_CONFIG_DIR holds its own .claude.json, else it sits beside ~/.claude', () => {
  expect(mainFolders({ CLAUDE_CONFIG_DIR: '/x/c', CODEX_HOME: '/x/h' })).toEqual({ claude: '/x/c', claudeJson: path.join('/x/c', '.claude.json'), codex: '/x/h' });
  expect(mainFolders({})).toEqual({ claude: path.join(os.homedir(), '.claude'), claudeJson: path.join(os.homedir(), '.claude.json'), codex: path.join(os.homedir(), '.codex') });
});
