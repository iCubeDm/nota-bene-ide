import fs from 'node:fs';
import path from 'node:path';
import { askUserQuestion } from './ask-question.ts';
import { getSessionMessages, query } from '@anthropic-ai/claude-agent-sdk';
import type { ModelInfo, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { CLAUDE_CAPABILITIES, type AgentEvent, type EffortLevel, type Mode, type ModelOption, type SlashCommand } from '@nota-bene/shared';
import type { AgentBackend, AgentSession, SendImage } from '../types.ts';
import { SessionNotFoundError, TranscriptTooLargeError } from '../types.ts';
import { CommandTap, offered, pickCommands, toSlash } from './commands.ts';
import { gitBashWarning } from './gitBash.ts';
import { claudeLogin, claudeSignedOut, newerClaude } from './login.ts';
import { claudeSessions } from './profileSdk.ts';
import { mapFrames } from './map.ts';
import { transcriptToEvents } from './transcript.ts';
import { cwdOf, defaultProjectsDir, fileTimes, HISTORY_MAX_BYTES, transcriptExists, transcriptFile, transcriptTimes } from './times.ts';
import { replayStart, tailStore } from './tail.ts';
import { agentOfCall, findSubagentMeta, hitFresh, hitGet, hitSet, isRunning, noMetaAdd, noMetaHas, subagentModel } from './subagents.ts';
import { offInClaudeSettings } from '../../idle.ts';
import { UsageUnavailableError, mapContextUsage, mapUsage } from '../../stats.ts';

const APPEND = `
You are running inside a browser-based chat window that renders GitHub-flavored markdown.
- Draw diagrams as \`\`\`mermaid code blocks (or \`\`\`svg blocks with a complete <svg> element). Never draw ASCII-art diagrams.
- To show an image or video from the project, embed it with markdown image syntax and a path relative to the project root, e.g. ![frame](part_1/frames/1.01.png) or ![clip](part_1/video/1.01.mp4). Videos and audio files render as players.
- Refer to project files as inline code with a path relative to the project root (\`media/pilot/notes.md\`, not an absolute or ~ path): the UI makes these clickable and opens them in a tab. Paths outside the project cannot be opened, so do not present them as links.
- The user may send batched inline comments: each item quotes a fragment from the conversation or a file, followed by their comment. Address every item. Whatever the user read and left without a comment has no objections: treat it as accepted, do not ask about it or revisit it.`;

/** the SDK's model row as the wire's; the effort levels only where the model has any */
export function toModelOption(m: ModelInfo): ModelOption {
  return {
    value: m.value, name: m.displayName, description: m.description,
    ...(m.resolvedModel ? { resolved: m.resolvedModel } : {}),
    ...(m.supportsEffort && m.supportedEffortLevels?.length ? { efforts: [...m.supportedEffortLevels] } : {}),
  };
}

// 'default' is a row of the list, not a model id: it means "no model option" (the CLI's own default)
const realModel = (m: string | null | undefined): string | undefined => (m && m !== 'default' ? m : undefined);

/** A text block first, then a [label text, image block] pair per image, so the agent can tell which image is which. */
export function toContent(text: string, images?: SendImage[]): SDKUserMessage['message']['content'] {
  if (!images?.length) return text;
  return [
    { type: 'text', text: text || ' ' },
    ...images.flatMap((im) => [
      { type: 'text' as const, text: im.label || '[image]' },
      { type: 'image' as const, source: { type: 'base64' as const, media_type: im.mediaType, data: im.data } },
    ]),
  ];
}

// Async queue feeding the SDK's streaming input; ends after close().
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private readonly items: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private done = false;

  push(m: SDKUserMessage): void {
    if (this.done) return;
    this.items.push(m);
    this.wake?.();
  }

  end(): void {
    this.done = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    while (true) {
      while (this.items.length) yield this.items.shift()!;
      if (this.done) return;
      await new Promise<void>((r) => { this.wake = r; });
      this.wake = null;
    }
  }
}

class SdkSession implements AgentSession {
  readonly messages: AsyncIterable<AgentEvent>;
  private readonly input = new InputQueue();
  private readonly q: ReturnType<typeof query>;
  private readonly warmup: NodeJS.Timeout;
  // the commands the CLI tags as bound to its terminal arrive with the first init (a turn's start), after the list was first asked for
  private readonly tap = new CommandTap<SDKMessage>();

  constructor(o: Parameters<AgentBackend['start']>[0], projectsDir: string, env?: Record<string, string>) {
    const own = newerClaude();
    this.q = query({
      prompt: this.input,
      options: {
        cwd: o.cwd,
        ...(own ? { pathToClaudeCodeExecutable: own } : {}),
        // the SDK's env replaces the CLI's environment: a profile's folder goes on top of the server's
        ...(env && Object.keys(env).length ? { env: { ...process.env, ...env } } : {}),
        ...(o.resume ? { resume: o.resume } : {}),
        ...(o.resume && o.fork ? { forkSession: true } : {}),
        permissionMode: o.permissionMode,
        ...(realModel(o.model) ? { model: realModel(o.model) } : {}),
        ...(o.effort ? { effort: o.effort } : {}),
        includePartialMessages: true,
        // predicted next prompt after each turn: the UI shows it as ghost text in the composer
        promptSuggestions: true,
        // the SDK doesn't enable Claude in Chrome on its own — without the flag the session has no browser tools
        extraArgs: { chrome: null },
        // the tasks drawer stops a background agent on its own (stopTask), so Stop ends only the turn and spares them
        perTaskStopAffordance: true,
        systemPrompt: { type: 'preset', preset: 'claude_code', append: APPEND },
        canUseTool: async (toolName, input, { signal }) => {
          const { interact } = o;
          // the questions go through the structured prompt, with no JSON body (the prompt carries them)
          const asked = toolName === 'AskUserQuestion' && interact ? await askUserQuestion(input, (p) => interact(p, {}, signal)) : null;
          if (asked) return asked;
          return (await o.ask(toolName, input, signal))
            ? { behavior: 'allow', updatedInput: input }
            : { behavior: 'deny', message: 'User denied this action in the UI.' };
        },
      },
    });
    this.messages = offered(mapFrames(this.noted(this.q), (sid, call) => subagentModel(projectsDir, sid, call)), () => this.tap.terminal);
    // warm the CLI's file index (it answers [] for a few seconds after start); the failure does not matter
    this.warmup = setTimeout(() => void this.fileSuggestions('').catch(() => {}), 2000);
    this.warmup.unref();
  }

  /** the frames, plus a repeat of the command list when the first init tags some of it as terminal-only */
  private async *noted(frames: AsyncIterable<SDKMessage>): AsyncGenerator<SDKMessage> {
    for await (const m of frames) yield* this.tap.through(m);
  }

  async supportedCommands(): Promise<SlashCommand[]> {
    const rows = await this.q.supportedCommands();
    this.tap.rows = rows;
    return pickCommands(rows.map(toSlash), this.tap.terminal);
  }

  async fileSuggestions(query: string): Promise<string[]> {
    // `request` is the SDK's internal control channel, not public API, so it is
    // reached through a narrow cast; any throw or odd shape is the caller's cue to fall back
    const { q } = this as unknown as {
      q: { request(r: { subtype: 'file_suggestions'; query: string }, o?: { signal?: AbortSignal }): Promise<{ response: { suggestions: { path: string }[] } }> };
    };
    const r = await q.request({ subtype: 'file_suggestions', query }, { signal: AbortSignal.timeout(1500) });
    return r.response.suggestions.map((x) => x.path);
  }

  async stopTask(taskId: string): Promise<void> {
    await this.q.stopTask(taskId);
  }

  async backgroundTask(toolUseId: string): Promise<boolean> {
    return await this.q.backgroundTasks(toolUseId);
  }

  async taskOutput(taskId: string): Promise<{ output: string; totalBytes: number; truncated: boolean }> {
    // The control request is typed in the SDK; the runtime also has Query.getTaskOutput, but it is not in sdk.d.ts and takes no
    // abort signal. Only `request` takes one (the 5 s cap below), so it stays; same narrow cast as fileSuggestions. Move to the
    // public method when the .d.ts exposes it with a signal.
    const { q } = this as unknown as {
      q: { request(r: { subtype: 'get_task_output'; task_id: string }, o?: { signal?: AbortSignal }): Promise<{ response: { output: string; total_bytes: number; truncated: boolean } }> };
    };
    const { response: r } = await q.request({ subtype: 'get_task_output', task_id: taskId }, { signal: AbortSignal.timeout(5000) });
    if (typeof r?.output !== 'string') throw new Error('get_task_output: unexpected answer');
    return { output: r.output, totalBytes: Number(r.total_bytes) || 0, truncated: r.truncated === true };
  }

  async rename(title: string): Promise<void> {
    // the running CLI keeps its title in memory, so a title written to the transcript behind its back may not last
    const { q } = this as unknown as { q: { request(r: { subtype: 'rename_session'; title: string; source: 'host' }, o?: { signal?: AbortSignal }): Promise<unknown> } };
    await q.request({ subtype: 'rename_session', title, source: 'host' }, { signal: AbortSignal.timeout(5000) });
  }

  async contextUsage(): Promise<{ used: number; max: number; pct: number }> {
    return mapContextUsage(await this.q.getContextUsage({ detail: 'summary' }));
  }

  async usage(): Promise<Awaited<ReturnType<AgentSession['usage']>>> {
    // EXPERIMENTAL in the SDK ("method name will change when stabilized"): feature-check it and reach it through a
    // narrow cast, so a release that renames or drops it gives a recognisable error instead of a TypeError
    const { q } = this as unknown as {
      q: { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: (o: { skipBehaviors: boolean }) => Promise<Parameters<typeof mapUsage>[0]> };
    };
    const fn = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof fn !== 'function') throw new UsageUnavailableError();
    return mapUsage(await fn.call(q, { skipBehaviors: true }));
  }

  send(m: { uuid: string; text: string; priority: 'next' | 'now'; images?: SendImage[] }): void {
    this.input.push({
      type: 'user',
      message: { role: 'user', content: toContent(m.text, m.images) },
      parent_tool_use_id: null,
      uuid: m.uuid as SDKUserMessage['uuid'],
      priority: m.priority,
    });
  }

  async setPermissionMode(mode: Mode): Promise<void> {
    await this.q.setPermissionMode(mode);
  }

  async supportedModels(): Promise<ModelOption[]> {
    return (await this.q.supportedModels()).map(toModelOption);
  }

  async setModel(model: string | null): Promise<void> {
    await this.q.setModel(realModel(model));
  }

  async setEffort(effort: EffortLevel | null): Promise<void> {
    await this.q.applyFlagSettings({ effortLevel: effort }); // null: back to the model's default
  }

  async interrupt(): Promise<void> {
    await this.q.interrupt(); // resolves when idle; real failures reach the session manager
  }

  // the CLI writes its last transcript lines as it exits: the SDK's dispose waits for that (capped at 2 s), close() does not
  async close(): Promise<void> {
    clearTimeout(this.warmup);
    this.input.end();
    await this.q[Symbol.asyncDispose]();
  }
}

/**
 * `env`: what the agent runs with on top of the server's environment (a profile's CLAUDE_CONFIG_DIR, a login's
 * credential folder), read at every start; none for main's own login, which runs in the server's own folders. The
 * transcripts are then the profile's, and so are its session helpers. `authEnv`: what `claude auth status` runs with,
 * `loginEnv` its sign-in; both default to `env`.
 */
export function sdkBackend(o: { env?: () => Record<string, string>; authEnv?: () => Record<string, string>; loginEnv?: () => Record<string, string> } = {}): AgentBackend {
  const warning = gitBashWarning(); // checked once, at startup
  const env = o.env ?? ((): Record<string, string> => ({}));
  const authEnv = o.authEnv ?? env;
  // a login changes where the credentials are, never CLAUDE_CONFIG_DIR: the first read names the transcripts' folder for good
  const configDir = env().CLAUDE_CONFIG_DIR ?? null;
  const projectsDir = configDir === null ? defaultProjectsDir() : path.join(configDir, 'projects');
  const { listSessions, getSessionInfo, renameSession, deleteSession, getSessionMessages: messages, getSubagentMessages, listSubagents } = claudeSessions(configDir);
  const login = claudeLogin(undefined, o.loginEnv ?? authEnv);
  // the SDK names no folder for some sessions: the head of the transcript does
  const cwd = (id: string) => cwdOf(id, projectsDir) ?? undefined;
  return {
    capabilities: { ...CLAUDE_CAPABILITIES, deleteSession: true },
    ...(o.env ? { env } : {}),
    idleCompactOff: () => offInClaudeSettings({ ...process.env, ...env() }),
    warning: () => warning,
    login: (done) => login.start(done),
    loginCode: (code) => login.code(code),
    // a profile's folder or an added login starts with no sign-in; main's own is the person's, asked for when a turn fails on it
    ...(o.env ? { signedOut: async () => { const e = authEnv(); return Object.keys(e).length > 0 && claudeSignedOut(e); } } : {}),
    start: (s) => new SdkSession(s, projectsDir, env()),
    listSessions: async () => (await listSessions({ limit: 300 })).map((x) => ({ ...x, cwd: x.cwd || cwd(x.sessionId) })),
    sessionInfo: async (id, dir) => {
      const info = await getSessionInfo(id, { dir });
      return info ? { ...info, cwd: info.cwd ?? cwd(id) } : null;
    },
    // the transcript may be gone (deleted in the CLI)
    resumable: async (id) => transcriptExists(id, projectsDir),
    renameSession: (id, title) => renameSession(id, title),
    // the transcript and its subagents' folder; throws when no project has it
    deleteSession: (id) => deleteSession(id).catch((e: unknown) => {
      throw e instanceof Error && /not found/i.test(e.message) ? new SessionNotFoundError(e.message) : e;
    }),
    // from the last compaction only (tail.ts); the SDK's messages carry no time: the transcript's records do (times.ts)
    history: async (sessionId, cwd, attachments, onError) => {
      const file = await transcriptFile(projectsDir, sessionId, cwd);
      if (!file) return []; // no project holds it: nothing to show, as the SDK would say
      const from = await replayStart(file);
      const size = (await fs.promises.stat(file)).size - from;
      if (size > HISTORY_MAX_BYTES) throw new TranscriptTooLargeError(size);
      // a store reads the file found above: the SDK of this process serves any profile (and a store cannot cross to a worker)
      const [msgs, times] = await Promise.all([getSessionMessages(sessionId, { dir: cwd, sessionStore: tailStore(file, from) }), fileTimes(file, from)]);
      return transcriptToEvents(msgs, attachments, onError, { times });
    },
    subagent: async (sessionId, cwd, toolUseId, attachments, onError, call) => {
      const ids = await listSubagents(sessionId, { dir: cwd });
      const meta = findSubagentMeta(projectsDir, sessionId, toolUseId);
      let agentId = meta && ids.includes(meta.agentId) ? meta.agentId : null;
      let type = meta?.type ?? '', description = meta?.description ?? '';
      // no live task and no fresh transcript: whatever the meta lacks, it is not running (see isRunning)
      let running = meta ? isRunning(meta, call?.live ?? false) : false;
      if (!agentId) {
        // no meta (an older CLI): the Agent call in the main transcript names it, `agentId: …` in its result. The answer
        // changes when the call's result arrives or its files show up, so a miss is remembered per (session, call,
        // hasResult) for a few seconds only (noMetaHas): a poll does not parse the whole main transcript again, a late
        // file is still found
        const key = `${sessionId}\0${toolUseId}\0${call?.hasResult ?? ''}`;
        const hitKey = `${sessionId}\0${toolUseId}`;
        const cached = hitGet(hitKey, ids);
        if (!cached && noMetaHas(key)) return null;
        let hit = cached ? hitFresh(cached, projectsDir, sessionId, call?.live ?? false) : null;
        if (!hit) {
          hit = agentOfCall(await messages(sessionId, { dir: cwd }), toolUseId, ids, projectsDir, sessionId, call?.live ?? false);
          if (!hit) return (noMetaAdd(key), null);
          hitSet(hitKey, hit);
        }
        ({ agentId, type, description, running } = hit);
      }
      const [msgs, times] = await Promise.all([getSubagentMessages(sessionId, agentId, { dir: cwd }), transcriptTimes(projectsDir, sessionId, { agentId, cwd })]);
      return { events: transcriptToEvents(msgs, attachments, onError, { subagent: true, times }), running, type, description };
    },
  };
}
