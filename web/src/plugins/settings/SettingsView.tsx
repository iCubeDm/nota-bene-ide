import { Fragment, useMemo, useRef, useState, type FC, type KeyboardEvent } from 'react';
import { SettingsContext, openView, selectTabs, settingsSectionPicked, useAppDispatch, useAppSelector, useRegistry, useT, t as tNow, type Route, type SettingsHost, type SettingsSection, type SettingsGroup, SETTINGS_GROUPS, type TabView, send } from '@/sdk';
import { ConfirmDialog, DropdownMenuItem, DropdownMenuSeparator, ICONS, MENU_ROW, Svg, ViewPane } from '@/sdk/ui';

type Ask = Parameters<SettingsHost['ask']>[0];

const Part = ({ part: P, active }: { part: FC<{ active: boolean }> | undefined; active: boolean }) => (P ? <P active={active} /> : null);

const GROUPS = [...(Object.keys(SETTINGS_GROUPS) as SettingsGroup[]), undefined];

/** A section's rows, each group under its heading in the fixed order of the groups; the rows of none after them. */
function Rows({ rows, active }: { rows: SettingsSection[]; active: boolean }) {
  const t = useT();
  return GROUPS.map((g) => {
    const of = rows.filter((r) => r.group === g).map((r) => <Part key={r.id} part={r.render} active={active} />);
    if (!of.length) return null;
    if (!g) return <Fragment key="">{of}</Fragment>;
    return (
      <section key={g} aria-labelledby={`settings-group-${g}`} className="mt-5 first:mt-0">
        <h3 id={`settings-group-${g}`} className="mb-1 text-xs font-semibold text-muted-foreground">{t(SETTINGS_GROUPS[g])}</h3>
        {of}
      </section>
    );
  });
}

/**
 * The Settings tab: everything outside a session, in the sections the plugins register, one at a time under a strip of
 * tabs: Profiles and accounts, Storage, Dictation, Defaults, Themes, About. The section shown stays while the page lives
 * (the tabs slice), so a reopened tab shows it again. The host gives them one POST, one status line and one confirm.
 */
export function SettingsView({ active }: { active: boolean }) {
  const t = useT();
  const d = useAppDispatch();
  const { settings } = useRegistry();
  const sections = settings.filter((s) => !s.in && s.title);
  const picked = useAppSelector((s) => selectTabs(s).settings.section);
  const shown = sections.find((s) => s.id === picked) ?? sections[0];
  const strip = useRef<HTMLDivElement>(null);
  const pick = (id: string) => d(settingsSectionPicked(id));
  // arrows, Home and End move along the strip and show the tab they land on
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = sections.findIndex((s) => s.id === shown?.id);
    const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: sections.length - 1 }[e.key];
    if (to === undefined || !sections.length) return;
    e.preventDefault();
    const next = sections[(to + sections.length) % sections.length]!;
    pick(next.id);
    strip.current?.querySelector<HTMLElement>(`#settings-tab-${next.id}`)?.focus();
  };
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
      <div className="pb-8">
        <div ref={strip} role="tablist" aria-label={t('settings')} onKeyDown={onKey}
          className="nb-card nb-prose sticky top-3 z-10 mx-auto mt-4 flex flex-wrap px-3">
          {sections.map((s) => {
            const on = s.id === shown?.id;
            return (
              <button key={s.id} id={`settings-tab-${s.id}`} type="button" role="tab" aria-selected={on} aria-controls={`settings-${s.id}`}
                tabIndex={on ? 0 : -1} onClick={() => pick(s.id)}
                className={`flex-none cursor-pointer border-b-2 px-3 py-2.5 text-[0.8125rem] ${on ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'}`}>
                {t(s.title!)}
              </button>
            );
          })}
        </div>
        {note && <div role="status" className="nb-prose mx-auto mt-3 rounded-lg border border-border-soft bg-card px-4 py-2 text-xs text-foreground">{note}</div>}
        {shown && (
          <div role="tabpanel" id={`settings-${shown.id}`} aria-labelledby={`settings-tab-${shown.id}`} className="nb-card nb-prose mx-auto mt-3 px-6 py-5">
            <Part part={shown.render} active={active} />
            <Rows rows={settings.filter((r) => r.in === shown.id)} active={active} />
          </div>
        )}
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
