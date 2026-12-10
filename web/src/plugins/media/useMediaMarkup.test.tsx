import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Provider } from 'react-redux';
import { expect, it, vi } from 'vitest';
import { testStore } from '@/core/testing';
import { useMediaMarkup } from './useMediaMarkup.ts';
import { markPageImage } from './markPageImage.ts';

const deleteMarks = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('./markup/createMediaComment.ts', async (orig) => ({ ...(await orig<object>()), deleteMarks }));

// issue 545: a session switch during a drawing's Add drops its written marks through the pending comment's `discard`
it('a drawing\'s pending comment discards its own marks', () => {
  const { store } = testStore();
  const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;
  const { result } = renderHook(() => useMediaMarkup({
    tabId: 'file:a.png', path: 'a.png', ref: undefined, active: true, marking: true, mediaUrl: '', mediaEl: { current: null },
  }), { wrapper });
  const img = Object.defineProperties(document.createElement('img'), { naturalWidth: { value: 40 }, naturalHeight: { value: 30 } });
  act(() => result.current.imgRef(img));
  act(() => result.current.onMarkAdd([], new DOMRect()));
  const pending = result.current.markPopup!;
  void pending.discard!();
  expect(deleteMarks).toHaveBeenCalledWith(pending.id);
});

it('issue 754: a drawing on a page picture carries the page', () => {
  const { store } = testStore();
  const page = { source: { kind: 'file' as const, path: 'docs/map.html' }, selector: 'body>:nth-child(3)', trail: ['img «Town»'] };
  markPageImage(store.dispatch, 'docs/shot.png', 'here', page);
  const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;
  const { result } = renderHook(() => useMediaMarkup({
    tabId: 'file:docs/shot.png', path: 'docs/shot.png', ref: undefined, active: true, marking: true, mediaUrl: '', mediaEl: { current: null },
  }), { wrapper });
  const img = Object.defineProperties(document.createElement('img'), { naturalWidth: { value: 40 }, naturalHeight: { value: 30 } });
  act(() => result.current.imgRef(img));
  act(() => result.current.onMarkAdd([], new DOMRect()));
  expect(result.current.markPopup!.anchor).toMatchObject({ kind: 'media', source: { path: 'docs/shot.png' }, page });
});

it('issue 764: a drawing on a snapshot of a page names what it covers; one over nothing names nothing', () => {
  const { store } = testStore();
  const page = { source: { kind: 'file' as const, path: 'docs/map.html' }, selector: 'body', trail: ['body'] };
  const regions = [{ label: 'h2 «Map»', x: 0, y: 0, w: 1, h: 0.2, up: -1 }];
  markPageImage(store.dispatch, '.nota-bene/snapshots/s.png', 'here', page, regions);
  const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;
  const { result } = renderHook(() => useMediaMarkup({
    tabId: 'file:.nota-bene/snapshots/s.png', path: '.nota-bene/snapshots/s.png', ref: undefined, active: true, marking: true, mediaUrl: '', mediaEl: { current: null },
  }), { wrapper });
  const img = Object.defineProperties(document.createElement('img'), { naturalWidth: { value: 40 }, naturalHeight: { value: 30 } });
  act(() => result.current.imgRef(img));
  act(() => result.current.onMarkAdd([{ kind: 'rect', color: '#ff3b30', x: 0, y: 0, w: 1, h: 0.25 }], new DOMRect()));
  expect(result.current.markPopup!.anchor).toMatchObject({ page: { ...page, near: ['h2 «Map»'] } });
  act(() => result.current.onMarkAdd([{ kind: 'rect', color: '#ff3b30', x: 0, y: 0.5, w: 0.1, h: 0.1 }], new DOMRect()));
  expect(result.current.markPopup!.anchor).toMatchObject({ page });
  expect((result.current.markPopup!.anchor as { page: object }).page).not.toHaveProperty('near');
});
