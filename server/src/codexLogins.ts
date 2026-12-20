// A profile's ChatGPT accounts for Codex. Codex reads the one auth.json in its CODEX_HOME, so each login keeps a saved copy
// in <base>/logins/<pid>/codex/<lid>/ and a switch swaps the file for the whole profile: every Codex agent of the profile
// writes refreshed tokens back there, so they all run on the same login.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CodexLogins as CodexGroup, LoginRow } from '@nota-bene/shared';
import { writeAtomic } from './atomicFile.ts';
import { agentOutput } from './agent/bin.ts';
import { LOGIN_MS } from './agent/claude/login.ts';
import { CodexRpc } from './agent/codex/rpc.ts';
import { record, string } from './agent/codex/map.ts';
import { NamedError } from './errors.ts';
import { MAIN, profileDirs, type ProfileId, type ProfileStore } from './profiles.ts';
import { ensureStateDir, randomId, stateBaseDir } from './state.ts';
import { moveToTrash } from './system.ts';

const AUTH = 'auth.json';
const PLAIN_ID = /^[\w-]+$/;
const LOGOUT_MS = 15_000;
/** how long a look for the Codex binary holds: one installed meanwhile shows within it */
const INSTALLED_MS = 60_000;

/** The CODEX_HOME profile `id`'s agents run with: main's is the server's own, as a terminal `codex` has it. */
export function codexHome(id: ProfileId, base: string = stateBaseDir()): string {
  return id === MAIN ? process.env.CODEX_HOME || path.join(os.homedir(), '.codex') : profileDirs(id, base)!.codex;
}

/** Where Codex keeps its sign-in by `config.toml` (its top level, before any table); absent, a file. */
function storeMode(home: string): string {
  let text = '';
  try { text = fs.readFileSync(path.join(home, 'config.toml'), 'utf8'); } catch { /* no config: the default */ }
  const top = text.split(/^\s*\[/m)[0]!;
  return /^\s*cli_auth_credentials_store\s*=\s*["']?(\w+)/m.exec(top)?.[1] ?? 'file';
}

/** The email of the ChatGPT account an auth.json holds, a claim of its ID token; '' when it names none (an API key). */
export function accountOf(file: Buffer): string {
  try {
    const token = string(record(record(JSON.parse(file.toString('utf8'))).tokens).id_token);
    const claims = record(JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')));
    return string(claims.email) || string(record(claims['https://api.openai.com/profile']).email);
  } catch {
    return '';
  }
}

type Connection = Pick<CodexRpc, 'request' | 'onNotification' | 'close'>;

export class CodexLogins {
  private readonly store: ProfileStore;
  private readonly base: string;
  private readonly home: (id: ProfileId) => string;
  private readonly command: string | undefined;
  private readonly prefix: string[];
  private readonly probe: () => Promise<boolean>;
  private found: { at: number; yes: Promise<boolean> } | null = null;
  /** the sign-in under way: Codex takes its browser callback on a fixed port, so one at a time in the process */
  private signIn: { id: ProfileId; stop(): void } | null = null;

  /** `command`, `args`: what runs app-server (`<command> <args> app-server`); `installed`: whether Codex is there (tests) */
  constructor(o: { store: ProfileStore; base?: string; home?: (id: ProfileId) => string; command?: string; args?: string[]; installed?: () => Promise<boolean> }) {
    this.store = o.store;
    this.base = o.base ?? stateBaseDir();
    this.home = o.home ?? ((id) => codexHome(id, this.base));
    this.command = o.command;
    this.prefix = o.args ?? [];
    const cmd = o.command ?? process.env.NOTA_BENE_CODEX ?? process.env.CODEX_CLI_PATH ?? 'codex';
    this.probe = o.installed ?? (async () => (await agentOutput(cmd, ['--version'], 5000)) !== null);
  }

  /** Whether the Codex binary is there. */
  installed(): Promise<boolean> {
    const now = Date.now();
    if (!this.found || now - this.found.at > INSTALLED_MS) this.found = { at: now, yes: this.probe().catch(() => false) };
    return this.found.yes;
  }

  /** An app-server on `home`; `add`: one that signs in, whose sign-in goes to auth.json whatever the person's config says. */
  private connect(home: string, add: boolean): Connection {
    const args = [...this.prefix, 'app-server', ...(add ? ['-c', 'cli_auth_credentials_store="file"'] : [])];
    return new CodexRpc({ ...(this.command ? { command: this.command } : {}), args, env: { ...process.env, CODEX_HOME: home } });
  }

  /** Where `login` of profile `id` keeps its saved copy, created (700). */
  private dir(id: ProfileId, login: string): string {
    if (!PLAIN_ID.test(id) || !PLAIN_ID.test(login)) throw new Error(`not a login: ${id}/${login}`);
    return ensureStateDir(path.join(this.base, 'logins', id, 'codex', login));
  }

  /** Whether swapping auth.json switches the account: Codex keeps its sign-in there, not in the keychain. */
  canSwap(id: ProfileId): boolean {
    const home = this.home(id), mode = storeMode(home);
    return mode === 'file' || (mode === 'auto' && fs.existsSync(path.join(home, AUTH)));
  }

  /** Whether profile `id`'s CODEX_HOME holds a sign-in. */
  live(id: ProfileId): boolean {
    return fs.existsSync(path.join(this.home(id), AUTH));
  }

  /** Whether `login` of profile `id` has a saved sign-in to switch to. */
  private saved(id: ProfileId, login: string): boolean {
    return PLAIN_ID.test(id) && PLAIN_ID.test(login) && fs.existsSync(path.join(this.base, 'logins', id, 'codex', login, AUTH));
  }

  /**
   * The profile's logins, and which one is in CODEX_HOME; one that is not, with no saved sign-in, is signed out. An unnamed
   * one (no agent has read it yet) is named from its sign-in, and is no account without one.
   */
  inventory(id: ProfileId): CodexGroup {
    const current = this.store.codexPick(id), canAdd = this.canSwap(id);
    const read = (file: string) => { try { return fs.readFileSync(file); } catch { return null; } };
    const logins = this.store.logins(id, 'codex').flatMap((l): LoginRow[] => {
      if (!l.name) {
        if (l.id === current && !canAdd) return [l]; // a keychain sign-in: nothing to read it from
        const file = PLAIN_ID.test(id) && read(l.id === current ? path.join(this.home(id), AUTH) : path.join(this.base, 'logins', id, 'codex', l.id, AUTH));
        return file ? [{ ...l, name: accountOf(file) }] : [];
      }
      return [l.id === current || l.signedOut || this.saved(id, l.id) ? l : { ...l, signedOut: true as const }];
    });
    return { current, logins, canAdd };
  }

  /** Refuses a switch to `login` before the caller stops anything: an unknown login, a keychain sign-in, none saved. */
  check(id: ProfileId, login: string): void {
    if (!this.store.logins(id, 'codex').some((l) => l.id === login)) throw new NamedError('codex-login', login);
    if (this.store.codexPick(id) === login) return;
    if (!this.canSwap(id)) throw new NamedError('codex-keyring', '');
    if (!this.saved(id, login)) throw new NamedError('codex-signed-out', login);
  }

  /**
   * The login whose saved copy the live sign-in `file` goes back to: the one of the account it holds, which is not the pick
   * once something outside Nota Bene signed in. An account no login has becomes a login of its own.
   */
  private ownerOf(id: ProfileId, file: Buffer, current: string): string {
    const email = accountOf(file);
    const rows = this.store.logins(id, 'codex');
    const mine = rows.find((l) => l.id === current);
    if (mine && (!email || mine.name === email)) return current;
    const same = email ? rows.find((l) => l.name === email) : undefined;
    if (same) return same.id;
    if (mine?.name === '') return current;
    const row: LoginRow = { id: randomId(), name: email };
    this.store.addLogin(id, row, 'codex');
    return row.id;
  }

  /**
   * Puts `login` in profile `id`'s CODEX_HOME: the sign-in there goes back to its account's saved copy first, and a pick
   * that cannot be recorded puts it back. The caller restarts the profile's Codex agents, none of them at work.
   */
  use(id: ProfileId, login: string): void {
    this.check(id, login);
    const current = this.store.codexPick(id);
    if (current === login) return;
    const next = fs.readFileSync(path.join(this.dir(id, login), AUTH));
    const live = path.join(this.home(id), AUTH);
    let was: Buffer | null = null;
    try { was = fs.readFileSync(live); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    if (was) writeAtomic(path.join(this.dir(id, this.ownerOf(id, was, current)), AUTH), was, 0o600);
    fs.mkdirSync(path.dirname(live), { recursive: true, mode: 0o700 }); // Personal's is the person's own: its mode stays
    writeAtomic(live, next, 0o600);
    try {
      this.store.setCodexPick(id, login);
    } catch (e) {
      if (was) writeAtomic(live, was, 0o600); else fs.rmSync(live, { force: true });
      throw e;
    }
  }

  /**
   * Signs a new login of profile `id` in, in its own folder: the link. Once signed in it is recorded by its account, not
   * picked; `ended` says how it went (a second login of an account the profile has is signed out and dropped). A new
   * sign-in ends this one, which says nothing.
   */
  async add(id: ProfileId, ended: (e?: unknown) => void): Promise<{ login: string; url: string }> {
    if (!this.canSwap(id)) throw new NamedError('codex-keyring', '');
    this.signIn?.stop();
    const login = randomId();
    const dir = this.dir(id, login);
    const rpc = this.connect(dir, true);
    let over = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = async (e: unknown, keep = false, say = true) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      if (this.signIn === entry) this.signIn = null;
      await rpc.close().catch(() => {});
      if (!keep) moveToTrash(this.base, 'logins', [path.join(id, 'codex', login)], Date.now());
      if (say) ended(e);
    };
    const entry = { id, stop: () => void finish(undefined, false, false) };
    this.signIn = entry;
    let loginId: string | null = null;
    const signedIn = async () => {
      const r = record(record(await rpc.request('account/read', {})).account);
      const who = { name: string(r.email), ...(string(r.workspaceName) ? { org: string(r.workspaceName) } : {}), ...(string(r.planType) ? { plan: string(r.planType) } : {}) };
      const file = path.join(dir, AUTH);
      if (!fs.existsSync(file)) throw new Error('Codex kept this sign-in outside auth.json');
      const twin = this.store.twinOf(id, login, who, 'codex');
      if (twin) {
        await rpc.request('account/logout', undefined, { timeoutMs: LOGOUT_MS }).catch(() => {});
        throw new NamedError('login-duplicate', twin.name);
      }
      fs.chmodSync(file, 0o600);
      this.store.addLogin(id, { id: login, ...who } satisfies LoginRow, 'codex');
    };
    rpc.onNotification((method, p) => {
      if (method !== 'account/login/completed' || over || (loginId && p.loginId && p.loginId !== loginId)) return;
      if (p.success !== true) return void finish(new Error(string(p.error) || 'the sign-in failed'));
      signedIn().then(() => finish(undefined, true), (e: unknown) => finish(e));
    });
    try {
      const r = record(await rpc.request('account/login/start', { type: 'chatgpt' }));
      const url = string(r.authUrl);
      if (!/^https:\/\//.test(url)) throw new Error('Codex did not return a sign-in URL');
      loginId = string(r.loginId) || null;
      timer = setTimeout(() => void finish(new Error('the sign-in timed out')), LOGIN_MS);
      timer.unref();
      return { login, url };
    } catch (e) {
      await finish(e, false, false);
      throw e;
    }
  }

  /** Ends profile `id`'s sign-in under way, if it has one; it says nothing. */
  cancel(id: ProfileId): void {
    if (this.signIn?.id === id) this.signIn.stop();
  }

  /**
   * Signs `login` out (the active one in CODEX_HOME, another in its saved copy), forgets it and trashes its folder: what
   * went wrong. The active one leaves CODEX_HOME without a sign-in even when Codex refuses the sign-out, and none picked.
   */
  async remove(id: ProfileId, login: string): Promise<string[]> {
    const errors: string[] = [];
    const active = this.store.codexPick(id) === login;
    const dir = path.join(this.base, 'logins', id, 'codex', login);
    if (active || fs.existsSync(path.join(dir, AUTH))) {
      const rpc = this.connect(active ? this.home(id) : dir, false);
      try { await rpc.request('account/logout', undefined, { timeoutMs: LOGOUT_MS }); } catch (e) { errors.push(e instanceof Error ? e.message : String(e)); }
      await rpc.close().catch(() => {});
    }
    if (active) fs.rmSync(path.join(this.home(id), AUTH), { force: true });
    if (fs.existsSync(dir)) errors.push(...moveToTrash(this.base, 'logins', [path.join(id, 'codex', login)], Date.now()).errors);
    this.store.removeLogin(id, login, 'codex');
    return errors;
  }
}
