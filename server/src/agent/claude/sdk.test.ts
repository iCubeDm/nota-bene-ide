import { expect, it, vi } from 'vitest';
import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk';

const sdkQuery = vi.hoisted(() => vi.fn(() => ({ close() {} })));
vi.mock('@anthropic-ai/claude-agent-sdk', async (real) => ({ ...await real<object>(), query: sdkQuery }));
const newerClaude = vi.hoisted(() => vi.fn((): string | null => null));
vi.mock('./login.ts', async (real) => ({ ...await real<object>(), newerClaude }));
const { sdkBackend, toModelOption } = await import('./sdk.ts');

it('toModelOption: the effort levels only for a model that supports effort; the resolved id when there is one', () => {
  const base = { value: 'sonnet', displayName: 'Sonnet', description: 'd' } satisfies ModelInfo;
  expect(toModelOption({ ...base, resolvedModel: 'claude-sonnet-5', supportsEffort: true, supportedEffortLevels: ['low', 'high'] }))
    .toEqual({ value: 'sonnet', name: 'Sonnet', description: 'd', resolved: 'claude-sonnet-5', efforts: ['low', 'high'] });
  expect(toModelOption({ ...base, supportsEffort: false, supportedEffortLevels: ['low'] })).toEqual({ value: 'sonnet', name: 'Sonnet', description: 'd' });
  expect(toModelOption({ ...base, supportsEffort: true, supportedEffortLevels: [] })).toEqual({ value: 'sonnet', name: 'Sonnet', description: 'd' });
});

it('names its provider in the capabilities, as Codex and omp do: the phone draws its letter from them', () => {
  expect(sdkBackend().capabilities.provider).toBe('claude');
});

it('the session declares its per-task Stop: an interrupt ends the turn and spares the background agents', () => {
  sdkBackend().start({ cwd: '/project', permissionMode: 'default', ask: async () => true });
  const [{ options }] = sdkQuery.mock.calls.at(-1) as unknown as [{ options: { perTaskStopAffordance?: boolean } }];
  expect(options.perTaskStopAffordance).toBe(true);
});

it('issue 934: a newer installed claude runs the session, asked at each start; else the SDK finds its own', () => {
  const exe = () => {
    sdkBackend().start({ cwd: '/project', permissionMode: 'default', ask: async () => true });
    return (sdkQuery.mock.calls.at(-1) as unknown as [{ options: { pathToClaudeCodeExecutable?: string } }])[0].options.pathToClaudeCodeExecutable;
  };
  expect(exe()).toBeUndefined();
  newerClaude.mockReturnValueOnce('/bin/new/claude');
  expect(exe()).toBe('/bin/new/claude');
  expect(exe()).toBeUndefined();
});

it("issue 776: a profile's agent runs with its CLAUDE_CONFIG_DIR on top of the server's environment; main's with the server's own", () => {
  const start = (b: ReturnType<typeof sdkBackend>) => {
    b.start({ cwd: '/project', permissionMode: 'default', ask: async () => true });
    return (sdkQuery.mock.calls.at(-1) as unknown as [{ options: { env?: Record<string, string> } }])[0].options.env;
  };
  const env = start(sdkBackend({ env: () => ({ CLAUDE_CONFIG_DIR: '/state/profiles/w/claude' }) }));
  expect(env).toMatchObject({ CLAUDE_CONFIG_DIR: '/state/profiles/w/claude', PATH: process.env.PATH });
  expect(start(sdkBackend())).toBeUndefined();
});

it("issue 776: close resolves once the CLI has exited (the SDK's dispose waits for it), so its exit writes land before a move", async () => {
  let exit!: () => void;
  const exited = new Promise<void>((r) => { exit = r; });
  sdkQuery.mockImplementationOnce(() => ({ close() {}, [Symbol.asyncDispose]: () => exited }) as never);
  const s = sdkBackend().start({ cwd: '/project', permissionMode: 'default', ask: async () => true });
  let closed = false;
  const closing = Promise.resolve(s.close()).then(() => { closed = true; });
  await new Promise((r) => setTimeout(r, 20));
  expect(closed).toBe(false);
  exit();
  await closing;
  expect(closed).toBe(true);
});
