import { PAGE_LIST_MAX, type MediaShape } from '@nota-bene/shared';
import type { PictureRegion } from '@/sdk';
import { shapesBounds } from './geometry.ts';

type Area = { x: number; y: number; w: number; h: number };

/** the share of a region's own area a mark must cover to name it */
const COVER = 0.5;

/** What a mark is about: an arrow, what its tip points at; any other shape, its box. */
const areaOf = (s: MediaShape): Area => (s.kind === 'arrow' ? { x: s.x2, y: s.y2, w: 0, h: 0 } : shapesBounds([s]));

/** The regions around region `i`, nearest first (an `up` always points back, so this ends). */
function* around(rs: readonly PictureRegion[], i: number): Generator<number> {
  for (let u = rs[i]!.up, below = i; u >= 0 && u < below; below = u, u = rs[u]!.up) yield u;
}

/** One mark's names: the outermost regions it mostly covers; none, the innermost one under its middle; none, nothing. */
function namesOf(rs: readonly PictureRegion[], a: Area): string[] {
  const covers = rs.map((r) => {
    const ox = Math.max(0, Math.min(r.x + r.w, a.x + a.w) - Math.max(r.x, a.x));
    const oy = Math.max(0, Math.min(r.y + r.h, a.y + a.h) - Math.max(r.y, a.y));
    return r.w * r.h > 0 && ox * oy >= COVER * r.w * r.h;
  });
  const outer = rs.filter((_, i) => covers[i] && ![...around(rs, i)].some((u) => covers[u]));
  if (outer.length) return outer.map((r) => r.label);
  const cx = a.x + a.w / 2, cy = a.y + a.h / 2;
  let best = -1, bestDepth = -1;
  rs.forEach((r, i) => {
    if (cx < r.x || cx > r.x + r.w || cy < r.y || cy > r.y + r.h) return;
    const d = [...around(rs, i)].length;
    if (d > bestDepth) [best, bestDepth] = [i, d];
  });
  return best < 0 ? [] : [rs[best]!.label];
}

/**
 * What the marks on a snapshot of a page cover (issue 764), as the page's elements read: each mark's names in the order
 * drawn, each name once, at most PAGE_LIST_MAX.
 */
export function coveredRegions(regions: readonly PictureRegion[], shapes: readonly MediaShape[]): string[] {
  const out = new Set<string>();
  for (const s of shapes) for (const name of namesOf(regions, areaOf(s))) out.add(name);
  return [...out].slice(0, PAGE_LIST_MAX);
}
