import { useT, type MediaFileView } from '@/sdk';

/** The pane of a PDF: the browser's own viewer in a frame (issue 762). Not commentable; ↗ opens it in a tab of its own. */
export const PdfBody: MediaFileView['render'] = ({ path, tabId, active, media: { url, srcGone } }) => {
  const t = useT();
  return (
    <div data-pane={tabId} hidden={!active} className="grid-pane relative min-h-0 flex-1">
      {srcGone
        ? <p data-source-gone className="p-4 text-sm text-muted-foreground">{t('sourceGone')}</p>
        : <iframe src={url} title={path} className="absolute inset-0 h-full w-full border-0" />}
    </div>
  );
};
