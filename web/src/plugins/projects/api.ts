// The project switcher's and the starter's client side: the server routes of server/src/projectRoutes.ts, their answer
// types (mirrored: the web does not import from server/), the polled list, and the move of this tab to another window.
import { useEffect, useRef, useState } from 'react';
import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import type { AgentProvider, Interaction, InteractionAnswer, ProfileTag } from '@nota-bene/shared';
import { t, defineResource, repository, routes, toast, useResource, remotePage, type RootState, send } from '@/sdk';

export type { ProfileTag };
export type Provider = AgentProvider;
export type ProjectState = 'working' | 'waiting' | 'idle' | 'restarting' | 'silent';
export type LastMessage = { role: 'user' | 'assistant'; text: string; at?: number };
/** An agent's open ask, its input clipped (server/src/session/permissions.ts) */
export type OpenAsk = { id: string; toolName: string; input: Record<string, unknown>; prompt?: Interaction };
export type RunningRow = {
  provider: Provider; port: number; root: string; title: string | null; session: string | null; state: ProjectState; current: boolean; clients: number;
  /** final replies of its session the person has not seen (server/src/seen.ts) */
  unseen: number;
  last: LastMessage | null;
  /** issue 297: a window of a paired computer (its host id and name), opened through this computer's connector */
  remote?: { host: string; name: string };
  /** epic 383: an agent the server on `port` opened beside its window's (`provider` is that agent's) */
  agent?: string;
  /** issue 651: its open asks, oldest first: only an agent of this page's server, which answers them (answerAsk) */
  asks?: OpenAsk[];
  /** issue 776: the profile of its folder; absent from an older computer's rows, or when it cannot be resolved */
  profile?: ProfileTag;
};
/** A row as the switcher's routes take it back: a window, or a server's agent by its id. */
export const rowRef = (w: RunningRow): { provider: Provider; port: number; root: string; agent?: string } =>
  ({ provider: w.provider, port: w.port, root: w.root, ...(w.agent ? { agent: w.agent } : {}) });
type RecentRow = { root: string; provider: Provider; at: number; running: boolean; profile?: ProfileTag };
export type ProjectsList = { running: RunningRow[]; recent: RecentRow[]; /** folders removed from Recent: out of this window's history too */ hidden?: string[] };

export const PROVIDER_LABEL: Record<Provider, string> = { claude: 'Claude', codex: 'Codex', omp: 'omp' };

/** The move to another window: the login URL is used here and nowhere else. A seam for the tests (jsdom cannot navigate). */
export const nav = { go: (url: string): void => location.assign(url) };

/**
 * Calls `f` when Back (or Forward) brings this page from the back/forward cache, as it was when the tab left it for
 * another window (issue 449); returns the unsubscribe.
 */
export function onPageRestore(f: () => void): () => void {
  const h = (e: PageTransitionEvent) => { if (e.persisted) f(); };
  window.addEventListener('pageshow', h);
  return () => window.removeEventListener('pageshow', h);
}

/** The switcher's menu, open or closed from anywhere (Alt+P); the home page's Projects panel (issue 651). */
export const projectsSlice = createSlice({
  name: 'projects',
  initialState: { menu: false, panel: true },
  reducers: {
    setProjectsMenu: (s, a: PayloadAction<boolean>) => void (s.menu = a.payload),
    setProjectsPanel: (s, a: PayloadAction<boolean>) => void (s.panel = a.payload),
  },
});
export const { setProjectsMenu, setProjectsPanel } = projectsSlice.actions;
export const selectProjectsMenu = (s: RootState): boolean => s.projects.menu;
export const selectProjectsPanel = (s: RootState): boolean => s.projects.panel;

const isList = (v: unknown): v is ProjectsList =>
  !!v && typeof v === 'object' && Array.isArray((v as ProjectsList).running) && Array.isArray((v as ProjectsList).recent);

const EMPTY: ProjectsList = { running: [], recent: [] };
// GET /system/projects, one poll for the page however many parts show it (the header's switcher, the rail): every 3 s
// while any of them is `active` (the menu is open, the rail shows) and the window has the focus, every 10 s otherwise;
// never while the page is hidden. A request that does not answer in 8 s, or by the next poll, is given up.
export const projectsResource = defineResource<void, ProjectsList>({
  id: 'projects.list',
  key: () => '',
  route: () => routes.systemProjects(),
  timeout: 8000,
  // a malformed answer is an empty list
  parse: (text) => { const j: unknown = JSON.parse(text); return isList(j) ? j : EMPTY; },
});

/** GET /system/agents: the agents installed on this computer, and the one a new project starts with. Read when asked, no poll. */
export const installedResource = defineResource<void, { agents: Provider[]; default?: Provider }>({
  id: 'projects.installed',
  key: () => '',
  route: () => routes.systemAgents(),
  parse: (text) => {
    const j = JSON.parse(text) as { agents?: Provider[]; default?: Provider };
    if (!Array.isArray(j?.agents)) throw new Error('bad /system/agents answer');
    return { agents: j.agents, ...(j.default ? { default: j.default } : {}) };
  },
});

/** GET /system/profiles (issue 776): this computer's profiles; `folder` is where a non-main one keeps its Claude login. Read when asked, no poll. */
export type Profile = { id: string; name: string; colour: string; icon?: string; folder: string | null };
export const profilesResource = defineResource<void, Profile[]>({
  id: 'projects.profiles',
  key: () => '',
  route: () => routes.systemProfiles(),
  // a malformed answer is no profiles
  parse: (text) => { const j = JSON.parse(text) as { profiles?: unknown }; return Array.isArray(j?.profiles) ? (j.profiles as Profile[]) : []; },
});
/** This computer's profiles; none until they are read. Fewer than two: nothing of profiles shows. */
export const useProfiles = (): Profile[] => useResource(profilesResource, undefined).data ?? NO_PROFILES;
const NO_PROFILES: Profile[] = [];

const hasFocus = () => typeof document.hasFocus !== 'function' || document.hasFocus();

/** The projects list, shared: `active` asks for the 3 s poll while it holds; a change of it loads at once. */
export function useProjects(active: boolean): { data: ProjectsList | null; reload(): void } {
  const [focused, setFocused] = useState(hasFocus);
  useEffect(() => {
    const f = () => setFocused(hasFocus());
    window.addEventListener('focus', f);
    window.addEventListener('blur', f);
    return () => { window.removeEventListener('focus', f); window.removeEventListener('blur', f); };
  }, []);
  const { data, failed, refresh } = useResource(projectsResource, undefined, { every: active && focused ? 3000 : 10_000 });
  const was = useRef(active);
  useEffect(() => {
    if (was.current === active) return;
    was.current = active;
    refresh();
  }, [active, refresh]);
  // issue 449: Back to a page this tab left for another window brings it from the back/forward cache with the list it
  // had then; a page restored hidden reads once it shows (the repository's pause)
  useEffect(() => onPageRestore(refresh), [refresh]);
  // a refusal keeps the last list; with none yet it is an empty one
  return { data: data ?? (failed ? EMPTY : null), reload: refresh };
}

/** The server's fixed refusals (server/src/projects.ts, projectRoutes.ts), in the page's language; any other text as it is. */
const REASONS = {
  'no such window': 'whyNoWindow', 'window not answering': 'whyNotAnswering', 'not a folder': 'whyNotFolder', 'not readable': 'whyNotReadable',
  'not writable': 'whyNotWritable', 'git init failed': 'whyGitInit', 'bad request': 'whyBadRequest', 'bad answer': 'whyBadRequest',
  exists: 'startExists', refused: 'whyRefused', 'copy failed': 'whyCopyFailed',
  "This folder's profile is gone. Move the project to a profile from its Profile menu in the project list.": 'whyProfileGone',
} as const;
export const reasonText = (why: string): string => (why in REASONS ? t(REASONS[why as keyof typeof REASONS]) : why);

/**
 * Why another computer's window did not open (issue 297): the connector's refusals (POST /system/remote/open) and the codes
 * a desktop proxy sends back with a failed switch (`/?enter=<code>`, server/src/remote/proxy.ts). Anything else is the
 * generic failure, never its raw text.
 */
const REMOTE_WHY = {
  'no such window': 'whyNoWindow', 'no-window': 'whyNoWindow', 'not-answering': 'whyNotAnswering', 'not connected': 'whyNotConnected',
  'not-connected': 'whyNotConnected', 'not running': 'whyNotConnected', login: 'whyNotLoggedIn',
} as const;
const remoteWhy = (why: unknown): string => t(typeof why === 'string' && why in REMOTE_WHY ? REMOTE_WHY[why as keyof typeof REMOTE_WHY] : 'whyRemoteFailed');

/** A switch from another computer's page that came back (`?enter=<code>`): says why once, and takes the code off the address. */
export function enterFailure(loc: Location = location, hist: History = history): void {
  const code = new URLSearchParams(loc.search).get('enter');
  if (code === null) return;
  hist.replaceState(null, '', loc.pathname + loc.hash);
  toast(t('projEnterFailed', remoteWhy(code)), '');
}

/** A failed answer's reason: the server's short text, or the status. */
export const reasonOf = async (r: Response): Promise<string> => (await r.text().catch(() => '')).trim() || String(r.status);

/** Removes a folder from Recent (POST /system/projects/forget): null, or the reason it failed. */
export async function forgetRecent(root: string): Promise<string | null> {
  try {
    const r = await send(routes.systemProjects('forget'), { root });
    return r.ok ? null : reasonOf(r);
  } catch {
    return 'window not answering';
  }
}

/**
 * Moves this tab to the window of `row`, logged in (that window opens `session` when given); a refusal is a toast and the tab
 * stays (false). Another computer's window opens through this computer's connector (POST /system/remote/open). From such a
 * window's page (issue 297) the move is a navigation to its proxy's `/system/remote/enter`, whose redirect carries the
 * login: page code there never holds a credential of this computer's windows.
 */
export async function enterProject(row: RunningRow, session?: string): Promise<boolean> {
  if (remotePage()) {
    const at: Record<string, string> = row.agent ? { agent: row.agent } : {};
    nav.go(routes.systemRemoteEnter(row.remote ? { host: row.remote.host, port: String(row.port), ...at } : { provider: row.provider, port: String(row.port), root: row.root, ...at }));
    return true;
  }
  try {
    const r = row.remote
      ? await send(routes.systemRemoteOpen(), { host: row.remote.host, port: row.port, ...(row.agent ? { agent: row.agent } : {}) })
      : await send(routes.systemProjects('enter'), { ...rowRef(row), ...(session ? { session } : {}) });
    // the remote routes say why as JSON `{error}`, the switcher's as text
    if (!r.ok) {
      const why = row.remote ? remoteWhy(((await r.json().catch(() => null)) as { error?: unknown } | null)?.error) : reasonText(await reasonOf(r));
      toast(t('projEnterFailed', why), row.root);
      return false;
    }
    const { url } = (await r.json()) as { url?: unknown };
    if (typeof url !== 'string') { toast(t('projEnterFailed', reasonText('bad answer')), row.root); return false; }
    nav.go(url);
    return true;
  } catch (e) {
    toast(t('projEnterFailed', e instanceof Error ? e.message : String(e)), row.root);
    return false;
  }
}

/**
 * Answers an open ask of `row`'s agent from the home page (issue 651): POST to that agent's route on this server. False
 * when it was settled already (another tab answered, the agent withdrew it) or the agent did not answer.
 */
export async function answerAsk(row: RunningRow, id: string, allow: boolean, response?: InteractionAnswer): Promise<boolean> {
  if (!row.agent) return false;
  try {
    const r = await send(routes.agentPermission(row.agent), { id, allow, ...(response ? { response } : {}) });
    return r.ok;
  } catch {
    return false;
  }
}

/** Whether an agent of this computer other than this page's is working now (false when the list did not answer). */
export const othersWorking = async (): Promise<boolean> =>
  !!(await repository.load(projectsResource, undefined))?.running.some((w) => !w.current && !w.remote && w.state === 'working');

/** Stops that window from the list (its agent and launcher), or closes an agent beside a window's; the session stays. The refusal's reason, or null. */
export async function stopProject(row: RunningRow): Promise<string | null> {
  try {
    const r = await send(routes.systemProjects('stop'), rowRef(row));
    return r.ok ? null : await reasonOf(r);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

const keptOf = (text: string): boolean => {
  try { return Array.isArray((JSON.parse(text) as { kept?: unknown }).kept); } catch { return false; }
};

/**
 * Moves `root` to profile `id` with its conversations (POST /system/profiles/move). A refusal is a toast: 409 `busy` (an
 * agent of the folder is working) or `{ kept }` (a conversation already exists there): nothing moved. A move that left
 * Codex conversations behind says so. True when the folder moved.
 */
export async function moveProject(root: string, id: string): Promise<boolean> {
  try {
    const r = await send(routes.systemProfiles('move'), { root, id });
    const text = (await r.text().catch(() => '')).trim();
    if (!r.ok) {
      toast(r.status === 409 ? t(keptOf(text) ? 'profKept' : 'profBusy') : t('profMoveFailed', reasonText(text || String(r.status))), root);
      return false;
    }
    if (((JSON.parse(text) as { codexKept?: number }).codexKept ?? 0) > 0) toast(t('profCodexKept'), root);
    return true;
  } catch (e) {
    toast(t('profMoveFailed', e instanceof Error ? e.message : String(e)), root);
    return false;
  }
}

/** A saved profile; a copy of main also answers what of main's it left out (`skipped`, paths). */
type Saved = Omit<Profile, 'folder'> & { skipped?: string[] };

/** Saves a profile (POST /system/profiles/save): a new one, or `id`'s name and colour; `copyMain` fills a new one from main's settings. The saved record, or the refusal's reason. */
export async function saveProfile(p: { id?: string; name: string; colour: string; copyMain?: boolean }): Promise<Saved | string> {
  try {
    const r = await send(routes.systemProfiles('save'), p);
    return r.ok ? ((await r.json()) as Saved) : await reasonOf(r);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** Deletes a profile (POST /system/profiles/delete): its projects go to main or are forgotten. The refusal's reason, or null. */
export async function deleteProfile(id: string, projects: 'remove' | 'main'): Promise<string | null> {
  try {
    const r = await send(routes.systemProfiles('delete'), { id, projects });
    return r.ok ? null : await reasonOf(r);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** Sets a profile's picture (PUT /system/profiles/icon, the file's bytes), or takes it away with none. The refusal's reason, or null. */
export async function setProfileIcon(id: string, file: Blob | null): Promise<string | null> {
  try {
    const r = await send(routes.systemProfileIcon(id), file ?? undefined, { method: file ? 'PUT' : 'DELETE' });
    return r.ok ? null : await reasonOf(r);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** The starter's open handle (Starter.tsx mounts the dialog and listens). */
let starter: ((mode: 'open' | 'new') => void) | null = null;
export const setStarter = (f: ((mode: 'open' | 'new') => void) | null): void => { starter = f; };
export const openStarter = (mode: 'open' | 'new'): void => starter?.(mode);

/**
 * Opens `dir` in a window of `provider` (started if none) and moves this tab there, to `session` when given (landing.ts);
 * resolves to the refusal's reason, or null.
 */
export async function openFolder(dir: string, provider: Provider, create?: { name: string; git: boolean }, session?: string, fresh?: boolean, profile?: string): Promise<string | null> {
  try {
    // `profile` (issue 776): where a new folder goes; the server keeps an assigned or known folder's own
    const into = profile ? { profile } : {};
    const r = create
      ? await send(routes.systemProjects('create'), { parent: dir, name: create.name, git: create.git, provider, ...into })
      : await send(routes.systemProjects('open'), { dir, provider, ...(fresh ? { new: true } : {}), ...into });
    if (!r.ok) return reasonOf(r);
    const { url } = (await r.json()) as { url?: unknown };
    if (typeof url !== 'string') return 'bad answer';
    nav.go(session ? `${url}&s=${session}` : url);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** The folder names the server's create accepts (server/src/projectRoutes.ts validName): one segment, nothing Windows refuses. */
export const validName = (name: string): boolean =>
  name !== '' && name !== '.' && name !== '..' && !/[/\\:*?"<>|\x00-\x1f]/.test(name)
  && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name) && !name.endsWith('.')
  && name.trim() === name && new TextEncoder().encode(name).length <= 255;

export const isAbsolute = (p: string): boolean => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
