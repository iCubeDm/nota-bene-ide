import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CLAUDE_CAPABILITIES, PROTOCOL, type AgentCapabilities, type LoginRow, type ServerEvent } from '@nota-bene/shared';
import { setLang, t } from '@/core/i18n/index.ts';
import { getToasts } from '@/core/shell/toast.ts';
import { makeStore } from '@/core/testing';
import { LoginMenu } from './LoginMenu.tsx';

beforeEach(() => setLang('en'));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const CODEX: AgentCapabilities = { ...CLAUDE_CAPABILITIES, provider: 'codex' };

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
  let state!: (s: 'open' | 'closed') => void;
  const store = makeStore({ url: 'ws://x', connect: ((_u: unknown, e: typeof ev, st: typeof state) => { ev = e; state = st; st('open'); return { send: () => true, close() {} }; }) as never });
  render(<Provider store={store}><LoginMenu /></Provider>);
  act(() => ev({ kind: 'hello', protocol: PROTOCOL, capabilities }));
  return { posts, ev, now, reconnect: () => { state('open'); ev({ kind: 'hello', protocol: PROTOCOL, capabilities }); }, drop: () => state('closed') };
}

it('no menu with one login', async () => {
  setup([{ id: 'default', name: 'me@example.com' }]);
  await waitFor(() => expect(fetch).toHaveBeenCalled());
  await act(async () => {});
  expect(screen.queryByRole('button')).toBeNull();
});

it('the menu lists logins with their last reading and switches', async () => {
  const { posts } = setup([
    { id: 'default', name: 'me@example.com' },
    { id: 'l2', name: 'team@example.com', org: 'Team', usage: { week: 40, h5: 10, at: 1 } },
  ]);
  await userEvent.click(await screen.findByRole('button', { name: /me@example\.com/ }));
  expect(screen.getByRole('menuitemradio', { name: 'me@example.com' })).toBeChecked();
  await userEvent.click(screen.getByRole('menuitemradio', { name: 'team@example.com week 40% · 5h 10%' }));
  await waitFor(() => expect(posts).toEqual([{ login: 'l2' }]));
  await userEvent.click(screen.getByRole('button', { name: /me@example\.com/ }));
  await userEvent.click(await screen.findByRole('menuitem', { name: '+ Add login' }));
  await waitFor(() => expect(posts).toEqual([{ login: 'l2' }, { add: true }]));
});

it('an unnamed login is called Claude', async () => {
  setup([{ id: 'default', name: '' }, { id: 'l2', name: 'team@example.com' }]);
  expect(await screen.findByRole('button', { name: /^Claude/ })).toBeInTheDocument();
});

it('while the agent works no login can be picked; once idle the current one can, to end a pending + Add login', async () => {
  const { posts, ev } = setup([{ id: 'default', name: 'me@example.com' }, { id: 'l2', name: 'team@example.com' }]);
  const open = async () => userEvent.click(await screen.findByRole('button', { name: /me@example\.com/ }));
  act(() => ev({ kind: 'user', id: 'u1', text: 'work', ts: 1 }));
  await open();
  expect(screen.getByRole('menuitemradio', { name: 'team@example.com' })).toHaveAttribute('aria-disabled', 'true');
  await userEvent.keyboard('{Escape}');
  act(() => ev({ kind: 'agent', e: { t: 'turn-end', stop: 'done', secs: 1, answers: 'all', queued: 0 }, ts: 2 }));
  await open();
  await userEvent.click(screen.getByRole('menuitemradio', { name: 'me@example.com' }));
  await waitFor(() => expect(posts).toEqual([{ login: 'default' }]));
});

it('a reading whose reset has passed shows as empty; a signed-out login is not offered', async () => {
  setup([
    { id: 'default', name: 'me@example.com' },
    { id: 'l2', name: 'team@example.com', usage: { week: 40, h5: 100, h5Reset: Date.now() - 1, at: 1 } },
    { id: 'l3', name: '', signedOut: true },
  ]);
  await userEvent.click(await screen.findByRole('button', { name: /me@example\.com/ }));
  expect(screen.getByRole('menuitemradio', { name: 'team@example.com week 40% · 5h 0%' })).toBeInTheDocument();
  expect(screen.getAllByRole('menuitemradio')).toHaveLength(2);
});

it('in a Codex window: the profile\'s ChatGPT accounts with their readings, an unnamed one as ChatGPT, and no + Add', async () => {
  const { posts } = setup([{ id: 'default', name: '' }, { id: 'c2', name: 'team@example.com', plan: 'pro', usage: { week: 40, h5: 10, at: 1 } }], CODEX);
  await userEvent.click(await screen.findByRole('button', { name: /^ChatGPT/ }));
  await userEvent.click(screen.getByRole('menuitemradio', { name: 'team@example.com week 40% · 5h 10%' }));
  await waitFor(() => expect(posts).toEqual([{ login: 'c2' }]));
  await userEvent.click(screen.getByRole('button', { name: /^ChatGPT/ }));
  expect(screen.queryByRole('menuitem', { name: '+ Add login' })).toBeNull();
});

it('a switch under way holds the menu, its socket dropping meanwhile; a refusal says why in the page\'s language', async () => {
  const held = Promise.withResolvers<Response>();
  let answer = (): Response | Promise<Response> => held.promise;
  const { now, drop, reconnect } = setup([{ id: 'default', name: 'me@example.com' }, { id: 'c2', name: 'team@example.com' }], CODEX, () => answer());
  await userEvent.click(await screen.findByRole('button', { name: /me@example\.com/ }));
  await userEvent.click(screen.getByRole('menuitemradio', { name: 'team@example.com' }));
  await waitFor(() => expect(screen.getByRole('button', { name: /me@example\.com/ })).toBeDisabled());
  act(drop);
  now.current = 'c2';
  held.resolve(Response.json({ current: 'c2' }));
  act(reconnect);
  const menu = await screen.findByRole('button', { name: /team@example\.com/ });
  expect(menu).toBeEnabled();
  setLang('ru');
  answer = () => Response.json({ where: 'busy', error: '' }, { status: 409 });
  await userEvent.click(menu);
  await userEvent.click(screen.getByRole('menuitemradio', { name: 'me@example.com' }));
  await waitFor(() => expect(getToasts().some((x) => x.title === t('switchFail') && x.msg === t('codexBusy'))).toBe(true));
  answer = () => Response.json({ error: '' }, { status: 503 });
  await userEvent.click(screen.getByRole('button', { name: /team@example\.com/ }));
  await userEvent.click(screen.getByRole('menuitemradio', { name: 'me@example.com' }));
  await waitFor(() => expect(getToasts().some((x) => x.msg === t('serverLogDetail'))).toBe(true));
});

it('in a Claude window a busy refusal says its own agent works', async () => {
  const { posts } = setup([{ id: 'default', name: 'me@example.com' }, { id: 'l2', name: 'team@example.com' }], CLAUDE_CAPABILITIES, () => Response.json({ where: 'busy', error: '' }, { status: 409 }));
  await userEvent.click(await screen.findByRole('button', { name: /me@example\.com/ }));
  await userEvent.click(screen.getByRole('menuitemradio', { name: 'team@example.com' }));
  await waitFor(() => expect(posts).toEqual([{ login: 'l2' }]));
  await waitFor(() => expect(getToasts().some((x) => x.msg === t('vcsSwitchBusy'))).toBe(true));
});
