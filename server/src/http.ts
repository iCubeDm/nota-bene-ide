import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream';
import type { EventHub } from './hub.ts';
import { reportError } from './errors.ts';
import { cookieRoute } from './auth.ts';
import { CONTROL_HEADER, tokenOk } from './system.ts';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

export const NO_STORE = { 'cache-control': 'no-store' };

export function text(res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...headers });
  res.end(body);
}

export function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

/** Whether `req` came with `method` (a GET route takes HEAD too); any other method is answered 405 with its Allow. */
export function only(method: string, req: IncomingMessage, res: ServerResponse): boolean {
  if (req.method === method || (method === 'GET' && req.method === 'HEAD')) return true;
  text(res, 405, 'method not allowed', { allow: method === 'GET' ? 'GET, HEAD' : method });
  return false;
}

function statFile(p: string): fs.Stats | null {
  try {
    const st = fs.statSync(p);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
}

export function isAllowedHost(host: string | undefined, allowed: readonly string[]): boolean {
  return host !== undefined && allowed.includes(host.toLowerCase());
}

/**
 * `/a/<id>/…` (epic 383): the agent's id and the path below it, which always starts with `/` (`/a/<id>?x` is `/?x`);
 * null when `url` has no prefix. The server and the remote channel (remote/device.ts) read it the same way.
 */
export function agentPrefix(url: string): { id: string; rest: string } | null {
  const m = /^\/a\/([^/?]*)/.exec(url);
  if (!m) return null;
  const rest = url.slice(m[0].length);
  return { id: m[1]!, rest: rest.startsWith('/') ? rest : `/${rest}` };
}

/** The path of a request URL without its query, as it came (no parsing, no normalising). */
export const pathOf = (url: string): string => url.split('?', 1)[0]!;

export function httpHandler(o: {
  hub: EventHub;
  webDist: string;
  info: () => object;
  allowedHosts: string[]; // read per request, so the caller may fill it after listen()
  allowedOrigins?: string[]; // same; any method other than GET/HEAD needs an Origin from this list
  extra?: Record<string, RequestListener>;
  /** the per-user control token: a POST to /control/<action> carrying it needs no Origin (server-to-server, system.ts) */
  controlToken?: () => string;
  /**
   * Routes anyone may reach without logging in (`/auth`). Everything else the server answers besides the static app shell
   * (every `extra` route and `/info`) needs `authorize`; undefined = no check (tests only, see startServer).
   */
  open?: Record<string, RequestListener>;
  /** `needKey`: the route is not one the cookie alone may open (auth.ts cookieRoute); the socket always asks with it */
  authorize?: (req: Parameters<RequestListener>[0], needKey: boolean) => boolean;
}): RequestListener {
  const root = path.resolve(o.webDist);
  // a key ending in `/` is a dynamic route (/attach/<id>, /marks/<id>[/<name>]): it takes every path below it
  const prefixes = Object.keys(o.extra ?? {}).filter((k) => k.endsWith('/'));

  function sendFile(req: Parameters<RequestListener>[0], res: ServerResponse, file: string, size: number): void {
    res.writeHead(200, {
      'content-type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'content-length': size,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    pipeline(fs.createReadStream(file), res, (e) => {
      if (e && (e as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') reportError(o.hub, req.url ?? '', e);
    });
  }

  return (req, res) => {
    try {
      if (!isAllowedHost(req.headers.host, o.allowedHosts)) {
        text(res, 403, 'forbidden host');
        return;
      }
      const raw = req.url ?? '/';
      const qi = raw.indexOf('?');
      const rawPath = qi === -1 ? raw : raw.slice(0, qi);
      const control = rawPath.startsWith('/control/');
      if (control) {
        // token only, never a page: an Origin (any browser request) is refused even with a token
        if (req.headers.origin !== undefined || !o.controlToken || typeof req.headers[CONTROL_HEADER] !== 'string' || !tokenOk(req.headers[CONTROL_HEADER], o.controlToken())) {
          text(res, 403, 'forbidden');
          return;
        }
      } else if (req.method !== 'GET' && req.method !== 'HEAD' && !(req.headers.origin !== undefined && (o.allowedOrigins ?? []).includes(req.headers.origin))) {
        text(res, 403, 'forbidden origin');
        return;
      }

      const openRoute = o.open?.[rawPath];
      if (openRoute) {
        openRoute(req, res);
        return;
      }

      const prefix = prefixes.find((p) => rawPath.startsWith(p));
      const route = o.extra?.[prefix ?? rawPath];
      // data is behind the login; the static app shell below is public (it holds no secrets). /control/ has its own token
      if ((route || rawPath === '/info') && !control && o.authorize && !o.authorize(req, !cookieRoute(req.method, rawPath))) {
        text(res, 401, 'unauthorized');
        return;
      }
      if (route) {
        route(req, res);
        return;
      }

      if (!only('GET', req, res)) return;

      if (rawPath === '/info') {
        const body = JSON.stringify(o.info());
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }

      let decoded: string;
      try {
        decoded = decodeURIComponent(rawPath);
      } catch {
        text(res, 400, 'bad request');
        return;
      }
      if (decoded.includes('\0')) {
        text(res, 400, 'bad request');
        return;
      }
      const resolved = path.resolve(root, '.' + path.sep + decoded);
      if (resolved !== root && !resolved.startsWith(root + path.sep)) {
        text(res, 403, 'forbidden');
        return;
      }

      const st = statFile(resolved);
      if (st) {
        sendFile(req, res, resolved, st.size);
        return;
      }
      const index = path.join(root, 'index.html');
      const ist = statFile(index);
      if (ist) {
        sendFile(req, res, index, ist.size);
        return;
      }
      text(res, 404, 'not found');
    } catch (e) {
      reportError(o.hub, req.url ?? '', e);
      if (!res.headersSent) text(res, 500, e instanceof Error ? e.message : String(e));
      else res.destroy();
    }
  };
}
