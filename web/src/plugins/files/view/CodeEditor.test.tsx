import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import type { EditorView } from '@codemirror/view';
import { afterEach, expect, it, vi } from 'vitest';
import { undo } from '@codemirror/commands';
import { currentCompletions, startCompletion } from '@codemirror/autocomplete';
import { EditorView as View } from '@codemirror/view';
import { CodeEditor } from './CodeEditor.tsx';
import { HIGHLIGHT_MAX } from './languages.ts';

afterEach(cleanup);

function setup(over: Partial<Parameters<typeof CodeEditor>[0]> = {}) {
  let view: EditorView | null = null;
  const props = { path: 'a.txt', doc: 'a\nb\nc', head: undefined as string | undefined, readOnly: false, wrap: false, onChange: vi.fn(), onSave: vi.fn(), onView: (v: EditorView | null) => { view = v; }, ...over };
  const r = render(<CodeEditor {...props} />);
  return { ...r, props, view: () => view!, rerender: (p: Partial<typeof props>) => r.rerender(<CodeEditor {...props} {...p} />) };
}
const lines = (c: HTMLElement) => [...c.querySelectorAll('.cm-content .cm-line')].map((l) => l.textContent);

it('renders the document with line numbers', () => {
  const { container } = setup();
  expect(lines(container)).toEqual(['a', 'b', 'c']);
  const nums = [...container.querySelectorAll('.cm-lineNumbers .cm-gutterElement')].map((e) => e.textContent);
  expect(nums).toEqual(expect.arrayContaining(['1', '2', '3']));
});

it('highlights .gs as JavaScript with highlight.js classes', async () => {
  const { container } = setup({ path: 'src/Code.gs', doc: 'function f() { return 1 }' });
  await waitFor(() => expect(container.querySelector('.hljs .hljs-keyword')?.textContent).toBe('function'));
});

it('no language over HIGHLIGHT_MAX', async () => {
  const { container } = setup({ path: 'big.js', doc: `function f() {}\n${'x'.repeat(HIGHLIGHT_MAX)}` });
  await new Promise((r) => setTimeout(r, 50));
  expect(container.querySelector('.hljs-keyword')).toBeNull();
});

it('read-only takes no input; editable reports changes', () => {
  const ro = setup({ readOnly: true });
  expect(ro.container.querySelector('.cm-content')?.getAttribute('contenteditable')).toBe('false');
  cleanup();
  const ed = setup();
  expect(ed.container.querySelector('.cm-content')?.getAttribute('contenteditable')).toBe('true');
  ed.view().dispatch({ changes: { from: 0, insert: 'x' }, userEvent: 'input.type' });
  expect(ed.props.onChange).toHaveBeenCalledWith('xa\nb\nc');
});

it('Alt+S and Cmd/Ctrl+S save', () => {
  const { container, props } = setup();
  const content = container.querySelector('.cm-content')!;
  fireEvent.keyDown(content, { key: 's', code: 'KeyS', altKey: true });
  fireEvent.keyDown(content, { key: 's', code: 'KeyS', ctrlKey: true });
  expect(props.onSave).toHaveBeenCalledTimes(2);
});

it('wrap toggles line wrapping', () => {
  const { container, rerender } = setup();
  expect(container.querySelector('.cm-lineWrapping')).toBeNull();
  rerender({ wrap: true });
  expect(container.querySelector('.cm-lineWrapping')).not.toBeNull();
});

it('a new doc replaces the text and keeps the cursor', () => {
  const s = setup();
  s.view().dispatch({ selection: { anchor: 2 } });
  s.rerender({ doc: 'xa\nb\nc' });
  expect(lines(s.container)).toEqual(['xa', 'b', 'c']);
  expect(s.view().state.selection.main.head).toBe(3);
  expect(s.props.onChange).not.toHaveBeenCalled();
});

it('Cmd/Ctrl+F opens search and replace', () => {
  const { container } = setup();
  fireEvent.keyDown(container.querySelector('.cm-content')!, { key: 'f', code: 'KeyF', ctrlKey: true });
  expect(container.querySelector('.cm-search input[name="search"]')).not.toBeNull();
  expect(container.querySelector('.cm-search input[name="replace"]')).not.toBeNull();
});

it('a new doc from the host is not undone by Cmd/Ctrl+Z: undo reverts only what was typed', () => {
  const s = setup();
  s.view().dispatch({ changes: { from: 0, insert: 'typed ' }, userEvent: 'input.type' });
  s.rerender({ doc: 'typed a\nb\nc\nthe agent wrote this' });
  undo(s.view());
  expect(s.view().state.doc.toString()).toBe('a\nb\nc\nthe agent wrote this');
});

it('completes names from the file and the language\'s keywords', async () => {
  const s = setup({ path: 'src/Code.gs', doc: 'function sheetTotals() {}\nsh' });
  await waitFor(() => expect(s.container.querySelector('.hljs-keyword')).not.toBeNull()); // the language is in
  const v = s.view();
  v.dispatch({ selection: { anchor: v.state.doc.length } });
  startCompletion(v);
  await waitFor(() => expect(currentCompletions(v.state).map((c) => c.label)).toContain('sheetTotals'));
  v.dispatch({ changes: { from: v.state.doc.length - 2, to: v.state.doc.length, insert: 'fu' }, selection: { anchor: v.state.doc.length } });
  startCompletion(v);
  await waitFor(() => expect(currentCompletions(v.state).map((c) => c.label)).toContain('function'));
});

it('a bracket or quote typed is closed', () => {
  const s = setup({ doc: '' });
  const v = s.view();
  v.focus();
  // what closeBrackets reacts to: text input through the view's input handlers
  const handled = v.state.facet(View.inputHandler).some((h) => h(v, 0, 0, '(', () => v.state.update({ changes: { from: 0, insert: '(' } })));
  expect(handled).toBe(true);
  expect(v.state.doc.toString()).toBe('()');
});

it('marks the lines changed against the last commit: added, changed, removed; they follow typing', () => {
  const s = setup({ doc: 'a\nB\nc\nd\ne\nf', head: 'a\nb\nc\nd\ne' });
  const marked = () => [...s.container.querySelectorAll('.cm-changeGutter .cm-gutterElement')]
    .filter((e) => /cm-changed-/.test(e.className)).map((e) => e.className.match(/cm-changed-(\w+)/)![1]);
  expect(marked()).toEqual(['mod', 'add']);
  const v = s.view();
  v.dispatch({ changes: { from: 6, to: 8 }, userEvent: 'delete' }); // the line d goes
  expect(marked()).toEqual(['mod', 'del', 'add']);
  s.rerender({ head: undefined });
  expect(s.container.querySelector('.cm-changeGutter')).toBeNull();
});
