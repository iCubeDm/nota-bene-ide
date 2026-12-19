import { reduceTasks, type ServerEvent, type Task, type TasksState } from '@nota-bene/shared';

/**
 * `buffered`: bytes accepted but not yet written to the peer (a WebSocket's bufferedAmount). `paged`: a socket of
 * another device, whose replay holds the end of the history; the rest it asks for page by page (`page`).
 */
type Sock = { send(data: string): void; buffered?(): number; paged?: boolean };

/**
 * How long after a background task's end (or the end of the turn it ended in) the agent is given to start the turn that
 * reports it: the CLI was seen starting it 2-12 s later; a CLI that told it within its turn starts none.
 */
export const REPORT_WAIT_MS = 30_000;

/** A socket this far behind does not get the frames that can be skipped (`lossy`): the next one carries all they did. */
export const LOSSY_BACKLOG = 1024 * 1024;

/** A page of the history, in characters of its JSON: a paged socket's replay is the last full page and what follows it. */
export const PAGE_SIZE = 128 * 1024;

type Unstamped<E> = E extends { ts: number } ? Omit<E, 'ts'> & { ts?: number } : E;
export type EmitInput = Exclude<Unstamped<ServerEvent>, { kind: 'replay' }>;

export class EventHub {
  private history: ServerEvent[] = [];
  /** archived segments of the current conversation (R-M7-4): every replay carries it while it is > 0 */
  private earlier = 0;
  /**
   * Events of the history that a cut already wrote to the archive (kept for a reload, never written twice).
   * Invariant: an archived event is never put back into the hub by value. The marks are by reference, and `reset()`
   * clears them (every reset brings new objects: a transcript replay holds only what came after the last compaction,
   * which no segment has); a copy of an archived event put back would be written into a segment again.
   */
  private archived = new WeakSet<ServerEvent>();
  /**
   * A send still waiting (the façade's TurnLedger.inFlight): its event stays in a replay that leaves out the events
   * around it (after a cut, to a paged socket), so a reload mid-turn shows the turn running.
   */
  keep: (ev: ServerEvent) => boolean = () => false;
  /** where each page of the history after the first begins; the last one begins the part no page holds yet, `tail` its size */
  private pages: number[] = [];
  private tail = 0;
  /** what reduceTasks makes of the history, kept as the history grows (issue 471) */
  private tasks: TasksState = {};
  /** a background task ended and the agent has not started a turn since: the time the wait counts from */
  private due: number | null = null;
  /** the history's streamed blocks still open, each with its chunks, in the order the feed reducers match them */
  private open: ServerEvent[][] = [];
  private socks = new Set<Sock>();
  /** sees every emitted event, stored or not (the audit log) */
  private taps = new Set<(ev: ServerEvent) => void>();

  /** Returns its removal. A tap that throws is dropped: an observer never breaks the window. */
  tap(fn: (ev: ServerEvent) => void): () => void {
    this.taps.add(fn);
    return () => void this.taps.delete(fn);
  }

  /** Returns whether a `lossy` frame was skipped for some socket (it was far behind): the sender sends the state again later. */
  emit(ev: EmitInput, o: { store?: boolean; lossy?: boolean } = {}): boolean {
    let skipped = false;
    const stamped = this.stamp(ev);
    const frame = JSON.stringify(stamped);
    if (o.store ?? true) this.store(stamped, frame.length);
    for (const fn of this.taps) {
      try {
        fn(stamped);
      } catch {
        this.taps.delete(fn);
      }
    }
    for (const s of [...this.socks]) {
      if (o.lossy && (s.buffered?.() ?? 0) > LOSSY_BACKLOG) {
        skipped = true;
        continue;
      }
      try {
        s.send(frame);
      } catch {
        this.socks.delete(s);
      }
    }
    return skipped;
  }

  /**
   * What the history says of the Agent call `tool`: whether a task started by it is still live (a task event with
   * `call`, not yet done) and whether its tool_result has arrived. The subagent route's `running` and its cached 404 read it.
   */
  callState(tool: string): { live: boolean; hasResult: boolean } {
    const live = Object.values(this.tasks).some((t) => t.call === tool && t.status === 'running');
    const hasResult = this.history.some((ev) => ev.kind === 'agent' && ev.e.t === 'tool-update' && ev.e.id === tool);
    return { live, hasResult };
  }

  /** The task `id` as the history replays it (running, or among the last finished); undefined when the server does not know it. */
  task(id: string): Task | undefined {
    return this.tasks[id];
  }

  /** The agent's tasks still running, not counting watchers (`ambient`): a window with one is not in a pause for an update. */
  tasksRunning(): number {
    return Object.values(this.tasks).filter((t) => t.status === 'running' && !t.ambient).length;
  }

  /**
   * A background task ended and its report is still to come: the CLI tells it in a turn of its own, seconds later, and
   * a restart in between loses it (issue 612). Not a pause, for at most REPORT_WAIT_MS.
   */
  reportDue(now = Date.now()): boolean {
    return this.due !== null && now - this.due < REPORT_WAIT_MS;
  }

  /** The ids of every task still running, watchers included: what a dead agent leaves behind. */
  runningTasks(): string[] {
    return Object.entries(this.tasks).filter(([, t]) => t.status === 'running').map(([id]) => id);
  }

  /** Attached sockets. */
  clients(): number {
    return this.socks.size;
  }

  attach(sock: Sock): () => void {
    try {
      sock.send(this.replayFrame(sock.paged));
      this.socks.add(sock);
    } catch {
      // socket already dead: nothing to attach
    }
    return () => void this.socks.delete(sock);
  }

  /**
   * Replaces the history and sends it to every connected socket as a new replay (the web reducer rebuilds its feed
   * from a replay, so `reset()` empties every feed). Used when the conversation changes under the sockets: a switch,
   * a restart, the startup resume.
   */
  reset(events: ServerEvent[] = [], o: { earlier?: number } = {}): void {
    this.rebuild([...events]);
    this.earlier = o.earlier ?? 0;
    this.archived = new WeakSet();
    const frames = new Map<boolean, string>();
    for (const s of [...this.socks]) {
      const paged = s.paged ?? false;
      try {
        if (!frames.has(paged)) frames.set(paged, this.replayFrame(paged));
        s.send(frames.get(paged)!);
      } catch {
        this.socks.delete(s);
      }
    }
  }

  /**
   * A compaction (R-M7-1, R-M7-2): every event before the last stored `compacted` event (the boundary, which stays
   * with everything after it) goes to `archive`, each page a segment of its own (so the numbers a paged socket holds
   * stay true), which returns the last one's number (the new `earlier`); when it throws, nothing changes. Segments
   * never overlap: an event already written by an earlier cut is not written again. What a reloaded page still needs
   * (`stillOpen`) is archived AND kept in the hub: the archived copy is the same event, same id, so a page that loads the
   * segment can dedupe it. Returns what was written. No live socket hears of a cut: their feeds already hold all of it.
   */
  cut(o: { archive?: (pages: ServerEvent[][]) => number } = {}): ServerEvent[] {
    const at = this.history.findLastIndex((ev) => ev.kind === 'agent' && ev.e.t === 'compacted');
    if (at <= 0) return [];
    const kept = stillOpen(this.history.slice(0, at), this.keep);
    const bounds = [0, ...this.pages.filter((i) => i < at), at];
    const pages = bounds.slice(1).map((end, i) => this.history.slice(bounds[i]!, end).filter((ev) => !this.archived.has(ev))).filter((p) => p.length);
    if (pages.length) {
      const n = o.archive?.(pages) ?? 0;
      if (n > 0) this.earlier = n;
      for (const ev of kept) this.archived.add(ev);
    }
    this.rebuild([...kept, ...this.history.slice(at)]);
    return pages.flat();
  }

  /**
   * The newest page of the history numbered below `n` (the pages are numbered after the archived segments, as a
   * paged socket's `earlier` counts them) and whether anything older exists; null when the archive has it. A page is
   * read on its own, so it begins with what is still open before it (`stillOpen`; in the first page, what the last
   * cut kept). `all`: with every page before it; `segment` is then the oldest of them.
   */
  page(n: number, all = false): { events: ServerEvent[]; segment: number; more: boolean } | null {
    const i = Math.min(n - 1 - this.earlier, this.pages.length);
    if (i < 1) return null;
    const first = all ? 1 : i;
    const from = this.pages[first - 2] ?? 0;
    const events = [...stillOpen(this.history.slice(0, from), this.keep), ...this.history.slice(from, this.pages[i - 1]!)];
    return { events, segment: this.earlier + first, more: first > 1 || this.earlier > 0 };
  }

  /**
   * What a window tells the phone's list of its session: the latest user message or final reply (one plain line) and
   * how many final replies there are (the desktop's reply numbering: the final `message` items of the current history).
   */
  summary(seenAt = 0): { last: { role: 'user' | 'assistant'; text: string; at?: number } | null; replies: number; unseen: number } {
    let replies = 0, unseen = 0;
    for (const ev of this.history) {
      if (ev.kind !== 'agent' || ev.e.t !== 'message') continue;
      replies++;
      // a reply after the mark is unseen. A Claude or Codex replay keeps each reply's recorded time, so a restart keeps the
      // count; an omp (ACP) replay has ts 0, older than any mark: after a restart its window shows nothing unseen
      if (ev.ts > seenAt) unseen++;
    }
    // the latest, scanned from the end so the text is made one line once; `at` only when the event has a real time
    // (a replayed history event has ts 0)
    for (let i = this.history.length - 1; i >= 0; i--) {
      const ev = this.history[i];
      if (ev.kind === 'agent' && ev.e.t === 'message') return { last: { role: 'assistant', text: oneLine(ev.e.text), ...stampOf(ev.ts) }, replies, unseen };
      if (ev.kind === 'user' && !ev.idle) return { last: { role: 'user', text: oneLine(ev.text), ...stampOf(ev.ts) }, replies, unseen };
    }
    return { last: null, replies, unseen };
  }

  /**
   * Appends a stored event. A final `message` closes the first open streamed block (the feed reducers' rule: the k-th
   * text block takes the k-th open stream) and replaces its text, so that block's chunks leave the history: a replay
   * without them builds the same feed (its `message-start` stays, holding the block's place and time). A turn's end
   * closes every open block with the text it has, so their chunks stay.
   */
  private store(ev: ServerEvent, size = JSON.stringify(ev).length): void {
    // a page ends between two events, never inside a streamed block: its chunks leave the history later, and the
    // pages are held by index
    if (this.tail >= PAGE_SIZE && this.open.length === 0) {
      this.pages.push(this.history.length);
      this.tail = 0;
    }
    this.history.push(ev);
    if (!this.archived.has(ev)) this.tail += size; // what a cut kept is in no page: it fills none
    const was = this.tasks;
    this.tasks = reduceTasks(this.tasks, ev);
    if (ev.kind !== 'agent') return;
    const t = ev.e.t;
    if (t === 'task' && ev.e.phase === 'done') {
      const task = was[ev.e.id];
      if (task?.status === 'running' && task.bg && !task.ambient && !task.inner) this.due = ev.ts;
    } else if (t === 'turn-start') this.due = null;
    else if (t === 'turn-end' && this.due !== null) this.due = ev.ts;
    if (t === 'message-start') this.open.push([]);
    else if (t === 'message-chunk') this.open.at(-1)?.push(ev);
    else if (t === 'turn-end') this.open = [];
    else if (t === 'message') {
      const chunks = this.open.shift();
      if (chunks?.length) {
        const drop = new Set(chunks);
        this.history = this.history.filter((e) => !drop.has(e));
      }
    }
  }

  private rebuild(events: ServerEvent[]): void {
    this.history = [];
    this.tasks = {};
    this.open = [];
    this.pages = [];
    this.tail = 0;
    for (const ev of events) this.store(ev);
    this.due = null; // the history's reports are told
  }

  private replayFrame(paged = false): string {
    const from = (paged && this.pages.at(-2)) || 0; // the last full page begins there
    const events = from > 0 ? [...stillOpen(this.history.slice(0, from), this.keep), ...this.history.slice(from)] : this.history;
    const earlier = this.earlier + (from > 0 ? this.pages.length - 1 : 0);
    return JSON.stringify({ kind: 'replay', events, ...(earlier > 0 ? { earlier } : {}) });
  }

  private stamp(ev: EmitInput): ServerEvent {
    if (ev.kind === 'session' || ev.kind === 'resumed' || ev.kind === 'server-error' || ev.kind === 'send-refused' || ev.kind === 'shell-out' || ev.kind === 'shell-refused' || ev.kind === 'comments' || ev.kind === 'draft' || ev.kind === 'seen' || ev.kind === 'comment-ack' || ev.kind === 'comment-refused' || ev.kind === 'stats' || ev.kind === 'mode' || ev.kind === 'model' || ev.kind === 'models' || ev.kind === 'commands' || ev.kind === 'idle-compact' || ev.kind === 'hello' || ev.kind === 'occupied' || ev.kind === 'remote' || ev.kind === 'remote-pair' || ev.kind === 'restart-pending' || ev.kind === 'sign-in' || ev.kind === 'compact-pending' || ev.kind === 'send-held' || ev.kind === 'open-agent') return ev;
    return { ...ev, ts: ev.ts ?? Date.now() } as ServerEvent;
  }
}

/**
 * What a replay or a page that begins after `before` still needs of it, in its order: the last `session` event (the
 * header) and whatever is still open at its end: an ask with no answer, a `! cmd` run not ended (its block and its
 * Stop), a tool call with no result in a turn not ended, a voice message with no transcript, the agent's own turn,
 * the events of the tasks the state holds, a send still waiting (`keep`). Each is an event that makes no feed item or
 * an item with an id, so a feed that later loads the page holding it does not show it twice.
 */
export function stillOpen(before: ServerEvent[], keep: (ev: ServerEvent) => boolean = () => false): ServerEvent[] {
  const lastSession = before.findLastIndex((ev) => ev.kind === 'session');
  const turnEnd = before.findLastIndex((ev) => ev.kind === 'agent' && ev.e.t === 'turn-end');
  const turnStart = before.findLastIndex((ev) => ev.kind === 'agent' && ev.e.t === 'turn-start');
  const answered = new Set(before.flatMap((ev) => (ev.kind === 'permission-done' ? [ev.id] : [])));
  const shellEnded = new Set(before.flatMap((ev) => (ev.kind === 'shell-end' ? [ev.id] : [])));
  const results = new Set(before.flatMap((ev) => (ev.kind === 'agent' && ev.e.t === 'tool-update' ? [ev.e.id] : [])));
  const said = new Set(before.flatMap((ev) => (ev.kind === 'voice-text' ? [ev.id] : [])));
  const tasks = runningTasks(before);
  return before.filter((ev, i) => i === lastSession
    || (ev.kind === 'shell-start' && !shellEnded.has(ev.id))
    || (ev.kind === 'permission' && !answered.has(ev.id))
    || (ev.kind === 'agent' && ev.e.t === 'tool-call' && i > turnEnd && !results.has(ev.e.id))
    || (ev.kind === 'user' && !!ev.voice && !ev.historic && !said.has(ev.id)) // a replayed one has its transcript in it
    || (i === turnStart && i > turnEnd)
    || tasks.has(i)
    || keep(ev));
}

/**
 * The indexes of the task events a replay needs for the tasks the state holds at the boundary (the running ones and the
 * last few finished): per id, its FIRST `started` (a resume restarts the id with the SendMessage call's id, and the reducer keeps
 * the call of the first start) and, after its last `started`, that `started`, the last `progress` before it ended, the first
 * `done` (the reducer ignores a second end), the last `updated` that names a desc and the last that carries `bg`. That is all the web's
 * reduceTasks reads (a progress overwrites tokens, tool and summary of a running task; an updated with a desc overwrites
 * the desc, one without changes nothing), so the trimmed events replay to the same state. The rest is archived.
 */
function runningTasks(before: ServerEvent[]): Set<number> {
  const live = new Set(Object.keys(reduceTasks({}, { kind: 'replay', events: before, ts: 0 } as ServerEvent)));
  const last = new Map<string, Map<string, number>>(); // id -> phase -> index
  const first = new Map<string, number>(); // id -> index of its first `started`
  before.forEach((ev, i) => {
    if (ev.kind !== 'agent' || ev.e.t !== 'task' || !live.has(ev.e.id)) return;
    const { id, phase } = ev.e;
    if (phase === 'started') {
      if (!first.has(id)) first.set(id, i);
      last.set(id, new Map([[phase, i]]));
    }
    const m = last.get(id);
    if (!m) return;
    if (phase === 'done') {
      if (!m.has('done')) m.set('done', i);
    } else if (phase === 'progress') {
      if (!m.has('done')) m.set(phase, i);
    } else if (phase === 'updated') {
      if (ev.e.desc) m.set('updated', i);
      if (ev.e.bg !== undefined) m.set('updatedBg', i);
    }
  });
  return new Set([...last.values()].flatMap((m) => [...m.values()]).concat([...first.values()]));
}

const LAST_CUT = 120;

const stampOf = (ts: number | undefined): { at?: number } => (ts !== undefined && ts > 0 ? { at: ts } : {});

/** Newlines and runs of whitespace collapsed to one space, cut to 120 characters with an ellipsis; Markdown markers stay. */
function oneLine(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  const chars = [...t];
  return chars.length > LAST_CUT ? `${chars.slice(0, LAST_CUT).join('')}…` : t;
}
