import { useEffect, useRef, useState } from 'react';
import { useT } from '@/core/i18n/index.ts';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui/dropdown-menu.tsx';

const hostOf = (url: string): string => { try { return new URL(url).host; } catch { return url; } };
const loopback = (url: string): boolean => { try { return /^(localhost|127\.[\d.]+|\[::1\]|0\.0\.0\.0)$/.test(new URL(url).hostname); } catch { return false; } };
/** how often the caller reads its list while a link is out: a sign-in its page finished shows without a focus */
const POLL_MS = 2000;
/** What a start answers: the link (null: signed in without one); `page`: the provider's page when the link only leads
 *  there, which the code comes from; `instructions`: what to do there, in the agent's words. */
export type SignInLink = { url: string | null; page?: string; instructions?: string };

/**
 * A sign-in: `label` starts it (with `choices`, the one picked from its menu), then the link (it signs in on this computer
 * by itself) and, with `code`, the field for the code its page shows elsewhere. A refusal is shown as the caller's error
 * says it; once the code is taken, or `done` (signed in by the link's page), or with no link to follow, it starts over.
 * `poll` runs while the link is out, for the caller to read whether its page finished. `auto`: it starts at once and
 * offers nothing to start it again; the caller ends it.
 */
export function SignInFlow({ label, start, code, done = false, choices, poll, auto = false }: {
  label: string; start: (choice?: string) => Promise<SignInLink>; code?: (c: string) => Promise<void>; done?: boolean;
  choices?: { id: string; name: string }[]; poll?: () => void; auto?: boolean;
}) {
  const t = useT();
  const [link, setLink] = useState<SignInLink | null>(null);
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const url = link?.url ?? '';
  useEffect(() => { if (done) { setLink(null); setValue(''); } }, [done]);
  useEffect(() => {
    if (!url || !poll) return;
    const timer = setInterval(poll, POLL_MS);
    return () => clearInterval(timer);
  }, [url, poll]);
  const from = link?.page ?? url;
  const hint = loopback(from) ? t('signInCodeAny') : t('signInCode', hostOf(from));
  const run = async (step: () => Promise<void>) => {
    setError('');
    try { await step(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  const send = (c: string) => run(async () => { await code!(c); setLink(null); setValue(''); });
  const go = (choice?: string) => run(async () => setLink(await start(choice)));
  // once per mount: StrictMode runs an effect twice, and a second start would replace the first sign-in
  const started = useRef(false);
  useEffect(() => {
    if (!auto || started.current) return;
    started.current = true;
    void go();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return <span className="inline-flex flex-wrap items-center gap-2 text-xs">
    {url ? <>
      <a href={url} target="_blank" rel="noreferrer" className="underline">{hostOf(url)} ↗</a>
      {link?.instructions && <span>{link.instructions}</span>}
      {code && <form className="inline-flex items-center gap-1" onSubmit={(e) => { e.preventDefault(); if (value.trim()) void send(value.trim()); }}>
        <input value={value} onChange={(e) => setValue(e.target.value)} placeholder={hint} aria-label={hint}
          autoComplete="off" spellCheck={false} className="w-40 rounded border border-border bg-background px-1" />
        <button type="submit" disabled={!value.trim()}>{t('agentSignInSend')}</button>
      </form>}
    </> : auto ? null : choices ? (
      <DropdownMenu>
        <DropdownMenuTrigger asChild><button type="button">{label}</button></DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          {choices.map((c) => <DropdownMenuItem key={c.id} onSelect={() => void go(c.id)}>{c.name}</DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenu>
    ) : <button type="button" onClick={() => void go()}>{label}</button>}
    {error && <span className="text-destructive">{error}</span>}
  </span>;
}
