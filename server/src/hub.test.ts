import { describe, it, expect, vi, afterEach } from 'vitest';
import { reduceTasks, type ServerEvent } from '@nota-bene/shared';
import { EventHub, PAGE_SIZE, REPORT_WAIT_MS } from './hub.ts';
import { guard } from './errors.ts';

const user = (id: string): Extract<ServerEvent, { kind: 'user' }> => ({ kind: 'user', id, text: id, ts: 1 });

function sock() {
  const frames: string[] = [];
  return { frames, send: (d: string) => void frames.push(d) };
}

afterEach(() => vi.restoreAllMocks());

describe('EventHub: lossy frames and a running ! command', () => {
  it('a lossy frame skips a socket that is far behind, and only that one', () => {
    const hub = new EventHub();
    const fast = sock();
    const slow = { ...sock(), buffered: () => 5 * 1024 * 1024 };
    hub.attach(fast);
    hub.attach(slow);
    hub.emit({ kind: 'shell-out', id: 'r', text: 'x', truncated: false }, { store: false, lossy: true });
    hub.emit({ kind: 'shell-out', id: 'r', text: 'y', truncated: false }, { store: false });
    expect(fast.frames).toHaveLength(3); // replay + both
    expect(slow.frames).toHaveLength(2); // replay + the one that was not lossy
  });

  it('says when a lossy frame was skipped, and only then', () => {
    const hub = new EventHub();
    let behind = 5 * 1024 * 1024;
    hub.attach({ ...sock(), buffered: () => behind });
    const out = { kind: 'shell-out', id: 'r', text: 'x', truncated: false } as const;
    expect(hub.emit(out, { store: false, lossy: true })).toBe(true);
    behind = 0;
    expect(hub.emit(out, { store: false, lossy: true })).toBe(false);
    expect(hub.emit(out, { store: false })).toBe(false);
  });

  it('a compaction keeps the start of a run that has not ended, and lets an ended run go', () => {
    const hub = new EventHub();
    hub.emit({ kind: 'shell-start', id: 'live', cmd: 'sleep 9' });
    hub.emit({ kind: 'shell-start', id: 'done', cmd: 'ls' });
    hub.emit({ kind: 'shell-end', id: 'done', cmd: 'ls', output: '', truncated: false, code: 0 });
    hub.emit({ kind: 'agent', e: { t: 'compacted', preTokens: 1 } });
    hub.cut({ archive: () => 1 });
    const s = sock();
    hub.attach(s);
    const kept = (JSON.parse(s.frames[0]!) as { events: ServerEvent[] }).events;
    expect(kept.filter((e) => e.kind === 'shell-start').map((e) => (e as { id: string }).id)).toEqual(['live']);
    expect(kept.some((e) => e.kind === 'shell-end')).toBe(false);
  });
});

describe('EventHub', () => {
  it('late subscriber gets a replay of stored events', () => {
    const hub = new EventHub();
    hub.emit(user('a'));
    hub.emit(user('b'));
    const s = sock();
    hub.attach(s);
    expect(s.frames).toHaveLength(1);
    expect(JSON.parse(s.frames[0]!)).toEqual({ kind: 'replay', events: [user('a'), user('b')] });
    hub.emit(user('c'));
    expect(JSON.parse(s.frames[1]!)).toEqual(user('c'));
  });

  it('clients() counts attached sockets and drops a detached one', () => {
    const hub = new EventHub();
    expect(hub.clients()).toBe(0);
    const off = hub.attach(sock());
    hub.attach(sock());
    expect(hub.clients()).toBe(2);
    off();
    expect(hub.clients()).toBe(1);
  });

  it('store:false events reach live sockets but not the replay', () => {
    const hub = new EventHub();
    const live = sock();
    hub.attach(live);
    hub.emit({ kind: 'server-error', where: 'x', message: 'boom' }, { store: false });
    expect(JSON.parse(live.frames[1]!).kind).toBe('server-error');
    const late = sock();
    hub.attach(late);
    expect(JSON.parse(late.frames[0]!)).toEqual({ kind: 'replay', events: [] });
  });

  it('reset replaces history', () => {
    const hub = new EventHub();
    hub.emit(user('a'));
    hub.reset([user('z')]);
    const s = sock();
    hub.attach(s);
    expect(JSON.parse(s.frames[0]!).events).toEqual([user('z')]);
  });

  it('reset sends every connected socket the new replay, so its feed empties', () => {
    const hub = new EventHub();
    const a = sock();
    const b = sock();
    hub.attach(a);
    hub.attach(b);
    hub.emit(user('old'));
    hub.reset();
    hub.reset([user('h')]);
    for (const s of [a, b]) {
      expect(s.frames.slice(2).map((f) => JSON.parse(f))).toEqual([{ kind: 'replay', events: [] }, { kind: 'replay', events: [user('h')] }]);
    }
    hub.emit(user('live'));
    expect(JSON.parse(a.frames.at(-1)!)).toEqual(user('live'));
  });

  it('stamps ts only when absent and only on kinds that have it', () => {
    const hub = new EventHub();
    const s = sock();
    hub.attach(s);
    hub.emit({ kind: 'user', id: 'a', text: 'a' });
    hub.emit({ kind: 'session', id: null, root: '/r', title: null, model: null });
    expect(typeof JSON.parse(s.frames[1]!).ts).toBe('number');
    expect(JSON.parse(s.frames[2]!)).not.toHaveProperty('ts');
  });

  it('a throwing socket is dropped and does not break others', () => {
    const hub = new EventHub();
    let n = 0;
    const bad = { send: vi.fn(() => { if (++n > 1) throw new Error('closed'); }) };
    const good = sock();
    hub.attach(bad);
    hub.attach(good);
    hub.emit(user('a'));
    hub.emit(user('b'));
    expect(good.frames).toHaveLength(3);
    expect(bad.send).toHaveBeenCalledTimes(2); // replay + first emit, then dropped
  });

  it('detach stops delivery', () => {
    const hub = new EventHub();
    const s = sock();
    const off = hub.attach(s);
    off();
    hub.emit(user('a'));
    expect(s.frames).toHaveLength(1);
  });
});

describe('EventHub.cut (R-M7-1, R-M7-2)', () => {
  type Stored = Exclude<ServerEvent, { kind: 'replay' }>;
  const agent = (e: Extract<ServerEvent, { kind: 'agent' }>['e']): Stored => ({ kind: 'agent', e, ts: 1 });
  const boundary = agent({ t: 'compacted', preTokens: 100 });
  const session: Stored = { kind: 'session', id: 's1', root: '/r', title: null, model: null };
  const replayOf = (hub: EventHub) => { const s = sock(); hub.attach(s); return JSON.parse(s.frames[0]!) as { events: ServerEvent[]; earlier?: number }; };

  it('cut keeps the boundary and later frames', () => {
    const hub = new EventHub();
    for (const ev of [user('a'), agent({ t: 'message', id: 'm1', text: 'x' }), user('/compact'), boundary, agent({ t: 'message', id: 'm2', text: 'y' })]) hub.emit(ev);
    const archived: ServerEvent[][] = [];
    const cut = hub.cut({ archive: (pages) => { archived.push(...pages); return 1; } });
    expect(cut).toEqual([user('a'), agent({ t: 'message', id: 'm1', text: 'x' }), user('/compact')]); // the /compact goes too
    expect(archived).toEqual([cut]);
    const r = replayOf(hub);
    expect(r.events).toEqual([boundary, agent({ t: 'message', id: 'm2', text: 'y' })]);
    expect(r.earlier).toBe(1);
  });

  it('cut archives everything before the boundary, and also keeps what a replay still needs: the last session event, an open ask, a running task, and what `keep` says', () => {
    const hub = new EventHub();
    const ask = (id: string): Stored => ({ kind: 'permission', id, toolName: 'Bash', input: {}, ts: 1 });
    const done = (id: string): Stored => ({ kind: 'permission-done', id, allow: true, ts: 1 });
    const task = (id: string, phase: 'started' | 'progress' | 'done'): Stored => agent({ t: 'task', id, phase });
    const before = [{ ...session, title: 'old' }, user('a'), ask('p1'), done('p1'), task('t1', 'started'), task('t2', 'started'),
      ask('p2'), task('t1', 'progress'), task('t2', 'done'), session, user('b')];
    for (const ev of [...before, boundary]) hub.emit(ev);
    const archived: ServerEvent[][] = [];
    hub.keep = (ev) => ev.kind === 'user' && ev.id === 'b';
    const cut = hub.cut({ archive: (pages) => { archived.push(...pages); return 1; } });
    expect(cut).toEqual(before); // segments are whole: the kept items are in it too (R-M7-12 ruling)
    expect(archived).toEqual([before]);
    // t2 finished: its started and end stay too (finished tasks replay like running ones)
    expect(replayOf(hub).events).toEqual([task('t1', 'started'), task('t2', 'started'), ask('p2'), task('t1', 'progress'), task('t2', 'done'), session, user('b'), boundary]);
  });

  it('a resumed agent (a second `started` of its id carrying the SendMessage call) replays to the same state after a cut (R-M7-12)', () => {
    const hub = new EventHub();
    const t = (phase: 'started' | 'progress' | 'done', call?: string): Stored => agent({ t: 'task', id: 'k', phase, desc: 'rev', type: 'local_agent', ...(call ? { call } : {}) });
    const before = [t('started', 'toolu_A'), t('progress'), t('done'), t('started', 'toolu_SEND'), t('progress')];
    for (const ev of before) hub.emit(ev);
    const whole = reduceTasks({}, { kind: 'replay', events: [...before, boundary], ts: 0 } as ServerEvent);
    expect(whole.k).toMatchObject({ call: 'toolu_A', status: 'running' });
    hub.emit(boundary);
    hub.cut({ archive: () => 1 });
    const kept = replayOf(hub).events;
    expect(reduceTasks({}, { kind: 'replay', events: kept, ts: 0 } as ServerEvent)).toEqual(whole);
    expect(hub.callState('toolu_A').live).toBe(true);
  });

  it('segments never overlap: a kept item is archived once, and dropped from the hub once nothing needs it', () => {
    const hub = new EventHub();
    const archived: ServerEvent[][] = [];
    const archive = (pages: ServerEvent[][]) => { archived.push(...pages); return archived.length; };
    let waiting = true;
    hub.keep = (ev) => waiting && ev.kind === 'user' && ev.id === 'u1';
    const b2 = agent({ t: 'compacted', preTokens: 200 });
    const b3 = agent({ t: 'compacted', preTokens: 300 });
    for (const ev of [user('u1'), user('x'), boundary, user('y')]) hub.emit(ev);
    hub.cut({ archive });
    hub.emit(b2);
    hub.cut({ archive });
    expect(archived).toEqual([[user('u1'), user('x')], [boundary, user('y')]]);
    expect(replayOf(hub).events).toEqual([user('u1'), b2]);
    waiting = false; // its turn ended: the next cut drops it from the hub and writes nothing of it again
    hub.emit(b3);
    hub.cut({ archive });
    expect(archived[2]).toEqual([b2]);
    expect(replayOf(hub).events).toEqual([b3]);
  });

  it('kept items are marked as archived only after the write returns: a failed cut leaves them for the next one', () => {
    const hub = new EventHub();
    hub.keep = (ev) => ev.kind === 'user' && ev.id === 'u1';
    hub.emit(user('u1'));
    hub.emit(boundary);
    expect(() => hub.cut({ archive: () => { throw new Error('ENOSPC'); } })).toThrow('ENOSPC');
    const b2 = agent({ t: 'compacted', preTokens: 200 });
    hub.emit(b2);
    const written: ServerEvent[][] = [];
    hub.cut({ archive: (pages) => { written.push(...pages); return 1; } });
    expect(written).toEqual([[user('u1'), boundary]]);
  });

  it('an unfinished task keeps only its started, last progress and last updated with a desc; the tasks replay the same', () => {
    const hub = new EventHub();
    let ts = 0;
    const task = (e: Omit<Extract<Stored, { kind: 'agent' }>['e'] & { t: 'task' }, 't'>): Stored => ({ kind: 'agent', e: { t: 'task', ...e }, ts: ++ts });
    const archived: ServerEvent[][] = [];
    const archive = (pages: ServerEvent[][]) => { archived.push(...pages); return archived.length; };
    const tasksOf = () => reduceTasks({}, replayOf(hub) as ServerEvent);
    hub.emit(task({ id: 'bg', phase: 'started', desc: 'build', type: 'local_agent' }));
    hub.emit(task({ id: 'bg', phase: 'updated', desc: 'build, step 2' }));
    for (let i = 0; i < 200; i++) hub.emit(task({ id: 'bg', phase: 'progress', tokens: i, tool: 'Bash', summary: `s${i}` }));
    hub.emit(task({ id: 'bg', phase: 'updated' })); // no desc: changes nothing in the reducer
    let expected = tasksOf();
    hub.emit(boundary);
    hub.cut({ archive });
    expect(tasksOf()).toEqual(expected);
    for (let i = 200; i < 400; i++) hub.emit(task({ id: 'bg', phase: 'progress', tokens: i, tool: 'Read', summary: `s${i}` }));
    expected = tasksOf();
    hub.emit(agent({ t: 'compacted', preTokens: 200 }));
    hub.cut({ archive });
    const kept = replayOf(hub).events.filter((e) => e.kind === 'agent' && e.e.t === 'task');
    expect(kept.length).toBeLessThanOrEqual(3);
    expect(tasksOf()).toEqual(expected);
    expect(tasksOf().bg).toMatchObject({ desc: 'build, step 2', tokens: 399, summary: 's399' });
    // everything is still archived, once
    const all = archived.flat().filter((e) => e.kind === 'agent' && e.e.t === 'task');
    expect(all).toHaveLength(1 + 1 + 400 + 1);
    expect(new Set(all).size).toBe(all.length);
  });

  it('finished tasks (the last 20) replay the same after a cut: first end wins, nothing after it counts', () => {
    const hub = new EventHub();
    let ts = 0;
    const task = (e: object): Stored => ({ kind: 'agent', e: { t: 'task', ...e } as never, ts: ++ts });
    const tasksOf = () => reduceTasks({}, replayOf(hub) as ServerEvent);
    hub.emit(task({ id: 'run', phase: 'started', desc: 'run', type: 'local_agent' }));
    hub.emit(task({ id: 'x', phase: 'started', desc: 'x', type: 'local_bash' }));
    hub.emit(task({ id: 'x', phase: 'progress', tokens: 3, tool: 'Bash', summary: 'a' }));
    hub.emit(task({ id: 'x', phase: 'done', status: 'stopped' }));
    hub.emit(task({ id: 'x', phase: 'done' }));
    hub.emit(task({ id: 'x', phase: 'progress', tokens: 99, tool: 'late', summary: 'late' }));
    hub.emit(task({ id: 'x', phase: 'updated', desc: 'x renamed' }));
    for (let i = 0; i < 25; i++) { hub.emit(task({ id: `t${i}`, phase: 'started', desc: `t${i}` })); hub.emit(task({ id: `t${i}`, phase: 'done' })); }
    const expected = tasksOf();
    expect(expected.x).toBeUndefined(); // pushed out by the cap
    expect(Object.keys(expected)).toHaveLength(21);
    hub.emit(boundary);
    hub.cut({ archive: () => 1 });
    expect(tasksOf()).toEqual(expected);
    const kept = replayOf(hub).events.filter((e) => e.kind === 'agent' && e.e.t === 'task');
    expect(kept.length).toBe(1 + 20 * 2); // run, and per finished its started and done
    expect(hub.task('run')).toMatchObject({ status: 'running' });
    expect(hub.task('x')).toBeUndefined();
  });

  it('a finished task with progress, a second end and a later update keeps what the reducer reads', () => {
    const hub = new EventHub();
    let ts = 0;
    const task = (e: object): Stored => ({ kind: 'agent', e: { t: 'task', ...e } as never, ts: ++ts });
    for (const e of [{ id: 'x', phase: 'started', desc: 'x', type: 'local_bash' }, { id: 'x', phase: 'progress', tokens: 3, tool: 'Bash', summary: 'a' },
      { id: 'x', phase: 'done', status: 'stopped' }, { id: 'x', phase: 'done' }, { id: 'x', phase: 'progress', tokens: 99, tool: 'late', summary: 'late' },
      { id: 'x', phase: 'updated', desc: 'x renamed' }]) hub.emit(task(e));
    const expected = reduceTasks({}, replayOf(hub) as ServerEvent);
    expect(expected.x).toMatchObject({ status: 'stopped', tokens: 3, desc: 'x renamed' });
    hub.emit(boundary);
    hub.cut({ archive: () => 1 });
    expect(reduceTasks({}, replayOf(hub) as ServerEvent)).toEqual(expected);
  });

  it('the bg flag survives a cut: the last update that carries it is kept', () => {
    const hub = new EventHub();
    let ts = 0;
    const task = (e: object): Stored => ({ kind: 'agent', e: { t: 'task', ...e } as never, ts: ++ts });
    for (const e of [{ id: 'x', phase: 'started', desc: 'x', type: 'local_bash', bg: false }, { id: 'x', phase: 'updated', bg: true },
      { id: 'x', phase: 'updated', desc: 'renamed' }, { id: 'x', phase: 'progress', tokens: 1, tool: 't', summary: 's' }]) hub.emit(task(e));
    const expected = reduceTasks({}, replayOf(hub) as ServerEvent);
    expect(expected.x).toMatchObject({ bg: true, desc: 'renamed' });
    hub.emit(boundary);
    hub.cut({ archive: () => 1 });
    expect(reduceTasks({}, replayOf(hub) as ServerEvent)).toEqual(expected);
  });

  it('a failing archive leaves the history as it was', () => {
    const hub = new EventHub();
    hub.emit(user('a'));
    hub.emit(boundary);
    expect(() => hub.cut({ archive: () => { throw new Error('ENOSPC'); } })).toThrow('ENOSPC');
    expect(replayOf(hub)).toEqual({ kind: 'replay', events: [user('a'), boundary] });
  });

  it('no boundary, or nothing before it: nothing is cut or archived', () => {
    const hub = new EventHub();
    let calls = 0;
    hub.emit(user('a'));
    expect(hub.cut({ archive: () => ++calls })).toEqual([]);
    hub.reset([boundary]);
    expect(hub.cut({ archive: () => ++calls })).toEqual([]);
    expect(calls).toBe(0);
  });

  it('reset carries `earlier` into every replay while it is > 0; a plain reset drops it', () => {
    const hub = new EventHub();
    const live = sock();
    hub.attach(live);
    hub.reset([boundary], { earlier: 2 });
    expect(JSON.parse(live.frames[1]!)).toEqual({ kind: 'replay', events: [boundary], earlier: 2 });
    expect(replayOf(hub).earlier).toBe(2);
    hub.reset([], { earlier: 0 });
    expect(replayOf(hub)).toEqual({ kind: 'replay', events: [] });
    hub.reset([boundary], { earlier: 3 });
    hub.reset();
    expect(replayOf(hub)).toEqual({ kind: 'replay', events: [] });
  });
});

describe('EventHub: the history in pages', () => {
  type Stored = Exclude<ServerEvent, { kind: 'replay' }>;
  const agent = (e: Extract<ServerEvent, { kind: 'agent' }>['e']): Stored => ({ kind: 'agent', e, ts: 1 });
  const boundary = agent({ t: 'compacted', preTokens: 100 });
  /** half a page: every second one fills a page */
  const big = (id: string): Stored => ({ kind: 'user', id, text: 'x'.repeat(PAGE_SIZE / 2), ts: 1, historic: true });
  const replayOf = (hub: EventHub, paged = false) => { const s = { ...sock(), paged }; hub.attach(s); return JSON.parse(s.frames[0]!) as { events: ServerEvent[]; earlier?: number }; };
  const ids = (evs: ServerEvent[]) => evs.map((e) => (e as { id?: string }).id ?? (e.kind === 'agent' ? e.e.t : e.kind));
  /** 7 half pages: pages [1,2] [3,4] [5,6], then 7 */
  const seven = () => { const hub = new EventHub(); for (let i = 1; i <= 7; i++) hub.emit(big(`${i}`)); return hub; };

  it('a paged socket gets the last full page and what follows it; any other socket gets it all', () => {
    const hub = seven();
    expect(ids(replayOf(hub).events)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
    expect(replayOf(hub).earlier).toBeUndefined();
    const r = replayOf(hub, true);
    expect(ids(r.events)).toEqual(['5', '6', '7']);
    expect(r.earlier).toBe(2);
  });

  it('a history shorter than two pages goes whole to a paged socket', () => {
    const hub = new EventHub();
    for (const id of ['1', '2', '3']) hub.emit(big(id));
    expect(replayOf(hub, true)).toEqual(replayOf(hub));
  });

  it('page(n) is the newest page below n, numbered after the archived segments', () => {
    const hub = new EventHub();
    hub.reset([], { earlier: 4 });
    for (let i = 1; i <= 7; i++) hub.emit(big(`${i}`));
    expect(replayOf(hub, true).earlier).toBe(6);
    const p = hub.page(7)!;
    expect([ids(p.events), p.segment, p.more]).toEqual([['3', '4'], 6, true]);
    expect(ids(hub.page(6)!.events)).toEqual(['1', '2']);
    expect(hub.page(6)).toMatchObject({ segment: 5, more: true }); // the archive has older ones
    expect(hub.page(5)).toBeNull(); // the archive's
    expect(hub.page(99)).toMatchObject({ segment: 7 }); // a number past the last: the newest
    expect(new EventHub().page(1)).toBeNull();
    const none = seven();
    expect(none.page(2)).toMatchObject({ segment: 1, more: false });
    // all: every page below n at once
    const all = hub.page(7, true)!;
    expect([ids(all.events), all.segment, all.more]).toEqual([['1', '2', '3', '4'], 5, true]);
    expect(none.page(3, true)).toMatchObject({ segment: 1, more: false });
  });

  it('a later page does not move the numbers a socket already holds', () => {
    const hub = seven();
    const before = hub.page(3)!;
    for (let i = 8; i <= 11; i++) hub.emit(big(`${i}`));
    expect(hub.page(3)).toEqual(before);
    expect(replayOf(hub, true).earlier).toBe(4);
  });

  it('what is still open where the paged replay begins stays in it, before the rest and in its order', () => {
    const hub = new EventHub();
    const session: Stored = { kind: 'session', id: 's1', root: '/r', title: null, model: null };
    const call = (id: string): Stored => agent({ t: 'tool-call', id, name: 'Bash', input: {}, sub: false });
    const result = (id: string): Stored => agent({ t: 'tool-update', id, text: 'out', isError: false });
    const ask = (id: string): Stored => ({ kind: 'permission', id, toolName: 'Bash', input: {}, ts: 1 });
    const task = (id: string, phase: 'started' | 'done'): Stored => agent({ t: 'task', id, phase });
    hub.keep = (ev) => ev.kind === 'user' && ev.id === 'waiting';
    const head: Stored[] = [
      { ...session, title: 'old' }, session, user('answered'), agent({ t: 'turn-start' }), agent({ t: 'turn-end', stop: 'done', secs: 1, answers: 'all', queued: 0 }),
      call('ended-with-its-turn'), agent({ t: 'turn-end', stop: 'interrupted', secs: 1, answers: 'all', queued: 0 }),
      user('waiting'), agent({ t: 'turn-start' }), call('done'), result('done'), call('open'), ask('p-done'), { kind: 'permission-done', id: 'p-done', allow: true, ts: 1 }, ask('p-open'),
      { kind: 'shell-start', id: 'sh-done', cmd: 'ls', ts: 1 }, { kind: 'shell-end', id: 'sh-done', cmd: 'ls', output: '', truncated: false, code: 0, ts: 1 }, { kind: 'shell-start', id: 'sh-open', cmd: 'sleep 9', ts: 1 },
      task('t-open', 'started'),
    ];
    for (const ev of [...head, big('1'), big('2'), big('3'), big('4'), result('open'), big('5')]) hub.emit(ev);
    const r = replayOf(hub, true);
    expect(r.earlier).toBe(1);
    expect(r.events).toEqual([session, user('waiting'), agent({ t: 'turn-start' }), call('open'), ask('p-open'), { kind: 'shell-start', id: 'sh-open', cmd: 'sleep 9', ts: 1 }, task('t-open', 'started'),
      big('3'), big('4'), result('open'), big('5')]);
    expect(hub.page(2)!.events).toEqual([...head, big('1'), big('2')]); // a page is whole: what stays is in it too
  });

  it('a page begins with what is still open before it, so its own events find their items: a result its call, a transcript its message', () => {
    const hub = new EventHub();
    const call = agent({ t: 'tool-call', id: 'x', name: 'Read', input: {}, sub: false });
    const result = agent({ t: 'tool-update', id: 'x', text: 'out', isError: false });
    const voice: Stored = { kind: 'user', id: 'v', text: '', ts: 1, voice: { id: 'v', ms: 1, wave: [] } };
    const said: Stored = { kind: 'voice-text', id: 'v', text: 'hi', ts: 1 };
    const told: Stored = { kind: 'user', id: 'old', text: '', ts: 1, voice: { id: 'old', ms: 1, wave: [] } };
    for (const ev of [told, { kind: 'voice-text', id: 'old', text: 'x', ts: 1 } as Stored, big('1'), call, voice, big('2'), big('3'), result, said, big('4'), big('5'), big('6'), big('7')]) hub.emit(ev);
    expect(hub.page(3)!.events).toEqual([call, voice, big('3'), result, said, big('4')]);
    expect(ids(hub.page(4)!.events)).toEqual(['5', '6']); // nothing is open any more
    expect(ids(hub.page(4, true)!.events)).toEqual(['old', 'old', '1', 'tool-call', 'v', '2', '3', 'tool-update', 'v', '4', '5', '6']); // all of it: nothing comes before
  });

  it('what a cut kept fills no page: a page is never empty, and the next cut archives it under the number it had', () => {
    const hub = new EventHub();
    const huge: Stored = { kind: 'user', id: 'huge', text: 'x'.repeat(PAGE_SIZE + 1), ts: 1 };
    hub.keep = (ev) => ev.kind === 'user' && ev.id === 'huge';
    const archived: ServerEvent[][] = [];
    const archive = (pages: ServerEvent[][]) => { archived.push(...pages); return archived.length; };
    hub.emit(huge);
    hub.emit(boundary);
    hub.cut({ archive });
    for (let i = 1; i <= 5; i++) hub.emit(big(`${i}`));
    const held = hub.page(3)!;
    expect([ids(held.events), held.segment]).toEqual([['huge', 'compacted', '1', '2'], 2]);
    hub.emit(agent({ t: 'compacted', preTokens: 200 }));
    hub.cut({ archive });
    expect(archived[held.segment - 1]).toEqual(held.events.slice(1)); // without what segment 1 already has
  });

  it('a page never ends inside a streamed block, whose chunks leave the history later', () => {
    const hub = new EventHub();
    hub.emit(big('1'));
    hub.emit(agent({ t: 'message-start' }));
    hub.emit(agent({ t: 'message-chunk', text: 'he' }));
    hub.emit(big('2'));
    hub.emit(big('3')); // a page is full, the block still open
    hub.emit(agent({ t: 'message', id: 'm', text: 'hello' }));
    for (const id of ['4', '5', '6']) hub.emit(big(id));
    expect(ids(hub.page(2)!.events)).toEqual(['1', 'message-start', '2', '3', 'message']);
    expect(ids(hub.page(3)!.events)).toEqual(['4', '5']);
  });

  it('a compaction archives the pages as segments of their own, so the numbers stay; what a cut already wrote is not written again', () => {
    const hub = seven();
    hub.keep = (ev) => ev.kind === 'user' && ev.id === '1';
    const archived: ServerEvent[][] = [];
    const archive = (pages: ServerEvent[][]) => { archived.push(...pages); return archived.length; };
    const held = hub.page(3)!;
    hub.emit(boundary);
    hub.cut({ archive });
    expect(archived.map(ids)).toEqual([['1', '2'], ['3', '4'], ['5', '6'], ['7']]);
    expect(held.events).toEqual([big('1'), ...archived[held.segment - 1]!]); // the send still waiting, then the page as archived
    expect(replayOf(hub, true)).toEqual({ kind: 'replay', events: [big('1'), boundary], earlier: 4 });
    expect(hub.page(5)).toBeNull();
    for (let i = 8; i <= 12; i++) hub.emit(big(`${i}`));
    expect(ids(hub.page(6)!.events)).toEqual(['1', 'compacted', '8', '9']); // with the send still waiting, which segment 1 has
    hub.emit(agent({ t: 'compacted', preTokens: 200 }));
    hub.cut({ archive });
    expect(archived.slice(4).map(ids)).toEqual([['compacted', '8', '9'], ['10', '11'], ['12']]);
  });

  it('a reset sends each socket its own replay', () => {
    const hub = new EventHub();
    const far = { ...sock(), paged: true };
    const near = sock();
    hub.attach(far);
    hub.attach(near);
    hub.reset([1, 2, 3, 4, 5].map((i) => big(`${i}`)), { earlier: 1 });
    expect(ids((JSON.parse(far.frames[1]!) as { events: ServerEvent[] }).events)).toEqual(['3', '4', '5']);
    expect(JSON.parse(far.frames[1]!)).toMatchObject({ earlier: 2 });
    expect(ids((JSON.parse(near.frames[1]!) as { events: ServerEvent[] }).events)).toEqual(['1', '2', '3', '4', '5']);
    expect(JSON.parse(near.frames[1]!)).toMatchObject({ earlier: 1 });
  });
});

describe('guard', () => {
  it('guard reports instead of throwing', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const hub = new EventHub();
    const s = sock();
    hub.attach(s);
    const g = guard(hub, 'where', (_n: number) => { throw new Error('bad'); });
    expect(() => g(1)).not.toThrow();
    expect(JSON.parse(s.frames[1]!)).toEqual({ kind: 'server-error', where: 'where', message: 'bad' });
  });
});

describe('callState', () => {
  const task = (e: object) => ({ kind: 'agent' as const, e: { t: 'task', ...e } as never });
  it('a call is live from its task start to its end, and has a result once its tool-update is in', () => {
    const hub = new EventHub();
    expect(hub.callState('toolu_A')).toEqual({ live: false, hasResult: false });
    hub.emit(task({ id: 'k', phase: 'started', desc: 'd', type: 'local_agent', call: 'toolu_A' }));
    expect(hub.callState('toolu_A')).toEqual({ live: true, hasResult: false });
    expect(hub.callState('toolu_B').live).toBe(false);
    hub.emit({ kind: 'agent', e: { t: 'tool-update', id: 'toolu_A', text: 'x', isError: false } });
    hub.emit(task({ id: 'k', phase: 'done' }));
    expect(hub.callState('toolu_A')).toEqual({ live: false, hasResult: true }); // finished: no longer live
  });
});

describe('EventHub.tasksRunning', () => {
  it('counts the running tasks, not the watchers (ambient) nor the finished ones', () => {
    const hub = new EventHub();
    const task = (e: object) => hub.emit({ kind: 'agent', e: { t: 'task', ...e } as never });
    expect(hub.tasksRunning()).toBe(0);
    task({ id: 'a', phase: 'started', desc: 'build', type: 'local_bash' });
    task({ id: 'w', phase: 'started', desc: 'watch', type: 'monitor_mcp', ambient: true });
    expect(hub.tasksRunning()).toBe(1);
    task({ id: 'a', phase: 'done', status: 'done' });
    expect(hub.tasksRunning()).toBe(0);
  });
});

describe('EventHub.reportDue: a background task ended, its report not yet told', () => {
  const at = (hub: EventHub, ts: number, e: object) => hub.emit({ kind: 'agent', e, ts } as never);
  const task = (hub: EventHub, ts: number, e: object) => at(hub, ts, { t: 'task', ...e });

  it('is due from the end of a background task until the agent starts its turn', () => {
    const hub = new EventHub();
    task(hub, 1000, { id: 'a', phase: 'started', desc: 'review', type: 'local_agent', bg: true });
    expect(hub.reportDue(1000)).toBe(false);
    task(hub, 2000, { id: 'a', phase: 'done', status: 'done' });
    expect(hub.tasksRunning()).toBe(0);
    expect(hub.reportDue(2000 + REPORT_WAIT_MS - 1)).toBe(true);
    at(hub, 5000, { t: 'turn-start' });
    expect(hub.reportDue(5000)).toBe(false);
  });

  it('a task that blocked its call, a watcher, or a CLI that never reports: not due, or not for long', () => {
    const hub = new EventHub();
    task(hub, 0, { id: 'f', phase: 'started', desc: 'run', type: 'local_bash', bg: false });
    task(hub, 0, { id: 'w', phase: 'started', desc: 'watch', type: 'monitor_mcp', bg: true, ambient: true });
    task(hub, 10, { id: 'f', phase: 'done' });
    task(hub, 10, { id: 'w', phase: 'done' });
    expect(hub.reportDue(10)).toBe(false);
    task(hub, 20, { id: 'b', phase: 'started', desc: 'build', type: 'local_bash', bg: true });
    task(hub, 30, { id: 'b', phase: 'done' });
    expect(hub.reportDue(30 + REPORT_WAIT_MS)).toBe(false);
  });

  it('one that ended during a turn is due from that turn\'s end; a replayed history owes nothing', () => {
    const hub = new EventHub();
    at(hub, 0, { t: 'turn-start' });
    task(hub, 0, { id: 'a', phase: 'started', desc: 'review', type: 'local_agent', bg: true });
    task(hub, 10, { id: 'a', phase: 'done' });
    at(hub, 50_000, { t: 'turn-end', stop: 'done', secs: 1, answers: [], queued: 0 });
    expect(hub.reportDue(50_000 + REPORT_WAIT_MS - 1)).toBe(true);
    const s = sock();
    hub.attach(s);
    hub.reset((JSON.parse(s.frames[0]!) as { events: ServerEvent[] }).events);
    expect(hub.reportDue(50_000)).toBe(false);
  });
});

describe('EventHub.summary: what a window tells of its session', () => {
  const said = (text: string, id = 'm'): Parameters<EventHub['emit']>[0] => ({ kind: 'agent', e: { t: 'message', id, text } } as never);

  it('an empty history has no last message and no replies', () => {
    expect(new EventHub().summary()).toEqual({ last: null, replies: 0, unseen: 0 });
  });

  it('the last is the latest user message or final reply, the replies count the final ones', () => {
    const hub = new EventHub();
    hub.emit({ kind: 'user', id: 'u1', text: 'hi', ts: 10 });
    expect(hub.summary()).toEqual({ last: { role: 'user', text: 'hi', at: 10 }, replies: 0, unseen: 0 });
    hub.emit(said('one', 'a:0'));
    hub.emit({ kind: 'agent', e: { t: 'message-chunk', text: 'streaming' }, ts: 20 } as never);
    hub.emit(said('two', 'a:1'));
    const s = hub.summary();
    expect(s.replies).toBe(2);
    expect(s.last).toMatchObject({ role: 'assistant', text: 'two' });
    hub.reset();
    expect(hub.summary()).toEqual({ last: null, replies: 0, unseen: 0 });
  });

  it('unseen counts the final replies after the seen time; a replayed reply (ts 0) is never unseen', () => {
    const hub = new EventHub();
    hub.emit({ kind: 'agent', e: { t: 'message', id: 'a:0', text: 'old' }, ts: 0 } as never);
    hub.emit({ kind: 'agent', e: { t: 'message', id: 'a:1', text: 'one' }, ts: 100 } as never);
    hub.emit({ kind: 'agent', e: { t: 'message-chunk', text: 'x' }, ts: 150 } as never);
    hub.emit({ kind: 'agent', e: { t: 'message', id: 'a:2', text: 'two' }, ts: 200 } as never);
    expect(hub.summary().unseen).toBe(2);
    expect(hub.summary(100).unseen).toBe(1);
    expect(hub.summary(200).unseen).toBe(0);
    expect(hub.summary(100).replies).toBe(3);
  });

  it('a replayed event without a time (ts 0) is summarised without `at`', () => {
    const hub = new EventHub();
    hub.emit({ kind: 'user', id: 'u1', text: 'old', ts: 0 });
    expect(hub.summary().last).toEqual({ role: 'user', text: 'old' });
    hub.emit({ kind: 'agent', e: { t: 'message', id: 'a:0', text: 'older reply' }, ts: 0 } as never);
    expect(hub.summary().last).toEqual({ role: 'assistant', text: 'older reply' });
    hub.emit({ kind: 'user', id: 'u2', text: 'new', ts: 5 });
    expect(hub.summary().last).toEqual({ role: 'user', text: 'new', at: 5 });
  });

  it('only the last message is made one line, the replies are still all counted', () => {
    const hub = new EventHub();
    for (let i = 0; i < 4; i++) hub.emit(said(`m${i}`, `a:${i}`));
    const evs = (hub as unknown as { history: { e?: { text: string } }[] }).history;
    for (const ev of evs.slice(0, 3)) Object.defineProperty(ev.e, 'text', { get() { throw new Error('read'); } });
    const s = hub.summary();
    expect(s.replies).toBe(4);
    expect(s.last).toMatchObject({ role: 'assistant', text: 'm3' });
  });

  it('the text is one line cut to 120 characters with an ellipsis, Markdown kept', () => {
    const hub = new EventHub();
    hub.emit(said(`# Title\n\n  **bold**\t\ttext ${'x'.repeat(300)}`));
    const t = hub.summary().last!.text;
    expect(t.startsWith('# Title **bold** text xxx')).toBe(true);
    expect(t).toHaveLength(121);
    expect(t.endsWith('…')).toBe(true);
    const short = new EventHub();
    short.emit(said('a'.repeat(120)));
    expect(short.summary().last!.text).toBe('a'.repeat(120));
  });
});

describe('EventHub: streamed chunks and the task state (issue 471)', () => {
  type Stored = Exclude<ServerEvent, { kind: 'replay' }>;
  const agent = (e: Extract<ServerEvent, { kind: 'agent' }>['e']): Stored => ({ kind: 'agent', e, ts: 1 });
  const start = agent({ t: 'message-start' });
  const chunk = (text: string) => agent({ t: 'message-chunk', text });
  const replayOf = (hub: EventHub) => { const s = sock(); hub.attach(s); return (JSON.parse(s.frames[0]!) as { events: ServerEvent[] }).events; };

  it('a final message drops the chunks of the block it closes; its start stays, and so do the chunks of a block still open', () => {
    const hub = new EventHub();
    const tool = agent({ t: 'tool-call', id: 'c1', name: 'Read', input: {}, sub: false });
    const m1 = agent({ t: 'message', id: 'm1', text: 'ab' });
    for (const ev of [start, chunk('a'), chunk('b'), tool, start, chunk('c'), m1]) hub.emit(ev);
    // the first block is closed by m1 (the k-th message takes the k-th open block); the second's chunk came after its start
    expect(replayOf(hub)).toEqual([start, tool, start, chunk('c'), m1]);
    const m2 = agent({ t: 'message', id: 'm2', text: 'c' });
    hub.emit(m2);
    expect(replayOf(hub)).toEqual([start, tool, start, m1, m2]);
  });

  it('a turn that ends with a block open keeps its chunks: the feed shows the partial text', () => {
    const hub = new EventHub();
    const end = agent({ t: 'turn-end', stop: 'interrupted', secs: 1, answers: [], queued: 0 } as never);
    for (const ev of [start, chunk('part'), end, agent({ t: 'message', id: 'late', text: 'x' })]) hub.emit(ev);
    expect(replayOf(hub).filter((e) => e.kind === 'agent' && e.e.t === 'message-chunk')).toEqual([chunk('part')]);
  });

  it('the task state follows the history as it grows, and after a reset', () => {
    const hub = new EventHub();
    const task = (id: string, phase: 'started' | 'done') => agent({ t: 'task', id, phase, ...(phase === 'started' ? { desc: id, call: `call-${id}` } : {}) } as never);
    for (const ev of [task('a', 'started'), task('b', 'started'), task('a', 'done')]) hub.emit(ev);
    expect(hub.task('a')).toEqual(reduceTasks({}, { kind: 'replay', events: replayOf(hub), ts: 0 } as ServerEvent).a);
    expect(hub.runningTasks()).toEqual(['b']);
    expect(hub.tasksRunning()).toBe(1);
    expect(hub.callState('call-b')).toEqual({ live: true, hasResult: false });
    hub.reset([task('c', 'started')]);
    expect(hub.runningTasks()).toEqual(['c']);
    expect(hub.task('a')).toBeUndefined();
  });
});
