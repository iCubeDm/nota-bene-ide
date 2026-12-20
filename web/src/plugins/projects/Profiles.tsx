// Settings → Profiles and accounts: the profiles in a list, and the one picked (its mark, name, folder count, ✎ and delete),
// its accounts in a group per agent with their state and actions, one + Add account, New profile, and the dialogs. Every
// change reads the list again, so the chip, the menus and the Open folder field follow without a reload.
import { useEffect, useRef, useState } from 'react';
import { hasRoom, PALETTE, readingAt, type LoginRow, type LoginUsage, type OmpAccount } from '@nota-bene/shared';
import { getLang, isLocalPage, percent, repository, selectTabs, settingsProfilePicked, shortHome, t, toast, useAppDispatch, useAppSelector, useResource, useT } from '@/sdk';
import { AgentIcon, Button, ConfirmDialog, Dialog, DialogContent, DialogTitle, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, ProfileMark, SignInFlow, Svg } from '@/sdk/ui';
import { addCodex, addLogin, cancelSignIn, deleteProfile, loginCode, nav, ompCode, ompLogin, ompLogout, ompResource, pickCodex, profilesResource, projectsResource, PROVIDER_LABEL, reasonText, removeCodex, removeLogin, saveProfile, setProfileIcon, useProfiles, windowProfileResource, type Profile, type Provider } from './api.ts';
import { folderOf } from './Tile.tsx';

const MAIN = 'main';
const CHATGPT = 'ChatGPT';
const tagOf = (p: Profile) => ({ ...p, icon: p.icon ?? null });
const reload = () => repository.load(profilesResource, undefined);
const field = 'rounded-md border border-border bg-muted px-2 py-1.5 text-[0.8125rem] text-foreground';

/** Why a delete was refused, in words: a busy agent, a conversation already in main, Codex ones that cannot move. */
function deleteWhy(why: string): string {
  if (why === 'busy') return t('profBusy');
  let j: { kept?: unknown; codexKept?: unknown } = {};
  try { j = JSON.parse(why) as typeof j; } catch { /* not JSON: shown as it is */ }
  return Array.isArray(j.kept) ? t('profKept') : typeof j.codexKept === 'number' ? t('profCodexDelete') : t('profDeleteFailed', reasonText(why));
}

/** A new profile, or `profile`'s name, picture and colour. The picture and a copy of main's settings go with the save. */
function ProfileDialog({ profile, main, taken, onClose, onMade }: { profile?: Profile; main: string; taken: string[]; onClose: () => void; onMade?: (id: string) => void }) {
  const t = useT();
  const [name, setName] = useState(profile?.name ?? '');
  const [colour, setColour] = useState(profile?.colour ?? PALETTE.find((c) => !taken.includes(c)) ?? PALETTE[0]!);
  const [copy, setCopy] = useState(false);
  // undefined: as it is; a file: to be set; null: to be taken away
  const [icon, setIcon] = useState<File | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pick = useRef<HTMLInputElement>(null);
  const trimmed = name.trim();
  const shown = icon === undefined ? profile?.icon ?? null : null;
  const [preview, setPreview] = useState<string>();
  useEffect(() => {
    if (!icon) return setPreview(undefined);
    const url = URL.createObjectURL(icon);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [icon]);
  const submit = async () => {
    if (!trimmed || busy) return;
    setBusy(true);
    const saved = await saveProfile({ ...(profile ? { id: profile.id } : {}), name: trimmed, colour, ...(!profile && copy ? { copyMain: true } : {}) });
    if (typeof saved === 'string') {
      setError(saved === 'name taken' ? t('profNameTaken') : reasonText(saved));
      return setBusy(false);
    }
    if (saved.skipped?.length) toast(t('profNotCopied'), saved.skipped.map(shortHome).join('\n'));
    if (icon !== undefined && await setProfileIcon(saved.id, icon)) toast(t('profIconFailed'), trimmed);
    await reload();
    if (!profile) onMade?.(saved.id);
    onClose();
  };
  const swatch = 'size-[18px] cursor-pointer rounded-[5px] outline-offset-1 aria-checked:outline-2 aria-checked:outline-foreground';
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) onClose(); }}>
      <DialogContent className="flex w-[420px] max-w-[94vw] flex-col gap-3">
        <DialogTitle>{profile ? t('profEdit') : t('profNew')}</DialogTitle>
        {profile?.folder && <div className="-mt-1 font-mono text-[0.6875rem] break-all text-muted-foreground">{profile.folder}</div>}
        <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <label className="flex flex-col gap-1 text-[0.6875rem] text-muted-foreground">
            {t('profName')}
            <input autoFocus maxLength={64} value={name} onChange={(e) => { setName(e.target.value); setError(null); }} className={`${field} text-[0.8125rem]`} />
          </label>
          <div className="flex flex-col gap-1 text-[0.6875rem] text-muted-foreground">
            {t('profIcon')}
            <div className="flex items-center gap-2.5">
              <ProfileMark tag={{ id: profile?.id ?? '', name: trimmed || '?', colour, icon: shown }} size={32} {...(preview ? { src: preview } : {})} />
              <input ref={pick} type="file" hidden accept="image/png,image/jpeg,image/webp" aria-label={t('profIcon')}
                onChange={(e) => { const f = e.target.files?.[0]; if (f) setIcon(f); e.target.value = ''; }} />
              <Button type="button" variant="outline" size="sm" onClick={() => pick.current?.click()}>{t('profUpload')}</Button>
              {(shown || icon) && <Button type="button" variant="ghost" size="sm" onClick={() => setIcon(profile?.icon ? null : undefined)}>{t('remove')}</Button>}
              <span className="text-[0.6875rem]">{icon ? icon.name : t('profIconHint')}</span>
            </div>
          </div>
          <div className="flex flex-col gap-1 text-[0.6875rem] text-muted-foreground">
            {t('profColor')}
            <div role="radiogroup" aria-label={t('profColor')} className="flex gap-1.5">
              {PALETTE.map((c) => <button key={c} type="button" role="radio" aria-checked={c === colour} aria-label={c} onClick={() => setColour(c)} className={swatch} style={{ backgroundColor: c }} />)}
            </div>
          </div>
          {!profile && (
            <div className="flex flex-col gap-1">
              {[false, true].map((c) => (
                <label key={String(c)} className="flex cursor-pointer items-start gap-2 text-[0.8125rem]">
                  <input type="radio" name="profile-start" aria-label={c ? t('profCopy', main) : t('profEmpty')} checked={copy === c} onChange={() => setCopy(c)} className="mt-1 accent-primary" />
                  <span>{c ? t('profCopy', main) : t('profEmpty')}<small className="block text-xs text-muted-foreground">{c ? t('profCopyHint') : t('profEmptyHint')}</small></span>
                </label>
              ))}
            </div>
          )}
          {error && <div role="alert" className="text-xs text-warn">{error}</div>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>{t('cancel')}</Button>
            <Button type="submit" disabled={!trimmed || busy}>{profile ? t('save') : t('profCreate')}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** What a delete does with the profile's projects (`projects`: their names, from the lists), and whether it is this window's. */
type Deleting = { profile: Profile; projects: string[]; here: boolean };

function DeleteDialog({ d, main, onClose }: { d: Deleting; main: string; onClose: () => void }) {
  const t = useT();
  const [toMain, setToMain] = useState(false);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    if (busy) return;
    setBusy(true);
    const why = await deleteProfile(d.profile.id, toMain ? 'main' : 'remove');
    if (why) {
      // the dialog stays: another choice may do (Codex conversations stay out of a move)
      toast(deleteWhy(why), d.profile.name);
      return setBusy(false);
    }
    // the agent of this window's project stopped or moved with it: the page goes Home, not to a stopped agent
    if (d.here) return void nav.go('/');
    void reload();
    void repository.load(projectsResource, undefined);
    onClose();
  };
  return (
    <ConfirmDialog title={t('profDeleteQ', d.profile.name)} body={t('profDeleteWarn')} confirm={t('del')} danger onConfirm={() => void go()} onCancel={onClose}>
      <div className="flex flex-col gap-1 text-[0.8125rem]">
        {d.projects.length > 0 && <span className="text-xs text-muted-foreground">{t('profProjects', d.projects.join(', '))}</span>}
        {[false, true].map((m) => (
          <label key={String(m)} className="flex cursor-pointer items-start gap-2">
            <input type="radio" name="profile-projects" aria-label={m ? t('profMoveTo', main) : t('profRemove')} checked={toMain === m} onChange={() => setToMain(m)} className="mt-1 accent-primary" />
            <span>{m ? t('profMoveTo', main) : t('profRemove')}{!m && <small className="block text-xs text-muted-foreground">{t('profRemoveHint')}</small>}</span>
          </label>
        ))}
      </div>
    </ConfirmDialog>
  );
}

/** A sign-out to confirm: what the dialog names, and what does it. */
type Leaving = { name: string; out: () => Promise<unknown> };

/** An account as a row shows it; `login`: a Claude or ChatGPT one, whose readings and sign-in the row reads. */
type Row = { key: string; name: string; tags: (string | undefined)[]; login?: LoginRow; inUse: boolean; use?: (() => void) | undefined; leave?: (() => void) | undefined };

/** When a login with no room gets it back: its refusal's end, else its full window's reset; '' when none is known. */
function limitEnd(u: LoginUsage | undefined, now: number): string {
  if (!u) return '';
  const r = readingAt(u, now);
  const at = Math.max(u.blocked !== undefined && u.blocked > now ? u.blocked : 0, (r.h5 ?? 0) >= 100 ? u.h5Reset ?? 0 : 0, (r.week ?? 0) >= 100 ? u.weekReset ?? 0 : 0);
  if (!at) return '';
  const today = new Date(at).toDateString() === new Date(now).toDateString();
  return new Date(at).toLocaleString(getLang(), { ...(today ? {} : { weekday: 'short' }), hour: '2-digit', minute: '2-digit' });
}

function Meters({ usage }: { usage: LoginUsage }) {
  const t = useT();
  const r = readingAt(usage, Date.now());
  const bars = ([[t('h5'), r.h5], [t('week'), r.week]] as const).filter((b): b is readonly [string, number] => b[1] !== undefined);
  if (!bars.length) return null;
  return (
    <div className="w-[4.5rem] flex-none">
      {bars.map(([label, v]) => (
        <div key={label} role="meter" aria-label={label} aria-valuenow={v} aria-valuemin={0} aria-valuemax={100}>
          <span className="text-[0.625rem] text-muted-foreground">{label} · {percent(v / 100)}</span>
          <span className="my-0.5 block h-1 overflow-hidden rounded-sm bg-muted"><span className="block h-full bg-primary" style={{ width: `${Math.min(v, 100)}%` }} /></span>
        </div>
      ))}
    </div>
  );
}

const STATUS = { ok: 'text-success', warn: 'text-warn', off: 'text-muted-foreground' } as const;

/** An account: its letter, name and tags, readings, state (signed out, no room, in use: the first that holds) and actions. */
function Account({ row }: { row: Row }) {
  const t = useT();
  const now = Date.now();
  const l = row.login;
  const status: [keyof typeof STATUS, string] | null = l?.signedOut ? ['off', t('accSignedOut')]
    : l && !hasRoom(l, now) ? ['warn', t('accLimit', limitEnd(l.usage, now))]
    : row.inUse ? ['ok', t('accInUse')] : null;
  return (
    <div data-account aria-current={(row.inUse && !l?.signedOut) || undefined}
      className={`flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-md px-2 py-1.5 ${row.inUse && !l?.signedOut ? 'bg-primary/10 outline-1 outline-primary/40' : 'hover:bg-muted/50'}`}>
      <span aria-hidden className="grid size-[26px] flex-none place-items-center rounded-full bg-muted text-xs font-semibold text-foreground">{[...row.name][0]?.toUpperCase()}</span>
      <div className="min-w-[8rem] flex-1">
        <div className="truncate font-medium text-foreground">{row.name}</div>
        {row.tags.some(Boolean) && (
          <div className="mt-0.5 flex flex-wrap gap-1">
            {row.tags.filter(Boolean).map((tag) => <span key={tag} className="rounded bg-muted px-1.5 text-[0.65625rem] leading-4 text-muted-foreground">{tag}</span>)}
          </div>
        )}
      </div>
      {/* a narrow row puts these on a line of their own */}
      <div className="ml-auto flex items-center gap-2.5">
        {l?.usage && !l.signedOut && <Meters usage={l.usage} />}
        {status && <span className={`inline-flex items-center gap-1 text-[0.6875rem] whitespace-nowrap ${STATUS[status[0]]}`}><span aria-hidden className="size-[7px] rounded-full bg-current" />{status[1]}</span>}
        {row.use && <Button type="button" variant="outline" size="xs" onClick={row.use}>{t('accUse')}</Button>}
        {/* edits and sign-outs are this computer's own: a device is refused them (server/src/remote/device.ts goodPath) */}
        {row.leave && isLocalPage() ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label={t('accMore')} title={t('accMore')} className="grid size-6 flex-none cursor-pointer place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground">⋯</button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={row.leave}>{t('loginSignOut')}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : <span className="size-6 flex-none" />}
      </div>
    </div>
  );
}

/** An agent's accounts under its mark and name; none: no group. */
function Group({ provider, label, rows }: { provider: Provider; label: string; rows: Row[] }) {
  if (!rows.length) return null;
  return (
    <div role="group" aria-label={label} className="flex flex-col gap-0.5 px-3 pt-2 pb-1">
      <div className="mb-0.5 flex items-center gap-1.5 text-[0.6875rem] tracking-wide text-muted-foreground uppercase"><AgentIcon provider={provider} size={12} />{label}</div>
      {rows.map((r) => <Account key={r.key} row={r} />)}
    </div>
  );
}

const ompKey = (a: OmpAccount) => `${a.providerId}\0${a.credentialId}`;

/** A sign-in under way from + Add account: its kind, the login it names once started, the omp accounts before it. */
type Kind = { kind: 'claude' | 'codex' } | { kind: 'omp'; provider: string; before: Set<string> };
type Adding = Kind & { seq: number; id?: string };

/**
 * A profile's accounts, a group per agent, and its one + Add account. Each signs out on its own; Personal's own Claude
 * login and ChatGPT account stay. omp's are read on their own (omp is spawned for them): none without omp or when it failed.
 */
function Accounts({ profile }: { profile: Profile }) {
  const t = useT();
  const omp = useResource(ompResource, profile.id);
  const [leaving, setLeaving] = useState<Leaving | null>(null);
  const [adding, setAdding] = useState<Adding | null>(null);
  const seq = useRef(0);
  useEffect(() => { window.addEventListener('focus', omp.refresh); return () => window.removeEventListener('focus', omp.refresh); }, [omp.refresh]);
  const own = (l: LoginRow) => profile.id === MAIN && l.id === 'default';
  const signOut = async ({ name, out }: Leaving) => {
    setLeaving(null);
    try { await out(); } catch (e) { toast(reasonText(e instanceof Error ? e.message : String(e)), name); }
    await reload();
  };
  const pick = async (login: string) => {
    try { await pickCodex(profile.id, login); } catch (e) { toast(t('switchFail'), e instanceof Error ? e.message : String(e)); }
    await reload();
  };
  const { logins = [], codex, claudeInUse = [] } = profile;
  const inv = omp.data;
  const claude = logins.map((l): Row => {
    const name = l.name || t('loginDefault');
    return { key: l.id, name, tags: [l.org, l.plan], login: l, inUse: claudeInUse.includes(l.id), leave: own(l) ? undefined : () => setLeaving({ name, out: () => removeLogin(profile.id, l.id) }) };
  });
  const chatgpt = (codex?.logins ?? []).map((l): Row => {
    const name = l.name || t('loginDefaultCodex');
    const current = l.id === codex!.current;
    return {
      key: l.id, name, tags: [l.org, l.plan], login: l, inUse: current,
      use: codex!.canAdd && !current && !l.signedOut ? () => void pick(l.id) : undefined,
      leave: own(l) ? undefined : () => setLeaving({ name, out: () => removeCodex(profile.id, l.id) }),
    };
  });
  const ompRows = (inv?.accounts ?? []).map((a): Row => {
    const provider = inv!.providers.find((p) => p.id === a.providerId)?.name ?? a.providerId;
    const out = async () => { try { await ompLogout(profile.id, a.providerId, a.credentialId); } finally { omp.refresh(); } };
    return { key: ompKey(a), name: a.label, tags: [provider, a.detail], inUse: a.active, leave: () => setLeaving({ name: `${provider} · ${a.label}`, out }) };
  });

  const start = (k: Kind) => setAdding({ ...k, seq: ++seq.current });
  const named = (id: string) => setAdding((a) => a && { ...a, id });
  const done = !adding ? false
    : adding.kind === 'omp' ? !!inv?.accounts.some((a) => !adding.before.has(ompKey(a)))
    : !!adding.id && (adding.kind === 'claude' ? logins : codex?.logins ?? []).some((l) => l.id === adding.id);
  // over once its account is there: the account signed out later starts nothing again
  useEffect(() => { if (done) setAdding(null); }, [done]);
  const cancel = () => { setAdding(null); void cancelSignIn(profile.id); };
  const provider = adding?.kind === 'omp' ? adding.provider : '';
  const flow = adding && (adding.kind === 'claude' ? (
    <SignInFlow key={adding.seq} auto poll={reload}
      start={async () => { const r = await addLogin(profile.id); named(r.login); return r; }}
      code={async (c) => { await loginCode(profile.id, adding.id ?? '', c); setAdding(null); await reload(); }} />
  ) : adding.kind === 'codex' ? (
    <SignInFlow key={adding.seq} auto poll={reload} start={async () => { const r = await addCodex(profile.id); named(r.login); return r; }} />
  ) : (
    <SignInFlow key={adding.seq} auto poll={omp.refresh}
      start={async () => { const r = await ompLogin(profile.id, provider); if (!r.url) { setAdding(null); omp.refresh(); } return r; }}
      code={async (c) => { await ompCode(profile.id, c); setAdding(null); omp.refresh(); }} />
  ));
  return (
    <>
      <Group provider="claude" label={PROVIDER_LABEL.claude} rows={claude} />
      <Group provider="codex" label={CHATGPT} rows={chatgpt} />
      <Group provider="omp" label={PROVIDER_LABEL.omp} rows={ompRows} />
      <div className="px-3 pt-2 pb-3">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" size="xs">{t('accAdd')} <span aria-hidden className="text-[0.625rem] text-muted-foreground">▾</span></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem onSelect={() => start({ kind: 'claude' })}><AgentIcon provider="claude" />{PROVIDER_LABEL.claude}</DropdownMenuItem>
            {codex?.canAdd && <DropdownMenuItem onSelect={() => start({ kind: 'codex' })}><AgentIcon provider="codex" />{CHATGPT}</DropdownMenuItem>}
            {inv?.providers.map((p) => (
              <DropdownMenuItem key={p.id} onSelect={() => start({ kind: 'omp', provider: p.id, before: new Set(inv.accounts.map(ompKey)) })}>
                <AgentIcon provider="omp" />{PROVIDER_LABEL.omp} · {p.name}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        {flow && (
          <div className="mt-2 flex items-center gap-2.5 rounded-lg border border-dashed border-border p-2.5">
            <span className="min-w-0 flex-1">{flow}</span>
            <Button type="button" variant="ghost" size="xs" onClick={cancel}>{t('cancel')}</Button>
          </div>
        )}
      </div>
      {leaving && <ConfirmDialog title={t('loginSignOutAsk', leaving.name)} body="" confirm={t('loginSignOut')} danger
        onConfirm={() => void signOut(leaving)} onCancel={() => setLeaving(null)} />}
    </>
  );
}

const iconBtn = 'grid size-7 flex-none cursor-pointer place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground';

/** A profile in the list: its mark and name, and how many accounts it has (a narrow pane shows it as a chip, name only). */
function ProfileItem({ profile: p, on, pick }: { profile: Profile; on: boolean; pick: () => void }) {
  const t = useT();
  const omp = useResource(ompResource, p.id).data;
  const accounts = (p.logins?.length ?? 0) + (p.codex?.logins.length ?? 0) + (omp?.accounts.length ?? 0);
  return (
    <li className="flex-none">
      <button type="button" aria-current={on || undefined} onClick={pick}
        className={`flex w-full cursor-pointer items-center gap-2 rounded-full border px-2 py-1 text-left @min-[560px]:rounded-md @min-[560px]:border-0 @min-[560px]:py-1.5 ${on ? 'border-primary bg-muted text-foreground' : 'border-border-soft text-muted-foreground hover:bg-muted/50 hover:text-foreground'}`}>
        <ProfileMark tag={tagOf(p)} size={20} />
        <span className="flex min-w-0 flex-col">
          <span className="truncate">{p.name}</span>
          <span className="hidden text-[0.6875rem] text-muted-foreground @min-[560px]:block">{t('profAccounts', accounts)}</span>
        </span>
      </button>
    </li>
  );
}

/**
 * The profiles in a column on the left (a row of chips above on a narrow pane), and the one picked in full on the right:
 * its header, accounts and + Add account. The pick stays while the page lives; none yet, the window's own profile.
 */
export function Profiles() {
  const t = useT();
  const d = useAppDispatch();
  const profiles = useProfiles();
  const picked = useAppSelector((s) => selectTabs(s).settings.profile);
  const own = useResource(windowProfileResource, undefined).data;
  const p = profiles.find((x) => x.id === picked) ?? profiles.find((x) => x.id === own?.id) ?? profiles[0];
  const [editing, setEditing] = useState<Profile | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Deleting | null>(null);
  const main = profiles.find((x) => x.id === MAIN)?.name ?? '';
  // a login signed in by this computer's browser is recorded there, with no code typed here
  useEffect(() => { window.addEventListener('focus', reload); return () => window.removeEventListener('focus', reload); }, []);
  const askDelete = async (profile: Profile) => {
    const list = await repository.load(projectsResource, undefined);
    const mine = [...(list?.running.filter((r) => !r.remote) ?? []), ...(list?.recent ?? [])].filter((r) => r.profile?.id === profile.id);
    const here = !!list?.running.some((r) => r.current && r.profile?.id === profile.id);
    setDeleting({ profile, projects: [...new Set(mine.map((r) => folderOf(r.root)))].sort((a, b) => a.localeCompare(b)), here });
  };
  const pick = (id: string) => d(settingsProfilePicked(id));
  const local = isLocalPage();
  return (
    <div className="@container text-[0.8125rem]">
      <div className="flex flex-col gap-4 @min-[560px]:flex-row">
        <ul aria-label={t('setProfiles')}
          className="flex flex-none gap-1.5 overflow-x-auto pb-1 @min-[560px]:w-[200px] @min-[560px]:flex-col @min-[560px]:gap-0.5 @min-[560px]:overflow-visible @min-[560px]:border-r @min-[560px]:border-border-soft @min-[560px]:pr-3 @min-[560px]:pb-0">
          {profiles.map((x) => <ProfileItem key={x.id} profile={x} on={x.id === p?.id} pick={() => pick(x.id)} />)}
          {local && <li className="flex-none">
            <button type="button" onClick={() => setEditing('new')}
              className="cursor-pointer rounded-full border border-dashed border-border-soft px-2.5 py-1 text-left text-link @min-[560px]:mt-1 @min-[560px]:rounded-none @min-[560px]:border-0 @min-[560px]:px-2.5">
              {t('profAdd')}
            </button>
          </li>}
        </ul>
        {p && (
          <section aria-label={p.name} className="min-w-0 flex-1">
            <div className="flex items-center gap-2.5 border-b border-border-soft px-3 pb-2.5">
              <ProfileMark tag={tagOf(p)} size={28} />
              <div className="min-w-0 flex-1">
                <b className="block truncate text-sm text-foreground">{p.name}</b>
                {p.folders !== undefined && <span className="text-[0.6875rem] text-muted-foreground">{t('profFolders', p.folders)}</span>}
              </div>
              {local && <button type="button" aria-label={t('profEdit')} title={t('profEdit')} onClick={() => setEditing(p)} className={iconBtn}>✎</button>}
              {local && p.id !== MAIN && (
                <button type="button" aria-label={t('profDelete')} title={t('profDelete')} onClick={() => void askDelete(p)} className={`${iconBtn} hover:text-destructive`}>
                  <Svg size={14}><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /></Svg>
                </button>
              )}
            </div>
            <Accounts key={p.id} profile={p} />
          </section>
        )}
      </div>
      {editing && (
        <ProfileDialog key={typeof editing === 'string' ? editing : editing.id} {...(editing === 'new' ? {} : { profile: editing })} main={main}
          taken={profiles.map((x) => x.colour)} onClose={() => setEditing(null)} onMade={pick} />
      )}
      {deleting && <DeleteDialog d={deleting} main={main} onClose={() => setDeleting(null)} />}
    </div>
  );
}
