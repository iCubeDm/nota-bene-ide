import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PROTOCOL, CLAUDE_CAPABILITIES, type ClientMessage, type PromptEntry } from '@nota-bene/shared';
import { TooltipProvider } from '@/core/components/ui/tooltip.tsx';
import { CommentPopup } from '@/plugins/comments/CommentPopup.tsx';
import { setLang } from '@/core/i18n/index.ts';
import { serverEvent } from '@/core/store/store.ts';
import { makeStore } from '@/core/testing';
import { Composer } from './Composer.tsx';
import { historySlice } from './history.ts';

beforeEach(() => { setLang('en'); vi.stubGlobal('fetch', vi.fn(async () => new Response('{"prompts":[]}'))); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function store() {
  const s = makeStore({ url: 'ws://x', connect: ((_u: unknown, _e: unknown, onState: (st: 'open') => void) => (onState('open'), { send: (_m: ClientMessage) => true, close() {} })) as never });
  act(() => {
    s.dispatch(serverEvent({ kind: 'hello', protocol: PROTOCOL, capabilities: CLAUDE_CAPABILITIES }));
    s.dispatch(serverEvent({ kind: 'session', id: 's1', root: '/p', title: null, model: null }));
    s.dispatch(historySlice.actions.loaded([{ id: '1', ts: Date.now(), text: 'old', src: 'typed' } as PromptEntry]));
  });
  return s;
}
const fieldOf = (el: HTMLElement) => el.closest('[data-testid="field-box"]') as HTMLElement;

it('the composer history button and mic are inside the field box, the box first in its row', () => {
  render(<Provider store={store()}><TooltipProvider><Composer /></TooltipProvider></Provider>);
  const f = fieldOf(screen.getByRole('textbox'));
  expect(f).not.toBeNull();
  expect(f).toContainElement(screen.getByTestId('prompt-history'));
  expect(f).toContainElement(screen.getByTestId('mic'));
  expect(f.parentElement!.firstElementChild).toBe(f); // nothing left of the box: pinned attachments share its left edge
  expect(f.parentElement).not.toContainElement(screen.queryByTestId('composer-thumbs'));
  expect(f).not.toContainElement(screen.getByLabelText('Send'));
});

it('the field box keeps its classes and the field its padding when the mic hides on the first typed character', async () => {
  render(<Provider store={store()}><TooltipProvider><Composer /></TooltipProvider></Provider>);
  const ta = screen.getByRole('textbox');
  const f = fieldOf(ta);
  // the padding is on the field's own element, the one around the editor
  const area = ta.closest('.cm-editor')!.parentElement!;
  const before = { box: f.className, area: area.className, style: f.getAttribute('style') };
  await userEvent.type(ta, 'x');
  expect(screen.queryByTestId('mic')).toBeNull();
  expect({ box: f.className, area: area.className, style: f.getAttribute('style') }).toEqual(before);
});

it('the history list is positioned from the field box, not from the button', async () => {
  render(<Provider store={store()}><TooltipProvider><Composer /></TooltipProvider></Provider>);
  const f = fieldOf(screen.getByRole('textbox'));
  const box = vi.spyOn(f, 'getBoundingClientRect');
  const btn = vi.spyOn(screen.getByTestId('prompt-history').parentElement!.parentElement!, 'getBoundingClientRect');
  await userEvent.click(screen.getByTestId('prompt-history'));
  expect(await screen.findByRole('combobox')).toBeVisible();
  await vi.waitFor(() => expect(box).toHaveBeenCalled());
  expect(btn).not.toHaveBeenCalled();
});

it('the comment popup mic is inside its field box', () => {
  const s = store();
  const pending = { anchor: { source: { kind: 'message', id: 'a1' }, start: 0, end: 1, quote: 'q', prefix: '', suffix: '' }, rect: { left: 1, right: 2, top: 1, bottom: 2, width: 1, height: 1, x: 1, y: 1, toJSON() {} } as DOMRect };
  render(<Provider store={s}><TooltipProvider><CommentPopup pending={pending as never} onClose={() => {}} /></TooltipProvider></Provider>);
  expect(fieldOf(screen.getByRole('textbox', { name: 'Comment…' }))).toContainElement(screen.getByTestId('popup-mic'));
});
