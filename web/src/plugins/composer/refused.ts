import type { Middleware } from '@reduxjs/toolkit';
import { t, toast, serverEvent } from '@/sdk';
import { flushDraft, setDraft } from './slice.ts';
import type { ShellDraft } from './slice.ts';

// RootState is derived from this middleware's store: naming it here would make the type circular
type Slice = { composer: { draft: string; shellUnconfirmed: ShellDraft | null } };

/**
 * The server did not take a `! cmd` (`shell-refused`, only to the asking socket, never stored). Put the draft back unless
 * the user has already typed something new (then the toast carries the refused command, so nothing is lost silently). A
 * refused message is given back by its send (`send.ts`). A middleware: it must read `composer.shellUnconfirmed` before
 * the reducer drops it.
 * (`serverEvent` is read only when an action arrives: this file may load inside the store's import cycle.)
 */
export const refusedMiddleware: Middleware = (api) => (next) => (action) => {
  const shell = serverEvent.match(action) && action.payload.kind === 'shell-refused' ? action.payload : undefined;
  const last = shell && (api.getState() as Slice).composer.shellUnconfirmed;
  const result = next(action);
  if (!shell || !last || last.id !== shell.id) return result;
  const why = t(shell.reason === 'running' ? 'shellBusy' : 'shellSwitching');
  if (!(api.getState() as Slice).composer.draft.trim()) {
    api.dispatch(setDraft(last.draft));
    api.dispatch(flushDraft()); // back on every client of the window
    toast(why, '');
  } else toast(why, last.draft.length > 200 ? `${last.draft.slice(0, 199)}…` : last.draft);
  return result;
};
