// Profiles (issue 776): each project folder belongs to a profile, and each profile has its own Claude, Codex and omp folders
// (so its own sign-ins and sessions). `main` is the server's own folders and needs no override. `<state>/profiles.json` holds
// the profiles and which folder is in which: { profiles: Profile[], folders: { <real path>: <profile id> } }.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PALETTE, type ProfileTag } from '@nota-bene/shared';
import type { AgentProvider } from './agent/provider.ts';
import { updateJson } from './atomicFile.ts';
import { realpathNative } from './platform.ts';
import { B32, ensureStateDir, stateBaseDir } from './state.ts';

/** `main` or 6 base32 characters. */
export type ProfileId = string;
/** `icon`: the version of the profile's picture. */
export type Profile = { id: ProfileId; name: string; colour: string; icon?: string };

export const MAIN: ProfileId = 'main';
export { PALETTE };
/** omp's config folder variable; unverified (issue 781), so it lives here alone. */
export const OMP_DIR_VAR = 'PI_CODING_AGENT_DIR';

const FILE = 'profiles.json';
const MAIN_DEFAULT: Profile = { id: MAIN, name: 'Personal', colour: PALETTE[0] };

type Data = { profiles: Profile[]; folders: Record<string, ProfileId> };
const isStr = (v: unknown): v is string => typeof v === 'string';

/** `data` as the file's shape, or null when it is anything else. */
function parse(data: unknown): Data | null {
  if (!data || typeof data !== 'object') return null;
  const { profiles, folders } = data as Record<string, unknown>;
  if (!Array.isArray(profiles) || !folders || typeof folders !== 'object' || Array.isArray(folders)) return null;
  const ok = profiles.every((p) => p && isStr(p.id) && isStr(p.name) && isStr(p.colour) && (p.icon === undefined || isStr(p.icon)));
  return ok && Object.values(folders).every(isStr) ? { profiles, folders: folders as Record<string, ProfileId> } : null;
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

/** A folder whose profile cannot be resolved: its agent does not start, and this says why (issue 776). */
export class ProfileMissingError extends Error {
  constructor() {
    // the web shows it in the page's language (web/src/plugins/projects/api.ts REASONS): change both together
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
  private readonly file: string;

  constructor(base: string = stateBaseDir()) {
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

  /** Read-modify-write under the file's lock; throws, writing nothing, when the file is unreadable. */
  private change<T>(fn: (d: Data) => T): T {
    ensureStateDir(path.dirname(this.file));
    let out!: T;
    updateJson(this.file, (raw) => {
      const d = raw === undefined && !fs.existsSync(this.file) ? { profiles: [], folders: {} } : parse(raw);
      if (!d) throw new Error(`${this.file} cannot be read; fix or remove it`);
      out = fn(d);
      return d;
    }, { space: 2, newline: true, mode: 0o600 });
    return out;
  }

  /** main first (its stored name and colour, else the defaults), then the others in creation order. */
  list(): Profile[] {
    const { profiles } = this.read() ?? { profiles: [] };
    return [profiles.find((p) => p.id === MAIN) ?? MAIN_DEFAULT, ...profiles.filter((p) => p.id !== MAIN)];
  }

  get(id: ProfileId): Profile | null {
    return this.list().find((p) => p.id === id) ?? null;
  }

  create(p: { name: string; colour: string }): Profile {
    return this.change((d) => {
      let id: ProfileId;
      do id = [...randomBytes(6)].map((b) => B32[b & 31]).join(''); while (d.profiles.some((x) => x.id === id));
      const created = { id, name: p.name, colour: p.colour };
      d.profiles.push(created);
      return created;
    });
  }

  update(id: ProfileId, patch: Partial<Omit<Profile, 'id'>>): Profile {
    return this.change((d) => {
      let i = d.profiles.findIndex((p) => p.id === id);
      if (i < 0 && id !== MAIN) throw new Error(`no profile ${id}`);
      if (i < 0) i = d.profiles.push({ ...MAIN_DEFAULT }) - 1; // main is stored once it differs from the defaults
      const next = { ...d.profiles[i], ...patch, id };
      if (next.icon === undefined) delete next.icon;
      return (d.profiles[i] = next);
    });
  }

  /**
   * Folders still assigned to it become `'missing'`: the caller moves them first (and never erases, issue 776), or names
   * them in `released`, which become main's in the same write (a delete that forgets its projects).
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
    if (!d) return 'missing';
    const id = d.folders[keyOf(root)] ?? MAIN;
    return id === MAIN || d.profiles.some((p) => p.id === id) ? id : 'missing';
  }

  /** The profile `root`'s agents run under; throws ProfileMissingError when it cannot be resolved, never answering main. */
  resolve(root: string): ProfileId {
    let id: ProfileId | 'missing';
    try { id = this.profileOf(root); } catch { id = 'missing'; } // a store it cannot read (EACCES) knows no profile either
    if (id === 'missing') throw new ProfileMissingError();
    return id;
  }

  /** What shows of profile `id`; none when it is gone. */
  tag(id: ProfileId): ProfileTag | undefined {
    const p = this.get(id);
    return p ? { id: p.id, name: p.name, colour: p.colour, icon: p.icon ?? null } : undefined;
  }

  /** What a row of `root` shows of its profile; none when it cannot be resolved (a gone profile, an unreadable store). */
  tagOf(root: string): ProfileTag | undefined {
    try {
      const id = this.profileOf(root);
      return id === 'missing' ? undefined : this.tag(id);
    } catch { return undefined; }
  }

  /** `main` takes the folder out of the file. */
  assign(root: string, id: ProfileId): void {
    this.change((d) => {
      if (id !== MAIN && !d.profiles.some((p) => p.id === id)) throw new Error(`no profile ${id}`);
      if (id === MAIN) delete d.folders[keyOf(root)]; else d.folders[keyOf(root)] = id;
    });
  }

  /**
   * `root` into `id` when it has no profile yet: not assigned and not among `known` (the projects opened before, main's
   * while unassigned). Any other keeps its own: a move is Settings' (issue 776). Throws for a profile that is not there.
   */
  place(root: string, id: ProfileId, known: readonly string[] = []): void {
    const key = keyOf(root), had = known.some((k) => keyOf(k) === key);
    this.change((d) => {
      if (id !== MAIN && !d.profiles.some((p) => p.id === id)) throw new Error(`no profile ${id}`);
      if (id !== MAIN && !had && !(key in d.folders)) d.folders[key] = id;
    });
  }

  /**
   * The profile `root` already has, when `place` would leave it where it is: assigned, or among `known` (main's while
   * unassigned); null for a folder that has none yet, where a choice counts.
   */
  fixed(root: string, known: readonly string[] = []): ProfileId | null {
    const key = keyOf(root);
    const id = this.read()?.folders[key];
    if (id !== undefined) return this.get(id) ? id : MAIN;
    return known.some((k) => keyOf(k) === key) ? MAIN : null;
  }

  foldersOf(id: ProfileId): string[] {
    return Object.entries(this.read()?.folders ?? {}).filter(([, p]) => p === id).map(([f]) => f);
  }

  /**
   * The profile every folder next to `root` (same parent) shares, else `main`: the assigned ones, and those of `known` (the
   * projects opened before), which are main's while unassigned (main leaves no record).
   */
  propose(root: string, known: readonly string[] = []): ProfileId {
    const key = keyOf(root), parent = path.dirname(key);
    const folders = this.read()?.folders ?? {};
    const near = (f: string) => f !== key && path.dirname(f) === parent;
    const ids = new Set(Object.entries(folders).filter(([f]) => near(f)).map(([, id]) => id));
    for (const k of known.map(keyOf)) if (near(k) && !(k in folders)) ids.add(MAIN);
    const only = ids.size === 1 ? [...ids][0] : undefined;
    return only && this.get(only) ? only : MAIN; // a gone profile's folders propose nothing
  }
}

const PLAIN_ID = /^[\w-]+$/;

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
 * The profile a launching shell names (issue 776): its folder variables that lie under `<base>/profiles/<id>/`, and that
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
