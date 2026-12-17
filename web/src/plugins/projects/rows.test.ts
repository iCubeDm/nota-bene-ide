import { expect, it } from 'vitest';
import { badgeOf, foldRows, groupByProfile, initials, rowTitle, titlePrefix } from './rows.ts';
import type { RunningRow } from './api.ts';

const row = (o: Partial<RunningRow>): RunningRow => ({
  provider: 'claude', port: 4791, root: '/w/a', title: null, session: null, state: 'idle', current: false, clients: 0, unseen: 0, last: null, ...o,
});

it('the windows of one folder make one row: the most urgent state, the summed unseen, the newest last message', () => {
  const rows = foldRows([
    row({ port: 1, root: '/w/site', state: 'idle', unseen: 2, last: { role: 'assistant', text: 'old', at: 10 } }),
    row({ port: 2, root: '/w/site', provider: 'codex', state: 'working', unseen: 1, last: { role: 'assistant', text: 'new', at: 20 } }),
    row({ port: 3, root: '/w/notes', state: 'restarting' }),
  ]);
  const site = rows.find((r) => r.root === '/w/site')!;
  expect(site).toMatchObject({ state: 'working', unseen: 3, last: { text: 'new' }, current: false });
  expect(site.windows.map((w) => w.port)).toEqual([2, 1]); // newest event first
  expect(rows.find((r) => r.root === '/w/notes')!.state).toBe('restarting');
});

it('waiting beats working beats idle beats silent beats restarting; a folder with this window is current', () => {
  expect(foldRows([row({ state: 'silent' }), row({ port: 2, state: 'waiting' })])[0]!.state).toBe('waiting');
  expect(foldRows([row({ state: 'idle' }), row({ port: 2, state: 'silent' })])[0]!.state).toBe('idle');
  expect(foldRows([row({ state: 'restarting' }), row({ port: 2, state: 'silent', current: true })])[0]).toMatchObject({ state: 'silent', current: true });
});

it('rows sort: waiting, then with unseen replies, then the rest; newest first within each; then by folder name', () => {
  const at = (n: number) => ({ role: 'assistant' as const, text: 'x', at: n });
  const order = foldRows([
    row({ root: '/w/b', last: at(50) }),
    row({ root: '/w/a', last: at(50) }),
    row({ root: '/w/new', unseen: 1, last: at(10) }),
    row({ root: '/w/newer', unseen: 4, last: at(30) }),
    row({ root: '/w/ask', state: 'waiting', last: at(1) }),
    row({ root: '/w/latest', last: at(90) }),
  ]).map((r) => r.root);
  expect(order).toEqual(['/w/ask', '/w/newer', '/w/new', '/w/latest', '/w/a', '/w/b']);
});

it('one badge over the other projects: ! when any waits, else the unseen count, else none', () => {
  const r = (o: Partial<{ state: RunningRow['state']; unseen: number; current: boolean }>) => ({ state: 'idle' as const, unseen: 0, current: false, ...o });
  expect(badgeOf([r({ unseen: 3 }), r({ state: 'waiting' })])).toBe('!');
  expect(badgeOf([r({ unseen: 3 }), r({ unseen: 1 })])).toBe(4);
  expect(badgeOf([r({ state: 'waiting', current: true, unseen: 5 })])).toBeNull();
  expect(badgeOf([])).toBeNull();
});

it('the tab title carries the same badge', () => {
  expect(titlePrefix('!')).toBe('(!) ');
  expect(titlePrefix(4)).toBe('(4) ');
  expect(titlePrefix(null)).toBe('');
});

it('issue 509: a tile\'s letters: the first two words\' initials, else a word\'s first two characters, else ?', () => {
  expect(initials('Fix the login form')).toBe('FT');
  expect(initials('ai-ide')).toBe('AI');
  expect(initials('crossroad-raiders')).toBe('CR');
  expect(initials('notes')).toBe('NO');
  expect(initials('Починить вход')).toBe('ПВ');
  expect(initials('«пример»')).toBe('ПР');
  expect(initials('v2 — release, 3.1')).toBe('VR');
  expect(initials('42')).toBe('42');
  expect(initials('x')).toBe('X');
  expect(initials('— … !')).toBe('');
  expect(initials('')).toBe('');
  // by code point, not UTF-16 unit; marks stay inside a word; uppercased before the cut, so never more than two
  expect(initials('𠀀 𠀁')).toBe('𠀀𠀁');
  expect(initials('𝐀bc')).toBe('𝐀B');
  expect(initials('हिंदी परीक्षण')).toBe('हप');
  expect(initials('e\u0301cole normale')).toBe('ÉN');
  expect(initials('ﬁx it')).toBe('FI');
  expect(initials('ﬁx')).toBe('FI');
});

it('issue 509: a row\'s title: this window\'s own, else the first window with one, else none', () => {
  const [r] = foldRows([
    row({ port: 1, title: 'Newest', last: { role: 'assistant', text: 'x', at: 30 } }),
    row({ port: 2, title: 'Mine', current: true, last: { role: 'assistant', text: 'x', at: 20 } }),
  ]);
  expect(rowTitle(r!)).toBe('Mine');
  expect(rowTitle(foldRows([row({ port: 1, title: null, last: { role: 'assistant', text: 'x', at: 30 } }), row({ port: 2, title: 'Older' }), row({ port: 3, current: true })])[0]!)).toBe('Older');
  expect(rowTitle(foldRows([row({ port: 1 }), row({ port: 2, title: '' })])[0]!)).toBeNull();
});

const tag = (id: string, name: string, icon: string | null = null) => ({ id, name, colour: '#4f7cff', icon });
const PERSONAL = tag('main', 'Personal');
const WORK = tag('p-w1', 'Work', 'v1');

it('groupByProfile: main first, then by name, remote same-name merged, untagged last', () => {
  const rows = [
    { k: 'a', profile: tag('p-z', 'Zeta') },
    { k: 'b', profile: WORK },
    { k: 'c', profile: PERSONAL },
    { k: 'd' },
    { k: 'e', profile: tag('p-other', 'work', 'other-computer'), remote: { host: 'h', name: 'Studio' } },
    { k: 'f', profile: PERSONAL },
  ];
  const groups = groupByProfile(rows);
  expect(groups.map((g) => g.profile?.name ?? null)).toEqual(['Personal', 'Work', 'Zeta', null]);
  expect(groups.map((g) => g.rows.map((r) => r.k))).toEqual([['c', 'f'], ['b', 'e'], ['a'], ['d']]);
  // another computer's picture is its own profile's: this computer's tag stands for the group
  expect(groups[1]!.profile).toBe(WORK);
});

it('groupByProfile: a group of another computer alone has no picture to fetch', () => {
  const [g] = groupByProfile([{ profile: PERSONAL }, { profile: tag('q', 'Far', 'v9'), remote: {} }]).slice(1);
  expect(g!.profile).toMatchObject({ name: 'Far', icon: null });
});

it('groupByProfile: one profile: one headless group', () => {
  const rows = [{ profile: WORK }, { profile: WORK }, {}];
  expect(groupByProfile(rows)).toEqual([{ profile: null, rows }]);
  expect(groupByProfile([{}, {}]).map((g) => g.profile)).toEqual([null]);
  expect(groupByProfile([])).toEqual([]);
});
