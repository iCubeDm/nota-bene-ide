import { expect, it } from 'vitest';
import { testStore } from '@/core/testing';
import { fileTabId, selectActiveTab } from '@/sdk';
import { markPageImage } from './markPageImage.ts';
import { selectDraft, setMode } from './markup/slice.ts';

const page = { source: { kind: 'file' as const, path: 'docs/map.html' }, selector: 'body>:nth-child(3)', trail: ['h2 «Map»', 'img «Town»'] };

it('issue 754: a page picture opens in its tab with the markup on and the page kept for the drawing', () => {
  const { store } = testStore();
  markPageImage(store.dispatch, 'docs/shot.png', 'here', page);
  const id = fileTabId('docs/shot.png');
  expect(selectActiveTab(store.getState())?.id).toBe(id);
  expect(selectDraft(store.getState(), id)).toMatchObject({ on: true, page });
  // leaving the markup forgets the page: a drawing made later from the image's own tab is on the image alone
  store.dispatch(setMode(id, false));
  expect(selectDraft(store.getState(), id).page).toBeUndefined();
});
