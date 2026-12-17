// Settings → Profiles' routes (issue 776, key tier like every route): the list, create and edit, and the picture. A profile
// is deleted elsewhere (it moves its folders and their files to the Trash first).
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { reportError } from './errors.ts';
import type { EventHub } from './hub.ts';
import { copyMain as copyMainFolders } from './profileCopy.ts';
import { PALETTE, profileDirs, type ProfileId, type ProfileStore } from './profiles.ts';
import { projectIconRoutes, type ProjectIconStore } from './projectIcon.ts';
import { readJson } from './system.ts';

function send(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' });
  res.end(body);
}
const json = (res: ServerResponse, status: number, body: unknown) => send(res, status, 'application/json', JSON.stringify(body));
const text = (res: ServerResponse, status: number, body: string) => send(res, status, 'text/plain', body);

/** The window's own profile's picture, read only (the phone draws it next to the window); 404 when it has none. */
export function profileIconRoute(o: { store: ProjectIconStore; profiles: ProfileStore; root: () => string; hub?: EventHub }): Record<string, RequestListener> {
  const route = projectIconRoutes({
    path: '/profile-icon', store: o.store, ...(o.hub ? { hub: o.hub } : {}),
    root: () => {
      try {
        const id = o.profiles.profileOf(o.root());
        return id === 'missing' ? null : id;
      } catch {
        return null; // a folder that cannot be resolved has no profile
      }
    },
  })['/profile-icon']!;
  return {
    '/profile-icon': (req, res) => {
      if (req.method === 'GET' || req.method === 'HEAD') return route(req, res);
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD' });
      res.end('method not allowed');
    },
  };
}

export function profileRoutes(o: {
  hub: EventHub;
  profiles: ProfileStore;
  icons: ProjectIconStore;
  /** what `copyMain: true` runs for a new profile; default: the real main folders (tests pass their own) */
  copyMain?: (to: ProfileId) => void;
  /** the state folder the profiles' folders are under; default: the server's */
  base?: string;
}): Record<string, RequestListener> {
  const copy = o.copyMain ?? ((to: ProfileId) => copyMainFolders(to, undefined, o.base));
  const fail = (res: ServerResponse, where: string, e: unknown) => {
    reportError(o.hub, where, e);
    if (!res.headersSent) text(res, 500, 'internal error');
  };
  const idOf = (req: IncomingMessage) => {
    const id = new URL(req.url ?? '/', 'http://x').searchParams.get('id');
    return id !== null && o.profiles.get(id) ? id : null;
  };

  return {
    '/system/profiles': (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD' });
        return void res.end('method not allowed');
      }
      try {
        json(res, 200, { profiles: o.profiles.list().map((p) => ({ ...p, folder: profileDirs(p.id, o.base)?.claude ?? null })) });
      } catch (e) {
        fail(res, '/system/profiles', e);
      }
    },

    // `id` edits that profile (any `copyMain` is ignored); without it a new one is made, and `copyMain` fills it from main
    '/system/profiles/save': (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'POST' });
        return void res.end('method not allowed');
      }
      void readJson(req).then((raw) => {
        const b = raw as Record<string, unknown>;
        const name = typeof b.name === 'string' ? b.name.trim() : '';
        if (!name || typeof b.colour !== 'string' || !PALETTE.includes(b.colour) || (b.id !== undefined && typeof b.id !== 'string')) return text(res, 400, 'bad request');
        if (b.id !== undefined && !o.profiles.get(b.id)) return text(res, 404, 'no such profile');
        if (o.profiles.list().some((p) => p.id !== b.id && p.name.toLowerCase() === name.toLowerCase())) return text(res, 400, 'name taken');
        if (b.id !== undefined) return json(res, 200, o.profiles.update(b.id, { name, colour: b.colour }));
        const created = o.profiles.create({ name, colour: b.colour });
        // the profile stands either way: a copy that failed is reported, and what it copied stays
        if (b.copyMain === true) {
          try { copy(created.id); } catch (e) { reportError(o.hub, '/system/profiles/save', e); }
        }
        json(res, 200, created);
      }).catch((e: unknown) => (e instanceof SyntaxError || (e instanceof Error && e.message === 'body too large') ? text(res, 400, 'bad request') : fail(res, '/system/profiles/save', e)));
    },

    ...projectIconRoutes({
      path: '/system/profiles/icon', store: o.icons, hub: o.hub, root: idOf,
      changed: (id, version) => void o.profiles.update(id, version ? { icon: version } : { icon: undefined }),
    }),
  };
}
