// What Nota Bene keeps of a session in an agent's state folder, for the day the session goes: a deleted session's records
// are removed (agent.ts), those of a removed project's sessions go to the trash (profileMove.ts). Both read this one list.
import fs from 'node:fs';
import path from 'node:path';
import { isSessionId } from '@nota-bene/shared';
import { setArchived } from './archivedSessions.ts';
import { SAFE_SESSION_ID } from './comments.ts';
import { forgetSeen } from './seen.ts';
import { forgetSession } from './state.ts';
import { moveToTrash } from './system.ts';

/** A session's files, by their folder under the state folder: a store that keeps a file per session names it here. */
const FILES = {
  history: (id) => [`${id}.jsonl`],
  comments: (id) => [`${id}.json`, `${id}.v2.json`],
  prompts: (id) => [`${id}.jsonl`],
  drafts: (id) => [`${id}.json`],
  'compact-pending': (id) => [`${id}.json`],
  'turns-open': (id) => [id],
} satisfies Record<string, (id: string) => string[]>;
export type SessionFolder = keyof typeof FILES;

/**
 * The sessions `ids` are gone: their files under the state folder `dir` are removed, or with `trashAt` moved to its trash
 * under that time, and the lists that name sessions forget them. Each step on its own: what failed is answered, the rest
 * still goes. Works on the folder alone (no agent of those sessions need run).
 */
export function forgetSessions(dir: string, ids: string[], trashAt?: number): string[] {
  const gone = ids.filter((id) => SAFE_SESSION_ID.test(id));
  const errors: string[] = [];
  for (const [folder, names] of Object.entries(FILES) as [SessionFolder, (id: string) => string[]][]) {
    const files = gone.flatMap(names);
    if (trashAt !== undefined) {
      errors.push(...moveToTrash(dir, folder, files.filter((n) => fs.existsSync(path.join(dir, folder, n))), trashAt).errors);
      continue;
    }
    for (const n of files) {
      try { fs.rmSync(path.join(dir, folder, n), { force: true }); } catch (e) { errors.push(`${folder}/${n}: ${(e as NodeJS.ErrnoException).code ?? String(e)}`); }
    }
  }
  const lists: [string, () => void][] = [
    ['seen-sessions.json', () => forgetSeen(gone, dir)],
    ['archived-sessions.json', () => { for (const id of gone.filter(isSessionId)) setArchived(id, false, dir); }],
    ['sessions.json', () => { for (const id of gone) forgetSession(dir, id); }],
  ];
  for (const [file, forget] of lists) {
    try { forget(); } catch (e) { errors.push(`${file}: ${e instanceof Error ? e.message : String(e)}`); }
  }
  return errors;
}
