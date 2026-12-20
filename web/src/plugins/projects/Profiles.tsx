// Settings → Profiles: a card per profile (its picture, name, Claude folder and accounts, ✎ and Delete…), New profile,
// and the dialogs of both. Every change reads the list again, so the menu, the chip and the Open folder field follow
// without a reload.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { PALETTE, type LoginRow, type OmpAccount } from '@nota-bene/shared';
import { repository, shortHome, t, toast, useResource, useT } from '@/sdk';
import { Button, ConfirmDialog, Dialog, DialogContent, DialogTitle, ProfileMark, SignInFlow } from '@/sdk/ui';
import { addCodex, addLogin, deleteProfile, loginCode, nav, ompCode, ompLogin, ompLogout, ompResource, pickCodex, profilesResource, projectsResource, PROVIDER_LABEL, reasonText, removeCodex, removeLogin, saveProfile, setProfileIcon, useProfiles, type Profile } from './api.ts';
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
function ProfileDialog({ profile, main, taken, onClose }: { profile?: Profile; main: string; taken: string[]; onClose: () => void }) {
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
    onClose();
  };
  const swatch = 'size-[18px] cursor-pointer rounded-[5px] outline-offset-1 aria-checked:outline-2 aria-checked:outline-foreground';
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) onClose(); }}>
      <DialogContent className="flex w-[420px] max-w-[94vw] flex-col gap-3">
        <DialogTitle>{profile ? t('profEdit') : t('profNew')}</DialogTitle>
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

/** An agent's accounts beside its name; `pick`: one of them is chosen (a radio group). */
function Group({ label, pick = false, children }: { label: string; pick?: boolean; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[4.5rem_1fr] gap-x-2">
      <span className="text-muted-foreground">{label}</span>
      <div role={pick ? 'radiogroup' : 'group'} aria-label={label} className="flex flex-col items-start gap-1">{children}</div>
    </div>
  );
}

/** An account: what it is (its name, then org/detail and plan where known), and its Sign out unless `leave` is absent. */
function Line({ children, leave }: { children: ReactNode; leave?: (() => void) | undefined }) {
  const t = useT();
  return (
    <div className="flex w-full items-center gap-2">
      <span className="min-w-0 flex-1 break-all">{children}</span>
      {leave && <Button type="button" variant="ghost" size="xs" onClick={leave}>{t('loginSignOut')}</Button>}
    </div>
  );
}

const words = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(' · ');

/** omp's providers and the accounts it keeps, read on their own (omp is spawned for them); none without omp or when it failed. */
function OmpGroup({ profile, leave }: { profile: Profile; leave: (l: Leaving) => void }) {
  const t = useT();
  const { data, refresh } = useResource(ompResource, profile.id);
  // the accounts before a sign-in: a new one ends it
  const [before, setBefore] = useState<Set<string> | null>(null);
  useEffect(() => { window.addEventListener('focus', refresh); return () => window.removeEventListener('focus', refresh); }, [refresh]);
  if (!data) return null;
  const key = (a: OmpAccount) => `${a.providerId}\0${a.credentialId}`;
  const name = (a: OmpAccount) => words(data.providers.find((p) => p.id === a.providerId)?.name ?? a.providerId, a.label, a.detail);
  const out = async (a: OmpAccount) => { try { await ompLogout(profile.id, a.providerId, a.credentialId); } finally { refresh(); } };
  return (
    <Group label={PROVIDER_LABEL.omp}>
      {data.accounts.map((a) => (
        <Line key={key(a)} leave={() => leave({ name: name(a), out: () => out(a) })}>
          <span aria-current={a.active || undefined}>{name(a)}{a.active && <span aria-hidden> ✓</span>}</span>
        </Line>
      ))}
      <SignInFlow label={t('ompAdd')} choices={data.providers} done={!!before && data.accounts.some((a) => !before.has(key(a)))} poll={refresh}
        start={async (provider) => {
          setBefore(new Set(data.accounts.map(key)));
          const r = await ompLogin(profile.id, provider!);
          if (!r.url) refresh();
          return r;
        }}
        code={async (c) => { await ompCode(profile.id, c); refresh(); }} />
    </Group>
  );
}

/** A profile's accounts, a group per agent: each signs out on its own; Personal's own Claude login and ChatGPT account stay. */
function Accounts({ profile }: { profile: Profile }) {
  const t = useT();
  const [leaving, setLeaving] = useState<Leaving | null>(null);
  const [adding, setAdding] = useState('');
  const [addingCodex, setAddingCodex] = useState('');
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
  const claudeName = (l: LoginRow) => l.name || t('loginDefault');
  const codexName = (l: LoginRow) => l.name || t('loginDefaultCodex');
  const { logins, codex } = profile;
  return (
    <div className="mt-2 flex flex-col gap-1.5 text-xs">
      {logins && (
        <Group label={PROVIDER_LABEL.claude}>
          {logins.map((l) => (
            <Line key={l.id} leave={own(l) ? undefined : () => setLeaving({ name: claudeName(l), out: () => removeLogin(profile.id, l.id) })}>
              {words(claudeName(l), l.org, l.plan)}
            </Line>
          ))}
          <SignInFlow label={t('loginAdd')} done={!!adding && logins.some((l) => l.id === adding)} poll={reload}
            start={async () => { const r = await addLogin(profile.id); setAdding(r.login); return r; }}
            code={async (c) => { await loginCode(profile.id, adding, c); await reload(); }} />
        </Group>
      )}
      {codex && (
        <Group label={CHATGPT} pick>
          {codex.logins.map((l) => (
            <Line key={l.id} leave={own(l) ? undefined : () => setLeaving({ name: codexName(l), out: () => removeCodex(profile.id, l.id) })}>
              <button type="button" role="radio" aria-checked={l.id === codex.current} disabled={!codex.canAdd || !!l.signedOut}
                onClick={() => { if (l.id !== codex.current) void pick(l.id); }}
                className="cursor-pointer text-left enabled:hover:underline disabled:cursor-default">
                {words(codexName(l), l.org, l.plan)}{l.id === codex.current && <span aria-hidden> ✓</span>}
              </button>
            </Line>
          ))}
          {codex.canAdd && (
            <SignInFlow label={t('codexAdd')} done={!!addingCodex && codex.logins.some((l) => l.id === addingCodex)} poll={reload}
              start={async () => { const r = await addCodex(profile.id); setAddingCodex(r.login); return r; }} />
          )}
        </Group>
      )}
      <OmpGroup profile={profile} leave={setLeaving} />
      {leaving && <ConfirmDialog title={t('loginSignOutAsk', leaving.name)} body="" confirm={t('loginSignOut')} danger
        onConfirm={() => void signOut(leaving)} onCancel={() => setLeaving(null)} />}
    </div>
  );
}

export function Profiles() {
  const t = useT();
  const profiles = useProfiles();
  const [editing, setEditing] = useState<Profile | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Deleting | null>(null);
  const main = profiles.find((p) => p.id === MAIN)?.name ?? '';
  // a login signed in by this computer's browser is recorded there, with no code typed here
  useEffect(() => { window.addEventListener('focus', reload); return () => window.removeEventListener('focus', reload); }, []);
  const askDelete = async (profile: Profile) => {
    const list = await repository.load(projectsResource, undefined);
    const mine = [...(list?.running.filter((r) => !r.remote) ?? []), ...(list?.recent ?? [])].filter((r) => r.profile?.id === profile.id);
    const here = !!list?.running.some((r) => r.current && r.profile?.id === profile.id);
    setDeleting({ profile, projects: [...new Set(mine.map((r) => folderOf(r.root)))].sort((a, b) => a.localeCompare(b)), here });
  };
  return (
    <div className="flex flex-col gap-3 text-[0.8125rem]">
      <ul className="flex flex-col gap-3">
        {profiles.map((p) => (
          <li key={p.id} className="rounded-lg border border-border px-3 py-2.5">
            <div className="flex items-center gap-2">
              <ProfileMark tag={tagOf(p)} size={18} />
              <b className="text-sm">{p.name}</b>
              <span className="flex-1" />
              <button type="button" aria-label={t('profEdit')} title={t('profEdit')} onClick={() => setEditing(p)}
                className="grid size-6 cursor-pointer place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground">✎</button>
              {p.id !== MAIN && <Button type="button" variant="outline" size="sm" onClick={() => void askDelete(p)}>{t('profDelete')}</Button>}
            </div>
            {p.folder && <div className="mt-1 font-mono text-xs break-all text-muted-foreground">{p.folder}</div>}
            <Accounts profile={p} />
          </li>
        ))}
      </ul>
      <div><Button type="button" variant="outline" size="sm" onClick={() => setEditing('new')}>{t('profAdd')}</Button></div>
      {editing && (
        <ProfileDialog key={typeof editing === 'string' ? editing : editing.id} {...(editing === 'new' ? {} : { profile: editing })} main={main}
          taken={profiles.map((p) => p.colour)} onClose={() => setEditing(null)} />
      )}
      {deleting && <DeleteDialog d={deleting} main={main} onClose={() => setDeleting(null)} />}
    </div>
  );
}
