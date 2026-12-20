import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { OmpLogins } from './ompLogins.ts';

const fixture = fileURLToPath(new URL('../test/fixtures/omp-rpc.mjs', import.meta.url));
let base: string;
const saved = { ...process.env };
beforeEach(() => { base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-omplogins-'))); });
afterEach(() => {
  for (const k of ['FAKE_OMP', 'FAKE_OMP_LOGIN', 'FAKE_OMP_LOG']) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  fs.rmSync(base, { recursive: true, force: true });
});

const dir = (id: string) => path.join(base, 'omp', id);
const omp = (o: { command?: string; timeoutMs?: number; cacheMs?: number } = {}) => new OmpLogins({
  env: (id) => { fs.mkdirSync(dir(id), { recursive: true }); return { PI_CODING_AGENT_DIR: dir(id) }; },
  command: o.command ?? process.execPath, args: o.command ? [] : [fixture], ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
  cacheMs: o.cacheMs ?? 0,
});
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const accounts = (id: string, all: unknown) => { fs.mkdirSync(dir(id), { recursive: true }); fs.writeFileSync(path.join(dir(id), 'accounts.json'), JSON.stringify(all)); };
const ended = () => {
  let done!: (e?: unknown) => void;
  const over = new Promise<unknown>((r) => { done = r; });
  return { done: (e?: unknown) => done(e ?? null), over };
};

it("the inventory lists omp's providers and each one's accounts, read in the profile's omp folder", async () => {
  process.env.FAKE_OMP_LOG = path.join(base, 'omp.log');
  accounts('w1', { anthropic: [{ credentialId: 3, provider: 'anthropic', label: 'a@example.com', detail: 'Max', type: 'oauth', active: true }, { nope: true }] });
  expect(await omp().inventory('w1')).toEqual({
    providers: [{ id: 'anthropic', name: 'Anthropic' }, { id: 'github-copilot', name: 'GitHub Copilot' }],
    accounts: [{ providerId: 'anthropic', credentialId: 3, label: 'a@example.com', detail: 'Max', type: 'oauth', active: true }],
  });
  expect(fs.readFileSync(path.join(base, 'omp.log'), 'utf8')).toBe(`start ${dir('w1')} --mode rpc --no-session\n`);
});

it('no omp: no inventory and no error; one that hangs times out; one that answers nonsense shows nothing', async () => {
  expect(await omp({ command: path.join(base, 'no-such-omp') }).inventory('w1')).toBeNull();
  process.env.FAKE_OMP = 'hang';
  await expect(omp({ timeoutMs: 200 }).inventory('w1')).rejects.toThrow(/did not answer/);
  process.env.FAKE_OMP = 'junk';
  expect(await omp().inventory('w1')).toEqual({ providers: [], accounts: [] });
});

it("a sign-in answers omp's link; omp keeps the account, which the inventory then lists", async () => {
  const o = omp();
  const end = ended();
  expect(await o.login('w1', 'anthropic', end.done)).toEqual({ url: 'http://localhost:54545/go', page: 'https://auth.example.com/omp' });
  expect(await end.over).toBeNull();
  expect((await o.inventory('w1'))!.accounts).toEqual([{ providerId: 'anthropic', credentialId: 7, label: 'new@example.com', type: 'oauth', active: true }]);
});

it('a sign-in that asks for a code takes it; a bad one, or a secret omp asks only in its terminal, fails with its reason', async () => {
  const o = omp();
  process.env.FAKE_OMP_LOGIN = 'code';
  await o.login('w1', 'anthropic', () => {});
  await expect(o.code('w2', 'good')).rejects.toThrow(/no sign-in/);
  await o.code('w1', 'good');
  expect((await o.inventory('w1'))!.accounts).toHaveLength(1);
  await o.login('w1', 'anthropic', () => {});
  await expect(o.code('w1', 'bad')).rejects.toThrow('that code was not accepted');
  process.env.FAKE_OMP_LOGIN = 'secret';
  await expect(o.login('w1', 'anthropic', () => {})).rejects.toThrow('omp login anthropic');
});

it('a new sign-in ends the one under way', async () => {
  const o = omp();
  process.env.FAKE_OMP_LOGIN = 'hang';
  const first = ended();
  await o.login('w1', 'anthropic', first.done);
  process.env.FAKE_OMP_LOGIN = 'ok';
  await o.login('w2', 'anthropic', () => {});
  await expect(o.code('w1', 'x')).rejects.toThrow(/no sign-in/);
});

it('logout signs one account out', async () => {
  accounts('w1', { anthropic: [{ credentialId: 3, provider: 'anthropic', label: 'a@example.com', active: true }, { credentialId: 4, provider: 'anthropic', label: 'b@example.com', active: false }] });
  const o = omp();
  await o.logout('w1', 'anthropic', 4);
  expect((await o.inventory('w1'))!.accounts.map((a) => a.credentialId)).toEqual([3]);
  await expect(o.logout('w1', 'anthropic', 4)).rejects.toThrow('no such credential');
});

it("a device sign-in answers the code omp says to type on the provider's page", async () => {
  process.env.FAKE_OMP_LOGIN = 'device';
  expect(await omp().login('w1', 'github-copilot', () => {})).toEqual({ url: 'https://auth.example.com/device', instructions: 'Enter code ABCD-1234' });
});

it('a link that is no web page is refused', async () => {
  process.env.FAKE_OMP_LOGIN = 'file';
  const o = omp();
  await expect(o.login('w1', 'anthropic', () => {})).rejects.toThrow(/not a web page/);
  expect(o.signingIn('w1')).toBe(false);
});

it('an omp that says nothing before its link is given up on in time', async () => {
  process.env.FAKE_OMP = 'hang';
  const o = omp({ timeoutMs: 200 });
  await expect(o.login('w1', 'anthropic', () => {})).rejects.toThrow(/did not answer/);
  expect(o.signingIn('w1')).toBe(false);
});

it.skipIf(process.platform === 'win32')('an omp that ignores SIGTERM is killed, and the processes it started with it', async () => {
  process.env.FAKE_OMP = 'stubborn';
  process.env.FAKE_OMP_PIDS = path.join(base, 'pids');
  await expect(omp({ timeoutMs: 300 }).inventory('w1')).rejects.toThrow(/did not answer/);
  const pids = fs.readFileSync(process.env.FAKE_OMP_PIDS, 'utf8').split(' ').map(Number);
  await expect.poll(() => pids.filter(alive), { timeout: 4000 }).toEqual([]);
});

it("the inventory is kept a while per profile, and read again after a sign-in or a sign-out", async () => {
  process.env.FAKE_OMP_LOG = path.join(base, 'omp.log');
  const starts = () => fs.readFileSync(path.join(base, 'omp.log'), 'utf8').trim().split('\n').length;
  accounts('w1', { anthropic: [{ credentialId: 3, provider: 'anthropic', label: 'a@example.com', active: true }] });
  const o = omp({ cacheMs: 60_000 });
  await Promise.all([o.inventory('w1'), o.inventory('w1')]);
  await o.inventory('w1');
  expect(starts()).toBe(1);
  await o.inventory('w2');
  expect(starts()).toBe(2);
  await o.logout('w1', 'anthropic', 3);
  expect((await o.inventory('w1'))!.accounts).toEqual([]);
  expect(starts()).toBe(4);
  const end = ended();
  await o.login('w1', 'anthropic', end.done);
  await end.over;
  expect((await o.inventory('w1'))!.accounts).toHaveLength(1);
  const short = omp({ cacheMs: 50 });
  await short.inventory('w1');
  await new Promise((r) => setTimeout(r, 80));
  await short.inventory('w1');
  expect(starts()).toBe(8);
});
