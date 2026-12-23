import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
// the fake backend speaks SDK frames through this mapper; it takes the frame type from here, not the SDK
export type { SDKMessage };
import { MODES, TASK_ID, TOOL_USE_ID, taskKind } from '@nota-bene/shared';
import type { AgentEvent, Mode, SlashCommand } from '@nota-bene/shared';
import { toSlash } from './commands.ts';
import { auditNote, type Fields } from '../../audit.ts';

/**
 * Claude SDK frames to AgentEvents, zero or more per frame; pure but for the audit note of what it drops.
 * Real shapes: server/test/fixtures/real-frames.json.
 */

type Block = { type?: string; text?: string; id?: string; name?: string; input?: Record<string, unknown>; tool_use_id?: string; is_error?: boolean; content?: unknown };
// Loose view of a frame: only the fields read below.
type Frame = {
  type?: string; subtype?: string; uuid?: string; parent_tool_use_id?: string | null;
  event?: { type?: string; content_block?: { type?: string }; delta?: { type?: string; text?: string } };
  message?: { id?: string; content?: unknown }; error?: string;
  // result
  duration_ms?: number; is_error?: boolean; result?: unknown; errors?: unknown; terminal_reason?: string;
  api_error_status?: number | null; permission_denials?: unknown;
  queued_turn_count?: number; user_message_uuid?: unknown; user_message_uuids?: unknown;
  // command_lifecycle
  command_uuid?: unknown; state?: string;
  // system
  session_id?: unknown; model?: unknown; permissionMode?: unknown;
  status?: string | null; compact_result?: string; compact_error?: string;
  compact_metadata?: { pre_tokens?: number; duration_ms?: number };
  new_conversation_id?: unknown;
  // tasks
  task_id?: string; parent_task_id?: string; tool_use_id?: string; description?: string; subagent_type?: string; task_type?: string; workflow_name?: string; ambient?: boolean; skip_transcript?: boolean;
  usage?: { total_tokens?: number }; last_tool_name?: string; summary?: string;
  /** a workflow's task_progress: its phases and agents so far (not in sdk.d.ts; seen in real frames) */ workflow_progress?: unknown;
  patch?: { status?: string; description?: string; is_backgrounded?: boolean }; is_backgrounded?: boolean;
  // commands_changed, local_command_output
  commands?: unknown; content?: unknown;
  // prompt_suggestion, rate_limit_event
  suggestion?: unknown; rate_limit_info?: unknown;
};

const isMode = (v: unknown): v is Mode => (MODES as readonly unknown[]).includes(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** tool_result content: a string, or blocks (text joined, images shown as [image]). */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const b of content as Block[]) {
    if (b?.type === 'text') parts.push(b.text ?? '');
    else if (b?.type === 'image') parts.push('[image]');
    else if (b?.type) parts.push(`[${b.type}]`);
  }
  return parts.join('\n');
}

function blocks(m: Frame): Block[] {
  const c = m.message?.content;
  return Array.isArray(c) ? (c as Block[]) : [];
}

/**
 * is_error on a turn that ran to its end: auto mode's check gave no verdict on a call, which was refused (the call shows
 * that itself), and `result` is the final reply, not an error's text.
 */
const onlyUnchecked = (m: Frame): boolean => m.subtype === 'success' && m.terminal_reason === 'completed' && m.api_error_status == null
  && Array.isArray(m.permission_denials) && m.permission_denials.some((d: { auto_mode_unchecked?: unknown } | null) => !!d?.auto_mode_unchecked);

function turnEnd(m: Frame): AgentEvent {
  const isError = !!m.is_error && !onlyUnchecked(m);
  // the CLI ends an interrupted turn with subtype success and terminal_reason aborted_streaming | aborted_tools
  const interrupted = !!m.terminal_reason?.startsWith('aborted') || (m.subtype === 'error_during_execution' && !isError);
  const failed = !interrupted && (isError || (m.subtype !== undefined && m.subtype !== 'success'));
  // success + is_error carries the text in result; SDKResultError (and the server's crash result) in errors[]
  const text = (typeof m.result === 'string' && m.result)
    || (Array.isArray(m.errors) ? m.errors.filter((e) => typeof e === 'string').join('\n') : '');
  // a result names the sends it answers (user_message_uuids echoes the client ids); naming none, an error answers all
  const named = Array.isArray(m.user_message_uuids) ? (m.user_message_uuids as string[])
    : typeof m.user_message_uuid === 'string' ? [m.user_message_uuid] : null;
  return {
    t: 'turn-end',
    stop: interrupted ? 'interrupted' : failed ? 'failed' : 'done',
    secs: Math.round((m.duration_ms ?? 0) / 1000),
    ...(failed && text ? { error: text } : {}),
    answers: named ?? (isError ? 'all' : 'none'),
    queued: m.queued_turn_count ?? 0,
  };
}

function system(m: Frame): AgentEvent[] {
  switch (m.subtype) {
    case 'init': {
      const sessionId = str(m.session_id);
      const model = str(m.model);
      return [{ t: 'init', ...(sessionId ? { sessionId } : {}), ...(model ? { model } : {}), ...(isMode(m.permissionMode) ? { mode: m.permissionMode } : {}) }];
    }
    case 'status': {
      const out: AgentEvent[] = [];
      if (isMode(m.permissionMode)) out.push({ t: 'mode', mode: m.permissionMode });
      if (m.status === 'compacting') out.push({ t: 'compacting' });
      else if (m.status === null && m.compact_result === 'failed') out.push({ t: 'compact-failed', ...(m.compact_error ? { error: m.compact_error } : {}) });
      // a bare null (no mode report) may end a compaction that has no boundary: hook-blocked, early start, retry
      else if (m.status === null && m.permissionMode === undefined) out.push({ t: 'compact-end' });
      return out;
    }
    case 'compact_boundary':
      return [{ t: 'compacted', preTokens: m.compact_metadata?.pre_tokens ?? 0, ...(m.compact_metadata?.duration_ms ? { ms: m.compact_metadata.duration_ms } : {}) }];
    case 'conversation_reset':
      return reset(m);
    case 'commands_changed': {
      // the full list: it replaces the last one (unfiltered here; the backend knows which ones are bound to the terminal)
      const rows = Array.isArray(m.commands) ? (m.commands as Parameters<typeof toSlash>[0][]).filter((r) => typeof r?.name === 'string') : [];
      return [{ t: 'commands', commands: rows.map(toSlash) satisfies SlashCommand[] }];
    }
    case 'local_command_output': {
      // what a local command printed (the CLI shows it as a reply); the turn's own result follows as usual
      const text = str(m.content);
      const id = str(m.uuid);
      return text && id ? [{ t: 'message', id: `${id}:out`, text }] : [];
    }
    case 'task_started': case 'task_progress': case 'task_updated': case 'task_notification':
      return task(m);
    default:
      // not shown, but worth knowing afterwards (API retries and errors, hooks): the audit log gets its name and numbers;
      // a counter sent for every chunk of thinking is not an event
      if (m.subtype !== 'thinking_tokens') auditNote('agent-system', systemFields(m));
      return [];
  }
}

function reset(m: Frame): AgentEvent[] {
  const newId = str(m.new_conversation_id);
  return [{ t: 'reset', ...(newId ? { newId } : {}) }];
}

/** how a task ended, from task_notification.status (completed / failed / stopped) or task_updated's patch.status (… / killed); completed adds nothing */
function endStatus(st: string | null | undefined): { status?: 'failed' | 'stopped' } {
  return st === 'failed' ? { status: 'failed' } : st === 'stopped' || st === 'killed' ? { status: 'stopped' } : {};
}

function task(m: Frame): AgentEvent[] {
  const id = m.task_id;
  if (!id) return [];
  switch (m.subtype) {
    case 'task_started':
      // housekeeping (skip_transcript) is never shown; a watcher (ambient) only when it is a shell / Monitor, which the shell
      // tab exists for, and then flagged so it stays out of the counts
      if (m.skip_transcript || (m.ambient && taskKind(m.task_type ?? '') !== 'shell')) return [];
      return [{ t: 'task', id, phase: 'started', ...(m.ambient ? { ambient: true } : {}), ...(typeof m.is_backgrounded === 'boolean' ? { bg: m.is_backgrounded } : {}), desc: m.description || (m.task_type === 'local_workflow' && m.workflow_name) || m.subagent_type || m.task_type || 'task', type: m.task_type ?? '', ...(m.task_type === 'local_workflow' && m.workflow_name ? { workflow: m.workflow_name } : {}), ...(typeof m.tool_use_id === 'string' && TOOL_USE_ID.test(m.tool_use_id) ? { call: m.tool_use_id } : {}), ...(typeof m.parent_task_id === 'string' && TASK_ID.test(m.parent_task_id) ? { parent: m.parent_task_id } : {}) }];
    case 'task_progress':
      return [{ t: 'task', id, phase: 'progress', tokens: m.usage?.total_tokens || 0, tool: m.last_tool_name || '', summary: m.summary || '' }];
    case 'task_updated': {
      const st = m.patch?.status;
      if (st && st !== 'running' && st !== 'pending' && st !== 'paused') return [{ t: 'task', id, phase: 'done', ...endStatus(st) }];
      const bg = m.patch?.is_backgrounded;
      return m.patch?.description || typeof bg === 'boolean'
        ? [{ t: 'task', id, phase: 'updated', ...(m.patch?.description ? { desc: m.patch.description } : {}), ...(typeof bg === 'boolean' ? { bg } : {}) }] : [];
    }
    default: // task_notification
      return [{ t: 'task', id, phase: 'done', ...endStatus(m.status) }];
  }
}

export function mapSdk(msg: SDKMessage): AgentEvent[] {
  const m = msg as unknown as Frame;
  const sub = !!m.parent_tool_use_id;
  switch (m.type) {
    case 'system':
      return system(m);
    case 'conversation_reset': // the SDK's reset frame has a top-level type; older ones carry system/subtype
      return reset(m);
    case 'stream_event': {
      if (sub) return []; // a sub-agent's text is not streamed into the chat
      const ev = m.event;
      if (ev?.type === 'content_block_start' && ev.content_block?.type === 'text') return [{ t: 'message-start' }];
      if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') return [{ t: 'message-chunk', text: ev.delta.text ?? '' }];
      return [];
    }
    case 'assistant': {
      // the login expired or is gone: the reply is the error text, and the server offers to sign in again
      const out: AgentEvent[] = m.error === 'authentication_failed' ? [{ t: 'signed-out' }] : [];
      blocks(m).forEach((b, idx) => {
        if (b.type === 'text' && !sub) out.push({ t: 'message', id: `${m.uuid}:${idx}`, text: b.text ?? '' });
        // an id-less tool or result could only ever pair with each other through '': both are dropped
        else if (b.type === 'tool_use' && b.id) out.push({ t: 'tool-call', id: b.id, name: b.name ?? '', input: b.input ?? {}, sub });
      });
      return out;
    }
    case 'user': // never a bubble (user text arrives as `user` events); only tool results matter
      return blocks(m).filter((b) => b.type === 'tool_result')
        .flatMap((b): AgentEvent[] => (b.tool_use_id ? [{ t: 'tool-update', id: b.tool_use_id, text: resultText(b.content), isError: !!b.is_error }] : []));
    case 'result':
      return [turnEnd(m)];
    case 'command_lifecycle': {
      // a queued send that was cancelled (e.g. Stop with cancel_queued) never gets a result of its own
      const id = str(m.command_uuid);
      return m.state === 'cancelled' && id ? [{ t: 'cancelled', sendId: id }] : [];
    }
    case 'prompt_suggestion':
      return typeof m.suggestion === 'string' ? [{ t: 'suggestion', text: m.suggestion.trim() }] : [];
    case 'rate_limit_event':
      return m.rate_limit_info ? [{ t: 'rate-limit', info: m.rate_limit_info }] : [];
    default:
      return [];
  }
}

type Task = Extract<AgentEvent, { t: 'task' }>;
const WORKFLOW_END: Record<string, 'done' | 'failed' | 'stopped'> = {
  done: 'done', completed: 'done', failed: 'failed', error: 'failed', errored: 'failed',
  cancelled: 'stopped', canceled: 'stopped', stopped: 'stopped', killed: 'stopped', aborted: 'stopped', skipped: 'stopped',
};

/**
 * A workflow's agents as tasks of their own, nested under it and `inner` (they have no task_started, no transcript of
 * ours and no stop: the CLI reports them only in the workflow's task_progress.workflow_progress, a snapshot of all its
 * agents so far, each with its agentId once it starts). `agents`: the workflow's agents seen, running or not, and their tokens.
 */
function workflowAgents(wf: string, progress: unknown, agents: Map<string, { running: boolean; tokens: number }>): Task[] {
  const out: Task[] = [];
  for (const a of Array.isArray(progress) ? (progress as Record<string, unknown>[]) : []) {
    const id = a?.type === 'workflow_agent' && typeof a.agentId === 'string' && TASK_ID.test(a.agentId) ? a.agentId : undefined;
    if (!id) continue;
    let seen = agents.get(id);
    if (!seen) {
      seen = { running: true, tokens: 0 };
      agents.set(id, seen);
      const model = str(a.model);
      out.push({ t: 'task', id, phase: 'started', type: 'workflow_agent', parent: wf, inner: true, desc: str(a.label) ?? str(a.phaseTitle) ?? 'agent', ...(model ? { model } : {}) });
    }
    if (!seen.running) continue;
    if (typeof a.tokens === 'number' && a.tokens !== seen.tokens) { seen.tokens = a.tokens; out.push({ t: 'task', id, phase: 'progress', tokens: a.tokens }); }
    const end = typeof a.state === 'string' ? WORKFLOW_END[a.state] : undefined;
    if (end) { seen.running = false; out.push({ t: 'task', id, phase: 'done', ...(end !== 'done' ? { status: end } : {}) }); }
  }
  return out;
}

/**
 * A backend's frame stream as AgentEvents: each frame's events in order, nothing for a frame that maps to none. A task
 * started by an Agent call carries the call's API message id as its `group` (the parallel calls of one response
 * arrive as one assistant frame per block, all with that id, each before its task_started). A workflow's agents become
 * tasks under it (workflowAgents). With `readModel` (the subagent's transcript model for a
 * session and an Agent call, or undefined while unknown) a subagent's task events carry its `model`: the call's own
 * `model` input at start, the transcript's once it is written (read on each progress until it is found, then never again).
 */
export async function* mapFrames(frames: AsyncIterable<SDKMessage>, readModel?: (sessionId: string, call: string) => string | undefined): AsyncGenerator<AgentEvent> {
  const asked = new Map<string, string>(); // Agent call id -> the `model` input
  const calls = new Map<string, string>(); // task id -> its Agent call, while the transcript's model is not known
  const responses = new Map<string, string>(); // an Agent call whose task has not started -> the API message id of its response
  const flows = new Map<string, Map<string, { running: boolean; tokens: number }>>(); // a running workflow -> its agents
  for await (const m of frames) {
    const f = m as unknown as Frame;
    const msg = f.type === 'assistant' ? str(f.message?.id) : undefined;
    const evs = mapSdk(m).flatMap((e): AgentEvent[] => {
      if (e.t === 'tool-call' && msg && ['Agent', 'Task', 'SendMessage'].includes(e.name)) responses.set(e.id, msg);
      if (e.t !== 'task') return [e];
      if (e.phase === 'started') {
        if (taskKind(e.type ?? '') === 'workflow') flows.set(e.id, flows.get(e.id) ?? new Map());
        const group = e.call ? responses.get(e.call) : undefined;
        if (e.call) responses.delete(e.call);
        return [group ? { ...e, group } : e];
      }
      const agents = flows.get(e.id);
      if (!agents) return [e];
      if (e.phase === 'progress') return [e, ...workflowAgents(e.id, f.workflow_progress, agents)];
      if (e.phase !== 'done') return [e];
      // the workflow ended: so did any agent of it that had not said so
      flows.delete(e.id);
      return [...[...agents].filter(([, a]) => a.running).map(([id]): Task => ({ t: 'task', id, phase: 'done', ...(e.status ? { status: e.status } : {}) })), e];
    });
    if (!readModel) { yield* evs; continue; }
    const session = str(f.session_id) ?? '';
    for (const e of evs) {
      if (e.t === 'tool-call' && (e.name === 'Agent' || e.name === 'Task') && typeof e.input.model === 'string' && e.input.model) asked.set(e.id, e.input.model);
      if (e.t !== 'task' || (e.phase !== 'started' && e.phase !== 'progress')) { yield e; continue; }
      const call = e.phase === 'started' ? e.call : calls.get(e.id);
      if (e.phase === 'started') calls.delete(e.id);
      if (!call || (e.phase === 'started' && taskKind(e.type ?? '', call) !== 'agent')) { yield e; continue; }
      const real = readModel(session, call);
      if (real) calls.delete(e.id); else calls.set(e.id, call);
      const model = real ?? (e.phase === 'started' ? asked.get(call) : undefined);
      yield model ? { ...e, model } : e;
    }
  }
}

/** The safe part of a system message nobody shows: its kind and plain numbers or names, never content or output. */
function systemFields(m: Frame): Fields {
  const r = m as unknown as Record<string, unknown>;
  const f: Fields = { subtype: str(m.subtype) ?? null };
  for (const k of ['attempt', 'max_retries', 'retry_delay_ms', 'error_status', 'hook_name', 'hook_event', 'exit_code', 'outcome']) {
    const v = r[k];
    if (typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 80)) f[k] = v;
  }
  const err = r.error;
  const text = typeof err === 'string' ? err : err && typeof err === 'object' ? (err as { message?: unknown }).message : undefined;
  if (typeof text === 'string') f.error = text.replace(/\s+/g, ' ').slice(0, 300);
  return f;
}
