import fs from 'node:fs';
import http, { type RequestListener } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { EventHub } from '../hub.ts';
import { ProfileStore } from '../profiles.ts';
import type { UsageRecord } from './parse.ts';
import { hitRecorder, limitRecorder, usageRoutes, type UsageService } from './routes.ts';
import type { UsageStore } from './store.ts';

let server: http.Server | undefined;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-usage-routes-'));
afterEach(() => new Promise<void>((done) => { if (server) server.close(() => done()); else done(); }));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

let asked: string[] = [];
async function serve(service: Partial<UsageService>, o: { profiles?: ProfileStore; root?: string } = {}): Promise<string> {
  asked = [];
  const routes = usageRoutes({
    hub: new EventHub(), profiles: o.profiles ?? new ProfileStore(tmp), root: () => o.root ?? '/tmp/app',
    service: (p, profile) => { asked.push(`${p}:${profile}`); return service as UsageService; },
  });
  server = http.createServer(((req, res) => routes[req.url!.split('?')[0]!]!(req, res)) as RequestListener);
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('hitRecorder', () => {
  const recorder = () => {
    const got: UsageRecord[] = [];
    let t = 1000;
    const record = hitRecorder({ append: (r: readonly UsageRecord[]) => got.push(...r) } as unknown as UsageStore, () => t++);
    return { got, record };
  };

  it('a rejection is a hit of its window, and the work may go on: extra usage says the same', () => {
    const { got, record } = recorder();
    record({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: 50 });
    record({ status: 'rejected', rateLimitType: 'seven_day', resetsAt: 60, isUsingOverage: true, overageStatus: 'allowed' });
    record({ status: 'rejected', rateLimitType: 'seven_day_opus', resetsAt: 70 });
    expect(got).toEqual([
      { k: 'h', ts: 1000, kind: '5h', resets: 50_000 },
      { k: 'h', ts: 1001, kind: 'week', resets: 60_000, overage: true },
      { k: 'h', ts: 1002, kind: 'week', resets: 70_000 },
    ]);
  });

  it('says when the work went on on extra usage: a limit of one model leaves the others free, so only a whole limit counts', () => {
    const { got, record } = recorder();
    record({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: 50 });
    record({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: 50, isUsingOverage: true });
    record({ status: 'rejected', rateLimitType: 'seven_day_opus', resetsAt: 70, isUsingOverage: true });
    expect(got).toEqual([
      { k: 'h', ts: 1000, kind: '5h', resets: 50_000 },
      { k: 'h', ts: 1001, kind: '5h', resets: 50_000, overage: true },
      { k: 'h', ts: 1002, kind: 'week', resets: 70_000 },
    ]);
  });

  it('what is allowed, and the extra usage limit itself, is no hit', () => {
    const { got, record } = recorder();
    record({ status: 'allowed', rateLimitType: 'seven_day', resetsAt: 60 });
    record({ status: 'allowed_warning', rateLimitType: 'five_hour', resetsAt: 60 });
    record({ status: 'rejected', rateLimitType: 'overage', resetsAt: 60 });
    record({ status: 'rejected' });
    expect(got).toEqual([]);
  });

  it('one hit per window, however often the SDK repeats it', () => {
    const { got, record } = recorder();
    for (let i = 0; i < 3; i++) record({ status: 'rejected', rateLimitType: 'seven_day', resetsAt: 60 });
    expect(got).toHaveLength(1);
  });
});

describe('limitRecorder', () => {
  it('a spend reading only when it moved, and it stands apart from the limits', () => {
    const got: UsageRecord[] = [];
    const record = limitRecorder({ append: (r: readonly UsageRecord[]) => got.push(...r) } as unknown as UsageStore, () => 7);
    const stats = (used: number) => ({ context: null, cost: null, limits: null, extra: { used, limit: 10_000, currency: 'USD' } });
    record(stats(1200));
    record(stats(1200));
    record(stats(1500));
    expect(got).toEqual([
      { k: 'x', ts: 7, used: 1200, limit: 10_000, currency: 'USD' },
      { k: 'x', ts: 7, used: 1500, limit: 10_000, currency: 'USD' },
    ]);
  });
});

describe('/usage', () => {
  it('answers the report of the period asked for, trip by default', async () => {
    const asked: string[] = [];
    const base = await serve({ report: (p) => { asked.push(p); return Promise.resolve({ period: p } as never); } });
    expect(await (await fetch(`${base}/usage?provider=claude&period=7d`)).json()).toMatchObject({ period: '7d' });
    await fetch(`${base}/usage?provider=codex`);
    expect(asked).toEqual(['7d', 'trip']);
  });

  it('refuses an unknown provider or period and any write', async () => {
    const base = await serve({});
    expect((await fetch(`${base}/usage?provider=x`)).status).toBe(400);
    expect((await fetch(`${base}/usage?provider=claude&period=1y`)).status).toBe(400);
    expect((await fetch(`${base}/usage?provider=claude`, { method: 'POST' })).status).toBe(405);
  });

  it('a failing report is a 500, not a hang', async () => {
    const base = await serve({ report: () => Promise.reject(new Error('disk')) });
    expect((await fetch(`${base}/usage?provider=claude`)).status).toBe(500);
  });
});

describe('/usage per profile', () => {
  const report = { report: (p: string) => Promise.resolve({ period: p } as never) };
  const work = () => {
    const profiles = new ProfileStore(tmp);
    const w = profiles.create({ name: 'Work', colour: '#336699' });
    profiles.assign('/tmp/work-app', w.id);
    return { profiles, w };
  };

  it("the report defaults to the window's profile, and lists the profiles", async () => {
    const { profiles, w } = work();
    const base = await serve(report, { profiles, root: '/tmp/work-app' });
    const r = await (await fetch(`${base}/usage?provider=claude`)).json();
    expect(r.profile).toBe(w.id);
    expect(r.profiles.map((p: { id: string; name: string }) => [p.id, p.name])).toEqual([['main', 'Personal'], [w.id, 'Work']]);
    expect((await (await fetch(`${base}/usage?provider=claude&profile=main`)).json()).profile).toBe('main');
    expect(asked).toEqual([`claude:${w.id}`, 'claude:main']);
    const plain = await (await fetch(`${(await serve(report, { profiles }))}/usage?provider=codex`)).json();
    expect(plain.profile).toBe('main');
    expect(asked).toEqual(['codex:main']);
  });

  it('an unknown profile is 400; a window whose profile is gone has no default but may ask for one', async () => {
    const { profiles, w } = work();
    const base = await serve(report, { profiles, root: '/tmp/work-app' });
    expect((await fetch(`${base}/usage?provider=claude&profile=nope`)).status).toBe(400);
    profiles.remove(w.id);
    expect((await fetch(`${base}/usage?provider=claude`)).status).toBe(409);
    expect((await fetch(`${base}/usage?provider=claude&profile=main`)).status).toBe(200);
  });

  it('a reset is of the profile it names, else the window\'s', async () => {
    const { profiles, w } = work();
    let resets = 0;
    const base = await serve({ reset: () => { resets++; } }, { profiles, root: '/tmp/work-app' });
    const post = (body: object) => fetch(`${base}/usage/reset`, { method: 'POST', body: JSON.stringify(body) });
    expect((await post({ provider: 'claude' })).status).toBe(200);
    expect((await post({ provider: 'claude', profile: 'main' })).status).toBe(200);
    expect((await post({ provider: 'claude', profile: 'nope' })).status).toBe(400);
    expect(asked).toEqual([`claude:${w.id}`, 'claude:main']);
    expect(resets).toBe(2);
  });
});

describe('/usage/reset', () => {
  const post = (base: string, body: string) => fetch(`${base}/usage/reset`, { method: 'POST', body });

  it('resets the provider it names', async () => {
    let resets = 0;
    const base = await serve({ reset: () => { resets++; } });
    expect((await post(base, '{"provider":"codex"}')).status).toBe(200);
    expect(resets).toBe(1);
  });

  it('refuses a bad body and GET', async () => {
    const base = await serve({ reset: () => { throw new Error('no'); } });
    expect((await post(base, '{"provider":"x"}')).status).toBe(400);
    expect((await post(base, 'nope')).status).toBe(400);
    expect((await fetch(`${base}/usage/reset`)).status).toBe(405);
  });

  it('a body over the limit is 413, never buffered whole (issue 468)', async () => {
    let resets = 0;
    const base = await serve({ reset: () => { resets++; } });
    expect((await post(base, JSON.stringify({ provider: 'codex', pad: 'x'.repeat(64 * 1024) }))).status).toBe(413);
    expect(resets).toBe(0);
  });
});
