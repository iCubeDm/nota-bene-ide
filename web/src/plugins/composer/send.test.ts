import { beforeEach, expect, it } from 'vitest';
import type { ClientMessage, ServerEvent } from '@nota-bene/shared';
import { setLang } from '@/core/i18n/index.ts';
import { getToasts, resetToasts } from '@/core/shell/toast.ts';
import { addImage, selectImages } from '@/core/store/message.ts';
import { serverEvent } from '@/core/store/store.ts';
import { makeStore } from '@/core/testing';
import { chat } from '@/sdk';
import { selectDraft, setDraft } from './slice.ts';

const IMG = { id: 'a'.repeat(64) + '.png', mediaType: 'image/png' as const };
const WHY = 'Not sent: a session switch is in progress';

beforeEach(() => { setLang('en'); resetToasts(); });

function setup() {
  const sent: ClientMessage[] = [];
  const store = makeStore({ url: 'ws://x', connect: ((_u: unknown, _e: unknown, onState: (s: 'open') => void) => (onState('open'), { send: (m: ClientMessage) => (sent.push(m), true), close() {} })) as never });
  const feed = (ev: ServerEvent) => void store.dispatch(serverEvent(ev));
  /** Types `text` (with `images`) and sends it; the message's id. */
  const say = (text: string, images = 0): string => {
    store.dispatch(setDraft(text));
    for (let i = 0; i < images; i++) store.dispatch(addImage(IMG));
    expect(store.dispatch(chat.send(''))).toBe('sent');
    return (sent.filter((m) => m.type === 'send').at(-1) as { id: string }).id;
  };
  return { store, feed, say };
}

it('a refused send gives the text and the images back into the empty field', () => {
  const { store, feed, say } = setup();
  const id = say('please', 1);
  expect(selectDraft(store.getState())).toBe('');
  expect(selectImages(store.getState())).toEqual([]);
  feed({ kind: 'send-refused', id, reason: 'switching' });
  expect(selectDraft(store.getState())).toBe('please');
  expect(selectImages(store.getState())).toEqual([IMG]);
  expect(getToasts().map((x) => x.title)).toEqual([WHY]);
});

it('two sends still unanswered, both refused: the first comes back into the field, the second in its toast', () => {
  const { store, feed, say } = setup();
  const first = say('first'), second = say('second');
  feed({ kind: 'send-refused', id: first, reason: 'switching' });
  expect(selectDraft(store.getState())).toBe('first');
  feed({ kind: 'send-refused', id: second, reason: 'switching' });
  expect(selectDraft(store.getState())).toBe('first');
  expect(getToasts().map((x) => x.msg)).toEqual(['', 'second']);
});

it('a send that did not go (offline) leaves the draft where it is, with no refusal told', () => {
  const sent: ClientMessage[] = [];
  const store = makeStore({ url: 'ws://x', connect: (() => ({ send: (m: ClientMessage) => (sent.push(m), true), close() {} })) as never });
  store.dispatch(setDraft('kept'));
  expect(store.dispatch(chat.send(''))).toBe('offline');
  expect(selectDraft(store.getState())).toBe('kept');
  expect(getToasts()).toEqual([]);
  expect(sent.filter((m) => m.type === 'send')).toEqual([]);
});
