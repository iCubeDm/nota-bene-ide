import { connection, json, routes, send, storage, t } from '@/sdk';

/** Unsaved text of a file and the version it started from: the server refuses a save over anything newer. */
export type Draft = { text: string; base: string | null };

// one server holds agents of several folders on one origin: a draft is its agent's (`/a/<id>`; none: the server's own)
const scope = () => (connection.base ? `${connection.base}:` : '');
const saved = (path: string) => storage.local<Draft | null>(`nb.edit.${scope()}${path}`, json<Draft | null>(), null);
/** the paths that have a draft, so a send can find them without the tabs */
const indexOf = () => storage.local<string[]>(`nb.edits${scope() ? `.${scope()}` : ''}`, json((v): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string')), []);

/** a file's draft as a stored item (`useStored`), for what follows it */
export const draftItem = saved;
export const readDraft = (path: string): Draft | null => saved(path).get();
export const hasDraft = (path: string): boolean => readDraft(path) !== null;

/** Keeps (or with null drops) a file's unsaved text; with no storage, or a file too big for it, it lives as long as the tab. */
export function writeDraft(path: string, draft: Draft | null): void {
  const index = indexOf();
  const paths = index.get().filter((p) => p !== path);
  if (draft) saved(path).set(draft);
  else saved(path).remove();
  index.set(draft ? [...paths, path] : paths);
}

/** Every file of this checkout with unsaved text, open in a tab or not. */
export const draftPaths = (): string[] => indexOf().get().filter(hasDraft);

/**
 * Saves a file's draft: the new version (the draft is gone, or, typed on meanwhile, rebased on it), 'conflict' (the file
 * changed since its base, or its base is unknown: never a blind overwrite), else why not.
 */
export async function saveDraft(path: string, overwrite: boolean): Promise<{ base: string | null } | 'conflict' | string> {
  const d = readDraft(path);
  if (!d) return { base: null };
  if (d.base === null && !overwrite) return 'conflict';
  try {
    const r = await send(routes.edit(), { path, text: d.text, base: overwrite ? null : d.base });
    if (r.status === 409) return 'conflict';
    if (!r.ok) {
      const error = (await r.json().catch(() => null) as { error?: string } | null)?.error;
      return error === 'read-only' ? t('editReadOnly') : r.status === 404 ? t('fileGone') : r.status === 413 ? t('tooLarge') : `${r.status} ${r.statusText}`.trim();
    }
    const { base } = await r.json().catch(() => ({ base: null })) as { base: string | null };
    const now = readDraft(path);
    writeDraft(path, now && now.text !== d.text ? { text: now.text, base } : null);
    return { base };
  } catch (e) {
    return String(e);
  }
}

/** Saves each file's draft in turn: null when all are saved, else why the first was not (the rest wait). */
export async function saveAll(paths: readonly string[]): Promise<string | null> {
  for (const p of paths) {
    const r = await saveDraft(p, false);
    if (typeof r === 'string') return `${p}: ${r === 'conflict' ? t('editChanged') : r}`;
  }
  return null;
}

/** The file's draft was written or dropped (here, by a send that saved it, or in another tab). */
export const subscribeDraft = (path: string, fn: () => void): (() => void) => saved(path).subscribe(fn);
