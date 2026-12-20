import { useEffect, useState } from 'react';
import { useT } from '@/core/i18n/index.ts';

const hostOf = (url: string): string => { try { return new URL(url).host; } catch { return url; } };

/**
 * A sign-in: `label` starts it, then the link (it signs in on this computer by itself) and, with `code`, the field for the
 * code its page shows elsewhere. A refusal is shown as the caller's error says it; once the code is taken, or `done`
 * (signed in by the link's page), it starts over.
 */
export function SignInFlow({ label, start, code, done = false }: { label: string; start: () => Promise<{ url: string }>; code?: (c: string) => Promise<void>; done?: boolean }) {
  const t = useT();
  const [url, setUrl] = useState('');
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  useEffect(() => { if (done) { setUrl(''); setValue(''); } }, [done]);
  const run = async (step: () => Promise<void>) => {
    setError('');
    try { await step(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  const send = (c: string) => run(async () => { await code!(c); setUrl(''); setValue(''); });
  return <span className="inline-flex flex-wrap items-center gap-2 text-xs">
    {url ? <>
      <a href={url} target="_blank" rel="noreferrer" className="underline">{hostOf(url)} ↗</a>
      {code && <form className="inline-flex items-center gap-1" onSubmit={(e) => { e.preventDefault(); if (value.trim()) void send(value.trim()); }}>
        <input value={value} onChange={(e) => setValue(e.target.value)} placeholder={t('agentSignInCode')} aria-label={t('agentSignInCode')}
          autoComplete="off" spellCheck={false} className="w-40 rounded border border-border bg-background px-1" />
        <button type="submit" disabled={!value.trim()}>{t('agentSignInSend')}</button>
      </form>}
    </> : <button type="button" onClick={() => void run(async () => setUrl((await start()).url))}>{label}</button>}
    {error && <span className="text-destructive">{error}</span>}
  </span>;
}
