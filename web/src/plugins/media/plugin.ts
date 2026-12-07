import type { WithSlice } from '@reduxjs/toolkit';
import { definePlugin } from '@/sdk';
import { markupSlice, selectDraft } from './markup/slice.ts';
import { MediaBody } from './MediaBody.tsx';
import { PdfBody } from './PdfBody.tsx';
import { MediaCard } from './MediaCard.tsx';
import { composite } from './markup/createMediaComment.ts';
import { ChatPlayer } from './ChatPlayer.tsx';
import { AttachmentMarkup } from './markup/AttachmentMarkup.tsx';
import { markPageImage } from './markPageImage.ts';

declare module '@/sdk' {
  interface PluginState extends WithSlice<typeof markupSlice> {}
}

export const mediaPlugin = definePlugin({
  id: 'media',
  slices: [markupSlice],
  fileViews: [{
    id: 'media', order: 30, media: true, match: (_path, kind) => kind === 'image' || kind === 'video' || kind === 'audio', render: MediaBody,
    // while marking up, the media is held as it is (the drawing belongs to this frame); leaving catches up
    holds: (s, tabId) => selectDraft(s, tabId).on,
  }, { id: 'pdf', order: 30, media: true, match: (path) => /\.pdf$/i.test(path), render: PdfBody }],
  // a mark is drawn from relative coordinates: never orphaned; marks on one frame in one send share one picture
  anchorViews: [{ kind: 'media', Card: MediaCard, orphan: false, composite }],
  // the player bar over a reply's video and audio, the markup of an image attached to the message and of a page's picture
  media: { ChatPlayer, AttachmentMarkup, markPageImage },
});
