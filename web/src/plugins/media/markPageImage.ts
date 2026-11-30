import type { MediaPage } from '@nota-bene/shared';
import { fileTabId, openFile, type AppDispatch } from '@/sdk';
import { markOnPage } from './markup/slice.ts';

/** Opens the picture `path` of source `src` in its tab with the markup on, its drawings on `page` (issue 754). */
export function markPageImage(d: AppDispatch, path: string, src: string, page: MediaPage): void {
  d(openFile({ path, src }));
  d(markOnPage(fileTabId(path, src), page));
}
