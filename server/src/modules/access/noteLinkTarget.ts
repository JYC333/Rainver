/** Resolve only routes served by this Rainver instance. An external site can
 * have the same path layout without referring to an object in this instance. */
export function noteLinkTarget(href: string, source: { space_id: string; id: string }, origin: string) {
  if (/^\s*(?:[?#]|$)/.test(href)) return null;
  try {
    const url = new URL(href, new URL(`/spaces/${source.space_id}/knowledge/notes/${source.id}`, origin));
    if (url.origin !== origin || url.username || url.password) return null;
    const path = decodeURIComponent(url.pathname);
    const match = /^\/(?:spaces\/([a-z0-9_-]{1,36})\/)?(?:knowledge\/notes|my-notes|notes|projects\/[a-z0-9_-]{1,36}\/notes)\/([a-z0-9_-]{1,36})\/?$/i.exec(path);
    return match ? { space_id: match[1] ?? source.space_id, id: match[2]! } : null;
  } catch {
    return null;
  }
}
