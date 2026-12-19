// Settings → Profiles' routes (issue 776, key tier like every route): the list, create and edit, the picture, a project's
// move to another profile and a profile's delete. A delete moves its folders and records to Nota Bene's trash, never erases.
import fs from 'node:fs';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import path from 'node:path';
import { agentOutput } from './agent/bin.ts';
import { claudeBinary } from './agent/claude/login.ts';
import { reportError } from './errors.ts';
import type { EventHub } from './hub.ts';
import { copyMain as copyMainFolders, type MainFolders } from './profileCopy.ts';
import { forgetProject, moveBlockers, moveSessions, sessionsOf } from './profileMove.ts';
import { MAIN, PALETTE, profileDirs, type ProfileId, type ProfileStore } from './profiles.ts';
import { projectIconRoutes, type ProjectIconStore } from './projectIcon.ts';
import { stateBaseDir } from './state.ts';
import { moveToTrash, readJson } from './system.ts';
import { forgetUsage } from './usage/routes.ts';

function send(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' });
  res.end(body);
}
const json = (res: ServerResponse, status: number, body: unknown) => send(res, status, 'application/json', JSON.stringify(body));
const text = (res: ServerResponse, status: number, body: string) => send(res, status, 'text/plain', body);

/** A folder's agents of this server (server.ts): whether one is at work, and stopping them; `stop` answers what brings them
 *  back on their sessions under the folder's profile of then (`again`), or lets them go. */
export type FolderAgents = { working(root: string): boolean; stop(root: string): Promise<(again: boolean) => Promise<void>> };
type SignOut = (provider: 'claude' | 'codex', env: Record<string, string>) => Promise<void>;

/**
 * The CLI's own sign-out, run with the profile's folder: Claude keeps its sign-in outside the folder (the keychain).
 * Claude's is the binary its sign-in runs (login.ts), so one installed nowhere else still signs out.
 */
const SIGN_OUT: Record<Parameters<SignOut>[0], () => [string, string[]]> = {
  claude: () => [claudeBinary() ?? 'claude', ['auth', 'logout']],
  codex: () => [process.env.NOTA_BENE_CODEX ?? process.env.CODEX_CLI_PATH ?? 'codex', ['logout']],
};
const cliSignOut: SignOut = async (provider, env) => {
  const [cmd, args] = SIGN_OUT[provider]();
  if (await agentOutput(cmd, args, 15_000, { env: { ...process.env, ...env } }) === null) throw new Error(`${cmd} ${args.join(' ')} failed`);
};
const NONE = { claude: 0, codex: 0 };
/** A profile name's longest, in UTF-16 units as the page's input counts them. */
const NAME_MAX = 64;

/** The window's own profile's picture, read only (the phone draws it next to the window); 404 when it has none. */
export function profileIconRoute(o: { store: ProjectIconStore; profiles: ProfileStore; root: () => string; hub?: EventHub }): Record<string, RequestListener> {
  const route = projectIconRoutes({
    path: '/profile-icon', store: o.store, ...(o.hub ? { hub: o.hub } : {}),
    root: () => {
      try {
        const id = o.profiles.profileOf(o.root());
        return id === 'missing' ? null : id;
      } catch {
        return null; // a folder that cannot be resolved has no profile
      }
    },
  })['/profile-icon']!;
  return {
    '/profile-icon': (req, res) => {
      if (req.method === 'GET' || req.method === 'HEAD') return route(req, res);
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD' });
      res.end('method not allowed');
    },
  };
}

/**
 * Built once per server: every page's routes (home's and each agent's, `routes(hub)`, issue 776) share one queue of
 * changes, and report to the page that asked.
 */
export function profileRoutes(o: {
  profiles: ProfileStore;
  /** the pictures, under `<base>/profile-icons`: a delete moves its picture to `<base>/trash/` */
  icons: ProjectIconStore;
  /** what `copyMain: true` runs for a new profile; default: the real main folders (tests pass their own) */
  copyMain?: (to: ProfileId) => string[];
  /** the state folder the profiles' folders are under; default: the server's */
  base?: string;
  /** the main profile's folders, where its sessions are; default: the server's own (tests pass their own) */
  main?: MainFolders;
  /** this server's agents of a folder; default: none */
  agents?: FolderAgents;
  /** signs a deleted profile out of a CLI, its folder in `env`; default: `claude auth logout`, `codex logout` */
  signOut?: SignOut;
}): (hub: EventHub) => Record<string, RequestListener> {
  const copy = o.copyMain ?? ((to: ProfileId) => copyMainFolders(to, undefined, o.base));
  const agents = o.agents ?? { working: () => false, stop: async () => async () => {} };
  const signOut = o.signOut ?? cliSignOut;
  const where = { ...(o.base ? { base: o.base } : {}), ...(o.main ? { main: o.main } : {}) };
  // the changes one at a time: a move and a delete stop agents and move folders another may be moving
  let queue: Promise<unknown> = Promise.resolve();
  const idOf = (req: IncomingMessage) => {
    const id = new URL(req.url ?? '/', 'http://x').searchParams.get('id');
    return id !== null && o.profiles.get(id) ? id : null;
  };

  return (hub) => {
    const fail = (res: ServerResponse, where: string, e: unknown) => {
      reportError(hub, where, e);
      if (!res.headersSent) text(res, 500, 'internal error');
    };
    const post = (route: string, fn: (b: Record<string, unknown>, res: ServerResponse) => unknown | Promise<unknown>): RequestListener => (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'POST' });
        return void res.end('method not allowed');
      }
      void readJson(req).then((b) => {
        const run = queue.then(() => fn(b as Record<string, unknown>, res));
        queue = run.catch(() => {});
        return run;
      }).catch((e: unknown) => (e instanceof SyntaxError || (e instanceof Error && e.message === 'body too large') ? text(res, 400, 'bad request') : fail(res, route, e)));
    };
    return {
      '/system/profiles': (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD' });
          return void res.end('method not allowed');
        }
        try {
          json(res, 200, { profiles: o.profiles.list().map((p) => ({ ...p, folder: profileDirs(p.id, o.base)?.claude ?? null })) });
        } catch (e) {
          fail(res, '/system/profiles', e);
        }
      },

      // `id` edits that profile (any `copyMain` is ignored); without it a new one is made, and `copyMain` fills it from main
      '/system/profiles/save': post('/system/profiles/save', (b, res) => {
        const name = typeof b.name === 'string' ? b.name.trim() : '';
        if (!name || name.length > NAME_MAX || typeof b.colour !== 'string' || !PALETTE.includes(b.colour) || (b.id !== undefined && typeof b.id !== 'string')) return text(res, 400, 'bad request');
        if (b.id !== undefined && !o.profiles.get(b.id)) return text(res, 404, 'no such profile');
        if (o.profiles.list().some((p) => p.id !== b.id && p.name.toLowerCase() === name.toLowerCase())) return text(res, 400, 'name taken');
        if (b.id !== undefined) return json(res, 200, o.profiles.update(b.id, { name, colour: b.colour }));
        const created = o.profiles.create({ name, colour: b.colour });
        if (b.copyMain !== true) return json(res, 200, created);
        let skipped: string[];
        // a copy that failed makes no profile: the record goes, what it copied goes to the trash (never erased)
        try {
          skipped = copy(created.id);
        } catch (e) {
          console.error('[/system/profiles/save]', e);
          o.profiles.remove(created.id);
          const base = o.base ?? stateBaseDir();
          if (fs.existsSync(path.join(base, 'profiles', created.id))) moveToTrash(base, 'profiles', [created.id], Date.now());
          return text(res, 500, 'copy failed');
        }
        // what main has that the copy left out (a sign-in file, a link outside it), for the page to show
        json(res, 200, { ...created, skipped });
      }),

      // a project to another profile with its conversations: its agents stop, the sessions move, the folder is assigned, and
      // they come back on their sessions under the new profile (an agent keeps the env it started with, issue 776)
      '/system/profiles/move': post('/system/profiles/move', async (b, res) => {
        if (typeof b.root !== 'string' || !path.isAbsolute(b.root) || typeof b.id !== 'string') return text(res, 400, 'bad request');
        const root = b.root, to = b.id;
        if (!o.profiles.get(to)) return text(res, 404, 'no such profile');
        const from = o.profiles.profileOf(root);
        if (from === to) return json(res, 200, { moved: NONE, codexKept: 0 });
        if (agents.working(root)) return text(res, 409, 'busy');
        const blocked = from === 'missing' ? [] : moveBlockers(root, from, to, where);
        if (blocked.length) return json(res, 409, { kept: blocked });
        const back = await agents.stop(root);
        let r = { ...NONE, codexKept: 0, kept: [] as string[] };
        try {
          if (from !== 'missing') r = await moveSessions(root, from, to, where); // a gone profile's sessions went with it
          o.profiles.assign(root, to);
        } finally {
          await back(true);
        }
        // what a failure the pre-scan cannot foresee (EACCES part-way) left in the source profile is reported
        if (r.kept.length) reportError(hub, '/system/profiles/move', new Error(`left in place: ${r.kept.join(', ')}`));
        json(res, 200, { moved: { claude: r.claude, codex: r.codex }, codexKept: r.codexKept });
      }),

      // `projects`: `main` moves the profile's projects with their sessions to main; `remove` forgets them, their sessions
      // going to the trash with the profile's folder, and their records: reopened, they are new (their profile is chosen
      // again, never fixed to main unasked). With `main` its folders are main's after. `main` stops at 409 before
      // anything stops or moves while a session of its projects cannot move: a Codex one (none moves), a name main already
      // has, another volume. Then its sign-ins are signed out (a failure is reported, the delete goes on)
      '/system/profiles/delete': post('/system/profiles/delete', async (b, res) => {
        if (typeof b.id !== 'string' || (b.projects !== 'main' && b.projects !== 'remove')) return text(res, 400, 'bad request');
        if (b.id === MAIN) return text(res, 400, 'the main profile cannot be deleted');
        const id = b.id, toMain = b.projects === 'main';
        if (!o.profiles.get(id)) return text(res, 404, 'no such profile');
        const folders = o.profiles.foldersOf(id);
        if (folders.some((f) => agents.working(f))) return text(res, 409, 'busy');
        const codexKept = toMain ? folders.reduce((n, f) => n + sessionsOf(f, id, where).codex.length, 0) : 0;
        if (codexKept) return json(res, 409, { codexKept });
        const blocked = toMain ? folders.flatMap((f) => moveBlockers(f, id, MAIN, where)) : [];
        if (blocked.length) return json(res, 409, { kept: blocked });
        const backs: ((again: boolean) => Promise<void>)[] = [];
        const moved = { ...NONE };
        let done = false;
        try {
          for (const f of folders) backs.push(await agents.stop(f)); // a stop that fails brings back the ones before it
          const base = o.base ?? stateBaseDir();
          const errors: string[] = [];
          const kept: string[] = [];
          for (const f of folders) {
            if (toMain) {
              const m = await moveSessions(f, id, MAIN, where);
              moved.claude += m.claude;
              kept.push(...m.kept);
              if (!m.kept.length) o.profiles.assign(f, MAIN); // one that left something stays in the profile, with it
            } else {
              errors.push(...forgetProject(f, id, o.profiles.list().map((p) => p.id).filter((p) => p !== id), where, base));
            }
          }
          if (kept.length) return json(res, 409, { kept, moved });
          const dirs = profileDirs(id, o.base)!;
          for (const [provider, env] of [['claude', { CLAUDE_CONFIG_DIR: dirs.claude }], ['codex', { CODEX_HOME: dirs.codex }]] as const) {
            try { await signOut(provider, env); } catch (e) { reportError(hub, '/system/profiles/delete', e); }
          }
          const now = Date.now();
          if (fs.existsSync(path.join(base, 'profiles', id))) errors.push(...moveToTrash(base, 'profiles', [id], now).errors);
          errors.push(...moveToTrash(base, 'profile-icons', o.icons.files(id), now).errors);
          if (errors.length) reportError(hub, '/system/profiles/delete', new Error(`not moved to the trash: ${errors.join(', ')}`));
          // forgotten folders lose their record only with the profile's end, in one write: a step that failed before leaves
          // them in the profile, so their agents come back under it, never under main
          o.profiles.remove(id, toMain ? [] : folders);
          forgetUsage(id);
          done = true;
        } finally {
          for (const back of backs) await back(toMain || !done); // a delete that failed part-way leaves the profile: they come back
        }
        json(res, 200, { moved });
      }),

      ...projectIconRoutes({
        path: '/system/profiles/icon', store: o.icons, hub, root: idOf,
        changed: (id, version) => void o.profiles.update(id, version ? { icon: version } : { icon: undefined }),
      }),
    };
  };
}
