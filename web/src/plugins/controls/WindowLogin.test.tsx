import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CLAUDE_CAPABILITIES, PROTOCOL, type AgentCapabilities, type LoginRow, type ServerEvent } from '@nota-bene/shared';
import { setLang, t } from '@/core/i18n/index.ts';
import { getToasts } from '@/core/shell/toast.ts';
import { makeStore } from '@/core/testing';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/sdk/ui';
import { WindowLogin } from './WindowLogin.tsx';

beforeEach(() => setLang('en'));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const CODEX: AgentCapabilities = { ...CLAUDE_CAPABILITIES, provider: 'codex' };

/** the rows as the chip's menu holds them, open */
function setup(logins: LoginRow[], capabilities = CLAUDE_CAPABILITIES, answer: () => Response | Promise<Response> = () => Response.json({})) {
  const posts: unknown[] = [];
  const now = { current: 'default' };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    expect(url).toBe('/agent-logins');
    if (init?.method !== 'POST') return Response.json({ current: now.current, logins });
    posts.push(JSON.parse(String(init.body)));
    return answer();
  }));
  let ev!: (e: ServerEvent) => void;
  const store = makeStore({ url: 'ws://x', connect: ((_u: unknown, e: typeof ev, st: (s: 'open' | 'closed') => void) => { ev = e; st('open'); return { send: () => true, close() {} }; }) as never });
  render(<Provider store={store}><DropdownMenu open><DropdownMenuTrigger>chip</DropdownMenuTrigger><DropdownMenuContent><WindowLogin /></DropdownMenuContent></DropdownMenu></Provider>);
  act(() => ev({ kind: 'hello', protocol: PROTOCOL, capabilities }));
  return { posts, ev, now };
}

const openSub = async (name: RegExp) => userEvent.click(await screen.findByRole('menuitem', { name }));

it('one login: an item of its own with its plan, which does nothing, and + Add login, no submenu', async () => {
  const { posts } = setup([{ id: 'default', name: 'me@example.com', plan: 'max', usage: { week: 6, h5: 23, at: 1 } }]);
  expect(await screen.findByText('me@example.com')).toBeInTheDocument();
  expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['me@example.commax · week 6% · 5h 23%', t('loginAdd')]);
  expect(screen.getByRole('menuitem', { name: /me@example\.com/ })).not.toHaveAttribute('aria-haspopup');
  await userEvent.click(screen.getByRole('menuitem', { name: /me@example\.com/ }));
  expect(posts).toEqual([]);
  await userEvent.click(screen.getByRole('menuitem', { name: t('loginAdd') }));
  await waitFor(() => expect(posts).toEqual([{ add: true }]));
});

it('the submenu lists logins with their last reading and switches', async () => {
  const { posts } = setup([
    { id: 'default', name: 'me@example.com' },
    { id: 'l2', name: 'team@example.com', org: 'Team', usage: { week: 40, h5: 10, at: 1 } },
  ]);
  await openSub(/me@example\.com/);
  expect(await screen.findByRole('menuitemradio', { name: 'me@example.com' })).toBeChecked();
  await userEvent.click(screen.getByRole('menuitemradio', { name: 'team@example.com week 40% · 5h 10%' }));
  await waitFor(() => expect(posts).toEqual([{ login: 'l2' }]));
});

it('an unnamed login is called Claude', async () => {
  setup([{ id: 'default', name: '' }, { id: 'l2', name: 'team@example.com' }]);
  expect(await screen.findByRole('menuitem', { name: /^Claude/ })).toBeInTheDocument();
});

it('while the agent works no login can be picked; once idle the current one can, to end a pending + Add login', async () => {
  const { posts, ev } = setup([{ id: 'default', name: 'me@example.com' }, { id: 'l2', name: 'team@example.com' }]);
  act(() => ev({ kind: 'user', id: 'u1', text: 'work', ts: 1 }));
  await openSub(/me@example\.com/);
  expect(await screen.findByRole('menuitemradio', { name: 'team@example.com' })).toHaveAttribute('aria-disabled', 'true');
  act(() => ev({ kind: 'agent', e: { t: 'turn-end', stop: 'done', secs: 1, answers: 'all', queued: 0 }, ts: 2 }));
  await waitFor(() => expect(screen.getByRole('menuitemradio', { name: 'me@example.com' })).not.toHaveAttribute('aria-disabled'));
  await userEvent.click(screen.getByRole('menuitemradio', { name: 'me@example.com' }));
  await waitFor(() => expect(posts).toEqual([{ login: 'default' }]));
});

it('a reading whose reset has passed shows as empty; a signed-out login is not offered', async () => {
  setup([
    { id: 'default', name: 'me@example.com' },
    { id: 'l2', name: 'team@example.com', usage: { week: 40, h5: 100, h5Reset: Date.now() - 1, at: 1 } },
    { id: 'l3', name: '', signedOut: true },
  ]);
  await openSub(/me@example\.com/);
  expect(await screen.findByRole('menuitemradio', { name: 'team@example.com week 40% · 5h 0%' })).toBeInTheDocument();
  expect(screen.getAllByRole('menuitemradio')).toHaveLength(2);
});

it('in a Codex window: nothing (the chip shows the profile\'s ChatGPT account itself)', async () => {
  setup([{ id: 'default', name: 'me@example.com' }, { id: 'c2', name: 'team@example.com' }], CODEX);
  await act(async () => {});
  expect(screen.queryByRole('menuitem')).toBeNull();
  expect(screen.queryByText('me@example.com')).toBeNull();
});

it('a switch under way holds the rows; a refusal says why in the page\'s language', async () => {
  const held = Promise.withResolvers<Response>();
  let answer = (): Response | Promise<Response> => held.promise;
  setup([{ id: 'default', name: 'me@example.com' }, { id: 'l2', name: 'team@example.com' }], CLAUDE_CAPABILITIES, () => answer());
  await openSub(/me@example\.com/);
  await userEvent.click(await screen.findByRole('menuitemradio', { name: 'team@example.com' }));
  await waitFor(() => expect(screen.getByRole('menuitem', { name: t('loginAdd') })).toHaveAttribute('aria-disabled', 'true'));
  held.resolve(Response.json({ current: 'l2' }));
  await waitFor(() => expect(screen.getByRole('menuitem', { name: t('loginAdd') })).not.toHaveAttribute('aria-disabled'));
  setLang('ru');
  answer = () => Response.json({ where: 'busy', error: '' }, { status: 409 });
  await userEvent.click(screen.getByRole('menuitemradio', { name: 'me@example.com' }));
  await waitFor(() => expect(getToasts().some((x) => x.title === t('switchFail') && x.msg === t('vcsSwitchBusy'))).toBe(true));
  answer = () => Response.json({ error: '' }, { status: 503 });
  await userEvent.click(screen.getByRole('menuitemradio', { name: 'me@example.com' }));
  await waitFor(() => expect(getToasts().some((x) => x.msg === t('serverLogDetail'))).toBe(true));
});
