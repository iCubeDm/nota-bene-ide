import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '@nota-bene/shared';
import { TurnLedger, activity } from './turns.ts';

type TurnEnd = Extract<AgentEvent, { t: 'turn-end' }>;
const end = (answers: TurnEnd['answers'], stop: TurnEnd['stop'] = 'done'): TurnEnd => ({ t: 'turn-end', stop, secs: 0, answers, queued: 0 });

describe('TurnLedger: one send', () => {
  it('queued → running → settled; waiting counts queued and running sends', () => {
    const t = new TurnLedger();
    t.sent('a');
    expect(t.inFlight('a')).toBe(true);
    expect(t.waiting()).toBe(1);
    expect(t.running('a')).toBe(true);
    expect(t.inFlight('a')).toBe(true);
    expect(t.waiting()).toBe(1);
    t.turnEnd(end(['a']));
    expect(t.inFlight('a')).toBe(false);
    expect(t.waiting()).toBe(0);
  });

  it('a failed, an interrupted and a done turn-end each settle their sends', () => {
    const t = new TurnLedger();
    for (const id of ['a', 'b', 'c']) { t.sent(id); t.running(id); }
    t.turnEnd(end(['a'], 'failed'));
    t.turnEnd(end(['b'], 'interrupted'));
    t.turnEnd(end(['c']));
    expect(t.waiting()).toBe(0);
  });

  it('a send the server could not hand over fails: from queued, or from running', () => {
    const t = new TurnLedger();
    t.sent('a');
    t.failed('a');
    expect(t.running('a')).toBe(false);
    t.sent('b'); t.running('b');
    t.failed('b');
    expect(t.inFlight('b')).toBe(false);
    expect(t.waiting()).toBe(0);
  });

  it('failed() with no id fails every waiting send', () => {
    const t = new TurnLedger();
    t.sent('a'); t.running('a');
    t.sent('b');
    t.sent('c'); t.running('c'); t.turnEnd(end(['c']));
    t.failed();
    expect(t.waiting()).toBe(0);
    expect(t.running('b')).toBe(false);
  });

  it('cancelled: a waiting send is cancelled and no longer waits', () => {
    const t = new TurnLedger();
    t.sent('a'); t.running('a');
    t.sent('b'); t.running('b');
    t.cancelled('b');
    expect(t.inFlight('b')).toBe(false);
    expect(t.waiting()).toBe(1);
  });

  it('"all" answers every waiting send; "none" answers nothing', () => {
    const t = new TurnLedger();
    t.sent('a'); t.running('a');
    t.sent('b');
    t.turnEnd(end('none'));
    expect(t.waiting()).toBe(2);
    t.turnEnd(end('all', 'failed'));
    expect(t.waiting()).toBe(0);
    expect(t.running('b')).toBe(false);
  });
});

describe('TurnLedger: illegal steps throw (programmer errors)', () => {
  it('a known id cannot be sent again', () => {
    const t = new TurnLedger();
    t.sent('a');
    expect(() => t.sent('a')).toThrow(/already known/);
    t.running('a'); t.turnEnd(end(['a']));
    expect(() => t.sent('a')).toThrow(/already known/);
  });

  it('assertNew: throws for a known id, registers nothing', () => {
    const t = new TurnLedger();
    t.assertNew('a');
    expect(() => t.running('a')).toThrow(/unknown send/);
    t.sent('a');
    expect(() => t.assertNew('a')).toThrow(/already known/);
  });

  it('running an id we never registered, or running a send twice', () => {
    const t = new TurnLedger();
    expect(() => t.running('nope')).toThrow(/unknown send/);
    t.sent('a'); t.running('a');
    expect(() => t.running('a')).toThrow(/already running/);
  });
});

describe('TurnLedger: what a real CLI does is tolerated, never thrown', () => {
  it('T1: a turn-end naming an id the ledger never saw (synthetic turns, a send from before a restart) is ignored', () => {
    const t = new TurnLedger();
    t.sent('a'); t.running('a');
    expect(() => t.turnEnd(end(['ghost']))).not.toThrow();
    expect(() => t.running('ghost')).toThrow(/unknown send/);
    expect(t.waiting()).toBe(1);
  });

  it('T2: a turn-end naming an already settled id (after "all", a cancel, a reset, or named twice) is ignored', () => {
    const t = new TurnLedger();
    t.sent('a'); t.running('a');
    t.sent('b'); t.running('b');
    t.sent('c'); t.running('c');
    t.turnEnd(end('all', 'failed')); // an error naming none answers all
    expect(() => t.turnEnd(end(['a']))).not.toThrow(); // the CLI later answers it anyway
    t.sent('d'); t.running('d');
    t.cancelled('d');
    expect(() => t.turnEnd(end(['d']))).not.toThrow();
    t.sent('e'); t.running('e');
    t.turnEnd(end(['e']));
    expect(() => t.turnEnd(end(['e'], 'failed'))).not.toThrow(); // answered twice
    expect(t.waiting()).toBe(0);
    expect(['a', 'd', 'e'].map((id) => t.running(id))).toEqual([false, false, false]);
  });

  it('T3: running a send that was settled while it waited for its turn ("all", reset) is tolerated: false, it stays settled', () => {
    const t = new TurnLedger();
    t.sent('a');
    t.failed(); // an error result answered all while 'a' waited behind a forced send's interrupt
    expect(t.running('a')).toBe(false);
    expect(t.inFlight('a')).toBe(false);
    expect(t.waiting()).toBe(0);
  });

  it('M7-18: a crash fails the running sends only; a queued one stays queued, waiting, and runs later', () => {
    const t = new TurnLedger();
    t.sent('a'); t.running('a');
    t.sent('b');
    const e = t.crashed(new Error('boom'));
    expect(e).toMatchObject({ stop: 'failed', error: 'boom', answers: ['a'] });
    expect(t.inFlight('a')).toBe(false);
    expect(t.waiting()).toBe(1);
    expect(t.running('b')).toBe(true);
    t.turnEnd(end(['b']));
    expect(t.waiting()).toBe(0);
  });

  it('M7-18: a crash with nothing running names no ids ([], not "all") and settles nothing', () => {
    const t = new TurnLedger();
    t.sent('b');
    const e = t.crashed('x');
    expect(e.answers).toEqual([]);
    t.turnEnd(e);
    expect(t.running('b')).toBe(true); // still queued
  });

  it('T4: cancelled / failed naming an unknown or a settled id is ignored', () => {
    const t = new TurnLedger();
    t.cancelled('ghost');
    t.failed('ghost'); // a command whose agent could not even start: never registered
    t.sent('a'); t.running('a'); t.turnEnd(end(['a']));
    expect(() => { t.cancelled('a'); t.failed('a'); }).not.toThrow();
    expect(t.running('a')).toBe(false);
    expect(() => t.running('ghost')).toThrow(/unknown send/);
  });
});

describe('TurnLedger: store and arm', () => {
  it('a normal turn-end is stored and arms idle compaction', () => {
    const t = new TurnLedger();
    t.sent('a'); t.running('a');
    expect(t.turnEnd(end(['a']))).toEqual({ store: true, arm: true });
  });

  it("a command's own result never arms, once: a later result naming the same id is a normal one", () => {
    const t = new TurnLedger();
    t.sent('c', { command: 'compact' }); t.running('c');
    expect(t.turnEnd(end(['c'], 'failed'))).toEqual({ store: true, arm: false });
    expect(t.turnEnd(end(['c']))).toEqual({ store: true, arm: true });
  });

  it('a cancelled command still counts as a command when its result comes', () => {
    const t = new TurnLedger();
    t.sent('c', { command: 'compact' }); t.running('c');
    t.cancelled('c');
    expect(t.turnEnd(end(['c']))).toEqual({ store: true, arm: false });
  });

  it('a turn that compacted does not arm; the next one does', () => {
    const t = new TurnLedger();
    t.sent('a'); t.running('a');
    t.compactBoundary();
    expect(t.turnEnd(end(['a']))).toEqual({ store: true, arm: false });
    t.sent('b'); t.running('b');
    expect(t.turnEnd(end(['b']))).toEqual({ store: true, arm: true });
  });

  it("/clear: the reset clears waiting; the clear's own result after it is not stored and does not arm", () => {
    const t = new TurnLedger();
    t.sent('c', { command: 'clear' }); t.running('c');
    t.reset();
    expect(t.waiting()).toBe(0);
    expect(t.turnEnd(end(['c']))).toEqual({ store: false, arm: false });
    expect(t.running('c')).toBe(false); // T2
    t.sent('a'); t.running('a');
    expect(t.turnEnd(end(['a']))).toEqual({ store: true, arm: true }); // only the one result after the reset
  });

  it('a reset with no /clear sent (the CLI leaving plan mode with a cleared context): the next result is stored', () => {
    const t = new TurnLedger();
    t.sent('a'); t.running('a');
    t.reset();
    expect(t.turnEnd(end(['a']))).toEqual({ store: true, arm: true });
  });

  it('a /compact after a /clear, or a user turn, ends the pending clear', () => {
    const t = new TurnLedger();
    t.sent('c', { command: 'clear' }); t.running('c');
    t.sent('k', { command: 'compact' }); t.running('k');
    t.reset();
    expect(t.turnEnd(end('none')).store).toBe(true);
    t.sent('c2', { command: 'clear' }); t.running('c2');
    t.reset();
    t.userTurn();
    expect(t.turnEnd(end('none')).store).toBe(true);
  });

  it('clear() forgets every send and flag (a switch)', () => {
    const t = new TurnLedger();
    t.sent('c', { command: 'clear' }); t.running('c');
    t.compactBoundary();
    t.clear();
    expect(t.waiting()).toBe(0);
    expect(() => t.running('c')).toThrow(/unknown send/);
    t.sent('c'); // known no more
    t.running('c');
    t.reset(); // no clear pending any more
    expect(t.turnEnd(end(['c']))).toEqual({ store: true, arm: true });
  });
});

describe('activity (derived, R-M7-17)', () => {
  it('idle with nothing waiting; turn while a send waits; asking while a permission waits', () => {
    const t = new TurnLedger();
    const perms = { n: 0, pending() { return this.n; } };
    expect(activity(t, perms)).toBe('idle');
    t.sent('a');
    expect(activity(t, perms)).toBe('turn');
    perms.n = 2;
    expect(activity(t, perms)).toBe('asking');
    t.failed('a');
    expect(activity(t, perms)).toBe('asking'); // a sub-agent may ask with no send of ours waiting
    perms.n = 0;
    expect(activity(t, perms)).toBe('idle');
  });
});

describe('TurnLedger: failure', () => {
  it('failure: the server-made failed turn-end (a dead agent: all; a send it could not hand over: that id), applied', () => {
    const t = new TurnLedger();
    t.sent('a'); t.running('a');
    t.sent('b');
    expect(t.failure(new Error('gone'), 'b')).toEqual({ t: 'turn-end', stop: 'failed', secs: 0, error: 'gone', answers: ['b'], queued: 0 });
    expect([t.inFlight('a'), t.inFlight('b')]).toEqual([true, false]);
    expect(t.failure('')).toEqual({ t: 'turn-end', stop: 'failed', secs: 0, answers: 'all', queued: 0 });
    expect(t.inFlight('a')).toBe(false);
  });
});

describe('TurnLedger: a turn the agent starts itself (#102)', () => {
  const none = { pending: () => 0 };

  it('opens once, with no send waiting, and its turn-end closes it', () => {
    const t = new TurnLedger();
    expect(t.agentSpoke()).toBe(true);
    expect(t.agentSpoke()).toBe(false);
    expect(activity(t, none)).toBe('turn');
    t.turnEnd(end('none'));
    expect(activity(t, none)).toBe('idle');
  });

  it('opens nothing while a send waits', () => {
    const t = new TurnLedger();
    t.sent('a'); t.running('a');
    expect(t.agentSpoke()).toBe(false);
    t.turnEnd(end(['a']));
    expect(activity(t, none)).toBe('idle');
  });

  it('a crash, a reset or a new session ends it; a send the server could not hand over does not', () => {
    for (const stop of [(t: TurnLedger) => t.crashed(new Error('x')), (t: TurnLedger) => t.reset(), (t: TurnLedger) => t.clear()]) {
      const t = new TurnLedger();
      t.agentSpoke();
      stop(t);
      expect(activity(t, none)).toBe('idle');
    }
    const t = new TurnLedger();
    t.agentSpoke();
    t.sent('a');
    t.failure(new Error('x'), 'a');
    expect(activity(t, none)).toBe('turn');
  });
});
