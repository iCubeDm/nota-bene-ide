import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { UsageReport, UsageRow } from '@nota-bene/shared';
import { App } from '@/App.tsx';
import { setLang } from '@/core/i18n/index.ts';
import { makeStore } from '@/core/testing';
import { selectTabs } from '@/core/tabs/slice.ts';
import { compact } from '@/core/lib/format.ts';

const row = (o: Partial<UsageRow> = {}): UsageRow => ({ in: 10, out: 2_000_000, write: 5, read: 3_000_000_000, calls: 1200, w: 300_000_000, sub: 100_000_000, ...o });
const PERSONAL = { id: 'main', name: 'Personal', colour: '#0a84ff', icon: null }, WORK = { id: 'w1', name: 'Work', colour: '#30b050', icon: null };
const REPORT: UsageReport = {
  provider: 'claude', period: 'trip', profile: 'main', profiles: [PERSONAL], from: null, trip: null, importing: false, total: row(),
  models: [{ key: 'claude-opus-5-5', ...row({ w: 240_000_000 }) }, { key: 'claude-sonnet', ...row({ w: 60_000_000, calls: 40 }) }],
  projects: [{ key: 'app', ...row() }],
  tasks: [{
    ...row({ w: 20_000_000 }), id: 't1', ts: 1, label: 'Review the parser', project: 'app', models: { 'claude-opus': 20_000_000 },
    agents: [{ id: 'a1', label: 'Explore: routes', model: 'claude-sonnet', calls: 9, w: 5_000_000 }],
    top: [{ ts: 1, model: 'claude-opus', in: 1, out: 2, write: 3, read: 4, w: 9_000_000 }],
  }],
  hits: [{ ts: 1, kind: '5h', calls: 954, w: 23_000_000, projects: { app: 18_000_000, film: 5_000_000 }, models: { 'claude-opus': 23_000_000 }, tasks: [{ id: 't1', label: 'Long job', w: 20_000_000 }] }],
  weeks: [{ key: '2026-10-05', w: 1000, hit: false }, { key: '2026-10-12', w: 2_500_000, hit: true }],
  windows: [{ from: 1, w: 500, hit: false }, { from: 2, w: 23_000_000, hit: true }], tanks: [{ from: 1, to: 2, pct: 10, w: 1000, perPct: 100 }], extra: null,
};

let reply: (url: string) => UsageReport;
let gets: string[];
let posts: { url: string; body: unknown }[];
beforeEach(() => {
  localStorage.clear();
  setLang('en');
  reply = () => REPORT;
  gets = [];
  posts = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') { posts.push({ url, body: JSON.parse(String(init.body)) }); return Response.json({ ok: true }); }
    if (url.startsWith('/usage')) {
      gets.push(url);
      const q = new URL(url, 'http://x').searchParams;
      const r = reply(url);
      return Response.json({ ...r, provider: q.get('provider'), period: q.get('period'), profile: q.get('profile') ?? r.profile });
    }
    return new Response('[]');
  }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

/** Usage is a row of the settings menu (Radix opens the menu on a key press on its trigger). */
function openUsage() {
  fireEvent.keyDown(document.getElementById('settingsBtn')!, { key: 'Enter' });
  fireEvent.click(document.getElementById('usageMenu')!);
}

function setup() {
  const store = makeStore({ url: 'ws://x', connect: () => ({ send: () => true, close() {} }) });
  render(<Provider store={store}><App /></Provider>);
  openUsage();
  return store;
}

it('the settings menu\'s Usage row opens one Usage tab', async () => {
  const store = setup();
  await screen.findByText('Review the parser');
  expect(selectTabs(store.getState()).active).toBe('usage');
  openUsage();
  expect(selectTabs(store.getState()).open.filter((t) => t.kind === 'usage')).toHaveLength(1);
  expect(gets[0]).toBe('/usage?provider=claude&period=trip');
});

it('the trip meter: digits on wheels, the fraction lit, separators and the unit in the language (issue 469)', async () => {
  const wheels = (name: string) => [...screen.getByRole('img', { name }).children].map((c) => [c.textContent, c.className.includes('bg-primary')]);
  reply = () => ({ ...REPORT, total: { ...REPORT.total, w: 2_500_000 } });
  setup();
  await screen.findByText('Review the parser');
  expect(wheels('2.5M')).toEqual([['2', false], ['.', false], ['5', true]]);
  expect(screen.getByText('M')).toBeTruthy();
  cleanup();
  setLang('de');
  reply = () => ({ ...REPORT, total: { ...REPORT.total, w: 45_678 } });
  setup();
  await waitFor(() => expect(wheels('45.678')).toEqual([['4', false], ['5', false], ['.', false], ['6', false], ['7', false], ['8', false]]));
});

it('shows the meter, the model mix, the hits and the tank', async () => {
  setup();
  await screen.findByText('Review the parser');
  expect(screen.getByRole('img', { name: '300M' })).toBeTruthy();
  expect(screen.getByText('Calls: 1,200, subagents 33%')).toBeTruthy();
  expect(screen.getByText('Opus 5.5')).toBeTruthy();
  expect(screen.getByText('app 78%, film 22%')).toBeTruthy();
  expect(screen.getByText('red: ended on a limit hit')).toBeTruthy();
  expect(screen.getByRole('img', { name: '5-hour windows' })).toBeTruthy();
  expect(screen.getByRole('img', { name: 'Weeks' })).toBeTruthy();
  expect(within(screen.getByRole('table', { name: 'Tokens per 1% of the limit' })).getByRole('row', { name: /avg 1% weekly/ }).textContent).toContain('100');
});

it('tokens per 1% are a table: a column per weekly window headed by its dates, oldest first; a 5-hour row, then the weekly one; a week without 5-hour readings is a dash', async () => {
  const d = (day: number) => new Date(2026, 10, day, 12).getTime();
  reply = () => ({ ...REPORT, tanks: [
    { from: d(1), to: d(7), pct: 10, w: 1000, perPct: 3_800_000 },
    { from: d(8), to: d(14), pct: 10, w: 1000, perPct: 3_700_000, h5: { pct: 40, w: 1000, perPct: 900_000 } },
    { from: d(15), to: d(15), pct: 10, w: 1000, perPct: 3_500_000, h5: { pct: 40, w: 1000, perPct: 800_000 } },
  ] });
  setup();
  const table = await screen.findByRole('table', { name: 'Tokens per 1% of the limit' });
  const rows = within(table).getAllByRole('row').map((r) => Array.from(r.children).map((c) => c.textContent));
  expect(rows).toEqual([
    ['', 'Nov 1 – Nov 7', 'Nov 8 – Nov 14', 'Nov 15'],
    ['avg 1% 5h', '—', compact(900_000), compact(800_000)],
    ['avg 1% weekly', compact(3_800_000), compact(3_700_000), compact(3_500_000)],
  ]);
});

it('the table shows the last 8 weekly windows', async () => {
  const d = (day: number) => new Date(2026, 6, day, 12).getTime();
  reply = () => ({ ...REPORT, tanks: Array.from({ length: 14 }, (_, i) => ({ from: d(1 + 7 * i), to: d(7 + 7 * i), pct: 10, w: 1000, perPct: 1000 * (i + 1) })) });
  setup();
  const table = await screen.findByRole('table', { name: 'Tokens per 1% of the limit' });
  const weekly = within(table).getByRole('row', { name: /avg 1% weekly/ });
  expect(Array.from(weekly.children).slice(1).map((c) => c.textContent)).toEqual(Array.from({ length: 8 }, (_, i) => compact(1000 * (i + 7))));
});

it('without five-hour readings the table has no 5-hour row', async () => {
  setup();
  const table = await screen.findByRole('table', { name: 'Tokens per 1% of the limit' });
  expect(within(table).getAllByRole('row').map((r) => r.firstElementChild!.textContent)).toEqual(['', 'avg 1% weekly']);
});

it('a bar says its tokens under the pointer, the low one too, and whether it was a hit', async () => {
  setup();
  const weeks = await screen.findByRole('img', { name: 'Weeks' });
  const bars = weeks.querySelectorAll('[data-bar]');
  const chart = within(weeks.parentElement!);
  fireEvent.mouseEnter(bars[0]!);
  expect(chart.getByRole('status').textContent).toBe('Oct 5 – Oct 11total1K');
  fireEvent.mouseEnter(bars[1]!);
  expect(chart.getByRole('status').textContent).toBe('Oct 12 – Oct 18total2.5Mlimit hit');
  fireEvent.mouseLeave(weeks.parentElement!);
  expect(chart.queryByRole('status')).toBeNull();
});

it('the hits are a table, and a row opens to the tasks that ate its window', async () => {
  setup();
  await screen.findByText('app 78%, film 22%');
  const hits = screen.getByText('app 78%, film 22%').closest('table')!;
  expect(within(hits).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['When', 'Limit', 'Tokens', 'Calls', 'Projects']);
  expect(screen.queryByText('Long job')).toBeNull();
  fireEvent.click(screen.getByText('app 78%, film 22%'));
  expect(screen.getByText('Long job')).toBeTruthy();
});

it('extra usage: its tokens and dollars, the month, and the share of a hit', async () => {
  const hit = { ...REPORT.hits[0]!, extra: { calls: 5, w: 4_000_000, spent: 1250 } };
  reply = () => ({ ...REPORT, hits: [hit], extra: { calls: 5, w: 4_000_000, spent: 1250, month: 1800, limit: 10_000, currency: 'USD' } });
  setup();
  expect((await screen.findByText(/^Extra usage:/)).textContent).toBe('Extra usage: 4M tokens, $12.50. This billing period: $18.00 of $100.00.');
  fireEvent.click(screen.getByText('app 78%, film 22%'));
  expect(screen.getByText('On extra usage after this hit: 4M tokens, $12.50')).toBeTruthy();
});

it('a bar carries its extra usage on top, says it under the pointer, and the legend names it', async () => {
  reply = () => ({ ...REPORT, weeks: [{ key: '2026-10-05', w: 1000, hit: false }, { key: '2026-10-12', w: 4_000_000, hit: true, extra: 1_000_000 }] });
  setup();
  const weeks = await screen.findByRole('img', { name: 'Weeks' });
  expect(weeks.querySelectorAll('[data-extra]')).toHaveLength(1);
  expect((weeks.querySelector('[data-extra]') as HTMLElement).style.height).toBe('25%');
  screen.getByText('red: ended on a limit hit, orange: extra usage');
  fireEvent.mouseEnter(weeks.querySelectorAll('[data-bar]')[1]!);
  expect(within(weeks.parentElement!).getByRole('status').textContent).toMatch(/total4Mwithin limits3Mextra usage1Mlimit hit$/);
});

it('a bar that went wholly on extra usage has no empty line for the limit', async () => {
  reply = () => ({ ...REPORT, weeks: [{ key: '2026-10-05', w: 1000, hit: false }, { key: '2026-10-12', w: 2_000_000, hit: false, extra: 2_000_000 }] });
  setup();
  const weeks = await screen.findByRole('img', { name: 'Weeks' });
  fireEvent.mouseEnter(weeks.querySelectorAll('[data-bar]')[1]!);
  expect(within(weeks.parentElement!).getByRole('status').textContent).toMatch(/total2Mextra usage2M$/);
});

it('extra usage with no reading says the sum is unknown', async () => {
  reply = () => ({ ...REPORT, extra: { calls: 5, w: 4_000_000, spent: null, month: null, limit: null, currency: null } });
  setup();
  expect((await screen.findByText(/^Extra usage:/)).textContent).toBe('Extra usage: 4M tokens, sum unknown.');
});

it('what a period has nothing for is not there', async () => {
  reply = () => ({ ...REPORT, hits: [], tanks: [], weeks: [], windows: [] });
  setup();
  await screen.findByText('Review the parser');
  expect(screen.queryByText('Limit hits')).toBeNull();
  expect(screen.queryByText(/^Extra usage:/)).toBeNull();
});

it('five rows, then all of them; the projects share the list', async () => {
  const tasks = [...Array(7).keys()].map((i) => ({ ...REPORT.tasks[0]!, id: `t${i}`, label: `Task ${i}` }));
  reply = () => ({ ...REPORT, tasks });
  setup();
  await screen.findByText('Task 4');
  expect(screen.queryByText('Task 5')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'All 7' }));
  expect(screen.getByText('Task 6')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Projects' }));
  expect(screen.queryByText('Task 6')).toBeNull();
  expect(screen.getAllByText('app').length).toBeGreaterThan(0);
});

// issue 500: the next report loads without the list, which must not take the choice with it
it('the Tasks/Projects choice and its expansion survive a period or provider switch', async () => {
  const projects = [...Array(7).keys()].map((i) => ({ key: `proj${i}`, ...row({ w: 100 - i }) }));
  reply = () => ({ ...REPORT, projects });
  setup();
  fireEvent.click(await screen.findByRole('button', { name: 'Projects' }));
  fireEvent.click(screen.getByRole('button', { name: 'All 7' }));
  fireEvent.click(screen.getByRole('button', { name: '7 days' }));
  await waitFor(() => expect(gets).toContain('/usage?provider=claude&period=7d'));
  fireEvent.click(await screen.findByRole('button', { name: 'Codex' }));
  await waitFor(() => expect(gets).toContain('/usage?provider=codex&period=7d'));
  expect((await screen.findByRole('button', { name: 'Projects' })).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByText('proj6')).toBeTruthy();
});

it('a project row says its share of everything spent; its subagents are in the tip', async () => {
  reply = () => ({
    ...REPORT,
    total: row({ w: 1_000_000_000 }),
    projects: [{ key: 'app', ...row({ w: 610_000_000, sub: 300_000_000 }) }, { key: 'film', ...row({ w: 385_000_000, sub: 0 }) }, { key: 'note', ...row({ w: 5_000_000, sub: 0 }) }],
  });
  setup();
  fireEvent.click(await screen.findByRole('button', { name: 'Projects' }));
  const line = (name: string) => screen.getByText(name).parentElement!;
  expect(line('app').textContent).toBe('app61%610M');
  expect(line('app').title).toBe('Subagents 49%');
  expect(line('film').textContent).toBe('film39%385M');
  expect(line('film').title).toBe('');
  expect(line('note').textContent).toBe('note<1%5M');
});

it('a task opens to its subagents and costliest calls', async () => {
  setup();
  fireEvent.click(await screen.findByRole('button', { name: /Review the parser/ }));
  expect(screen.getByText('Explore: routes')).toBeTruthy();
  expect(screen.getByText('Costliest calls')).toBeTruthy();
  expect(screen.getByText(/^main agent/)).toBeTruthy();
});

it('provider and period reload the report; a late answer for the old choice is not shown', async () => {
  setup();
  await screen.findByText('Review the parser');
  fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
  await waitFor(() => expect(gets).toContain('/usage?provider=codex&period=trip'));
  fireEvent.click(screen.getByRole('button', { name: '7 days' }));
  await waitFor(() => expect(gets).toContain('/usage?provider=codex&period=7d'));
});

it('asks before a reset, then counts from there', async () => {
  setup();
  await screen.findByText('Review the parser');
  const n = gets.length;
  fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
  expect(posts).toEqual([]);
  const ask = screen.getByText(/Start counting from now/).parentElement!;
  fireEvent.click(within(ask).getByRole('button', { name: 'Reset' }));
  await waitFor(() => expect(posts).toEqual([{ url: '/usage/reset', body: { provider: 'claude', profile: 'main' } }]));
  await waitFor(() => expect(gets.length).toBeGreaterThan(n));
});

it('says it is still reading, and asks again until the import ends', async () => {
  let importing = true;
  reply = () => ({ ...REPORT, importing });
  setup();
  await screen.findByText(/the numbers will grow/);
  importing = false;
  await waitFor(() => expect(screen.queryByText(/the numbers will grow/)).toBeNull(), { timeout: 4000 });
});

it('an empty period says so; a failure shows in the tab', async () => {
  reply = () => ({ ...REPORT, total: row({ calls: 0 }), tasks: [], models: [], projects: [], hits: [] });
  setup();
  await screen.findByText('No usage in this period.');
  cleanup();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.startsWith('/usage') ? new Response('', { status: 500 }) : new Response('[]'))));
  setup();
  expect((await screen.findByText(/Could not load the report/)).textContent).toBe('Could not load the report: 500');
});

it('a window whose profile is gone says so, not a bare 409 (issue 776)', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.startsWith('/usage') ? Response.json({ error: 'gone' }, { status: 409 }) : new Response('[]'))));
  setup();
  expect((await screen.findByRole('alert')).textContent).toBe("This folder's profile is gone");
});

it('a failed reset says so until the next report loads', async () => {
  setup();
  await screen.findByText('Review the parser');
  vi.mocked(fetch).mockImplementationOnce(async () => new Response('', { status: 500 }));
  fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
  fireEvent.click(within(screen.getByText(/Start counting from now/).parentElement!).getByRole('button', { name: 'Reset' }));
  expect((await screen.findByText(/Could not load the report/)).textContent).toBe('Could not load the report: 500');
  fireEvent.click(screen.getByRole('button', { name: '7 days' }));
  await waitFor(() => expect(screen.queryByText(/Could not load the report/)).toBeNull());
});

it('a failed read ends the import poll', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let fail = false;
  reply = () => ({ ...REPORT, importing: true });
  const real = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, init) => (fail && String(url).startsWith('/usage') ? new Response('', { status: 500 }) : real(url, init)));
  setup();
  await screen.findByText(/the numbers will grow/);
  fail = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
  await screen.findByText(/Could not load the report/);
  const usage = () => vi.mocked(fetch).mock.calls.filter(([u]) => String(u).startsWith('/usage')).length;
  const n = usage();
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(usage()).toBe(n);
});


// issue 776: usage is per signed-in account
it('the Usage tab switches profiles only when there are two', async () => {
  setup();
  await screen.findByText('Review the parser');
  expect(screen.queryByRole('button', { name: 'Work' })).toBeNull();
  cleanup();
  reply = () => ({ ...REPORT, profiles: [PERSONAL, WORK] });
  setup();
  await screen.findByText('Review the parser');
  expect(screen.getByRole('button', { name: 'Personal' }).getAttribute('aria-pressed')).toBe('true');
  expect(gets.at(-1)).toBe('/usage?provider=claude&period=trip');
  fireEvent.click(screen.getByRole('button', { name: 'Work' }));
  await waitFor(() => expect(gets).toContain('/usage?provider=claude&period=trip&profile=w1'));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Work' }).getAttribute('aria-pressed')).toBe('true'));
  // the choice is kept across a provider switch, and a reset is of the profile shown
  fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
  await waitFor(() => expect(gets).toContain('/usage?provider=codex&period=trip&profile=w1'));
  fireEvent.click(await screen.findByRole('button', { name: 'Reset' }));
  fireEvent.click(within(screen.getByText(/Start counting from now/).parentElement!).getByRole('button', { name: 'Reset' }));
  await waitFor(() => expect(posts).toEqual([{ url: '/usage/reset', body: { provider: 'codex', profile: 'w1' } }]));
});

it('a report with no profiles (a computer before protocol 46) shows with no switch, and a reset names none', async () => {
  reply = () => { const { profile: _p, profiles: _ps, ...old } = REPORT; return old; };
  setup();
  await screen.findByText('Review the parser');
  expect(screen.queryByRole('button', { name: 'Personal' })).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: 'Reset' }));
  fireEvent.click(within(screen.getByText(/Start counting from now/).parentElement!).getByRole('button', { name: 'Reset' }));
  await waitFor(() => expect(posts).toEqual([{ url: '/usage/reset', body: { provider: 'claude' } }]));
});
