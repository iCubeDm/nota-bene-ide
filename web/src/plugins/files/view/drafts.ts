import { json, routes, send, storage, t } from '@/sdk';

/** Unsaved text of a file and the version it started from: the server refuses a save over anything newer. */
export type Draft = { text: string; base: string | null };

const saved = (path: string) => storage.local<Draft | null>(`nb.edit.${path}`, json<Draft | null>(), null);
/** the paths that have a draft, so a send can find them without the tabs */
const index = storage.local<string[]>('nb.edits', json((v): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')), []);

/** a file's draft as a stored item (`useStored`), for what follows it */
export const draftItem = saved;
export const readDraft = (path: string): Draft | null => saved(path).get();
export const hasDraft = (path: string): boolean => readDraft(path) !== null;

/** Keeps (or with null drops) a file's unsaved text; with no storage, or a file too big for it, it lives as long as the tab. */
export function writeDraft(path: string, draft: Draft | null): void {
  const paths = index.get().filter((p) => p !== path);
  if (draft) saved(path).set(draft);
  else saved(path).remove();
  index.set(draft ? [...paths, path] : paths);
}

/** Every file of this checkout with unsaved text, open in a tab or not. */
export const draftPaths = (): string[] => index.get().filter(hasDraft);

/** Saves a file's draft: 'ok' (the draft is gone), 'conflict' (the file changed since its base), else why not. */
export async function saveDraft(path: string, overwrite: boolean): Promise<'ok' | 'conflict' | string> {
  const d = readDraft(path);
  if (!d) return 'ok';
  try {
    const r = await send(routes.edit(), { path, text: d.text, base: overwrite ? null : d.base });
    if (r.status === 409) return 'conflict';
    if (!r.ok) {
      const error = (await r.json().catch(() => null) as { error?: string } | null)?.error;
      return error === 'read-only' ? t('editReadOnly') : r.status === 404 ? t('fileGone') : r.status === 413 ? t('tooLarge') : `${r.status} ${r.statusText}`.trim();
    }
    writeDraft(path, null);
    return 'ok';
  } catch (e) {
    return String(e);
  }
}

/** Saves each file's draft in turn: null when all are saved, else why the first was not (the rest wait). */
export async function saveAll(paths: readonly string[]): Promise<string | null> {
  for (const p of paths) {
    const r = await saveDraft(p, false);
    if (r !== 'ok') return `${p}: ${r === 'conflict' ? t('editChanged') : r}`;
  }
  return null;
}

/** The file's draft was written or dropped (here, by a send that saved it, or in another tab). */
export const subscribeDraft = (path: string, fn: () => void): (() => void) => saved(path).subscribe(fn);
