// A profile's mark: its picture, else its first letter on its colour. The rail's and the list's group heads, the
// window's chip, a row's Profile menu and the Usage tab's switch draw it. Another computer's tag has no picture to fetch (`icon` null).
import type { ProfileTag } from '@nota-bene/shared';
import { connection } from '../sdk/connections.ts';
import { routes } from '../sdk/routes.ts';

const paints = (c: string): boolean => /^#[0-9a-f]{3,8}$/i.test(c);
/** A colour the page may paint with: a hex the server's palette sends; anything else is the muted one. */
export const colourOf = (c: string): string => (paints(c) ? c : 'var(--muted-fg)');

/** `src`: a picture not yet saved (the profile dialog's pick), drawn instead of the tag's. */
export function ProfileMark({ tag, size = 16, src }: { tag: ProfileTag; size?: number; src?: string }) {
  // the muted colour is no fill a white letter reads on in every theme: that mark is its outline and letter
  const fill = paints(tag.colour);
  return (
    <span aria-hidden data-mark className={`flex flex-none items-center justify-center overflow-hidden rounded font-bold leading-none ${fill ? 'text-white' : 'border text-muted-foreground'}`}
      style={{ width: size, height: size, fontSize: size * 0.6, ...(fill ? { backgroundColor: tag.colour } : { borderColor: colourOf(tag.colour) }) }}>
      {src || tag.icon ? <img src={src ?? connection.url(routes.systemProfileIcon(tag.id, tag.icon!))} alt="" className="size-full object-cover" /> : [...tag.name][0]?.toUpperCase()}
    </span>
  );
}
