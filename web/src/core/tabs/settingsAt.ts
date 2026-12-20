import { useSyncExternalStore } from 'react';
import type { AppThunk } from '../store/store.ts';
import { openView } from './slice.ts';

// the section asked for, until the Settings tab has scrolled to it: no redux state, as nothing else renders from it
let pending: string | null = null;
const subs = new Set<() => void>();
const set = (section: string | null) => { pending = section; for (const f of subs) f(); };
const subscribe = (f: () => void) => { subs.add(f); return () => void subs.delete(f); };

/** Opens the Settings tab scrolled to section `section` (its element is `settings-<section>`), also when it is open already. */
export const openSettingsAt = (section: string): AppThunk => (dispatch) => {
  set(section);
  dispatch(openView('settings'));
};

/** The section waiting to be scrolled to, for the Settings tab, which calls `done` once it has. */
export function useSettingsAt(): { section: string | null; done: () => void } {
  return { section: useSyncExternalStore(subscribe, () => pending), done: () => set(null) };
}
