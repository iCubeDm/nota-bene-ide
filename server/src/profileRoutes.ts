// Settings → Profiles' routes (key tier like every route): the list, create and edit, the picture, a project's
// move to another profile and a profile's delete. A delete moves its folders and records to Nota Bene's trash, never erases.
import fs from 'node:fs';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import path from 'node:path';
import { agentOutput } from './agent/bin.ts';
import type { LoginRow } from '@nota-bene/shared';
import type { AgentProvider } from './agent/provider.ts';
import type { CodexLogins } from './codexLogins.ts';
import type { OmpLogins } from './ompLogins.ts';
import { claudeBinary, claudeIdentity, claudeLogin, claudeSignOut, LOGIN_MS } from './agent/claude/login.ts';
import { NamedError, reportError } from './errors.ts';
import type { EventHub } from './hub.ts';
import { json, NO_STORE, only, text } from './http.ts';
import { copyMain as copyMainFolders, type MainFolders } from './profileCopy.ts';
import { forgetProject, moveBlockers, moveSessions, sessionsOf } from './profileMove.ts';
import { claudeAuthEnv, DEFAULT_LOGIN, type LoginAgent, MAIN, PALETTE, profileDirs, type ProfileId, type ProfileStore } from './profiles.ts';
import { projectIconRoutes, type ProjectIconStore } from './projectIcon.ts';
import { randomId, stateBaseDir } from './state.ts';
import { moveToTrash, readJson } from './system.ts';
import { forgetUsage } from './usage/routes.ts';

/**
 * A profile's agents of one provider on this server (server.ts): whether one is at work; a change of the whole profile's,
 * one at a time per profile and provider, its opens of that provider waiting meanwhile. Its `stop` closes those agents,
 * refused (NamedError `busy`) while one works, and answers once their processes are gone; they start again on their
 * sessions once the change is over.
 */
export type ProfileAgents = {
  profileWorking(id: ProfileId, provider: AgentProvider): boolean;
  profileChange<T>(id: ProfileId, provider: AgentProvider, change: (stop: () => Promise<void>) => T | Promise<T>): Promise<T>;
};
/** A folder's agents of this server (server.ts): whether one is at work, and stopping them; `stop` answers what brings them
 *  back on their sessions under the folder's profile of then (`again`), or lets them go. */
export type FolderAgents = { working(root: string): boolean; stop(root: string): Promise<(again: boolean) => Promise<void>> } & Partial<ProfileAgents>;
type SignOut = (provider: 'claude' | 'codex', env: Record<string, string>) => Promise<void>;
type SignOutOf = Parameters<SignOut>;

/**
 * The CLI's own sign-out, run with the profile's folder: Claude keeps its sign-in outside the folder (the keychain).
 * Claude's is the binary its sign-in runs (login.ts), so one installed nowhere else still signs out.
 */
const cliSignOut: SignOut = async (provider, env) => {
  if (provider === 'claude') return claudeSignOut(env, claudeBinary);
  const cmd = process.env.NOTA_BENE_CODEX ?? process.env.CODEX_CLI_PATH ?? 'codex';
  if (await agentOutput(cmd, ['logout'], 15_000, { env: { ...process.env, ...env } }) === null) throw new Error(`${cmd} logout failed`);
};

/** Signs `login` of profile `id` out with its own folders and moves its folder to the trash: what could not be moved. */
export async function dropLogin(base: string, id: ProfileId, login: string, signOut: (env: Record<string, string>) => Promise<void>): Promise<string[]> {
  const errors: string[] = [];
  try { await signOut(claudeAuthEnv(id, login, base)); } catch (e) { errors.push(e instanceof Error ? e.message : String(e)); }
  if (login !== DEFAULT_LOGIN && fs.existsSync(path.join(base, 'logins', id, login))) errors.push(...moveToTrash(base, 'logins', [path.join(id, login)], Date.now()).errors);
  return errors;
}
/**
 * Moves to the trash the login folders no profile records (a sign-in never finished, a deleted profile's): only those
 * untouched for longer than a sign-in waits, so none under way in another window is taken. What could not be moved.
 */
export function trashStrayLogins(profiles: ProfileStore, base: string, now = Date.now()): string[] {
  const root = path.join(base, 'logins');
  const stray: string[] = [];
  const list = (dir: string) => { try { return fs.readdirSync(dir); } catch { return []; } };
  const sweep = (dir: string, known: Set<string>) => {
    for (const login of list(path.join(root, dir))) {
      if (known.has(login)) continue;
      try { if (now - fs.statSync(path.join(root, dir, login)).mtimeMs < LOGIN_MS) continue; } catch { continue; }
      stray.push(path.join(dir, login));
    }
  };
  for (const id of list(root)) {
    const ids = (agent: LoginAgent) => new Set(profiles.get(id) ? profiles.logins(id, agent).map((l) => l.id) : []);
    // a Claude login's id is never `codex`: randomId's are longer
    sweep(id, new Set([...ids('claude'), 'codex']));
    sweep(path.join(id, 'codex'), ids('codex'));
  }
  return stray.length ? moveToTrash(base, 'logins', stray, now).errors : [];
}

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
      if (only('GET', req, res)) route(req, res);
    },
  };
}

/**
 * Built once per server: every page's routes (home's and each agent's, `routes(hub)`) share one queue of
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
  /** the profiles' ChatGPT accounts; none: Settings shows none */
  codex?: CodexLogins;
  /** the profiles' omp accounts; none: Settings shows none */
  omp?: OmpLogins;
}): (hub: EventHub) => Record<string, RequestListener> {
  const copy = o.copyMain ?? ((to: ProfileId) => copyMainFolders(to, undefined, o.base));
  const agents: Required<FolderAgents> = { working: () => false, stop: async () => async () => {}, profileWorking: () => false, profileChange: async (_id, _p, change) => change(async () => {}), ...o.agents };
  const signOut = o.signOut ?? cliSignOut;
  const where = { ...(o.base ? { base: o.base } : {}), ...(o.main ? { main: o.main } : {}) };
  // the changes one at a time: a move and a delete stop agents and move folders another may be moving
  let queue: Promise<unknown> = Promise.resolve();
  const idOf = (req: IncomingMessage) => {
    const id = new URL(req.url ?? '/', 'http://x').searchParams.get('id');
    return id !== null && o.profiles.get(id) ? id : null;
  };
  const base = o.base ?? stateBaseDir();
  const useCodex = (codex: CodexLogins, id: ProfileId, login: string) => agents.profileChange(id, 'codex', async (stop) => {
    codex.check(id, login);
    if (o.profiles.codexPick(id) === login) return;
    await stop();
    codex.use(id, login);
  });
  // Settings' sign-in of a new login, one per profile: a new + Add login replaces it
  const signIns = new Map<ProfileId, { login: string; run: ReturnType<typeof claudeLogin>; recorded: Promise<LoginRow> }>();
  const endSignIn = (id: ProfileId) => {
    signIns.get(id)?.run.stop();
    signIns.delete(id);
  };
  // named from the login's own account record; a second login of an account the profile has is not kept
  const record = async (id: ProfileId, login: string, env: Record<string, string>): Promise<LoginRow> => {
    const who = await claudeIdentity(env, claudeBinary);
    const twin = who && o.profiles.twinOf(id, login, who);
    if (twin) {
      const errors = await dropLogin(base, id, login, (e) => signOut('claude', e));
      if (errors.length) console.error('[logins] a second login of the same account was left:', errors.join(', '));
      throw new NamedError('login-duplicate', twin.name);
    }
    const row = { id: login, name: '', ...(who ?? {}) };
    o.profiles.addLogin(id, row);
    return row;
  };

  return (hub) => {
    const fail = (res: ServerResponse, where: string, e: unknown) => {
      reportError(hub, where, e);
      if (!res.headersSent) text(res, 500, 'internal error', NO_STORE);
    };
    // a refusal the page names (busy, a keychain sign-in, none saved); any other failure only the server's log details
    const codexRefused = (res: ServerResponse, e: unknown) => {
      if (e instanceof NamedError) return json(res, 409, { where: e.where, error: e.message });
      console.error('[logins] ChatGPT:', e);
      json(res, 503, { error: '' });
    };
    // `queued: false`: a sign-in, which may wait minutes on the person, holds up no move or delete
    const post = (route: string, fn: (b: Record<string, unknown>, res: ServerResponse) => unknown | Promise<unknown>, queued = true): RequestListener => (req, res) => {
      if (!only('POST', req, res)) return;
      void readJson(req).then((b) => {
        if (!queued) return fn(b as Record<string, unknown>, res);
        const run = queue.then(() => fn(b as Record<string, unknown>, res));
        queue = run.catch(() => {});
        return run;
      }).catch((e: unknown) => (e instanceof SyntaxError || (e instanceof Error && e.message === 'body too large') ? text(res, 400, 'bad request', NO_STORE) : fail(res, route, e)));
    };
    return {
      '/system/profiles': (req, res) => {
        if (!only('GET', req, res)) return;
        try {
          void (o.codex?.installed() ?? Promise.resolve(false)).then((codex) => json(res, 200, {
            profiles: o.profiles.list().map(({ codexLogins: _, codexPick: __, ...p }) => {
              const folders = o.profiles.foldersOf(p.id);
              return {
                ...p, logins: o.profiles.logins(p.id), folder: profileDirs(p.id, o.base)?.claude ?? null, codex: codex ? o.codex!.inventory(p.id) : null,
                folders: folders.length, claudeInUse: [...new Set(folders.map((f) => o.profiles.pick(f)))],
              };
            }),
          })).catch((e: unknown) => fail(res, '/system/profiles', e));
        } catch (e) {
          fail(res, '/system/profiles', e);
        }
      },

      // `id` edits that profile (any `copyMain` is ignored); without it a new one is made, and `copyMain` fills it from main
      '/system/profiles/save': post('/system/profiles/save', (b, res) => {
        const name = typeof b.name === 'string' ? b.name.trim() : '';
        if (!name || name.length > NAME_MAX || typeof b.colour !== 'string' || !PALETTE.includes(b.colour) || (b.id !== undefined && typeof b.id !== 'string')) return text(res, 400, 'bad request', NO_STORE);
        if (b.id !== undefined && !o.profiles.get(b.id)) return text(res, 404, 'no such profile', NO_STORE);
        if (o.profiles.list().some((p) => p.id !== b.id && p.name.toLowerCase() === name.toLowerCase())) return text(res, 400, 'name taken', NO_STORE);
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
          if (fs.existsSync(path.join(base, 'profiles', created.id))) moveToTrash(base, 'profiles', [created.id], Date.now());
          return text(res, 500, 'copy failed', NO_STORE);
        }
        // what main has that the copy left out (a sign-in file, a link outside it), for the page to show
        json(res, 200, { ...created, skipped });
      }),

      // a project to another profile with its conversations: its agents stop, the sessions move, the folder is assigned, and
      // they come back on their sessions under the new profile (an agent keeps the env it started with)
      '/system/profiles/move': post('/system/profiles/move', async (b, res) => {
        if (typeof b.root !== 'string' || !path.isAbsolute(b.root) || typeof b.id !== 'string') return text(res, 400, 'bad request', NO_STORE);
        const root = b.root, to = b.id;
        if (!o.profiles.get(to)) return text(res, 404, 'no such profile', NO_STORE);
        const from = o.profiles.profileOf(root);
        if (from === to) return json(res, 200, { moved: NONE, codexKept: 0 });
        if (agents.working(root)) return text(res, 409, 'busy', NO_STORE);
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
        if (typeof b.id !== 'string' || (b.projects !== 'main' && b.projects !== 'remove')) return text(res, 400, 'bad request', NO_STORE);
        if (b.id === MAIN) return text(res, 400, 'the main profile cannot be deleted', NO_STORE);
        const id = b.id, toMain = b.projects === 'main';
        if (!o.profiles.get(id)) return text(res, 404, 'no such profile', NO_STORE);
        const folders = o.profiles.foldersOf(id);
        if (folders.some((f) => agents.working(f))) return text(res, 409, 'busy', NO_STORE);
        const codexKept = toMain ? folders.reduce((n, f) => n + sessionsOf(f, id, where).codex.length, 0) : 0;
        if (codexKept) return json(res, 409, { codexKept });
        const blocked = toMain ? folders.flatMap((f) => moveBlockers(f, id, MAIN, where)) : [];
        if (blocked.length) return json(res, 409, { kept: blocked });
        endSignIn(id); // approved later, it would sign in to a folder in the trash
        const backs: ((again: boolean) => Promise<void>)[] = [];
        const moved = { ...NONE };
        let done = false;
        try {
          for (const f of folders) backs.push(await agents.stop(f)); // a stop that fails brings back the ones before it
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
          const added = o.profiles.logins(id).filter((l) => l.id !== DEFAULT_LOGIN).map((l): SignOutOf => ['claude', claudeAuthEnv(id, l.id, base)]);
          // a ChatGPT account's saved copy: the active one is CODEX_HOME's
          const saved = o.profiles.logins(id, 'codex').map((l) => path.join(base, 'logins', id, 'codex', l.id))
            .filter((dir) => fs.existsSync(path.join(dir, 'auth.json'))).map((dir): SignOutOf => ['codex', { CODEX_HOME: dir }]);
          for (const [provider, env] of [['claude', { CLAUDE_CONFIG_DIR: dirs.claude }], ...added, ['codex', { CODEX_HOME: dirs.codex }], ...saved] satisfies SignOutOf[]) {
            try { await signOut(provider, env); } catch (e) { reportError(hub, '/system/profiles/delete', e); }
          }
          const now = Date.now();
          if (fs.existsSync(path.join(base, 'profiles', id))) errors.push(...moveToTrash(base, 'profiles', [id], now).errors);
          if (fs.existsSync(path.join(base, 'logins', id))) errors.push(...moveToTrash(base, 'logins', [id], now).errors);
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

      // a new Claude login of profile `id`: its link; the login is recorded once signed in (by its code or this computer's browser)
      '/system/profiles/logins/add': post('/system/profiles/logins/add', async (b, res) => {
        if (typeof b.id !== 'string') return text(res, 400, 'bad request', NO_STORE);
        const id = b.id;
        if (!o.profiles.get(id)) return text(res, 404, 'no such profile', NO_STORE);
        const login = randomId();
        const env = claudeAuthEnv(id, login, base);
        const run = claudeLogin(claudeBinary, () => env);
        let signedIn!: (row: Promise<LoginRow>) => void;
        const recorded = new Promise<LoginRow>((ok) => { signedIn = ok; });
        // signed in by the browser, no code awaits it
        recorded.catch((e: unknown) => reportError(hub, e instanceof NamedError ? e.where : '/system/profiles/logins/add', e));
        endSignIn(id);
        const entry = { login, run, recorded };
        signIns.set(id, entry);
        try {
          const { url } = await run.start(() => {
            if (signIns.get(id) === entry) signIns.delete(id);
            signedIn(record(id, login, env));
          });
          json(res, 200, { login, url });
        } catch (e) {
          json(res, 503, { error: e instanceof Error ? e.message : String(e) });
        }
      }, false),

      '/system/profiles/logins/code': post('/system/profiles/logins/code', async (b, res) => {
        if (typeof b.id !== 'string' || typeof b.login !== 'string' || typeof b.code !== 'string') return text(res, 400, 'bad request', NO_STORE);
        const s = signIns.get(b.id);
        if (!s || s.login !== b.login) return text(res, 404, 'no sign-in under way', NO_STORE);
        try {
          await s.run.code(b.code);
          json(res, 200, { login: await s.recorded });
        } catch (e) {
          if (e instanceof NamedError) json(res, 409, { where: e.where, error: e.message });
          else json(res, 503, { error: e instanceof Error ? e.message : String(e) });
        } finally {
          if (signIns.get(b.id) === s) signIns.delete(b.id);
        }
      }, false),

      // signs a login out with its own storage and forgets it; an added one's folder goes to the trash. Main's own login is
      // the person's: never signed out here
      '/system/profiles/logins/remove': post('/system/profiles/logins/remove', async (b, res) => {
        if (typeof b.id !== 'string' || typeof b.login !== 'string') return text(res, 400, 'bad request', NO_STORE);
        const id = b.id, login = b.login;
        if (!o.profiles.get(id) || !o.profiles.logins(id).some((l) => l.id === login)) return text(res, 404, 'no such login', NO_STORE);
        if (id === MAIN && login === DEFAULT_LOGIN) return text(res, 400, "main's own login is signed out in Claude Code", NO_STORE);
        const errors = await dropLogin(base, id, login, (env) => signOut('claude', env));
        if (errors.length) reportError(hub, '/system/profiles/logins/remove', new Error(errors.join(', ')));
        o.profiles.removeLogin(id, login);
        json(res, 200, {});
      }),

      // a new ChatGPT account of profile `id`: its link; recorded once signed in by this computer's browser, and switched to
      // only when the profile has no sign-in at all
      '/system/profiles/codex/add': post('/system/profiles/codex/add', async (b, res) => {
        if (typeof b.id !== 'string') return text(res, 400, 'bad request', NO_STORE);
        const id = b.id, codex = o.codex;
        if (!codex || !o.profiles.get(id)) return text(res, 404, 'no such profile', NO_STORE);
        const first = (login: string) => {
          // in the queue: a switch or another first account queued before may have signed the profile in meanwhile
          const run = queue.then(() => (codex.live(id) ? undefined : useCodex(codex, id, login))).catch((e: unknown) =>
            reportError(hub, '/system/profiles/codex/add', new Error(`not switched to ${login}: ${e instanceof NamedError ? e.where : e instanceof Error ? e.message : String(e)}`)));
          queue = run;
        };
        try {
          const added = codex.add(id, (e) => {
            if (e) reportError(hub, e instanceof NamedError ? e.where : '/system/profiles/codex/add', e);
            else void added.then(({ login }) => first(login));
          });
          json(res, 200, await added);
        } catch (e) {
          codexRefused(res, e);
        }
      }, false),

      // ends the sign-in under way of profile `id`, whichever agent's: a page that cancels it adds nothing later
      '/system/profiles/cancel': post('/system/profiles/cancel', (b, res) => {
        if (typeof b.id !== 'string') return text(res, 400, 'bad request', NO_STORE);
        endSignIn(b.id);
        o.codex?.cancel(b.id);
        o.omp?.cancel(b.id);
        json(res, 200, {});
      }, false),

      // every Codex agent of the profile goes on the account: refused while one works; they stop, their processes gone (none
      // writes the old tokens after the swap), and start again on whatever auth.json the swap leaves
      '/system/profiles/codex/use': post('/system/profiles/codex/use', async (b, res) => {
        if (typeof b.id !== 'string' || typeof b.login !== 'string') return text(res, 400, 'bad request', NO_STORE);
        const id = b.id, login = b.login, codex = o.codex;
        if (!codex || !o.profiles.get(id) || !o.profiles.logins(id, 'codex').some((l) => l.id === login)) return text(res, 404, 'no such login', NO_STORE);
        try {
          await useCodex(codex, id, login);
        } catch (e) {
          return codexRefused(res, e);
        }
        json(res, 200, { current: login });
      }),

      // signs an account out and forgets it; the active one leaves the profile signed out of Codex, its agents restarted so
      // none keeps its tokens. Personal's own is the person's: never signed out here
      '/system/profiles/codex/remove': post('/system/profiles/codex/remove', async (b, res) => {
        if (typeof b.id !== 'string' || typeof b.login !== 'string') return text(res, 400, 'bad request', NO_STORE);
        const id = b.id, login = b.login, codex = o.codex;
        if (!codex || !o.profiles.get(id) || !o.profiles.logins(id, 'codex').some((l) => l.id === login)) return text(res, 404, 'no such login', NO_STORE);
        if (id === MAIN && login === DEFAULT_LOGIN) return text(res, 400, "main's own account is signed out in Codex", NO_STORE);
        try {
          await agents.profileChange(id, 'codex', async (stop) => {
            if (o.profiles.codexPick(id) === login) await stop();
            const errors = await codex.remove(id, login);
            if (errors.length) reportError(hub, '/system/profiles/codex/remove', new Error(errors.join(', ')));
          });
        } catch (e) {
          return codexRefused(res, e);
        }
        json(res, 200, {});
      }),

      // omp's providers and the accounts it keeps for profile `id`: null when omp is not installed
      '/system/profiles/omp': (req, res) => {
        if (!only('GET', req, res)) return;
        const id = idOf(req);
        if (id === null) return text(res, 404, 'no such profile', NO_STORE);
        if (!o.omp) return json(res, 200, null);
        o.omp.inventory(id).then((inv) => json(res, 200, inv), (e: unknown) => json(res, 503, { error: e instanceof Error ? e.message : String(e) }));
      },

      // signs profile `id` into an omp provider: omp's link (null: signed in without one); omp keeps the account
      '/system/profiles/omp/login': post('/system/profiles/omp/login', async (b, res) => {
        if (typeof b.id !== 'string' || typeof b.provider !== 'string') return text(res, 400, 'bad request', NO_STORE);
        if (!o.omp || !o.profiles.get(b.id)) return text(res, 404, 'no such profile', NO_STORE);
        try {
          json(res, 200, await o.omp.login(b.id, b.provider, (e) => { if (e) reportError(hub, '/system/profiles/omp/login', e); }));
        } catch (e) {
          json(res, 503, { error: e instanceof Error ? e.message : String(e) });
        }
      }, false),

      '/system/profiles/omp/code': post('/system/profiles/omp/code', async (b, res) => {
        if (typeof b.id !== 'string' || typeof b.code !== 'string') return text(res, 400, 'bad request', NO_STORE);
        if (!o.omp?.signingIn(b.id)) return text(res, 404, 'no sign-in under way', NO_STORE);
        try {
          await o.omp.code(b.id, b.code);
          json(res, 200, {});
        } catch (e) {
          json(res, 503, { error: e instanceof Error ? e.message : String(e) });
        }
      }, false),

      '/system/profiles/omp/logout': post('/system/profiles/omp/logout', async (b, res) => {
        const { id, provider, credential } = b;
        if (typeof id !== 'string' || typeof provider !== 'string' || (typeof credential !== 'string' && typeof credential !== 'number')) return text(res, 400, 'bad request', NO_STORE);
        if (!o.omp || !o.profiles.get(id)) return text(res, 404, 'no such profile', NO_STORE);
        try {
          await o.omp.logout(id, provider, credential);
          json(res, 200, {});
        } catch (e) {
          json(res, 503, { error: e instanceof Error ? e.message : String(e) });
        }
      }),

      ...projectIconRoutes({
        path: '/system/profiles/icon', store: o.icons, hub, root: idOf,
        changed: (id, version) => void o.profiles.update(id, version ? { icon: version } : { icon: undefined }),
      }),
    };
  };
}
