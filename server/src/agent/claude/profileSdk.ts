// Issue 776: the Claude SDK's session helpers find the transcripts through this process's CLAUDE_CONFIG_DIR, so in the
// server they always see its own folder. A profile's run in a worker thread started with the profile's folder in its
// environment: its own SDK module reads its own CLAUDE_CONFIG_DIR. One worker per folder, started on first use and kept;
// it holds no process open while nothing is asked of it.
//
// Where the worker file lives: beside this file in the checkout; the published package is one esbuild bundle at
// server/src/main.js, so scripts/build-package.mjs bundles the worker to server/src/profileSdkWorker.js beside it (as
// hostEntryFile finds host.js).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import * as sdk from '@anthropic-ai/claude-agent-sdk';

/** The helpers that read or change stored sessions (a `sessionStore` option cannot cross to a worker: call the SDK). */
export const HELPERS = ['listSessions', 'getSessionInfo', 'renameSession', 'deleteSession', 'getSessionMessages', 'getSubagentMessages', 'listSubagents'] as const;
export type SessionApi = Pick<typeof sdk, (typeof HELPERS)[number]>;
/** Worker → server: the helper's answer, or its error's message (the caller reads it as the SDK's own). */
export type Reply = { id: number; ok: true; value: unknown } | { id: number; ok: false; message: string };

/** The worker's entry: the .ts beside this file in a checkout, the bundle beside main.js in the package. */
export function workerFile(): string {
  const here = fileURLToPath(import.meta.url);
  return path.join(path.dirname(here), here.endsWith('.ts') ? 'profileSdkWorker.ts' : 'profileSdkWorker.js');
}

const workers = new Map<string, Worker>();
const apis = new Map<string, SessionApi>();

function start(configDir: string): SessionApi {
  const worker = new Worker(workerFile(), { env: { ...process.env, CLAUDE_CONFIG_DIR: configDir } });
  const pending = new Map<number, { ok: (v: unknown) => void; no: (e: Error) => void }>();
  let next = 0;
  worker.unref();
  worker.on('message', (m: Reply) => {
    const p = pending.get(m.id);
    pending.delete(m.id);
    if (!pending.size) worker.unref();
    if (m.ok) p?.ok(m.value); else p?.no(new Error(m.message));
  });
  // a worker that dies takes its pending calls with it; the next call starts another
  const fail = (e: Error) => {
    if (workers.get(configDir) === worker) (workers.delete(configDir), apis.delete(configDir));
    for (const p of pending.values()) p.no(e);
    pending.clear();
  };
  worker.on('error', fail);
  worker.on('exit', (code) => fail(new Error(`the Claude sessions worker exited (${code})`)));
  const call = (fn: string, args: unknown[]) => new Promise((ok, no) => {
    const id = next++;
    pending.set(id, { ok, no });
    worker.ref();
    worker.postMessage({ id, fn, args });
  });
  const api = Object.fromEntries(HELPERS.map((fn) => [fn, (...args: unknown[]) => call(fn, args)])) as unknown as SessionApi;
  workers.set(configDir, worker);
  apis.set(configDir, api);
  return api;
}

/** The session helpers of a Claude folder: null is the server's own (in this process), a folder a profile's (its worker). */
export function claudeSessions(configDir: string | null): SessionApi {
  return configDir === null ? sdk : apis.get(configDir) ?? start(configDir);
}

/** Ends every profile's worker (tests; a server's exit ends them anyway). */
export async function closeClaudeSessions(): Promise<void> {
  const all = [...workers.values()];
  workers.clear();
  apis.clear();
  await Promise.all(all.map((w) => w.terminate()));
}
