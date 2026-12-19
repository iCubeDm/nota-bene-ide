import { type Voice } from '@nota-bene/shared';
import { chat, selectConn, refusedWhy, t, toast, type AppThunk, type SendPart, dictationAsk, selectFeature } from '@/sdk';

/**
 * Sends an uploaded recording as a message of its own: no text, no images. While the agent works it waits its
 * turn, as a typed message does; `force` (only meant while busy, as `sendMessage`'s) interrupts the agent instead.
 * The draft and the composer's images stay where they are. `rides`: the pending comments go with it (protocol 16; the
 * phone does the same); without it (a retry from a bubble) the recording goes alone.
 * False when nothing was sent (offline, mid-switch).
 */
export const sendVoice = (voice: Voice, { id = crypto.randomUUID(), force = false, rides = false }: { id?: string; force?: boolean; rides?: boolean } = {}): AppThunk<boolean> => (d, getState) => {
  const st = getState();
  if (selectConn(st) !== 'open' || st.controls.switching) return false;
  const parts = rides && selectFeature(st, 'voiceComments') ? ['comments', 'voice'] : ['voice'];
  return d(chat.send('', { force, parts, voice: { voice, ask: dictationAsk(st) }, id })) === 'sent';
};

const refusedListeners = new Set<(v: Voice) => void>();
/** The composer listens: a refused voice send goes back to its preview. */
export const onVoiceRefused = (fn: (v: Voice) => void): (() => void) => (refusedListeners.add(fn), () => void refusedListeners.delete(fn));

/**
 * A recording's part of its send: it adds nothing to the text. A voice message has no draft: a refusal is told and the
 * recording comes back in the composer's preview (Send again).
 */
export const voicePart: SendPart = {
  id: 'voice',
  order: 40,
  take: (_s, _d, { voice }) => voice ? {
    compose: () => ({}),
    released: (refused) => {
      if (!refused) return;
      toast(t('voiceRefused', refusedWhy(refused)), '');
      for (const fn of refusedListeners) fn(voice.voice);
    },
  } : null,
};
