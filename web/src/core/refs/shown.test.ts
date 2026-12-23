import { afterEach, expect, it, vi } from 'vitest';
import { checkFile, refreshMedia, shownFiles, shownUrl } from './shown.ts';

const etags = new Map<string, string | number>();
const serve = () => vi.stubGlobal('fetch', vi.fn(async (url: string) => {
  const v = etags.get(new URL(url, 'http://x').searchParams.get('path')!);
  return typeof v === 'string' ? new Response(null, { headers: { etag: v } }) : new Response(null, { status: v ?? 404 });
}));
afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = ''; });
const url = (p: string) => `/file?path=${p}`;
const settle = () => new Promise((r) => setTimeout(r));

it('a changed file gets another URL, an unchanged one keeps its own, the first version is the plain URL again', async () => {
  serve();
  etags.set('a.png', 'W/"1"');
  expect(await checkFile(url('a.png'))).toBe('W/"1"');
  expect(shownUrl(url('a.png'))).toBe(url('a.png'));
  const n = shownFiles.get();
  etags.set('a.png', 'W/"2"');
  await checkFile(url('a.png'));
  expect(shownUrl(url('a.png'))).toBe(`${url('a.png')}&v=W%2F%222%22`);
  expect(shownFiles.get()).toBe(n + 1);
  etags.set('a.png', 'W/"1"');
  await checkFile(url('a.png'));
  expect(shownUrl(url('a.png'))).toBe(url('a.png'));
});

it('an error or no ETag says nothing about the file', async () => {
  serve();
  etags.set('b.png', 'W/"1"');
  await checkFile(url('b.png'));
  etags.set('b.png', 500);
  expect(await checkFile(url('b.png'))).toBeUndefined();
  expect(shownUrl(url('b.png'))).toBe(url('b.png'));
});

it('shows changed media anew: one missing at first, not a deleted one, and leaves other pictures alone', async () => {
  serve();
  etags.set('c.png', 'W/"1"');
  document.body.innerHTML = `<div class="md"><img src="${url('c.png')}"><img src="${url('later.png')}"><img src="https://x.test/p.png"><img src="${url('%2Fattach%2Fq.png')}"></div>`;
  const srcs = () => [...document.querySelectorAll('img')].map((e) => e.getAttribute('src'));
  const before = srcs();
  refreshMedia(document, '.md');
  await settle();
  expect(srcs()).toEqual(before);
  expect(fetch).toHaveBeenCalledTimes(2);
  etags.set('c.png', 'W/"2"');
  etags.set('later.png', 'W/"9"');
  refreshMedia(document, '.md');
  await settle();
  const after = srcs();
  expect(after).toEqual([`${url('c.png')}&v=W%2F%222%22`, `${url('later.png')}&v=W%2F%229%22`, ...before.slice(2)]);
  etags.delete('c.png');
  refreshMedia(document, '.md');
  await settle();
  expect(srcs()).toEqual(after);
});

it('a playing video is not cut off: it changes once paused, at the same time', async () => {
  serve();
  etags.set('v.mp4', 'W/"1"');
  document.body.innerHTML = `<video src="${url('v.mp4')}"></video>`;
  const v = document.querySelector('video')!;
  let paused = false;
  Object.defineProperty(v, 'paused', { get: () => paused });
  refreshMedia(document);
  await settle();
  etags.set('v.mp4', 'W/"2"');
  refreshMedia(document);
  await settle();
  expect(v.getAttribute('src')).toBe(url('v.mp4'));
  paused = true;
  v.currentTime = 7;
  v.dispatchEvent(new Event('pause'));
  expect(v.getAttribute('src')).toBe(`${url('v.mp4')}&v=W%2F%222%22`);
  v.currentTime = 0;
  v.dispatchEvent(new Event('loadedmetadata'));
  expect(v.currentTime).toBe(7);
});
