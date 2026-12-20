import type { AgentEvent, AgentMode, AgentEffort, Interaction, InteractionAnswer, AgentCapabilities, EffortLevel, ImageType, LoginRow, Mode, ModelOption, ServerEvent, SlashCommand, Stats, SubagentView } from '@nota-bene/shared';
import type { AttachmentStore } from '../attachments.ts';

export type SendImage = { mediaType: ImageType; data: string /* base64 */; label: string };

export type PermissionAsk = (toolName: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<boolean>;

export type InteractAsk = (prompt: Interaction, input: Record<string, unknown>, signal: AbortSignal) => Promise<InteractionAnswer | null>;
export type StartOptions<M = Mode, E = EffortLevel> = { cwd: string; resume?: string; fork?: boolean; permissionMode: M; model?: string; effort?: E; ask: PermissionAsk; interact?: InteractAsk };

export interface AgentSession<M = Mode, E = EffortLevel> {
  /** What the agent says, already mapped (no SDK shapes past the backend); ends after close(). */
  readonly messages: AsyncIterable<AgentEvent>;
  send(m: { uuid: string; text: string; priority: 'next' | 'now'; images?: SendImage[] }): void;
  interrupt(): Promise<void>; // no-op when idle
  /** The CLI's own @ search: project-relative paths, best first. May reject; [] while the CLI is still indexing. */
  fileSuggestions(query: string): Promise<string[]>;
  /** Changes the permission mode of the running CLI; rejects when the CLI refuses. */
  setPermissionMode(mode: M): Promise<void>;
  /** The models the agent offers; rejects when the CLI cannot answer. */
  supportedModels(): Promise<ModelOption[]>;
  /** The slash commands and skills of the session as the `/` menu shows them (nothing bound to a terminal; the user's first); rejects when the CLI cannot answer. A later change arrives as a `commands` event. */
  supportedCommands(): Promise<SlashCommand[]>;
  /** From the next response on (a running turn goes on); null: the agent's default. Rejects when the CLI refuses. */
  setModel(model: string | null): Promise<void>;
  /** From the next response on; null: the model's default effort. */
  setEffort(effort: E | null): Promise<void>;
  /** Sets the title of this running session; without it the title goes through the backend. Rejects when the agent refuses. */
  rename?(title: string): Promise<void>;
  /** Context window usage; rejects when the CLI cannot answer. */
  contextUsage(): Promise<Stats['context']>;
  /** Session cost and plan limits; throws UsageUnavailableError when the SDK has no usage API. */
  usage(): Promise<{ cost: number | null; limits: Stats['limits']; windows?: Stats['windows']; extra?: Stats['extra'] }>;
  /** Stops a running task (a task_id); the agent then reports it ended as `stopped`. Rejects when the CLI refuses. */
  stopTask(taskId: string): Promise<void>;
  /**
   * Moves the foreground task started by the tool call `toolUseId` to the background (the tool call returns at once and the
   * task goes on). false: no foreground task matched. Rejects when the agent has background tasks disabled.
   */
  backgroundTask(toolUseId: string): Promise<boolean>;
  /** The end of a background shell / Monitor task's output (the CLI keeps the last 8 KiB, escape sequences included). Rejects for any other task. */
  taskOutput(taskId: string): Promise<{ output: string; totalBytes: number; truncated: boolean }>;
  /** Its promise, if any, settles once the agent's process has exited and written what it writes as it exits. */
  close(): void | Promise<void>;
}

/** One entry of the CLI's session list (the fields of the SDK's SDKSessionInfo we read). */
export type SessionListEntry = {
  sessionId: string; customTitle?: string; summary?: string; firstPrompt?: string;
  lastModified: number; fileSize?: number; cwd?: string;
};

/** The agent has no stored session with that id (a delete of one already gone). */
export class SessionNotFoundError extends Error {}

/** The transcript is too large to replay into the feed (times.ts HISTORY_MAX_BYTES); the agent still resumes it. */
export class TranscriptTooLargeError extends Error {
  readonly bytes: number;
  constructor(bytes: number) {
    super(`the transcript is ${Math.round(bytes / 2 ** 20)} MiB, too large to replay; the agent resumes it as usual`);
    this.bytes = bytes;
  }
}

export type SessionInfo = { customTitle?: string; summary?: string; firstPrompt?: string; cwd?: string };

export interface AgentBackend<M = Mode, E = EffortLevel> {
  /** what this agent can do; sent in `hello`, enforced by the server */
  readonly capabilities: AgentCapabilities;
  /** The agent keeps its sessions itself: the storage clean-up, which judges an archive by Claude's transcripts, leaves its archives alone. */
  nativeSessions?: boolean;
  /** What the agent runs with on top of the server's environment (its profile's folder variable), as of now: read at each start. */
  env?(): Record<string, string>;
  /** The logins of the agent's profile; `current`: the one the agent last started on (its folder's pick before that). */
  logins?: {
    list(): { current: string; logins: LoginRow[] };
    /** The folder's agents run on `login` from their next start; `wide`: every agent of the profile of this provider does. */
    use(login: string): void;
    /** A new login, pending: the sign-ins use its storage until one succeeds, which records and picks it, or a login is picked;
     *  none: logins are added in Settings only. */
    add?(): string;
    /** a pick is the whole profile's (Codex: one auth.json): its agents of this provider restart on it, refused while one works */
    wide?: true;
    /** Throws a NamedError when `login` cannot be picked, before a `wide` pick stops anything. */
    check?(login: string): void;
  };
  close?(): Promise<void>;
  account?(): Promise<{ signedIn: boolean; required: boolean }>;
  /** A problem of this machine the agent works on with reduced powers (Claude Code on Windows without Git Bash); the
   *  session reports it once, as a server-error with this `where`, when the user first sends. null: nothing to say. */
  warning?(): { where: string; message: string } | null;
  /** Starts a sign-in: the link to open. `done` runs once the agent is signed in (by the link's page or a code), with what
   *  then went wrong in recording it, if anything. */
  login?(done: (failed?: unknown) => void): Promise<{ url: string }>;
  /** The code the sign-in page showed; rejects with the agent's reason when it is not taken. */
  loginCode?(code: string): Promise<void>;
  /** Nobody is signed in as the agent starts: the window asks for the sign-in before the first turn fails on it. */
  signedOut?(): Promise<boolean>;

  /** The agent's own settings turn idle compaction off; none: it has no such setting. */
  idleCompactOff?(): boolean;

  start(o: StartOptions<M, E>): AgentSession<M, E>;
  /** Every project's sessions, newest first (sdk: listSessions({ limit: 300 })); one without a `cwd` cannot be opened. */
  listSessions(): Promise<SessionListEntry[]>;
  /** The session's title fields when it belongs to `dir` (or one of its worktrees); null when it does not. */
  sessionInfo(id: string, dir: string): Promise<SessionInfo | null>;
  /** Whether the stored session can still be resumed: a launch opens the folder's last one only then. */
  resumable(id: string): Promise<boolean>;
  /** Sets the title of a stored session of any folder. Rejects when there is no such session. */
  renameSession(id: string, title: string): Promise<void>;
  /** Deletes a stored session for good (with `capabilities.deleteSession`). Rejects with SessionNotFoundError when there is no such session. */
  deleteSession?(id: string): Promise<void>;
  /**
   * The replay of a stored session: `user` events and `agent` events (message, tool-call, tool-update); `ts` the record's
   * time, 0 when unknown.
   * `attachments` receives the images found in the transcript; the events carry ImageRefs only.
   */
  history(sessionId: string, cwd: string, attachments: AttachmentStore, onError?: (e: unknown) => void): Promise<ServerEvent[]>;
  /**
   * The conversation of the subagent the Agent call `toolUseId` started in `sessionId` (read-only; its events are the
   * subagent's own text, tool calls and results). null when no subagent matches. `running`: it has not ended.
   */
  subagent(sessionId: string, cwd: string, toolUseId: string, attachments: AttachmentStore, onError?: (e: unknown) => void,
    /** what the server knows of the call: a live task of this process, and whether its tool_result is in (see EventHub.callState) */ call?: { live: boolean; hasResult: boolean },
  ): Promise<SubagentView | null>;
}

export type ProviderBackend = AgentBackend<AgentMode, AgentEffort>;
export type ProviderSession = AgentSession<AgentMode, AgentEffort>;
export type ProviderStartOptions = StartOptions<AgentMode, AgentEffort>;
