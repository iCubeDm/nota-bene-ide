import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CLAUDE_CAPABILITIES, PROTOCOL, type LoginRow, type ServerEvent } from '@nota-bene/shared';
import { setLang } from '@/core/i18n/index.ts';
import { makeStore } from '@/core/testing';
import { LoginMenu } from './LoginMenu.tsx';

beforeEach(() => setLang('en'));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function setup(logins: LoginRow[]) {
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    expect(url).toBe('/agent-logins');
    if (init?.method !== 'POST') return Response.json({ current: 'default', logins });
    posts.push(JSON.parse(String(init.body)));
    return Response.json({});
  }));
  let ev!: (e: ServerEvent) => void;
  const store = makeStore({ url: 'ws://x', connect: ((_u: unknown, e: typeof ev, st: (s: 'open') => void) => { ev = e; st('open'); return { send: () => true, close() {} }; }) as never });
  render(<Provider store={store}><LoginMenu /></Provider>);
  act(() => ev({ kind: 'hello', protocol: PROTOCOL, capabilities: CLAUDE_CAPABILITIES }));
  return { posts };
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
