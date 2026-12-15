// A snapshot of an HTML page (issue 764): what the pane shows of it, as a PNG made in this window from the page's own
// document (no script of it runs, as in the pane), and the page's elements on it, to name what a drawing covers.

import type { PictureRegion } from '@/sdk';
import { describe, pickTarget } from './anchor.ts';

/**
 * The part of the page a snapshot shows, in CSS pixels of the page's own window: from `top`, `width` × `height`; `frame`:
 * the height of the page's window (the pane's frame, as tall as the page), what its viewport units are of.
 */
export type View = { top: number; width: number; height: number; frame: number };

/** the most elements a snapshot keeps (a long table's cells beyond it are left out) */
const REGIONS_MAX = 5000;
const SKIP = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'BR', 'WBR', 'title']);

/**
 * Layout: the page's elements the view shows, in page order, each clipped to the view in 0..1 of it and labelled as Mark
 * names it. Inside a diagram only what a click would pick. `up`: the nearest region around it.
 */
export function pageRegions(doc: Document, view: View): PictureRegion[] {
  const out: PictureRegion[] = [];
  const index = new Map<Element, number>();
  const bottom = view.top + view.height;
  for (const el of doc.body.querySelectorAll('*')) {
    if (out.length >= REGIONS_MAX) break;
    if (SKIP.has(el.tagName) || pickTarget(el) !== el) continue;
    const r = el.getBoundingClientRect();
    const x0 = Math.max(0, r.left), x1 = Math.min(view.width, r.right);
    const y0 = Math.max(view.top, r.top), y1 = Math.min(bottom, r.bottom);
    if (x1 <= x0 || y1 <= y0) continue;
    let up = -1;
    for (let p = el.parentElement; p && p !== doc.body; p = p.parentElement) {
      const i = index.get(p);
      if (i !== undefined) {
        up = i;
        break;
      }
    }
    index.set(el, out.length);
    const n = (v: number) => Math.round(v * 10000) / 10000;
    out.push({ label: describe(el), x: n(x0 / view.width), y: n((y0 - view.top) / view.height), w: n((x1 - x0) / view.width), h: n((y1 - y0) / view.height), up });
  }
  return out;
}

type Fetch = (url: string) => Promise<Response>;

async function dataUrl(url: string, get: Fetch): Promise<string> {
  const r = await get(url);
  if (!r.ok) throw new Error(`${r.status}`);
  const blob = await r.blob();
  return await new Promise((resolve, reject) => {
    const f = new FileReader();
    f.onload = () => resolve(f.result as string);
    f.onerror = () => reject(f.error);
    f.readAsDataURL(blob);
  });
}

/**
 * The page as one XHTML document with nothing to load: its stylesheets as `<style>`, its pictures as data URLs (a picture
 * or stylesheet that does not load is left out). A picture drawn from SVG loads nothing, so this is all it shows; CSS
 * `url()` images and fonts are not carried. The page itself is not changed.
 */
export async function pageMarkup(doc: Document, get: Fetch = (u) => fetch(u)): Promise<string> {
  const root = doc.documentElement.cloneNode(true) as Element;
  const SHEETS = 'link[rel~="stylesheet"][href], style';
  const live = [...doc.querySelectorAll<HTMLLinkElement | HTMLStyleElement>(SHEETS)];
  await Promise.all([
    ...[...root.querySelectorAll(SHEETS)].map(async (l, i) => {
      // the rules as the pane has them (issue 766: its viewport lengths), else the file as written
      const rules = readRules(live[i]?.sheet);
      if (rules !== null) {
        const style = doc.createElement('style');
        style.textContent = rules;
        return l.replaceWith(style);
      }
      if (l.tagName !== 'LINK') return;
      try {
        const r = await get(l.getAttribute('href')!);
        if (!r.ok) throw new Error(`${r.status}`);
        const style = doc.createElement('style');
        style.textContent = await r.text();
        l.replaceWith(style);
      } catch {
        l.remove();
      }
    }),
    ...[...root.querySelectorAll('img[src], image')].map(async (e) => {
      const attr = e.tagName === 'IMG' ? 'src' : e.hasAttribute('href') ? 'href' : 'xlink:href';
      const url = e.getAttribute(attr);
      e.removeAttribute('srcset');
      if (!url || url.startsWith('data:')) return;
      try {
        e.setAttribute(attr, await dataUrl(url, get));
      } catch {
        e.removeAttribute(attr);
      }
    }),
  ]);
  return new XMLSerializer().serializeToString(root);
}

/** A stylesheet's rules as text; null when there is none to read (not loaded, another origin's). */
function readRules(sheet: CSSStyleSheet | null | undefined): string | null {
  try {
    return sheet ? [...sheet.cssRules].map((r) => r.cssText).join('\n') : null;
  } catch {
    return null;
  }
}

/**
 * The colour a browser paints behind the page: the root's background, else the body's (CSS propagates it to the canvas),
 * else white (as a browser paints a page without one). A foreignObject has no canvas of its own, so the picture is filled with it first.
 */
export function canvasColor(doc: Document): string {
  const view = doc.defaultView;
  const clear = (c: string) => !c || c === 'transparent' || /^rgba\(.*,\s*0\)$/.test(c);
  for (const el of [doc.documentElement, doc.body]) {
    const c = el && view ? view.getComputedStyle(el).backgroundColor : '';
    if (!clear(c)) return c;
  }
  return '#ffffff';
}

/** What the view shows as a PNG at `scale` device pixels per CSS pixel, on the page's ground, and the page's regions on it. */
export async function snapshotPage(doc: Document, view: View, scale: number): Promise<{ png: Blob; regions: PictureRegion[] }> {
  // the layout now, before the awaits
  const regions = pageRegions(doc, view);
  const ground = canvasColor(doc);
  const { top, width: w, height: h, frame } = view;
  // laid out in a window of the frame's size, as in the pane (so `100vh` is the same), then the view is cut out of it
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${frame}"><foreignObject x="0" y="0" width="${w}" height="${frame}">${await pageMarkup(doc)}</foreignObject></svg>`;
  const img = new Image();
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  const g = canvas.getContext('2d');
  if (!g) throw new Error('no canvas');
  g.fillStyle = ground;
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(img, 0, top, w, h, 0, 0, canvas.width, canvas.height);
  const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!png) throw new Error('no picture');
  return { png, regions };
}
