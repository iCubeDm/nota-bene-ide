import type { MediaPage } from '@nota-bene/shared';
import { fileTabId, openFile, type AppDispatch, type PictureRegion } from '@/sdk';
import { markOnPage } from './markup/slice.ts';

/** Opens the picture `path` of source `src` in its tab with the markup on, its drawings on `page` (issue 754) naming its `regions` (issue 764). */
export function markPageImage(d: AppDispatch, path: string, src: string, page: MediaPage, regions?: PictureRegion[]): void {
  d(openFile({ path, src }));
  d(markOnPage(fileTabId(path, src), page, regions));
}
