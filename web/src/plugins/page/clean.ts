// What of an HTML page may be shown (issue 754: the desktop's frame and the phone's WebView both): nothing that runs,
// and where a relative resource lives in the project. No `@/sdk`: the phone's bundle (scripts/mobile-page.ts) uses it too.

/**
 * The page with nothing that runs: scripts, `on*` handlers and `javascript:` links removed, no `<base>` or
 * `meta[http-equiv]`, and a script-src 'none' policy first in the head. `scripts`: the page had any, so it may look
 * different than in a browser.
 */
export function cleanPage(html: string): { doc: Document; scripts: boolean } {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  let scripts = false;
  for (const e of doc.querySelectorAll('script')) {
    scripts = true;
    e.remove();
  }
  // the page's own address must not change (a <base> would send every relative link elsewhere), nor reload it
  for (const e of doc.querySelectorAll('base, meta[http-equiv]')) e.remove();
  for (const e of doc.querySelectorAll('*')) {
    for (const a of [...e.attributes]) {
      const name = a.name.toLowerCase();
      if (name.startsWith('on')) {
        scripts = true;
        e.removeAttribute(a.name);
      } else if ((name === 'href' || name === 'src' || name === 'xlink:href' || name === 'action') && /^\s*javascript:/i.test(a.value)) {
        e.removeAttribute(a.name);
      }
    }
  }
  const csp = doc.createElement('meta');
  csp.setAttribute('http-equiv', 'Content-Security-Policy');
  csp.setAttribute('content', "script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
  doc.head.prepend(csp);
  return { doc, scripts };
}

/** A relative resource of the page (not a URL, not absolute, not a fragment). */
export const isRelative = (u: string | null): u is string => !!u && !/^([a-z][a-z0-9+.-]*:|\/|#)/i.test(u.trim());

/**
 * The project path of a page's relative resource `src`, the page being in `baseDir` (none: the root): decoded, its
 * `?query` and `#fragment` dropped, `.` and `..` folded. null for one that is not relative or climbs out of the project.
 */
export function projectPathOf(src: string, baseDir: string | undefined): string | null {
  if (!isRelative(src)) return null;
  let p = src.trim().split(/[?#]/)[0]!;
  try {
    p = decodeURI(p);
  } catch {
    // keep raw
  }
  const out: string[] = [];
  for (const seg of `${baseDir ?? ''}/${p}`.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (!out.length) return null;
      out.pop();
    } else out.push(seg);
  }
  return out.length ? out.join('/') : null;
}

/** The resources of a page that load from beside it: [element, attribute] pairs (images, stylesheets, an SVG's own). */
export function resourcesOf(doc: Document): [Element, string][] {
  const out: [Element, string][] = [];
  for (const e of doc.querySelectorAll('img, source, video, audio, track, input[type=image]')) out.push([e, 'src']);
  for (const e of doc.querySelectorAll('video')) out.push([e, 'poster']);
  for (const e of doc.querySelectorAll('link[rel~=stylesheet], link[rel~=icon]')) out.push([e, 'href']);
  for (const e of doc.querySelectorAll('image, use, feImage')) out.push([e, 'href'], [e, 'xlink:href']);
  return out.filter(([e, a]) => isRelative(e.getAttribute(a)));
}
