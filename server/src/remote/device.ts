// One phone connection (one relay conn): the Noise responder, the pairing check, then the mux and the stream kinds of
// CHANNEL.md proxied to the windows on 127.0.0.1. The connector adds the credentials (the window's helper bearer); the
// phone never holds one. Window → phone reads only as fast as the stream's credit allows (pause/resume upstream).
import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { HOST_WINDOW_INFO, isSessionId, PROTOCOL, type AgentProvider, type HostOpenAnswer, type HostRecent, type HostStreamMessage, type HostWindow } from '@nota-bene/shared';
import WebSocket from 'ws';
import { rememberAgent } from '../agent/choice.ts';
import { attachAgent, OpenRefused } from '../attach.ts';
import { agentPrefix } from '../http.ts';
import { notAProject, realpathNative } from '../platform.ts';
import { ProjectIconStore } from '../projectIcon.ts';
import { ProfileStore } from '../profiles.ts';
import { stopAt } from '../projects.ts';
import { readRecent, recordRecent } from '../recent.ts';
import { stateBaseDir } from '../state.ts';
import { wirePath } from '../wirePath.ts';
import { windowKey } from '../windows.ts';
import { SERVER_PROVIDER, serverAgents } from '../servers.ts';
import type { ProvedWindow, Windows } from './discover.ts';
import { BAD_FRAME, Mux, TOO_LARGE, UNKNOWN_WINDOW, UNREACHABLE, type Stream } from './mux.ts';
import { CipherState, Handshake, MAX_PLAINTEXT, PROLOGUE, type KeyPair } from './noise.ts';
import { deviceHash, fromB64u, pairProof } from './store.ts';

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
export const FORWARDED = ['accept', 'content-type', 'range', 'if-none-match', 'if-range', 'if-modified-since'];
const DROPPED = new Set(['set-cookie', 'connection', 'keep-alive', 'transfer-encoding']);
export const MAX_BODY = 32 * 1024 * 1024; // a request body is buffered whole, so a refused bearer can be retried
const INFO_MS = 5000;
/** How often a socket paused for the phone's credit tells the window it is alive: well inside the window's heartbeat (agent.ts HEARTBEAT_MS). */
const BEAT_MS = 10_000;
const RECENT_LISTED = 10; // as many as the switcher shows

/**
 * A path the proxy sends on: one of the window's own routes, never another host, never the control routes, never the
 * remote-access routes (a paired phone would pair another device, revoke phones or turn access off unseen), never the
 * project switcher's (they start windows, create folders and hand out other windows' logins,
 * and `/system/remote` reaches the computers this one is paired with),
 * never `/os/` (Show in Finder and Open act on this computer's desktop), never a profile's edits or sign-outs
 * (Settings offers them on this computer's page only; a device picks accounts but deletes nothing).
 */
export const goodPath = (p: unknown): p is string =>
  typeof p === 'string' && p.length <= 8192 && /^\/[\x21-\x7e]*$/.test(p) && !/[\\#]/.test(p) && goodRoute(unprefixed(p));

/** the path below an agent's prefix (`/a/<id>`), which the window answers as if it came at the top (http.ts agentPrefix) */
export const unprefixed = (p: string): string => agentPrefix(p)?.rest ?? p;

const goodRoute = (p: string): boolean => !p.startsWith('//') && !/^\/(control|remote)(\/|\?|$)/i.test(p)
  && !/^\/system\/(projects|folders|agents|remote)(\/|\?|$)/i.test(p) // `remote` opens proxies to other computers
  && !/^\/(os|system\/shortcut)(\/|\?|$)/i.test(p) // Show in Finder / Open, and the app icon, act on this computer's desktop
  && !/^\/system\/profiles\/(save|move|delete|(logins|codex)\/remove|omp\/logout)(\/|\?|$)/i.test(p); // profile edits and sign-outs

/** A name to show and save: control and bidi-override characters dropped, at most 64 characters; none when nothing is left. */
export function cleanName(raw: string): string | undefined {
  const n = [...raw.replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '').trim()].slice(0, 64).join('').trim();
  return n || undefined;
}

/** What this computer calls itself, for the phone's host label: `os.hostname()` without a trailing `.local`, cleaned. */
export function computerName(raw: string = os.hostname()): string | undefined {
  return cleanName(cleanName(raw)?.replace(/\.local$/i, '') ?? '');
}

/**
 * The ids of a list of windows: `windowKey(provider, root)`. A folder may have several agents of one kind, on one
 * server or two: the first of the lowest port keeps the bare id, the first of another port gets `<id>:<port>`, any
 * later one of a port `<id>:<agent>`. Every phone sees the same ids.
 */
function windowIds(list: readonly Pick<HostWindow, 'port' | 'provider' | 'root' | 'agent'>[]): string[] {
  const keys = list.map((w) => windowKey(w.provider, w.root));
  const lowest = new Map<string, number>();
  list.forEach((w, i) => lowest.set(keys[i]!, Math.min(w.port, lowest.get(keys[i]!) ?? Infinity)));
  const seen = new Set<string>();
  return list.map((w, i) => {
    const key = keys[i]!, at = `${key}:${w.port}`;
    if (seen.has(at) && w.agent) return `${key}:${w.agent}`;
    seen.add(at);
    return lowest.get(key) === w.port ? key : at;
  });
}

/** A folder a project can be: not the home folder or a file system root, which the launcher and the switcher refuse. */
const projectFolder = (root: string): boolean => {
  try {
    return !notAProject(realpathNative(root), root);
  } catch {
    return false;
  }
};

/**
 * The switcher's Recent that no window shows (`shown`), newest first, one per folder (its newest launch), as the
 * switcher lists it (recent.ts, hidden ones out).
 */
function recentRows(shown: readonly { root: string }[]): HostRecent[] {
  const base = stateBaseDir();
  const icons = new ProjectIconStore({ dir: path.join(base, 'project-icons') });
  const profiles = new ProfileStore(base);
  const taken = new Set(shown.map((w) => wirePath(w.root)));
  const out: HostRecent[] = [];
  for (const e of readRecent(base)) {
    if (out.length === RECENT_LISTED) break;
    if (taken.has(wirePath(e.root)) || !projectFolder(e.root)) continue;
    taken.add(wirePath(e.root));
    const profile = profiles.tagOf(e.root);
    out.push({ ...e, icon: icons.versionOrNull(e.root), ...(profile ? { profile } : {}) });
  }
  return out;
}

export type DeviceOptions = {
  hostKey: KeyPair;
  /** one Noise message to the phone */
  send: (b: Buffer) => void;
  /** the connection must go (a failed handshake, a bad message): the connector closes the relay conn */
  drop: () => void;
  windows: Windows;
  /** the pairing in flight (or just used), if any */
  pairing: () => { secret: Buffer } | null;
  /** an unlisted phone proved the pairing code: false refuses it (the code was already used) */
  onPaired: (pub: Buffer, name?: string) => boolean;
  isListed: (pub: Buffer) => boolean;
  /** the device hash the relay announced for this conn: the phone's Noise key must be the one it names */
  deviceHash?: string;
  /** the computer's name, sent in the welcome so the phone can label this host (default: `computerName()`) */
  hostName?: string;
  /** the way into a running server that the `open` stream takes (default: attach.ts `attachAgent`) */
  attach?: typeof attachAgent;
  /** how the `close` stream closes an agent (default: projects.ts `stopAt`) */
  stop?: typeof stopAt;
  /** for tests: BEAT_MS */
  beatMs?: number;
};

/** A socket from another device never follows the launcher (`go=1`): only a page on this computer is moved. */
export function forwardedWsPath(p: string): string {
  const q = p.indexOf('?');
  if (q < 0) return p;
  const params = new URLSearchParams(p.slice(q + 1));
  params.delete('go');
  const rest = params.toString();
  return rest ? `${p.slice(0, q)}?${rest}` : p.slice(0, q);
}

export class DeviceChannel {
  #o: DeviceOptions;
  #hs: Handshake | undefined;
  #tx: CipherState | undefined;
  #rx: CipherState | undefined;
  #mux: Mux | undefined;
  #pub: Buffer | undefined;
  #dead = false;
  #cleanups = new Set<() => void>();
  /** the host streams' looks, for a change the windows do not announce (an agent opened in a running server) */
  #looks = new Set<() => void>();
  /** what the host stream listed last: all that `open` opens and `close` closes */
  #recent: HostRecent[] = [];
  #shown: HostWindow[] = [];

  constructor(o: DeviceOptions) {
    this.#o = o;
    this.#hs = Handshake.responder({ s: o.hostKey, prologue: PROLOGUE });
  }

  get devicePub(): Buffer | undefined {
    return this.#pub;
  }

  /** what this phone's streams hold for it, waiting for its credit (bounded by pausing the windows) */
  get queuedBytes(): number {
    return this.#mux?.queuedBytes ?? 0;
  }

  receive(b: Buffer): void {
    if (this.#dead) return;
    try {
      if (this.#hs) return this.#handshake(b);
      this.#mux!.receive(this.#rx!.decrypt(b));
    } catch {
      this.#fail();
    }
  }

  /** Tears the channel down: every stream and its upstream connection closes; nothing more is sent. */
  close(): void {
    if (this.#dead) return;
    this.#dead = true;
    this.#mux?.close(UNREACHABLE, 'channel closed');
    for (const c of [...this.#cleanups]) c();
  }

  #fail(): void {
    if (this.#dead) return;
    this.close();
    this.#o.drop();
  }

  #handshake(b: Buffer): void {
    const hs = this.#hs!;
    const payload = JSON.parse(hs.readMessage(b).toString('utf8')) as { v?: unknown; name?: unknown; pair?: unknown };
    const pub = hs.remoteStatic!;
    if (payload?.v !== 1) return this.#fail();
    if (this.#o.deviceHash !== undefined && deviceHash(pub) !== this.#o.deviceHash) return this.#fail();
    const name = typeof payload.name === 'string' ? cleanName(payload.name) : undefined;
    if (!this.#o.isListed(pub)) {
      const p = this.#o.pairing();
      if (!p || typeof payload.pair !== 'string') return this.#fail();
      let proof: Buffer;
      try {
        proof = fromB64u(payload.pair, 32);
      } catch {
        return this.#fail();
      }
      if (!timingSafeEqual(proof, pairProof(p.secret, pub))) return this.#fail();
      if (!this.#o.onPaired(pub, name)) return this.#fail();
    }
    this.#pub = pub;
    const host = this.#o.hostName ?? computerName();
    const reply = hs.writeMessage(Buffer.from(JSON.stringify({ v: 1, ok: true, ...(host ? { host } : {}) })));
    const { send, recv } = hs.split();
    this.#hs = undefined;
    this.#tx = send;
    this.#rx = recv;
    this.#mux = new Mux({
      send: (plain) => {
        if (this.#dead) return;
        if (plain.length > MAX_PLAINTEXT) throw new Error('frame too large');
        this.#o.send(this.#tx!.encrypt(plain));
      },
      onOpen: (s, open) => this.#open(s, open),
      onFail: () => this.#fail(),
    });
    this.#o.send(reply);
  }

  #track(s: Stream, cleanup: () => void): void {
    this.#cleanups.add(cleanup);
    s.once('close', () => {
      this.#cleanups.delete(cleanup);
      cleanup();
    });
  }

  #open(s: Stream, open: unknown): void {
    try {
      this.#openKind(s, open);
    } catch {
      s.close(BAD_FRAME, 'bad request'); // one bad stream, not the channel
    }
  }

  #openKind(s: Stream, open: unknown): void {
    const o = (open && typeof open === 'object' ? open : {}) as { kind?: unknown; port?: unknown; path?: unknown; method?: unknown; headers?: unknown; root?: unknown; provider?: unknown; session?: unknown; agent?: unknown };
    if (o.kind === 'host') return this.#hostStream(s);
    if (o.kind === 'open') return this.#openStream(s, o.root, o.provider, o.session);
    if (o.kind === 'close') return this.#closeStream(s, o.port, o.agent);
    if (o.kind !== 'ws' && o.kind !== 'http' && o.kind !== 'public') return s.close(BAD_FRAME, 'unknown stream kind');
    if (!goodPath(o.path)) return s.close(BAD_FRAME, 'bad path');
    const w = typeof o.port === 'number' ? this.#o.windows.get(o.port) : undefined;
    if (!w) return s.close(UNKNOWN_WINDOW, 'no such window');
    if (o.kind === 'ws') {
      if (!/^\/ws(\?|$)/.test(unprefixed(o.path))) return s.close(BAD_FRAME, 'bad path');
      return this.#wsStream(s, w, forwardedWsPath(o.path));
    }
    const method = typeof o.method === 'string' ? o.method.toUpperCase() : '';
    if (!METHODS.has(method)) return s.close(BAD_FRAME, 'bad method');
    // a request without the window's credentials (what it serves anyone: the app shell), for a desktop proxy's
    // page that has not logged in to it yet
    const anon = o.kind === 'public';
    if (anon && method !== 'GET' && method !== 'HEAD') return s.close(BAD_FRAME, 'bad method');
    const headers: Record<string, string> = {};
    if (o.headers && typeof o.headers === 'object') {
      for (const [k, v] of Object.entries(o.headers as Record<string, unknown>)) {
        if (typeof v === 'string' && FORWARDED.includes(k.toLowerCase())) headers[k.toLowerCase()] = v;
      }
    }
    this.#httpStream(s, w, method, o.path, headers, anon);
  }

  #hostStream(s: Stream): void {
    let last = '';
    const push = async () => {
      const list = this.#o.windows.list();
      // each server's agents, read under their prefix
      const each = await Promise.all(list.map((w) => serverAgents(w.port, w.bearer, fetch, 2000)));
      const tops = each.map((x) => x.top);
      if (s.closed) return;
      const fields = (info: Record<string, unknown>) => Object.fromEntries(HOST_WINDOW_INFO.filter((k) => info[k] !== undefined).map((k) => [k, info[k]]));
      // an agent that went between the two reads, or answers no folder, is left out until the next look
      const answered = each.map((x) => x.agents.filter(({ info }) => info && typeof info.root === 'string') as { id: string; provider: AgentProvider; info: Record<string, unknown> & { root: string } }[]);
      // one row per agent of every server, each under its prefix and keyed by its folder
      // a server that answers with no agent (its last one closed) has nothing open: it is left out; one whose
      // agents could not be read is listed by itself
      const shown = list.flatMap((w, i): (Pick<HostWindow, 'port' | 'agent' | 'provider' | 'root'> & { info?: Record<string, unknown> })[] => {
        if (answered[i]!.length) return answered[i]!.map(({ id, provider, info }) => ({ port: w.port, agent: id, provider, root: info.root, info }));
        return Array.isArray(tops[i]?.agents) && !(tops[i]!.agents as unknown[]).length ? [] : [{ port: w.port, provider: SERVER_PROVIDER, root: w.root }];
      });
      const ids = windowIds(shown);
      const windows = (this.#shown = shown.map(({ info, ...w }, i): HostWindow => ({ id: ids[i]!, ...w, ...(info ? fields(info) : {}) })));
      // with no server, nothing could open a recent folder: none is listed
      const recent = (this.#recent = list.length ? recentRows(shown) : []);
      const m = JSON.stringify({ t: 'windows', windows, recent, protocol: PROTOCOL } satisfies HostStreamMessage);
      if (m === last) return;
      last = m;
      s.write(Buffer.from(m));
    };
    const onChange = () => void push();
    this.#o.windows.on('change', onChange);
    this.#looks.add(onChange);
    const timer = setInterval(onChange, INFO_MS);
    this.#track(s, () => {
      clearInterval(timer);
      this.#o.windows.off('change', onChange);
      this.#looks.delete(onChange);
    });
    s.ondata = () => {}; // the phone sends nothing here
    void push();
  }

  /**
   * A folder of the host stream's `recent` opens as an agent of the first running server, the way the launcher
   * and the switcher open one (attach.ts, the server's /control/open), and goes on the Recent list again as their launch
   * does. With `session` (a session's id, or `new`), one more agent of a folder that is open, on that session: the
   * agent that has it already answers instead. Only a folder and agent the host stream listed last: what the phone can
   * open is what it was shown; any other ask is refused before anything starts.
   */
  #openStream(s: Stream, root: unknown, provider: unknown, session: unknown): void {
    s.ondata = () => {}; // the ask is the OPEN alone
    if (session !== undefined && session !== 'new' && !isSessionId(session)) return s.close(BAD_FRAME, 'bad session');
    const listed: readonly { root: string; provider: AgentProvider }[] = session === undefined ? this.#recent : this.#shown;
    const e = listed.find((x) => x.root === root && x.provider === provider);
    if (!e) return s.close(BAD_FRAME, 'not a listed folder');
    const how = session === undefined || session === 'new' ? {} : { session };
    (this.#o.attach ?? attachAgent)({ root: e.root, provider: e.provider, mode: session === 'new' ? 'new' : 'resume', show: false, ...how }).then((a) => {
      if (this.#dead || s.closed) return; // the phone went: nothing of it is recorded
      if (!a) return s.close(UNREACHABLE, 'no running server');
      const base = stateBaseDir();
      rememberAgent(base, e.root, e.provider);
      recordRecent(base, e.root, e.provider);
      for (const look of this.#looks) look();
      s.write(Buffer.from(JSON.stringify({ port: a.port, agent: a.agent } satisfies HostOpenAnswer)));
      s.end();
      // only the server's own refusal: an error here could name this computer's files
    }, (err: unknown) => s.close(UNREACHABLE, err instanceof OpenRefused ? err.message : 'the folder did not open'));
  }

  /** An agent the host stream listed last closes, as with ✕ in the switcher; its session stays. */
  #closeStream(s: Stream, port: unknown, agent: unknown): void {
    s.ondata = () => {}; // the ask is the OPEN alone
    const w = this.#shown.find((x) => x.agent !== undefined && x.port === port && x.agent === agent);
    if (!w) return s.close(BAD_FRAME, 'not a listed agent');
    (this.#o.stop ?? stopAt)({ provider: w.provider, port: w.port, root: w.root, agent: w.agent! }).then((r) => {
      if ('error' in r) return s.close(UNREACHABLE, r.error);
      for (const look of this.#looks) look();
      s.end();
    }, () => s.close(UNREACHABLE, 'the agent did not close'));
  }

  #wsStream(s: Stream, w: ProvedWindow, path: string): void {
    const up = new WebSocket(`ws://127.0.0.1:${w.port}${path}`, { headers: { authorization: w.bearer }, perMessageDeflate: false });
    const opened = new Promise<boolean>((r) => {
      up.once('open', () => r(true));
      up.once('close', () => r(false));
    });
    up.on('unexpected-response', (_req, res) => {
      res.resume();
      if (res.statusCode === 401) void this.#o.windows.reprove(w.port);
      s.close(UNKNOWN_WINDOW, 'the window refused the connection');
      up.terminate();
    });
    let wasOpen = false;
    up.once('open', () => (wasOpen = true));
    // after the open, an error is the window going away (a reset before the close frame)
    up.on('error', () => s.close(wasOpen ? UNKNOWN_WINDOW : UNREACHABLE, wasOpen ? 'the window has gone' : 'the window could not be reached'));
    // A paused socket reads nothing, the window's ping included, and the window ends a socket whose ping got no pong: while
    // the phone is only slow (a long history over a weak link) the pong is sent unasked.
    let beat: NodeJS.Timeout | undefined;
    const resume = () => {
      clearInterval(beat);
      beat = undefined;
      up.resume();
    };
    up.on('message', (data: Buffer, binary: boolean) => {
      if (s.write(data, binary) || s.closed) return;
      up.pause();
      beat ??= setInterval(() => up.pong(undefined, undefined, () => {}), this.#o.beatMs ?? BEAT_MS).unref();
    });
    s.on('drain', resume);
    up.on('close', (code: number, reason: Buffer) => s.close(code === 1005 || code === 1006 ? UNKNOWN_WINDOW : code, reason.toString() || undefined));
    s.ondata = async (chunk, fin, binary) => {
      if (!(await opened) || up.readyState !== WebSocket.OPEN) return;
      await new Promise<void>((r) => up.send(chunk, { binary, fin }, () => r()));
    };
    this.#track(s, () => {
      resume(); // the closing handshake ends when the window's answer is read
      if (up.readyState === WebSocket.OPEN) up.close(1000);
      else up.terminate();
    });
  }

  #httpStream(s: Stream, w0: ProvedWindow, method: string, path: string, headers: Record<string, string>, anon: boolean): void {
    const parts: Buffer[] = [];
    let size = 0;
    let req: http.ClientRequest | undefined;
    s.ondata = (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) return s.close(TOO_LARGE, 'request body too large');
      parts.push(chunk);
    };
    this.#track(s, () => req?.destroy());
    const send = (w: ProvedWindow, retried: boolean) => {
      const body = Buffer.concat(parts);
      const h: Record<string, string> = { ...headers, ...(anon ? {} : { authorization: w.bearer }), host: `127.0.0.1:${w.port}` };
      if (method !== 'GET' && method !== 'HEAD') h.origin = `http://127.0.0.1:${w.port}`;
      if (body.length > 0 || (method !== 'GET' && method !== 'HEAD')) h['content-length'] = String(body.length);
      try {
        req = http.request({ host: '127.0.0.1', port: w.port, method, path, headers: h }, (res) => this.#answer(s, res, w, retried || anon, send));
      } catch {
        return s.close(BAD_FRAME, 'bad request');
      }
      req.on('error', (e: NodeJS.ErrnoException) => {
        if (s.closed) return;
        // only a refused connection is sure to have done nothing: a reset may come after the window acted on it
        if (!retried && e.code === 'ECONNREFUSED') {
          void this.#o.windows.reprove(w.port).then((again) => (s.closed ? undefined : again ? send(again, true) : s.close(UNKNOWN_WINDOW, 'the window has gone')));
        } else s.close(UNREACHABLE, 'the window could not be reached');
      });
      req.end(body);
    };
    s.once('end', () => {
      if (!s.closed) send(w0, false);
    });
  }

  #answer(s: Stream, res: http.IncomingMessage, w: ProvedWindow, retried: boolean, send: (w: ProvedWindow, retried: boolean) => void): void {
    if (res.statusCode === 401 && !retried) {
      res.resume();
      void this.#o.windows.reprove(w.port).then((again) => {
        if (s.closed) return;
        if (again) send(again, true);
        else s.close(UNKNOWN_WINDOW, 'the window has gone');
      });
      return;
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers)) {
      if (v !== undefined && !DROPPED.has(k)) out[k] = Array.isArray(v) ? v.join(', ') : v;
    }
    s.head({ status: res.statusCode ?? 502, headers: out });
    res.on('data', (c: Buffer) => {
      if (!s.write(c)) res.pause();
    });
    s.on('drain', () => res.resume());
    res.on('end', () => s.end());
    res.on('error', () => s.close(UNREACHABLE, 'the response broke off'));
  }
}
