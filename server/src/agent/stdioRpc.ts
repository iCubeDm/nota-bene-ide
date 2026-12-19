import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { HIDDEN, killTree } from '../platform.ts';
import { agentSpawn } from './bin.ts';
import { record } from './json.ts';

/** The agent's error answer to a request. */
export class RpcError extends Error {
  readonly code: number | undefined;
  readonly data: unknown;
  constructor(message: string, code?: number, data?: unknown) { super(message); this.code = code; this.data = data; }
}

export type RpcRequest = { id: string | number; method: string; params: Record<string, unknown> };
type Pending = { resolve(value: unknown): void; reject(error: Error): void; dispose(): void };
export type StdioRpcOptions = {
  /** the agent, as error messages call it */
  name: string; command: string; args: string[]; cwd?: string; env?: NodeJS.ProcessEnv;
  /** the `initialize` params */
  init: unknown;
  /** the agent waits for an `initialized` notification after its `initialize` answer */
  initialized?: boolean;
  /** every frame carries `jsonrpc: '2.0'` */
  jsonrpc?: boolean;
  /** ends the message about an agent that cannot be started */
  installHint?: string;
  timeoutMs?: number; maxFrameBytes?: number;
};

/** An owned agent process speaking JSON-RPC, one frame per line, on stdio. */
export class StdioRpc {
  /** the `initialize` result; requests wait for it */
  readonly ready: Promise<Record<string, unknown>>;
  readonly closed: Promise<void>;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Pending>();
  private readonly asks = new Map<string | number, AbortController>();
  private readonly notifications = new Set<(method: string, params: Record<string, unknown>) => void>();
  private handler: ((request: RpcRequest, signal: AbortSignal) => Promise<unknown>) | undefined;
  private ended: Error | undefined;
  private nextId = 0;
  private text = '';
  private readonly decoder = new StringDecoder('utf8');
  private readonly options: StdioRpcOptions;
  private readonly name: string;
  private readonly version: { jsonrpc?: '2.0' };
  private closeResolve!: () => void;
  private killTimer: NodeJS.Timeout | undefined;

  constructor(options: StdioRpcOptions) {
    this.options = options; this.name = options.name; this.version = options.jsonrpc ? { jsonrpc: '2.0' } : {};
    this.closed = new Promise((resolve) => { this.closeResolve = resolve; });
    const env = options.env ?? process.env;
    const run = agentSpawn(options.command, options.args, { env });
    this.child = spawn(run.command, run.args, {
      cwd: options.cwd, env: run.env ? { ...env, ...run.env } : env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32',
      windowsVerbatimArguments: run.windowsVerbatimArguments, ...HIDDEN,
    });
    this.child.stdout.on('data', (data: Buffer) => this.receive(data));
    // the agent prints a banner and diagnostics there (config secrets among them): never forward them
    this.child.stderr.on('data', () => {});
    this.child.stdin.on('error', () => this.fail(new Error(`${this.name} input stream closed`)));
    this.child.on('error', (e: NodeJS.ErrnoException) => this.fail(new Error(`Cannot start ${this.name} (${e.code ?? 'spawn error'}).${options.installHint ?? ''}`)));
    this.child.on('exit', (code, signal) => this.fail(new Error(`${this.name} exited (${signal ?? code ?? 'unknown'})`)));
    this.child.on('close', () => {
      // the leader may exit while a tool descendant ignores TERM: retire the owned group before resolving close
      if (process.platform !== 'win32' && this.child.pid) { try { killTree(this.child.pid, 'SIGKILL'); } catch { /* group already gone */ } }
      clearTimeout(this.killTimer); this.closeResolve();
    });
    this.ready = this.call('initialize', options.init).then((info) => { if (options.initialized) this.notify('initialized'); return record(info); });
    void this.ready.catch(() => {}); // ready may reject before the first caller subscribes
  }

  onNotification(handler: (method: string, params: Record<string, unknown>) => void): () => void {
    this.notifications.add(handler);
    return () => { this.notifications.delete(handler); };
  }

  onRequest(handler: (request: RpcRequest, signal: AbortSignal) => Promise<unknown>): void {
    this.handler = handler;
  }

  /** `timeoutMs: 0`: no timeout (a prompt runs as long as the agent works) */
  async request(method: string, params: unknown = {}, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<unknown> {
    if (options.signal) {
      const signal = options.signal;
      await new Promise<void>((resolve, reject) => {
        const abort = () => { signal.removeEventListener('abort', abort); reject(new Error(`${this.name} request aborted`)); };
        if (signal.aborted) return abort();
        signal.addEventListener('abort', abort, { once: true });
        this.ready.then(() => { signal.removeEventListener('abort', abort); resolve(); }, (e) => { signal.removeEventListener('abort', abort); reject(e); });
      });
    } else await this.ready;
    return await this.call(method, params, options);
  }

  notify(method: string, params?: unknown): void {
    this.write({ ...this.version, method, ...(params === undefined ? {} : { params }) });
  }

  /** The agent no longer waits for its request `id`: the handler's signal aborts and no answer is sent. */
  withdraw(id: string | number): void {
    this.asks.get(id)?.abort(); this.asks.delete(id);
  }

  private call(method: string, params: unknown, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<unknown> {
    if (this.ended) return Promise.reject(this.ended);
    if (options.signal?.aborted) return Promise.reject(new Error(`${this.name} request aborted`));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const remove = () => { clearTimeout(timer); options.signal?.removeEventListener('abort', abort); this.pending.delete(id); };
      const abort = () => { remove(); reject(new Error(`${this.name} request aborted`)); };
      const ms = options.timeoutMs ?? this.options.timeoutMs ?? 30_000;
      const timer = ms > 0 ? setTimeout(() => { remove(); reject(new Error(`${this.name} ${method} timed out`)); }, ms) : undefined;
      timer?.unref();
      options.signal?.addEventListener('abort', abort, { once: true });
      this.pending.set(id, { resolve, reject, dispose: remove });
      try { this.write({ ...this.version, id, method, params }); } catch (error) { remove(); reject(error); }
    });
  }

  private write(frame: unknown): void {
    if (this.ended) throw this.ended;
    this.child.stdin.write(JSON.stringify(frame) + '\n');
  }

  // a manual split: readline also breaks lines at U+2028/U+2029, which JSON strings may carry
  private receive(data: Buffer): void {
    if (this.ended) return;
    this.text += this.decoder.write(data);
    const max = this.options.maxFrameBytes ?? 32 * 1024 * 1024;
    for (;;) {
      const newline = this.text.indexOf('\n');
      if (newline < 0) break;
      const line = this.text.slice(0, newline);
      this.text = this.text.slice(newline + 1);
      if (Buffer.byteLength(line) > max) return this.fail(new Error(`${this.name} frame exceeds size limit`));
      if (!line.trim()) continue;
      try { this.frame(JSON.parse(line)); } catch { return this.fail(new Error(`Invalid ${this.name} JSON frame`)); }
    }
    if (Buffer.byteLength(this.text) > max) this.fail(new Error(`${this.name} frame exceeds size limit`));
  }

  private frame(value: unknown): void {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid frame');
    const frame = value as { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: { message?: unknown; code?: unknown; data?: unknown } };
    if (typeof frame.method === 'string') {
      const params = frame.params && typeof frame.params === 'object' ? frame.params as Record<string, unknown> : {};
      if (typeof frame.id === 'number' || typeof frame.id === 'string') void this.answer({ id: frame.id, method: frame.method, params });
      else for (const handler of this.notifications) handler(frame.method, params);
      return;
    }
    if (typeof frame.id !== 'number') throw new Error('invalid response id');
    const waiting = this.pending.get(frame.id);
    if (!waiting) return; // late response after timeout/abort
    waiting.dispose();
    if (frame.error) waiting.reject(new RpcError(typeof frame.error.message === 'string' ? frame.error.message : `${this.name} request failed`, typeof frame.error.code === 'number' ? frame.error.code : undefined, frame.error.data));
    else if ('result' in frame) waiting.resolve(frame.result);
    else waiting.reject(new Error(`Invalid ${this.name} JSON response`));
  }

  private async answer(request: RpcRequest): Promise<void> {
    const controller = new AbortController();
    this.asks.set(request.id, controller);
    let response: { result: unknown } | { error: { code: number; message: string } };
    if (!this.handler) response = { error: { code: -32601, message: 'Method not found' } };
    else {
      try {
        response = { result: await this.handler(request, controller.signal) };
      } catch (error) {
        response = { error: { code: -32603, message: error instanceof Error ? error.message : 'Request failed' } };
      }
    }
    // an ask the agent withdrew, or one cut by the end of the process, gets no answer
    if (!controller.signal.aborted && !this.ended) { try { this.write({ ...this.version, id: request.id, ...response }); } catch { /* the agent is gone */ } }
    this.asks.delete(request.id);
  }

  private fail(error: Error): void {
    if (this.ended) return;
    this.ended = error;
    for (const waiting of [...this.pending.values()]) { waiting.dispose(); waiting.reject(error); }
    for (const controller of this.asks.values()) controller.abort();
    this.asks.clear();
    this.stop();
  }

  private stop(): void {
    // Windows: no signals, and TerminateProcess would leave the agent's own children (a cmd.exe shim's node, tool
    // processes) running: the whole tree goes at once, while the leader is still there to find it by
    if (process.platform === 'win32') {
      if (this.child.pid && this.child.exitCode === null && this.child.signalCode === null) killTree(this.child.pid);
      try { this.child.kill(); } catch { /* already exited */ } // in case taskkill could not end it
      return;
    }
    const signal = (name: NodeJS.Signals) => {
      try {
        if (this.child.pid) killTree(this.child.pid, name);
        else this.child.kill(name);
      } catch { /* already exited */ }
    };
    signal('SIGTERM');
    if (!this.killTimer) { this.killTimer = setTimeout(() => signal('SIGKILL'), 1000); this.killTimer.unref(); }
  }

  async close(): Promise<void> {
    this.fail(new Error(`${this.name} connection closed`));
    await this.closed;
  }
}
