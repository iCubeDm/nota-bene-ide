import fs from 'node:fs';
import path from 'node:path';
import type { ProviderBackend as AgentBackend, SessionListEntry } from '../types.ts';
import { SessionNotFoundError } from '../types.ts';
import { CODEX_CAPABILITIES, type CodexConnection } from './controls.ts';
import { CodexRpc } from './rpc.ts';
import { CodexSession } from './session.ts';
import { HistoryArchive } from '../../archive.ts';
import { samePath } from '../../platform.ts';
import { envAgentContext } from '../../state.ts';
import { loadCodexHistory, restoreCodexReplay } from './history.ts';
import { array, itemId, record, string } from './map.ts';
const real = (p: string) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
export function codexBackend(options: {
  connect?: (cwd?: string) => CodexConnection; /** the agent's state folder, for the replay history; default: the env-chosen one (tests) */ stateDir?: string;
  /** a profile's CODEX_HOME, on top of the server's environment; none: the server's own */ env?: Record<string, string>;
  /** the login in that CODEX_HOME: another one ends the app-server of what is asked outside a turn, which holds the old tokens */ login?: () => string;
} = {}): AgentBackend & { who(): Promise<{ name: string; org?: string; plan?: string } | null> } {
  const agentDir = () => options.stateDir ?? envAgentContext().stateDir;
  const { env } = options;
  const connect = options.connect ?? ((cwd?: string) => new CodexRpc({ cwd, ...(env ? { env: { ...process.env, ...env } } : {}) }));
  let metadata: CodexConnection | undefined;
  let metaLogin: string | undefined;
  const sessions = new Set<CodexSession>();
  const links = new Map<string, Map<string, string>>();
  const remember = (root: string, events: Awaited<ReturnType<typeof loadCodexHistory>>) => {
    let map = links.get(root); if (!map) links.set(root, map = new Map());
    for (const e of events) if (e.kind === 'agent' && e.e.t === 'tool-call' && e.e.childSessionId) map.set(e.e.id, e.e.childSessionId);
    return events;
  };
  const rpc = () => {
    const login = options.login?.();
    if (metadata && login !== metaLogin) { void metadata.close(); metadata = undefined; }
    if (!metadata) { const connection = connect(); metadata = connection; metaLogin = login; void connection.closed.then(() => { if (metadata === connection) metadata = undefined; }); }
    return metadata;
  };
  const read = async (id: string, connection = rpc()) => record(record(await connection.request('thread/read', { threadId: id, includeTurns: false })).thread);
  return {
    capabilities: CODEX_CAPABILITIES, nativeSessions: true, ...(env ? { env: () => env } : {}),
    start(o) { const s = new CodexSession(o, connect(o.cwd)); sessions.add(s); void s.rpc.closed.then(() => sessions.delete(s)); return s; },
    async close() { for (const s of sessions) s.close(); await Promise.all([...sessions].map((s) => s.rpc.closed)); await metadata?.close(); },
    async account() { const r = record(await rpc().request('account/read', {})); return { signedIn: !!r.account || r.requiresOpenaiAuth === false, required: r.requiresOpenaiAuth === true }; },
    /** the ChatGPT account signed in (`org`: its workspace); null for none or another kind */
    async who() {
      const a = record(record(await rpc().request('account/read', {})).account);
      if (a.type !== 'chatgpt' || !string(a.email)) return null;
      return { name: string(a.email), ...(string(a.workspaceName) ? { org: string(a.workspaceName) } : {}), ...(string(a.planType) ? { plan: string(a.planType) } : {}) };
    },
    async login() { const r = record(await rpc().request('account/login/start', { type: 'chatgpt' })); const url = string(r.authUrl); if (!/^https:\/\//.test(url)) throw new Error('Codex did not return a sign-in URL'); return { url }; },
    resumable: async () => true,
    async listSessions() {
      const out: SessionListEntry[] = []; let cursor: string | undefined; const seen = new Set<string>();
      do {
        const p = record(await rpc().request('thread/list', { limit: 100, sortKey: 'updated_at', ...(cursor ? { cursor } : {}) }));
        for (const t of array(p.data).map(record)) if (t.id && t.cwd) out.push({ sessionId: string(t.id), cwd: string(t.cwd), customTitle: string(t.name) || undefined, firstPrompt: string(t.preview) || undefined, lastModified: typeof t.updatedAt === 'number' ? t.updatedAt * 1000 : 0 });
        cursor = string(p.nextCursor); if (cursor && seen.has(cursor)) throw new Error('Invalid Codex session cursor'); seen.add(cursor);
      } while (cursor && out.length < 1000);
      return out;
    },
    async sessionInfo(id, dir) { const t = await read(id); if (!t.cwd || !samePath(real(string(t.cwd)), real(dir))) return null; return { cwd: string(t.cwd), customTitle: string(t.name) || undefined, firstPrompt: string(t.preview) || undefined }; },
    async renameSession(id, title) { await rpc().request('thread/name/set', { threadId: id, name: title }); },
    async deleteSession(id) {
      // in app-server since before CODEX_MIN_VERSION (0.166.0 has thread/delete)
      await rpc().request('thread/delete', { threadId: id }).catch((e: unknown) => {
        throw e instanceof Error && /thread not found|no rollout found/i.test(e.message) ? new SessionNotFoundError(e.message) : e;
      });
    },
    async history(id, cwd, attachments, onError) {
      const t = await read(id); if (!t.cwd || !samePath(real(string(t.cwd)), real(cwd))) throw new Error('Codex conversation belongs to another folder');
      const events = remember(id, await loadCodexHistory(rpc(), id, attachments, onError));
      return restoreCodexReplay(new HistoryArchive({ dir: path.join(agentDir(), 'history'), report: onError }), id, events, onError);
    },
    async subagent(sessionId, cwd, call, attachments, onError) {
      const owner = [...sessions].find((s) => s.threadId === sessionId);
      const connection = owner?.rpc ?? rpc();
      const parent = await read(sessionId, connection); if (!parent.cwd || !samePath(real(string(parent.cwd)), real(cwd))) return null;
      let child = links.get(sessionId)?.get(call) ?? [...sessions].map((s) => s.childFor(call)).find(Boolean);
      if (!child) {
        const queue = [sessionId], seen = new Set<string>();
        while (queue.length && seen.size < 100 && !child) {
          const id = queue.shift()!; if (seen.has(id)) continue; seen.add(id);
          const events = remember(sessionId, await loadCodexHistory(connection, id, attachments, onError));
          for (const e of events) if (e.kind === 'agent' && e.e.t === 'tool-call' && e.e.childSessionId) {
            if (e.e.id === call) child = e.e.childSessionId;
            else queue.push(e.e.childSessionId);
          }
        }
      }
      if (!child) return null;
      const thread = await read(child, connection);
      return { events: remember(sessionId, await loadCodexHistory(connection, child, attachments, onError)), running: record(thread.status).type === 'active', type: 'Codex', description: string(thread.name) || string(thread.preview) || itemId(child) };
    },
  };
}
