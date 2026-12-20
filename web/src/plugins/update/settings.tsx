import { useState } from 'react';
import type { UpdateStatus } from '@nota-bene/shared';
import { defineResource, routes, send, systemPrefs, useResource, useSettings, useT, type SettingsSection } from '@/sdk';
import { Button, SettingsFail, SettingsRow } from '@/sdk/ui';
import { RELEASE, recheckUpdate } from './UpdateNotice.tsx';

/** the update's status as Settings reads it: once per showing, not on the notice's poll */
const statusResource = defineResource<void, UpdateStatus>({ key: () => '', route: () => routes.systemUpdate() });

/** Settings → About: the version, Check for updates and what the server knows of a newer one. */
function VersionRow({ active }: { active: boolean }) {
  const t = useT();
  const prefs = useResource(systemPrefs, undefined, { on: active });
  const upd = useResource(statusResource, undefined, { on: active });
  const [checked, setChecked] = useState<UpdateStatus | 'checking' | 'failed' | null>(null);
  const u = typeof checked === 'object' && checked ? checked : upd.data;
  if (!u) return <SettingsFail error={upd.failed ? upd.error : null} />;
  // npm is never asked with the check off, nor for a source checkout's version
  const can = prefs.data?.updateCheck === true && RELEASE.test(u.current);
  const check = async () => {
    setChecked('checking');
    try {
      const r = await send(routes.systemUpdate('check'));
      if (!r.ok) throw new Error(`${r.status}`);
      setChecked((await r.json()) as UpdateStatus);
      recheckUpdate();
    } catch {
      setChecked('failed');
    }
  };
  const state = checked === 'checking' ? t('aboutChecking') : checked === 'failed' ? t('aboutCheckFail') : !can ? null
    : u.phase === 'installing' ? t('updateInstalling', u.latest ?? '') : u.phase === 'ready' ? t('updateReady', u.latest ?? '')
    : u.latest ? t('aboutNewer', u.latest) : t('aboutUpToDate');
  return (
    <SettingsRow label={t('aboutVersion')}>
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-mono text-xs">{u.current}</span>
        <Button type="button" variant="outline" size="xs" disabled={!can || checked === 'checking'} onClick={() => void check()}>{t('aboutCheck')}</Button>
        {state && <span role="status" className="text-xs text-muted-foreground">{state}</span>}
      </span>
    </SettingsRow>
  );
}

/** Settings → Defaults: whether the server looks for a new release (off for good under NOTA_BENE_NO_UPDATE_CHECK). */
function CheckRow({ active }: { active: boolean }) {
  const t = useT();
  const { post } = useSettings();
  const prefs = useResource(systemPrefs, undefined, { on: active });
  const p = prefs.data;
  return (
    <SettingsRow label={t('defUpdate')}>
      {p && (
        <span className="flex flex-col gap-1">
          <input type="checkbox" aria-label={t('defUpdate')} checked={p.updateCheck === true} disabled={p.updateCheckForcedOff}
            onChange={(e) => void post(routes.systemPrefs(), { updateCheck: e.target.checked }).then(prefs.refresh).then(recheckUpdate)}
            className="size-3.5 accent-primary" />
          {p.updateCheckForcedOff && <span className="text-xs text-muted-foreground">{t('defUpdateEnv')}</span>}
        </span>
      )}
    </SettingsRow>
  );
}

/** Settings → Defaults: install a found release by itself, at the next pause. */
function AutoRow({ active }: { active: boolean }) {
  const t = useT();
  const { post } = useSettings();
  const prefs = useResource(systemPrefs, undefined, { on: active });
  const upd = useResource(statusResource, undefined, { on: active });
  return (
    <SettingsRow label={t('settingsAutoUpdate')}>
      {prefs.data && (
        <span className="flex flex-col gap-1">
          <input type="checkbox" aria-label={t('settingsAutoUpdate')} checked={upd.data?.auto === true} disabled={prefs.data.updateCheck !== true || !upd.data}
            onChange={(e) => void post(routes.systemUpdate('auto'), { on: e.target.checked }).then(upd.refresh).then(recheckUpdate)}
            className="size-3.5 accent-primary" />
          <span className="text-xs text-muted-foreground">{t('settingsAutoUpdateHint')}</span>
        </span>
      )}
    </SettingsRow>
  );
}

export const updateSettings: SettingsSection[] = [
  { id: 'version', in: 'about', order: 10, render: VersionRow },
  { id: 'updateCheck', in: 'defaults', group: 'updates', order: 40, render: CheckRow },
  { id: 'updateAuto', in: 'defaults', group: 'updates', order: 50, render: AutoRow },
];
