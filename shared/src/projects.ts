/** The project switcher's answer (`/system/projects`, server/src/projects.ts): this computer's agents and its recent folders. */
import type { AgentProvider } from './agent.ts';
import type { LastMessage, ProfileTag } from './host.ts';
import type { Interaction } from './protocol.ts';

/** An agent's open ask as its `permission` event shows it, the input clipped (server/src/session/permissions.ts). */
export type OpenAsk = { id: string; toolName: string; input: Record<string, unknown>; prompt?: Interaction };

export type ProjectState = 'working' | 'waiting' | 'idle' | 'restarting' | 'silent';
export type RunningRow = {
  provider: AgentProvider; port: number; root: string; title: string | null; session: string | null;
  state: ProjectState; current: boolean; clients: number;
  /** final replies of its session after the person last saw it (server/src/seen.ts) */
  unseen: number;
  last: LastMessage | null;
  /** a window of a paired computer (its host id and name), reached through this computer's connector */
  remote?: { host: string; name: string };
  /** an agent the server on `port` opened beside its window's, at `/a/<agent>/` (`provider` is that agent's) */
  agent?: string;
  /** its open asks, oldest first: only for an agent of the asking page's server, which answers them there */
  asks?: OpenAsk[];
  /** the profile of its folder; none when it cannot be resolved, or from a computer of an older protocol */
  profile?: ProfileTag;
};
export type RecentRow = { root: string; provider: AgentProvider; at: number; running: boolean; profile?: ProfileTag };
export type ProjectsList = {
  running: RunningRow[];
  recent: RecentRow[];
  /** folders removed from Recent: the page drops them from its session history too */
  hidden: string[];
};
