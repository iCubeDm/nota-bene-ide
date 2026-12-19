// `nota-bene remote …` (the launcher hands its argv over before its own parsing). Remote access runs in the server that
// holds remote/host.lock (keeper.ts): the commands call its /remote routes with the helper's bearer. With no such server,
// `key`, `--relay`, `connect`, `computers` and `forget` work on the state files, which that server reads when it starts.
import type { RemoteDevice, RemoteHost, RemoteState } from '@nota-bene/shared';
import { renderUnicodeCompact } from 'uqr';
import { verifiedBearer } from '../auth.ts';
import { readLock } from '../runtime.ts';
import { hostLock } from './keeper.ts';
import { pairHost } from './hostLink.ts';
import { checkRelay, fingerprint, fromB64u, readConfig, readHosts, removeHost, writeAccessKey, writeConfig } from './store.ts';

export const REMOTE_USAGE = 'Usage: nota-bene remote pair                    show a QR code to pair a device (a phone, another computer)\n'
  + '       nota-bene remote devices                 list the paired devices\n'
  + '       nota-bene remote revoke ID               unpair a device and cut it off\n'
  + '       nota-bene remote connect                 pair with another computer as its device (its `pair` code, read from stdin)\n'
  + '       nota-bene remote computers               list the computers this one is paired with\n'
  + '       nota-bene remote forget ID               forget such a computer\n'
  + '       nota-bene remote status\n'
  + '       nota-bene remote --relay wss://HOST      save the relay and turn access on\n'
  + '       nota-bene remote key [--clear]           save the relay access key you were given (read from stdin), or remove it\n'
  + '(a folder named remote opens with `nota-bene ./remote`)';

const NONE = 'no Nota Bene server runs remote access (open a window with `nota-bene`, with a relay saved or a computer paired)';
const POLL_MS = 500;

type Io = { out: (s: string) => void; err: (s: string) => void; input?: (prompt: string) => Promise<string> };
const stdio: Io = { out: (s) => void process.stdout.write(s), err: (s) => void process.stderr.write(s), input: readSecret };

/** One line from stdin; on a terminal the typed characters are not echoed. */
function readSecret(prompt: string): Promise<string> {
  const stdin = process.stdin;
  return new Promise((resolve, reject) => {
    let line = '';
    const done = (v: string) => {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      if (stdin.isTTY) stdin.setRawMode(false);
      stdin.pause();
      resolve(v);
    };
    const onEnd = () => done(line);
    const onData = (d: Buffer) => {
      for (const ch of d.toString('utf8')) {
        if (ch === '\u0003') { // Ctrl+C on a raw terminal
          if (stdin.isTTY) stdin.setRawMode(false);
          return reject(new Error('interrupted'));
        }
        if (ch === '\r' || ch === '\n') {
          if (stdin.isTTY) process.stderr.write('\n');
          return done(line);
        }
        if (ch === '\u007f' || ch === '\b') line = line.slice(0, -1);
        else line += ch;
      }
    };
    process.stderr.write(prompt);
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.on('data', onData);
    stdin.once('end', onEnd);
    stdin.resume();
  });
}

/** A /remote route of the server that holds remote access: GET, or POST with a body; a refusal throws its `error`. */
type Server = (route: string, body?: object) => Promise<Record<string, unknown>>;

/** The server that holds remote access, once it proved it is one of this home; null when none does. */
async function holder(): Promise<Server | null> {
  const l = readLock(hostLock());
  const port = l && l !== 'stale' ? Number(l.version) : NaN;
  if (!Number.isInteger(port) || port <= 0) return null;
  const bearer = await verifiedBearer(port, 2000);
  if (!bearer) return null;
  const base = `http://127.0.0.1:${port}`;
  return async (route, body) => {
    // a POST needs the server's own origin, as from its page
    const r = await fetch(`${base}${route}`, body ? { method: 'POST', headers: { authorization: bearer, origin: base }, body: JSON.stringify(body) } : { headers: { authorization: bearer } });
    const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok) throw new Error(typeof j.error === 'string' ? j.error : `HTTP ${r.status}`);
    return j;
  };
}

async function need(): Promise<Server> {
  const s = await holder();
  if (!s) throw new Error(NONE);
  return s;
}

const state = async (s: Server) => (await s('/remote')) as unknown as RemoteState;
const deviceLine = (d: RemoteDevice) => `${d.id.padEnd(8)}  ${(d.name ?? '-').padEnd(20)}  ${d.fingerprint}  ${d.online ? 'online' : 'offline'}\n`;
const hostLine = (h: { id: string; name?: string; fingerprint: string; state: string }) => `${h.id.padEnd(8)}  ${(h.name ?? '-').padEnd(20)}  ${h.fingerprint}  ${h.state}\n`;

/** Shows the code, then follows the state until a device appears, the code expires or another code replaces it. */
async function pair(io: Io): Promise<number> {
  const s = await need();
  const before = new Set((await state(s)).devices.map((d) => d.id));
  const code = (await s('/remote/pair', {})) as { uri: string; hostFingerprint: string; expiresAt: number };
  io.out(`${renderUnicodeCompact(code.uri)}\n\n${code.uri}\n\n`);
  io.out(`Scan it with the Nota Bene app within ${Math.round((code.expiresAt - Date.now()) / 60_000)} minutes.\n`);
  io.out(`Host fingerprint: ${code.hostFingerprint} (the app shows it too: they must match)\n`);
  let interrupt = () => {};
  const interrupted = new Promise<true>((r) => (interrupt = () => r(true)));
  process.once('SIGINT', interrupt);
  try {
    for (;;) {
      if (await Promise.race([new Promise((r) => setTimeout(r, POLL_MS)), interrupted]) === true) {
        await s('/remote/pair/cancel', {}).catch(() => {});
        return 130;
      }
      const st = await state(s);
      if (st.pairing?.expiresAt === code.expiresAt) continue;
      const d = st.devices.find((x) => !before.has(x.id));
      if (d) {
        io.out(`Paired ${d.name ?? 'a phone'}: id ${d.id}, fingerprint ${d.fingerprint} (compare it with the app)\n`);
        return 0;
      }
      io.err(Date.now() >= code.expiresAt ? 'nota-bene: the code expired; run `nota-bene remote pair` again\n' : 'nota-bene: the code was withdrawn, or another one replaced it\n');
      return 1;
    }
  } finally {
    process.off('SIGINT', interrupt);
  }
}

/** The code comes from stdin, as the access key does: never in argv (ps, shell history). */
async function connect(io: Io): Promise<number> {
  const code = await (io.input ?? readSecret)('Pairing code (nbremote://pair?…): ');
  const s = await holder();
  let h: { id: string; name?: string; fingerprint: string };
  if (s) h = (await s('/remote/connect', { code })).host as RemoteHost;
  else {
    const saved = await pairHost(code);
    h = { ...saved, fingerprint: fingerprint(fromB64u(saved.pub, 32)) };
  }
  io.out(`Paired with ${h.name ?? 'the computer'}: id ${h.id}, host fingerprint ${h.fingerprint} (compare it with the other computer)\n`);
  return 0;
}

async function forget(id: string, io: Io): Promise<number> {
  const h = readHosts().find((x) => x.id === id);
  const s = await holder();
  if (s) {
    const r = await s('/remote/forget', { id });
    if (r.ok !== true) throw new Error(String(r.error));
  } else if (!removeHost(id)) throw new Error(`no paired computer ${id}`);
  io.out(`forgot ${id} (${h?.name ?? 'a computer'})\n`);
  return 0;
}

/** Saves the access key, or removes it; the server reconnects with it. */
async function key(clear: boolean, io: Io): Promise<number> {
  const accessKey = clear ? null : await (io.input ?? readSecret)('Access key (nbk1_…): ');
  const s = await holder();
  if (s) await s('/remote/config', { accessKey: accessKey?.trim() ?? null });
  else writeAccessKey(accessKey);
  io.out(clear ? 'access key removed\n' : 'access key saved\n');
  return 0;
}

async function relay(url: string, io: Io): Promise<number> {
  checkRelay(url);
  const s = await holder();
  if (s) await s('/remote/config', { relay: url, enabled: true });
  else writeConfig({ ...readConfig(), relay: url, enabled: true });
  io.out(`relay ${url} saved; access is on\n`);
  return 0;
}

function command(cmd: string | undefined, rest: string[], io: Io): (() => Promise<number>) | null {
  if (rest.length === 0) {
    switch (cmd) {
      case 'pair': return () => pair(io);
      case 'connect': return () => connect(io);
      case 'key': return () => key(false, io);
      case 'devices': return async () => {
        const { devices } = await state(await need());
        io.out(devices.length ? devices.map(deviceLine).join('') : 'No paired devices. Pair one with `nota-bene remote pair`.\n');
        return 0;
      };
      case 'status': return async () => {
        const st = await state(await need());
        const access = !st.configured ? 'no relay saved\n' : !st.enabled ? `access off (relay ${String(st.relay)})\n`
          : `relay ${String(st.relay)}: ${st.online ? 'online' : 'offline'}\nhost fingerprint ${String(st.hostFingerprint)}\n`;
        io.out(`${access}${st.devices.map(deviceLine).join('')}`);
        return 0;
      };
      case 'computers': return async () => {
        const s = await holder();
        const list = s ? (await state(s)).hosts ?? [] : readHosts().map((h) => ({ ...h, fingerprint: fingerprint(fromB64u(h.pub, 32)), state: 'not running' }));
        io.out(list.length ? list.map(hostLine).join('') : 'No paired computers. Pair with one with `nota-bene remote connect`.\n');
        return 0;
      };
    }
  }
  if (rest.length === 1) {
    const arg = rest[0]!;
    switch (cmd) {
      case 'forget': return () => forget(arg, io);
      case '--relay': return () => relay(arg, io);
      case 'key': return arg === '--clear' ? () => key(true, io) : null;
      case 'revoke': return async () => {
        const r = await (await need())('/remote/revoke', { id: arg });
        if (r.ok !== true) throw new Error(String(r.error));
        const d = r.device as RemoteDevice;
        io.out(`revoked ${d.id} (${d.fingerprint})\n`);
        return 0;
      };
    }
  }
  return null;
}

export async function remoteMain(argv: string[], io: Io = stdio): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
    io.out(`${REMOTE_USAGE}\n`);
    return 0;
  }
  const run = command(cmd, rest, io);
  if (!run) {
    io.err(`${REMOTE_USAGE}\n`);
    return 2;
  }
  try {
    return await run();
  } catch (e) {
    io.err(`nota-bene: ${(e as Error).message}\n`);
    return 1;
  }
}
