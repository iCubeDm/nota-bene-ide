import { packageVersion } from '../../version.ts';
import { StdioRpc, type RpcRequest } from '../stdioRpc.ts';

type RpcOptions = { command?: string; args?: string[]; cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; maxFrameBytes?: number };

/** An owned app-server process. No model calls, auth-file reads or shell commands here. */
export class CodexRpc {
  private readonly rpc: StdioRpc;

  constructor(options: RpcOptions = {}) {
    this.rpc = new StdioRpc({
      ...options, name: 'Codex', installHint: ' Install Codex or set NOTA_BENE_CODEX.',
      command: options.command ?? process.env.NOTA_BENE_CODEX ?? process.env.CODEX_CLI_PATH ?? 'codex', args: options.args ?? ['app-server'],
      init: { clientInfo: { name: 'nota-bene', title: 'Nota Bene', version: packageVersion() ?? 'unknown' }, capabilities: { experimentalApi: true } },
      initialized: true,
    });
    this.rpc.onNotification((method, params) => {
      const id = params.requestId;
      if (method === 'serverRequest/resolved' && (typeof id === 'string' || typeof id === 'number')) this.rpc.withdraw(id);
    });
  }

  /** the native `initialize` result */
  get ready(): Promise<Record<string, unknown>> { return this.rpc.ready; }
  get closed(): Promise<void> { return this.rpc.closed; }
  request(method: string, params?: unknown, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<unknown> { return this.rpc.request(method, params, options); }
  onNotification(handler: (method: string, params: Record<string, unknown>) => void): () => void { return this.rpc.onNotification(handler); }
  onRequest(handler: (request: RpcRequest, signal: AbortSignal) => Promise<unknown>): void { this.rpc.onRequest(handler); }
  close(): Promise<void> { return this.rpc.close(); }
}
