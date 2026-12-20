import { createAction, createSlice, type PayloadAction } from '@reduxjs/toolkit';
import { TOOL_USE_ID } from '@nota-bene/shared';
import type { RootState } from '../store/store.ts';
import { json, storage } from '../sdk/storage.ts';

/** `src`: the stable source id ('here', 'ref:<branch>', 'dir:<hash>'); `ref`: its branch, only when it is not 'here'. */
type FileTab = { id: `file:${string}`; kind: 'file'; path: string; src: string; ref?: string };
/**
 * A subagent's conversation, read-only: `tool` is the tool-use id of the Agent call that started it. The id
 * is built from it (never parsed back); `title` is the Agent call's description, kept so a restored tab has a name before it loads.
 */
export type AgentTab = { id: `agent:${string}`; kind: 'agent'; tool: string; title: string };
/** A view with one tab: its id is its kind; saved with the other tabs by its name. */
export type ViewTab<K extends string> = { id: K; kind: K };
/**
 * Every tab kind, by its `kind`. The data of these lives in the core, because several plugins open file
 * and agent tabs; how a kind looks and what it shows is a plugin's `TabView`. A plugin's own kind is added by
 * declaration merging, as `PluginState` is: a view as `ViewTab<'name'>`, a kind with data as its own type, which
 * `openTab` opens and its `TabView` saves and loads.
 */
export interface TabKinds {
  chat: { id: 'chat'; kind: 'chat' };
  file: FileTab;
  agent: AgentTab;
}
/** The kinds the core makes, opens and saves itself. */
const OWN = ['chat', 'file', 'agent'] as const;
type Own = (typeof OWN)[number];
/** The plugins' views, by name: the kinds whose tab is a `ViewTab`. */
export type View = { [K in Exclude<keyof TabKinds, Own>]: TabKinds[K] extends ViewTab<K> ? K : never }[Exclude<keyof TabKinds, Own>];
/** The plugins' kinds with data. */
export type DataKind = Exclude<keyof TabKinds, Own | View>;
export type Tab = TabKinds[keyof TabKinds];
/**
 * open[0] is always the chat. `root`: the project the file tabs belong to (null until the first session event).
 * `rootGen`: bumped on every root change after the first, so views keyed by it remount (the same path in another root
 * is another file). `closed`: the file tabs closed in this page's life, last closed last (Alt+Shift+T reopens).
 */
/** `settings`: the Settings tab's section and the profile its Profiles section shows, kept while the page lives (null: its default). */
export type TabsState = {
  open: Tab[]; active: Tab['id']; root: string | null; rootGen: number; closed: FileArg[];
  settings: { section: string | null; profile: string | null };
};
/** How many closed tabs Alt+Shift+T can bring back. */
export const CLOSED_MAX = 30;
/** A file to open: a path in this folder, or a path in another source. */
type FileArg = string | { path: string; src?: string; ref?: string };

const CHAT: Tab = { id: 'chat', kind: 'chat' };
/**
 * The single constructor of file tab ids; ids are never parsed, the tab stores its `path` and `src`. 'here' keeps the
 * old `file:<path>` form, so saved tabs and existing comments keep working.
 */
export const fileTabId = (path: string, src = 'here') => (src === 'here' ? `file:${path}` : `file:${src}:${path}`) as `file:${string}`;
export const fileArg = (a: FileArg): { path: string; src: string; ref?: string } => {
  if (typeof a === 'string') return { path: a, src: 'here' };
  const src = a.src ?? 'here';
  return src === 'here' || !a.ref ? { path: a.path, src } : { path: a.path, src, ref: a.ref };
};
const fileTab = (a: FileArg): FileTab => {
  const f = fileArg(a);
  return { id: fileTabId(f.path, f.src), kind: 'file', ...f };
};

const agentTabId = (tool: string) => `agent:${tool}` as const;
const agentTab = ({ tool, title }: SavedAgent): AgentTab => ({ id: agentTabId(tool), kind: 'agent', tool, title });

/**
 * The window's project root became known or changed (a switch to another folder, here or in another window). One action
 * for every slice: the tabs become that root's saved ones (merged on the first root, replacing after), and each plugin
 * drops or restores its own state, in its reducer or its own listener (the tree its saved folders, the files their
 * load state). The saved tabs are read by the caller (`store/persist.ts`), before anything is persisted under the new root.
 */
export const enterRoot = createAction<{ root: string; first: boolean; tabs: SavedTabs | null }>('tabs/enterRoot');

const viewTab = (v: View) => ({ id: v, kind: v }) as Tab;
const idx = (s: TabsState, id: string) => s.open.findIndex((t) => t.id === id);
const open = (s: TabsState, tab: Tab) => {
  if (idx(s, tab.id) < 0) s.open.push(tab);
  s.active = tab.id;
};

export const tabsSlice = createSlice({
  name: 'tabs',
  initialState: (): TabsState => ({ open: [CHAT], active: 'chat', root: null, rootGen: 0, closed: [], settings: { section: null, profile: null } }),
  reducers: {
    openFile: (s, a: PayloadAction<FileArg>) => open(s, fileTab(a.payload)),
    /** Opens (once) and activates a view's tab. */
    openView: (s, a: PayloadAction<View>) => open(s, viewTab(a.payload)),
    /** Opens the Settings tab at `section`; `profile`: the one its Profiles section shows. */
    openSettingsAt: {
      reducer: (s, a: PayloadAction<{ section: string; profile?: string }>) => {
        open(s, viewTab('settings'));
        s.settings.section = a.payload.section;
        if (a.payload.profile !== undefined) s.settings.profile = a.payload.profile;
      },
      prepare: (section: string, profile?: string) => ({ payload: { section, ...(profile === undefined ? {} : { profile }) } }),
    },
    settingsSectionPicked: (s, a: PayloadAction<string>) => void (s.settings.section = a.payload),
    settingsProfilePicked: (s, a: PayloadAction<string>) => void (s.settings.profile = a.payload),
    /** Opens (once per id) and activates a tab of a plugin's kind with data, as the plugin made it. */
    openTab: (s, a: PayloadAction<TabKinds[DataKind]>) => open(s, a.payload),
    /** Opens (once per Agent call) and activates a subagent's tab; an empty title keeps the one it has. */
    openAgent: (s, a: PayloadAction<SavedAgent>) => {
      const tab = agentTab(a.payload);
      const i = idx(s, tab.id);
      if (i < 0) s.open.push(tab);
      else if (tab.title && s.open[i]!.kind === 'agent') (s.open[i] as AgentTab).title = tab.title;
      s.active = tab.id;
    },
    /** The subagent's real description arrived: it names its tab (a restored tab had the saved one). */
    setAgentTitle: (s, a: PayloadAction<SavedAgent>) => {
      const t = s.open[idx(s, agentTabId(a.payload.tool))];
      if (t?.kind === 'agent' && a.payload.title && t.title !== a.payload.title) t.title = a.payload.title;
    },
    activate: (s, a: PayloadAction<Tab['id']>) => {
      if (idx(s, a.payload) >= 0) s.active = a.payload;
    },
    /** A drag in the strip: tab `id` goes before or after tab `to`; neither is the chat, though one may go right after it. */
    moveTab: (s, a: PayloadAction<{ id: Tab['id']; to: Tab['id']; after: boolean }>) => {
      const { id, to, after } = a.payload;
      const i = idx(s, id);
      const j = idx(s, to);
      if (i <= 0 || j < 0 || id === to || (j === 0 && !after)) return;
      const [tab] = s.open.splice(i, 1);
      s.open.splice(idx(s, to) + (after ? 1 : 0), 0, tab!);
    },
    closeTab: (s, a: PayloadAction<Tab['id']>) => {
      const i = idx(s, a.payload);
      if (i <= 0) return; // unknown, or the chat
      remember(s, s.open.splice(i, 1));
      if (s.active === a.payload) s.active = s.open[i - 1].id;
    },
    closeOthers: (s, a: PayloadAction<Tab['id']>) => {
      const keep = s.open.find((t) => t.id === a.payload);
      remember(s, s.open.filter((t) => t !== keep));
      s.open = keep && keep.kind !== 'chat' ? [CHAT, keep] : [CHAT];
      if (idx(s, s.active) < 0) s.active = s.open[s.open.length - 1].id;
    },
    closeRight: (s, a: PayloadAction<Tab['id']>) => {
      const i = idx(s, a.payload);
      if (i < 0) return;
      remember(s, s.open.splice(i + 1));
      if (idx(s, s.active) < 0) s.active = s.open[i].id;
    },
    closeAll: (s) => {
      remember(s, s.open);
      s.open = [CHAT];
      s.active = 'chat';
    },
    /** The last closed file tab opens again and becomes active (one already open again is skipped). */
    reopenClosed: (s) => {
      for (let f = s.closed.pop(); f; f = s.closed.pop()) {
        const tab = fileTab(f);
        if (idx(s, tab.id) >= 0) continue;
        s.open.push(tab);
        s.active = tab.id;
        return;
      }
    },
  },
  extraReducers: (b) =>
    b.addCase(enterRoot, (s, a) => {
      // the first root merges (tabs opened before the root was known stay); any later root replaces
      const { first } = a.payload;
      s.root = a.payload.root;
      if (!first) {
        s.rootGen++;
        s.closed = []; // another root's files
        s.open = [CHAT];
        s.active = 'chat';
      }
      if (a.payload.tabs) restore(s, a.payload.tabs, first);
    }),
});

function remember(s: TabsState, tabs: Tab[]): void {
  for (const t of tabs) if (t.kind === 'file') s.closed.push({ path: t.path, src: t.src, ...(t.ref && { ref: t.ref }) });
  if (s.closed.length > CLOSED_MAX) s.closed.splice(0, s.closed.length - CLOSED_MAX);
}

/** Saved tabs go in front of what is already open (`merge`); the saved active tab wins if it exists. */
function restore(s: TabsState, saved: SavedTabs, merge: boolean): void {
  const have = new Set(merge ? s.open.map((t) => t.id) : ['chat']);
  const restored = saved.tabs.filter((t) => !have.has(t.id) && have.add(t.id));
  s.open = [CHAT, ...restored, ...(merge ? s.open.slice(1) : [])];
  if (idx(s, saved.active) >= 0) s.active = saved.active as Tab['id'];
}

export const { openFile, openView, openSettingsAt, settingsSectionPicked, settingsProfilePicked, openTab, openAgent, setAgentTitle, activate, moveTab, closeTab, closeOthers, closeRight, closeAll, reopenClosed } = tabsSlice.actions;

export const selectTabs = (s: RootState): TabsState => s.tabs;
export const selectActiveTab = (s: RootState): Tab => s.tabs.open.find((t) => t.id === s.tabs.active) ?? CHAT;

/** A saved file tab: `src`/`ref` only for another source. */
export type SavedFile = { path: string; src?: string; ref?: string };
/** A saved subagent tab: the Agent call's tool-use id and the title it had. */
type SavedAgent = { tool: string; title: string };
/** The tabs read from storage, in strip order, and the active id as it was saved. */
type SavedTabs = { tabs: Tab[]; active: string };
/** The plugins' kinds (the registry's `tabs`): one that saves and loads its tabs holds data, any other is a view. */
type Views = ReadonlyMap<string, { save?(tab: Tab): unknown; load?(saved: unknown): Tab | null }>;

/**
 * What is stored under `tabs:<root>`: every tab but the chat, in strip order, each as `{ <kind>: <its saved data> }` (a
 * file with its source when not 'here', a plugin's kind as its view saves it) or, a view, as `{ view: <kind> }`; and
 * the active id.
 */
export const tabsKey = (root: string) => `tabs:${root}`;
export const serializeTabs = (s: TabsState, views: Views) => ({
  tabs: s.open.flatMap((t): unknown[] => {
    if (t.kind === 'chat') return [];
    if (t.kind === 'file') return [{ file: t.src === 'here' ? { path: t.path } : { path: t.path, src: t.src, ref: t.ref } }];
    if (t.kind === 'agent') return [{ agent: { tool: t.tool, title: t.title } }];
    const view = views.get(t.kind);
    return [view?.save ? { [t.kind]: view.save(t) } : { view: t.kind }];
  }),
  active: s.active,
});
const isSavedFile = (f: unknown): f is SavedFile => {
  const o = f as SavedFile;
  return !!o && typeof o.path === 'string' && (o.src === undefined || typeof o.src === 'string') && (o.ref === undefined || typeof o.ref === 'string');
};
const isSavedAgent = (a: unknown): a is SavedAgent => {
  const o = a as SavedAgent;
  return !!o && typeof o.tool === 'string' && TOOL_USE_ID.test(o.tool) && typeof o.title === 'string';
};
function loadTab(saved: unknown, views: Views): Tab | null {
  if (!saved || typeof saved !== 'object') return null;
  const [kind, data] = Object.entries(saved)[0] ?? ['', null];
  if (kind === 'file') return isSavedFile(data) ? fileTab(data) : null;
  if (kind === 'agent') return isSavedAgent(data) ? agentTab(data) : null;
  if (kind !== 'view') return views.get(kind)?.load?.(data) ?? null;
  return typeof data === 'string' && !OWN.includes(data as Own) && views.has(data) && !views.get(data)!.load ? viewTab(data as View) : null;
}
/**
 * Reads `{ tabs, active }`, or the older `{ files, active }`, or the older `{ paths, active }` (this folder only).
 * `views`: a saved tab of a kind no plugin shows is dropped.
 */
export function readSavedTabs(root: string, views: Views): SavedTabs | null {
  try {
    const v = storage.local(tabsKey(root), json<any>(), null).get();
    const active = typeof v?.active === 'string' ? v.active : 'chat';
    // per entry: one bad tab is dropped, the others keep their place (an active id that was dropped falls back in restore)
    if (Array.isArray(v?.tabs)) return { tabs: v.tabs.flatMap((t: unknown) => loadTab(t, views) ?? []), active };
    if (Array.isArray(v?.files) && v.files.every(isSavedFile)) return { tabs: v.files.map((file: SavedFile) => fileTab(file)), active };
    if (Array.isArray(v?.paths) && v.paths.every((p: unknown) => typeof p === 'string')) return { tabs: v.paths.map((path: string) => fileTab(path)), active };
    return null;
  } catch {
    return null;
  }
}
