// A profile's Claude logins: each keeps its own credentials; all share the profile's settings and transcripts.

/** A login's last limit reading, percent used. */
export type LoginUsage = { h5?: number; week?: number; at: number };
/** `name`: the account's email, '' until known; `default` is the profile's own storage. */
export type LoginRow = { id: string; name: string; org?: string; plan?: string; usage?: LoginUsage };
