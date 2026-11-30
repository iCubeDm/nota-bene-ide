// @vitest-environment jsdom
import { beforeAll, describe, expect, it } from 'vitest';
import type { FileSource } from '../shared/src/protocol.ts';
import { makeAnchor } from '../web/src/core/anchors/resolve.ts';
import { textOf } from '../web/src/core/anchors/text.ts';
import { elementAnchor, selectorOf } from '../web/src/plugins/page/anchor.ts';
import { build, phoneTarget, resolveMarks, resources } from './mobile-page.ts';

const SRC: FileSource = { kind: 'file', path: 'docs/map.html' };
const page = (body: string) => new DOMParser().parseFromString(`<!doctype html><body>${body}</body>`, 'text/html');

it('a tap in a card targets the card\'s text block', () => {
  const d = page('<div class="grid"><div class="card"><b>Mill</b> grinds</div><div class="card">Market</div></div>');
  expect(phoneTarget(d.querySelector('b')!)).toBe(d.querySelector('.card'));
  expect(phoneTarget(d.querySelectorAll('.card')[1]!)).toBe(d.querySelectorAll('.card')[1]);
});

it('an inline element climbs to its paragraph; a list item and a cell are blocks of their own', () => {
  const d = page('<p>The <a href="#x"><em>mill</em></a> grinds</p><ul><li>one <code>x</code></li></ul><table><tr><td><span>cell</span></td></tr></table>');
  expect(phoneTarget(d.querySelector('em')!)).toBe(d.querySelector('p'));
  expect(phoneTarget(d.querySelector('code')!)).toBe(d.querySelector('li'));
  expect(phoneTarget(d.querySelector('span')!)).toBe(d.querySelector('td'));
});

it('a card whose words are all in inline children is a target of its own', () => {
  const d = page('<div class="grid"><div class="stat"><strong>42</strong> <span>users</span></div></div>');
  expect(phoneTarget(d.querySelector('span')!)).toBe(d.querySelector('.stat'));
});

it('a frame of the page runs nothing and an object loads nothing: the app\'s channel is not theirs', () => {
  const d = build('<p>a</p><iframe src="https://e.x/"></iframe><object data="x.html"></object><embed src="y.html"><p>b</p>', '', {});
  expect(d.querySelector('iframe')!.getAttribute('sandbox')).toBe('');
  expect(d.querySelector('object')!.hasAttribute('data')).toBe(false);
  expect(d.querySelector('embed')!.hasAttribute('src')).toBe(false);
  expect(d.body.children).toHaveLength(5); // the places of the page stay the desktop's
});

it('body is never a target; a picture is one; in a diagram the titled shape is', () => {
  const d = page('text<div><img src="data:,x"></div><svg><g class="node"><circle><title>Mill</title></circle></g></svg>');
  expect(phoneTarget(d.body)).toBeNull();
  expect(phoneTarget(d.querySelector('img')!)).toBe(d.querySelector('img'));
  expect(phoneTarget(d.querySelector('title')!)).toBe(d.querySelector('circle'));
});

it('a picture\'s project path: beside the page, without its query; none outside the project or on the web', () => {
  expect(resources('<img src="shot.png?v=2"><img src="../../x.png"><img src="https://e.x/b.png"><link rel="stylesheet" href="s.css">', 'docs'))
    .toEqual(['docs/shot.png', 'docs/s.css']);
});

it('a resource left out keeps its element, so the places on the page stay where the desktop finds them', () => {
  const html = '<h1>Map</h1><img src="gone.png" alt="Town"><p>text</p>';
  const d = build(html, 'docs', {});
  const desktop = page(html);
  const img = d.querySelector('img')!;
  expect(img.hasAttribute('src')).toBe(false);
  expect(selectorOf(img)).toBe(selectorOf(desktop.querySelector('img')!));
  // not read: not offered for markup (it would open on nothing), its place unchanged
  expect(img.hasAttribute('data-nb-file')).toBe(false);
});

it('a resource read is inlined; the page gets the phone\'s width when it has no viewport of its own', () => {
  const d = build('<img src="shot.png"><link rel="stylesheet" href="s.css">', 'docs', { 'docs/shot.png': 'data:image/png;base64,AA', 'docs/s.css': 'data:text/css;base64,AA' });
  expect(d.querySelector('img')!.getAttribute('src')).toBe('data:image/png;base64,AA');
  expect(d.querySelector('link')!.getAttribute('href')).toBe('data:text/css;base64,AA');
  expect(d.querySelector('meta[name=viewport]')!.getAttribute('content')).toBe('width=device-width, initial-scale=1');
  const own = build('<head><meta name="viewport" content="width=600"></head>', '', {});
  expect([...own.querySelectorAll('meta[name=viewport]')].map((m) => m.getAttribute('content'))).toEqual(['width=600']);
});

it('scripts never survive build', () => {
  const d = build('<script>x()</script><p onclick="y()"><a href="javascript:z()">a</a></p>', '', {});
  expect(d.querySelectorAll('script')).toHaveLength(0);
  expect(d.querySelector('p')!.hasAttribute('onclick')).toBe(false);
  expect(d.querySelector('a')!.hasAttribute('href')).toBe(false);
  expect(d.querySelector('meta[http-equiv="Content-Security-Policy"]')).not.toBeNull();
});

it('a desktop text anchor is outlined on the page; one that no longer fits is stale', () => {
  const d = build('<h1>Town map</h1><p>The market opens on Fridays.</p>', 'docs', {});
  const text = textOf(d.body);
  const at = text.indexOf('market');
  const fits = makeAnchor({ kind: 'file', path: SRC.path }, text, at, at + 'market'.length);
  const gone = { ...fits, quote: 'harbour', prefix: 'no ', suffix: ' such' };
  const el = elementAnchor(SRC, d.querySelector('h1')!)!;
  const r = resolveMarks(d, [
    { id: 't', anchor: fits, n: 1, sent: false },
    { id: 'g', anchor: gone, n: 2, sent: false },
    { id: 'e', anchor: el, n: 3, sent: true },
  ]);
  expect(r.found.map((m) => m.id)).toEqual(['t', 'e']);
  expect(r.found[0]!.range?.toString()).toBe('market');
  expect(r.found[1]!.el).toBe(d.querySelector('h1'));
  expect(r.stale).toEqual(['g']);
});

it('a picture marked on this page is outlined at its <img>', () => {
  const d = build('<h2>Map</h2><img src="shot.png" alt="Town">', 'docs', {});
  const img = d.querySelector('img')!;
  const anchor = {
    kind: 'media' as const, source: { kind: 'file' as const, path: 'docs/shot.png' }, width: 4, height: 4, shapes: [],
    page: { source: SRC, selector: selectorOf(img), trail: elementAnchor(SRC, img)!.trail },
  };
  expect(resolveMarks(d, [{ id: 'm', anchor, n: 1, sent: false }]).found[0]!.el).toBe(img);
});

describe('in the WebView', () => {
  const msgs: Record<string, unknown>[] = [];
  let scroll = 0;
  beforeAll(() => {
    globalThis.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} } as never;
    window.NbPage = { postMessage: (m: string) => void msgs.push(JSON.parse(m)) };
    Object.defineProperty(window, 'scrollY', { get: () => scroll, configurable: true });
    window.nbPage!.show('<h1>Map</h1><p>The market</p><p>The mill</p>', 'docs', {}, SRC, true);
    const [market, mill] = [...document.querySelectorAll('p')];
    market!.getBoundingClientRect = () => new DOMRect(0, 1000 - scroll, 300, 20);
    mill!.getBoundingClientRect = () => new DOMRect(0, 1100 - scroll, 300, 20);
  });
  const tapAt = (el: Element, y: number) => {
    msgs.length = 0;
    el.dispatchEvent(new MouseEvent('click', { clientX: 10, clientY: y, bubbles: true, cancelable: true }));
    return msgs.at(-1);
  };

  it('a tap on a comment\'s outline finds it after the page scrolled', () => {
    const market = document.querySelectorAll('p')[0]!;
    scroll = 0;
    window.nbPage!.marks([{ id: 'm', anchor: elementAnchor(SRC, market)!, n: 1, sent: false }]);
    scroll = 600;
    expect(tapAt(market, 410)).toEqual({ t: 'mark', id: 'm' });
  });

  it('a sent comment\'s outline does not stand in the way of a new comment there', () => {
    const mill = document.querySelectorAll('p')[1]!;
    scroll = 0;
    window.nbPage!.marks([{ id: 's', anchor: elementAnchor(SRC, mill)!, n: 0, sent: true }]);
    expect(tapAt(mill, 1110)).toMatchObject({ t: 'tap', quote: 'The mill' });
  });
});
