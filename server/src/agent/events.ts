import type { AgentEvent, WireAgentEvent } from '@nota-bene/shared';
import type { ProviderSession } from './types.ts';

type Send = Parameters<ProviderSession['send']>[0];

/** The events a client may get (R-M7-14): `init`, `rate-limit`, `commands` and `signed-out` stay in the server. */
export const isWire = (e: AgentEvent): e is WireAgentEvent => e.t !== 'init' && e.t !== 'rate-limit' && e.t !== 'commands' && e.t !== 'signed-out';

/** What a session says, for its one reader. Once ended the reader gets what is still queued, then the error of `fail`. */
export class EventQueue implements AsyncIterable<AgentEvent> {
  private readonly events: AgentEvent[] = [];
  private wake: (() => void) | undefined;
  private over = false;
  private failure: Error | undefined;
  get ended(): boolean { return this.over; }
  push(e: AgentEvent): void { if (!this.over) { this.events.push(e); this.wake?.(); } }
  end(): void { this.over = true; this.wake?.(); }
  fail(e: unknown): void { this.failure = e instanceof Error ? e : new Error(String(e)); this.end(); }
  async *[Symbol.asyncIterator](): AsyncGenerator<AgentEvent> {
    for (;;) {
      if (this.events.length) { yield this.events.shift()!; continue; }
      if (this.over) { if (this.failure) throw this.failure; return; }
      await new Promise<void>((r) => { this.wake = r; }); this.wake = undefined;
    }
  }
}

/**
 * A session's sends, dispatched one at a time in the order they came, once it is `ready`. `stop()` cancels those taken
 * before it and not dispatched yet; a send whose `dispatch` throws ends its turn as failed.
 */
export function sendChain(out: EventQueue, ready: () => Promise<void>, dispatch: (m: Send) => Promise<void>, errorText: (e: unknown) => string = (e) => e instanceof Error ? e.message : String(e)) {
  let tail = Promise.resolve(), generation = 0;
  return {
    send(m: Send): void {
      if (out.ended) return;
      const taken = generation;
      const run = tail.then(async () => {
        await ready(); if (out.ended) return;
        if (taken !== generation) { out.push({ t: 'cancelled', sendId: m.uuid }); return; }
        await dispatch(m);
      });
      tail = run.catch((e) => { out.push({ t: 'turn-end', stop: 'failed', secs: 0, answers: [m.uuid], queued: 0, error: errorText(e) }); });
    },
    stop(): void { generation++; },
    /** `fn` in its turn among the sends; its failure is the caller's */
    serial<T>(fn: () => Promise<T>): Promise<T> {
      const run = tail.then(async () => { await ready(); return fn(); });
      tail = run.then(() => {}, () => {});
      return run;
    },
  };
}

/** `done`, or a rejection saying `message` when it takes longer than `ms`. */
export function within(done: Promise<unknown>, ms: number, message: string): Promise<unknown> {
  return Promise.race([done, new Promise<never>((_, reject) => { const t = setTimeout(() => reject(new Error(message)), ms); t.unref(); void done.then(() => clearTimeout(t)); })]);
}
