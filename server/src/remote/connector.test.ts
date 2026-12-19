import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fakeBackend } from '../agent/fake.ts';
import { agentServer } from '../testing.ts';
import { registerWindow } from '../windows.ts';
import { Connector, type PairOutcome } from './connector.ts';
import { hostKey, pairProof, pairTicket, parseAccessKey, parsePairUri, b64u, readAccessKey, readLastError, writeAccessKey } from './store.ts';
import { RelayClient } from './relayClient.ts';
import { generateKeyPair } from './noise.ts';
import { relayPhone } from './testPhone.ts';
import { inviteMember, startRelay, type TestRelay } from './testRelay.ts';

let relay: TestRelay;
let tmp: string;
const prevHome = process.env.NOTA_BENE_HOME;
const closers: (() => Promise<void> | void)[] = [];

beforeAll(async () => {
  relay = await startRelay();
}, 120_000);
afterAll(async () => {
  await relay?.stop();
});
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nbc-')));
  for (const d of ['dist', 'proj']) fs.mkdirSync(path.join(tmp, d));
  fs.writeFileSync(path.join(tmp, 'dist', 'index.html'), '<h1>shell</h1>');
  process.env.NOTA_BENE_HOME = path.join(tmp, 'h');
});
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  if (prevHome === undefined) delete process.env.NOTA_BENE_HOME; else process.env.NOTA_BENE_HOME = prevHome;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** A connector online, with the pairing outcomes it announced. */
async function connector(o: { pairTtlMs?: number } = {}) {
  const c = new Connector({ relay: relay.url, backoff: { minMs: 50, maxMs: 200 }, ...o });
  const outcomes: PairOutcome[] = [];
  c.on('pair', (p: PairOutcome) => outcomes.push(p));
  await c.start();
  closers.push(() => c.stop());
  await until(() => c.online);
  return { c, outcomes };
}

/** A phone presenting a pairing code through the relay. */
function present(uri: string, name = 'Pixel') {
  const { relay: url, hostPub, secret } = parsePairUri(uri);
  const key = generateKeyPair();
  const p = relayPhone({ url, hostPub, key, ticket: pairTicket(secret), hello: { v: 1, name, pair: b64u(pairProof(secret, key.pub)) } });
  closers.push(() => p.ws.terminate());
  return p;
}

describe('connector', () => {
  it('pairs a phone through the relay; a later presenter of the same code is refused and announced', async () => {
    const { c, outcomes } = await connector();
    const code = c.pair();
    expect(code.uri.startsWith('nbremote://pair?v=1&')).toBe(true);
    expect(code.hostFingerprint).toMatch(/^[a-z2-7]{4}(-[a-z2-7]{4}){3}$/);
    expect(c.pairing).toEqual({ expiresAt: code.expiresAt });
    const p = present(code.uri);
    await p.phone.ready;
    await until(() => outcomes.length === 1);
    expect(outcomes[0]).toMatchObject({ result: 'paired', device: { name: 'Pixel', online: true } });
    expect(outcomes[0]!.device!.pairedAt).toBeGreaterThan(0);
    expect(c.pairing).toBeNull(); // used: the code is over
    expect(c.devices()).toEqual([expect.objectContaining({ id: outcomes[0]!.device!.id, online: true })]);

    const late = present(code.uri, 'Other');
    await until(() => late.state.closed !== undefined);
    expect(late.phone.welcome).toBeUndefined();
    await until(() => outcomes.length === 2);
    expect(outcomes[1]).toEqual({ result: 'refused', fingerprint: expect.stringMatching(/^[a-z2-7]{4}-/) });
  });

  it('a second pair cancels the first; a withdrawn code is refused', async () => {
    const { c, outcomes } = await connector();
    const first = c.pair();
    const second = c.pair();
    expect(outcomes).toEqual([{ result: 'cancelled' }]);
    const stale = present(first.uri);
    expect(await stale.closed).toBe(4403);
    c.cancelPair();
    expect(c.pairing).toBeNull();
    await new Promise((r) => setTimeout(r, 100));
    const withdrawn = present(second.uri);
    expect(await withdrawn.closed).toBe(4403);
    expect(outcomes).toHaveLength(1); // withdrawing is not announced
  });

  it('a code expires', async () => {
    const { c, outcomes } = await connector({ pairTtlMs: 300 });
    // the deadline is checked against the clock around the request, never against a timer: timers drift from Date.now()
    const before = Date.now();
    const code = c.pair();
    const after = Date.now();
    expect(code.expiresAt).toBeGreaterThanOrEqual(before + 300);
    expect(code.expiresAt).toBeLessThanOrEqual(after + 300);
    await until(() => outcomes.length === 1);
    expect(outcomes).toEqual([{ result: 'expired' }]);
    const p = present(code.uri);
    expect(await p.closed).toBe(4403);
  });

  it('with no relay there is nothing to pair with', async () => {
    const c = new Connector({});
    await c.start();
    closers.push(() => c.stop());
    expect(() => c.pair()).toThrow(expect.objectContaining({ code: 'noRelay' }));
  });

  it('revoke cuts a phone mid-download at once', async () => {
    fs.writeFileSync(path.join(tmp, 'proj', 'big.bin'), Buffer.alloc(4 * 1024 * 1024, 1));
    const s = await agentServer({ cwd: path.join(tmp, 'proj'), port: 0, backend: fakeBackend([]), webDist: path.join(tmp, 'dist'), exit: () => {} });
    closers.push(() => s.close());
    const port = Number(new URL(s.url).port);
    registerWindow(port, path.join(tmp, 'proj'), process.pid);
    const { c, outcomes } = await connector();
    await c.windows.refresh();
    const code = c.pair();
    const p = present(code.uri);
    await p.phone.ready;
    await until(() => outcomes.length === 1);
    const device = outcomes[0]!.device!;
    const st = p.phone.open({ kind: 'http', port, method: 'GET', path: `/a/${s.agent}/file?path=big.bin` });
    st.end();
    // a slow reader: one chunk every 20 ms
    st.ondata = () => new Promise((r) => setTimeout(r, 20));
    await until(() => p.phone.dataIn > 100_000);
    expect(c.revoke('zzzz')).toMatchObject({ ok: false });
    expect(c.revoke(device.id)).toMatchObject({ ok: true, device: { id: device.id, online: false } });
    await new Promise((r) => setTimeout(r, 300));
    const at = p.phone.dataIn;
    await new Promise((r) => setTimeout(r, 300));
    expect(p.phone.dataIn).toBe(at);
    expect(at).toBeLessThan(4 * 1024 * 1024);
    expect(c.devices()).toEqual([]);
    const again = relayPhone({ url: relay.url, hostPub: parsePairUri(code.uri).hostPub, key: p.phone.key });
    expect(await again.closed).toBe(4403);
  });

  it('a refusal for good is kept for the windows; going online clears it', async () => {
    const { c } = await connector();
    const fatal: string[] = [];
    c.on('fatal', (m: string) => fatal.push(m));
    // another connector with this host key: the relay closes the first one with 4409
    const other = new RelayClient({ url: relay.url, key: hostKey(), devices: () => [], ticket: () => null });
    closers.push(() => other.stop());
    other.start();
    await until(() => fatal.length === 1);
    expect(readLastError()).toMatchObject({ code: 4409 });
    await other.stop();
    await c.stop();
    await connector();
    expect(readLastError()).toBeNull();
  });
});

describe('connector with an access key', () => {
  let keyed: TestRelay;
  let dir: string;
  let alice: string, bob: string;
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-members-'));
    const file = path.join(dir, 'members.json');
    alice = await inviteMember(file, 'alice', 1);
    bob = await inviteMember(file, 'bob', 1);
    keyed = await startRelay({ members: file });
  }, 120_000);
  afterAll(async () => {
    await keyed?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('no key: the relay\'s refusal is left for the windows; with the key it is online', async () => {
    const bare = new Connector({ relay: keyed.url, backoff: { minMs: 50, maxMs: 200 } });
    const fatal = new Promise<string>((r) => bare.once('fatal', r));
    await bare.start();
    closers.push(() => bare.stop());
    expect(await fatal).toMatch(/no access key/);
    expect(readLastError()).toMatchObject({ code: 4402 });
    await bare.stop();
    closers.pop();
    writeAccessKey(alice);
    const c = new Connector({ relay: keyed.url, backoff: { minMs: 50, maxMs: 200 } });
    await c.start();
    closers.push(() => c.stop());
    await until(() => c.online);
    expect(readLastError()).toBeNull();
  });

  it('over the limit it says so while retrying; another key saved, reconnect connects with it at once', async () => {
    const blocker = new RelayClient({ url: keyed.url, key: generateKeyPair(), devices: () => [], ticket: () => null, member: () => parseAccessKey(alice) });
    blocker.start();
    closers.push(() => blocker.stop());
    await until(() => blocker.online);
    writeAccessKey(alice);
    const c = new Connector({ relay: keyed.url, backoff: { minMs: 5000, maxMs: 5000 } });
    await c.start();
    closers.push(() => c.stop());
    await until(() => readLastError()?.code === 4405);
    expect(readLastError()!.message).toMatch(/most computers allowed/);
    writeAccessKey(bob);
    expect(readAccessKey()).toEqual(parseAccessKey(bob));
    c.reconnect();
    await until(() => c.online, 2000); // not the 5 s backoff
    expect(readLastError()).toBeNull();
  });

  it('a key-limit message goes once the connector fails for another reason (the relay is down)', async () => {
    const blocker = new RelayClient({ url: keyed.url, key: generateKeyPair(), devices: () => [], ticket: () => null, member: () => parseAccessKey(alice) });
    blocker.start();
    closers.push(() => blocker.stop());
    await until(() => blocker.online);
    writeAccessKey(alice);
    const c = new Connector({ relay: keyed.url, backoff: { minMs: 100, maxMs: 200 } });
    await c.start();
    closers.push(() => c.stop());
    await until(() => readLastError()?.code === 4405);
    await keyed.stop();
    try {
      await until(() => readLastError() === null);
    } finally {
      await keyed.restart();
    }
  });
});
