// A profile's Claude logins: each keeps its own credentials; all share the profile's settings and transcripts.

/** A login's last limit reading, percent used; each window's reset and the end of a refusal (`blocked`), epoch ms. */
export type LoginUsage = { h5?: number; week?: number; at: number; h5Reset?: number; weekReset?: number; blocked?: number };
/**
 * `name`: the account's email, '' until known; `default` is the profile's own storage. `signedOut`: signed out in Settings,
 * until a sign-in names it again.
 */
export type LoginRow = { id: string; name: string; org?: string; plan?: string; usage?: LoginUsage; signedOut?: true };
/**
 * A profile's ChatGPT accounts for Codex (`org`: the workspace). `current`: the one in its CODEX_HOME, which every Codex
 * agent of the profile runs on. `canAdd`: false while its Codex keeps the sign-in in the keychain, where no switch reaches.
 */
export type CodexLogins = { current: string; logins: LoginRow[]; canAdd: boolean };
/** A provider omp signs into. */
export type OmpProvider = { id: string; name: string };
/** An account omp keeps for a provider (`credentialId`: what a sign-out names); `active`: one its sessions may be using. */
export type OmpAccount = { providerId: string; credentialId: string | number; label: string; detail?: string; type?: string; active: boolean };
/** A profile's omp providers and accounts, as omp lists them. */
export type OmpInventory = { providers: OmpProvider[]; accounts: OmpAccount[] };

/** `u`'s reading at `now`: a window whose reset has passed is empty. */
export function readingAt(u: LoginUsage, now: number): { h5?: number; week?: number } {
  const at = (pct: number | undefined, reset: number | undefined) => (pct !== undefined && reset !== undefined && reset <= now ? 0 : pct);
  const h5 = at(u.h5, u.h5Reset), week = at(u.week, u.weekReset);
  return { ...(h5 === undefined ? {} : { h5 }), ...(week === undefined ? {} : { week }) };
}

/** Whether `l` can take a turn at `now`: not signed out, no refusal still running, no window full. */
export function hasRoom(l: LoginRow, now: number): boolean {
  if (l.signedOut) return false;
  if (!l.usage) return true;
  if (l.usage.blocked !== undefined && l.usage.blocked > now) return false;
  const r = readingAt(l.usage, now);
  return (r.h5 ?? 0) < 100 && (r.week ?? 0) < 100;
}
