import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { CLAUDE_CAPABILITIES, PROTOCOL, type ClientMessage, type Comment, type ServerEvent } from '@nota-bene/shared';
import { sendMessage } from '../../core/store/store.ts';
import { makeStore, noPrompts, stubRoutes } from '@/core/testing';
import {
  addComment, closeCommentCard, editComment, moveCutComment, openCommentCard, removeComment, selectComments, selectCommentsUi,
  selectPending, selectSentFor, setPanelOpen,
} from './slice.ts';

function fake(ok = true) {
  const sent: ClientMessage[] = [];
  let onEvent!: (e: ServerEvent) => void;
  let onState!: (s: 'open' | 'closed') => void;
  let open = ok;
  const connect = vi.fn((_u: unknown, e: typeof onEvent, s: typeof onState) => {
    onEvent = e;
    onState = s;
    return { send: (m: ClientMessage) => (open && sent.push(m), open), close() {} };
  });
  return { sent, connect, ev: (e: ServerEvent) => onEvent(e), state: (s: 'open' | 'closed') => onState(s), setOpen: (v: boolean) => (open = v) };
}

const anchor = { source: { kind: 'message' as const, id: 'm1' }, start: 0, end: 3, quote: 'abc', prefix: '', suffix: '' };
const draft = { anchor, text: 'note' };
const mk = (id: string, over: Partial<Comment> = {}): Comment => ({ id, anchor, text: id, status: 'pending', createdAt: 1, ...over });

beforeEach(() => onTestFinished(stubRoutes({ '/prompts': noPrompts }).restore));
beforeEach(() => localStorage.clear());

it('a set from the server replaces its part, under the queued changes; replay clears nothing', () => {
  const f = fake(false);
  const store = makeStore({ url: 'u', connect: f.connect });
  store.dispatch(addComment({ ...draft, id: 'd' }));
  const [c] = selectComments(store.getState());
  expect(c).toMatchObject({ text: 'note', status: 'pending' });
  expect(Number.isInteger(c!.createdAt)).toBe(true);
  f.ev({ kind: 'replay', events: [] });
  expect(selectComments(store.getState())).toHaveLength(1);
  f.ev({ kind: 'comments', items: [mk('s1', { status: 'sent', sentIn: 'u1' })] });
  expect(selectComments(store.getState()).map((c) => c.id)).toEqual(['s1', 'd']);
});

it('edit and remove', () => {
  const f = fake();
  const store = makeStore({ url: 'u', connect: f.connect });
  f.state('open');
  f.ev({ kind: 'comments', items: [mk('a'), mk('b')] });
  store.dispatch(editComment('a', 'new'));
  expect(selectComments(store.getState())[0]!.text).toBe('new');
  store.dispatch(removeComment('a'));
  expect(selectComments(store.getState()).map((c) => c.id)).toEqual(['b']);
  expect(f.sent.map((m) => (m.type === 'comment-op' ? m.ops[0]!.op : m.type))).toEqual(['edit', 'remove']);
});

it('selectSentFor groups by sentIn', () => {
  const f = fake();
  const store = makeStore({ url: 'u', connect: f.connect });
  f.ev({ kind: 'comments', items: [mk('a'), mk('b', { status: 'sent', sentIn: 'u1' }), mk('c', { status: 'sent', sentIn: 'u2' })] });
  expect(selectPending(store.getState()).map((c) => c.id)).toEqual(['a']);
  expect(selectSentFor(store.getState(), 'u1').map((c) => c.id)).toEqual(['b']);
  expect(selectSentFor(store.getState(), 'zz')).toEqual([]);
});

it('ui state: panel and card', () => {
  const f = fake();
  localStorage.removeItem('panel:comments');
  const store = makeStore({ url: 'u', connect: f.connect });
  expect(selectCommentsUi(store.getState())).toEqual({ panelOpen: true, card: null }); // open by default (R-M6-3)
  store.dispatch(setPanelOpen(false));
  expect(selectCommentsUi(store.getState()).panelOpen).toBe(false);
  store.dispatch(setPanelOpen(true));
  store.dispatch(openCommentCard({ id: 'a', x: 1, y: 2 }));
  expect(selectCommentsUi(store.getState())).toEqual({ panelOpen: true, card: { id: 'a', x: 1, y: 2 } });
  store.dispatch(closeCommentCard());
  expect(selectCommentsUi(store.getState()).card).toBeNull();
});

it('panelOpen initial reads localStorage', () => {
  localStorage.setItem('panel:comments', '1');
  const store = makeStore({ url: 'u', connect: fake().connect });
  expect(selectCommentsUi(store.getState()).panelOpen).toBe(true);
});

it('sendMessage carries commentIds only when non-empty, and does not mark sent locally', () => {
  const f = fake();
  const store = makeStore({ url: 'u', connect: f.connect });
  f.state('open');
  f.ev({ kind: 'comments', items: [mk('a')] });
  store.dispatch(sendMessage('hi', false));
  expect(f.sent[0]).not.toHaveProperty('commentIds');
  store.dispatch(sendMessage('hi', false, []));
  expect(f.sent[1]).not.toHaveProperty('commentIds');
  store.dispatch(sendMessage('hi', false, ['a']));
  expect(f.sent[2]).toMatchObject({ commentIds: ['a'] });
  expect(selectPending(store.getState())).toHaveLength(1);
});

it('selectors are referentially stable', () => {
  const f = fake();
  const store = makeStore({ url: 'u', connect: f.connect });
  f.ev({ kind: 'comments', items: [mk('a'), mk('b', { status: 'sent', sentIn: 'u1' })] });
  const s = store.getState();
  expect(selectPending(s)).toBe(selectPending(store.getState()));
  expect(selectSentFor(s, 'u1')).toBe(selectSentFor(store.getState(), 'u1'));
  expect(selectSentFor(s, 'none')).toBe(selectSentFor(s, 'other'));
});

it('add keeps a caller-given id (a media comment: its mark folder is named by it)', () => {
  const f = fake();
  const store = makeStore({ url: 'u', connect: f.connect });
  f.state('open');
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
  store.dispatch(addComment({ ...draft, id }));
  expect(selectComments(store.getState())[0]).toMatchObject({ id, status: 'pending', text: 'note' });
});

describe('comment ops', () => {
  const hello = (): ServerEvent => ({ kind: 'hello', protocol: PROTOCOL, capabilities: CLAUDE_CAPABILITIES });
  const set = (items: Comment[], ack?: string[]): ServerEvent => ({ kind: 'comments', items, rev: 1, ...(ack ? { ack } : {}) });
  const ops = (f: ReturnType<typeof fake>) => f.sent.filter((m): m is Extract<ClientMessage, { type: 'comment-op' }> => m.type === 'comment-op');
  function boot(initial: Comment[] = []) {
    const f = fake();
    const store = makeStore({ url: 'u', connect: f.connect });
    f.state('open');
    f.ev(set(initial)); // the set comes before hello
    f.ev(hello());
    return { f, store };
  }

  it('the set that came before hello is kept; a change goes as one op, shown before the server answers', () => {
    const { f, store } = boot([mk('a')]);
    expect(selectComments(store.getState()).map((c) => c.id)).toEqual(['a']);
    store.dispatch(addComment({ ...draft, id: 'b' }));
    expect(selectComments(store.getState()).map((c) => c.id)).toEqual(['a', 'b']);
    expect(ops(f)).toHaveLength(1);
    expect(ops(f)[0]).toMatchObject({ sessionId: null, ops: [{ op: 'add', comment: { id: 'b', text: 'note', status: 'pending' } }] });
  });

  it('issue 430: a cut comment that follows its clip goes as an edit with the new anchor; a sent one, or another kind, is left', () => {
    const src = { kind: 'file' as const, path: 'e.nbcut.json' };
    const cut = (time: number) => ({ kind: 'cut' as const, source: src, time, clip: { id: 'k', track: 'a1', src: 'v.wav', srcTime: 1 } });
    const { f, store } = boot([mk('a', { anchor: cut(1) }), mk('s', { anchor: cut(1), status: 'sent' }), mk('t')]);
    store.dispatch(moveCutComment('a', cut(5)));
    store.dispatch(moveCutComment('s', cut(5)));
    store.dispatch(moveCutComment('t', cut(5)));
    expect(selectComments(store.getState()).map((c) => c.anchor)).toEqual([cut(5), cut(1), anchor]);
    expect(ops(f)).toHaveLength(1);
    expect(ops(f)[0]).toMatchObject({ ops: [{ op: 'edit', comment: { id: 'a', anchor: cut(5), text: 'a' } }] });
  });

  it('every queued op goes at once, in order and once per socket; a message sent after them follows them on the wire', () => {
    const { f, store } = boot();
    store.dispatch(addComment({ ...draft, id: 'a' }));
    store.dispatch(addComment({ ...draft, id: 'b' }));
    expect(ops(f).map((o) => o.ops[0]).map((o) => (o!.op === 'add' ? o!.comment.id : ''))).toEqual(['a', 'b']);
    f.ev(set([mk('a')], [ops(f)[0]!.opId]));
    expect(ops(f)).toHaveLength(2);
    expect(selectComments(store.getState()).map((c) => c.id)).toEqual(['a', 'b']);
    store.dispatch(sendMessage('go', false, ['a', 'b']));
    expect(f.sent.map((m) => m.type)).toEqual(['comment-op', 'comment-op', 'send']);
  });

  it('issue 259: a set from the server that lacks a queued comment does not hide it, and a deleted one does not come back', () => {
    const { f, store } = boot([mk('old')]);
    f.setOpen(false);
    f.state('closed');
    store.dispatch(addComment({ ...draft, id: 'new' }));
    store.dispatch(removeComment('old'));
    // back online: the server's set still has `old` and not `new`
    f.setOpen(true);
    f.state('open');
    f.ev(set([mk('old')]));
    f.ev(hello());
    expect(selectComments(store.getState()).map((c) => c.id)).toEqual(['new']);
    expect(ops(f).map((o) => o.ops[0]!.op)).toEqual(['add', 'remove']);
    // the server's answer to the add alone: the remove is still queued, so `old` stays hidden
    f.ev(set([mk('old'), mk('new', { text: 'note' })], [ops(f)[0]!.opId]));
    expect(selectComments(store.getState()).map((c) => c.id)).toEqual(['new']);
    expect(ops(f)).toHaveLength(2);
  });

  it('an op on the wire when the socket drops is sent again at the next hello', () => {
    const { f, store } = boot();
    store.dispatch(addComment({ ...draft, id: 'a' }));
    const first = ops(f)[0]!.opId;
    f.state('closed');
    f.state('open');
    f.ev(hello());
    expect(ops(f).map((o) => o.opId)).toEqual([first, first]);
  });

  it('edit sends the comment as edited; a refusal by another window drops the change and says so', async () => {
    const { toast: spy } = await import('../../core/shell/toast.ts').then((m) => ({ toast: vi.spyOn(m, 'toast') }));
    const { f, store } = boot([mk('a', { label: 'fire' })]);
    store.dispatch(editComment('a', 'better'));
    expect(ops(f)[0]!.ops[0]).toEqual({ op: 'edit', comment: { ...mk('a', { label: 'fire' }), text: 'better' } });
    expect(selectComments(store.getState())[0]!.text).toBe('better');
    f.ev({ kind: 'comment-refused', opId: ops(f)[0]!.opId, reason: 'gone', id: 'a' });
    expect(selectComments(store.getState())[0]!.text).toBe('a');
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('a failed store keeps the change queued and sends it again at the next hello, not at once', () => {
    const { f, store } = boot();
    store.dispatch(addComment({ ...draft, id: 'a' }));
    const id = ops(f)[0]!.opId;
    f.ev({ kind: 'comment-refused', opId: id, reason: 'failed' });
    expect(selectComments(store.getState()).map((c) => c.id)).toEqual(['a']);
    expect(ops(f).map((o) => o.opId)).toEqual([id]);
    f.setOpen(false);
    f.state('closed');
    f.setOpen(true);
    f.state('open');
    f.ev(hello());
    expect(ops(f).map((o) => o.opId)).toEqual([id, id]);
  });

  it('an op of another session is not shown here; its comment-ack takes it off the queue', () => {
    const { f, store } = boot();
    f.ev({ kind: 'session', id: 's1', root: '/p', title: null, model: null });
    f.setOpen(false);
    f.state('closed');
    store.dispatch(addComment({ ...draft, id: 'a' }));
    f.setOpen(true);
    f.state('open');
    f.ev({ kind: 'session', id: 's2', root: '/p', title: null, model: null });
    f.ev(set([]));
    f.ev(hello());
    expect(selectComments(store.getState())).toEqual([]);
    expect(ops(f)[0]).toMatchObject({ sessionId: 's1' });
    f.ev({ kind: 'comment-ack', opId: ops(f)[0]!.opId });
    store.dispatch(removeComment('zzz'));
    expect(ops(f)).toHaveLength(2);
  });
});
