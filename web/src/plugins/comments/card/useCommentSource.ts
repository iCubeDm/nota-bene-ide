import { anchorSource, isAttachmentAnchor, isMediaAnchor, type AnchorSource, type Comment } from '@nota-bene/shared';
import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { revealRangeSideways, scrollRangeIntoView, rangeForAnchor, anchorResolves, kindOf, textModelOf, activate, t, useAppDispatch, useAppSelector, useRegistry, useService, anchorView, TOOL_SRC, type RootState, textRootOf, usePageGen, selectImages, itemsOf, openSubagentTab, selectSubagent, itemRoots } from '@/sdk';
import { selectReplyLabel, whereOfFile } from '../send.ts';

/** How many times (100 ms apart) a jump into a subagent's tab waits for its conversation to be on screen. */
const JUMP_TRIES = 40;

/** Scrolls the pane holding `root` to the comment's fragment (the whole item for an orphan) and flashes it. */
function showAt(root: HTMLElement, c: Comment): void {
  const range = rangeForAnchor(root, c.anchor);
  // a panel's command and output scroll inside their own box: bring the fragment into it first
  const box = range?.startContainer.parentElement?.closest('pre');
  if (range && box && root.contains(box) && box.scrollHeight > box.clientHeight) scrollRangeIntoView(range, box, 'instant');
  if (range) revealRangeSideways(range, root); // a cell of a wide table: its box scrolls sideways
  const scroller = root.closest<HTMLElement>('[data-chat-pane]');
  if (range && scroller) scrollRangeIntoView(range, scroller); // the fragment itself, not the whole message
  else root.scrollIntoView({ behavior: 'smooth', block: 'center' }); // orphan: the message
  root.classList.remove('nb-flash');
  void root.offsetWidth; // restart the animation
  root.classList.add('nb-flash');
  setTimeout(() => root.classList.remove('nb-flash'), 1300);
}

/** The item's root in ITS pane: a subagent's tab (`agent`) or the chat (an id may sit in both, see scopedId). */
const itemRoot = (id: string, agent?: string): HTMLElement | null =>
  itemRoots(document).find((e) => e.dataset.itemId === id && e.closest<HTMLElement>('[data-agent]')?.dataset.agent === agent) ?? null;
/** The file tab's own text root: its pane element, carrying `data-file-path` (and `data-file-ref` for another source)
 * while it shows text. A `data-file-path` inside rendered markdown is file content, never a root. */
const fileRoot = (path: string, ref?: string): HTMLElement | null =>
  [...document.querySelectorAll<HTMLElement>('[data-pane]')].find((e) => e.dataset.filePath === path && (e.dataset.fileRef ?? '') === (ref ?? '')) ?? null;

/** The source item as the card needs it: missing (null), still streaming, or its text. undefined = not a message source. */
function sourceState(s: RootState, src: AnchorSource | undefined): null | 'streaming' | string | undefined {
  if (src?.kind !== 'message') return undefined;
  // a subagent's conversation: not loaded (never opened in this session, or gone) is missing; its first read is not an orphan yet
  if (src.agent && selectSubagent(s, src.agent)?.status === 'loading') return 'streaming';
  const items = itemsOf(s, src.agent);
  if (!items) return null;
  if (src.id.startsWith('plan:')) {
    const p = items.find((x) => x.kind === 'permission' && `plan:${x.id}` === src.id);
    return p?.kind === 'permission' ? String(p.input.plan ?? '') : null;
  }
  if (src.id.startsWith(TOOL_SRC)) {
    // an action: missing = orphan, like a message; its output arrives once, so "done" is all the card needs to re-check
    const it = items.find((x) => x.kind === 'tool' && `${TOOL_SRC}${x.id}` === src.id);
    return it?.kind !== 'tool' ? null : it.result ? 'tool-done' : 'streaming';
  }
  const it = items.find((x) => (x.kind === 'assistant' || x.kind === 'user') && x.id === src.id);
  if (!it || (it.kind !== 'assistant' && it.kind !== 'user')) return null;
  return it.kind === 'assistant' && !it.final ? 'streaming' : it.text;
}

/** What a card knows about the place its comment points at. Grows by one field per new source state. */
interface CommentSource {
  /** The label of the place ("reply 3", "src/a.ts:12"), null when unknown. */
  where: string | null;
  /** The quote can no longer be found in its source. */
  orphan: boolean;
  /**
   * The source (a message, an action, a plan) is missing from the feed while archived segments remain unloaded
   * (R-M7-4): it most likely went into the archive. Not an orphan, and no jump; once its segment loads it resolves.
   */
  beforeCompact: boolean;
  /** A media comment: the file's current version, known while its tab is open (undefined = unknown, no claim). */
  version: string | undefined;
  /** Show the source: open its file tab, or scroll the chat to the fragment. */
  jump: () => void;
}

/** Where a comment points: its label, whether the quote is still there (orphan), the file version, and the jump. */
export function useCommentSource(c: Comment | undefined): CommentSource {
  const dispatch = useAppDispatch();
  // a string compared by value: the card re-renders when its source item's text changes, not on every feed delta
  const anchorSrc = c && anchorSource(c.anchor); // none for an attachment comment
  const srcState = useAppSelector((s) => sourceState(s, anchorSrc));
  // fully loaded (earlier 0), a source still missing is an orphan again
  const beforeCompact = useAppSelector((s) => s.feed.earlier > 0) && srcState === null && !(anchorSrc?.kind === 'message' && anchorSrc.agent);
  const label = useAppSelector((s) => {
    const src = anchorSrc;
    return src?.kind === 'message' ? selectReplyLabel(s, src.id, false, src.agent) : src ? whereOfFile(src) : null;
  });
  // an attachment comment: named by its image's place among the composer's images
  const ownNo = useAppSelector((s) => {
    const a = c?.anchor;
    return a && isAttachmentAnchor(a) ? selectImages(s).findIndex((im) => im.id === a.image) + 1 : undefined;
  });
  const att = c && isAttachmentAnchor(c.anchor) ? c.anchor : undefined;
  const where = att ? (ownNo ? t('srcAttachment', ownNo, att.width, att.height) : null) : beforeCompact ? t('srcBeforeCompact') : label;
  // a file source: its open view's load state; undefined (tab closed / not loaded yet) means "unknown", not orphaned
  const files = useService('files');
  const fileLoad = useAppSelector((s) => (anchorSrc?.kind === 'file' ? files.selectFileLoad(s, anchorSrc.path, anchorSrc.ref) : undefined));
  // a media comment: the file's current version, known while its tab is open (undefined = unknown, no claim)
  const version = useAppSelector((s) => (c && isMediaAnchor(c.anchor) ? files.selectFileVersion(s, c.anchor.source.path, c.anchor.source.ref) : undefined));
  const [orphan, setOrphan] = useState(false);
  const registry = useRegistry();
  const { revealTool } = useService('feedUi');
  // a rendered page loads after its text (its frame): judged again once it is on screen
  const pageGen = usePageGen();

  // a source missing from the feed is an orphan (also an interrupted `stream:N` reply after a restart); for a
  // settled item the DOM is the truth: only a rendered item whose text no longer matches counts
  // a file: orphaned only once its view has settled, gone (deleted, binary, too large) or with text the quote is not in
  useEffect(() => {
    const src = anchorSrc;
    if (!c || src?.kind !== 'file') return;
    // its kind's own judgement (a mark on a picture, a clip: never orphaned; a page place: against the page as rendered)
    const judge = anchorView(registry, c.anchor)?.orphan;
    if (judge === false) return setOrphan(false);
    if (!fileLoad || fileLoad.s === 'loading') return setOrphan(false);
    if (fileLoad.s === 'gone') return setOrphan(true);
    const pane = fileRoot(src.path, src.ref);
    // markdown in ‹Source› (issue 778): a comment made on the rendering is judged there, not against the source
    const view = registry.fileViews.find((v) => v.match(src.path, kindOf(src.path)));
    if (pane && !judge && view && !view.media && view.textAnchors && textModelOf(textRootOf(pane))) return setOrphan(false);
    setOrphan(!!pane && (judge ? judge(c, pane) : !anchorResolves(textRootOf(pane), c.anchor))); // in view or not (an editor's text)
  }, [c, fileLoad, pageGen, registry]);
  useEffect(() => {
    const src = anchorSrc;
    if (src?.kind === 'file') return;
    if (!c || src?.kind !== 'message' || srcState === undefined || srcState === 'streaming') return setOrphan(false);
    if (srcState === null) return setOrphan(!beforeCompact);
    const root = itemRoot(src.id, src.agent);
    setOrphan(!!root && !rangeForAnchor(root, c.anchor));
  }, [c, srcState, beforeCompact]);

  const jump = () => {
    const reveal = c && anchorView(registry, c.anchor)?.reveal;
    if (reveal) return void dispatch(reveal(c));
    const src = anchorSrc;
    if (!c || !src) return;
    // a file: open (or activate) its tab; the view scrolls once its text is loaded (the jump)
    if (src.kind === 'file') return void dispatch(files.jumpToFileComment(src.path, c.id, src.ref));
    // an action's panel exists only while it and its group are open (R-M7-19): open both, and render, before looking
    const tool = src.id.startsWith(TOOL_SRC);
    const agent = src.agent;
    if (agent) {
      // a subagent's conversation: its tab opens (and reads the conversation if it was not loaded); the fragment is
      // looked for until it is on screen, or give up after a few seconds (an orphan: the tab stays open)
      flushSync(() => dispatch(openSubagentTab(agent)));
      const attempt = (left: number) => {
        if (tool) flushSync(() => dispatch(revealTool(src.id.slice(TOOL_SRC.length), (s) => itemsOf(s, agent), agent)));
        const root = itemRoot(src.id, agent);
        if (root) return void showAt(root, c);
        if (left > 0) setTimeout(() => attempt(left - 1), 100);
      };
      return attempt(JUMP_TRIES);
    }
    if (tool) flushSync(() => { dispatch(activate('chat')); dispatch(revealTool(src.id.slice(TOOL_SRC.length), (s) => itemsOf(s))); });
    const root = itemRoot(src.id);
    if (!root) return;
    if (!tool) flushSync(() => dispatch(activate('chat'))); // a hidden chat pane cannot scroll: show it before measuring
    showAt(root, c);
  };

  return { where, orphan, beforeCompact, version, jump };
}
