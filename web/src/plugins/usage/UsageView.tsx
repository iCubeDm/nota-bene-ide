import { Fragment, useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { USAGE_PERIODS, type AgentProvider, type ProfileTag, type UsageHit, type UsagePeriod, type UsageProvider, type UsageReport, type UsageTank, type UsageTaskRow } from '@nota-bene/shared';
import { useAppDispatch, useAppSelector, getLang, openView, useT, defineResource, routes, useResource, compact, compactParts, money, num, percent, type TabView, send } from '@/sdk';
import { DropdownMenuItem, ICONS, MENU_ROW, ProfileMark, Svg, ViewPane } from '@/sdk/ui';

const POLL_MS = 2000;
export const usageResource = defineResource<{ provider: UsageProvider; period: UsagePeriod; profile?: string }, UsageReport>({
  id: 'usage.report',
  key: (a) => `${a.provider}\0${a.period}\0${a.profile ?? ''}`,
  route: (a) => routes.usage(a.provider, a.period, a.profile),
});
const AGENTS_SHOWN = 12, MODELS_SHOWN = 2, ROWS_SHOWN = 5, WEEKS_SHOWN = 16, WINDOWS_SHOWN = 32, TANKS_SHOWN = 8;
const PROVIDERS: { id: UsageProvider; name: string }[] = [{ id: 'claude', name: 'Claude' }, { id: 'codex', name: 'Codex' }];
const PERIOD_KEY = { trip: 'usagePeriodTrip', '7d': 'usagePeriod7d', '30d': 'usagePeriod30d', all: 'usagePeriodAll' } as const;
/** The named models, by rank in the report; everything else is the rest. */
const MODEL_COLOR = ['bg-primary', 'bg-nb-accent'];
const REST_COLOR = 'bg-muted-foreground';

export const pct = (a: number, b: number): string => percent(b > 0 ? a / b : 0);
/** A part of the whole: a tiny one never reads as nothing. */
export const part = (a: number, b: number): string => (a / b < 0.01 ? `<${percent(0.01)}` : pct(a, b));
const when = (ts: number): string => new Date(ts).toLocaleString(getLang(), { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const shortTime = (ts: number): string => new Date(ts).toLocaleDateString(getLang(), { day: 'numeric', month: 'short' });
/** A week's Monday, `plus` days on. */
const weekDay = (key: string, plus = 0): string => {
  const d = new Date(`${key}T12:00:00`);
  d.setDate(d.getDate() + plus);
  return shortTime(d.getTime());
};
/** claude-opus-5-5 reads Opus 5.5; anything else as it is. */
export const modelName = (id: string): string =>
  id.replace(/^claude-/, '').replace(/^([a-z])([a-z]*)-(\d+)-(\d+)$/, (_, a: string, b: string, major: string, minor: string) => `${a.toUpperCase()}${b} ${major}.${minor}`);

const CHOICE = 'cursor-pointer text-muted-foreground hover:text-foreground aria-pressed:text-foreground aria-pressed:shadow-[0_1px_0_currentColor]';
const ACTION = 'cursor-pointer rounded-md border border-border-soft px-3 py-1 text-[0.8125rem] text-muted-foreground hover:text-foreground';
const LINE = 'flex justify-between gap-4';
const ELLIPSIS = 'min-w-0 truncate';
const VALUE = 'font-mono text-[0.8125rem] whitespace-nowrap';
const TH = 'border-b border-border px-2 py-1 text-left text-xs font-medium text-muted-foreground first:pl-0';
const TD = 'border-b border-border-soft px-2 py-1.5 align-top first:pl-0';

/** The trip meter: whole digits on dark wheels, the fraction on lit ones, in the language's own short unit. */
function Odometer({ value }: { value: number }) {
  const WHEEL = 'block min-w-[0.82em] rounded-[3px] px-[0.06em] py-[0.2em] text-center';
  const parts = compactParts(value);
  const unit = parts.filter((p) => p.type === 'compact').map((p) => p.value).join('');
  let fraction = false;
  return (
    <>
      <span role="img" aria-label={compact(value)} className="inline-flex gap-0.5 font-mono text-[2.125rem] leading-none font-medium tabular-nums">
        {parts.flatMap((p, i) => {
          if (p.type === 'decimal') fraction = true;
          if (p.type === 'integer' || p.type === 'fraction') return [...p.value].map((c, j) => <span key={`${i}.${j}`} className={`${WHEEL} ${fraction ? 'bg-primary text-primary-foreground' : 'bg-muted'}`}>{c}</span>);
          return p.type === 'decimal' || p.type === 'group' ? [<span key={i} className="block py-[0.2em]">{p.value}</span>] : [];
        })}
      </span>
      {unit && <span className="text-muted-foreground">{unit}</span>}
    </>
  );
}

/** A share of the whole, one mark per part, with a gap between them. */
function Mix({ parts, className = 'h-1.5' }: { parts: { key: string; value: number; color: string }[]; className?: string }) {
  return (
    <div className={`flex gap-0.5 overflow-hidden rounded-sm ${className}`}>
      {parts.map((p) => <i key={p.key} className={`block min-w-0.5 ${p.color}`} style={{ flex: p.value }} />)}
    </div>
  );
}

function ModelMix({ r }: { r: UsageReport }) {
  const t = useT();
  const shown = r.models.slice(0, MODELS_SHOWN);
  const rest = r.models.slice(MODELS_SHOWN);
  const restW = rest.reduce((a, m) => a + m.w, 0);
  const parts = [
    ...shown.map((m, i) => ({ key: m.key, value: m.w, color: MODEL_COLOR[i]!, name: modelName(m.key), tip: t('usageModelTip', num(m.calls), compact(m.out), compact(m.write), compact(m.read)) })),
    ...(rest.length ? [{ key: '-', value: restW, color: REST_COLOR, name: t('usageRest'), tip: rest.map((m) => modelName(m.key)).join(', ') }] : []),
  ];
  return (
    <div className="mt-4">
      <Mix parts={parts} className="h-2" />
      <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-[0.8125rem]">
        {parts.map((p) => (
          <span key={p.key} title={p.tip}>
            <i className={`mr-1.5 inline-block size-2 rounded-sm ${p.color}`} />
            <span className="font-medium">{p.name}</span> {part(p.value, r.total.w)} <span className="font-mono text-xs text-muted-foreground">{compact(p.value)}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

type BarItem = { key: string; w: number; hit: boolean; extra?: number; label: string };

/** One line of a bar's tip. `color`: the bar's own, for the parts the chart paints. */
function TipRow({ name, value, color }: { name: string; value?: string; color?: string }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <span>{color && <i className={`mr-1.5 inline-block size-2 rounded-sm ${color}`} />}{name}</span>
      {value && <span className="font-mono">{value}</span>}
    </div>
  );
}

/** Bars with a tip under the pointer. The whole column answers, so a low bar is as easy to reach as a tall one. */
function Bars({ title, bars, first, last }: { title: string; bars: BarItem[]; first: string; last: string }) {
  const t = useT();
  const [at, setAt] = useState<number | null>(null);
  const max = Math.max(1, ...bars.map((b) => b.w));
  const tip = at === null ? undefined : bars[at];
  const side = at !== null && at < bars.length / 2 ? { left: `${at / bars.length * 100}%` } : { right: `${(bars.length - (at ?? 0) - 1) / bars.length * 100}%` };
  return (
    <figure className="m-0 min-w-0">
      <figcaption className="mb-1 text-xs text-muted-foreground">{title}</figcaption>
      <div className="relative" onMouseLeave={() => setAt(null)}>
        {tip && (
          <div role="status" className="pointer-events-none absolute bottom-full z-10 mb-1 rounded border border-border bg-popover px-2 py-1 text-xs whitespace-nowrap" style={side}>
            <div className="mb-0.5 text-muted-foreground">{tip.label}</div>
            <TipRow name={t('usageBarTotal')} value={compact(tip.w)} />
            {tip.extra && tip.w > tip.extra ? <TipRow name={t('usageBarLimit')} value={compact(tip.w - tip.extra)} /> : null}
            {tip.extra ? <TipRow name={t('usageBarExtra')} value={compact(tip.extra)} color="bg-warn" /> : null}
            {tip.hit && <TipRow name={t('usageHitShort')} color="bg-destructive" />}
          </div>
        )}
        <div className="flex h-14 gap-[3px]" role="img" aria-label={title}>
          {bars.map((b, i) => (
            <div key={b.key} data-bar onMouseEnter={() => setAt(i)} className="flex h-full min-w-0 flex-1 flex-col justify-end">
              {b.extra ? <i data-extra className="block min-h-0.5 w-full rounded-t-sm bg-warn" style={{ height: `${b.extra / max * 100}%` }} /> : null}
              {b.w > (b.extra ?? 0) && <i className={`block min-h-0.5 w-full ${b.extra ? '' : 'rounded-t-sm'} ${b.hit ? 'bg-destructive' : at === i ? 'bg-muted-foreground' : 'bg-border'}`} style={{ height: `${(b.w - (b.extra ?? 0)) / max * 100}%` }} />}
            </div>
          ))}
        </div>
      </div>
      <div className="mt-1 flex justify-between font-mono text-[0.6875rem] text-muted-foreground"><span>{first}</span><span>{last}</span></div>
    </figure>
  );
}

function HitRow({ h, currency }: { h: UsageHit; currency: string | null }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const went = Object.entries(h.projects).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([p, w]) => `${p} ${pct(w, h.w)}`).join(', ');
  return (
    <>
      <tr className="group cursor-pointer" onClick={() => setOpen(!open)}>
        <td className={TD}><button type="button" aria-expanded={open} className="cursor-pointer text-left whitespace-nowrap group-hover:text-link">{when(h.ts)}</button></td>
        <td className={`${TD} whitespace-nowrap`}>{h.kind === 'week' ? t('usageWeek') : t('usageH5')}</td>
        <td className={`${TD} text-right font-mono whitespace-nowrap`}>{compact(h.w)}</td>
        <td className={`${TD} text-right font-mono whitespace-nowrap`}>{num(h.calls)}</td>
        <td className={`${TD} whitespace-nowrap text-muted-foreground`}>{went}</td>
      </tr>
      {open && (
        <tr>
          <td colSpan={5} className="max-w-0 border-b border-border-soft pb-2 pl-3.5 text-muted-foreground">
            {h.extra && <div className="pb-1">{t('usageHitExtra', compact(h.extra.w), h.extra.spent === null ? t('usageSumUnknown') : money(h.extra.spent, currency))}</div>}
            {h.tasks.map((k) => <div key={k.id} className={LINE}><span className={ELLIPSIS}>{k.label || t('usageNoLabel')}</span><span className={VALUE}>{compact(k.w)}</span></div>)}
          </td>
        </tr>
      )}
    </>
  );
}

function Limits({ r }: { r: UsageReport }) {
  const t = useT();
  const [all, setAll] = useState(false);
  const windows = r.windows.slice(-WINDOWS_SHOWN);
  const weeks = r.weeks.slice(-WEEKS_SHOWN);
  const hits = r.hits.toReversed();
  if (windows.length === 0 && hits.length === 0 && r.tanks.length === 0 && !r.extra) return null;
  const extra = r.extra;
  return (
    <section className="grid min-w-0 gap-3">
      <div className="flex items-baseline justify-between gap-4">
        <h2 className="text-sm font-semibold text-foreground">{t('usageHits')}</h2>
        {(windows.some((w) => w.hit) || weeks.some((w) => w.hit)) && <span className="text-xs text-muted-foreground">{t('usageHitMark')}{[...windows, ...weeks].some((b) => b.extra) ? `, ${t('usageExtraMark')}` : ''}</span>}
      </div>
      {windows.length > 0 && (
        <Bars
          title={t('usageByWindow')} first={shortTime(windows[0]!.from)} last={shortTime(windows.at(-1)!.from)}
          bars={windows.map((w) => ({ key: String(w.from), w: w.w, hit: w.hit, ...(w.extra ? { extra: w.extra } : {}), label: when(w.from) }))}
        />
      )}
      {weeks.length > 1 && (
        <Bars
          title={t('usageByWeek')} first={weekDay(weeks[0]!.key)} last={weekDay(weeks.at(-1)!.key)}
          bars={weeks.map((w) => ({ key: w.key, w: w.w, hit: w.hit, ...(w.extra ? { extra: w.extra } : {}), label: `${weekDay(w.key)} – ${weekDay(w.key, 6)}` }))}
        />
      )}
      {hits.length > 0 && (
        <div className="min-w-0">
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-[0.8125rem]">
              <thead>
                <tr>
                  <th className={TH}>{t('usageWhen')}</th><th className={TH}>{t('usageLimit')}</th><th className={`${TH} text-right`}>{t('usageTokensCol')}</th>
                  <th className={`${TH} text-right`}>{t('usageCalls')}</th><th className={TH}>{t('usageProjects')}</th>
                </tr>
              </thead>
              <tbody>{hits.slice(0, all ? Infinity : ROWS_SHOWN).map((h) => <HitRow key={`${h.kind}${h.ts}`} h={h} currency={r.extra?.currency ?? null} />)}</tbody>
            </table>
          </div>
          {hits.length > ROWS_SHOWN && <button type="button" onClick={() => setAll(!all)} className={`${CHOICE} mt-1.5 text-[0.8125rem]`}>{all ? t('usageShowTop') : t('usageShowAll', hits.length)}</button>}
        </div>
      )}
      {extra && (
        <p className="text-[0.8125rem] text-muted-foreground" title={t('usageExtraTip')}>
          {t('usageExtra', compact(extra.w), extra.spent === null ? t('usageSumUnknown') : money(extra.spent, extra.currency))}
          {extra.month !== null && ` ${extra.limit === null ? t('usageExtraMonth', money(extra.month, extra.currency)) : t('usageExtraOf', money(extra.month, extra.currency), money(extra.limit, extra.currency))}`}
        </p>
      )}
      {r.tanks.length > 0 && <TankTable tanks={r.tanks.slice(-TANKS_SHOWN)} />}
    </section>
  );
}

/** Tokens per 1%: a column per weekly window, oldest first; the 5-hour row when a window has its readings, then the weekly one. */
function TankTable({ tanks }: { tanks: UsageTank[] }) {
  const t = useT();
  const span = (k: UsageTank): string => (shortTime(k.from) === shortTime(k.to) ? shortTime(k.from) : `${shortTime(k.from)} – ${shortTime(k.to)}`);
  const rows: { label: string; tip: string; cell: (k: UsageTank) => string }[] = [
    ...(tanks.some((k) => k.h5) ? [{ label: t('usageTank5h'), tip: t('usageTank5hTip'), cell: (k: UsageTank) => (k.h5 ? compact(k.h5.perPct) : '—') }] : []),
    { label: t('usageTank'), tip: t('usageTankTip'), cell: (k: UsageTank) => compact(k.perPct) },
  ];
  return (
    <div className="min-w-0 overflow-x-auto">
      <table aria-label={t('usageTankTable')} className="border-collapse text-[0.8125rem]">
        <thead>
          <tr><th className={TH} />{tanks.map((k) => <th key={k.from} className={`${TH} whitespace-nowrap text-right`}>{span(k)}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label}>
              <th scope="row" title={row.tip} className={`${TD} whitespace-nowrap text-left font-normal text-muted-foreground`}>{row.label}</th>
              {tanks.map((k) => <td key={k.from} className={`${TD} text-right font-mono`}>{row.cell(k)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TaskDetail({ task, color }: { task: UsageTaskRow; color: (model: string) => string }) {
  const t = useT();
  const agents = new Map(task.agents.map((a) => [a.id, a.label]));
  const parts = Object.entries(task.models).sort((a, b) => b[1] - a[1]).map(([key, value]) => ({ key, value, color: color(key) }));
  return (
    <div className="grid gap-2 px-2 pt-1 pb-3 pl-4 text-[0.8125rem] text-muted-foreground">
      <div>
        <div className="mb-1">{t('usageTaskLine', num(task.calls), pct(task.sub, task.w), when(task.ts))}</div>
        <Mix parts={parts} />
      </div>
      {task.agents.length > 0 && (
        <div>
          <div className="text-foreground">{t('usageSubagents')}</div>
          {task.agents.slice(0, AGENTS_SHOWN).map((a) => <div key={a.id} className={LINE}><span className={ELLIPSIS}>{a.label || a.id}</span><span className={VALUE}>{modelName(a.model)} {a.calls} {compact(a.w)}</span></div>)}
          {task.agents.length > AGENTS_SHOWN && <div>{t('usageMoreAgents', task.agents.length - AGENTS_SHOWN)}</div>}
        </div>
      )}
      <div>
        <div className="text-foreground">{t('usageTopCalls')}</div>
        {task.top.map((c, i) => <div key={i} className={LINE}><span className={ELLIPSIS}>{c.agent ? agents.get(c.agent) || c.agent : t('usageMain')}, {modelName(c.model)}, {t('usageCallLine', compact(c.out), compact(c.read))}</span><span className={VALUE}>{compact(c.w)}</span></div>)}
      </div>
    </div>
  );
}

/** A row over a bar of its share of the longest one. */
function Row({ share, children, ...button }: { share: number; children: ReactNode } & ComponentProps<'button'>) {
  const body = (
    <>
      <i aria-hidden className="absolute inset-y-0 left-0 -z-10 rounded bg-muted" style={{ width: `${share * 100}%` }} />
      {children}
    </>
  );
  const ROW = 'relative isolate my-px flex w-full items-baseline gap-4 rounded px-2 py-1.5 text-left text-[0.8125rem]';
  return button.onClick ? <button type="button" className={`group ${ROW} cursor-pointer`} {...button}>{body}</button> : <div className={ROW} title={button.title}>{body}</div>;
}

/** Which list "Where it went" shows and whether all of it: kept by the tab, so another report keeps it (issue 500). */
type SpentView = { list: 'tasks' | 'projects'; all: boolean };
type SpentProps = { view: SpentView; setView: (v: SpentView) => void };

function Spent({ r, color, view: { list, all }, setView }: { r: UsageReport; color: (model: string) => string } & SpentProps) {
  const t = useT();
  const [open, setOpen] = useState<string | null>(null);
  const items = list === 'tasks' ? r.tasks.length : r.projects.length;
  const shown = all ? Infinity : ROWS_SHOWN;
  const pick = (l: typeof list) => setView({ list: l, all: false });
  return (
    <section className="min-w-0">
      <div className="mb-1.5 flex items-baseline gap-3.5">
        <h2 className="text-sm font-semibold text-foreground">{t('usageSpent')}</h2>
        <button type="button" aria-pressed={list === 'tasks'} onClick={() => pick('tasks')} className={`${CHOICE} text-[0.8125rem]`}>{t('usageTasks')}</button>
        <button type="button" aria-pressed={list === 'projects'} onClick={() => pick('projects')} className={`${CHOICE} text-[0.8125rem]`}>{t('usageProjects')}</button>
      </div>
      {list === 'tasks' ? r.tasks.slice(0, shown).map((task) => (
        <Fragment key={task.id}>
          <Row share={task.w / r.tasks[0]!.w} aria-expanded={open === task.id} onClick={() => setOpen(open === task.id ? null : task.id)}>
            <span className={`${ELLIPSIS} flex-1 group-hover:text-link`}>{task.label || t('usageNoLabel')}</span>
            <span className="text-xs whitespace-nowrap text-muted-foreground">{task.project}</span>
            <span className={VALUE}>{compact(task.w)}</span>
          </Row>
          {open === task.id && <TaskDetail task={task} color={color} />}
        </Fragment>
      )) : r.projects.slice(0, shown).map((p) => (
        <Row key={p.key} share={p.w / r.projects[0]!.w} title={p.sub > 0 ? `${t('usageSubagents')} ${pct(p.sub, p.w)}` : undefined}>
          <span className={`${ELLIPSIS} flex-1`}>{p.key}</span>
          <span className="text-xs whitespace-nowrap text-muted-foreground">{part(p.w, r.total.w)}</span>
          <span className={VALUE}>{compact(p.w)}</span>
        </Row>
      ))}
      {items > ROWS_SHOWN && <button type="button" onClick={() => setView({ list, all: !all })} className={`${CHOICE} mt-1.5 text-[0.8125rem]`}>{all ? t('usageShowTop') : t('usageShowAll', items)}</button>}
    </section>
  );
}

function Report({ r, ...spent }: { r: UsageReport } & SpentProps) {
  const t = useT();
  const rank = new Map(r.models.map((m, i) => [m.key, i]));
  const color = (model: string) => MODEL_COLOR[rank.get(model) ?? MODEL_COLOR.length] ?? REST_COLOR;
  return (
    <>
      <div className="min-w-0">
        <ModelMix r={r} />
        <p className="mt-1 text-[0.8125rem] text-muted-foreground">{t('usageSide', num(r.total.calls), pct(r.total.sub, r.total.w))}</p>
      </div>
      <Limits r={r} />
      <Spent r={r} color={color} {...spent} />
    </>
  );
}

const live = (r: UsageReport): boolean => r.total.calls > 0 || r.importing;
/** The usage a window's agent opens on: omp has none of its own here. */
const USAGE_OF: Record<AgentProvider, UsageProvider> = { claude: 'claude', codex: 'codex', omp: 'claude' };

/** The Usage tab: exact token accounting from the transcripts of every project (the design note is in docs/superpowers/specs). */
export function UsageView({ active }: { active: boolean }) {
  const t = useT();
  const windowProvider = useAppSelector((s) => s.controls.capabilities?.provider);
  const [choice, setChoice] = useState<UsageProvider | null>(null);
  const provider: UsageProvider = choice ?? USAGE_OF[windowProvider ?? 'claude'];
  const [period, setPeriod] = useState<UsagePeriod>('trip');
  // issue 776: usage is per signed-in account; none chosen is the window's profile
  const [profileChoice, setProfileChoice] = useState<string | null>(null);
  const [profiles, setProfiles] = useState<ProfileTag[]>([]);
  const [resetError, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [spent, setSpent] = useState<SpentView>({ list: 'tasks', all: false });

  // an import still running is read again every POLL_MS; a failed read ends that
  const got = useResource(usageResource, { provider, period, ...(profileChoice ? { profile: profileChoice } : {}) }, { on: active, every: (now) => (now.data?.importing && !now.failed ? POLL_MS : 0) });
  const report = got.data;
  const error = resetError ?? (got.failed ? (got.status === undefined ? got.error : String(got.status)) : null);
  // the next report that loads clears a failed reset's line
  useEffect(() => { if (report) setError(null); }, [report]);
  // the switch stays while the next report loads; a computer before protocol 46 has none
  useEffect(() => { if (report) setProfiles(report.profiles ?? []); }, [report]);

  const reset = async () => {
    setAsking(false);
    const r = await send(routes.usageReset(), { provider, ...(shown?.profile ? { profile: shown.profile } : {}) }).catch(() => null);
    if (r?.ok) { setError(null); setPeriod('trip'); got.refresh(); } else setError(String(r?.status ?? 'network'));
  };

  const shown = report?.provider === provider && report.period === period && (!profileChoice || report.profile === profileChoice) ? report : null;
  const profile = profileChoice ?? report?.profile;
  return (
    <div className="nb-card nb-prose grid gap-6 px-6 py-5">
      <div className="grid gap-5">
        <div className="flex flex-wrap items-baseline gap-5 text-[0.8125rem]">
          <div className="flex gap-3">
            {PROVIDERS.map((p) => <button key={p.id} type="button" aria-pressed={provider === p.id} className={CHOICE} onClick={() => setChoice(p.id)}>{p.name}</button>)}
          </div>
          <div className="flex gap-3">
            {USAGE_PERIODS.map((p) => <button key={p} type="button" aria-pressed={period === p} className={CHOICE} onClick={() => setPeriod(p)}>{t(PERIOD_KEY[p])}</button>)}
          </div>
          {profiles.length >= 2 && (
            <div className="flex gap-3">
              {profiles.map((p) => (
                <button key={p.id} type="button" aria-pressed={profile === p.id} className={`${CHOICE} flex items-center gap-1.5`} onClick={() => setProfileChoice(p.id)}>
                  <ProfileMark tag={p} size={14} />{p.name}
                </button>
              ))}
            </div>
          )}
        </div>
        {shown && live(shown) && (
          <div className="flex flex-wrap items-center gap-3.5">
            <Odometer value={shown.total.w} />
            <span className="text-muted-foreground underline decoration-dotted underline-offset-3" title={t('usageTotalsTip', compact(shown.total.read), compact(shown.total.out))}>{t('usageTokens')}</span>
            {shown.from && shown.period === 'trip' && <span className="text-[0.8125rem] text-muted-foreground">{t('usageSince', when(shown.from))}</span>}
            <button type="button" onClick={() => setAsking(!asking)} aria-expanded={asking} className={`${ACTION} ml-auto`}>{t('usageReset')}</button>
          </div>
        )}
        {shown && !live(shown) && <div className="flex"><button type="button" onClick={() => setAsking(!asking)} aria-expanded={asking} className={`${ACTION} ml-auto`}>{t('usageReset')}</button></div>}
      </div>
      {asking && (
        <div className="flex flex-wrap items-center gap-3 rounded-md bg-muted px-3 py-2 text-[0.8125rem]">
          <span className="flex-1">{t('usageResetQ')}</span>
          <button type="button" onClick={() => void reset()} className={ACTION}>{t('usageReset')}</button>
          <button type="button" onClick={() => setAsking(false)} className={ACTION}>{t('cancel')}</button>
        </div>
      )}
      {/* 409: the window's folder has no profile (issue 776), so no account to report on */}
      {error && <p role="alert" className="text-[0.8125rem] text-destructive">{error === '409' ? t('usageProfileGone') : t('usageLoadFail', error)}</p>}
      {shown?.importing && <p role="status" className="text-[0.8125rem] text-warn">{t('usageImporting')}</p>}
      {!shown && !error && <p className="text-[0.8125rem] text-muted-foreground">{t('usageLoading')}</p>}
      {shown && (live(shown) ? <Report r={shown} view={spent} setView={setSpent} /> : <p className="text-[0.8125rem] text-muted-foreground">{t('usageEmpty')}</p>)}
    </div>
  );
}

/** Usage in the header's settings menu: opens the tab. */
export function UsageMenuRow() {
  const t = useT();
  const d = useAppDispatch();
  return (
    <DropdownMenuItem id="usageMenu" onSelect={() => d(openView('usage'))} className={`${MENU_ROW} [&>svg]:text-accent-usage`}>
      <Svg size={15}>{ICONS.usage}</Svg>
      <span className="flex-1">{t('usage')}</span>
    </DropdownMenuItem>
  );
}

/** The Usage tab: one per window; it stays mounted across a root change. */
export const usageTab: TabView<'usage'> = {
  kind: 'usage',
  label: (_tab, t) => t('usage'),
  render: ({ active }) => <ViewPane kind="usage" active={active}><UsageView active={active} /></ViewPane>,
};
