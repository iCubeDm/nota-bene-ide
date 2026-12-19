import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { quiet } from '../quiet.ts';
import { fakeBackend } from '../agent/fake.ts';
import { verifiedBearer } from '../auth.ts';
import { launchServer } from '../testing.ts';
import { remoteMain } from './cli.ts';
import { HostLink, pairHost } from './hostLink.ts';
import { Windows } from './discover.ts';
import { BACKOFF_MS, hostLock, NotRunning, RemoteKeeper, type PairOutcome } from './keeper.ts';
import { generateKeyPair } from './noise.ts';
import { RelayClient } from './relayClient.ts';
import {
  addHost, b64u, hostKey, pairProof, pairTicket, pairUri, parsePairUri, readAccessKey, readConfig, readHosts, readLastError, Refusal, remoteDir, writeConfig, writeLastError,
} from './store.ts';
import { relayPhone } from './testPhone.ts';
import { inviteMember, startRelay, type TestRelay } from './testRelay.ts';

let relay: TestRelay;
let tmp: string;
const prevHome = process.env.NOTA_BENE_HOME;
const closers: (() => Promise<void> | void)[] = [];
/** The connector's own log (online, offline, paired, ...): what these tests make it say, kept out of the output. */
let logged: () => string[];

beforeAll(async () => {
  relay = await startRelay();
}, 120_000);
afterAll(async () => {
  await relay?.stop();
});
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nbk-')));
  for (const d of ['dist', 'proj']) fs.mkdirSync(path.join(tmp, d));
  fs.writeFileSync(path.join(tmp, 'dist', 'index.html'), '<h1>shell</h1>');
  process.env.NOTA_BENE_HOME = path.join(tmp, 'h');
  logged = quiet('log');
});
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  expect(logged().filter((l) => !l.startsWith('remote: '))).toEqual([]);
  vi.restoreAllMocks();
  if (prevHome === undefined) delete process.env.NOTA_BENE_HOME; else process.env.NOTA_BENE_HOME = prevHome;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const until = async (cond: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** A keeper on its own, as a server on `port` would start it. */
function keeper(o: { now?: () => number; port?: number } = {}): RemoteKeeper {
  const k = new RemoteKeeper({ pollMs: 3_600_000, ...(o.now ? { now: o.now } : {}) });
  k.start(o.port ?? 1);
  closers.push(() => k.stop());
  return k;
}

/** A server with remote access, as main.ts starts a supervised one; `remote(path, body?)` calls its routes as the CLI does. */
async function server() {
  const k = new RemoteKeeper({ pollMs: 3_600_000 });
  const s = await launchServer({ cwd: path.join(tmp, 'proj'), port: 0, backend: fakeBackend([]), webDist: path.join(tmp, 'dist'), exit: () => {}, remote: k });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await s.close();
  };
  closers.push(close);
  const port = Number(new URL(s.url).port);
  const bearer = (await verifiedBearer(port, 2000))!;
  const remote = (p: string, body?: unknown) => fetch(`${s.url}${p}`, body === undefined ? { headers: { authorization: bearer } }
    : { method: 'POST', headers: { authorization: bearer, origin: s.url }, body: JSON.stringify(body) });
  return { k, port, remote, close };
}

/** A phone presenting a pairing code through the relay. */
function present(uri: string, name = 'Test phone') {
  const { relay: url, hostPub, secret } = parsePairUri(uri);
  const key = generateKeyPair();
  const p = relayPhone({ url, hostPub, key, ticket: pairTicket(secret), hello: { v: 1, name, pair: b64u(pairProof(secret, key.pub)) } });
  closers.push(() => p.ws.terminate());
  return p;
}

const io = () => {
  const out: string[] = [];
  return { out, io: { out: (s: string) => void out.push(s), err: (s: string) => void out.push(s) } };
};

describe('remote access in the server', () => {
  it('the server that takes host.lock runs the connector and its routes reach it; a second one runs none and names the first, until it goes', async () => {
    writeConfig({ relay: relay.url });
    const a = await server();
    expect(await a.k.refresh()).toMatchObject({ running: true, elsewhere: null });
    expect(JSON.parse(fs.readFileSync(hostLock(), 'utf8'))).toMatchObject({ version: String(a.port), pid: process.pid });
    await until(async () => (await a.k.refresh()).online);
    const b = await server();
    expect(await b.k.refresh()).toMatchObject({ running: false, online: false, elsewhere: a.port });

    const st = await a.remote('/remote');
    expect(await st.json()).toMatchObject({ running: true, online: true, relay: relay.url });
    const code = await a.remote('/remote/pair', {});
    expect(code.status).toBe(200);
    expect(await code.json()).toMatchObject({ uri: expect.stringMatching(/^nbremote:\/\/pair\?/) });
    const refused = await b.remote('/remote/pair', {});
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'notRunning' });
    expect((await b.remote('/remote/config', { enabled: false })).status).toBe(409);
    expect(readConfig().enabled).toBeUndefined();
    expect(fs.readdirSync(remoteDir()).filter((f) => /control|sock/.test(f))).toEqual([]); // no control socket

    await a.close();
    expect(fs.existsSync(hostLock())).toBe(false);
    expect(await b.k.refresh()).toMatchObject({ running: true, elsewhere: null });
    await until(async () => (await b.k.refresh()).online);
  }, 30_000);

  it('a lock whose pid lives on but whose port proves no server of this home is taken over after three passes (a pid reused since, not a server that paused)', async () => {
    writeConfig({ relay: relay.url });
    fs.writeFileSync(hostLock(), JSON.stringify({ version: '1', pid: process.pid }), { mode: 0o600 });
    const k = keeper({ port: 2 });
    expect(await k.refresh()).toMatchObject({ running: false, elsewhere: 1 });
    expect(await k.refresh()).toMatchObject({ running: false, elsewhere: 1 });
    expect(await k.refresh()).toMatchObject({ running: true, elsewhere: null });
    expect(JSON.parse(fs.readFileSync(hostLock(), 'utf8'))).toMatchObject({ version: '2' });
  });

  it('a holder whose lock another server took stops its connector and runs none', async () => {
    writeConfig({ relay: relay.url });
    const a = await server();
    const b = await server();
    expect(await a.k.refresh()).toMatchObject({ running: true });
    expect(await b.k.refresh()).toMatchObject({ running: false, elsewhere: a.port });
    // what happens while `a` is paused long enough: `b` takes the lock
    fs.writeFileSync(hostLock(), JSON.stringify({ version: String(b.port), pid: process.pid }), { mode: 0o600 });
    expect(await a.k.refresh()).toMatchObject({ running: false, elsewhere: b.port });
  }, 30_000);

  it('the routes answer notRunning while the connector starts', async () => {
    writeConfig({ relay: relay.url });
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    vi.spyOn(Windows.prototype, 'start').mockImplementation(() => gate);
    const k = keeper();
    const pass = k.refresh();
    await new Promise((r) => setImmediate(r));
    await expect(k.pair()).rejects.toBeInstanceOf(NotRunning);
    expect(await k.computers()).toEqual([]);
    release();
    expect(await pass).toMatchObject({ running: true });
  });

  it('stop during a start leaves nothing running: the start in flight goes no further, and stop waits for it', async () => {
    writeConfig({ relay: relay.url });
    addHost({ relay: relay.url, pub: generateKeyPair().pub });
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    vi.spyOn(Windows.prototype, 'start').mockImplementation(() => gate);
    const relayStart = vi.spyOn(RelayClient.prototype, 'start');
    const linkStart = vi.spyOn(HostLink.prototype, 'start');
    const k = keeper();
    void k.refresh();
    await new Promise((r) => setImmediate(r));
    let done = false;
    const stopped = k.stop().then(() => (done = true));
    await new Promise((r) => setImmediate(r));
    expect(done).toBe(false); // the start is still in flight
    release();
    await stopped;
    expect(relayStart).not.toHaveBeenCalled();
    expect(linkStart).not.toHaveBeenCalled();
    expect(k.state().running).toBe(false);
  });

  it('a connector of the previous release is asked to stop; a refusal it leaves is dropped once this one is online', async () => {
    writeConfig({ relay: relay.url });
    const said: string[] = [];
    const old = net.createServer((s) => s.on('data', (d) => said.push(String(d))));
    await new Promise<void>((r) => old.listen(path.join(remoteDir(), 'control.sock'), r));
    closers.push(() => new Promise<void>((r) => old.close(() => r())));
    const k = keeper();
    await until(async () => (await k.refresh()).online);
    await until(() => said.join('').includes('\n'));
    expect(said.join('')).toBe('{"op":"stop"}\n');
    // what the old one writes as the relay replaces it
    writeLastError({ code: 4409, message: 'another nota-bene remote with this host key is connected to the relay', at: 1 });
    await k.refresh();
    expect(readLastError()).toBeNull();
  });

  it('a stopped keeper starts nothing and leaves the lock', async () => {
    writeConfig({ relay: relay.url });
    const k = keeper();
    k.stop();
    expect(await k.refresh()).toMatchObject({ running: false });
    expect(fs.existsSync(hostLock())).toBe(false);
  });

  it('a home never set up: nothing runs, nothing is created, access reads as not set up', async () => {
    const k = keeper();
    expect(await k.refresh()).toMatchObject({ configured: false, running: false, accessKey: false, elsewhere: null });
    expect(fs.existsSync(path.join(tmp, 'h', 'remote'))).toBe(false);
  });

  it('a saved relay runs one connector, which goes online; off stops it, on starts it again', async () => {
    writeConfig({ relay: relay.url });
    const k = keeper();
    expect(await k.refresh()).toMatchObject({ configured: true, enabled: true, running: true, relay: relay.url });
    await until(async () => (await k.refresh()).online);
    expect(k.state().hostFingerprint).toMatch(/^[a-z2-7]{4}(-[a-z2-7]{4}){3}$/);
    const off = await k.setConfig({ enabled: false });
    expect(off.state).toMatchObject({ enabled: false, running: false, online: false, hostFingerprint: null });
    expect(readConfig().enabled).toBe(false);
    const on = await k.setConfig({ enabled: true });
    expect(on.state.running).toBe(true);
    await until(async () => (await k.refresh()).online);
  });

  it('a relay refusal for good is shown and the next start waits; a change in the tab starts at once', async () => {
    writeConfig({ relay: relay.url });
    let now = 1_000_000;
    const k = keeper({ now: () => now });
    await until(async () => (await k.refresh()).online);
    // another host with this key: the relay closes ours with 4409, which must not reconnect
    const other = new RelayClient({ url: relay.url, key: hostKey(), devices: () => [], ticket: () => null });
    closers.push(() => other.stop());
    other.start();
    await until(async () => !(await k.refresh()).running);
    expect(k.state()).toMatchObject({ lastError: { code: 4409 }, startError: null });
    now += BACKOFF_MS[0]! - 1000;
    expect(await k.refresh()).toMatchObject({ running: false });
    now += 2000;
    expect(await k.refresh()).toMatchObject({ running: true });
    await other.stop();
    await until(async () => (await k.refresh()).online);
    const r = await k.setConfig({ relay: relay.url });
    expect(r.state).toMatchObject({ running: true, lastError: null });
  });

  it('a connector that cannot start says why, and waits before it tries again', async () => {
    writeConfig({ relay: relay.url });
    fs.writeFileSync(path.join(remoteDir(), 'hosts.json'), 'not json', { mode: 0o600 });
    const k = keeper();
    expect(await k.refresh()).toMatchObject({ running: false, startError: expect.stringMatching(/hosts\.json/), lastError: null });
    fs.rmSync(path.join(remoteDir(), 'hosts.json'));
    expect(await k.refresh()).toMatchObject({ running: false });
    expect((await k.setConfig({ relay: relay.url })).state).toMatchObject({ running: true, startError: null });
  });

  it('pairs a phone: the code as a QR, the outcome as an event, the phone in the list; revoke', async () => {
    writeConfig({ relay: relay.url });
    const k = keeper();
    await until(async () => (await k.refresh()).online);
    const outcomes: PairOutcome[] = [];
    k.on('pair', (o: PairOutcome) => outcomes.push(o));
    const code = await k.pair();
    expect(code.qr).toMatch(/^<svg/);
    expect(code.uri).toMatch(/^nbremote:\/\/pair\?/);
    expect((await k.refresh()).pairing).toEqual({ expiresAt: code.expiresAt });
    const p = present(code.uri);
    await p.phone.ready;
    await until(() => outcomes.length === 1);
    expect(outcomes[0]).toMatchObject({ result: 'paired', device: { name: 'Test phone' } });
    expect(outcomes[0]!.device!.fingerprint).toMatch(/^[a-z2-7]{4}(-[a-z2-7]{4}){3}$/);
    await until(async () => (await k.refresh()).devices.length === 1);
    expect(k.state().pairing).toBeNull();
    expect(k.state().devices[0]).toMatchObject({ online: true });
    const id = k.state().devices[0]!.id;
    expect(await k.revoke(id)).toMatchObject({ ok: true });
    expect(await k.revoke(id)).toMatchObject({ ok: false });
  });

  it('cancel withdraws the code; a new code cancels the previous one', async () => {
    writeConfig({ relay: relay.url });
    const k = keeper();
    await until(async () => (await k.refresh()).online);
    const outcomes: PairOutcome[] = [];
    k.on('pair', (o: PairOutcome) => outcomes.push(o));
    await k.pair();
    await k.pair();
    expect(outcomes).toEqual([{ result: 'cancelled' }]);
    expect((await k.refresh()).pairing).not.toBeNull();
    k.cancelPair();
    expect((await k.refresh()).pairing).toBeNull();
  });

  it('the access key: saved, shown only as set, removed', async () => {
    const code = `nbk1_${b64u(Buffer.alloc(32, 7))}`;
    writeConfig({ relay: relay.url });
    const k = keeper();
    await until(async () => (await k.refresh()).online);
    expect(k.state().accessKey).toBe(false);
    await expect(k.setConfig({ accessKey: 'nbremote://pair?v=1' })).rejects.toThrow(/phone pairing code/);
    const r = await k.setConfig({ accessKey: code });
    expect(r.state).toMatchObject({ accessKey: true, running: true });
    expect(JSON.stringify(r.state)).not.toContain(code.slice(5));
    expect(readAccessKey()).toEqual(Buffer.alloc(32, 7));
    expect(readConfig()).toEqual({ relay: relay.url });
    expect((await k.setConfig({ accessKey: null })).state.accessKey).toBe(false);
  });

  it('a computer paired and no relay of its own: a connector runs for the link; off keeps it; forgetting the last one stops it (issue 297)', async () => {
    const h = addHost({ relay: relay.url, pub: generateKeyPair().pub, name: 'Studio' });
    const k = keeper();
    expect(await k.refresh()).toMatchObject({ configured: false, running: true, online: false, hosts: [expect.objectContaining({ id: h.id, name: 'Studio' })] });
    // nobody is the host behind that key: the relay says it is offline, and the link keeps trying
    await until(async () => (await k.refresh()).hosts?.[0]?.state === 'failing');
    // no host side to pair a device with (issue 507)
    await expect(k.pair()).rejects.toMatchObject({ code: 'noRelay', message: /not reachable through a relay/ });
    // a relay saved: the client-only connector is replaced by one that is a host too
    await k.setConfig({ relay: relay.url });
    await until(async () => (await k.refresh()).online);
    expect(k.state().hosts).toHaveLength(1);
    // access off: a host no more, but still the computer's link
    const off = await k.setConfig({ enabled: false });
    expect(off.state).toMatchObject({ running: true, online: false, hosts: [expect.objectContaining({ id: h.id })] });
    await expect(k.forget('zzzzzzzz')).resolves.toMatchObject({ ok: false });
    expect(await k.forget(h.id)).toEqual({ ok: true });
    expect(readHosts()).toEqual([]);
    expect(k.state()).toMatchObject({ running: false, hosts: [] });
    await expect(k.connect('nbremote://pair?v=2')).rejects.toThrow(Refusal);
  });

  it('a failed connect still restarts a link that gave up (issue 297)', async () => {
    writeConfig({ relay: relay.url });
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => void logs.push(String(m)));
    const k = keeper();
    await until(async () => (await k.refresh()).online);
    // this very host does not list this device: the relay refuses the link, which gives up
    const h = addHost({ relay: relay.url, pub: hostKey().pub });
    await k.refresh();
    const revoked = () => logs.filter((l) => l.endsWith(`computer ${h.id}: revoked`)).length;
    await until(() => revoked() === 1);
    // a link that gave up stays down: the poll never reconnects it (4403, 4409 must not retry by themselves)
    await k.refresh();
    await k.refresh();
    await new Promise((r) => setTimeout(r, 300));
    expect(revoked()).toBe(1);
    await expect(k.connect('nbremote://nope')).rejects.toThrow(Refusal);
    await until(() => revoked() === 2);
  });

  it('a broken hosts.json is reported; the connector goes on (issue 297)', async () => {
    writeConfig({ relay: relay.url });
    const k = keeper();
    const warns: string[] = [];
    k.on('warn', (m: string) => warns.push(m));
    await until(async () => (await k.refresh()).online);
    fs.writeFileSync(path.join(remoteDir(), 'hosts.json'), 'not json', { mode: 0o600 });
    await k.refresh();
    expect(warns).toEqual([expect.stringMatching(/hosts\.json/)]);
    fs.rmSync(path.join(remoteDir(), 'hosts.json'));
    expect(await k.refresh()).toMatchObject({ running: true, online: true, hosts: [] });
  });

  it('its own pairing code is refused before the relay; with no host key, none is made (issue 505)', async () => {
    const own = pairUri({ relay: relay.url, hostPub: hostKey().pub, secret: Buffer.alloc(32, 7) });
    await expect(pairHost(own)).rejects.toMatchObject({ code: 'ownPairCode', message: 'this is this computer\'s own pairing code: paste it on the other computer' });
    expect(readHosts()).toEqual([]);
    expect(fs.existsSync(path.join(remoteDir(), 'device.key'))).toBe(false); // refused before anything else
    fs.rmSync(path.join(remoteDir(), 'host.key'));
    // another computer's code (nobody serves it here): the relay is tried, and checking it made no host key
    await expect(pairHost(pairUri({ relay: relay.url, hostPub: generateKeyPair().pub, secret: Buffer.alloc(32, 7) }))).rejects.toThrow(/not connected to its relay/);
    expect(fs.existsSync(path.join(remoteDir(), 'host.key'))).toBe(false);
  });
});

describe('a refusal for lack of an access key', () => {
  let keyed: TestRelay;
  let dir: string;
  let alice: string;
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-members-'));
    const file = path.join(dir, 'members.json');
    alice = await inviteMember(file, 'alice', 1);
    keyed = await startRelay({ members: file });
  }, 120_000);
  afterAll(async () => {
    await keyed?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is shown, and the connector starts again as soon as a key is saved, not after the back-off', async () => {
    writeConfig({ relay: keyed.url });
    const k = keeper();
    await until(async () => (await k.refresh()).lastError?.code === 4402);
    expect(k.state().running).toBe(false);
    const r = await k.setConfig({ accessKey: alice });
    expect(r.state).toMatchObject({ running: true, accessKey: true, lastError: null });
    await until(async () => (await k.refresh()).online);
  });
});

describe('nota-bene remote', () => {
  it('with no server holding remote access: devices, revoke, pair and status say so; key, connect, computers and forget work on the files', async () => {
    const { out, io: o } = io();
    for (const cmd of [['devices'], ['revoke', 'abcd'], ['pair'], ['status']]) expect(await remoteMain(cmd, o)).toBe(1);
    expect(out.join('')).toMatch(/no Nota Bene server runs remote access/);
    const h = addHost({ relay: relay.url, pub: generateKeyPair().pub, name: 'Studio' });
    out.length = 0;
    expect(await remoteMain(['computers'], o)).toBe(0);
    expect(out.join('')).toMatch(new RegExp(`^${h.id}\\s+Studio\\s+.*not running`));
    expect(await remoteMain(['forget', h.id], o)).toBe(0);
    expect(readHosts()).toEqual([]);
    expect(await remoteMain(['forget', h.id], o)).toBe(1);
    const err: string[] = [];
    const bad = { out: () => {}, err: (s: string) => void err.push(s), input: async () => ' nbremote://nope ' };
    expect(await remoteMain(['connect', 'nbremote://pair?v=1'], bad)).toBe(2); // never in argv (ps, shell history)
    expect(await remoteMain(['connect'], bad)).toBe(1);
    expect(err.join('')).toMatch(/not a pairing code/);
    const key = `nbk1_${b64u(Buffer.alloc(32, 7))}`;
    expect(await remoteMain(['key'], { ...o, input: async () => 'nbremote://pair?v=1' })).toBe(1);
    expect(out.join('')).toMatch(/phone pairing code/);
    expect(await remoteMain(['key'], { ...o, input: async () => `  ${key}\n` })).toBe(0);
    expect(readAccessKey()).toEqual(Buffer.alloc(32, 7));
    expect(out.join('')).not.toContain(key);
    expect(await remoteMain(['key', '--clear'], o)).toBe(0);
    expect(readAccessKey()).toBeNull();
    expect(await remoteMain(['--relay', 'http://x'], o)).toBe(1);
    writeConfig({ relay: relay.url, enabled: false });
    expect(await remoteMain(['--relay', relay.url], o)).toBe(0);
    expect(readConfig()).toEqual({ relay: relay.url }); // and access on again
  });

  it('talks to the server that holds remote access: pair, devices, status, revoke, key', async () => {
    writeConfig({ relay: relay.url });
    const a = await server();
    await until(async () => (await a.k.refresh()).online);
    const { out, io: o } = io();
    const lines: string[] = [];
    const pairing = remoteMain(['pair'], { out: (s) => {
      lines.push(s);
      const uri = /^(nbremote:\/\/pair\?\S+)$/m.exec(s)?.[1];
      if (uri) void present(uri).phone.ready;
    }, err: (s) => void lines.push(s) });
    expect(await pairing).toBe(0);
    expect(lines.join('')).toMatch(/Paired Test phone: id \w+/);
    expect(await remoteMain(['devices'], o)).toBe(0);
    expect(out.join('')).toContain('Test phone');
    const id = a.k.state().devices[0]!.id;
    out.length = 0;
    expect(await remoteMain(['status'], o)).toBe(0);
    expect(out.join('')).toMatch(new RegExp(`relay ${relay.url.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}: online`));
    expect(await remoteMain(['revoke', 'zzzz'], o)).toBe(1);
    expect(await remoteMain(['revoke', id], o)).toBe(0);
    expect(out.join('')).toContain(`revoked ${id}`);
    const key = `nbk1_${b64u(Buffer.alloc(32, 9))}`;
    expect(await remoteMain(['key'], { ...o, input: async () => key })).toBe(0);
    expect((await a.k.refresh()).accessKey).toBe(true);
    expect(await remoteMain(['--relay', relay.url], o)).toBe(0);
    expect(readLastError()).toBeNull();
  }, 30_000);

  it('status says when access is off', async () => {
    writeConfig({ relay: relay.url, enabled: false });
    await server();
    const { out, io: o } = io();
    expect(await remoteMain(['status'], o)).toBe(0);
    expect(out.join('')).toMatch(/^access off/);
  }, 30_000);
});
