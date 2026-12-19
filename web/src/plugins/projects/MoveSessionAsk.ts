// The `/nb` question's words (issue 776): the server asks (toolName `nb_move_session`) when `/nb` opens a conversation of
// another profile; Allow moves or copies it over, Deny starts a new one. The feed's permission card carries the rest.
import { t, type AskView } from '@/sdk';
import type { ProfileTag } from './api.ts';

const nameOf = (v: unknown): string => (v as Partial<ProfileTag> | undefined)?.name ?? '';

export const moveSessionAsk: AskView = {
  toolName: 'nb_move_session',
  view: (input) => ({
    title: t('profAskFrom', nameOf(input.from)),
    allow: t(input.fork ? 'profAskCopy' : 'profMoveTo', nameOf(input.to)),
    deny: t('profAskNew'),
  }),
};
