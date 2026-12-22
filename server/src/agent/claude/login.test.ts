import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeIdentity, claudeLogin, claudeSignedOut, newerClaude, sdkClaude, sdkClaudeVersion } from './login.ts';

// `claude auth login` as the CLI does it without a terminal (checked against 2.1.310): the link, the prompt, the code on stdin
const FAKE = `#!/usr/bin/env node
process.stdout.write("Opening browser to sign in…\\nIf the browser didn't open, visit:\\nhttps://claude.ai/oauth/authorize?abc\\nPaste code here if prompted > ");
if (process.env.FAKE_CALLBACK) setTimeout(() => process.exit(0), 50);
let input = '';
process.stdin.on('data', (d) => {
  input += d;
  if (!input.includes('\\n')) return;
  if (input.trim() === 'good#state') process.exit(0);
  process.stderr.write("Couldn't log in: That code wasn't accepted.\\n");
  process.exit(1);
});
`;

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); delete process.env.FAKE_CALLBACK; });

function fake(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-login-'));
  dirs.push(d);
  const f = path.join(d, 'claude');
  fs.writeFileSync(f, FAKE, { mode: 0o755 });
  return f;
}

describe.skipIf(process.platform === 'win32')('issue 769: claude auth login from the window', () => {
  it('gives the link for anywhere, takes the code the page showed and says when it is signed in', async () => {
    let done = 0;
    const login = claudeLogin(fake);
    expect(await login.start(() => done++)).toEqual({ url: 'https://claude.ai/oauth/authorize?abc' });
    await login.code('good#state');
    await expect.poll(() => done).toBe(1);
  });

  it('a code it does not take fails with the CLI’s reason, and a new sign-in is needed', async () => {
    let done = 0;
    const login = claudeLogin(fake);
    await login.start(() => done++);
    await expect(login.code('bad#state')).rejects.toThrow("Couldn't log in: That code wasn't accepted.");
    await expect(login.code('good#state')).rejects.toThrow('no sign-in under way');
    expect(done).toBe(0);
  });

  it('a sign-in this computer’s browser finished (the localhost callback) is done with no code', async () => {
    process.env.FAKE_CALLBACK = '1';
    let done = 0;
    await claudeLogin(fake).start(() => done++);
    await expect.poll(() => done).toBe(1);
  });

  it("issue 776: a profile's sign-in runs with its environment on top of the server's", async () => {
    let done = 0;
    await claudeLogin(fake, () => ({ FAKE_CALLBACK: '1' })).start(() => done++); // `#!/usr/bin/env node` finds node on the server's PATH
    await expect.poll(() => done).toBe(1);
  });

  it('two sign-ins into one credential store: the second ends the first; another store’s goes on', async () => {
    const store = (dir: string) => () => ({ CLAUDE_SECURESTORAGE_CONFIG_DIR: dir });
    const [window, settings, other] = [claudeLogin(fake, store('/s/l2')), claudeLogin(fake, store('/s/l2')), claudeLogin(fake, store('/s/l3'))];
    await window.start(() => {});
    await other.start(() => {});
    await settings.start(() => {});
    await expect(window.code('good#state')).rejects.toThrow();
    await settings.code('good#state');
    await other.code('good#state');
  });

  it('a code is one line', async () => {
    const login = claudeLogin(fake);
    await login.start(() => {});
    await expect(login.code('a\nb')).rejects.toThrow('not a sign-in code');
    await expect(login.code('  ')).rejects.toThrow('not a sign-in code');
  });
});

it('issue 769: the binary is the SDK’s own, for this platform; none for an unknown one', () => {
  expect(sdkClaude()).toMatch(/claude-agent-sdk-[\w-]+[\\/]claude(\.exe)?$/);
  expect(sdkClaude('plan9', 'mips')).toBeNull();
});

it.skipIf(!sdkClaude())('the version the SDK names is that of its binary', () => {
  expect(execFileSync(sdkClaude()!, ['--version'], { encoding: 'utf8' })).toContain(sdkClaudeVersion());
});

describe.skipIf(process.platform === 'win32')('issue 934: the installed claude', () => {
  afterEach(() => vi.unstubAllEnvs());
  /** puts a `claude` first on PATH that runs `sh` */
  const installed = (sh: string): string => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-claude-'));
    dirs.push(d);
    fs.writeFileSync(path.join(d, 'claude'), `#!/bin/sh\n${sh}\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${d}:/usr/bin:/bin`);
    return path.join(d, 'claude');
  };

  it('is taken only when newer than the shipped one', () => {
    const f = installed('echo "2.1.360 (Claude Code)"');
    expect(newerClaude('2.1.355')).toBe(f);
    expect(newerClaude('2.1.99')).toBe(f);
    expect(newerClaude('2.1.360')).toBeNull();
    expect(newerClaude('2.2.0')).toBeNull();
  });

  it('one that fails, says no version or is missing leaves the shipped one', () => {
    installed('exit 1');
    expect(newerClaude('2.1.355')).toBeNull();
    installed('echo hello');
    expect(newerClaude('2.1.355')).toBeNull();
    vi.stubEnv('PATH', '/nonexistent');
    expect(newerClaude('2.1.355')).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('claude auth status of a profile', () => {
  /** a `claude` whose `auth status --json` prints `o`, signed in for any folder but `dir` when one is given; null: exits 1 */
  function status(o: object | null, dir?: string): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-status-'));
    dirs.push(d);
    const f = path.join(d, 'claude');
    fs.writeFileSync(f, `#!/usr/bin/env node
if (process.argv.slice(2).join(' ') !== 'auth status --json') process.exit(2);
${o === null ? 'process.exit(1);' : ''}
const other = ${JSON.stringify(dir ?? null)} !== null && process.env.CLAUDE_CONFIG_DIR !== ${JSON.stringify(dir ?? null)};
const s = other ? { loggedIn: true, apiProvider: 'firstParty' } : ${JSON.stringify(o)};
process.stdout.write(JSON.stringify(s));
process.exitCode = s.loggedIn ? 0 : 1; // as the CLI does (checked against 2.1.310)
`, { mode: 0o755 });
    return f;
  }
  const env = { CLAUDE_CONFIG_DIR: '/tmp/nb/profiles/p1/claude' };

  it('signed out only when it says nobody is signed in to Anthropic', async () => {
    expect(await claudeSignedOut(env, () => status({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' }))).toBe(true);
    expect(await claudeSignedOut(env, () => status({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }))).toBe(false);
    // Bedrock, Vertex: their credentials are not Claude's sign-in
    expect(await claudeSignedOut(env, () => status({ loggedIn: false, apiProvider: 'bedrock' }))).toBe(false);
  });

  it('asks about the profile\'s folder', async () => {
    const f = status({ loggedIn: false, apiProvider: 'firstParty' }, env.CLAUDE_CONFIG_DIR);
    expect(await claudeSignedOut(env, () => f)).toBe(true);
    expect(await claudeSignedOut({ CLAUDE_CONFIG_DIR: '/elsewhere' }, () => f)).toBe(false);
  });

  it('a failing or missing CLI says nothing', async () => {
    expect(await claudeSignedOut(env, () => status(null))).toBe(false);
    expect(await claudeSignedOut(env, () => null)).toBe(false);
  });

  it('claudeIdentity reads the name, organisation and plan', async () => {
    const signedIn = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'a@x', orgName: 'Org', subscriptionType: 'team' };
    expect(await claudeIdentity(env, () => status(signedIn))).toEqual({ name: 'a@x', org: 'Org', plan: 'team' });
    expect(await claudeIdentity(env, () => status({ loggedIn: true, apiProvider: 'firstParty', email: 'a@x' }))).toEqual({ name: 'a@x' });
    expect(await claudeIdentity(env, () => status({ loggedIn: false, apiProvider: 'firstParty' }))).toBeNull(); // exits 1
    expect(await claudeIdentity(env, () => status(null))).toBeNull();
    expect(await claudeIdentity(env, () => null)).toBeNull();
  });
});

// the credential-folder variable is undocumented: an SDK update that drops it would sign added logins in to the person's own storage
it.skipIf(!sdkClaude())('the bundled claude still reads CLAUDE_SECURESTORAGE_CONFIG_DIR', () => {
  expect(fs.readFileSync(sdkClaude()!).includes('CLAUDE_SECURESTORAGE_CONFIG_DIR')).toBe(true);
});
