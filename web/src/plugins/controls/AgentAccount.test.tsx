import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ServerEvent } from '@nota-bene/shared';
import { setLang } from '@/core/i18n/index.ts';
import { makeStore } from '@/core/testing';
import { AgentAccount } from './AgentAccount.tsx';

beforeEach(() => setLang('en'));
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function setup(answer: (body: unknown) => Response) {
  const bodies: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    expect(url).toBe('/agent-account');
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    bodies.push(body);
    return answer(body);
  }));
  let ev!: (e: ServerEvent) => void;
  const store = makeStore({ url: 'ws://x', connect: ((_u: unknown, e: typeof ev, st: (s: 'open') => void) => { ev = e; st('open'); return { send: () => true, close() {} }; }) as never });
  render(<Provider store={store}><AgentAccount /></Provider>);
  return { bodies, ev: (e: ServerEvent) => act(() => ev(e)) };
}

it('issue 769: a login that is gone offers a sign-in: the link, then the code its page showed; signed in, it goes', async () => {
  const { bodies, ev } = setup((b) => ((b as { code?: string } | undefined)?.code === 'bad'
    ? Response.json({ error: "Couldn't log in: That code wasn't accepted." }, { status: 503 })
    : Response.json((b as { code?: string } | undefined)?.code ? { signedIn: true } : { url: 'https://claude.ai/oauth/authorize?x' })));
  expect(screen.queryByRole('button', { name: 'Sign in to Claude' })).toBeNull();
  ev({ kind: 'sign-in', needed: true });
  // a strip over the message field that says so, not a word among the meters
  expect(screen.getByRole('alert')).toHaveTextContent('Not signed in to Claude');
  await userEvent.click(screen.getByRole('button', { name: 'Sign in to Claude' }));
  expect(await screen.findByRole('link', { name: 'claude.ai ↗' })).toHaveAttribute('href', 'https://claude.ai/oauth/authorize?x');
  const field = screen.getByRole('textbox', { name: 'Code from claude.ai' });
  await userEvent.type(field, 'bad{Enter}');
  expect(await screen.findByText("Couldn't log in: That code wasn't accepted.")).toBeInTheDocument();
  await userEvent.clear(field);
  await userEvent.type(field, ' good#s {Enter}');
  expect(bodies).toEqual([undefined, { code: 'bad' }, { code: 'good#s' }]);
  ev({ kind: 'sign-in', needed: false }); // the server says so to every client
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});
