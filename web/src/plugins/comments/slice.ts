import { createSelector, createSlice, type PayloadAction } from '@reduxjs/toolkit';
import { anchorSource, isCutAnchor, isMediaAnchor, type Comment, type CommentOp, type CutAnchor } from '@nota-bene/shared';
// every use of serverEvent below is lazy (inside callbacks): this file may load inside the store's import cycle.
import { bool, connState, serverEvent, storage, type AppThunk, type MediaComment, type RootState, fileKey } from '@/sdk';

export type CommentCard = { id: string; x: number; y: number };
/** a local change on its way to the server: it shows at once and is sent until the server acks or refuses it */
type QueuedOp = { opId: string; sessionId: string | null; ops: CommentOp[] };
type CommentsState = {
  /** what the user sees: the server's set with the queued changes of this session on top */
  items: Comment[];
  /** the server's set as last received, and the session it belongs to */
  server: Comment[]; sessionId: string | null;
  /**
   * local changes the server has not acked, oldest first. All go on the wire at once (`wired`: sent on this socket): the
   * socket keeps their order, every op may be applied twice, and a message sent after them finds them applied
   */
  queue: QueuedOp[]; wired: string[]; /** ids handed to the socket whose `comments` echo has not arrived yet (client-only; keeps a double send out) */ sendingIds: string[]; ui: { panelOpen: boolean; card: CommentCard | null } };

export const savedPanelOpen = storage.local('panel:comments', bool, true);

export const commentsSlice = createSlice({
  name: 'comments',
  initialState: (): CommentsState => ({ items: [], server: [], sessionId: null, queue: [], wired: [], sendingIds: [], ui: { panelOpen: savedPanelOpen.get(), card: null } }),
  reducers: {
    markSending: (s, a: PayloadAction<string[]>) => void (s.sendingIds = [...s.sendingIds, ...a.payload]),
    unmarkSending: (s, a: PayloadAction<string[]>) => void (s.sendingIds = s.sendingIds.filter((id) => !a.payload.includes(id))),
    enqueue: (s, a: PayloadAction<QueuedOp>) => void ((s.queue = [...s.queue, a.payload]), (s.items = view(s))),
    setWired: (s, a: PayloadAction<string[]>) => void (s.wired = [...s.wired, ...a.payload]),
    setPanelOpen: (s, a: PayloadAction<boolean>) => void (s.ui.panelOpen = a.payload),
    openCommentCard: (s, a: PayloadAction<CommentCard>) => void (s.ui.card = a.payload),
    closeCommentCard: (s) => void (s.ui.card = null),
  },
  // only a `comments` event replaces the server's set; `replay` must not clear it (the server sends replay first)
  extraReducers: (b) =>
    b.addCase(connState, (s, a) => {
      if (a.payload === 'open') return;
      s.sendingIds = []; // the in-flight send may be lost with the socket
      s.wired = []; // the ops too: they are sent again on the next open (ops are idempotent)
    }).addCase(serverEvent, (s, a) => {
      const ev = a.payload;
      if (ev.kind === 'session') {
        s.sessionId = ev.id;
        s.items = view(s);
        return;
      }
      if (ev.kind === 'comment-ack' || ev.kind === 'comment-refused') {
        // gone or sent: another window changed the comment first, and this change is dropped (the store toasts it);
        // failed: the server could not store it, so it stays queued, and stays wired until the next open (sent again
        // at once, it would be refused again in a loop)
        if (ev.kind === 'comment-refused' && ev.reason === 'failed') return;
        s.queue = s.queue.filter((o) => o.opId !== ev.opId);
        s.wired = s.wired.filter((id) => id !== ev.opId);
        s.items = view(s);
        return;
      }
      if (ev.kind !== 'comments') return;
      // one socket delivers in order, so the latest set is the server's; the queued changes stay on top of it
      s.server = ev.items;
      if (ev.ack?.length) s.queue = s.queue.filter((o) => !ev.ack!.includes(o.opId));
      s.items = view(s);
      // drop an id once the echo shows it sent or gone; a foreign echo that still lists it as pending keeps it in flight
      const items = s.items;
      s.sendingIds = s.sendingIds.filter((id) => items.find((c) => c.id === id)?.status === 'pending');
    }),
});

export const { markSending, unmarkSending, setPanelOpen, openCommentCard, closeCommentCard } = commentsSlice.actions;

/**
 * The server's set with the queued changes of the shown session on top. An op made before the session had an id
 * (null) is the current session's: the server applies it there.
 */
function view(s: Pick<CommentsState, 'server' | 'queue' | 'sessionId'>): Comment[] {
  let items = s.server;
  for (const q of s.queue) {
    if (q.sessionId !== null && q.sessionId !== s.sessionId) continue;
    for (const o of q.ops) items = fold(items, o);
  }
  return items;
}
function fold(items: Comment[], o: CommentOp): Comment[] {
  if (o.op === 'remove') return items.filter((c) => c.id !== o.id);
  const at = items.findIndex((c) => c.id === o.comment.id);
  if (o.op === 'add') return at < 0 ? [...items, o.comment] : items;
  return at < 0 || items[at]!.status === 'sent' ? items : items.map((c, i) => (i === at ? o.comment : c));
}

/** Sends the queued changes not on the wire yet, in order. */
export const flushComments = (): AppThunk => (d, getState, { connection }) => {
  const st = getState().comments;
  const wired: string[] = [];
  for (const q of st.queue) {
    if (st.wired.includes(q.opId)) continue;
    if (!connection.send({ type: 'comment-op', opId: q.opId, sessionId: q.sessionId, ops: q.ops })) break;
    wired.push(q.opId);
  }
  if (wired.length) d(commentsSlice.actions.setWired(wired));
};

/** A local change: queued, shown at once, and sent. */
const change = (op: CommentOp): AppThunk => (d, getState) => {
  d(commentsSlice.actions.enqueue({ opId: crypto.randomUUID(), sessionId: getState().feed.session?.id ?? null, ops: [op] }));
  d(flushComments());
};

/** `id`: caller-given (a media comment's mark folder is named by it, so it exists before the comment); else a fresh one. */
export const addComment = (c: Omit<Comment, 'id' | 'status' | 'createdAt'> & { id?: string }): AppThunk => (d) => {
  const next: Comment = { ...c, id: c.id ?? crypto.randomUUID(), status: 'pending', createdAt: Date.now() };
  d(change({ op: 'add', comment: next }));
};

export const editComment = (id: string, text: string): AppThunk => (d, getState) => {
  const cur = selectComments(getState()).find((c) => c.id === id);
  if (cur) d(change({ op: 'edit', comment: { ...cur, text } }));
};

/** A pending cut comment follows its clip (issue 430): an edit with its new anchor; anything else is left. */
export const moveCutComment = (id: string, anchor: CutAnchor): AppThunk => (d, getState) => {
  const cur = selectComments(getState()).find((c) => c.id === id);
  if (!cur || cur.status !== 'pending' || !isCutAnchor(cur.anchor)) return;
  d(change({ op: 'edit', comment: { ...cur, anchor } }));
};

export const removeComment = (id: string): AppThunk => (d) => {
  d(change({ op: 'remove', id }));
};

export const selectComments = (s: RootState): Comment[] => s.comments.items;
export const selectCommentsUi = (s: RootState) => s.comments.ui;
const EMPTY: Comment[] = Object.freeze([]) as unknown as Comment[];
const selectSendingIds = (s: RootState) => s.comments.sendingIds;
/** Pending and not already on the wire. */
export const selectPending = createSelector([selectComments, selectSendingIds], (items, sending) =>
  items.filter((c) => c.status === 'pending' && !sending.includes(c.id)));
const selectSentByMessage = createSelector([selectComments], (items) => {
  const m: Record<string, Comment[]> = {};
  for (const c of items) if (c.status === 'sent' && c.sentIn !== undefined) (m[c.sentIn] ??= []).push(c);
  return m;
});
export const selectSentFor = (s: RootState, messageId: string): Comment[] => selectSentByMessage(s)[messageId] ?? EMPTY;

/** Pending comments per file, keyed by `fileKey(path, ref)` (the path alone in this folder). */
export const selectPendingCountByPath = createSelector([selectComments], (items) => {
  const m: Record<string, number> = {};
  for (const c of items) {
    const src = anchorSource(c.anchor);
    if (c.status !== 'pending' || src?.kind !== 'file') continue;
    const k = fileKey(src.path, src.ref);
    m[k] = (m[k] ?? 0) + 1;
  }
  return m;
});

/** The media comments on one file of one source (`ref` only for another source), in store order. Memoised per (path, ref). */
export const selectMediaComments = createSelector(
  [selectComments, (_s: RootState, path: string) => path, (_s: RootState, _p: string, ref?: string) => ref ?? ''],
  (items, path, ref): MediaComment[] =>
    items.filter((c): c is MediaComment => isMediaAnchor(c.anchor) && c.anchor.source.path === path && (c.anchor.source.ref ?? '') === ref),
);
