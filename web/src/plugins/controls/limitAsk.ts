// The limit card's words: the server asks (toolName `nb_limit`) when a turn hits the plan's limit; Allow continues on the
// next login of the profile with room left, or adds one when none has; Deny waits for the reset.
import type { LoginRow } from '@nota-bene/shared';
import { getLang, t, type AskView } from '@/sdk';

/** A login as the person reads it: its account, or Claude before one is known. */
export const loginName = (v: unknown): string => (v as Partial<LoginRow> | null | undefined)?.name || t('loginDefault');

export const limitAsk: AskView = {
  toolName: 'nb_limit',
  view: (input) => {
    const name = loginName(input.login);
    const until = typeof input.resetsAt === 'number'
      ? new Date(input.resetsAt).toLocaleString(getLang(), { weekday: 'short', hour: '2-digit', minute: '2-digit' })
      : null;
    return {
      title: until ? t('limitReached', name, until) : t('limitReachedNoTime', name),
      allow: input.next ? t('limitContinue', loginName(input.next)) : t('loginAdd'),
      deny: t('limitWait'),
    };
  },
};
