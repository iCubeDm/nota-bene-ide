// The project switcher in the header: a list of chats, one row per folder over the windows of every agent in it, with what
// happened last and one badge (`!` when it waits for the person, else the replies they have not seen). A row expands to its
// sessions (ProjectSessions); choosing another project moves this tab to its newest window, logged in (api.ts enterProject).
// Another project's windows are stopped from its row (⏻, after a confirm); this one's from the header's Stop Nota Bene.
// Recent folders come from the launcher's list and from this window's session history; one opens in a window of its agent,
// ✕ removes one from both (the server keeps it out until it is launched again).
import { useEffect, useState, type DragEvent } from 'react';
import { useT, shortHome, folderName, repository, sessionsResource, toast, withKey, selectSession, useAppDispatch, useAppSelector, remotePage, useRegistry, ago, type SessionRow } from '@/sdk';
import { Popover, PopoverContent, PopoverTrigger, ConfirmDialog, DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger, ICONS, ProfileMark, Svg, colourOf } from '@/sdk/ui';
import { enterProject, forgetRecent, moveProject, onPageRestore, openFolder, reasonText, openStarter, PROVIDER_LABEL, selectProjectsMenu, setProjectsMenu, stopProject, useProfiles, useProjects, type Profile, type ProfileTag, type Provider, type RunningRow } from './api.ts';
import { ProjectSessions } from './ProjectSessions.tsx';
import { badgeOf, foldRows, groupByProfile, rowKey, rowTitle, titlePrefix, type ProjectRow } from './rows.ts';
import { BadgeView, folderOf, LIVE, rowBadge, STATE_KEY, Tile } from './Tile.tsx';

const short = shortHome;
const RECENT_SHOWN = 10;
const sectionCls = 'px-2.5 pt-1.5 pb-0.5 text-[0.6875rem] uppercase tracking-wide text-muted-foreground';

function Chevron({ open, label, onClick }: { open: boolean; label: string; onClick: () => void }) {
  return (
    <button type="button" aria-label={label} aria-expanded={open} onClick={onClick}
      className="flex size-6 flex-none cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground">
      <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden className={open ? 'rotate-180' : ''}><path d="m6 9 6 6 6-6" /></svg>
    </button>
  );
}

type RecentItem = { root: string; provider: Provider; at: number; profile?: ProfileTag };

/** A folder whose profile cannot be resolved (a gone one): the menu still moves it into one. */
const UNKNOWN: ProfileTag = { id: '', name: '?', colour: '', icon: null };

/**
 * The row's Profile menu (issue 776): the profile marks the row, a click lists this computer's, the current one checked;
 * choosing another moves the folder with its conversations (a refusal is a toast, api.ts moveProject).
 */
function ProfileMenu({ tag, folder, profiles, onMove, hover }: { tag: ProfileTag | undefined; folder: string; profiles: Profile[]; onMove: (id: string) => void; hover: string }) {
  const t = useT();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label={t('profMenuFor', folder)} title={t('profMenuFor', folder)}
          className={`grid size-6 flex-none cursor-pointer place-items-center rounded opacity-0 hover:bg-muted focus-visible:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100 ${hover}`}>
          <ProfileMark tag={tag ?? UNKNOWN} size={14} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup value={tag?.id ?? ''} onValueChange={(id) => { if (id !== tag?.id) onMove(id); }}>
          {profiles.map((p) => (
            <DropdownMenuRadioItem key={p.id} value={p.id}><ProfileMark tag={{ ...p, icon: p.icon ?? null }} size={14} />{p.name}</DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * What a row's stop ends: an agent beside a window's (epic 383) closes alone; a window's stop is its server's, so not one
 * whose server holds other projects' agents (Stop Nota Bene ends those).
 */
const stopsAlone = (running: RunningRow[]) => (w: RunningRow): boolean =>
  LIVE.has(w.state) && (!!w.agent || !running.some((x) => x.agent && x.port === w.port && !x.remote));

export function ProjectSwitcher({ project, windowTitle }: { project: string; windowTitle: string }) {
  const t = useT();
  const { commands } = useRegistry();
  const d = useAppDispatch();
  const open = useAppSelector(selectProjectsMenu);
  const close = () => void d(setProjectsMenu(false));
  const { data } = useProjects(open);
  const profiles = useProfiles();
  // issue 776: this window's profile, where there are two or more
  const mine = profiles.length >= 2 ? data?.running.find((r) => r.current)?.profile : undefined;
  const badge = badgeOf(data?.running ?? []);
  useEffect(() => { document.title = titlePrefix(badge) + windowTitle; }, [badge, windowTitle]);
  // issue 449: a page brought back by Back after a move from the menu (Recent) comes with it still open
  useEffect(() => onPageRestore(() => d(setProjectsMenu(false))), [d]);
  return (
    <Popover open={open} onOpenChange={(o) => void d(setProjectsMenu(o))}>
      <PopoverTrigger asChild>
        <button type="button" title={withKey(commands, t('projSwitchTip'), 'hk_projects')}
          className="inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-md px-1 hover:bg-muted">
          <b id="proj" className="truncate text-[0.9375rem] font-semibold leading-5 tracking-[-0.01em] text-foreground">{project}</b>
          {mine && (
            <span data-chip className="inline-flex flex-none items-center gap-1 rounded-full border px-1.5 text-[0.6875rem] leading-4 text-muted-foreground" style={{ borderColor: `color-mix(in srgb, ${colourOf(mine.colour)} 45%, transparent)` }}>
              <ProfileMark tag={mine} size={12} />{mine.name}
            </span>
          )}
          {/* the badge sits right of the ▾ on the same line, out of the flow: nothing moves when it comes, goes or grows */}
          <span className="relative flex flex-none items-center">
            <span aria-hidden className="text-[0.625rem] text-muted-foreground">▾</span>
            {badge !== null && (
              <span data-badge-over title={badge === '!' ? t('projWaitTip') : t('projUnseenTip', badge)} className="absolute top-1/2 left-full ml-1 flex -translate-y-1/2">
                <BadgeView b={badge} />
              </span>
            )}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="flex max-h-[min(75vh,640px)] w-[460px] flex-col"
        onOpenAutoFocus={(e) => { e.preventDefault(); (document.getElementById('projSearch') as HTMLInputElement | null)?.focus(); }}>
        <ProjectsList onDone={close} />
      </PopoverContent>
    </Popover>
  );
}

/**
 * The projects, Recent and the starter's entries: the switcher's menu, and the server's home page (issue 639), where
 * every project starts open on its agents (`allOpen`, issue 651). `onDone`: a choice was made (the menu closes).
 */
export function ProjectsList({ onDone: close, allOpen = false }: { onDone: () => void; allOpen?: boolean }) {
  const t = useT();
  const dispatch = useAppDispatch();
  const { data, reload } = useProjects(true);
  const profiles = useProfiles();
  const session = useAppSelector(selectSession);
  const [q, setQ] = useState('');
  // the row being dragged to another profile's group, and the name of the group it is in
  const [drag, setDrag] = useState<{ root: string; group: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // the rows opened or closed by hand; any other is open when it starts so (this project's, or every one with `allOpen`)
  const [toggled, setToggled] = useState<Map<string, boolean>>(new Map());
  const [local, setLocal] = useState<SessionRow[]>([]);
  const [stopAsk, setStopAsk] = useState<ProjectRow | null>(null);
  // removed here before the next poll says so
  const [forgot, setForgot] = useState<Set<string>>(new Set());
  const running = data?.running ?? [];
  const own = running.find((r) => r.current);
  const myProvider: Provider = own?.provider ?? 'claude';
  // another computer's page (issue 297): that computer's projects and this one's, to move to; nothing to open, start or stop
  const here = remotePage();

  // this window's sessions (every folder of its agent): this project's list, and the Recent folders its history knows
  useEffect(() => {
    setToggled(new Map());
    // a page with no agent of its own (the home page) has no sessions to ask for
    if (!session) return;
    let gone = false;
    void repository.load(sessionsResource, undefined).then((v) => { if (!gone && v) setLocal(v.sessions); });
    return () => { gone = true; };
  }, [session?.root]);

  const needle = q.trim().toLowerCase();
  const hit = (...s: (string | null | undefined)[]) => !needle || s.some((x) => x?.toLowerCase().includes(needle));
  const rows = foldRows(running).filter((r) => hit(r.root, ...r.windows.map((w) => w.title)));
  // issue 776: with two or more profiles the rows carry a strip and, on this computer, a Profile menu; one group per profile
  // gets a head and takes a dropped row. Another computer's page and rows move nothing here.
  const many = profiles.length >= 2;
  const groups = groupByProfile(rows);
  // strips also where a paired computer's groups make two (its profiles are named differently from this computer's)
  const strips = many || groups.length > 1;
  const movable = many && !here;
  // a group's profile on this computer, by name (ids are per computer): where a row dropped on it goes
  const localOf = (name: string) => profiles.find((p) => p.name.toLowerCase() === name.toLowerCase());
  const stoppable = stopsAlone(running);
  const runningRoots = new Set(running.filter((r) => !r.remote).map((r) => r.root));
  const hidden = new Set([...(data?.hidden ?? []), ...forgot]);
  const recentAll = new Map<string, RecentItem>();
  for (const e of data?.recent ?? []) if (!e.running && !runningRoots.has(e.root) && !hidden.has(e.root) && !recentAll.has(e.root)) recentAll.set(e.root, e);
  for (const s of [...local].sort((a, b) => b.at - a.at)) {
    if (!runningRoots.has(s.cwd) && !hidden.has(s.cwd) && !recentAll.has(s.cwd)) recentAll.set(s.cwd, { root: s.cwd, provider: myProvider, at: s.at });
  }
  const recent = here ? [] : [...recentAll.values()].filter((e) => hit(e.root, ...local.filter((s) => s.cwd === e.root).map((s) => s.title))).slice(0, RECENT_SHOWN);
  const mineKey = session?.root ? rowKey(session.root, here?.host) : null;
  const startsOpen = (key: string) => (allOpen ? rows.some((r) => r.key === key) : key === mineKey);
  const opens = (key: string) => toggled.get(key) ?? startsOpen(key);
  const toggle = (key: string) => setToggled((m) => new Map(m).set(key, !(m.get(key) ?? startsOpen(key))));
  const openRecent = async (e: RecentItem, sessionId?: string) => {
    setBusy(true);
    const why = await openFolder(e.root, e.provider, undefined, sessionId);
    setBusy(false);
    if (why) toast(t('startFailed', reasonText(why)), e.root);
  };
  const forget = async (root: string) => {
    setForgot((f) => new Set(f).add(root));
    const why = await forgetRecent(root);
    if (why) {
      setForgot((f) => { const n = new Set(f); n.delete(root); return n; });
      toast(t('projForgetFail', reasonText(why)), root);
    } else reload();
  };
  const goTo = (r: ProjectRow) => {
    if (r.current) return toggle(r.key);
    const w = r.windows.find((x) => LIVE.has(x.state));
    if (!w) return;
    close();
    void enterProject(w);
  };
  const stopRow = async (r: ProjectRow) => {
    setStopAsk(null);
    for (const w of r.windows.filter(stoppable)) {
      const why = await stopProject(w);
      if (why) toast(t('projStopFail', reasonText(why)), r.root);
    }
    reload();
  };
  const moveTo = async (root: string, id: string) => {
    await moveProject(root, id);
    reload();
  };
  const starter = (mode: 'open' | 'new') => { close(); dispatch(openStarter(mode)); };

  const rowView = (r: ProjectRow) => {
    const top = r.windows[0]!;
    const folder = folderOf(r.root);
    const detail = [r.remote?.name, top.title || (top.session ? t('untitled') : null), PROVIDER_LABEL[top.provider], r.state === 'idle' ? null : t(STATE_KEY[r.state]), r.current ? t('projThis') : null].filter(Boolean).join(' · ');
    const b = rowBadge(r);
    const isOpen = opens(r.key);
    // another window's sessions come through this computer's switcher: none of another computer's
    const sessions = r.current || (!r.remote && !here);
    const drags = movable && !r.remote;
    return (
      <div key={r.key}>
        <div data-root={r.root} className={`group/proj flex items-center gap-1 rounded-md pr-1 ${r.current ? 'bg-primary/10' : ''}`}
          {...(drags ? { draggable: true, onDragStart: (e: DragEvent) => { e.dataTransfer.setData('application/x-nb-root', r.root); e.dataTransfer.effectAllowed = 'move'; setDrag({ root: r.root, group: (r.profile?.name ?? '').toLowerCase() }); }, onDragEnd: () => setDrag(null) } : {})}>
          <button type="button" aria-label={`${folder} · ${detail}`} title={short(r.root)} onClick={() => goTo(r)}
            className={`flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-left hover:bg-muted ${!r.current && !r.windows.some((w) => LIVE.has(w.state)) ? 'opacity-60' : ''}`}>
            <Tile root={r.root} title={rowTitle(r)} state={r.state} remote={!!r.remote} {...(strips && r.profile ? { strip: r.profile.colour } : {})} />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="flex items-baseline gap-2">
                <span className="truncate text-[0.8125rem] font-semibold text-foreground">{folder}</span>
                {r.last?.at && <span className="ml-auto flex-none text-[0.6875rem] text-muted-foreground">{ago(r.last.at)}</span>}
              </span>
              {r.last && <span className="truncate text-xs text-muted-foreground">{r.last.text}</span>}
              <span className="truncate text-[0.6875rem] text-muted-foreground/80">{detail}</span>
            </span>
            <BadgeView b={b} />
          </button>
          {drags && <ProfileMenu tag={r.profile} folder={folder} profiles={profiles} onMove={(id) => void moveTo(r.root, id)} hover="group-hover/proj:opacity-100" />}
          {!r.current && !r.remote && !here && r.windows.some(stoppable) && (
            <button type="button" aria-label={t('projStop', folder)} title={t('projStop', folder)} onClick={() => setStopAsk(r)}
              className="grid size-6 flex-none cursor-pointer place-items-center rounded text-muted-foreground opacity-0 hover:bg-muted hover:text-destructive focus-visible:opacity-100 group-hover/proj:opacity-100">
              <Svg size={13}>{ICONS.power}</Svg>
            </button>
          )}
          {sessions && <Chevron open={isOpen} label={t('projExpand', folder)} onClick={() => toggle(r.key)} />}
        </div>
        {isOpen && sessions && <ProjectSessions root={r.root} windows={r.windows} local={local} setLocal={setLocal} onDone={close} />}
      </div>
    );
  };

  return (
    <>
      <input id="projSearch" aria-label={t('projSearch')} placeholder={t('projSearch')} value={q} onChange={(e) => setQ(e.target.value)}
        className="m-1 flex-none rounded-md border border-border-soft bg-transparent px-2 py-1.5 text-xs text-foreground outline-none focus-visible:border-input-focus focus-visible:ring-2 focus-visible:ring-input-ring" />
      <div className="min-h-0 overflow-auto">
        {rows.length > 0 && (
          <div role="group" aria-label={t('projProjects')} className="py-0.5">
            <div className={sectionCls}>{t('projProjects')}</div>
            {groups.map((g) => (g.profile && groups.length > 1
              // a head per profile, which takes a row dropped on it
              ? (
                <div key={g.profile.name.toLowerCase()} role="group" aria-label={g.profile.name}
                  {...(movable && localOf(g.profile.name) ? {
                    onDragOver: (e: DragEvent) => { if (drag) e.preventDefault(); },
                    onDrop: (e: DragEvent) => {
                      e.preventDefault();
                      const d = drag, to = localOf(g.profile!.name);
                      setDrag(null);
                      if (d && to && d.group !== to.name.toLowerCase()) void moveTo(d.root, to.id);
                    },
                  } : {})}>
                  <div className={`${sectionCls} flex items-center gap-1.5`}><ProfileMark tag={g.profile} size={12} />{g.profile.name}</div>
                  {g.rows.map(rowView)}
                </div>
              )
              : g.rows.map(rowView)))}
          </div>
        )}
        {recent.length > 0 && (
          <div role="group" aria-label={t('projRecent')} className="py-0.5">
            <div className={sectionCls}>{t('projRecent')}</div>
            {recent.map((e) => {
              const folder = folderOf(e.root);
              const isOpen = opens(e.root);
              const mine = local.some((s) => s.cwd === e.root);
              return (
                <div key={e.root}>
                  <div className="group/rec flex items-center gap-1 pr-1">
                    <button type="button" aria-label={`${folder} · ${short(e.root)} · ${PROVIDER_LABEL[e.provider]}`} disabled={busy} onClick={() => void openRecent(e)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1 text-left opacity-80 hover:bg-muted disabled:opacity-50">
                      <Tile root={e.root} {...(strips && e.profile ? { strip: e.profile.colour } : {})} />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="flex items-baseline gap-2">
                          <span className="truncate text-[0.8125rem] text-foreground">{folder}</span>
                          {e.at > 0 && <span className="ml-auto flex-none text-[0.6875rem] text-muted-foreground">{ago(e.at)}</span>}
                        </span>
                        <span className="truncate font-mono text-[0.65625rem] text-muted-foreground">{short(e.root)} · {PROVIDER_LABEL[e.provider]}</span>
                      </span>
                    </button>
                    {many && e.profile && !here && <ProfileMenu tag={e.profile} folder={folder} profiles={profiles} onMove={(id) => void moveTo(e.root, id)} hover="group-hover/rec:opacity-100" />}
                    <button type="button" aria-label={t('projForget', folder)} title={t('projForget', folder)} onClick={() => void forget(e.root)}
                      className="grid size-6 flex-none cursor-pointer place-items-center rounded text-muted-foreground opacity-0 hover:bg-muted hover:text-foreground focus-visible:opacity-100 group-hover/rec:opacity-100">
                      <Svg size={10}><path d="M18 6 6 18M6 6l12 12" /></Svg>
                    </button>
                    {mine && <Chevron open={isOpen} label={t('projExpand', folder)} onClick={() => toggle(e.root)} />}
                  </div>
                  {isOpen && mine && (
                    <div role="group" aria-label={t('projSessionsOf', folder)} className="pb-1 pl-12">
                      {local.filter((s) => s.cwd === e.root).sort((a, b) => b.at - a.at).map((s) => (
                        <button key={s.id} type="button" disabled={busy} onClick={() => void openRecent({ ...e, provider: myProvider }, s.id)}
                          className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-muted disabled:opacity-50">
                          <span className="min-w-0 flex-1 truncate text-foreground">{s.title || t('untitled')} · {PROVIDER_LABEL[myProvider]}</span>
                          <span className="flex-none text-[0.6875rem] text-muted-foreground">{ago(s.at)}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {data && rows.length === 0 && recent.length === 0 && <div className="px-2.5 py-2 text-xs text-muted-foreground">{t('projNone')}</div>}
      </div>
      {!here && <div className="mt-1 flex-none border-t border-border-soft pt-1">
        <button type="button" onClick={() => starter('open')} className="block w-full cursor-pointer rounded-md px-2.5 py-1 text-left text-xs text-link hover:bg-muted">{t('projOpenFolder')}</button>
        <button type="button" onClick={() => starter('new')} className="block w-full cursor-pointer rounded-md px-2.5 py-1 text-left text-xs text-link hover:bg-muted">{t('projNew')}</button>
      </div>}
      {stopAsk && (
        <ConfirmDialog
          title={t('projStopQ', folderOf(stopAsk.root))}
          body={[t('projStopBody', stopAsk.windows.filter(stoppable).map((w) => PROVIDER_LABEL[w.provider]).join(', ')),
            ...(stopAsk.windows.some((w) => stoppable(w) && w.state === 'working') ? [t('stopWindowBusy')] : [])].join('\n')}
          confirm={t('winStop')}
          onConfirm={() => void stopRow(stopAsk)}
          onCancel={() => setStopAsk(null)}
        />
      )}
    </>
  );
}

/** The header's title: the project, not the app, names the window, so several windows on different projects are told apart. */
export function ProjectTitle() {
  const session = useAppSelector(selectSession);
  const project = (session && folderName(session.root)) || 'Nota Bene';
  // the tab's title; the switcher puts the other projects' badge in front of it
  const windowTitle = `${session?.title ? session.title + ' · ' : ''}${project} · Nota Bene`;
  return <ProjectSwitcher project={project} windowTitle={windowTitle} />;
}
