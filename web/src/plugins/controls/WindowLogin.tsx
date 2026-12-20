import { useEffect, useMemo, useState } from 'react';
import { readingAt, type LoginRow } from '@nota-bene/shared';
import { defineResource, percent, routes, send, t, toast, useAppSelector, useResource, useT, selectBusy, selectCapabilities, selectSwitching } from '@/sdk';
import { AgentIcon, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from '@/sdk/ui';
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
async function reason(r: Response): Promise<string> {
  const text = await r.text().catch(() => '');
  try {
    const j = JSON.parse(text) as { error?: string; where?: string };
    return j.where === 'busy' ? t('vcsSwitchBusy') : j.error || t('serverLogDetail');
  } catch { return text || String(r.status); }
}

const reading = (usage: LoginRow['usage']) => {
  const u = usage ? readingAt(usage, Date.now()) : {};
  return [u.week != null && `${t('week')} ${percent(u.week / 100)}`, u.h5 != null && `${t('h5')} ${percent(u.h5 / 100)}`].filter(Boolean).join(' · ');
};

/**
 * This window's Claude login, rows of the profile chip's menu: the login with its org, plan and readings, the others to
 * switch to (the folder goes to the pick, its agent restarting on the same session), and + Add login. Nothing in a window
 * of another agent.
 */
export function WindowLogin() {
  const t = useT();
  const caps = useAppSelector(selectCapabilities);
  const claude = caps?.provider === 'claude';
  const [posting, setPosting] = useState(false);
  const signIn = useAppSelector((s) => s.controls.signIn);
  const switching = useAppSelector(selectSwitching);
  const busy = useAppSelector(selectBusy); // a switch restarts the agent: never mid-turn
  // a restart brings new capabilities, a finished sign-in a new login: either reads the list again
  const changed = useMemo(() => ({ caps, signIn }), [caps, signIn]);
  const { data, refresh } = useResource(loginsResource, claude ? undefined : null, { refreshOn: changed });
  // mounted as the menu opens: what it shows is read now
  useEffect(() => { if (claude) refresh(); }, [claude, refresh]);
  const current = data?.logins.find((l) => l.id === data.current);
  if (!claude || !data || !current) return null;
  // a login signed out in Settings is no choice until a sign-in names it again
  const choices = data.logins.filter((l) => !l.signedOut || l.id === data.current);
  const post = async (body: { login: string } | { add: true }) => {
    setPosting(true);
    try {
      const r = await send(routes.agentLogins(), body);
      if (!r.ok) toast(t('switchFail'), await reason(r));
    } catch (e) { toast(t('switchFail'), e instanceof Error ? e.message : String(e)); }
    setPosting(false);
    refresh();
  };
  const detail = [current.org, current.plan, reading(current.usage)].filter(Boolean).join(' · ');
  const head = (
    <>
      <AgentIcon provider="claude" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{loginName(current, 'claude')}</span>
        {detail && <span className="truncate text-[0.6875rem] text-muted-foreground">{detail}</span>}
      </span>
    </>
  );
  const held = switching || posting;
  // one login: an item all the same, so the menu's keys and a screen reader reach it; it does nothing
  const only = <DropdownMenuItem onSelect={(e) => e.preventDefault()}>{head}</DropdownMenuItem>;
  return (
    <>
      {choices.length > 1 ? (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={held}>{head}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            {/* the current one too: it ends a pending + Add login */}
            <DropdownMenuRadioGroup value={data.current}>
              {choices.map((l) => (
                <DropdownMenuRadioItem key={l.id} value={l.id} disabled={busy} onSelect={() => void post({ login: l.id })}>
                  {loginName(l, 'claude')}
                  {reading(l.usage) && <> <span className="ml-auto pl-3 font-mono text-muted-foreground">{reading(l.usage)}</span></>}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      ) : only}
      <DropdownMenuItem disabled={held} onSelect={() => void post({ add: true })}>{t('loginAdd')}</DropdownMenuItem>
    </>
  );
}
