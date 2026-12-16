import { fileUrl, type TextFileView } from '@/sdk';
import { TextBody } from './TextBody.tsx';

/** A markdown file rendered, with its comments; the file tab takes its jumps (both sides hold text comments). */
function MdBody({ path, src, fileRef, tabId, active, text }: Parameters<TextFileView['render']>[0]) {
  return <TextBody data={{ s: 'text', text }} kind="md" path={path} src={src} fileRef={fileRef} tabId={tabId} active={active} url={fileUrl(path, undefined, src)} paneRef={null} />;
}

export const mdView: TextFileView = {
  id: 'md', order: 30, match: (_path, kind) => kind === 'md', label: 'mdView', tip: 'mdViewTip',
  textAnchors: true, // comments on the rendering and on the source (issue 778)
  render: MdBody,
};
