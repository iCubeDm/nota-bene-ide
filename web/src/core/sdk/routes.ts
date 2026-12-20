// The server's routes, built in one place: a builder returns a Route (path and query, no base), which goes to
// `conn.fetch(route)`, or to `conn.url(route)` for an img, video or iframe src. Query values are percent-encoded;
// an undefined one is left out.
import { agentPath } from '@nota-bene/shared';

/** A route: path and query, no base. */
export type Route = string;

type Value = string | number | undefined;
const q = (path: string, params: Record<string, Value>): Route => {
  const s = Object.entries(params).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');
  return s ? `${path}?${s}` : path;
};
const seg = encodeURIComponent;
/** the checkout itself is no source on the wire */
const source = (src: string | undefined): string | undefined => (src && src !== 'here' ? src : undefined);

export const routes = {
  // files
  /** a project file's bytes; `download`: saved, not shown */
  file: (path: string, o: { src?: string; download?: boolean } = {}) => q('/file', { path, src: source(o.src), download: o.download ? 1 : undefined }),
  tmpImage: (abs: string, bust = 0) => q('/tmpimage', { path: abs, r: bust || undefined }),
  tree: (path: string, src?: string) => q('/tree', { path, src: source(src) }),
  complete: (text: string) => q('/complete', { q: text }),
  sources: () => '/sources',
  edit: (path?: string) => (path === undefined ? '/edit' : q('/edit', { path })),
  /** POST: reveal, open with the system's app */
  os: (action: 'reveal' | 'open') => `/os/${seg(action)}`,

  // attachments, voice, media marks
  /** a pasted image (GET `/attach/<id>`); POST `/attach` uploads one */
  attach: (id?: string) => (id === undefined ? '/attach' : `/attach/${seg(id)}`),
  attachFile: (name: string) => q('/attach-file', { name }),
  voice: (id?: string) => (id === undefined ? '/voice' : `/voice/${seg(id)}`),
  voiceText: (id: string, lang: string, detect?: boolean) => q(`/voice/${seg(id)}/text`, { lang, detect: detect ? 1 : undefined }),
  /** POST: a PNG of an HTML page, kept in the project to be marked up */
  snapshot: () => '/snapshot',
  marks: (id: string, name?: string) => (name === undefined ? `/marks/${seg(id)}` : `/marks/${seg(id)}/${seg(name)}`),

  // git
  gitStatus: () => '/git-status',
  gitSwitch: () => '/git-switch',
  vcsBranches: () => '/vcs-branches',
  vcsDiff: (src: string, base?: string) => q('/vcs-diff', { src, base: base || undefined }),
  vcsFile: (src: string, path: string, o: { base?: string; old?: string } = {}) => q('/vcs-file', { src, path, base: o.base || undefined, old: o.old || undefined }),
  vcsLog: (src: string, all: boolean) => q('/vcs-log', { src, all: all ? '1' : '0' }),
  vcsCommit: (sha: string) => q('/vcs-commit', { sha }),
  vcsCommitFile: (sha: string, path: string, old?: string) => q('/vcs-commit-file', { sha, path, old: old || undefined }),

  // the session and its agent
  /** POST: the one-time login token for the cookie */
  auth: () => '/auth',
  info: () => '/info',
  sessions: () => '/sessions',
  /** `all`: the whole of what a compaction archived in one answer (the server archives a long history in pages) */
  history: (session: string, before: number) => q('/history', { session, before, all: 1 }),
  /** with a session: that session's stored prompts; without: the current one's, or POST one */
  prompts: (session?: string) => q('/prompts', { session }),
  /** POST: answers an agent's open ask from the server's home page, whose base is the top */
  agentPermission: (agent: string) => `${agentPath(seg(agent))}/permission`,
  stop: () => '/stop',
  restartServer: (what?: 'pause' | 'cancel') => (what ? `/restart-server/${what}` : '/restart-server'),
  agentAccount: () => '/agent-account',
  /** GET: the logins this agent may run on; POST switches to one or adds one */
  agentLogins: () => '/agent-logins',
  subagent: (session: string, tool: string) => q('/subagent', { session, tool }),
  taskOutput: (session: string, task: string) => q('/task-output', { session, task }),
  /** `profile`: left out, the window's own */
  usage: (provider: string, period: string, profile?: string) => q('/usage', { provider, period, profile }),
  usageReset: () => '/usage/reset',
  dictation: (action?: 'install' | 'on' | 'remove' | 'lang') => (action ? `/dictation/${action}` : '/dictation'),

  // the cut editor
  cutNew: () => '/cut/new',
  cutPeaks: (path: string) => q('/cut/peaks', { path }),
  cutReverse: (path: string, from: number, to: number, sound?: boolean) => q('/cut/reverse', { path, in: from, out: to, sound: sound ? 1 : undefined }),
  cutExport: (path?: string) => (path === undefined ? '/cut/export' : q('/cut/export', { path })),
  cutExportCancel: () => '/cut/export/cancel',

  // this computer's phones and the computers it reaches (server/src/remote/routes.ts): POSTs
  remote: (action: 'config' | 'pair' | 'pair/cancel' | 'revoke' | 'connect' | 'forget') => `/remote/${action}`,

  // the machine: every window, prefs, updates
  systemPrefs: () => '/system/prefs',
  systemAbout: () => '/system/about',
  systemShortcut: (action?: 'install') => (action ? `/system/shortcut/${action}` : '/system/shortcut'),
  systemStorage: () => '/system/storage',
  systemStorageClean: () => '/system/storage/clean',
  systemAgents: () => '/system/agents',
  systemFolders: () => '/system/folders',
  /** the switcher's list; with an action a POST */
  systemProjects: (action?: 'enter' | 'open' | 'create' | 'stop' | 'stop-others' | 'forget' | 'sessions') => (action ? `/system/projects/${action}` : '/system/projects'),
  /** the profiles: the list; with an action a POST */
  systemProfiles: (action?: 'save' | 'move' | 'delete' | 'logins/add' | 'logins/code' | 'logins/remove' | 'codex/add' | 'codex/use' | 'codex/remove'
    | 'omp/login' | 'omp/code' | 'omp/logout' | 'cancel') => (action ? `/system/profiles/${action}` : '/system/profiles'),
  /** GET: the omp providers and accounts of profile `id` (null without omp) */
  systemProfileOmp: (id: string) => q('/system/profiles/omp', { id }),
  /** GET: what Open folder proposes for `dir` (its siblings' profile) */
  systemProfilePropose: (dir: string) => q('/system/profiles/propose', { dir }),
  /** a profile's picture, for an img (PUT and DELETE change it); `v`: its version, which makes the URL cacheable */
  systemProfileIcon: (id: string, v?: string) => q('/system/profiles/icon', { id, v }),
  /** the update's status; with an action a POST */
  systemUpdate: (action?: 'install' | 'restart' | 'auto' | 'check') => (action ? `/system/update/${action}` : '/system/update'),
  systemUpdateChanges: (from?: string) => q('/system/update/changes', { from }),
  systemRemotePage: () => '/system/remote/page',
  systemRemoteOpen: () => '/system/remote/open',
  /** a navigation, not a fetch: another computer's window through this one's proxy */
  systemRemoteEnter: (p: Record<string, string>) => q('/system/remote/enter', p),
} satisfies Record<string, (...a: never[]) => Route>;
