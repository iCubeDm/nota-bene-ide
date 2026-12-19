import { expect, it } from 'vitest';
import { CLAUDE_CAPABILITIES, PROTOCOL, type ClientMessage } from '@nota-bene/shared';
import { setLang } from '@/core/i18n/index.ts';
import { serverEvent } from '@/core/store/store.ts';
import { makeStore } from '@/core/testing';
import { sendVoice } from './send.ts';

const voice = { id: 'a'.repeat(64), ms: 3000, wave: [1, 2, 3] };

function setup(dictationLang?: string) {
  setLang('ru');
  const sent: ClientMessage[] = [];
  const store = makeStore({ url: 'ws://x', connect: ((_u: unknown, _e: unknown, onState: (s: 'open') => void) => (onState('open'), { send: (m: ClientMessage) => (sent.push(m), true), close() {} })) as never });
  store.dispatch(serverEvent({ kind: 'hello', protocol: PROTOCOL, capabilities: CLAUDE_CAPABILITIES, ...(dictationLang ? { dictationLang } : {}) }));
  store.dispatch(sendVoice(voice, { id: 'm1' }));
  return sent[0] as Extract<ClientMessage, { type: 'send' }>;
}

it('Auto (nothing chosen, or auto): detects, the UI language is the hint', () => {
  expect(setup()).toMatchObject({ lang: 'ru', detect: true });
  expect(setup('auto')).toMatchObject({ lang: 'ru', detect: true });
});

it('a pinned language is sent as lang, without detect', () => {
  const m = setup('de');
  expect(m.lang).toBe('de');
  expect(m.detect).toBeUndefined();
});
