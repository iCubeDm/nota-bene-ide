import { afterEach, expect, it } from 'vitest';
import { pinViewport } from './viewport.ts';

afterEach(() => { document.head.innerHTML = ''; document.body.innerHTML = ''; });

const rule = (i: number, j?: number) => {
  const r = document.styleSheets[0]!.cssRules[i]!;
  return (j === undefined ? r as CSSStyleRule : (r as CSSMediaRule).cssRules[j] as CSSStyleRule).style;
};

it('issue 766: viewport units become the pane’s pixels, in rules, nested rules and style attributes; again when the pane changes', () => {
  document.head.innerHTML = '<style>.a{height:100vh;min-height:calc(50vh + 10px);width:50%} @media (min-width:1px){.b{height:20vmin;margin:5svh 0}}</style>';
  document.body.innerHTML = '<div style="height:10dvh"></div><svg><rect style="height:50lvh"/></svg>';
  const width = document.documentElement.clientWidth; // jsdom: 0, so vmin is 0 and vmax the height
  pinViewport(document, 600);
  expect(rule(0).getPropertyValue('height')).toBe('600px');
  expect(rule(0).getPropertyValue('min-height')).toMatch(/^calc\((10px \+ 300px|310px)\)$/); // a calc may be folded
  expect(rule(0).getPropertyValue('width')).toBe('50%');
  expect(rule(1, 0).getPropertyValue('height')).toBe(`${Math.min(width, 600) * 0.2}px`);
  expect(rule(1, 0).getPropertyValue('margin-top')).toBe('30px');
  expect((document.body.firstChild as HTMLElement).style.getPropertyValue('height')).toBe('60px');
  expect(document.querySelector('rect')!.getAttribute('style')).toContain('300px');
  // the written values are kept: the pane changed, the page follows
  pinViewport(document, 400);
  expect(rule(0).getPropertyValue('height')).toBe('400px');
  expect(rule(0).getPropertyValue('min-height')).toMatch(/^calc\((10px \+ 200px|210px)\)$/);
  expect((document.body.firstChild as HTMLElement).style.getPropertyValue('height')).toBe('40px');
});

it('issue 766: an !important viewport length stays important', () => {
  document.head.innerHTML = '<style>.a{height:100vh !important}</style>';
  pinViewport(document, 500);
  expect(rule(0).getPropertyValue('height')).toBe('500px');
  expect(rule(0).getPropertyPriority('height')).toBe('important');
});
