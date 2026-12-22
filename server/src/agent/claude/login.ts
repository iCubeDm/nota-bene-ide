import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBin } from '../../platform.ts';
import { agentOutput } from '../bin.ts';
import { below, versionIn } from '../choice.ts';

const SDK = '@anthropic-ai/claude-agent-sdk';
const LINK_MS = 15_000;
/** The longest a sign-in waits on the person. */
export const LOGIN_MS = 10 * 60_000;
const CODE_MAX = 4096;
const STATUS_MS = 15_000;
const VERSION_MS = 5000;

/** The SDK's own `claude`, found as the SDK finds it (its platform package beside it). */
export function sdkClaude(platform: string = process.platform, arch: string = process.arch): string | null {
  const resolve = createRequire(import.meta.resolve(SDK)).resolve;
  const exe = platform === 'win32' ? '.exe' : '';
  const names = platform === 'linux' ? [`${SDK}-linux-${arch}`, `${SDK}-linux-${arch}-musl`] : [`${SDK}-${platform}-${arch}`];
  for (const n of names) {
    try {
      const p = resolve(`${n}/claude${exe}`);
      if (fs.existsSync(p)) return p;
    } catch { /* not this one */ }
  }
  return null;
}

/** The version of the SDK's own `claude`. */
export function sdkClaudeVersion(): string {
  const pkg = path.join(path.dirname(fileURLToPath(import.meta.resolve(SDK))), 'package.json');
  return (JSON.parse(fs.readFileSync(pkg, 'utf8')) as { claudeCodeVersion: string }).claudeCodeVersion;
}

/** The `claude` on PATH as a file the SDK can spawn: on Windows the .exe, which npm's .cmd shim has in its package. */
function pathClaude(): string | null {
  const file = resolveBin('claude');
  if (!file || !/\.(cmd|bat)$/i.test(file)) return file;
  const exe = path.join(path.dirname(file), 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  return fs.existsSync(exe) ? exe : null;
}

/**
 * The user's own `claude` when it is newer than the SDK's, else null: new models come with the CLI, so they need no
 * release of Nota Bene. Asked at each start of an agent, so an update is taken by the next one.
 */
export function newerClaude(shipped: string = sdkClaudeVersion()): string | null {
  const file = pathClaude();
  if (!file) return null;
  try {
    const v = versionIn(execFileSync(file, ['--version'], { timeout: VERSION_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }));
    return v && below(shipped, v) ? file : null;
  } catch {
    return null;
  }
}

/** The `claude` the agent runs. */
export const claudeBinary = (): string | null => newerClaude() ?? sdkClaude();

/**
 * `claude auth status` of the folder in `env`: true only when it says nobody is signed in to Anthropic's own API (Bedrock's
 * and Vertex's credentials are not a sign-in). A CLI that fails or is missing says nothing: false.
 */
export async function claudeSignedOut(env: Record<string, string>, bin: () => string | null = claudeBinary): Promise<boolean> {
  const s = await authStatus(env, bin);
  return s?.loggedIn === false && s.apiProvider === 'firstParty';
}

/** `claude auth logout` of the login in `env`: it forgets the credentials and revokes them; throws when the CLI fails. */
export async function claudeSignOut(env: Record<string, string>, bin: () => string | null = claudeBinary): Promise<void> {
  const file = bin() ?? 'claude';
  if (await agentOutput(file, ['auth', 'logout'], STATUS_MS, { env: { ...process.env, ...env } }) === null) throw new Error(`${file} auth logout failed`);
}

/** Who `env`'s login is, as `claude auth status` says; null when signed out or the CLI fails. */
export async function claudeIdentity(env: Record<string, string>, bin: () => string | null = claudeBinary): Promise<{ name: string; org?: string; plan?: string } | null> {
  const s = await authStatus(env, bin);
  if (s?.loggedIn !== true || typeof s.email !== 'string') return null;
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const org = str(s.orgName), plan = str(s.subscriptionType);
  return { name: s.email, ...(org ? { org } : {}), ...(plan ? { plan } : {}) };
}

async function authStatus(env: Record<string, string>, bin: () => string | null): Promise<Record<string, unknown> | null> {
  const file = bin();
  if (!file) return null;
  // signed out, it exits 1 with its answer on stdout all the same
  const out = await new Promise<string>((ok) => {
    execFile(file, ['auth', 'status', '--json'], { timeout: STATUS_MS, windowsHide: true, env: { ...process.env, ...env } }, (_e, stdout) => ok(String(stdout)));
  });
  try {
    const s: unknown = JSON.parse(out);
    return s && typeof s === 'object' ? s as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** The sign-in under way into each credential store (its folder; '' for the default one): how to end it. */
const signingIn = new Map<string, () => void>();

/**
 * `claude auth login` without a terminal: it opens this computer's browser, whose page calls back on
 * localhost, and prints a link for anywhere else, whose page shows a code it reads from stdin. One sign-in at a time, and
 * one per credential store whoever starts it (a window, Settings): a new one ends the old. `done` runs once it is signed
 * in, either way. `env`: the folders of the login to sign in, read at each start, so the sign-in is its own.
 */
export function claudeLogin(bin: () => string | null = claudeBinary, env?: () => Record<string, string>) {
  let run: { code: (code: string) => Promise<void>; stop: () => void } | null = null;
  return {
    start(done: () => void): Promise<{ url: string }> {
      run?.stop();
      const file = bin();
      if (!file) return Promise.reject(new Error('Claude Code is not installed with Nota Bene'));
      const e = env?.();
      const store = e?.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? e?.CLAUDE_CONFIG_DIR ?? '';
      signingIn.get(store)?.();
      const child = spawn(file, ['auth', 'login'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...(e ? { env: { ...process.env, ...e } } : {}) });
      child.stdin.on('error', () => {}); // a code for a sign-in another ended: EPIPE; its exit gives the reason
      let out = '';
      const end = new Promise<string | null>((ok) => {
        child.on('error', (e) => ok(e.message));
        // the CLI's last words are its reason: "Couldn't log in: That code wasn't accepted…"
        child.on('exit', (c) => ok(c === 0 ? null : out.trim().split('\n').pop()?.replace(/^.*?>\s*/, '') || `claude auth login: exit ${c}`));
      });
      const timer = setTimeout(() => child.kill(), LOGIN_MS);
      const stop = () => child.kill();
      signingIn.set(store, stop);
      const self = {
        stop,
        async code(code: string) {
          const c = code.trim();
          if (!c || c.length > CODE_MAX || /[\r\n]/.test(c)) throw new Error('not a sign-in code');
          child.stdin.write(`${c}\n`);
          const why = await end;
          if (why !== null) throw new Error(why);
        },
      };
      run = self;
      void end.then((why) => {
        clearTimeout(timer);
        if (run === self) run = null;
        if (signingIn.get(store) === stop) signingIn.delete(store);
        if (why === null) done();
      });
      return new Promise((ok, no) => {
        const t = setTimeout(() => (child.kill(), no(new Error('Claude gave no sign-in link'))), LINK_MS);
        const read = (d: Buffer) => {
          out += d.toString('utf8');
          const url = /visit:\s*(https:\/\/\S+)/.exec(out)?.[1];
          if (url) (clearTimeout(t), ok({ url }));
        };
        child.stdout.on('data', read);
        child.stderr.on('data', read);
        void end.then((why) => (clearTimeout(t), no(new Error(why ?? 'signed in'))));
      });
    },
    code(code: string): Promise<void> {
      return run ? run.code(code) : Promise.reject(new Error('no sign-in under way'));
    },
    stop(): void {
      run?.stop();
    },
  };
}
