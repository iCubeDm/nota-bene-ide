import { expect, it, vi } from 'vitest';
import { canvasColor, pageMarkup, pageRegions } from './snapshot.ts';
import { pinViewport } from './viewport.ts';

const page = (body: string, head = '') => new DOMParser().parseFromString(`<!doctype html><head>${head}</head><body>${body}</body>`, 'text/html');
/** lays out `el` at a box of the page's own window */
const at = (el: Element, left: number, top: number, width: number, height: number) => {
  el.getBoundingClientRect = () => new DOMRect(left, top, width, height);
};

it('issue 764: the regions are the elements the view shows, in 0..1 of it, clipped to it, each with the region around it', () => {
  const d = page('<section id="card"><h2>Title</h2><p>Body</p></section><footer>End</footer><p>Below</p>');
  at(d.querySelector('section')!, 0, 100, 400, 300);
  at(d.querySelector('h2')!, 0, 100, 400, 50);
  at(d.querySelector('section p')!, 0, 150, 400, 250);
  at(d.querySelector('footer')!, 0, 450, 400, 100);
  at(d.querySelector('body > p')!, 0, 900, 400, 20);
  expect(pageRegions(d, { top: 200, width: 400, height: 400, frame: 1000 })).toEqual([
    { label: 'section#card «TitleBody»', x: 0, y: 0, w: 1, h: 0.5, up: -1 },
    { label: 'p «Body»', x: 0, y: 0, w: 1, h: 0.5, up: 0 },
    { label: 'footer «End»', x: 0, y: 0.625, w: 1, h: 0.25, up: -1 },
  ]);
});

it('issue 764: inside a diagram only what a click would pick is a region', () => {
  const d = page('<svg aria-label="Town"><g class="node"><circle><title>Mill</title></circle><text>Mill</text></g></svg>');
  for (const el of d.querySelectorAll('*')) at(el, 0, 0, 100, 100);
  expect(pageRegions(d, { top: 0, width: 100, height: 100, frame: 100 }).map((r) => r.label)).toEqual(['svg «Town»', 'g.node «Mill»', 'circle «Mill»']);
});

it('issue 764: the markup carries the project\'s pictures and stylesheets inline, and leaves the page itself alone', async () => {
  const d = page('<img src="/file?path=a.png" srcset="x 2x"><img src="/file?path=gone.png"><svg><image href="/file?path=b.png"/></svg>',
    '<link rel="stylesheet" href="/file?path=s.css"><link rel="stylesheet" href="/file?path=gone.css">');
  const fetcher = vi.fn(async (url: string) => (url.includes('gone')
    ? new Response('', { status: 404 })
    : url.endsWith('.css') ? new Response('p { color: red }') : new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { headers: { 'content-type': 'image/png' } })));
  const out = await pageMarkup(d, fetcher);
  expect(out).toContain('xmlns="http://www.w3.org/1999/xhtml"');
  expect(out).toContain('<style>p { color: red }</style>');
  expect(out).not.toContain('<link');
  expect(out).toMatch(/<img src="data:image\/png;base64,[^"]+"\s*\/?>/);
  expect(out).not.toContain('srcset');
  expect(out).not.toContain('gone.png');
  expect(out).toMatch(/<image href="data:image\/png;base64,[^"]+"/);
  expect(d.querySelector('img')!.getAttribute('src')).toBe('/file?path=a.png');
  expect(d.querySelector('link')).not.toBeNull();
});

it('issue 764: the picture\'s ground is the page\'s, as a browser paints it: the root\'s background, else the body\'s, else white', () => {
  // a document with a window, as the pane's frame has
  const framed = (head: string) => {
    const f = document.createElement('iframe');
    document.body.append(f);
    f.contentDocument!.write(`<!doctype html><head>${head}</head><body><p>x</p></body>`);
    f.contentDocument!.close();
    return f.contentDocument!;
  };
  expect(canvasColor(framed('<style>html { background: rgb(1, 2, 3) } body { background: rgb(4, 5, 6) }</style>'))).toBe('rgb(1, 2, 3)');
  expect(canvasColor(framed('<style>body { background-color: rgb(246, 241, 231) }</style>'))).toBe('rgb(246, 241, 231)');
  expect(canvasColor(framed(''))).toBe('#ffffff');
});

it('issue 766: the markup carries the page\'s rules as the pane lays them out, its viewport lengths the pane\'s', async () => {
  const f = document.createElement('iframe');
  document.body.append(f);
  f.contentDocument!.write('<!doctype html><head><style>section { height: 100vh }</style></head><body><section>x</section></body>');
  f.contentDocument!.close();
  pinViewport(f.contentDocument!, 300);
  const out = await pageMarkup(f.contentDocument!, () => Promise.reject(new Error('nothing to fetch')));
  expect(out).toContain('section { height: 300px; }');
  expect(out).not.toContain('100vh');
});
