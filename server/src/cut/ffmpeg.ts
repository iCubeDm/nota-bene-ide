// Finding ffmpeg for the video editor (epic 406), asking it what a source holds, and running it.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { CutIssue } from '@nota-bene/shared/cut';
import { HIDDEN } from '../platform.ts';

type Env = Record<string, string | undefined>;

/** A refusal or failure of the video editor's server side: the HTTP status, the code the page knows, what it is about. */
export class CutError extends Error {
  status: number;
  code: string;
  detail: string;
  /** `invalid-edit`: what validateCut found */
  issues?: CutIssue[];
  constructor(status: number, code: string, detail = '', issues?: CutIssue[]) {
    super(`${code}${detail ? `: ${detail}` : ''}`);
    this.status = status;
    this.code = code;
    this.detail = detail;
    if (issues) this.issues = issues;
  }
}

const isExecutable = (p: string): boolean => {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** An env variable by name, ignoring case on Windows (`Path` there is the usual spelling of PATH). */
const envGet = (env: Env, name: string, platform: NodeJS.Platform): string | undefined => {
  if (platform !== 'win32') return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
};

/** Where an installer leaves ffmpeg when its folder is not on PATH (a launch from the Dock or a shortcut often has a short PATH). */
export function ffmpegPlaces(env: Env, platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') return ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg', '/snap/bin/ffmpeg'];
  const at = (v: string, ...rest: string[]) => {
    const base = envGet(env, v, platform);
    return base ? [path.win32.join(base, ...rest)] : [];
  };
  return [
    ...at('LOCALAPPDATA', 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'),
    ...at('USERPROFILE', 'scoop', 'shims', 'ffmpeg.exe'),
    ...at('ProgramData', 'chocolatey', 'bin', 'ffmpeg.exe'),
    ...at('ProgramFiles', 'ffmpeg', 'bin', 'ffmpeg.exe'),
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
  ];
}

/**
 * The ffmpeg binary: `NOTA_BENE_FFMPEG` when set (it is authoritative: a wrong path means "no ffmpeg", never a silent
 * fall-through to another one), else `ffmpeg` on PATH, else the usual Homebrew, Linux and Windows places. null = none.
 * Pure stat checks, nothing is spawned.
 */
export function findFfmpeg({ env = process.env, platform = process.platform, exists = isExecutable }: { env?: Env; platform?: NodeJS.Platform; exists?: (p: string) => boolean } = {}): string | null {
  const own = env.NOTA_BENE_FFMPEG;
  if (own) return exists(own) ? own : null;
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  for (const dir of (envGet(env, 'PATH', platform) ?? '').split(win ? ';' : ':')) {
    const d = dir.trim().replace(/^"(.*)"$/, '$1');
    if (!d) continue;
    const bin = p.join(d, win ? 'ffmpeg.exe' : 'ffmpeg');
    if (exists(bin)) return bin;
  }
  return ffmpegPlaces(env, platform).find(exists) ?? null;
}

/** What a source holds, as far as the export needs to know; the picture's size and rate when ffmpeg names them (issue 492). */
export type Probed = { video: boolean; audio: boolean; width?: number; height?: number; fps?: number };

/** The streams `ffmpeg -i <file>` names on stderr (it exits 1: no output was given). ffprobe is not needed. */
export function probeSource(stderr: string): Probed {
  const streams = stderr.split('\n').filter((l) => /^\s*Stream #\d+:\d+/.test(l));
  const pic = streams.find((l) => /: Video: /.test(l));
  const size = pic && /, (\d+)x(\d+)[,\s]/.exec(`${pic} `);
  const fps = pic && /, ([\d.]+) (?:fps|tbr)\b/.exec(pic);
  return {
    video: !!pic, audio: streams.some((l) => /: Audio: /.test(l)),
    ...(size && { width: Number(size[1]), height: Number(size[2]) }), ...(fps && { fps: Number(fps[1]) }),
  };
}

// the child gets no secrets from our environment (API keys, tokens): only what a program needs to start
export const ffmpegEnv = (): NodeJS.ProcessEnv => {
  const out: NodeJS.ProcessEnv = {};
  for (const k of ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'USER', 'SystemRoot', 'USERPROFILE']) {
    if (process.env[k] !== undefined) out[k] = process.env[k];
  }
  return out;
};

/** Asks ffmpeg which streams `file` has (15 s at most). */
export function probe(ffmpeg: string, file: string): Promise<Probed> {
  return new Promise((resolve) => {
    execFile(ffmpeg, ['-hide_banner', '-nostdin', '-i', file], { timeout: 15_000, env: ffmpegEnv(), maxBuffer: 1 << 20, ...HIDDEN }, (_err, _stdout, stderr) => {
      resolve(probeSource(String(stderr)));
    });
  });
}

const TAIL_BYTES = 16384;
const TAIL_LINES = 12;
/** after SIGTERM, how long a stopped ffmpeg has before SIGKILL */
const GRACE_MS = 3000;

// every running ffmpeg, killed when this process exits: one handler, there while any runs
const running = new Set<ChildProcess>();
const killRunning = () => { for (const c of running) c.kill('SIGKILL'); };

export type FfmpegRun = {
  cwd?: string;
  /** what it writes to stdout; ignored without */
  stdout?: (d: Buffer) => void;
  /** a run that takes longer is killed */
  timeoutMs?: number;
  /** aborted: SIGTERM, SIGKILL after GRACE_MS */
  signal?: AbortSignal;
};

/** The ffmpegs one owner runs: each through spawn with an argument list, never a shell, with no secrets in its environment. */
export class Ffmpegs {
  /** each running child and how it is killed at once */
  private readonly live = new Map<ChildProcess, () => void>();
  private closed = false;

  /**
   * Resolves once ffmpeg exits 0. Rejects with the spawn's own error, or a CutError: 503 closing once stopped (aborted or
   * closed), 504 timeout, 422 failed with the last lines of its stderr.
   */
  run(ffmpeg: string, args: string[], o: FfmpegRun = {}): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.closed || o.signal?.aborted) return reject(new CutError(503, 'closing'));
      let child: ChildProcess;
      try {
        child = spawn(ffmpeg, args, { cwd: o.cwd, env: ffmpegEnv(), stdio: ['ignore', o.stdout ? 'pipe' : 'ignore', 'pipe'], shell: false, ...HIDDEN });
      } catch (e) {
        return reject(e);
      }
      if (running.size === 0) process.on('exit', killRunning);
      running.add(child);
      let tail = '';
      child.stderr!.on('data', (d: Buffer) => { tail = (tail + d.toString('utf8')).slice(-TAIL_BYTES); });
      if (o.stdout) child.stdout!.on('data', o.stdout);
      let late = false;
      let stopped = false;
      let grace: NodeJS.Timeout | undefined;
      const timer = o.timeoutMs === undefined ? undefined : setTimeout(() => {
        late = true;
        child.kill('SIGKILL');
      }, o.timeoutMs);
      const stop = () => {
        stopped = true;
        child.kill('SIGTERM');
        grace = setTimeout(() => child.kill('SIGKILL'), GRACE_MS);
      };
      o.signal?.addEventListener('abort', stop, { once: true });
      this.live.set(child, () => {
        clearTimeout(grace);
        child.kill('SIGKILL');
      });
      const done = (code: number | null, signal: NodeJS.Signals | null, e?: Error) => {
        clearTimeout(timer);
        clearTimeout(grace);
        o.signal?.removeEventListener('abort', stop);
        if (!this.live.delete(child)) return;
        if (running.delete(child) && running.size === 0) process.off('exit', killRunning);
        if (e) return reject(e);
        if (this.closed || stopped) return reject(new CutError(503, 'closing'));
        if (late) return reject(new CutError(504, 'timeout'));
        const last = tail.split('\n').map((l) => l.trimEnd()).filter(Boolean).slice(-TAIL_LINES).join('\n');
        if (code !== 0) return reject(new CutError(422, 'failed', last || `ffmpeg exited with ${signal ?? code}`));
        resolve();
      };
      child.on('error', (e) => done(null, null, e));
      child.on('close', (code, signal) => done(code, signal));
    });
  }

  /** Kills every running ffmpeg (SIGKILL) and refuses new ones. The owner calls it on close: it never throws. */
  close(): void {
    this.closed = true;
    for (const kill of this.live.values()) kill();
  }
}

/** The release in the first line of `ffmpeg -version` (`9.0.2`, `n4.3.1`, `4.3.6-0+deb11u1`); null for a git build (`N-…`) or no answer. */
export function ffmpegVersion(stdout: string): string | null {
  return /^ffmpeg version n?(\d+\.\d+(?:\.\d+)?)/.exec(stdout.split('\n', 1)[0]!.trim())?.[1] ?? null;
}

/** The export needs ffmpeg 4.4 or newer (`amix normalize`). An unknown version is given the benefit of the doubt. */
export function isOldFfmpeg(version: string | null): boolean {
  if (!version) return false;
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major < 4 || (major === 4 && minor < 4);
}

/** Asks `ffmpeg -version` (5 s at most, never blocking); null when it does not answer with a release. The caller caches it per binary. */
export function readFfmpegVersion(ffmpeg: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(ffmpeg, ['-version'], { timeout: 5000, env: ffmpegEnv(), encoding: 'utf8', maxBuffer: 1 << 20, ...HIDDEN }, (err, stdout) => {
      resolve(err ? null : ffmpegVersion(stdout));
    });
  });
}
