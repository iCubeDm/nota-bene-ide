import { fileOfImage } from './refs.ts';

// The browser shows a URL's first copy for as long as the page lives, so a file written again needs another URL. The page
// asks for the file's ETag (`checkFile`) and gives a changed one a `v`; the version seen first keeps the plain URL.

/** ETags of a `/file` URL: at the first check (what the plain URL shows) and at the last one; '' is a missing file. */
const seen = new Map<string, { first: string; now: string }>();
const asking = new Map<string, Promise<string | undefined>>();
const subs = new Set<() => void>();
let changes = 0;

/** Moves when a checked file turned out to have changed. */
export const shownFiles = {
  get: (): number => changes,
  subscribe: (fn: () => void): (() => void) => {
    subs.add(fn);
    return () => void subs.delete(fn);
  },
};

/** The URL that shows the version `checkFile` last saw of a plain `/file` URL. */
export function shownUrl(url: string): string {
  const v = seen.get(url);
  return !v || v.now === v.first ? url : `${url}&v=${encodeURIComponent(v.now)}`;
}

/** Looks at the file again: its ETag, '' when it is not there, undefined when that is unknown (an error, no ETag). */
export function checkFile(url: string): Promise<string | undefined> {
  const had = asking.get(url);
  if (had) return had;
  const p = fetch(url, { method: 'HEAD' }).then((r) => {
    const now = r.status === 404 ? '' : r.ok ? r.headers.get('etag') ?? undefined : undefined;
    if (now === undefined) return now;
    const v = seen.get(url);
    seen.set(url, { first: v?.first ?? now, now });
    if (v && v.now !== now) {
      changes++;
      for (const fn of subs) fn();
    }
    return now;
  }, () => undefined).finally(() => asking.delete(url));
  asking.set(url, p);
  return p;
}

function show(el: Element, plain: string) {
  const url = shownUrl(plain);
  if (el.getAttribute('src') === url || seen.get(plain)?.now === '') return; // a deleted file: its last copy stays
  if ('paused' in el) { // not instanceof: an HTML page's frame has its own classes
    const m = el as HTMLMediaElement;
    if (!m.paused) return m.addEventListener('pause', () => show(m, plain), { once: true });
    const at = m.ended ? 0 : m.currentTime;
    if (at > 0) m.addEventListener('loadedmetadata', () => void (m.currentTime = at), { once: true });
  }
  el.setAttribute('src', url);
}

/** Checks the project files that `root`'s images, videos and sounds show, and shows the changed ones anew. */
export function refreshMedia(root: ParentNode, within = ''): void {
  root.querySelectorAll(`${within} :is(img, video, audio)`).forEach((el) => {
    const f = fileOfImage(el);
    if (!f || f.path.startsWith('/')) return;
    const plain = el.getAttribute('src')!.replace(/&v=[^&]*$/, '');
    void checkFile(plain).then(() => show(el, plain));
  });
}
