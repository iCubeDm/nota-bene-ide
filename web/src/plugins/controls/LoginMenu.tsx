import { useMemo, useState } from 'react';
import { readingAt, type LoginRow } from '@nota-bene/shared';
import { defineResource, percent, routes, send, t, toast, useAppSelector, useResource, useT, selectBusy, selectCapabilities, selectSwitching } from '@/sdk';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/sdk/ui';
import { loginName } from './limitAsk.ts';

type Logins = { current: string; logins: LoginRow[] };
const loginsResource = defineResource<void, Logins>({
  key: () => '',
  route: routes.agentLogins,
  parse: (text) => {
    const j = JSON.parse(text) as Partial<Logins>;
    if (typeof j?.current !== 'string' || !Array.isArray(j.logins)) throw new Error('bad /agent-logins answer');
    return j as Logins;
  },
});

/** A refused switch's reason in the page's language where the server names it (`where`), else its `{ error }` or text. */
async function reason(r: Response, provider: string | undefined): Promise<string> {
  const text = await r.text().catch(() => '');
  try {
    const j = JSON.parse(text) as { error?: string; where?: string };
    if (j.where === 'busy') return provider === 'codex' ? t('codexBusy') : t('vcsSwitchBusy');
    return j.where === 'codex-keyring' ? t('codexKeyring') : j.where === 'codex-signed-out' ? t('codexSignedOut') : j.error || t('serverLogDetail');
  } catch { return text || String(r.status); }
}

/**
 * The login this window runs on, beside the meters. Claude: a pick switches the folder to it and restarts the agent on the
 * same session. Codex: a pick puts every Codex agent of the profile on that ChatGPT account, this window's socket dropping
 * while they restart; ChatGPT accounts are added in Settings.
 */
export function LoginMenu() {
  const t = useT();
  const caps = useAppSelector(selectCapabilities);
  const provider = caps?.provider;
  const [posting, setPosting] = useState(false);
  const signIn = useAppSelector((s) => s.controls.signIn);
  const switching = useAppSelector(selectSwitching);
  const busy = useAppSelector(selectBusy); // a switch restarts the agent: never mid-turn
  // a restart brings new capabilities, a finished sign-in a new login: either reads the list again
  const changed = useMemo(() => ({ caps, signIn }), [caps, signIn]);
  const { data, refresh } = useResource(loginsResource, provider === 'claude' || provider === 'codex' ? undefined : null, { refreshOn: changed });
  // a login signed out in Settings is no choice until a sign-in names it again
  const choices = data?.logins.filter((l) => !l.signedOut || l.id === data.current) ?? [];
  if (!data || choices.length < 2) return null;
  const post = async (body: { login: string } | { add: true }) => {
    setPosting(true);
    try {
      const r = await send(routes.agentLogins(), body);
      if (!r.ok) toast(t('switchFail'), await reason(r, provider));
    } catch (e) { toast(t('switchFail'), e instanceof Error ? e.message : String(e)); }
    setPosting(false);
    refresh();
  };
  const reading = (usage: LoginRow['usage']) => {
    const u = usage ? readingAt(usage, Date.now()) : {};
    return [u.week != null && `${t('week')} ${percent(u.week / 100)}`, u.h5 != null && `${t('h5')} ${percent(u.h5 / 100)}`].filter(Boolean).join(' · ');
  };
  const current = data.logins.find((l) => l.id === data.current);
  return (
    <DropdownMenu onOpenChange={(open) => { if (open) refresh(); }}>
      <DropdownMenuTrigger asChild>
        <button type="button" disabled={switching || posting} className="inline-flex cursor-pointer items-center gap-1 text-[0.6875rem] text-meter-fg hover:text-foreground disabled:cursor-default disabled:opacity-50">
          {loginName(current, provider)} ▴
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top">
        {/* the current one too: it ends a pending + Add login */}
        <DropdownMenuRadioGroup value={data.current}>
          {choices.map((l) => (
            <DropdownMenuRadioItem key={l.id} value={l.id} disabled={busy} onSelect={() => void post({ login: l.id })}>
              {loginName(l, provider)}
              {reading(l.usage) && <> <span className="ml-auto pl-3 font-mono text-muted-foreground">{reading(l.usage)}</span></>}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {provider === 'claude' && <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => void post({ add: true })}>{t('loginAdd')}</DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
