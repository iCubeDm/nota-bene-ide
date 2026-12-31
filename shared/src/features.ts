/**
 * The oldest server a page works with: the protocol of the last release, raised at each release. Below it the page asks
 * for a server restart and sends nothing. A published server serves its own page, so a page meets an older server only
 * when the files change under a running one: a dev checkout, a manual `npm i -g` while windows run, an updater rollback.
 */
export const MIN_SERVER_PROTOCOL = 45;
/** Whether the page works with a server that announced `protocol`. */
export const supportedServer = (protocol: number): boolean => protocol >= MIN_SERVER_PROTOCOL;

/**
 * What a client gates on, by name: each entry is the protocol that added it, announced in `hello` on connect. A client
 * sends a newer message only to a server that announced it, `has(protocol, name)`. The page's floor is
 * `MIN_SERVER_PROTOCOL`, the phone's `looking`: an entry goes once both floors have reached it.
 */
export const FEATURES = {
  /** the shared read state: the phone's floor, it opens no window of an older host */
  looking: 41,
  /**
   * a media anchor may name the page its picture stands on (`MediaAnchor.page`); the phone comments on a
   * page and marks up its pictures only on a host that has it
   */
  pageMedia: 43,
  /** a paired phone opens one more agent on a listed folder and closes one (the channel's `open` with `session`, `close`) */
  sideBySide: 47,
} as const;

export type Feature = keyof typeof FEATURES;

/** Whether a peer that announced `protocol` (none: an unknown or pre-protocol peer) understands `f`. */
export const has = (protocol: number | null | undefined, f: Feature): boolean => (protocol ?? 0) >= FEATURES[f];
