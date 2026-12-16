// The only code that maps DOM ranges to anchor offsets. "Rendered text" is the
// root's visible text with every whitespace run collapsed to one space and the
// ends trimmed; script/style/aria-hidden/[data-anchor-skip] subtrees are skipped. All three
// functions share one model (`build`), so round-trips are exact.

import { isTextAnchor, type Anchor } from '@nota-bene/shared';
import { resolveAnchor } from './resolve.ts';
import { textModelOf, type TextModel } from './model.ts';

type Pt = [Text, number];
type Entry = {
  node: Text;
  start: number; // normalised offset of this node's first emitted char (clamped to total)
  map: number[]; // raw offset i (0..len) -> normalised offset before char i
};

// slots[k] describes normalised char k: where a range starting at k begins and
// where a range ending after k ends. Real chars point into their own text node;
// a block-boundary space points at the end of the previous node / start of the next.
type Slot = { from: Pt; to: Pt };
type Model = { entries: Entry[]; slots: Slot[]; total: number; text: string };

const WS = /[\s\u00a0]/;
const BLOCKS = new Set([
  'p', 'li', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'blockquote',
  'tr', 'td', 'th', 'ul', 'ol', 'table', 'section', 'hr', 'br',
  // a rendered HTML page's own blocks
  'main', 'article', 'header', 'footer', 'nav', 'aside', 'figure', 'figcaption', 'dl', 'dt', 'dd', 'details', 'summary', 'caption',
]);

function build(root: Element): Model {
  const entries: Entry[] = [];
  const slots: Slot[] = [];
  let text = '';
  let pending = false; // a block boundary is waiting to become a space
  let last: Entry | null = null;

  const visitText = (node: Text) => {
    const data = node.data;
    const entry: Entry = { node, start: -1, map: [] };
    for (let i = 0; i < data.length; i++) {
      if (WS.test(data[i])) {
        entry.map.push(text.length);
        if (text.length === 0 || text.endsWith(' ')) continue;
        if (entry.start < 0) entry.start = text.length;
        text += ' ';
        slots.push({ from: [node, i], to: [node, i + 1] });
        pending = false;
      } else {
        if (pending && text.length > 0 && !text.endsWith(' ') && last) {
          text += ' ';
          slots.push({ from: [last.node, last.node.data.length], to: [node, 0] });
        }
        pending = false;
        entry.map.push(text.length);
        if (entry.start < 0) entry.start = text.length;
        text += data[i];
        slots.push({ from: [node, i], to: [node, i + 1] });
      }
    }
    entry.map.push(text.length);
    if (entry.start < 0) entry.start = text.length;
    entries.push(entry);
    last = entry;
  };

  const visit = (el: Element) => {
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) visitText(child as Text);
      else if (child.nodeType === Node.ELEMENT_NODE) {
        const e = child as Element;
        const tag = e.tagName.toLowerCase();
        if (tag === 'script' || tag === 'style' || e.getAttribute('aria-hidden') === 'true' || e.hasAttribute('data-anchor-skip')) continue;
        // a diagram's tooltips and descriptions: never on screen
        if ((tag === 'title' || tag === 'desc') && e.closest('svg')) continue;
        const block = BLOCKS.has(tag);
        if (block) pending = true;
        visit(e);
        if (block) pending = true;
      }
    }
  };
  visit(root);

  if (text.endsWith(' ')) {
    text = text.slice(0, -1);
    slots.pop();
  }
  const total = text.length;
  for (const e of entries) {
    e.start = Math.min(e.start, total);
    for (let i = 0; i < e.map.length; i++) e.map[i] = Math.min(e.map[i], total);
  }
  return { entries, slots, total, text };
}

export function textOf(root: Element): string {
  const m = textModelOf(root);
  return m ? modelText(m) : build(root).text;
}

/**
 * The same whitespace rule on a plain string, for a block whose text is one string (a tool panel's `pre`): walks `raw`
 * and returns the raw index where collapsed offset `stop` falls, or the collapsed length when `stop` is Infinity.
 * Pinned against `build` in text.test.ts.
 */
function walk(raw: string, stop: number): number {
  let k = 0;
  let space = false; // a whitespace run after emitted text: one space, emitted once a char follows (the end is trimmed)
  let run = 0; // where that run starts: the space's own raw index
  for (let i = 0; i < raw.length; i++) {
    if (WS.test(raw[i]!)) {
      if (k > 0 && !space) { space = true; run = i; }
      continue;
    }
    if (space) {
      if (k >= stop) return run;
      k++;
      space = false;
    }
    if (k >= stop) return i;
    k++;
  }
  return stop === Infinity ? k : raw.length;
}

/** `raw` in the anchor text model: whitespace runs as one space, the ends trimmed (`build`'s rule for one text node). */
export const collapse = (raw: string): string => raw.replace(/\s+/g, ' ').replace(/^ | $/g, '');

/** The length of `raw` in the anchor text model: whitespace runs as one space, the ends trimmed. */
export const collapsedLength = (raw: string): number => walk(raw, Infinity);

/** The raw index in `raw` where its collapsed offset `n` falls (`raw.length` past the end). */
export const rawIndexOf = (raw: string, n: number): number => walk(raw, n);

// Normalised offset of a DOM boundary point, or null if outside root.
function pointOffset(root: Element, m: Model, container: Node, offset: number): number | null {
  if (!root.contains(container)) return null;
  if (container.nodeType === Node.TEXT_NODE) {
    const e = m.entries.find((x) => x.node === container);
    if (e) return e.map[Math.min(offset, e.map.length - 1)];
  }
  // Element boundary (or text in a skipped subtree): the point sits just before
  // `ref` in document order; take the start of the first included text after it.
  let ref: Node | null = container;
  if (container.nodeType !== Node.TEXT_NODE) {
    ref = container.childNodes[offset] ?? null;
  }
  if (ref) {
    for (const e of m.entries) {
      if (e.node === ref || ref.contains(e.node)) return e.start;
      if (ref.compareDocumentPosition(e.node) & Node.DOCUMENT_POSITION_FOLLOWING) return e.start;
    }
    return m.total;
  }
  // Point at the end of `container`: after its last included descendant.
  let last: Entry | undefined;
  for (const e of m.entries) {
    if (container.contains(e.node)) last = e;
    else if (container.compareDocumentPosition(e.node) & Node.DOCUMENT_POSITION_FOLLOWING) {
      return last ? last.map[last.map.length - 1] : e.start;
    }
  }
  return last ? last.map[last.map.length - 1] : m.total;
}

export function offsetsOf(root: Element, range: Range): { start: number; end: number } | null {
  const m = build(root);
  const start = pointOffset(root, m, range.startContainer, range.startOffset);
  const end = pointOffset(root, m, range.endContainer, range.endOffset);
  if (start === null || end === null) return null;
  return { start, end: Math.max(start, end) };
}

export function rangeFromOffsets(root: Element, start: number, end: number): Range | null {
  return rangeIn(root, build(root), start, end);
}

/** For each collapsed offset k of `raw` (and its length), the raw index `rawIndexOf(raw, k)` gives: built in one pass. */
function rawIndex(raw: string): Int32Array {
  const at: number[] = [];
  let space = -1; // a whitespace run after emitted text: its first raw index, emitted as one space once a char follows
  for (let i = 0; i < raw.length; i++) {
    if (WS.test(raw[i]!)) {
      if (at.length > 0 && space < 0) space = i;
      continue;
    }
    if (space >= 0) { at.push(space); space = -1; }
    at.push(i);
  }
  at.push(raw.length);
  return Int32Array.from(at);
}

// A model's document, collapsed text and offset index, built once per document version (not per comment per paint).
type Built = { v: number; raw: string; text: string; at?: Int32Array };
const built = new WeakMap<TextModel, Built>();
function modelBuilt(m: TextModel): Built {
  const v = m.version();
  const hit = built.get(m);
  if (hit?.v === v) return hit;
  const raw = m.raw();
  const b: Built = { v, raw, text: collapse(raw) };
  built.set(m, b);
  return b;
}
const modelText = (m: TextModel): string => modelBuilt(m).text;

/** The raw span of collapsed `start`..`end` (the end exclusive: no whitespace after the last char). */
function rawSpan(m: TextModel, start: number, end: number): { from: number; to: number } {
  const b = modelBuilt(m);
  const at = (b.at ??= rawIndex(b.raw));
  const of = (k: number) => at[Math.min(k, at.length - 1)]!;
  return { from: of(start), to: end > start ? of(end - 1) + 1 : of(start) };
}

/** The collapsed offset of raw position `p`: a char after it makes a whitespace run before it count. */
const collapsedAt = (raw: string, p: number): number => collapsedLength(`${raw.slice(0, p)}x`) - 1;

/** A model root's anchor, resolved on its whole document, as raw positions; null when it does not resolve. */
function modelSpan(m: TextModel, anchor: Anchor): { from: number; to: number } | null {
  if (!isTextAnchor(anchor)) return null;
  const hit = resolveAnchor(anchor, modelText(m));
  return hit ? rawSpan(m, hit.start, hit.end) : null;
}

/** Whether the anchor finds its text in the root, in view or not (a model root's text is not all in its DOM). */
export function anchorResolves(root: Element, anchor: Anchor): boolean {
  const m = textModelOf(root);
  if (m) return !!modelSpan(m, anchor);
  return isTextAnchor(anchor) && !!resolveAnchor(anchor, build(root).text);
}

/** A model root's selection in collapsed offsets; null without a model or a selection. */
export function selectionAnchorOffsets(root: Element): { start: number; end: number } | null {
  const sel = textModelOf(root)?.selection();
  if (!sel || sel.from === sel.to) return null;
  const m = textModelOf(root)!;
  const { raw, text: { length: n } } = modelBuilt(m); // a selection running into trailing whitespace ends with the text
  return { start: Math.min(collapsedAt(raw, sel.from), n), end: Math.min(collapsedAt(raw, sel.to), n) };
}

/** Brings a model root's anchored text into view; false when there is no model or the anchor does not resolve. */
export function revealAnchor(root: Element, anchor: Anchor): boolean {
  const m = textModelOf(root);
  const span = m && modelSpan(m, anchor);
  if (!span) return false;
  m.reveal(span.from, span.to);
  return true;
}

/** A model root's DOM range for collapsed `start`..`end`, when that text is in view. */
export function modelRange(root: Element, start: number, end: number): Range | null {
  const m = textModelOf(root);
  if (!m) return null;
  const { from, to } = rawSpan(m, start, end);
  return m.rangeOf(from, to);
}

/** Resolves an anchor against the root's current text and maps it to a DOM range, building the text model once. */
export function rangeForAnchor(root: Element, anchor: Anchor): Range | null {
  if (!isTextAnchor(anchor)) return null; // a mark on an image or video frame, or a page element, has no text range
  const model = textModelOf(root);
  if (model) {
    const span = modelSpan(model, anchor);
    return span && model.rangeOf(span.from, span.to);
  }
  const m = build(root);
  const hit = resolveAnchor(anchor, m.text);
  return hit ? rangeIn(root, m, hit.start, hit.end) : null;
}

function rangeIn(root: Element, m: Model, start: number, end: number): Range | null {
  if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
  if (start < 0 || end > m.total || start > end) return null;
  const range = root.ownerDocument.createRange();
  if (m.total === 0) {
    range.setStart(root, 0);
    range.setEnd(root, 0);
    return range;
  }
  const from = (k: number): Pt => m.slots[k].from;
  const to = (k: number): Pt => m.slots[k].to;
  if (start === end) {
    const [n, i] = start < m.total ? from(start) : to(start - 1);
    range.setStart(n, i);
    range.setEnd(n, i);
    return range;
  }
  const [sn, si] = from(start);
  const [en, ei] = to(end - 1);
  range.setStart(sn, si);
  range.setEnd(en, ei);
  return range;
}
