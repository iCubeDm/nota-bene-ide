// Remote access in the server. The server that holds `remote/host.lock` runs the connector (connector.ts) while a relay is
// saved and access is on, or while this computer is paired with another one as its device (issue 297); another server of
// the user runs none, and its state names the holder's port. The lock holds the holder's port: `nota-bene remote` (cli.ts)
// finds it there and calls the holder's /remote routes (routes.ts). The state goes to the page as the `remote` event.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { RemoteDevice, RemoteHost, RemoteState } from '@nota-bene/shared';
import { renderSVG } from 'uqr';
import { breakLock } from '../atomicFile.ts';
import { proveListener } from '../auth.ts';
import { readLock, takeLockFile } from '../runtime.ts';
import { stateBaseDir } from '../state.ts';
import { Connector, type PairOutcome } from './connector.ts';
import { pairHost } from './hostLink.ts';
import type { Computer } from '../projects.ts';
import {
  checkRelay, clearLastError, fingerprint, fromB64u, parseAccessKey, readAccessKey, readConfig, readDevices, readHosts, readLastError, removeHost, writeAccessKey,
  writeConfig, type Device, type Host, type RemoteConfig,
} from './store.ts';

export type { PairOutcome };

/** The lock of the server that runs remote access: `{version: its port, pid}`. */
export const hostLock = (): string => path.join(stateBaseDir(), 'remote', 'host.lock');

/** How often a server looks at its settings and, while another holds remote access, whether that one is gone. */
export const ENSURE_MS = 5000;
/** After a relay refusal for good (or a failed start), the next start waits this long: 1, 2, 5, then every 10 minutes. */
export const BACKOFF_MS = [60_000, 120_000, 300_000, 600_000];
const PROVE_MS = 1000;
const UNPROVED_PASSES = 3;

/** This server runs no connector: none is needed, it could not start, or another server holds remote access. */
export class NotRunning extends Error {
  constructor() { super('remote access is not running in this server'); }
}

export type PairCode = { uri: string; qr: string; hostFingerprint: string; expiresAt: number };

/** A readable access key is saved. Nothing is created to find out; a broken file (mode, owner) counts as none, so the tab
 * asks for the key again, and saving it rewrites the file. */
function hasAccessKey(): boolean {
  if (!fs.existsSync(path.join(stateBaseDir(), 'remote', 'access-key'))) return false;
  try {
    return readAccessKey() !== null;
  } catch {
    return false;
  }
}

/**
 * The previous release ran the connector as a process of its own, which the servers in the registry keep from ever
 * exiting: it is asked to stop through its control socket (its pipe on Windows takes a handshake, so it stays until the
 * user signs out). Remove at the next release cleanup.
 */
function stopPreviousRelease(): void {
  const sock = path.join(stateBaseDir(), 'remote', 'control.sock');
  if (process.platform === 'win32' || !fs.existsSync(sock)) return;
  const s = net.connect(sock, () => s.end('{"op":"stop"}\n'));
  s.on('error', () => {});
}

const savedDevice =(d: Device): RemoteDevice => ({ id: d.id, ...(d.name ? { name: d.name } : {}), fingerprint: fingerprint(fromB64u(d.pub, 32)), online: false, pairedAt: d.addedAt });
const savedHost = (h: Host): RemoteHost => ({ id: h.id, ...(h.name ? { name: h.name } : {}), fingerprint: fingerprint(fromB64u(h.pub, 32)), state: 'connecting', pairedAt: h.addedAt });

/** A state file's list; a broken file (reported where it is used) lists nothing. */
function listed<T>(read: () => T[]): T[] {
  try {
    return read();
  } catch {
    return [];
  }
}

/** The relay the connector should be a host on: none while access is off. */
const hostRelay = (c: RemoteConfig): string | null => (c.enabled !== false ? c.relay ?? null : null);

/** Events: `state(RemoteState)` when it changes, `pair(PairOutcome)`, `warn(message)`. */
export class RemoteKeeper extends EventEmitter {
  #pollMs: number;
  #now: () => number;
  #port = 0;
  #timer: NodeJS.Timeout | undefined;
  #pass: Promise<RemoteState> | undefined;
  #state: RemoteState = {
    configured: false, enabled: true, running: false, online: false, relay: null, hostFingerprint: null, devices: [],
    pairing: null, lastError: null, startError: null, accessKey: false, hosts: [], elsewhere: null,
  };
  #last = '';
  #warned = '';
  #held = false;
  /** the port of the server that holds remote access, when another one does */
  #elsewhere: number | null = null;
  #connector: Connector | undefined;
  /** the relay the connector is a host on */
  #relay: string | null = null;
  #failures = 0;
  #retryAt = 0;
  #startError: string | null = null;
  #stopped = false;
  /** the connector a pass is starting: the routes do not reach it yet, but `stop` must */
  #starting: Connector | undefined;
  /** the other holder's lock, and how many passes in a row its port proved nothing */
  #unproved = { lock: '', passes: 0 };

  constructor(o: { pollMs?: number; now?: () => number } = {}) {
    super();
    this.#pollMs = o.pollMs ?? ENSURE_MS;
    this.#now = o.now ?? Date.now;
  }

  /** `port`: this server's, which the lock names. */
  start(port: number): void {
    this.#port = port;
    this.#stopped = false;
    void this.refresh();
    this.#timer = setInterval(() => void this.refresh(), this.#pollMs);
    this.#timer.unref();
  }

  /** Stops the connector (one still starting goes no further) and lets another server take remote access; resolves once the pass in flight is over. */
  stop(): Promise<void> {
    this.#stopped = true;
    clearInterval(this.#timer);
    this.#stopConnector();
    this.#starting?.stop().catch((e: Error) => this.#warn(e.message));
    if (this.#held) {
      this.#held = false;
      const l = readLock(hostLock());
      if (l && l !== 'stale' && l.pid === process.pid && l.version === String(this.#port)) fs.rmSync(hostLock(), { force: true });
    }
    return this.#pass?.then(() => {}) ?? Promise.resolve();
  }

  state(): RemoteState {
    return this.#state;
  }

  /** One pass now: take the lock if it is free, run or stop the connector as the settings say, and compute the state. */
  refresh(): Promise<RemoteState> {
    this.#pass ??= this.#ensure().finally(() => (this.#pass = undefined));
    return this.#pass;
  }

  /** Saves the relay, the switch and the access key, then acts on them: a new access key reconnects at once. */
  async setConfig(c: RemoteConfig & { accessKey?: string | null }): Promise<{ state: RemoteState }> {
    const { accessKey, ...cfg } = c;
    if (cfg.relay !== undefined) checkRelay(cfg.relay);
    if (typeof accessKey === 'string') parseAccessKey(accessKey);
    await this.#pass;
    this.#refuseElsewhere();
    if (Object.keys(cfg).length) writeConfig({ ...readConfig(), ...cfg });
    if (accessKey !== undefined) writeAccessKey(accessKey);
    clearLastError();
    this.#failures = 0;
    this.#retryAt = 0;
    this.#startError = null;
    if (accessKey !== undefined) this.#connector?.reconnect();
    return { state: await this.refresh() };
  }

  /** Starts a pairing (a running one is replaced). Its outcome comes as `pair`. */
  async pair(): Promise<PairCode> {
    const code = this.#running().pair();
    void this.refresh();
    // dark on its own white in every theme, with a quiet zone a phone camera finds
    return { ...code, qr: renderSVG(code.uri, { border: 2 }) };
  }

  cancelPair(): void {
    this.#connector?.cancelPair();
    void this.refresh();
  }

  /** Pairs with another computer by its code (issue 297), saves it, and links it. */
  async connect(code: string): Promise<RemoteHost> {
    this.#refuseElsewhere();
    let h: Host;
    try {
      h = await pairHost(code);
    } finally {
      // also after a failure: a link that gave up (revoked, then paired again) starts over
      this.#syncHosts(true);
    }
    const s = await this.refresh();
    return s.hosts?.find((x) => x.id === h.id) ?? savedHost(h);
  }

  /** Forgets a paired computer; its link stops. */
  async forget(id: string): Promise<{ ok: boolean; error?: string }> {
    this.#refuseElsewhere();
    let h: Host | null;
    try {
      h = removeHost(id);
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
    if (!h) return { ok: false, error: `no paired computer ${id}` };
    await this.refresh();
    return { ok: true };
  }

  /** The paired computers online and their windows (issue 297), for the switcher. */
  async computers(): Promise<Computer[]> {
    return this.#connector?.computers() ?? [];
  }

  /** A desktop proxy of that window of a paired computer (proxy.ts): the URL that logs a tab in there, or why not. */
  openWindow(host: string, port: number, agent?: string): Promise<{ url: string } | { error: string }> {
    return this.#running().openProxy(host, port, agent);
  }

  async revoke(id: string): Promise<{ ok: true; device: RemoteDevice } | { ok: false; error: string }> {
    const r = this.#running().revoke(id);
    void this.refresh();
    return r;
  }

  #running(): Connector {
    if (!this.#connector) throw new NotRunning();
    return this.#connector;
  }

  /** What another server holds is changed there: its connector would not act on it here. */
  #refuseElsewhere(): void {
    if (!this.#held && this.#elsewhere !== null) throw new NotRunning();
  }

  #syncHosts(retry = false): void {
    try {
      this.#connector?.syncHosts({ retry });
    } catch (e) {
      this.#warn((e as Error).message);
    }
  }

  async #ensure(): Promise<RemoteState> {
    try {
      const dir = path.join(stateBaseDir(), 'remote');
      // never set up: nothing to run, and nothing is created by asking (a connector needs a saved relay or a paired computer)
      const setUp = fs.existsSync(path.join(dir, 'config.json')) || fs.existsSync(path.join(dir, 'hosts.json'));
      // another server took the lock while this one did not answer (paused, a sleeping machine): it is that one's now
      if (this.#held && !this.#holdsLock()) {
        this.#stopConnector();
        this.#held = false;
      }
      if (setUp && this.#port && !this.#held && !this.#stopped) await this.#claim();
      const cfg = setUp ? readConfig() : {};
      if (this.#held && !this.#stopped) await this.#run(cfg);
      // online, a saved refusal is stale (one a replaced connector wrote, such as one of the previous release)
      if (this.#connector?.online && readLastError()) clearLastError();
      this.#publish(this.#compute(cfg, setUp));
    } catch (e) {
      this.#warn((e as Error).message);
    }
    return this.#state;
  }

  #holdsLock(): boolean {
    const l = readLock(hostLock());
    return !!l && l !== 'stale' && l.pid === process.pid && l.version === String(this.#port);
  }

  /** Takes the lock, unless a live server of this home holds it: then `#elsewhere` is that one's port. */
  async #claim(): Promise<void> {
    const lock = hostLock();
    for (let tries = 0; tries < 2; tries++) {
      if (takeLockFile(lock, String(this.#port))) {
        this.#held = true;
        this.#elsewhere = null;
        this.#unproved = { lock: '', passes: 0 };
        stopPreviousRelease();
        return;
      }
      let seen: string;
      try { seen = fs.readFileSync(lock, 'utf8'); } catch { continue; }
      const l = readLock(lock);
      const port = l && l !== 'stale' ? Number(l.version) : NaN;
      if (!Number.isInteger(port) || port <= 0) return; // being written: the next pass
      if (port !== this.#port) {
        if (await proveListener({ dial: port, timeoutMs: PROVE_MS }) !== null) {
          this.#unproved = { lock: '', passes: 0 };
          this.#elsewhere = port;
          return;
        }
        // a holder that does not answer may only be paused: its lock goes after it failed several passes in a row
        if (this.#unproved.lock !== seen) this.#unproved = { lock: seen, passes: 0 };
        if (++this.#unproved.passes < UNPROVED_PASSES) {
          this.#elsewhere = port;
          return;
        }
      }
      // its pid lives, but no server of this home answers on its port: a pid reused since that server ended
      breakLock(lock, seen);
    }
  }

  /** Runs the connector the settings ask for: none, one for the links only, or a host on the saved relay. */
  async #run(cfg: RemoteConfig): Promise<void> {
    const relay = hostRelay(cfg);
    const wanted = !!relay || readHosts().length > 0;
    if (this.#connector && (!wanted || this.#relay !== relay)) this.#stopConnector();
    if (this.#connector) return this.#syncHosts();
    if (!wanted || this.#now() < this.#retryAt) return;
    const c = new Connector(relay ? { relay } : {});
    c.on('log', (m: string) => console.log(`remote: ${m}`));
    c.on('warn', (m: string) => this.#warn(m));
    c.on('pair', (o: PairOutcome) => {
      this.emit('pair', o);
      void this.refresh();
    });
    for (const ev of ['online', 'offline']) c.on(ev, () => void this.refresh());
    c.on('fatal', () => {
      if (this.#connector !== c) return;
      this.#stopConnector();
      this.#backOff();
      void this.refresh();
    });
    this.#starting = c;
    try {
      await c.start();
    } catch (e) {
      c.stop().catch((x: Error) => this.#warn(x.message));
      this.#startError = (e as Error).message;
      this.#backOff();
      return;
    } finally {
      this.#starting = undefined;
    }
    // the routes reach it only once it started; a server that stopped or lost the lock meanwhile runs none
    if (this.#stopped || !this.#held) return void c.stop().catch((e: Error) => this.#warn(e.message));
    this.#connector = c;
    this.#relay = relay;
    this.#failures = 0;
    this.#startError = null;
  }

  #stopConnector(): void {
    const c = this.#connector;
    if (!c) return;
    this.#connector = undefined;
    this.#relay = null;
    c.stop().catch((e: Error) => this.#warn(e.message));
  }

  #backOff(): void {
    this.#failures++;
    this.#retryAt = this.#now() + BACKOFF_MS[Math.min(this.#failures - 1, BACKOFF_MS.length - 1)]!;
  }

  #compute(cfg: RemoteConfig, setUp: boolean): RemoteState {
    const c = this.#connector;
    return {
      configured: !!cfg.relay,
      enabled: cfg.enabled !== false,
      running: !!c,
      online: c?.online ?? false,
      relay: this.#relay ?? cfg.relay ?? null,
      hostFingerprint: c?.hostFingerprint ?? null,
      devices: !setUp ? [] : listed(() => (c ? c.devices() : readDevices().map(savedDevice))),
      pairing: c?.pairing ?? null,
      lastError: setUp ? readLastError() : null,
      startError: this.#startError,
      accessKey: hasAccessKey(),
      hosts: !setUp ? [] : listed(() => (c ? c.hosts() : readHosts().map(savedHost))),
      elsewhere: this.#held ? null : this.#elsewhere,
    };
  }

  #publish(s: RemoteState): void {
    this.#state = s;
    const j = JSON.stringify(s);
    if (j === this.#last) return;
    this.#last = j;
    this.emit('state', s);
  }

  #warn(m: string): void {
    if (m === this.#warned) return; // once per message, not every few seconds
    this.#warned = m;
    this.emit('warn', m);
  }
}
