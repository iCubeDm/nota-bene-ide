// Tests only: what a test makes the code print on purpose (a crashed fake agent, a refused command, a broken file).
import { onTestFailed, onTestFinished, vi } from 'vitest';

/**
 * Keeps `console[method]` out of the test's output and answers what was printed, each call as one line (an Error by its
 * message), for the test to assert on: a call it did not expect then fails that assertion instead of scrolling by unseen.
 * A test that fails prints them after all.
 */
export function quiet(method: 'error' | 'warn' | 'log' = 'error'): () => string[] {
  const real = console[method];
  const seen: unknown[][] = [];
  const spy = vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { seen.push(args); });
  onTestFailed(() => { for (const args of seen) real.apply(console, args); });
  onTestFinished(() => spy.mockRestore());
  return () => seen.map((args) => args.map((a) => (a instanceof Error ? a.message : String(a))).join(' '));
}
