import { expect, it } from 'vitest';
import type { EditorView } from '@codemirror/view';
import { modelOf } from './EditorBody.tsx';

it('a range partly in view is the part in view; one wholly out of view is none', () => {
  const line = document.createElement('div');
  line.textContent = 'x'.repeat(100);
  document.body.append(line);
  const node = line.firstChild!;
  const v = { viewport: { from: 0, to: 40 }, domAtPos: (p: number) => ({ node, offset: p }), state: { doc: { toString: () => 'x'.repeat(100) } } } as unknown as EditorView;
  const m = modelOf(v, new Set());
  const r = m.rangeOf(30, 90)!;
  expect([r.startOffset, r.endOffset]).toEqual([30, 40]);
  expect(m.rangeOf(50, 90)).toBeNull();
});
