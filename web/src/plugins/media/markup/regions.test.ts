import { expect, it } from 'vitest';
import type { MediaShape } from '@nota-bene/shared';
import type { PictureRegion } from '@/sdk';
import { coveredRegions } from './regions.ts';

const R = '#ff3b30' as const;
const regions: PictureRegion[] = [
  { label: 'section «Card»', x: 0.1, y: 0.1, w: 0.5, h: 0.5, up: -1 },
  { label: 'h2 «Title»', x: 0.12, y: 0.12, w: 0.3, h: 0.05, up: 0 },
  { label: 'p «Body text»', x: 0.12, y: 0.2, w: 0.4, h: 0.3, up: 0 },
  { label: 'footer', x: 0, y: 0.8, w: 1, h: 0.2, up: -1 },
];
const rect = (x: number, y: number, w: number, h: number): MediaShape => ({ kind: 'rect', color: R, x, y, w, h });

it('issue 764: a mark names the outermost elements it mostly covers, not their insides', () => {
  expect(coveredRegions(regions, [rect(0.05, 0.05, 0.6, 0.6)])).toEqual(['section «Card»']);
  expect(coveredRegions(regions, [rect(0.11, 0.11, 0.33, 0.08)])).toEqual(['h2 «Title»']);
});

it('issue 764: a mark inside one element names the innermost one under its middle', () => {
  expect(coveredRegions(regions, [rect(0.2, 0.3, 0.05, 0.05)])).toEqual(['p «Body text»']);
});

it('issue 764: an arrow names what its tip points at', () => {
  expect(coveredRegions(regions, [{ kind: 'arrow', color: R, x1: 0.3, y1: 0.3, x2: 0.5, y2: 0.9 }])).toEqual(['footer']);
});

it('issue 764: several marks name each their own, once, in order; one over nothing names nothing', () => {
  expect(coveredRegions(regions, [rect(0.2, 0.85, 0.1, 0.1), rect(0.11, 0.11, 0.33, 0.08), rect(0.3, 0.9, 0.1, 0.05)]))
    .toEqual(['footer', 'h2 «Title»']);
  expect(coveredRegions(regions, [rect(0.7, 0.2, 0.2, 0.2)])).toEqual([]);
  expect(coveredRegions([], [rect(0, 0, 1, 1)])).toEqual([]);
});

it('issue 764: at most PAGE_LIST_MAX names', () => {
  const many: PictureRegion[] = Array.from({ length: 20 }, (_, i) => ({ label: `li «${i}»`, x: 0, y: i / 20, w: 1, h: 1 / 20, up: -1 }));
  expect(coveredRegions(many, [rect(0, 0, 1, 1)])).toHaveLength(12);
});
