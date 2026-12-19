// The worker of profileSdk.ts: the Claude SDK's session helpers under one profile's CLAUDE_CONFIG_DIR, which is this
// thread's own environment. Asked { id, fn, args }, it answers a Reply.
import { parentPort } from 'node:worker_threads';
import * as sdk from '@anthropic-ai/claude-agent-sdk';
import { HELPERS, type Reply } from './profileSdk.ts';

const allowed = new Set<string>(HELPERS);
const port = parentPort!;

port.on('message', async ({ id, fn, args }: { id: number; fn: string; args: unknown[] }) => {
  let reply: Reply;
  try {
    if (!allowed.has(fn)) throw new Error(`not a session helper: ${fn}`);
    reply = { id, ok: true, value: await (sdk[fn as (typeof HELPERS)[number]] as (...a: unknown[]) => Promise<unknown>)(...args) };
  } catch (e) {
    reply = { id, ok: false, message: e instanceof Error ? e.message : String(e) };
  }
  port.postMessage(reply);
});
