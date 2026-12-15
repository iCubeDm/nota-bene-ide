import { useEffect, useState } from 'react';
import { connection, routes, useT, useAppDispatch, useAppSelector, restartAgent, send } from '@/sdk';

/** Authentication stays in the agent's own process. No credential values reach this page; a sign-in code passes through. */
export function AgentAccount() {
  const codex = useAppSelector((s) => s.controls.capabilities?.provider === 'codex');
  const signIn = useAppSelector((s) => s.controls.signIn);
  if (signIn) return <SignIn />;
  return codex ? <CodexAccount /> : null;
}

/** Issue 769: the agent's login is gone. Its link signs in on this computer by itself, or anywhere with the code its page shows. */
function SignIn() {
  const [url, setUrl] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const t = useT();
  const post = async (body?: { code: string }) => {
    setError('');
    try {
      const r = await send(routes.agentAccount(), body);
      const value = await r.json();
      if (!r.ok) throw new Error(value.error);
      if (value.url) setUrl(value.url);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  return <span className="inline-flex items-center gap-2 text-xs" title={t('agentSignInTip')}>
    {url ? <>
      <a href={url} target="_blank" rel="noreferrer" className="underline">claude.ai ↗</a>
      <form className="inline-flex items-center gap-1" onSubmit={(e) => { e.preventDefault(); if (code.trim()) void post({ code: code.trim() }); }}>
        <input value={code} onChange={(e) => setCode(e.target.value)} placeholder={t('agentSignInCode')} aria-label={t('agentSignInCode')}
          autoComplete="off" spellCheck={false} className="w-40 rounded border border-border bg-background px-1" />
        <button type="submit" disabled={!code.trim()}>{t('agentSignInSend')}</button>
      </form>
    </> : <button onClick={() => void post()}>{t('agentSignInClaude')}</button>}
    {error && <span className="text-destructive">{error}</span>}
  </span>;
}

function CodexAccount() {
  const [missing, setMissing] = useState(false);
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const t = useT(); const d = useAppDispatch();
  useEffect(() => {
    let live = true;
    void connection.fetch(routes.agentAccount()).then((r) => r.json()).then((r) => { if (live) { setMissing(!r.signedIn); setError(r.error ?? ''); } }).catch((e) => { if (live) { setMissing(true); setError(String(e)); } });
    return () => { live = false; };
  }, []);
  if (!missing) return null;
  const login = async () => {
    try { const r = await send(routes.agentAccount()); const value = await r.json(); if (!r.ok) throw new Error(value.error); setUrl(value.url); }
    catch (e) { setError(String(e)); }
  };
  return <span className="inline-flex items-center gap-2 text-xs" title={error}>
    <button onClick={() => void login()}>{t('agentSignIn')}</button>
    {url && <a href={url} target="_blank" rel="noreferrer" className="underline">ChatGPT ↗</a>}
    <button onClick={() => {
      void connection.fetch(routes.agentAccount()).then((r) => r.json()).then((r) => { setMissing(!r.signedIn); if (r.signedIn) d(restartAgent()); }).catch((e) => setError(String(e)));
    }}>{t('agentRetry')}</button>
  </span>;
}
