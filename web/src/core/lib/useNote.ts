import { useCallback, useEffect, useRef, useState } from 'react';
import type { t as tNow } from '../i18n/index.ts';

/** Why a control refused (the picker's switch, the Clear button), as the i18n key of its reason. */
export const REFUSED: Record<'busy' | 'switching' | 'offline', Parameters<typeof tNow>[0]> = { busy: 'working', switching: 'switching', offline: 'offline' };

/** A short note that clears itself after `ms` (or the `ms` of one show): the inline feedback of a refused control. */
export function useNote(ms = 4000): [string, (text: string, ms?: number) => void] {
  const [note, setNote] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const show = useCallback((text: string, after = ms) => {
    setNote(text);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setNote(''), after);
  }, [ms]);
  return [note, show];
}
