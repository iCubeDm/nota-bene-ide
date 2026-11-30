import { fileUrl, projectFileUrl } from '@/sdk';
import { cleanPage, projectPathOf, resourcesOf } from './clean.ts';

/**
 * What the page frame gets: the file's HTML with nothing that runs (the frame's sandbox already stops scripts; the
 * cleaning says it twice, see cleanPage), and its relative resources (images, stylesheets, an SVG's `<image>` / `<use>`)
 * pointed at the project's files beside it. A picture keeps its project path in `data-nb-file` (issue 754: Mark marks it
 * up as an image). `scripts`: the page had any, so it may look different than in a browser.
 */
export function preparePage(html: string, baseDir: string | undefined, src: string): { doc: string; scripts: boolean } {
  const { doc: d, scripts } = cleanPage(html);
  for (const [e, attr] of resourcesOf(d)) {
    const v = e.getAttribute(attr)!.trim();
    const path = projectPathOf(v, baseDir);
    // one that climbs out goes as it is: the server refuses it
    e.setAttribute(attr, path ? projectFileUrl(path, src) : fileUrl(v, baseDir, src));
    if (path && e.tagName === 'IMG') e.setAttribute('data-nb-file', path);
  }
  // the frame grows to the page's height (HtmlBody), so the pane scrolls it, not the frame
  const style = d.createElement('style');
  style.textContent = 'html{overflow-y:hidden!important}';
  d.head.append(style);
  return { doc: `${d.doctype ? '<!doctype html>' : ''}${d.documentElement.outerHTML}`, scripts };
}
