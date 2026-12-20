import type { EventHub } from './hub.ts';

/** A refusal the page names by `where` and says in its own language; the message is its detail (an account's name). */
export class NamedError extends Error {
  readonly where: string;
  constructor(where: string, message: string) {
    super(message);
    this.where = where;
  }
}

export function reportError(hub: EventHub, where: string, e: unknown): void {
  const message = e instanceof Error ? e.message : String(e);
  console.error(`[${where}]`, e);
  hub.emit({ kind: 'server-error', where, message }, { store: false });
}

export function guard<A extends unknown[]>(hub: EventHub, where: string, fn: (...a: A) => void): (...a: A) => void {
  return (...a: A) => {
    try {
      fn(...a);
    } catch (e) {
      reportError(hub, where, e);
    }
  };
}
