/** The update's state (`/system/update`, server/src/updater.ts). */
export type UpdatePhase = 'none' | 'available' | 'installing' | 'ready' | 'failed' | 'rolled-back';
export type UpdateStatus = {
  current: string;
  latest: string | null;
  phase: UpdatePhase;
  canUpdate: boolean;
  auto: boolean;
  busy: boolean;
  /** the path of update.log */
  log: string;
  failed?: string;
  rolledBack?: string;
  updatedFrom?: string;
  /** the Claude Code plugin version that opened this window, when older than this one (the plugin needs an update) */
  plugin?: string;
};
