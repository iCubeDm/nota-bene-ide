import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Comment } from '@nota-bene/shared';
import { serverEvent } from '@/core/store/store.ts';
import { makeStore } from '@/core/testing';
import { rangeForAnchor } from '@/core/anchors/text.ts';
import { HighlightLayer } from './HighlightLayer.tsx';
import { openFile, registerTextModel } from '@/sdk';

vi.mock('@/core/anchors/text.ts', async (orig) => {
  const real = await orig<typeof import('@/core/anchors/text.ts')>();
  return { ...real, rangeForAnchor: vi.fn(real.rangeForAnchor) };
});

const rect = (left: number, top: number, w: number, h: number) =>
  ({ left, top, right: left + w, bottom: top + h, width: w, height: h, x: left, y: top, toJSON() {} }) as DOMRect;

beforeEach(() => {
  // jsdom has no layout: two line rects, plus a nested duplicate and a sliver that must be dropped
  Range.prototype.getClientRects = () =>
    [rect(10, 20, 100, 16), rect(12, 20, 40, 16), rect(0, 0, 1, 16), rect(10, 40, 60, 16)] as unknown as DOMRectList;
});
afterEach(() => {
  cleanup();
  vi.mocked(rangeForAnchor).mockClear();
  window.getSelection()?.removeAllRanges();
  delete (Range.prototype as Partial<Range>).getClientRects;
});

const comment = (o: Partial<Comment> & { quote?: string; start?: number; end?: number }): Comment => ({
  id: o.id ?? 'c1',
  anchor: { source: { kind: 'message', id: 'a1' }, start: o.start ?? 6, end: o.end ?? 17, quote: o.quote ?? 'brave world', prefix: 'hello ', suffix: '' },
  text: 'x', status: o.status ?? 'pending', createdAt: 1,
});

function setup(cs: Comment[], final = true) {
  const store = makeStore({ url: 'ws://x', connect: () => ({ send: () => true, close() {} }) });
  const view = render(
    <Provider store={store}>
      <main data-chat-pane>
        <div id="items" data-items>
          <div data-kind="assistant" data-item-id="a1" data-final={String(final)}><p>hello brave world</p></div>
        </div>
        <HighlightLayer />
      </main>
    </Provider>,
  );
  act(() => void store.dispatch(serverEvent({ kind: 'comments', items: cs })));
  return { store, pane: view.container.querySelector('main')!, marks: () => view.container.querySelectorAll('[data-hl]') };
}

it('one box per line rect with the pending class', async () => {
  const { marks } = setup([comment({})]);
  await waitFor(() => expect(marks()).toHaveLength(2));
  expect(marks()[0].getAttribute('data-hl')).toBe('pending');
  expect(marks()[0].className).toContain('bg-mark-pending/38');
  expect((marks()[0] as HTMLElement).style.left).toBe('8px'); // 10 - 2 padding
});

it('sent comments use the sent class', async () => {
  const { marks } = setup([comment({ status: 'sent' })]);
  await waitFor(() => expect(marks()).toHaveLength(2));
  expect(marks()[0].getAttribute('data-hl')).toBe('sent');
  expect(marks()[0].className).toContain('bg-primary/18');
});

it('an orphaned comment draws nothing', async () => {
  const { marks } = setup([comment({ quote: 'gone forever', start: 100, end: 112 })]);
  await act(() => new Promise((r) => setTimeout(r, 50)));
  expect(marks()).toHaveLength(0);
});

it('click on a mark opens its card', async () => {
  const { store, pane, marks } = setup([comment({})]);
  await waitFor(() => expect(marks()).toHaveLength(2));
  fireEvent.click(pane, { clientX: 20, clientY: 30 });
  expect(store.getState().comments.ui.card).toEqual({ id: 'c1', x: 10, y: 36 });
  store.dispatch({ type: 'comments/closeCommentCard' });
  fireEvent.click(pane, { clientX: 500, clientY: 500 });
  expect(store.getState().comments.ui.card).toBeNull();
});

const frames = () => act(() => new Promise((r) => setTimeout(r, 50)));

it('a repaint with the same comment object and live root reuses the cached range: no second text-model build', async () => {
  const { store, marks } = setup([comment({})]);
  await waitFor(() => expect(marks()).toHaveLength(2));
  expect(rangeForAnchor).toHaveBeenCalledTimes(1);
  act(() => void store.dispatch(serverEvent({ kind: 'user', id: 'u9', text: 'more', ts: 5 }))); // feed change -> repaint
  await frames();
  expect(marks()).toHaveLength(2);
  expect(rangeForAnchor).toHaveBeenCalledTimes(1);
  act(() => void store.dispatch(serverEvent({ kind: 'comments', items: [comment({ status: 'sent' })] }))); // new object -> rebuilt
  await waitFor(() => expect(marks()[0]?.getAttribute('data-hl')).toBe('sent'));
  expect(rangeForAnchor).toHaveBeenCalledTimes(2);
});

it('a non-final (streaming) item draws nothing and builds nothing', async () => {
  const { marks } = setup([comment({})], false);
  await frames();
  expect(marks()).toHaveLength(0);
  expect(rangeForAnchor).not.toHaveBeenCalled();
});

/** A file pane whose root carries an editor's text model (issue 778): its text is the model's, not its DOM's. */
function setupModel(cs: Comment[], raw: { text: string }) {
  const store = makeStore({ url: 'ws://x', connect: () => ({ send: () => true, close() {} }) });
  store.dispatch(openFile('src/a.gs'));
  const listeners = new Set<() => void>();
  let v = 0;
  const rangeOf = vi.fn(() => { const r = document.createRange(); r.selectNodeContents(document.body); return r; });
  const model = {
    raw: () => raw.text, version: () => v, rangeOf, selection: () => null, reveal: () => {},
    subscribe: (fn: () => void) => (listeners.add(fn), () => void listeners.delete(fn)),
  };
  const view = render(
    <Provider store={store}>
      <div data-pane="file:src/a.gs" data-file-path="src/a.gs" ref={(el) => { if (el) registerTextModel(el, model); }}>
        <div className="cm-editor">only the lines in view</div>
        <HighlightLayer pane="file:src/a.gs" />
      </div>
    </Provider>,
  );
  act(() => void store.dispatch(serverEvent({ kind: 'comments', items: cs })));
  const changed = (text: string) => act(() => { raw.text = text; v++; for (const f of listeners) f(); });
  return { rangeOf, changed, marks: () => view.container.querySelectorAll('[data-hl]') };
}
const onFile = (quote: string, prefix: string, start: number): Comment => ({
  id: 'f1', anchor: { source: { kind: 'file', path: 'src/a.gs' }, start, end: start + quote.length, quote, prefix, suffix: '' },
  text: 'x', status: 'pending', createdAt: 1,
});

it('a model root: drawn from the model\'s ranges, again whenever the document changes (no cached range)', async () => {
  const raw = { text: 'function f() {\n  return brave;\n}' };
  const { rangeOf, changed, marks } = setupModel([onFile('brave', 'function f() { return ', 22)], raw);
  await waitFor(() => expect(marks().length).toBeGreaterThan(0));
  expect(rangeOf).toHaveBeenLastCalledWith(24, 29);
  changed('// a line above\nfunction f() {\n  return brave;\n}');
  await waitFor(() => expect(rangeOf).toHaveBeenLastCalledWith(40, 45));
});

it('typing inside a commented fragment: drawn while it still resolves, else not drawn; nothing throws', async () => {
  const raw = { text: 'return brave;' };
  const { changed, marks } = setupModel([onFile('brave', 'return ', 7)], raw);
  await waitFor(() => expect(marks().length).toBeGreaterThan(0));
  changed('return xyz;');
  await frames();
  expect(marks()).toHaveLength(0);
});
