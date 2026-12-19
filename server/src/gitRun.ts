import { execFile, type ExecFileException } from 'node:child_process';

/**
 * The environment of every git call: pathspecs are literal (a file named `:(top)x` is just a name), no optional locks
 * (we only read, while agents may be committing), and an inherited GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE (a server
 * started from a git hook, say) can never point git at another repo.
 */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_LITERAL_PATHSPECS: '1', GIT_OPTIONAL_LOCKS: '0' };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}

/** `code`: git's exit code (a number), 'ENOENT' without git, ERR_CHILD_PROCESS_STDIO_MAXBUFFER; `killed`: the timeout. */
export type GitError = ExecFileException & { stderr: string };

/** Every git call on a project: never a shell, and `core.fsmonitor` (a program a repository's config may name) is off. */
export function git(cwd: string, args: string[], maxBuffer = 16 << 20, timeout = 5_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'core.fsmonitor=false', ...args], { cwd, env: gitEnv(), timeout, maxBuffer, encoding: 'buffer', windowsHide: true }, (err, out, stderr) =>
      err ? reject(Object.assign(err, { stderr: stderr.toString('utf8') })) : resolve(out));
  });
}
