import { useEffect, useState } from 'react';
import { useAppSelector, checkFile, projectFileUrl, useService } from '@/sdk';

/**
 * The edit's sources that are not in the project: one HEAD per source (of the file view's `src`, a worktree or a
 * branch), again after each turn (the agent may have added the file, or written it again: `shownFiles`). Only a 404
 * counts: an error is no verdict.
 */
export function useMissing(srcs: string[], fileSrc: string, active: boolean): ReadonlySet<string> {
  const seq = useAppSelector(useService('files').selectRefreshSeq);
  const key = [...new Set(srcs)].sort().join('\n');
  const [missing, setMissing] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (!active) return;
    if (!key) return void setMissing(new Set());
    let live = true;
    const head = (s: string) => checkFile(projectFileUrl(s, fileSrc)).then((v) => (v === '' ? s : null));
    void Promise.all(key.split('\n').map(head)).then((r) => {
      if (live) setMissing(new Set(r.filter((s): s is string => s !== null)));
    });
    return () => { live = false; };
  }, [key, fileSrc, active, seq]);
  return missing;
}
