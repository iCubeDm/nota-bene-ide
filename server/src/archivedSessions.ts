import fs from 'node:fs';
import path from 'node:path';
import { isSessionId } from '@nota-bene/shared';
import { updateJson } from './atomicFile.ts';

// The Sessions menu's archive: <stateDir>/archived-sessions.json, the ids it hides, oldest first. Nota Bene's own list (per
// provider, as the state dir is): the agent's transcripts and threads are never touched, and an id no listing has is ignored
const MAX = 5000;
const fileIn = (dir: string) => path.join(dir, 'archived-sessions.json');

/** The archived ids; a missing or corrupt file is none, an entry that is not a session id is dropped. */
export function readArchived(dir: string): Set<string> {
  try {
    return parse(JSON.parse(fs.readFileSync(fileIn(dir), 'utf8')));
  } catch {
    return new Set();
  }
}

const parse = (data: unknown): Set<string> => new Set(Array.isArray(data) ? data.filter(isSessionId) : []);

/** Archives (`on`) or restores `id`, in one atomic write; at most MAX ids are kept, the oldest go first. */
export function setArchived(id: string, on: boolean, dir: string): void {
  if (!isSessionId(id)) throw new Error('not a session id');
  updateJson(fileIn(dir), (d) => {
    const ids = parse(d);
    if (ids.has(id) === on) return undefined;
    if (on) ids.add(id); else ids.delete(id);
    return [...ids].slice(-MAX);
  });
}

/** Sessions that are gone (deleted, or a removed project's): their ids go, in one atomic write. */
export function forgetArchived(ids: string[], dir: string): void {
  const gone = new Set(ids.map((id) => id.toLowerCase()));
  updateJson(fileIn(dir), (d) => {
    const all = [...parse(d)];
    const keep = all.filter((id) => !gone.has(id.toLowerCase()));
    return keep.length === all.length ? undefined : keep;
  });
}
