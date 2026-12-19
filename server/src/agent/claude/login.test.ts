import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeBinary, claudeLogin } from './login.ts';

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
    await claudeLogin(fake, { FAKE_CALLBACK: '1' }).start(() => done++); // `#!/usr/bin/env node` finds node on the server's PATH
    await expect.poll(() => done).toBe(1);
  });

  it('a code is one line', async () => {
    const login = claudeLogin(fake);
    await login.start(() => {});
    await expect(login.code('a\nb')).rejects.toThrow('not a sign-in code');
    await expect(login.code('  ')).rejects.toThrow('not a sign-in code');
  });
});

it('issue 769: the binary is the SDK’s own, for this platform; none for an unknown one', () => {
  expect(claudeBinary()).toMatch(/claude-agent-sdk-[\w-]+[\\/]claude(\.exe)?$/);
  expect(claudeBinary('plan9', 'mips')).toBeNull();
});
