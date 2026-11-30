// The phone's page (issue 754): the desktop's own page code, bundled by `npm run mobile:assets` into
// mobile/app/assets/page/page.js and run in the app's WebView (mobile/app/lib/files/page_engine.dart). It cleans the page
// as the desktop does, shows it at the phone's width, finds the comments' places with the desktop's anchors and tells the
// app what a tap means over the `NbPage` channel. It has no network and no key: the app reads every file.
import { isMediaAnchor, isPageAnchor, isTextAnchor, type Anchor, type FileSource, type MediaPage, type PageAnchor } from '../shared/src/protocol.ts';
import { rangeForAnchor } from '../web/src/core/anchors/text.ts';
import { areaAnchor, areaRect, elementAnchor, nearOf, pagePicture, pickTarget, resolvePage, toUserBox } from '../web/src/plugins/page/anchor.ts';
import { cleanPage, projectPathOf, resourcesOf } from '../web/src/plugins/page/clean.ts';

/** a tap: a press that moved less than this (px) */
const SLOP = 8;
/** a press held this long (ms) inside a diagram starts an area */
const HOLD_MS = 500;
const ACCENT = '#0a84ff';

/** The blocks a tap comments on, as a paragraph of a reply is one (the phone's Markdown); and a picture, whole. */
const BLOCK = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'blockquote', 'td', 'th', 'figure', 'figcaption', 'pre', 'dt', 'dd', 'img']);
/** Elements inside a line of text: a tap on one is a tap on the block around it. */
const INLINE = new Set(['a', 'abbr', 'b', 'bdi', 'bdo', 'br', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'i', 'ins', 'kbd', 'label', 'mark', 'q', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var']);

const tagOf = (el: Element): string => el.tagName.toLowerCase();
/** Words of its own: a text child, or one inside a child that is part of its line (`<strong>42</strong> <span>users</span>`). */
const ownText = (el: Element): boolean => [...el.childNodes].some((n) =>
  (n.nodeType === Node.TEXT_NODE || (n instanceof Element && INLINE.has(tagOf(n)))) && !!n.textContent?.trim());

/**
 * What a tap on `el` comments on: in a diagram the desktop's pick (the titled shape, else its group); elsewhere the
 * nearest block, or element with its own text that is not part of a line (a card's `div`); never `body`.
 */
export function phoneTarget(el: Element): Element | null {
  if (el.closest('svg')) return pickTarget(el);
  for (let e: Element | null = el; e && e !== e.ownerDocument.body && e !== e.ownerDocument.documentElement; e = e.parentElement) {
    const tag = tagOf(e);
    if (BLOCK.has(tag) || (!INLINE.has(tag) && ownText(e))) return e;
  }
  return null;
}

/** The project files the page loads from beside it (images, stylesheets, an SVG's own), each once, in order. */
export function resources(html: string, baseDir: string): string[] {
  const { doc } = cleanPage(html);
  const out = new Set<string>();
  for (const [e, attr] of resourcesOf(doc)) {
    const p = projectPathOf(e.getAttribute(attr)!, baseDir);
    if (p) out.add(p);
  }
  return [...out];
}

/**
 * The page as the phone shows it: cleaned as on the desktop, each relative resource replaced by its `data:` URL from
 * `inline` (or its attribute dropped: the element stays, so every place on the page keeps its path), a picture's project
 * path kept in `data-nb-file`, and the phone's width when the page names no viewport.
 */
export function build(html: string, baseDir: string, inline: Record<string, string>): Document {
  const { doc } = cleanPage(html);
  for (const [e, attr] of resourcesOf(doc)) {
    const p = projectPathOf(e.getAttribute(attr)!, baseDir);
    const url = p ? inline[p] : undefined;
    if (url) e.setAttribute(attr, url);
    else e.removeAttribute(attr);
    // only a picture that is shown is offered for markup
    if (url && tagOf(e) === 'img') e.setAttribute('data-nb-file', p!);
  }
  // no sandbox around the page here, as the desktop's frame is: a frame of it runs nothing (the app's channel is in every
  // frame) and an object or embed loads nothing; each keeps its place
  for (const e of doc.querySelectorAll('iframe, frame')) e.setAttribute('sandbox', '');
  for (const e of doc.querySelectorAll('object')) e.removeAttribute('data');
  for (const e of doc.querySelectorAll('embed')) e.removeAttribute('src');
  if (!doc.querySelector('meta[name=viewport]')) {
    const vp = doc.createElement('meta');
    vp.setAttribute('name', 'viewport');
    vp.setAttribute('content', 'width=device-width, initial-scale=1');
    doc.head.append(vp);
  }
  return doc;
}

export type Mark = { id: string; anchor: Anchor; n: number; sent: boolean };
export type Found = Mark & { el?: Element; range?: Range };

/**
 * Where each comment is on the page: a page place by the desktop's resolvePage, a text comment (the desktop's selection
 * on the rendered page) in the body's text, a picture marked on this page at its `<img>`. `stale`: those not found.
 */
export function resolveMarks(doc: Document, marks: Mark[]): { found: Found[]; stale: string[] } {
  const found: Found[] = [], stale: string[] = [];
  for (const m of marks) {
    const a = m.anchor;
    const el = isPageAnchor(a) ? resolvePage(doc, a)
      : isMediaAnchor(a) && a.page ? resolvePage(doc, { kind: 'page', source: a.page.source, selector: a.page.selector, trail: a.page.trail })
      : null;
    const range = isTextAnchor(a) ? rangeForAnchor(doc.body, a) : null;
    if (el) found.push({ ...m, el });
    else if (range) found.push({ ...m, range });
    else stale.push(m.id);
  }
  return { found, stale };
}

// ---- in the WebView ----

type Rect = { x: number; y: number; w: number; h: number };
type Message =
  | { t: 'tap'; anchor: PageAnchor; quote: string; rect: Rect }
  | { t: 'image'; path: string; page: MediaPage; rect: Rect }
  | { t: 'area'; anchor: PageAnchor; rect: Rect }
  | { t: 'mark'; id: string }
  | { t: 'link'; path?: string; url?: string };

declare global {
  interface Window {
    NbPage?: { postMessage(s: string): void };
    nbPage?: typeof api;
  }
}

const post = (m: Message): void => window.NbPage?.postMessage(JSON.stringify(m));

/** A box in the WebView's own pixels as the app lays out over it (the pinch zoom's visual viewport applied). */
function onScreen(r: DOMRect): Rect {
  const v = window.visualViewport;
  const s = v?.scale ?? 1, ox = v?.offsetLeft ?? 0, oy = v?.offsetTop ?? 0;
  return { x: (r.left - ox) * s, y: (r.top - oy) * s, w: r.width * s, h: r.height * s };
}

let state: { source: FileSource; baseDir: string; canComment: boolean; marks: Mark[] } | null = null;
/** what the app draws over the page lives outside `body`: the page's text and element paths stay the desktop's */
let layer: HTMLElement | null = null;
let picked: HTMLElement | null = null;
/** the comments found, and the pending ones' boxes in page coordinates (a tap finds them however the page scrolled) */
let shown: { found: Found[]; boxes: { id: string; r: DOMRect }[] } = { found: [], boxes: [] };

function box(r: DOMRect, style: string): HTMLElement {
  const d = document.createElement('div');
  d.style.cssText = `position:absolute;pointer-events:none;box-sizing:border-box;left:${r.left + scrollX}px;top:${r.top + scrollY}px;width:${r.width}px;height:${r.height}px;${style}`;
  layer!.append(d);
  return d;
}

const rectsOf = (f: Found): DOMRect[] => {
  if (f.range) return [...f.range.getClientRects()];
  const a = f.anchor;
  const r = isPageAnchor(a) && a.box ? areaRect(f.el!, a.box) : f.el!.getBoundingClientRect();
  return r ? [r] : [];
};

function draw(): void {
  if (!layer) return;
  layer.replaceChildren();
  shown.boxes = [];
  for (const f of shown.found) {
    const rs = rectsOf(f);
    for (const r of rs) {
      // a sent comment is history: outlined, but a tap there is a tap on the page
      if (!f.sent) shown.boxes.push({ id: f.id, r: new DOMRect(r.left + scrollX, r.top + scrollY, r.width, r.height) });
      box(r, f.range ? `background:${ACCENT}${f.sent ? '22' : '33'};` : `border:2px solid ${ACCENT}${f.sent ? '88' : ''};border-radius:3px;`);
    }
    const first = rs[0];
    if (first && f.n > 0) {
      const b = box(new DOMRect(first.left - 8, first.top - 8, 16, 16), `background:${ACCENT};color:#fff;border-radius:8px;font:600 10px/16px sans-serif;text-align:center;`);
      b.textContent = String(f.n);
    }
  }
  if (picked) {
    const r = picked.getBoundingClientRect();
    box(r, `border:2px solid ${ACCENT};background:${ACCENT}1a;border-radius:3px;`);
  }
}

/** The pending comment whose place is under the page point (x, y), the smallest first. */
function markAt(x: number, y: number): string | null {
  const hit = shown.boxes.filter(({ r }) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
  hit.sort((a, b) => a.r.width * a.r.height - b.r.width * b.r.height);
  return hit[0]?.id ?? null;
}

function onTap(target: Element, x: number, y: number): void {
  const s = state!;
  const link = target.closest('a[href]');
  const href = link?.getAttribute('href')?.trim();
  if (href) {
    if (href.startsWith('#')) document.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView({ behavior: 'smooth' });
    else if (/^(https?|mailto):/i.test(href)) post({ t: 'link', url: href });
    else {
      const path = projectPathOf(href, s.baseDir);
      if (path) post({ t: 'link', path });
    }
    return;
  }
  const mark = markAt(x + scrollX, y + scrollY);
  if (mark) return post({ t: 'mark', id: mark });
  if (!s.canComment) return;
  const pic = pagePicture(s.source, target);
  if (pic) return post({ t: 'image', path: pic.path, page: pic.page, rect: onScreen(target.getBoundingClientRect()) });
  const el = phoneTarget(target);
  const anchor = el && elementAnchor(s.source, el);
  if (!el || !anchor) return;
  picked = el as HTMLElement;
  draw();
  post({ t: 'tap', anchor, quote: (el.textContent ?? '').replace(/\s+/g, ' ').trim(), rect: onScreen(el.getBoundingClientRect()) });
}

function listen(): void {
  let start: { x: number; y: number; at: number; svg: Element | null } | null = null;
  let hold: ReturnType<typeof setTimeout> | undefined;
  let area: { svg: Element; x: number; y: number; box: HTMLElement } | null = null;
  const rectOf = (a: { x: number; y: number }, x: number, y: number, svg: Element): DOMRect => {
    const s = svg.getBoundingClientRect();
    const cl = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
    const x1 = cl(a.x, s.left, s.right), x2 = cl(x, s.left, s.right), y1 = cl(a.y, s.top, s.bottom), y2 = cl(y, s.top, s.bottom);
    return new DOMRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
  };
  document.addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    if (e.touches.length !== 1 || !t) return void (start = null, clearTimeout(hold));
    const target = e.target as Element;
    const svg = target.closest?.('svg') ?? null;
    start = { x: t.clientX, y: t.clientY, at: Date.now(), svg };
    clearTimeout(hold);
    if (svg && state?.canComment) {
      hold = setTimeout(() => {
        if (!start) return;
        area = { svg, x: start.x, y: start.y, box: box(new DOMRect(start.x, start.y, 0, 0), `border:2px dashed ${ACCENT};background:${ACCENT}26;`) };
      }, HOLD_MS);
    }
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    const t = e.touches[0];
    if (!t || !start) return;
    if (area) {
      e.preventDefault(); // the drag draws the area: the page does not scroll
      const r = rectOf(area, t.clientX, t.clientY, area.svg);
      Object.assign(area.box.style, { left: `${r.left + scrollX}px`, top: `${r.top + scrollY}px`, width: `${r.width}px`, height: `${r.height}px` });
    } else if (Math.hypot(t.clientX - start.x, t.clientY - start.y) > SLOP) {
      clearTimeout(hold);
      start = null;
    }
  }, { passive: false });
  document.addEventListener('touchend', (e) => {
    clearTimeout(hold);
    const t = e.changedTouches[0];
    if (area && t && state) {
      e.preventDefault();
      const a = area;
      area = null;
      a.box.remove();
      const r = rectOf(a, t.clientX, t.clientY, a.svg);
      const user = r.width > 2 && r.height > 2 ? toUserBox(a.svg, { left: r.left, top: r.top, right: r.right, bottom: r.bottom }) : null;
      const anchor = user && areaAnchor(state.source, a.svg, user, nearOf(a.svg, { left: r.left, top: r.top, right: r.right, bottom: r.bottom }));
      if (anchor) post({ t: 'area', anchor, rect: onScreen(r) });
    }
    start = null;
  }, { passive: false });
  // a tap is the page's own click (no click after a scroll or a pinch); links never navigate
  document.addEventListener('click', (e) => {
    e.preventDefault();
    if (state && e.target instanceof Element) onTap(e.target, e.clientX, e.clientY);
  });
  // a long press opens no menu and selects nothing: in a diagram it draws an area
  document.addEventListener('contextmenu', (e) => e.preventDefault());
  new ResizeObserver(() => draw()).observe(document.documentElement);
}

const api = {
  resources,
  /** Shows the page in this document (its own `<head>` and `<body>`), then listens. */
  show(html: string, baseDir: string, inline: Record<string, string>, source: FileSource, canComment: boolean): void {
    const doc = build(html, baseDir, inline);
    const style = doc.createElement('style');
    style.textContent = 'svg{-webkit-user-select:none;user-select:none;-webkit-touch-callout:none}';
    doc.head.append(style);
    document.replaceChild(document.adoptNode(doc.documentElement), document.documentElement);
    layer = document.createElement('div');
    layer.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;z-index:2147483647';
    document.documentElement.append(layer);
    state = { source, baseDir, canComment, marks: [] };
    listen();
    for (const img of document.images) img.addEventListener('load', () => api.marks(state!.marks));
  },
  /** The comments on this page, outlined (numbered as the app's strip numbers them); one no longer found is not. */
  marks(list: Mark[]): void {
    if (!state) return;
    state.marks = list;
    shown = { found: resolveMarks(document, list).found, boxes: [] };
    draw();
  },
  /** The tapped block's outline goes (its menu closed). */
  clearTarget(): void {
    picked = null;
    draw();
  },
};

if (typeof window !== 'undefined' && !window.nbPage) window.nbPage = api;
