// Profiles: each project folder belongs to a profile, and each profile has its own Claude, Codex and omp folders
// (so its own sign-ins and sessions). `main` is the server's own folders and needs no override. `<state>/profiles.json` holds
// the profiles and which folder is in which: { version, profiles: Profile[], folders: { <real path>: <profile id> } }. Every
// project opened has a record, main's too, so a folder without one is new and its profile still to be chosen.
import fs from 'node:fs';
import path from 'node:path';
import { type LoginRow, type LoginUsage, PALETTE, type ProfileTag } from '@nota-bene/shared';
import type { AgentProvider } from './agent/provider.ts';
import { updateJson } from './atomicFile.ts';
import { realpathNative } from './platform.ts';
import { readRecent } from './recent.ts';
import { ensureStateDir, randomId, stateBaseDir } from './state.ts';

/** `main` or 6 base32 characters. */
export type ProfileId = string;
/**
 * `icon`: the version of the profile's picture. `logins`: Claude's, `codexLogins`: ChatGPT's (Codex); absent, only `default`.
 * `codexPick`: the Codex login in the profile's CODEX_HOME; absent, `default`; '': none (the active one was signed out).
 */
export type Profile = { id: ProfileId; name: string; colour: string; icon?: string; logins?: LoginRow[]; codexLogins?: LoginRow[]; codexPick?: string };
/** The agents whose logins a profile keeps several of. */
export type LoginAgent = 'claude' | 'codex';
const FIELD = { claude: 'logins', codex: 'codexLogins' } as const;

export const MAIN: ProfileId = 'main';
export { PALETTE };
/** omp's config folder variable; unverified, so it lives here alone. */
export const OMP_DIR_VAR = 'PI_CODING_AGENT_DIR';

const FILE = 'profiles.json';
const PLAIN_ID = /^[\w-]+$/;
/** The profile's own storage: no CLAUDE_SECURESTORAGE_CONFIG_DIR. */
export const DEFAULT_LOGIN = 'default';
const MAIN_DEFAULT: Profile = { id: MAIN, name: 'Personal', colour: PALETTE[0] };

/** 2: the projects opened before profiles (Recent) are main's by record */
const VERSION = 2;
/** `picks`: the login each folder's Claude runs on, by folder key; none, `default`. */
type Data = { version?: number; profiles: Profile[]; folders: Record<string, ProfileId>; picks?: Record<string, string> };
const isStr = (v: unknown): v is string => typeof v === 'string';
const maybe = (v: unknown, is: (v: unknown) => boolean) => v === undefined || is(v);
const isNum = (v: unknown) => typeof v === 'number';
const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isLogin = (l: unknown) => isMap(l) && isStr(l.id) && PLAIN_ID.test(l.id) && isStr(l.name) && maybe(l.org, isStr) && maybe(l.plan, isStr)
  && maybe(l.signedOut, (v) => v === true)
  && maybe(l.usage, (u) => isMap(u) && isNum(u.at) && ['h5', 'week', 'h5Reset', 'weekReset', 'blocked'].every((k) => maybe(u[k], isNum)));

/** `data` as the file's shape, or null when it is anything else. */
function parse(data: unknown): Data | null {
  if (!data || typeof data !== 'object') return null;
  const { version, profiles, folders, picks } = data as Record<string, unknown>;
  if (!Array.isArray(profiles) || !isMap(folders)) return null;
  const ok = profiles.every((p) => p && isStr(p.id) && isStr(p.name) && isStr(p.colour) && maybe(p.icon, isStr)
    && Object.values(FIELD).every((f) => maybe(p[f], (ls) => Array.isArray(ls) && ls.every(isLogin))) && maybe(p.codexPick, isStr));
  if (!ok || !Object.values(folders).every(isStr) || !maybe(picks, (m) => isMap(m) && Object.values(m).every(isStr))) return null;
  return {
    ...(typeof version === 'number' ? { version } : {}), profiles, folders: folders as Record<string, ProfileId>,
    ...(picks ? { picks: picks as Record<string, string> } : {}),
  };
}

/** main first (its stored name and colour, else the defaults), then the others in creation order. */
const listOf = (d: Data): Profile[] => [d.profiles.find((p) => p.id === MAIN) ?? MAIN_DEFAULT, ...d.profiles.filter((p) => p.id !== MAIN)];
const has = (d: Data, id: ProfileId) => id === MAIN || d.profiles.some((p) => p.id === id);

/** The index of `id`'s record in `d`, main's added (it is stored once it differs from the defaults); throws for a profile that is not there. */
function storedAt(d: Data, id: ProfileId): number {
  const i = d.profiles.findIndex((p) => p.id === id);
  if (i >= 0) return i;
  if (id !== MAIN) throw new Error(`no profile ${id}`);
  return d.profiles.push({ ...MAIN_DEFAULT }) - 1;
}

function loginsOf(p: Profile | null | undefined, agent: LoginAgent = 'claude'): LoginRow[] {
  const rows = p?.[FIELD[agent]] ?? [];
  return [rows.find((l) => l.id === DEFAULT_LOGIN) ?? { id: DEFAULT_LOGIN, name: '' }, ...rows.filter((l) => l.id !== DEFAULT_LOGIN)];
}

/** `main` when it has no record (a folder not opened yet); `'missing'` when its profile is gone or the folder cannot be resolved. */
function idOf(d: Data, root: string): ProfileId | 'missing' {
  let key: string;
  try { key = keyOf(root); } catch { return 'missing'; } // EACCES on an ancestor: its record cannot be found, as in a store it cannot read
  const id = d.folders[key] ?? MAIN;
  return has(d, id) ? id : 'missing';
}

/**
 * The key of a folder: its real path (a symlink and its target are one folder). A path not there yet is its nearest
 * existing ancestor's real path plus the rest, so the key stays the same once the folder is created.
 */
function keyOf(root: string): string {
  let head = path.resolve(root);
  const rest: string[] = [];
  while (!fs.existsSync(head) && path.dirname(head) !== head) {
    rest.unshift(path.basename(head));
    head = path.dirname(head);
  }
  return path.join(realpathNative(head), ...rest);
}

/** A folder whose profile cannot be resolved: its agent does not start, and this says why. */
export class ProfileMissingError extends Error {
  constructor() {
    super("This folder's profile is gone. Move the project to a profile from its Profile menu in the project list.");
    this.name = 'ProfileMissingError';
  }
}

/**
 * The profile store. A missing file is a fresh state: every folder is `main`. A file that cannot be read or parsed is
 * not: `profileOf` answers `'missing'` for every folder (a work folder must never fall back to the personal account),
 * and every write throws, leaving the file as it is, until the person fixes it. The other reads show an empty state.
 */
export class ProfileStore {
  private readonly base: string;
  private readonly file: string;

  constructor(base: string = stateBaseDir()) {
    this.base = base;
    this.file = path.join(base, FILE);
  }

  /** null when the file is unreadable or torn; an empty state when it is absent. */
  private read(): Data | null {
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { profiles: [], folders: {} } : null;
    }
    try { return parse(JSON.parse(text)); } catch { return null; }
  }

  /** Read-modify-write under the file's lock, migrated first; throws, writing nothing, when the file is unreadable. */
  private change<T>(fn: (d: Data) => T): T {
    ensureStateDir(path.dirname(this.file));
    let out!: T;
    updateJson(this.file, (raw) => {
      const d = raw === undefined && !fs.existsSync(this.file) ? { profiles: [], folders: {} } : parse(raw);
      if (!d) throw new Error(`${this.file} cannot be read; fix or remove it`);
      if (d.version !== VERSION) {
        // not a forgotten one: a delete may have released it from a work profile, so it reopens as new (a question at most)
        for (const e of readRecent(this.base)) d.folders[keyOf(e.root)] ??= MAIN;
        d.version = VERSION;
      }
      out = fn(d);
      return d;
    }, { space: 2, newline: true, mode: 0o600 });
    return out;
  }

  /** Brings an older file to this version (at start, before anything reads it); a no-op once done. */
  migrate(): void {
    if (this.read()?.version !== VERSION) this.change(() => {});
  }

  list(): Profile[] {
    return listOf(this.read() ?? { profiles: [], folders: {} });
  }

  get(id: ProfileId): Profile | null {
    return this.list().find((p) => p.id === id) ?? null;
  }

  create(p: { name: string; colour: string }): Profile {
    return this.change((d) => {
      let id: ProfileId;
      do id = randomId(); while (d.profiles.some((x) => x.id === id));
      const created = { id, name: p.name, colour: p.colour };
      d.profiles.push(created);
      return created;
    });
  }

  update(id: ProfileId, patch: Partial<Omit<Profile, 'id'>>): Profile {
    return this.change((d) => {
      const i = storedAt(d, id);
      const next = { ...d.profiles[i], ...patch, id };
      if (next.icon === undefined) delete next.icon;
      return (d.profiles[i] = next);
    });
  }

  /** Profile `id`'s logins of `agent`, `default` first (unnamed until a sign-in names it). */
  logins(id: ProfileId, agent: LoginAgent = 'claude'): LoginRow[] {
    return loginsOf(this.get(id), agent);
  }

  /** Records `row`, in place of a row with its id. */
  addLogin(id: ProfileId, row: LoginRow, agent: LoginAgent = 'claude'): void {
    this.change((d) => {
      const p = d.profiles[storedAt(d, id)];
      const rows = loginsOf(p, agent);
      const i = rows.findIndex((l) => l.id === row.id);
      if (i < 0) rows.push(row); else rows[i] = row;
      p[FIELD[agent]] = rows;
    });
  }

  /** The recorded login of profile `id` that is `who`'s account already (its name and organisation), when `login` is a new one. */
  twinOf(id: ProfileId, login: string, who: { name: string; org?: string }, agent: LoginAgent = 'claude'): LoginRow | undefined {
    const rows = this.logins(id, agent);
    if (rows.some((l) => l.id === login)) return undefined;
    return rows.find((l) => l.name !== '' && l.name === who.name && (l.org ?? '') === (who.org ?? ''));
  }

  /** Drops `login` and the picks of it; `default` stays, unnamed and signed out. */
  removeLogin(id: ProfileId, login: string, agent: LoginAgent = 'claude'): void {
    this.change((d) => {
      const p = d.profiles[storedAt(d, id)];
      const rest = loginsOf(p, agent).filter((l) => l.id !== login);
      p[FIELD[agent]] = login === DEFAULT_LOGIN ? [{ id: DEFAULT_LOGIN, name: '', signedOut: true }, ...rest] : rest;
      if (agent === 'codex') {
        // CODEX_HOME is left signed out: no login is in it, `default` included
        if ((p.codexPick ?? DEFAULT_LOGIN) === login) p.codexPick = '';
        return;
      }
      for (const [key, l] of Object.entries(d.picks ?? {})) if (l === login && (d.folders[key] ?? MAIN) === id) delete d.picks![key];
    });
  }

  /** Keeps `u` as `login`'s last reading; a login not recorded is left alone. */
  noteUsage(id: ProfileId, login: string, u: LoginUsage, agent: LoginAgent = 'claude'): void {
    this.change((d) => {
      const p = d.profiles[storedAt(d, id)];
      const rows = loginsOf(p, agent);
      const row = rows.find((l) => l.id === login);
      if (!row) return;
      row.usage = u;
      p[FIELD[agent]] = rows;
    });
  }

  /** The Codex login in profile `id`'s CODEX_HOME: `default` when none is picked or the picked one is gone; '': none. */
  codexPick(id: ProfileId): string {
    const p = this.get(id);
    const login = p?.codexPick;
    if (login === '') return '';
    return login && loginsOf(p, 'codex').some((l) => l.id === login) ? login : DEFAULT_LOGIN;
  }

  setCodexPick(id: ProfileId, login: string): void {
    this.change((d) => {
      const p = d.profiles[storedAt(d, id)];
      if (login === DEFAULT_LOGIN) delete p.codexPick; else p.codexPick = login;
    });
  }

  /** The login `root`'s Claude runs on: `default` when none is picked or the picked one is gone. */
  pick(root: string): string {
    const d = this.read();
    if (!d) return DEFAULT_LOGIN;
    const id = idOf(d, root);
    const login = id === 'missing' ? undefined : d.picks?.[keyOf(root)];
    return login && loginsOf(listOf(d).find((p) => p.id === id)).some((l) => l.id === login) ? login : DEFAULT_LOGIN;
  }

  setPick(root: string, login: string): void {
    this.change((d) => {
      const picks = (d.picks ??= {});
      if (login === DEFAULT_LOGIN) delete picks[keyOf(root)]; else picks[keyOf(root)] = login;
    });
  }

  /**
   * Folders still assigned to it become `'missing'`: the caller moves them first (and never erases), or names
   * them in `released`, which lose their record in the same write (a delete that forgets its projects): they reopen as
   * new, their profile chosen again, never fixed to main unasked.
   */
  remove(id: ProfileId, released: readonly string[] = []): void {
    if (id === MAIN) throw new Error('the main profile cannot be removed');
    this.change((d) => {
      d.profiles = d.profiles.filter((p) => p.id !== id);
      for (const f of released) if (d.folders[keyOf(f)] === id) delete d.folders[keyOf(f)];
    });
  }

  /** `main` when unassigned; `'missing'` when assigned to a profile that is gone, or when the file is unreadable. */
  profileOf(root: string): ProfileId | 'missing' {
    const d = this.read();
    return d ? idOf(d, root) : 'missing';
  }

  /** The profile `root`'s agents run under; throws ProfileMissingError when it cannot be resolved, never answering main. */
  resolve(root: string): ProfileId {
    let id: ProfileId | 'missing';
    try { id = this.profileOf(root); } catch { id = 'missing'; } // a store it cannot read (EACCES) knows no profile either
    if (id === 'missing') throw new ProfileMissingError();
    return id;
  }

  /** Whether `dir`'s agents run under `root`'s profile, for many folders from one read; never for a gone profile or an unreadable store. */
  sameAs(root: string): (dir: string) => boolean {
    const d = this.read();
    const own = d && idOf(d, root);
    return (dir) => !!d && own !== 'missing' && idOf(d, dir) === own;
  }

  /** What shows of profile `id`; none when it is gone. */
  tag(id: ProfileId): ProfileTag | undefined {
    return tagIn(this.list(), id);
  }

  /** What a row of `root` shows of its profile; none when it cannot be resolved (a gone profile, an unreadable store). */
  tagOf(root: string): ProfileTag | undefined {
    const d = this.read();
    const id = d ? idOf(d, root) : 'missing';
    return id === 'missing' ? undefined : tagIn(listOf(d!), id);
  }

  assign(root: string, id: ProfileId): void {
    this.change((d) => {
      if (!has(d, id)) throw new Error(`no profile ${id}`);
      d.folders[keyOf(root)] = id;
    });
  }

  /** `root` into `id` when it has no record yet; any other keeps its own: a move is Settings'. Throws for a profile that is not there. */
  place(root: string, id: ProfileId): void {
    this.change((d) => {
      if (!has(d, id)) throw new Error(`no profile ${id}`);
      d.folders[keyOf(root)] ??= id;
    });
  }

  /** The profile `root` has by record, where `place` leaves it (main for a gone one); null for a folder that has none yet, where a choice counts. */
  fixed(root: string): ProfileId | null {
    const d = this.read();
    const id = d?.folders[keyOf(root)];
    return id === undefined ? null : has(d!, id) ? id : MAIN;
  }

  foldersOf(id: ProfileId): string[] {
    return Object.entries(this.read()?.folders ?? {}).filter(([, p]) => p === id).map(([f]) => f);
  }

  /** The profile every folder next to `root` (same parent) shares, else `main`. */
  propose(root: string): ProfileId {
    const d = this.read();
    if (!d) return MAIN;
    const key = keyOf(root), parent = path.dirname(key);
    const ids = new Set(Object.entries(d.folders).filter(([f]) => f !== key && path.dirname(f) === parent).map(([, id]) => id));
    const only = ids.size === 1 ? [...ids][0] : undefined;
    return only && has(d, only) ? only : MAIN; // a gone profile's folders propose nothing
  }
}

function tagIn(list: Profile[], id: ProfileId): ProfileTag | undefined {
  const p = list.find((x) => x.id === id);
  return p ? { id: p.id, name: p.name, colour: p.colour, icon: p.icon ?? null } : undefined;
}

/** A non-main profile's folders under `<base>/profiles/<id>/` (not created); null for main. */
export function profileDirs(id: ProfileId, base: string = stateBaseDir()): { claude: string; codex: string; omp: string; usage: string } | null {
  if (id === MAIN) return null;
  if (!PLAIN_ID.test(id)) throw new Error(`not a profile id: ${id}`);
  const dir = path.join(base, 'profiles', id);
  return { claude: path.join(dir, 'claude'), codex: path.join(dir, 'codex'), omp: path.join(dir, 'omp'), usage: path.join(dir, 'usage') };
}

/** The profiles that have folders under `<base>/profiles/`, a profile whose record is gone too (its files are still there). */
export function profilesOnDisk(base: string = stateBaseDir()): ProfileId[] {
  try {
    return fs.readdirSync(path.join(base, 'profiles')).filter((n) => n !== MAIN && PLAIN_ID.test(n));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}

const ENV_VAR: Record<AgentProvider, string> = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME', omp: OMP_DIR_VAR };

/**
 * The profile a launching shell names: its folder variables that lie under `<base>/profiles/<id>/`, and that
 * `id` (the first one's). A server the launcher starts goes without them, so main stays main.
 */
export function envProfile(env: NodeJS.ProcessEnv, base: string = stateBaseDir()): { id: ProfileId; vars: string[] } | null {
  const dir = keyOf(path.join(base, 'profiles'));
  const named = Object.values(ENV_VAR).flatMap((v) => {
    const [id] = env[v] ? path.relative(dir, keyOf(env[v])).split(path.sep) : [];
    return id && id !== MAIN && PLAIN_ID.test(id) ? [{ v, id }] : []; // `..` and another drive's absolute path fail the test
  });
  return named.length ? { id: named[0].id, vars: named.map((n) => n.v) } : null;
}

/** What `provider` is started with under profile `id`: `{}` for main; else its folder variable, the folder created (700). */
export function agentEnv(id: ProfileId, provider: AgentProvider, base: string = stateBaseDir()): Record<string, string> {
  const dirs = profileDirs(id, base);
  return dirs ? { [ENV_VAR[provider]]: ensureStateDir(dirs[provider]) } : {};
}

/** Where `login` of profile `id` keeps its credentials, created (700); null for `default`, the profile's own storage. */
export function loginDir(id: ProfileId, login: string, base: string = stateBaseDir()): string | null {
  if (login === DEFAULT_LOGIN) return null;
  if (!PLAIN_ID.test(id) || !PLAIN_ID.test(login)) throw new Error(`not a login: ${id}/${login}`);
  return ensureStateDir(path.join(base, 'logins', id, login));
}

/** What Claude is started with on `login` of profile `id`: main's `default` gets `{}`, so it stays the person's own login. */
export function claudeEnv(id: ProfileId, login: string, base: string = stateBaseDir()): Record<string, string> {
  const dir = loginDir(id, login, base);
  return { ...agentEnv(id, 'claude', base), ...(dir ? { CLAUDE_SECURESTORAGE_CONFIG_DIR: dir } : {}) };
}

/**
 * What `claude auth` runs with on `login`: the CLI keeps the account's record (`oauthAccount`) in `CLAUDE_CONFIG_DIR`'s
 * `.claude.json`, so an added login keeps its own there and rewrites neither the profile's nor the person's `~/.claude.json`.
 */
export function claudeAuthEnv(id: ProfileId, login: string, base: string = stateBaseDir()): Record<string, string> {
  const dir = loginDir(id, login, base);
  return dir ? { CLAUDE_CONFIG_DIR: dir, CLAUDE_SECURESTORAGE_CONFIG_DIR: dir } : agentEnv(id, 'claude', base);
}
