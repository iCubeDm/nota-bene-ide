import { useEffect, useMemo, useRef, useState, type FC, type ReactNode } from 'react';
import { SettingsContext, openView, selectTabs, settingsShown, useAppDispatch, useAppSelector, useRegistry, useT, t as tNow, type Route, type SettingsHost, type TabView, send } from '@/sdk';
import { ConfirmDialog, DropdownMenuItem, DropdownMenuSeparator, ICONS, MENU_ROW, Svg, ViewPane } from '@/sdk/ui';

type Ask = Parameters<SettingsHost['ask']>[0];

function Section({ title, children, id }: { title: string; children: ReactNode; id: string }) {
  return (
    <section id={id} className="nb-card nb-prose px-6 py-5">
      <h2 className="mb-3 text-[0.9375rem] font-semibold text-foreground">{title}</h2>
      {children}
    </section>
  );
}

const Part = ({ part: P, active }: { part: FC<{ active: boolean }> | undefined; active: boolean }) => (P ? <P active={active} /> : null);

const sectionEl = (id: string) => document.getElementById(`settings-${id}`);

/**
 * The Settings tab: everything outside a session, in the sections the plugins register:
 * Profiles and accounts, Storage, Dictation, Defaults, Themes, About. The host gives them one POST, one status line and
 * one confirm. A column on the left lists the sections, the one in view marked; a narrow pane has none.
 */
export function SettingsView({ active }: { active: boolean }) {
  const t = useT();
  const { settings } = useRegistry();
  const sections = settings.filter((s) => !s.in);
  const [on, setOn] = useState<string | undefined>(sections[0]?.id);
  const root = useRef<HTMLDivElement>(null);
  // the section a click went to: at the end of the pane it stays marked, though one below it may be in view too
  const picked = useRef<string | null>(null);
  const go = (id: string) => { picked.current = id; sectionEl(id)?.scrollIntoView?.({ block: 'start' }); setOn(id); };
  const d = useAppDispatch();
  const at = useAppSelector((s) => selectTabs(s).settingsAt);
  useEffect(() => {
    if (!active || !at) return;
    go(at);
    d(settingsShown());
  }, [active, at]); // eslint-disable-line react-hooks/exhaustive-deps
  // the pane (ViewPane) scrolls: the section marked is the last one whose top is in its upper third, or at its end the last
  useEffect(() => {
    const pane = root.current?.parentElement;
    if (!pane) return;
    const mark = () => {
      if (pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 2) return setOn(picked.current ?? sections.at(-1)?.id);
      picked.current = null;
      const top = pane.getBoundingClientRect().top + pane.clientHeight / 3;
      setOn(sections.reduce((cur, s) => ((sectionEl(s.id)?.getBoundingClientRect().top ?? Infinity) <= top ? s.id : cur), sections[0]?.id));
    };
    pane.addEventListener('scroll', mark, { passive: true });
    return () => pane.removeEventListener('scroll', mark);
  }, [settings]); // eslint-disable-line react-hooks/exhaustive-deps
  const [ask, setAsk] = useState<Ask | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const host = useMemo<SettingsHost>(() => ({
    post: async (route: Route, body: unknown = {}) => {
      try {
        const r = await send(route, body);
        if (r.ok) return r;
        setNote(tNow('setLoadFail', `${r.status}`));
      } catch (e) {
        setNote(tNow('setLoadFail', e instanceof Error ? e.message : String(e)));
      }
      return null;
    },
    note: setNote,
    ask: setAsk,
  }), []);

  return (
    <SettingsContext.Provider value={host}>
      <div ref={root} className="@container flex items-start pb-8">
        <nav aria-label={t('settings')} className="sticky top-0 hidden w-44 flex-none flex-col gap-0.5 py-4 pl-3 @min-[640px]:flex">
          {sections.filter((s) => s.title).map((s) => (
            <button key={s.id} type="button" aria-current={on === s.id || undefined} onClick={() => go(s.id)}
              className="cursor-pointer rounded-md px-2.5 py-1 text-left text-[0.8125rem] text-muted-foreground hover:bg-muted hover:text-foreground aria-[current]:bg-muted aria-[current]:text-foreground">
              {t(s.title!)}
            </button>
          ))}
        </nav>
        <div className="min-w-0 flex-1">
          {note && <div role="status" className="nb-prose mx-auto mt-4 rounded-lg border border-border-soft bg-card px-4 py-2 text-xs text-foreground">{note}</div>}
          {sections.map((s) => (
            <Section key={s.id} id={`settings-${s.id}`} title={s.title ? t(s.title) : ''}>
              <Part part={s.render} active={active} />
              {settings.filter((r) => r.in === s.id).map((r) => <Part key={r.id} part={r.render} active={active} />)}
            </Section>
          ))}
        </div>
        {ask && (
          <ConfirmDialog title={ask.title} body={ask.body} confirm={ask.confirm}
            onCancel={() => setAsk(null)} onConfirm={() => { const run = ask.run; setAsk(null); void run(); }} />
        )}
      </div>
    </SettingsContext.Provider>
  );
}

/** All settings, the last row of the header's settings menu: opens the tab. */
export function SettingsMenuRow() {
  const t = useT();
  const d = useAppDispatch();
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuItem id="allSettings" onSelect={() => d(openView('settings'))} className={MENU_ROW}>
        <Svg size={15}>{ICONS.settings}</Svg>
        <span className="flex-1">{t('allSettings')}</span>
      </DropdownMenuItem>
    </>
  );
}

/** The Settings tab: one per window; it stays mounted across a root change. */
export const settingsTab: TabView<'settings'> = {
  kind: 'settings',
  label: (_tab, t) => t('settings'),
  render: ({ active }) => <ViewPane kind="settings" active={active}><SettingsView active={active} /></ViewPane>,
};
