// A project moves to another profile with its conversations (issue 776): its Claude transcripts go from one profile's
// folder into the other's. Moves, never copies; a name the target already has stays where it is, reported.
import fs from 'node:fs';
import path from 'node:path';
import { projectFolder } from './agent/claude/times.ts';
import { providerStateDir } from './agent/provider.ts';
import { SAFE_SESSION_ID } from './comments.ts';
import { renameRetry, samePath } from './platform.ts';
import { mainFolders, type MainFolders } from './profileCopy.ts';
import { profileDirs, type ProfileId } from './profiles.ts';
import { forgetRecent } from './recent.ts';
import { forgetSeen } from './seen.ts';
import { stateBaseDir } from './state.ts';
import { moveToTrash } from './system.ts';
import { claudeSource, importUsage } from './usage/importer.ts';
import { usageDir, UsageStore } from './usage/store.ts';

/** Where the profiles' folders are: `base` for the others, `main` for main's (default: the server's own). */
export type Where = { base?: string; main?: MainFolders };

const realOr = (p: string) => { try { return fs.realpathSync.native(p); } catch { return p; } };
const folders = (id: ProfileId, o: Where): { claude: string; codex: string } => profileDirs(id, o.base) ?? o.main ?? mainFolders();
/** Claude's folders of a session outside its project folder, each named by its id: file checkpoints (rewind) and tasks. */
const SESSION_DIRS = ['file-history', 'tasks'];
/** Codex keeps a thread in `sessions/`, and in `archived_sessions/` once it is archived. */
const CODEX_DIRS = ['sessions', 'archived_sessions'];
const HEAD_MAX = 4 * 2 ** 20;

/** `root`'s folders under Claude's `projects/`: the CLI names it after the path, as given and resolved. */
function claudeProjects(root: string, claude: string): string[] {
  return [...new Set([root, realOr(root)].map(projectFolder))].map((f) => path.join(claude, 'projects', f)).filter((d) => fs.existsSync(d));
}

/** The first line of `file` (a rollout's `session_meta`, which carries the instructions: it may be long); null past HEAD_MAX. */
function firstLine(file: string): string | null {
  const fd = fs.openSync(file, 'r');
  try {
    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(65536);
    for (let size = 0; size < HEAD_MAX;) {
      const n = fs.readSync(fd, buf, 0, buf.length, size);
      const nl = buf.subarray(0, n).indexOf(10);
      chunks.push(Buffer.from(buf.subarray(0, nl < 0 ? n : nl)));
      if (nl >= 0 || n === 0) return Buffer.concat(chunks).toString('utf8');
      size += n;
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** The rollouts under `codex` whose `session_meta` names `root` as their folder: each path relative to `codex`, and its id. */
function codexRollouts(root: string, codex: string): { rel: string; id: string }[] {
  const real = realOr(root);
  const out: { rel: string; id: string }[] = [];
  const walk = (d: string) => {
    let names: fs.Dirent[];
    try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const n of names) {
      const p = path.join(d, n.name);
      if (n.isDirectory()) { walk(p); continue; }
      if (!n.isFile() || !n.name.endsWith('.jsonl')) continue;
      try {
        const j = JSON.parse(firstLine(p) ?? '') as { type?: unknown; payload?: { id?: unknown; cwd?: unknown } };
        const { id, cwd } = j.payload ?? {};
        if (j.type === 'session_meta' && typeof id === 'string' && typeof cwd === 'string' && (samePath(cwd, root) || samePath(realOr(cwd), real))) out.push({ rel: path.relative(codex, p), id });
      } catch { /* unreadable or not a rollout: not this folder's */ }
    }
  };
  for (const d of CODEX_DIRS) walk(path.join(codex, d));
  return out;
}

/** The entries of a project folder that move: all, or session `id`'s alone (its transcript and its subagent folder). */
const picked = (dir: string, id?: string) => fs.readdirSync(dir).filter((n) => id === undefined || n === `${id}.jsonl` || n === id);

type Pair = readonly [src: string, dst: string];

/** What of `root`'s sessions under Claude folder `a` goes where under `b`: the project folders' entries (all, or session's
 *  alone), then those sessions' own folders (SESSION_DIRS). */
function sessionPairs(root: string, a: string, b: string, session?: string): { dirs: string[]; pairs: Pair[]; side: Pair[] } {
  const dirs = claudeProjects(root, a);
  const pairs = dirs.flatMap((dir) => picked(dir, session).map((n) => [path.join(dir, n), path.join(b, 'projects', path.basename(dir), n)] as const));
  const ids = session !== undefined ? [session] : pairs.flatMap(([src]) => (src.endsWith('.jsonl') ? [path.basename(src, '.jsonl')] : []));
  const side = ids.flatMap((id) => SESSION_DIRS.map((d) => [path.join(a, d, id), path.join(b, d, id)] as const)).filter(([src]) => fs.existsSync(src));
  return { dirs, pairs, side };
}

/** The transcripts under each pair's source (a file or a folder), each with where it lands. */
function transcripts(pairs: readonly Pair[]): Pair[] {
  const out: Pair[] = [];
  const walk = (src: string, dst: string) => {
    const st = fs.lstatSync(src, { throwIfNoEntry: false });
    if (st?.isDirectory()) for (const n of fs.readdirSync(src)) walk(path.join(src, n), path.join(dst, n));
    else if (st?.isFile() && src.endsWith('.jsonl')) out.push([src, dst]);
  };
  for (const [src, dst] of pairs) walk(src, dst);
  return out;
}

/**
 * Transcripts and their sizes, by where they land, into the usage store of profile `to` before they go: its account reads
 * only what is written after, as the other account counted the rest (issue 776). Answers the undo for those that did not
 * land (`landed`, given each file and its marked size): their marks go back to what they were.
 */
function markMoved(files: readonly Pair[], to: ProfileId, o: Where): (landed: (file: Pair, size: number) => boolean) => void {
  const store = new UsageStore('claude', usageDir(to, o.base));
  const before = store.readMoved();
  const sizes: Record<string, number> = {};
  for (const [src, dst] of files) {
    const st = fs.statSync(src, { throwIfNoEntry: false });
    if (st) sizes[dst] = st.size;
  }
  store.addMoved(sizes);
  return (landed) => {
    const failed = files.filter((f) => sizes[f[1]] !== undefined && !landed(f, sizes[f[1]]!)).map(([, dst]) => dst);
    store.dropMoved(failed.filter((dst) => before[dst] === undefined));
    store.addMoved(Object.fromEntries(failed.flatMap((dst) => (before[dst] === undefined ? [] : [[dst, before[dst]!]]))));
  };
}

/**
 * `src` to `dst`, merging into a folder already there; what cannot go (a same name, a failed rename) stays and lands in
 * `kept`. A file `replace` allows goes over the target's.
 */
function moveInto(src: string, dst: string, kept: string[], replace: Replace = never): boolean {
  const there = fs.lstatSync(dst, { throwIfNoEntry: false });
  try {
    if (!there || (!there.isDirectory() && replace(src, dst))) {
      fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
      renameRetry(src, dst);
      return true;
    }
    if (there.isDirectory() && fs.lstatSync(src).isDirectory()) {
      let all = true;
      for (const n of fs.readdirSync(src)) all = moveInto(path.join(src, n), path.join(dst, n), kept, replace) && all;
      if (all) fs.rmdirSync(src); // emptied by the moves above
      return all;
    }
  } catch { /* e.g. EXDEV: the folders on two volumes */ }
  kept.push(src);
  return false;
}

/** Which target file a source file may go over: none, an older copy of it, or any (a session's own folders, SESSION_DIRS). */
type Replace = (src: string, dst: string) => boolean;
const never: Replace = () => false;
const always: Replace = () => true;
/** `dst` is an older copy of `src`: a file whose bytes are all `src`'s first ones (an earlier `/nb fork` copied it). */
const older: Replace = (src, dst) => {
  const a = fs.lstatSync(src), b = fs.lstatSync(dst);
  return a.isFile() && b.isFile() && b.size <= a.size && head(src, b.size).equals(fs.readFileSync(dst));
};

/**
 * What under `src` the target already has, as `moveInto` would meet it (a folder merges, so its entries are looked at),
 * but a file `replace` allows.
 */
function clashes(src: string, dst: string, out: string[], replace: Replace = never): void {
  const there = fs.lstatSync(dst, { throwIfNoEntry: false });
  if (!there) return;
  if (there.isDirectory() && fs.lstatSync(src).isDirectory()) for (const n of fs.readdirSync(src)) clashes(path.join(src, n), path.join(dst, n), out, replace);
  else if (!replace(src, dst)) out.push(src);
}

/** The first `n` bytes of `file`. */
function head(file: string, n: number): Buffer {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(n);
    return buf.subarray(0, fs.readSync(fd, buf, 0, n, 0));
  } finally {
    fs.closeSync(fd);
  }
}

/** The nearest folder of `p` that exists (the target's may not yet). */
function existing(p: string): string {
  while (!fs.existsSync(p) && path.dirname(p) !== p) p = path.dirname(p);
  return p;
}

/**
 * What would stop `moveSessions` part-way, checked before anything stops or moves (a move is all or nothing): every
 * entry the target already has, and a source folder on another volume than the target (a rename there fails, EXDEV).
 * `session`: of that Claude session alone, where an older copy of it in the target is no clash (`moveSessions` replaces it).
 */
export function moveBlockers(root: string, from: ProfileId, to: ProfileId, o: Where = {}, session?: string): string[] {
  const a = folders(from, o), b = folders(to, o);
  const out: string[] = [];
  for (const dir of claudeProjects(root, a.claude)) {
    const target = path.join(b.claude, 'projects', path.basename(dir));
    if (fs.statSync(dir).dev !== fs.statSync(existing(target)).dev) out.push(dir);
    else for (const n of picked(dir, session)) clashes(path.join(dir, n), path.join(target, n), out, session === undefined ? never : older);
  }
  for (const [src, dst] of sessionPairs(root, a.claude, b.claude, session).side) clashes(src, dst, out, session === undefined ? never : always);
  return out;
}

/**
 * Whether profile `to` has Claude session `id` of `root` only as an older copy of `from`'s (an earlier `/nb fork` copied
 * it, and its terminal went on), or not at all: then `from`'s is the one to bring over.
 */
export function behind(root: string, id: string, from: ProfileId, to: ProfileId, o: Where = {}): boolean {
  if (!sessionProfile(root, id, [to], o)) return true; // no transcript there: not a session of its own
  const out: string[] = [];
  for (const [src, dst] of sessionPairs(root, folders(from, o).claude, folders(to, o).claude, id).pairs) clashes(src, dst, out, older);
  return !out.length;
}

/**
 * What the source account has not read yet of the transcripts `moveSessions` would move it reads now, so the target's
 * mark is the end of each file (one that fails, or another window's import under way, leaves those bytes uncounted).
 */
export async function countMoving(root: string, from: ProfileId, o: Where = {}, session?: string): Promise<void> {
  const a = folders(from, o).claude;
  const files = transcripts(sessionPairs(root, a, a, session).pairs).map(([src]) => src);
  await importUsage(new UsageStore('claude', usageDir(from, o.base)), { ...claudeSource(path.join(a, 'projects')), files: () => files }).catch(() => false);
}

/**
 * Moves `root`'s sessions from profile `from` to `to`: Claude's project folder (transcripts and their subagent folders),
 * or with `session` that Claude session alone (the `/nb` card), with those sessions' checkpoints and tasks. Counts the
 * transcripts moved; `kept` lists what stayed (a same name, a failed rename: `moveBlockers` foresees those, this guards
 * what it cannot, such as EACCES part-way). `codexKept`: the folder's Codex conversations, which stay where they are
 * (`codex` is always 0; none with `session`).
 */
export async function moveSessions(root: string, from: ProfileId, to: ProfileId, o: Where = {}, session?: string): Promise<{ claude: number; codex: number; codexKept: number; kept: string[] }> {
  await countMoving(root, from, o, session);
  return moveCounted(root, from, to, o, session);
}

/** `moveSessions` once `countMoving` has run, at once (nothing in between: a caller checks what it needs right before). */
export function moveCounted(root: string, from: ProfileId, to: ProfileId, o: Where = {}, session?: string): { claude: number; codex: number; codexKept: number; kept: string[] } {
  const a = folders(from, o), b = folders(to, o);
  const { dirs, pairs, side } = sessionPairs(root, a.claude, b.claude, session);
  const files = transcripts(pairs);
  // with `session` (the /nb card) an older copy of it in the target is replaced, and its own folders' files with it
  const [replace, replaceSide] = session === undefined ? [never, never] : [older, always];
  // one whose place is taken does not move: its mark stays the target's own
  const marked = files.filter(([src, dst]) => !fs.existsSync(dst) || replace(src, dst));
  const undo = markMoved(marked, to, o);
  const kept: string[] = [];
  let claude = 0;
  for (const [src, dst] of pairs) if (moveInto(src, dst, kept, replace) && src.endsWith('.jsonl')) claude++;
  for (const [src, dst] of side) moveInto(src, dst, kept, replaceSide);
  for (const dir of dirs) try { fs.rmdirSync(dir); } catch { /* something stayed */ }
  // a transcript that stayed is not the target's; one that went is no longer the source's
  const went = ([src]: Pair) => !fs.existsSync(src);
  undo(went);
  new UsageStore('claude', usageDir(from, o.base)).dropMoved(marked.filter(went).map(([src]) => src));
  // Codex lists its threads from its own database, which a moved rollout is not in; omp's layout is unverified (issue 781)
  return { claude, codex: 0, codexKept: session === undefined ? codexRollouts(root, a.codex).length : 0, kept };
}

/**
 * Copies Claude session `session` of `root` (its transcript, its subagent folder, its checkpoints and tasks) from profile
 * `from` to `to`, all or nothing: what the target already has comes back and nothing is copied, but an older copy of it
 * (a `/nb fork` before) is brought up to date. The source stays as it is: a `/nb fork`'s terminal goes on writing to it.
 */
export function copySession(root: string, from: ProfileId, to: ProfileId, session: string, o: Where = {}): string[] {
  const a = folders(from, o), b = folders(to, o);
  const { pairs, side } = sessionPairs(root, a.claude, b.claude, session);
  const out: string[] = [];
  for (const [src, dst] of pairs) clashes(src, dst, out, older);
  if (out.length) return out;
  const undo = markMoved(transcripts(pairs), to, o);
  try {
    for (const [src, dst] of [...pairs, ...side]) {
      fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
      fs.cpSync(src, dst, { recursive: true, force: true }); // links copied as links, never followed
    }
  } catch (e) {
    // a file copied has at least the bytes marked (the terminal may have written more since)
    undo(([, dst], size) => (fs.statSync(dst, { throwIfNoEntry: false })?.size ?? -1) >= size);
    throw e;
  }
  return [];
}

/** The first of `ids` whose Claude folder has session `id` of `root` (its transcript); null when none has it. */
export function sessionProfile(root: string, id: string, ids: readonly ProfileId[], o: Where = {}): ProfileId | null {
  if (!SAFE_SESSION_ID.test(id)) return null;
  return ids.find((p) => claudeProjects(root, folders(p, o).claude).some((d) => fs.existsSync(path.join(d, `${id}.jsonl`)))) ?? null;
}

/** The ids of `root`'s sessions under profile `id`: Claude's transcripts, Codex's threads. */
export function sessionsOf(root: string, id: ProfileId, o: Where = {}): { claude: string[]; codex: string[] } {
  const f = folders(id, o);
  const claude = claudeProjects(root, f.claude).flatMap((d) => fs.readdirSync(d).filter((n) => n.endsWith('.jsonl')).map((n) => n.slice(0, -'.jsonl'.length)));
  return { claude, codex: codexRollouts(root, f.codex).map((r) => r.id) };
}

/**
 * A removed project (a profile deleted with its projects): Nota Bene's records of its sessions go to the trash (compaction
 * archives, comments), their seen marks are dropped, and the folder leaves Recent. The recordings are content-addressed
 * attachments every session shares: Clean trashes them once no comment refers to them. Answers what could not be moved.
 */
export function forgetProject(root: string, sessions: { claude: string[]; codex: string[] }, base: string = stateBaseDir(), now = Date.now()): string[] {
  const errors: string[] = [];
  for (const provider of ['claude', 'codex'] as const) {
    const dir = providerStateDir(base, provider);
    const ids = sessions[provider].filter((id) => SAFE_SESSION_ID.test(id));
    if (!ids.length || !fs.existsSync(dir)) continue;
    const trash = (kind: 'history' | 'comments', names: string[]) =>
      errors.push(...moveToTrash(dir, kind, names.filter((n) => fs.existsSync(path.join(dir, kind, n))), now).errors);
    trash('history', ids.map((id) => `${id}.jsonl`));
    trash('comments', ids.flatMap((id) => [`${id}.json`, `${id}.v2.json`]));
    forgetSeen(ids, dir);
  }
  forgetRecent(base, root);
  return errors;
}
