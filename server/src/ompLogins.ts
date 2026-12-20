// omp's provider accounts, through its RPC mode: a short-lived `omp --mode rpc` in the profile's omp folder, NDJSON commands
// in, `response` and `extension_ui_request` frames out. omp keeps the accounts; Nota Bene records none of them.
import { spawn, type ChildProcess } from 'node:child_process';
import readline from 'node:readline';
import type { OmpAccount, OmpInventory, OmpProvider } from '@nota-bene/shared';
import { agentSpawn } from './agent/bin.ts';
import { LOGIN_MS } from './agent/claude/login.ts';
import { array, record, string } from './agent/json.ts';
import { HIDDEN, killTree } from './platform.ts';
import type { ProfileId } from './profiles.ts';

const LIST_MS = 10_000;
const LOGOUT_MS = 15_000;
/** how long a profile's inventory holds: Settings reads it on every focus, and each read spawns omp */
const CACHE_MS = 15_000;
/** an omp that has not ended this long after SIGTERM is killed */
const KILL_MS = 1000;
/** the dialogs a sign-in may open besides a code's: none of them is shown here */
const DIALOGS = new Set(['select', 'confirm', 'editor', 'form', 'ask']);

type Frame = Record<string, unknown>;

/** One omp process in RPC mode; `missing`: the binary is not there. */
class OmpRpc {
  private readonly child: ChildProcess;
  private readonly pending = new Map<string, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
  private next = 0;
  private ended: Error | null = null;
  private ui: (f: Frame) => void = () => {};
  private killTimer: NodeJS.Timeout | undefined;

  constructor(command: string, args: string[], env: Record<string, string>) {
    const run = agentSpawn(command, [...args, '--mode', 'rpc', '--no-session']);
    // a group of its own: the close ends what omp started too (MCP servers, extensions)
    this.child = spawn(run.command, run.args, {
      ...HIDDEN, stdio: ['pipe', 'pipe', 'ignore'], detached: process.platform !== 'win32', windowsVerbatimArguments: run.windowsVerbatimArguments,
      env: { ...process.env, ...env, ...run.env },
    });
    this.child.on('error', (e) => this.end(e));
    this.child.on('exit', () => this.end(new Error('omp exited')));
    this.child.on('close', () => {
      clearTimeout(this.killTimer);
      // omp may exit while a process it started ignores SIGTERM
      if (process.platform !== 'win32' && this.child.pid) { try { killTree(this.child.pid, 'SIGKILL'); } catch { /* the group is gone */ } }
    });
    this.child.stdin!.on('error', () => {}); // EPIPE once it is gone: the exit says why
    readline.createInterface({ input: this.child.stdout! }).on('line', (line) => {
      let f: Frame;
      try { f = record(JSON.parse(line)); } catch { return; }
      if (f.type === 'response' && typeof f.id === 'string') {
        const p = this.pending.get(f.id);
        this.pending.delete(f.id);
        if (f.success === true) p?.ok(f.data);
        else p?.fail(new Error(string(f.error) || `omp refused ${string(f.command)}`));
      } else if (f.type === 'extension_ui_request') this.ui(f);
    });
  }

  private end(e: Error): void {
    this.ended ??= e;
    for (const p of this.pending.values()) p.fail(this.ended);
    this.pending.clear();
  }

  get missing(): boolean {
    return (this.ended as NodeJS.ErrnoException | null)?.code === 'ENOENT';
  }

  request(type: string, fields: Frame = {}): Promise<unknown> {
    if (this.ended) return Promise.reject(this.ended);
    const id = `nb${++this.next}`;
    return new Promise((ok, fail) => {
      this.pending.set(id, { ok, fail });
      this.send({ id, type, ...fields });
    });
  }

  send(f: Frame): void {
    if (!this.ended) this.child.stdin!.write(`${JSON.stringify(f)}\n`);
  }

  onUi(fn: (f: Frame) => void): void {
    this.ui = fn;
  }

  close(): void {
    this.end(new Error('omp was closed'));
    const pid = this.child.pid;
    if (!pid || this.child.exitCode !== null || this.child.signalCode !== null || this.killTimer) return;
    const kill = (signal: NodeJS.Signals) => { try { killTree(pid, signal); } catch { /* already gone */ } };
    kill('SIGTERM');
    if (process.platform === 'win32') return; // taskkill /F ended the tree
    this.killTimer = setTimeout(() => kill('SIGKILL'), KILL_MS);
    this.killTimer.unref();
  }
}

/** `p` within `ms`, else the reason. */
async function inTime<T>(ms: number, p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error('omp did not answer in time')), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** `p` within `ms`, else the reason; `rpc` closes either way. */
async function within<T>(rpc: OmpRpc, ms: number, p: Promise<T>): Promise<T> {
  try {
    return await inTime(ms, p);
  } finally {
    rpc.close();
  }
}

/** Whether `url` opens a web page; a provider's link goes into the page's <a href>. */
const webPage = (url: string): boolean => { try { return /^https?:$/.test(new URL(url).protocol); } catch { return false; } };

const providersOf = (data: unknown): OmpProvider[] =>
  array(record(data).providers).map(record).filter((p) => string(p.id)).map((p) => ({ id: string(p.id), name: string(p.name) || string(p.id) }));

const accountsOf = (data: unknown, providerId: string): OmpAccount[] =>
  array(record(data).accounts).map(record).filter((a) => typeof a.credentialId === 'string' || typeof a.credentialId === 'number').map((a) => ({
    providerId: string(a.provider) || providerId, credentialId: a.credentialId as string | number, label: string(a.label),
    ...(string(a.detail) ? { detail: string(a.detail) } : {}), ...(string(a.type) ? { type: string(a.type) } : {}), active: a.active === true,
  }));

/**
 * What a sign-in opens: `url` the link (omp's `launchUrl` when it gives one), null when omp signed in without one;
 * `page` the provider's own page when the link only leads there (a loopback launcher); `instructions` what omp says to do
 * there, such as a device code to type.
 */
export type OmpLink = { url: string | null; page?: string; instructions?: string };

function linkOf(f: Frame): OmpLink {
  const url = string(f.url), launch = string(f.launchUrl), instructions = string(f.instructions);
  return { url: launch || url, ...(launch && url && url !== launch && webPage(url) ? { page: url } : {}), ...(instructions ? { instructions } : {}) };
}

export class OmpLogins {
  private readonly env: (id: ProfileId) => Record<string, string>;
  private readonly command: string;
  private readonly prefix: string[];
  private readonly timeoutMs: number;
  private readonly cacheMs: number;
  private readonly kept = new Map<ProfileId, { at: number; inventory: Promise<OmpInventory | null> }>();
  /** the sign-in under way: a provider takes its browser callback on its own port, so one at a time in the process */
  private signIn: { id: ProfileId; code(value: string): Promise<void>; stop(): void } | null = null;

  /** `env`: what omp runs with for a profile (its folder); `command`, `args`: the binary (tests); `timeoutMs`: a list's or a
   *  link's wait; `cacheMs`: how long an inventory holds */
  constructor(o: { env: (id: ProfileId) => Record<string, string>; command?: string; args?: string[]; timeoutMs?: number; cacheMs?: number }) {
    this.env = o.env;
    this.command = o.command ?? process.env.NOTA_BENE_OMP ?? 'omp';
    this.prefix = o.args ?? [];
    this.timeoutMs = o.timeoutMs ?? LIST_MS;
    this.cacheMs = o.cacheMs ?? CACHE_MS;
  }

  private rpc(id: ProfileId): OmpRpc {
    return new OmpRpc(this.command, this.prefix, this.env(id));
  }

  /** Profile `id`'s providers and the accounts omp keeps for them; null when omp is not installed. Read again once `cacheMs`
   *  has passed, or after a sign-in or sign-out here. */
  inventory(id: ProfileId): Promise<OmpInventory | null> {
    const k = this.kept.get(id);
    if (k && Date.now() - k.at < this.cacheMs) return k.inventory;
    const entry = { at: Date.now(), inventory: this.read(id) };
    this.kept.set(id, entry);
    entry.inventory.catch(() => { if (this.kept.get(id) === entry) this.kept.delete(id); });
    return entry.inventory;
  }

  private async read(id: ProfileId): Promise<OmpInventory | null> {
    const rpc = this.rpc(id);
    try {
      return await within(rpc, this.timeoutMs, (async () => {
        const providers = providersOf(await rpc.request('get_login_providers'));
        const lists = await Promise.all(providers.map((p) => rpc.request('get_logout_accounts', { providerId: p.id }).then((d) => accountsOf(d, p.id), () => [])));
        return { providers, accounts: lists.flat() };
      })());
    } catch (e) {
      if (rpc.missing) return null;
      throw e;
    }
  }

  /**
   * Signs profile `id` into `provider`: omp's link (null when omp signed in without one). `ended` says how it went once
   * the link is out; a sign-in that fails before it rejects with omp's reason (a secret it asks only in its terminal names
   * `omp login <provider>`). A new sign-in ends this one, which says nothing.
   */
  async login(id: ProfileId, provider: string, ended: (e?: unknown) => void): Promise<OmpLink> {
    this.signIn?.stop();
    const rpc = this.rpc(id);
    let input: string | null = null;
    const codes: string[] = [];
    let linked!: (l: OmpLink) => void;
    const link = new Promise<OmpLink>((r) => { linked = r; });
    rpc.onUi((f) => {
      const method = string(f.method);
      if (method === 'open_url') linked(linkOf(f));
      else if (method === 'input') {
        input = string(f.id);
        const code = codes.shift();
        if (code !== undefined) answer(code);
      } else if (DIALOGS.has(method)) rpc.send({ type: 'extension_ui_response', id: f.id, cancelled: true });
    });
    const answer = (value: string) => {
      rpc.send({ type: 'extension_ui_response', id: input, value });
      input = null;
    };
    let timer: NodeJS.Timeout | undefined;
    let out = false;
    const done = rpc.request('login', { providerId: provider }).then(() => {}).finally(() => {
      clearTimeout(timer);
      if (this.signIn === entry) this.signIn = null;
      this.kept.delete(id);
      rpc.close();
    });
    const entry = {
      id,
      code: async (value: string) => {
        if (input !== null) answer(value); else codes.push(value);
        await done;
      },
      stop: () => { out = true; if (this.signIn === entry) this.signIn = null; rpc.close(); },
    };
    this.signIn = entry;
    timer = setTimeout(() => rpc.close(), LOGIN_MS);
    timer.unref();
    let first: OmpLink;
    try {
      first = await inTime(this.timeoutMs, Promise.race([link, done.then(() => ({ url: null }))]));
      if (first.url !== null && !webPage(first.url)) throw new Error(`omp's sign-in link is not a web page: ${first.url}`);
    } catch (e) {
      entry.stop();
      throw e;
    }
    done.then(() => { if (!out) ended(); }, (e: unknown) => { if (!out) ended(e); });
    return first;
  }

  /** Ends profile `id`'s sign-in under way, if it has one; it says nothing. */
  cancel(id: ProfileId): void {
    if (this.signIn?.id === id) this.signIn.stop();
  }

  /** Whether a sign-in of profile `id` is under way. */
  signingIn(id: ProfileId): boolean {
    return this.signIn?.id === id;
  }

  /** The code profile `id`'s sign-in asked for; answers once omp has signed in, or rejects with its reason. */
  async code(id: ProfileId, value: string): Promise<void> {
    if (this.signIn?.id !== id) throw new Error('no sign-in under way');
    await this.signIn.code(value);
  }

  /** Signs one account of profile `id` out of `provider`. */
  async logout(id: ProfileId, provider: string, credentialId: string | number): Promise<void> {
    const rpc = this.rpc(id);
    try {
      await within(rpc, LOGOUT_MS, rpc.request('logout', { providerId: provider, credentialId }));
    } finally {
      this.kept.delete(id);
    }
  }
}
