import { useState } from 'react';
import { UI_SCALES, type AgentProvider, type ThemeId, type UiScale } from '@nota-bene/shared';
import { defineResource, routes, useResource, useSettings, storage, systemPrefs, toast, REPO_URL, byteSize, percent, getLang, chooseLang, LANGS, useT, type Lang, shortWinHome, selectCapabilitiesKnown, useAppSelector, theme, THEME_GROUPS, THEME_NAMES, useTheme, uiScale, useUiScale, playCue, type Sounds, type SettingsSection } from '@/sdk';
import { Button, ICONS, SettingsFail, SettingsRow as Row, Svg } from '@/sdk/ui';
import { ThemePreview } from './ThemePreview.tsx';

type Size = { bytes: number; files: number };
/** what Clean moves to the trash, by category */
type Cleanable = 'attachments' | 'history';
/** `history`: the archive before compactions; absent from an older server, as `cleanable` is */
type Storage = { attachments: Size; comments: Size; history?: Size; trash: Size; marks: Size & { root: string }; unreferenced: Size; cleanable?: Record<Cleanable, Size> };
type About = { stateDir: string; logs: string[]; node: string; pid: number };

const storageResource = defineResource<void, Storage>({ key: () => '', route: () => routes.systemStorage() });
const aboutResource = defineResource<void, About>({ key: () => '', route: () => routes.systemAbout() });

// macOS and Linux home folders, and Windows' C:/Users/<name>
const short = (d: string) => shortWinHome(d).replace(/^\/(Users|home)\/[^/]+/, '~');

const CATEGORIES = [['attachments', 'stAttachments'], ['comments', 'stComments'], ['history', 'stHistory'], ['marks', 'stMarks'], ['trash', 'stTrash']] as const;
const CLEAN_Q = { attachments: 'stCleanAttQ', history: 'stCleanHistQ' } as const;
const cleanable = (k: string): k is Cleanable => k in CLEAN_Q;

/** A category's share of the storage shown, as a thin bar. */
function Share({ label, part, total }: { label: string; part: number; total: number }) {
  const share = total ? part / total : 0;
  return (
    <span role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)}
      className="h-1 w-32 flex-none overflow-hidden rounded-full bg-muted">
      <span className="block h-full rounded-full bg-primary" style={{ width: `${share * 100}%` }} />
    </span>
  );
}

/** Sizes, each with its share; moving unreferenced pasted images and stale archives to the trash, by category or all. */
function StorageSection({ active }: { active: boolean }) {
  const t = useT();
  const { post, note, ask } = useSettings();
  const storage = useResource(storageResource, undefined, { on: active });
  const clean = async (categories?: Cleanable[]) => {
    const r = await post(routes.systemStorageClean(), categories ? { categories } : {});
    try {
      if (r) {
        const j = (await r.json()) as { moved: number; bytes: number; trash: string; errors?: string[] };
        note(t('stCleaned', j.moved, byteSize(j.bytes), short(j.trash)) + (j.errors?.length ? ` · ${t('stErrors', j.errors.length, j.errors[0]!)}` : ''));
      }
    } catch (e) {
      note(t('setLoadFail', e instanceof Error ? e.message : String(e)));
    }
    storage.refresh();
  };
  const d = storage.data;
  const total = d ? CATEGORIES.reduce((n, [k]) => n + (d[k]?.bytes ?? 0), 0) : 0;
  return (
    <>
      <SettingsFail error={storage.failed ? storage.error : null} />
      {d && (
        <>
          {CATEGORIES.map(([k, label]) => {
            const size = d[k];
            const ck = cleanable(k) ? k : null;
            const c = ck && d.cleanable?.[ck];
            return size && (
              <Row key={k} label={t(label)}>
                <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="w-36 flex-none">{byteSize(size.bytes)} · {t('stFiles', size.files)}</span>
                  <Share label={t(label)} part={size.bytes} total={total} />
                  {ck && c?.files ? (
                    <Button type="button" variant="outline" size="xs"
                      onClick={() => ask({ title: t(label), body: t(CLEAN_Q[ck], c.files, byteSize(c.bytes)), confirm: t('stCleanOne'), run: () => clean([ck]) })}>
                      {t('stCleanOne')} · {c.files}
                    </Button>
                  ) : null}
                </span>
              </Row>
            );
          })}
          <div className="mt-3">
            {d.unreferenced.files ? (
              <Button type="button" variant="outline" size="sm"
                onClick={() => ask({ title: t('stClean'), body: t('stCleanQ', d.unreferenced.files, byteSize(d.unreferenced.bytes)), confirm: t('stClean'), run: () => clean() })}>
                {t('stClean')} · {d.unreferenced.files}
              </Button>
            ) : <span className="text-xs text-muted-foreground">{t('stNothing')}</span>}
          </div>
        </>
      )}
    </>
  );
}

function LangRow() {
  const t = useT();
  return (
    <Row label={t('defLang')}>
      <select aria-label={t('defLang')} value={getLang()} onChange={(e) => chooseLang(e.target.value as Lang)}
        className="rounded-md border border-border-soft bg-transparent px-2 py-1 text-[0.8125rem] text-foreground">
        {LANGS.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
      </select>
    </Row>
  );
}

function ScaleRow() {
  const t = useT();
  const scale = useUiScale();
  return (
    <Row label={t('defScale')}>
      <select aria-label={t('defScale')} value={scale} onChange={(e) => uiScale.choose(Number(e.target.value) as UiScale)}
        className="rounded-md border border-border-soft bg-transparent px-2 py-1 text-[0.8125rem] text-foreground">
        {UI_SCALES.map((v) => <option key={v} value={v}>{percent(v)}</option>)}
      </select>
    </Row>
  );
}

function AuditRow({ active }: { active: boolean }) {
  const t = useT();
  const { post } = useSettings();
  const prefs = useResource(systemPrefs, undefined, { on: active });
  return (
    <Row label={t('defAudit')}>
      {prefs.data && (
        <span className="flex flex-col gap-1">
          <input type="checkbox" aria-label={t('defAudit')} checked={prefs.data.audit !== false}
            onChange={(e) => void post(routes.systemPrefs(), { audit: e.target.checked }).then(prefs.refresh)}
            className="size-3.5 accent-primary" />
          {prefs.data.auditDir && <span className="text-xs text-muted-foreground">{t('defAuditHint', prefs.data.auditDir)}</span>}
        </span>
      )}
    </Row>
  );
}

function SoundsRow({ active }: { active: boolean }) {
  const t = useT();
  const { note } = useSettings();
  const prefs = useResource(systemPrefs, undefined, { on: active });
  const sounds = prefs.data?.sounds;
  const save = async (v: Sounds) => {
    const why = await storage.pref('sounds').set(v);
    if (why !== null) note(t('setLoadFail', why));
    prefs.refresh();
  };
  return (
    <Row label={t('defSounds')}>
      {sounds && (
        <span className="flex flex-col gap-1">
          {(['ask', 'done'] as const).map((k) => (
            <span key={k} className="flex items-center gap-1">
              <label className="flex items-center gap-2 text-[0.8125rem] text-foreground">
                <input type="checkbox" checked={sounds[k]} onChange={(e) => void save({ ...sounds, [k]: e.target.checked })} className="size-3.5 accent-primary" />
                {t(k === 'ask' ? 'defSoundAsk' : 'defSoundDone')}
              </label>
              <button type="button" onClick={() => playCue(k)} title={t('defSoundTry')} aria-label={`${t('defSoundTry')}: ${t(k === 'ask' ? 'defSoundAsk' : 'defSoundDone')}`}
                className="grid size-5 place-items-center rounded text-[0.625rem] text-muted-foreground hover:bg-muted hover:text-foreground">▶</button>
            </span>
          ))}
          <span className="text-xs text-muted-foreground">{t('defSoundsHint')}</span>
        </span>
      )}
    </Row>
  );
}

function Themes() {
  const t = useT();
  const themeId = useTheme();
  const [hovered, setHovered] = useState<ThemeId | null>(null);
  const [focused, setFocused] = useState<ThemeId | null>(null);
  return (
    <div className="@container">
      <div className="flex flex-col-reverse gap-4 @min-[560px]:flex-row">
        <div role="radiogroup" aria-label={t('setThemes')}
          className="flex flex-none flex-col gap-3 @min-[560px]:w-[200px] @min-[560px]:border-r @min-[560px]:border-border-soft @min-[560px]:pr-3">
          {THEME_GROUPS.map((g) => (
            <div key={g.kind} role="presentation" className="flex flex-col gap-1.5">
              <h3 data-theme-heading className="text-xs font-semibold text-muted-foreground">{t(g.head)}</h3>
              <div role="presentation" className="flex flex-wrap gap-1.5 @min-[560px]:flex-col @min-[560px]:gap-0.5">
                {g.ids.map((id) => (
                  <button key={id} type="button" role="radio" aria-checked={themeId === id} onClick={() => theme.choose(id)}
                    onMouseEnter={() => setHovered(id)} onMouseLeave={() => setHovered(null)} onFocus={() => setFocused(id)} onBlur={() => setFocused(null)}
                    className={`flex cursor-pointer items-center gap-2.5 rounded-md border px-2.5 py-1.5 text-left text-[0.8125rem] ${themeId === id ? 'border-primary bg-muted text-foreground' : 'border-border-soft text-muted-foreground hover:bg-muted/50 hover:text-foreground @min-[560px]:border-transparent'}`}>
                    {/* data-theme re-scopes the tokens: the swatch shows this theme's colours, not the current one's */}
                    <span data-theme={id} className="flex flex-none overflow-hidden rounded border border-border-soft" aria-hidden>
                      {['--background', '--card', '--primary'].map((v) => <span key={v} data-swatch={v} className="size-4" style={{ backgroundColor: `var(${v})` }} />)}
                    </span>
                    {THEME_NAMES[id]}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
        <div className="min-w-0 flex-1"><ThemePreview id={hovered ?? focused ?? themeId} /></div>
      </div>
    </div>
  );
}

const NO_LOGS = { claude: 'aboutNoLogs', codex: 'aboutNoLogsCodex', omp: 'aboutNoLogsOmp' } as const satisfies Record<AgentProvider, string>;
const LINKS = [['aboutGuide', `${REPO_URL}/blob/main/docs/guide.md`], ['aboutChangelog', `${REPO_URL}/blob/main/CHANGELOG.md`], ['aboutIssues', `${REPO_URL}/issues`]] as const;

function Copy({ path }: { path: string }) {
  const t = useT();
  return (
    <button type="button" title={t('copyPath')} aria-label={`${t('copyPath')}: ${short(path)}`}
      onClick={() => void navigator.clipboard?.writeText(path).then(() => toast(t('codeCopied'), short(path)), () => toast(t('codeCopyFail'), short(path)))}
      className="grid size-5 flex-none cursor-pointer place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground">
      <Svg size={12}>{ICONS.copy}</Svg>
    </button>
  );
}

const Path = ({ path }: { path: string }) => (
  <span className="flex items-center gap-1"><span className="min-w-0 break-all font-mono text-xs">{short(path)}</span><Copy path={path} /></span>
);

function AboutLinks() {
  const t = useT();
  return (
    <Row label={t('aboutLinks')}>
      <span className="flex flex-wrap gap-4">
        {LINKS.map(([k, href]) => <a key={k} href={href} target="_blank" rel="noreferrer" className="text-link hover:underline">{t(k)}</a>)}
      </span>
    </Row>
  );
}

function AboutPaths({ active }: { active: boolean }) {
  const t = useT();
  const capabilities = useAppSelector(selectCapabilitiesKnown);
  const about = useResource(aboutResource, undefined, { on: active });
  const d = about.data;
  return (
    <>
      <SettingsFail error={about.failed ? about.error : null} />
      {d && (
        <>
          <Row label={t('aboutState')}><Path path={d.stateDir} /></Row>
          <Row label={t('aboutLogs')}>{d.logs.length ? d.logs.map((l) => <Path key={l} path={l} />) : <span className="text-xs text-muted-foreground">{t(NO_LOGS[capabilities?.provider ?? 'claude'])}</span>}</Row>
          <Row label={t('aboutNode')}><span className="font-mono text-xs">{d.node} · pid {d.pid}</span></Row>
        </>
      )}
    </>
  );
}

/**
 * The Settings tab's own parts. Dictation (30) is the voice plugin's; the Defaults rows interleave with the controls'
 * mode (30), the update's two (40, 50), the projects' rail (70) and the composer's shell of `! cmd` (90); About's rows
 * follow the update's version (10).
 */
export const SETTINGS: SettingsSection[] = [
  { id: 'storage', order: 20, title: 'setStorage', render: StorageSection },
  { id: 'defaults', order: 40, title: 'setDefaults' },
  { id: 'lang', in: 'defaults', group: 'interface', order: 10, render: LangRow },
  { id: 'scale', in: 'defaults', group: 'interface', order: 20, render: ScaleRow },
  { id: 'audit', in: 'defaults', group: 'logs', order: 60, render: AuditRow },
  { id: 'sounds', in: 'defaults', group: 'notifications', order: 80, render: SoundsRow },
  { id: 'themes', order: 50, title: 'setThemes', render: Themes },
  { id: 'about', order: 60, title: 'setAbout' },
  { id: 'aboutLinks', in: 'about', order: 20, render: AboutLinks },
  { id: 'aboutPaths', in: 'about', order: 30, render: AboutPaths },
];
