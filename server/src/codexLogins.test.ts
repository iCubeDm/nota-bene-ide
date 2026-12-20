import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CodexLogins } from './codexLogins.ts';
import { NamedError } from './errors.ts';
import { MAIN, PALETTE, ProfileStore } from './profiles.ts';

const fixture = fileURLToPath(new URL('../test/fixtures/codex-login.mjs', import.meta.url));
let base: string;
let log: string;
const saved = { ...process.env };
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-codexlogins-')));
  log = path.join(base, 'codex.log');
  process.env.FAKE_CODEX_LOG = log;
  delete process.env.FAKE_CODEX_LOGIN;
  delete process.env.FAKE_CODEX_EMAIL;
});
afterEach(() => {
  for (const k of ['FAKE_CODEX_LOG', 'FAKE_CODEX_LOGIN', 'FAKE_CODEX_EMAIL', 'FAKE_CODEX_LOGOUT']) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  fs.rmSync(base, { recursive: true, force: true });
});

const setup = () => {
  const store = new ProfileStore(base);
  const home = (id: string) => path.join(base, 'homes', id);
  const codex = new CodexLogins({ store, base, home, command: process.execPath, args: [fixture] });
  const put = (file: string, email: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ email })); };
  const who = (file: string) => (JSON.parse(fs.readFileSync(file, 'utf8')) as { email: string }).email;
  const live = (id = MAIN) => path.join(home(id), 'auth.json');
  const copy = (login: string, id = MAIN) => path.join(base, 'logins', id, 'codex', login, 'auth.json');
  return { store, codex, home, put, who, live, copy };
};
const ended = () => {
  let done!: (e?: unknown) => void;
  const over = new Promise<unknown>((r) => { done = r; });
  return { done: (e?: unknown) => done(e ?? null), over };
};
const trashed = () => fs.readdirSync(path.join(base, 'trash', 'logins'), { recursive: true }).map(String);

it('a switch saves the current sign-in, puts the picked one in CODEX_HOME and records the pick', () => {
  const { store, codex, put, who, live, copy } = setup();
  put(live(), 'a@example.com');
  store.addLogin(MAIN, { id: 'c2', name: 'b@example.com' }, 'codex');
  put(copy('c2'), 'b@example.com');
  codex.use(MAIN, 'c2');
  expect(who(live())).toBe('b@example.com');
  expect(fs.statSync(live()).mode & 0o777).toBe(0o600);
  expect(who(copy('default'))).toBe('a@example.com');
  expect(fs.statSync(copy('default')).mode & 0o777).toBe(0o600);
  expect(fs.statSync(path.dirname(copy('default'))).mode & 0o777).toBe(0o700);
  expect(store.codexPick(MAIN)).toBe('c2');
  put(live(), 'b-refreshed@example.com'); // the agents wrote refreshed tokens back
  codex.use(MAIN, 'default');
  expect(who(live())).toBe('a@example.com');
  expect(who(copy('c2'))).toBe('b-refreshed@example.com');
  expect(codex.inventory(MAIN)).toMatchObject({ current: 'default', canAdd: true });
});

it('a switch that cannot record its pick puts the sign-in back; one to a login without a saved copy changes nothing', () => {
  const { store, codex, put, who, live, copy } = setup();
  put(live(), 'a@example.com');
  store.addLogin(MAIN, { id: 'c2', name: 'b@example.com' }, 'codex');
  store.addLogin(MAIN, { id: 'c3', name: 'c@example.com' }, 'codex');
  put(copy('c2'), 'b@example.com');
  expect(() => codex.use(MAIN, 'c3')).toThrow();
  expect(who(live())).toBe('a@example.com');
  vi.spyOn(store, 'setCodexPick').mockImplementation(() => { throw new Error('disk full'); });
  expect(() => codex.use(MAIN, 'c2')).toThrow('disk full');
  expect(who(live())).toBe('a@example.com');
  expect(store.codexPick(MAIN)).toBe('default');
});

it('a Codex that keeps its sign-in outside auth.json takes no second account', async () => {
  const { store, codex, home, put, copy } = setup();
  fs.mkdirSync(home(MAIN), { recursive: true });
  fs.writeFileSync(path.join(home(MAIN), 'config.toml'), 'model = "x"\ncli_auth_credentials_store = "keyring"\n[tui]\n');
  store.addLogin(MAIN, { id: 'c2', name: 'b@example.com' }, 'codex');
  put(copy('c2'), 'b@example.com');
  expect(codex.inventory(MAIN).canAdd).toBe(false);
  expect(() => codex.use(MAIN, 'c2')).toThrow(NamedError);
  await expect(codex.add(MAIN, () => {})).rejects.toThrow(NamedError);
  fs.writeFileSync(path.join(home(MAIN), 'config.toml'), '[x]\ncli_auth_credentials_store = "keyring"\n');
  expect(codex.inventory(MAIN).canAdd).toBe(true);
});

it("adding signs into the new login's own folder and records it by its account, without switching to it", async () => {
  const { store, codex, put, who, live, copy } = setup();
  put(live(), 'a@example.com');
  const end = ended();
  const { login, url } = await codex.add(MAIN, end.done);
  expect(url).toBe('https://auth.example.com/oauth');
  expect(await end.over).toBeNull();
  expect(store.logins(MAIN, 'codex').find((l) => l.id === login)).toEqual({ id: login, name: 'new@example.com', plan: 'plus' });
  expect(store.codexPick(MAIN)).toBe('default');
  expect(who(live())).toBe('a@example.com');
  expect(fs.statSync(copy(login)).mode & 0o777).toBe(0o600);
  expect(fs.readFileSync(log, 'utf8')).toContain(`start ${path.dirname(copy(login))} app-server -c cli_auth_credentials_store="file"`);
});

it('a second sign-in ends the first: its folder goes to the trash and no account lands in the wrong folder', async () => {
  const { store, codex, copy } = setup();
  const work = store.create({ name: 'Work', colour: PALETTE[1] });
  process.env.FAKE_CODEX_LOGIN = 'wait';
  const first = await codex.add(MAIN, () => {});
  process.env.FAKE_CODEX_LOGIN = 'ok';
  process.env.FAKE_CODEX_EMAIL = 'work@example.com';
  const end = ended();
  const second = await codex.add(work.id, end.done);
  expect(await end.over).toBeNull();
  expect(store.logins(work.id, 'codex').map((l) => l.name)).toEqual(['', 'work@example.com']);
  expect(store.logins(MAIN, 'codex').map((l) => l.id)).toEqual(['default']);
  expect(fs.existsSync(path.dirname(copy(first.login)))).toBe(false);
  expect(trashed().some((p) => p.endsWith(path.join(MAIN, 'codex', first.login)))).toBe(true);
  expect(fs.existsSync(copy(second.login, work.id))).toBe(true);
});

it('a second sign-in of an account the profile has is signed out and its folder trashed; a failed one leaves nothing', async () => {
  const { store, codex, copy } = setup();
  store.addLogin(MAIN, { id: 'c2', name: 'new@example.com' }, 'codex');
  let end = ended();
  const dup = await codex.add(MAIN, end.done);
  const e = await end.over;
  expect(e).toBeInstanceOf(NamedError);
  expect((e as NamedError).where).toBe('login-duplicate');
  expect(fs.readFileSync(log, 'utf8')).toContain(`logout ${path.dirname(copy(dup.login))}`);
  expect(fs.existsSync(path.dirname(copy(dup.login)))).toBe(false);
  process.env.FAKE_CODEX_LOGIN = 'fail';
  end = ended();
  const failed = await codex.add(MAIN, end.done);
  expect(String(await end.over)).toContain('denied');
  expect(fs.existsSync(path.dirname(copy(failed.login)))).toBe(false);
  expect(store.logins(MAIN, 'codex').map((l) => l.id)).toEqual(['default', 'c2']);
});

it('remove signs the active login out in CODEX_HOME and another in its own folder, then forgets it and trashes its folder', async () => {
  const { store, codex, home, put, live, copy } = setup();
  const work = store.create({ name: 'Work', colour: PALETTE[1] });
  put(live(work.id), 'a@example.com');
  for (const [id, name] of [['c2', 'b@example.com'], ['c3', 'c@example.com']]) {
    store.addLogin(work.id, { id: id!, name: name! }, 'codex');
    put(copy(id!, work.id), name!);
  }
  codex.use(work.id, 'c2');
  expect(await codex.remove(work.id, 'c3')).toEqual([]);
  expect(fs.readFileSync(log, 'utf8')).toContain(`logout ${path.dirname(copy('c3', work.id))}`);
  expect(fs.existsSync(path.dirname(copy('c3', work.id)))).toBe(false);
  expect(await codex.remove(work.id, 'c2')).toEqual([]);
  expect(fs.readFileSync(log, 'utf8')).toContain(`logout ${home(work.id)}`);
  expect(fs.existsSync(live(work.id))).toBe(false);
  expect(store.logins(work.id, 'codex').map((l) => l.id)).toEqual(['default']);
  expect(store.codexPick(work.id)).toBe('');
});

/** An auth.json as Codex writes it: the account's email is a claim of its ID token. */
const signedIn = (email: string) => {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return JSON.stringify({ OPENAI_API_KEY: null, tokens: { id_token: `${part({ alg: 'RS256' })}.${part({ email })}.sig`, access_token: 'x', refresh_token: 'y' } });
};

it('removing the active login leaves no login picked and CODEX_HOME empty, even when Codex refuses the sign-out', async () => {
  const { store, codex, put, who, live, copy } = setup();
  const work = store.create({ name: 'Work', colour: PALETTE[1] });
  store.addLogin(work.id, { id: 'default', name: 'a@example.com' }, 'codex');
  put(copy('default', work.id), 'a@example.com');
  store.addLogin(work.id, { id: 'c2', name: 'b@example.com' }, 'codex');
  store.setCodexPick(work.id, 'c2');
  put(live(work.id), 'b@example.com');
  process.env.FAKE_CODEX_LOGOUT = 'fail';
  expect((await codex.remove(work.id, 'c2')).join()).toContain('offline');
  expect(fs.existsSync(live(work.id))).toBe(false);
  expect(codex.inventory(work.id)).toEqual({ current: '', logins: [{ id: 'default', name: 'a@example.com' }], canAdd: true });
  // nothing is live, so nothing is saved over default's copy; the pick puts it back
  codex.use(work.id, 'default');
  expect(who(live(work.id))).toBe('a@example.com');
  expect(store.codexPick(work.id)).toBe('default');
});

it('a switch saves the live sign-in to the account it holds, never to a login of another account', () => {
  const { store, codex, put, who, live, copy } = setup();
  const work = store.create({ name: 'Work', colour: PALETTE[1] });
  store.addLogin(work.id, { id: 'default', name: 'a@example.com' }, 'codex');
  put(copy('default', work.id), 'a@example.com');
  store.addLogin(work.id, { id: 'c2', name: 'b@example.com' }, 'codex');
  put(copy('c2', work.id), 'b@example.com');
  // signed in outside Nota Bene (a terminal `codex login`) as an account no login has
  fs.mkdirSync(path.dirname(live(work.id)), { recursive: true });
  fs.writeFileSync(live(work.id), signedIn('c@example.com'));
  codex.use(work.id, 'c2');
  expect(who(copy('default', work.id))).toBe('a@example.com');
  const kept = store.logins(work.id, 'codex').find((l) => l.name === 'c@example.com')!;
  expect(fs.readFileSync(copy(kept.id, work.id), 'utf8')).toBe(signedIn('c@example.com'));
  // the pick says b, the file holds a: it goes back to a's login
  fs.writeFileSync(live(work.id), signedIn('a@example.com'));
  codex.use(work.id, kept.id);
  expect(fs.readFileSync(copy('default', work.id), 'utf8')).toBe(signedIn('a@example.com'));
  expect(who(copy('c2', work.id))).toBe('b@example.com');
});

it('a login with no saved sign-in is refused before anything is touched, and shows signed out', () => {
  const { store, codex, put, live, copy } = setup();
  const work = store.create({ name: 'Work', colour: PALETTE[1] });
  for (const [id, name] of [['c2', 'b@example.com'], ['c3', 'c@example.com']]) {
    store.addLogin(work.id, { id: id!, name: name! }, 'codex');
    put(copy(id!, work.id), name!);
  }
  codex.use(work.id, 'c2');
  expect(codex.inventory(work.id).logins.map((l) => l.id)).toEqual(['c2', 'c3']);
  expect(() => codex.check(work.id, 'default')).toThrow(expect.objectContaining({ where: 'codex-signed-out' }));
  expect(() => codex.check(work.id, 'c3')).not.toThrow();
  expect(() => codex.check(work.id, 'nope')).toThrow(expect.objectContaining({ where: 'codex-login' }));
  expect(fs.readFileSync(live(work.id), 'utf8')).toContain('b@example.com');
});

it('a profile lists an unnamed ChatGPT login only for a sign-in in its CODEX_HOME, named from it', () => {
  const { store, codex, live } = setup();
  const work = store.create({ name: 'Work', colour: PALETTE[1] });
  expect(codex.inventory(work.id)).toEqual({ current: 'default', logins: [], canAdd: true });
  fs.mkdirSync(path.dirname(live(work.id)), { recursive: true });
  fs.writeFileSync(live(work.id), signedIn('w@example.com'));
  expect(codex.inventory(work.id).logins).toEqual([{ id: 'default', name: 'w@example.com' }]);
  expect(store.logins(work.id, 'codex')[0]!.name).toBe('');
});
