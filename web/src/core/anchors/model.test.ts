import { afterEach, expect, it, vi } from 'vitest';
import { makeAnchor } from './resolve.ts';
import { registerTextModel, textModelOf, type TextModel } from './model.ts';
import { anchorResolves, collapse, rangeForAnchor, revealAnchor, selectionAnchorOffsets, textOf } from './text.ts';

const src = { kind: 'file', path: 'a.txt' } as const;
const undo: (() => void)[] = [];
afterEach(() => { for (const f of undo.splice(0)) f(); document.body.replaceChildren(); });

/** A model over `raw`; only raw positions below `shown` are "in view". */
function fake(raw: string, shown = Infinity, sel: { from: number; to: number } | null = null) {
  const m = {
    text: raw, v: 0, shown, sel,
    raw: vi.fn(() => m.text), version: () => m.v,
    rangeOf: vi.fn((from: number, to: number) => {
      if (to > m.shown) return null;
      const r = document.createRange();
      r.setStart(document.body, 0);
      r.setEnd(document.body, 0);
      return Object.assign(r, { from, to });
    }),
    selection: () => m.sel, reveal: vi.fn(), subscribe: () => () => {},
  };
  return m;
}
function rootWith(m: TextModel): HTMLElement {
  const root = document.createElement('div');
  document.body.append(root);
  undo.push(registerTextModel(root, m));
  return root;
}
function pre(text: string): HTMLElement {
  const p = document.createElement('pre');
  p.textContent = text;
  document.body.append(p);
  return p;
}

it('collapse matches the DOM model', () => {
  for (const s of ['a  b', '\tx\t\ty\n', '  lead and trail  ', 'a\r\n\r\nb', 'one two', '', '   ']) expect(collapse(s)).toBe(textOf(pre(s)));
});

it('CRLF: an anchor made on the pre\'s text resolves on the \\n document', () => {
  const p = pre('a\r\n  b\r\nc');
  const text = textOf(p);
  const anchor = makeAnchor(src, text, text.indexOf('b'), text.indexOf('b') + 1);
  const m = fake('a\n  b\nc');
  const range = rangeForAnchor(rootWith(m), anchor) as Range & { from: number; to: number };
  expect([range.from, range.to]).toEqual([4, 5]);
});

it('text and range come from the model; out of view there is no range but the anchor still resolves', () => {
  const m = fake('alpha   beta\ngamma', 5);
  const root = rootWith(m);
  expect(textOf(root)).toBe('alpha beta gamma');
  const anchor = makeAnchor(src, 'alpha beta gamma', 6, 10);
  expect(rangeForAnchor(root, anchor)).toBeNull();
  expect(anchorResolves(root, anchor)).toBe(true);
  expect(anchorResolves(root, makeAnchor(src, 'alpha beta delta', 11, 16))).toBe(false);
});

it('cached per version', () => {
  const m = fake('a b c');
  const root = rootWith(m);
  for (let i = 0; i < 100; i++) textOf(root);
  expect(m.raw).toHaveBeenCalledTimes(1);
  m.text = 'a b c d';
  m.v++;
  expect(textOf(root)).toBe('a b c d');
  expect(m.raw).toHaveBeenCalledTimes(2);
});

it('selection offsets are the model\'s selection in collapsed offsets', () => {
  const root = rootWith(fake('a\n  b\nc', Infinity, { from: 4, to: 5 }));
  expect(selectionAnchorOffsets(root)).toEqual({ start: 2, end: 3 });
  expect(selectionAnchorOffsets(rootWith(fake('abc')))).toBeNull();
});

it('reveal scrolls the model to the resolved text', () => {
  const m = fake('one two three', 3);
  const root = rootWith(m);
  expect(revealAnchor(root, makeAnchor(src, 'one two three', 8, 13))).toBe(true);
  expect(m.reveal).toHaveBeenCalledWith(8, 13);
  expect(revealAnchor(root, makeAnchor(src, 'four', 0, 4))).toBe(false);
});

it('unregister restores the DOM path', () => {
  const root = document.createElement('div');
  root.textContent = 'from the dom';
  document.body.append(root);
  const off = registerTextModel(root, fake('from the model'));
  expect(textModelOf(root)).toBeDefined();
  expect(textOf(root)).toBe('from the model');
  off();
  expect(textModelOf(root)).toBeUndefined();
  expect(textOf(root)).toBe('from the dom');
});

it('a selection into trailing whitespace ends with the text', () => {
  expect(selectionAnchorOffsets(rootWith(fake('ab\n\n', Infinity, { from: 0, to: 4 })))).toEqual({ start: 0, end: 2 });
});

it('many anchors on one version read the document once', () => {
  const m = fake(`${'filler line\n'.repeat(1000)}one two three`);
  const root = rootWith(m);
  const text = textOf(root);
  const a = makeAnchor(src, text, text.indexOf('two'), text.indexOf('two') + 3);
  for (let i = 0; i < 100; i++) rangeForAnchor(root, a);
  expect(m.raw).toHaveBeenCalledTimes(1);
});
