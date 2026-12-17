// A profile's mark (issue 776): its picture, else its first letter on its colour. The rail's and the list's group heads, the
// window's chip and a row's Profile menu draw it. Another computer's tag has no picture to fetch (`icon` null).
import { connection, routes } from '@/sdk';
import type { ProfileTag } from './api.ts';

/** A colour the page may paint with: a hex the server's palette sends; anything else is the muted one. */
export const colourOf = (c: string): string => (/^#[0-9a-f]{3,8}$/i.test(c) ? c : '#7a7f87');

export function ProfileMark({ tag, size = 16 }: { tag: ProfileTag; size?: number }) {
  return (
    <span aria-hidden data-mark className="flex flex-none items-center justify-center overflow-hidden rounded font-bold leading-none text-white"
      style={{ width: size, height: size, fontSize: size * 0.6, backgroundColor: colourOf(tag.colour) }}>
      {tag.icon ? <img src={connection.url(routes.systemProfileIcon(tag.id, tag.icon))} alt="" className="size-full object-cover" /> : [...tag.name][0]?.toUpperCase()}
    </span>
  );
}
