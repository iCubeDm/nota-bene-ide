// Issue 766: the frame is as tall as its page so the pane scrolls it, and inside it a viewport length is the frame's: a
// page of `100vh` sections grows with its frame without end. The page's viewport lengths are set to the pane's instead,
// as a browser window of the pane's size lays it out; `vw` is the frame's width, which is the pane's already.

/** a length in viewport-height units: vh and its small, large and dynamic kinds, vmin, vmax */
const VIEW = /(-?(?:\d*\.)?\d+)[sld]?(vh|vmin|vmax)\b/gi;

/** a declaration's viewport lengths as the page wrote them, so the pane's next size starts from them again */
const written = new WeakMap<CSSStyleDeclaration, Map<string, string>>();

/** Sets every viewport length of the page's rules and style attributes for a window [height] px tall. */
export function pinViewport(doc: Document, height: number): void {
  const width = doc.documentElement.clientWidth;
  const unit = (u: string) => (u === 'vh' ? height : u === 'vmin' ? Math.min(width, height) : Math.max(width, height)) / 100;
  const px = (v: string) => v.replace(VIEW, (_, n: string, u: string) => `${Math.round(Number(n) * unit(u.toLowerCase()) * 100) / 100}px`);
  const pin = (s: CSSStyleDeclaration) => {
    let was = written.get(s);
    if (!was) {
      was = new Map();
      for (let i = 0; i < s.length; i++) {
        const p = s.item(i), v = s.getPropertyValue(p);
        if (v.search(VIEW) !== -1) was.set(p, v);
      }
      written.set(s, was);
    }
    for (const [p, v] of was) s.setProperty(p, px(v), s.getPropertyPriority(p));
  };
  // the frame's rules are of its own realm: what they are is told by what they have, not by instanceof
  const walk = (rules: CSSRuleList) => {
    for (const r of [...rules] as (CSSRule & { style?: CSSStyleDeclaration; cssRules?: CSSRuleList; styleSheet?: CSSStyleSheet | null })[]) {
      if (r.style) pin(r.style);
      if (r.cssRules) walk(r.cssRules);
      if (r.styleSheet) read(r.styleSheet);
    }
  };
  const read = (sheet: CSSStyleSheet) => {
    try {
      walk(sheet.cssRules);
    } catch { /* another origin's: not ours to read */ }
  };
  for (const sheet of [...doc.styleSheets]) read(sheet);
  for (const el of doc.querySelectorAll<HTMLElement | SVGElement>('[style]')) pin(el.style);
}
