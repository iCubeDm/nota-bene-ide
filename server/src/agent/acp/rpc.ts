import { RpcError, StdioRpc, type RpcRequest } from '../stdioRpc.ts';

export { RpcError as AcpError };
export type AcpRequest = RpcRequest;

export interface AcpConnection {
  /** the `initialize` result */
  readonly ready: Promise<Record<string, unknown>>;
  readonly closed: Promise<void>;
  request(method: string, params?: unknown, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<unknown>;
  notify(method: string, params?: unknown): void;
  onNotification(handler: (method: string, params: Record<string, unknown>) => void): () => void;
  onRequest(handler: (request: AcpRequest, signal: AbortSignal) => Promise<unknown>): void;
  close(): Promise<void>;
}

export type AcpRpcOptions = { name: string; command: string; args: string[]; cwd?: string; env?: NodeJS.ProcessEnv; clientVersion: string; installHint?: string; timeoutMs?: number; maxFrameBytes?: number };

/** An owned ACP agent process speaking JSON-RPC 2.0, one frame per line, on stdio. */
export class AcpRpc implements AcpConnection {
  private readonly rpc: StdioRpc;

  constructor({ clientVersion, ...options }: AcpRpcOptions) {
    this.rpc = new StdioRpc({
      ...options, jsonrpc: true,
      init: {
        protocolVersion: 1,
        // without elicitation.form the agent denies every approval it asks for as a form
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
        clientInfo: { name: 'nota-bene', title: 'Nota Bene', version: clientVersion },
      },
    });
  }

  get ready(): Promise<Record<string, unknown>> { return this.rpc.ready; }
  get closed(): Promise<void> { return this.rpc.closed; }
  /** `timeoutMs: 0`: no timeout (a prompt runs as long as the agent works) */
  request(method: string, params?: unknown, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<unknown> { return this.rpc.request(method, params, options); }
  notify(method: string, params?: unknown): void { this.rpc.notify(method, params); }
  onNotification(handler: (method: string, params: Record<string, unknown>) => void): () => void { return this.rpc.onNotification(handler); }
  onRequest(handler: (request: AcpRequest, signal: AbortSignal) => Promise<unknown>): void { this.rpc.onRequest(handler); }
  close(): Promise<void> { return this.rpc.close(); }
}
