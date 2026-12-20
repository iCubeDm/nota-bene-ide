import { useEffect, useState } from 'react';
import { connection, routes, useT, useAppDispatch, useAppSelector, restartAgent, send } from '@/sdk';
import { SignInFlow } from '@/sdk/ui';

/** Authentication stays in the agent's own process. No credential values reach this page; a sign-in code passes through. */
export function AgentAccount() {
  const codex = useAppSelector((s) => s.controls.capabilities?.provider === 'codex');
  const signIn = useAppSelector((s) => s.controls.signIn);
  if (signIn) return <SignIn />;
  return codex ? <CodexAccount /> : null;
}

/** The agent's login is gone: it signs in again where it runs. */
function SignIn() {
  const t = useT();
  const post = async (body?: { code: string }): Promise<{ url: string }> => {
    const r = await send(routes.agentAccount(), body);
    const value = await r.json();
    if (!r.ok) throw new Error(value.error);
    return value;
  };
  return <span title={t('agentSignInTip')}>
    <SignInFlow label={t('agentSignInClaude')} start={() => post()} code={async (code) => { await post({ code }); }} />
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
