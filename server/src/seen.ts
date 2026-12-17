import fs from 'node:fs';
import path from 'node:path';
import { isSessionId } from '@nota-bene/shared';
import { updateJson } from './atomicFile.ts';

// When the person last saw each session: <stateDir>/seen-sessions.json, session id → time (ms). A window marks its session
// while any client looks at it (issue 174: `looking`, agent.ts); the projects list and the host stream count the final
// replies after that time as unseen. A time, not a count of replies: a compaction drops replies from the history, so a count would go wrong.
export const SEEN_MAX = 2000;
const fileIn = (dir: string) => path.join(dir, 'seen-sessions.json');

/** The marks; a missing or corrupt file is none, an entry that is not a session id with a time is dropped. */
export function readSeen(dir: string): Record<string, number> {
  try {
    return parse(JSON.parse(fs.readFileSync(fileIn(dir), 'utf8')));
  } catch {
    return {};
  }
}

function parse(data: unknown): Record<string, number> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
  return Object.fromEntries(Object.entries(data).filter(([k, v]) => isSessionId(k) && typeof v === 'number' && Number.isFinite(v)));
}

/**
 * Marks `id` seen at `at` unless it already has a later mark, and returns the mark it has then; at most SEEN_MAX ids are
 * kept, the oldest marks go first.
 */
export function markSeen(id: string, at: number, dir: string): number {
  if (!isSessionId(id)) throw new Error('not a session id');
  let mark = at;
  updateJson(fileIn(dir), (d) => {
    const marks = parse(d);
    if ((marks[id] ?? -1) >= at) { mark = marks[id]!; return undefined; }
    marks[id] = at;
    return Object.fromEntries(Object.entries(marks).sort((a, b) => b[1] - a[1]).slice(0, SEEN_MAX));
  }, { mode: 0o600 });
  return mark;
}

/** The marks of sessions that are gone (a profile deleted with its projects, issue 776). */
export function forgetSeen(ids: string[], dir: string): void {
  const gone = new Set(ids.map((id) => id.toLowerCase()));
  updateJson(fileIn(dir), (d) => {
    const marks = parse(d);
    const keep = Object.entries(marks).filter(([id]) => !gone.has(id.toLowerCase()));
    return keep.length === Object.keys(marks).length ? undefined : Object.fromEntries(keep);
  }, { mode: 0o600 });
}
