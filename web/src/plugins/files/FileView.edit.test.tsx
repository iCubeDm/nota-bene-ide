import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/core/components/ui/tooltip.tsx';
import { setLang } from '@/core/i18n/index.ts';
import { makeStore } from '@/core/testing';
import { EditorView } from '@codemirror/view';
import type { Comment, ServerEvent } from '@nota-bene/shared';
import { serverEvent } from '@/core/store/store.ts';
import { FileView } from './FileView.tsx';
import { jumpToFileComment } from './slice.ts';
import { anchorResolves, collapse, makeAnchor } from '@/sdk';

let disk: string;
/** the file as of the last commit; undefined: untracked */
let head: string | undefined;
let version: number;
let posts: { path: string; text: string; base: string | null }[];
let refuse: { status: number; body?: object } | null;
/** a save waits for this before it answers (typing during a save) */
let hold: Promise<void>;
beforeEach(() => {
  localStorage.clear();
  setLang('en');
  disk = 'hello\r\nworld';
  head = undefined;
  version = 1;
  posts = [];
  refuse = null;
  hold = Promise.resolve();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url.startsWith('/edit')) {
      if (method === 'GET') return Response.json({ text: disk, base: `v${version}`, ...(head !== undefined && { head }) });
      const body = JSON.parse(String(init!.body)) as (typeof posts)[number];
      posts.push(body);
      await hold;
      if (refuse) return Response.json(refuse.body ?? {}, { status: refuse.status });
      if (body.base !== null && body.base !== `v${version}`) return Response.json({ error: 'changed' }, { status: 409 });
      disk = body.text;
      version++;
      return Response.json({ base: `v${version}` });
    }
    const size = new TextEncoder().encode(disk).length;
    if (method === 'HEAD') return new Response(null, { headers: { 'content-length': String(size) } });
    return new Response(disk);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function setup(o: { path?: string; src?: string; active?: boolean } = {}) {
  const store = makeStore({ url: 'ws://x', connect: () => ({ send: () => true, close() {} }) });
  const ui = (active: boolean) => <Provider store={store}><TooltipProvider><FileView path={o.path ?? 'a.txt'} active={active} {...(o.src ? { src: o.src, refName: 'other' } : {})} /></TooltipProvider></Provider>;
  const r = render(ui(o.active ?? true));
  return { ...r, store, setActive: (a: boolean) => r.rerender(ui(a)) };
}
/** The editor once it shows `text`. */
const editor = async (text?: string) => {
  const el = await waitFor(() => {
    const c = document.querySelector<HTMLElement>('.cm-content');
    if (!c || (text !== undefined && EditorView.findFromDOM(c)!.state.doc.toString() !== text)) throw new Error('not yet');
    return c;
  });
  return { el, view: EditorView.findFromDOM(el)!, text: () => EditorView.findFromDOM(el)!.state.doc.toString() };
};
const type = (view: EditorView, text: string) => act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, userEvent: 'input.type' }));
/** a turn ended: the tab reads its file again */
const turn = (store: ReturnType<typeof setup>['store']) => act(() => void store.dispatch(serverEvent({ kind: 'agent', ts: 1, e: { t: 'turn-end', stop: 'done', secs: 0, answers: 'none', queued: 0 } } as ServerEvent)));

it('a text file opens in the editor, editable on this checkout, with no Edit button', async () => {
  setup();
  const { el, text } = await editor('hello\nworld');
  expect(el.getAttribute('contenteditable')).toBe('true');
  expect(text()).toBe('hello\nworld');
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull(); // nothing unsaved
});

it('another source is read-only and has no Save; a binary file has no editor', async () => {
  setup({ src: 'branch:x' });
  const { el, view } = await editor('hello\nworld');
  expect(el.getAttribute('contenteditable')).toBe('false');
  view.dispatch({ changes: { from: 0, insert: 'x' } }); // a programmatic change goes through; typing is refused by the view
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  cleanup();
  disk = 'a\0b';
  setup({ path: 'a.bin' });
  await screen.findByText(/binary/i);
  expect(document.querySelector('.cm-editor')).toBeNull();
});

it('typing keeps a draft; Save sends it with its base, then the mark goes', async () => {
  setup();
  const { view } = await editor('hello\nworld');
  await type(view, 'hello there');
  expect(JSON.parse(localStorage.getItem('nb.edit.a.txt')!)).toEqual({ text: 'hello there', base: 'v1' });
  expect(screen.getByText('●')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(posts).toEqual([{ path: 'a.txt', text: 'hello there', base: 'v1' }]));
  await waitFor(() => expect(screen.queryByText('●')).toBeNull());
  expect(localStorage.getItem('nb.edit.a.txt')).toBeNull();
});

it('Alt+S and Cmd/Ctrl+S save', async () => {
  setup();
  const { el, view } = await editor('hello\nworld');
  await type(view, 'one');
  fireEvent.keyDown(el, { key: 's', code: 'KeyS', altKey: true });
  await waitFor(() => expect(posts).toHaveLength(1));
  await waitFor(() => expect(screen.queryByText('●')).toBeNull());
  await type(view, 'two');
  fireEvent.keyDown(el, { key: 's', code: 'KeyS', ctrlKey: true });
  await waitFor(() => expect(posts).toHaveLength(2));
});

it('a draft opens as unsaved text after a reload', async () => {
  localStorage.setItem('nb.edit.a.txt', JSON.stringify({ text: 'draft', base: 'v1' }));
  setup();
  await editor('draft');
  expect(screen.getByText('●')).toBeTruthy();
});

it('the agent writes with nothing unsaved: the editor takes it', async () => {
  const { store } = setup();
  await editor('hello\nworld');
  disk = 'the agent wrote this';
  version++;
  turn(store);
  await editor('the agent wrote this');
  expect(screen.queryByRole('alert')).toBeNull();
});

it('the agent writes over unsaved typing: the choice comes at once; taking the disk drops the draft', async () => {
  const { store } = setup();
  const { view, text } = await editor('hello\nworld');
  await type(view, 'mine');
  disk = 'theirs';
  version++;
  turn(store);
  expect((await screen.findByRole('alert')).textContent).toContain('The file changed on disk');
  expect(text()).toBe('mine');
  fireEvent.click(screen.getByRole('button', { name: 'Take the version on disk' }));
  await editor('theirs');
  expect(localStorage.getItem('nb.edit.a.txt')).toBeNull();
});

it('or it overwrites the disk', async () => {
  const { store } = setup();
  const { view } = await editor('hello\nworld');
  await type(view, 'mine');
  disk = 'theirs';
  version++;
  turn(store);
  fireEvent.click(await screen.findByRole('button', { name: 'Overwrite it' }));
  await waitFor(() => expect(disk).toBe('mine'));
  expect(posts.at(-1)!.base).toBeNull();
});

it('hidden tab: a write while it is hidden shows on activation, or the choice', async () => {
  const s = setup();
  const { view } = await editor('hello\nworld');
  s.setActive(false);
  disk = 'theirs';
  version++;
  turn(s.store);
  s.setActive(true);
  await editor('theirs');
  await type(view, 'mine');
  s.setActive(false);
  disk = 'theirs again';
  version++;
  turn(s.store);
  s.setActive(true);
  expect((await screen.findByRole('alert')).textContent).toContain('The file changed on disk');
});

it('a refused save says why and keeps the text; Discard asks, then drops the draft', async () => {
  refuse = { status: 403, body: { error: 'read-only' } };
  setup();
  const { view, text } = await editor('hello\nworld');
  await type(view, 'mine');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect((await screen.findByRole('alert')).textContent).toBe('This file is read-only.');
  expect(text()).toBe('mine');
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
  expect(text()).toBe('mine');
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  fireEvent.click(screen.getAllByRole('button', { name: 'Discard' }).at(-1)!);
  await editor('hello\nworld');
  expect(localStorage.getItem('nb.edit.a.txt')).toBeNull();
});

it('Copy all copies the editor\'s text, unsaved included', async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  setup();
  const { view } = await editor('hello\nworld');
  await type(view, 'not saved yet');
  fireEvent.click(screen.getByRole('button', { name: 'Copy all text' }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith('not saved yet'));
});

it('a comment on text out of view is not an orphan, and its jump scrolls the editor to it', async () => {
  disk = `${'line\n'.repeat(3000)}the needle\n`;
  const { store } = setup();
  await editor(disk);
  const pane = document.querySelector<HTMLElement>('[data-file-path="a.txt"]')!;
  const text = collapse(disk);
  const start = text.indexOf('the needle');
  const anchor = makeAnchor({ kind: 'file', path: 'a.txt' }, text, start, start + 10);
  expect(anchorResolves(pane, anchor)).toBe(true);
  const c: Comment = { id: 'n1', anchor, text: 'x', status: 'pending', createdAt: 1 };
  act(() => void store.dispatch(serverEvent({ kind: 'comments', items: [c] })));
  const scroll = vi.spyOn(EditorView, 'scrollIntoView');
  act(() => void store.dispatch(jumpToFileComment('a.txt', 'n1')));
  await waitFor(() => expect(scroll).toHaveBeenCalled());
  expect(scroll.mock.calls[0][0]).toBe(disk.indexOf('the needle'));
});

it('typing during a save keeps what was typed, with the version the save made; no false conflict', async () => {
  let go = () => {};
  hold = new Promise((r) => { go = r; });
  setup();
  const { view, text } = await editor('hello\nworld');
  await type(view, 'one');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await type(view, 'one two');
  await act(async () => { go(); await new Promise((r) => setTimeout(r, 20)); });
  await waitFor(() => expect(posts).toHaveLength(1));
  await new Promise((r) => setTimeout(r, 50));
  expect(text()).toBe('one two');
  expect(JSON.parse(localStorage.getItem('nb.edit.a.txt')!)).toEqual({ text: 'one two', base: 'v2' });
  expect(screen.queryByRole('alert')).toBeNull();
});

it('a draft without a known version never saves blind: it asks', async () => {
  localStorage.setItem('nb.edit.a.txt', JSON.stringify({ text: 'mine', base: null }));
  setup();
  await editor('mine');
  fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
  expect((await screen.findByRole('alert')).textContent).toContain('The file changed on disk');
  expect(posts).toHaveLength(0);
});

it('the lines changed since the last commit are marked; a commit in a turn clears them', async () => {
  head = 'hello\r\nold';
  const { store } = setup();
  await editor('hello\nworld');
  const marked = () => [...document.querySelectorAll('.cm-changeGutter [class*="cm-changed-"]')].length;
  await waitFor(() => expect(marked()).toBe(1));
  head = disk; // the agent committed: the file itself did not change
  turn(store);
  await waitFor(() => expect(marked()).toBe(0));
});

it('a file git does not keep (no repository, untracked, ignored) marks what is unsaved, against the disk; a save clears it', async () => {
  setup();
  const { view } = await editor('hello\nworld');
  const marked = () => [...document.querySelectorAll('.cm-changeGutter [class*="cm-changed-"]')].length;
  expect(marked()).toBe(0);
  type(view, 'hello\nthere\nworld');
  await waitFor(() => expect(marked()).toBe(1));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(marked()).toBe(0));
});
