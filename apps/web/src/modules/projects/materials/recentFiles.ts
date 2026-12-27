/**
 * The Folder files one person opened in one Project, in this browser. The server keeps a file's versions and
 * drafts but not who looked at it, so this is a convenience of the device and says so where it is shown.
 * Its key names the person, Space and Project; signing out clears it (`sessionResidue` keeps only what it lists).
 */
export type RecentFile = { folderId: string; path: string; at: string }
export type RecentScope = { userId: string; spaceId: string; projectId: string }
const LIMIT = 30
const keyOf = ({ userId, spaceId, projectId }: RecentScope) => `materials.recent.${userId}.${spaceId}.${projectId}`

export function recentFiles(scope: RecentScope): RecentFile[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(keyOf(scope)) ?? '[]')
    return Array.isArray(stored) ? stored.filter((entry): entry is RecentFile => Boolean(entry) && typeof entry === 'object'
      && typeof entry.folderId === 'string' && typeof entry.path === 'string' && Number.isFinite(Date.parse(entry.at))) : []
  } catch { return [] }
}

function keep(scope: RecentScope, files: readonly RecentFile[]): void {
  try {
    if (files.length) localStorage.setItem(keyOf(scope), JSON.stringify(files.slice(0, LIMIT)))
    else localStorage.removeItem(keyOf(scope))
  } catch { /* private mode: nothing is remembered */ }
}

export function noteOpenedFile(scope: RecentScope, folderId: string, path: string): void {
  keep(scope, [{ folderId, path, at: new Date().toISOString() }, ...recentFiles(scope).filter(file => file.folderId !== folderId || file.path !== path)])
}

/** A file that could not be found or may no longer be read is not offered again. */
export function forgetFile(scope: RecentScope, folderId: string, path: string): void {
  keep(scope, recentFiles(scope).filter(file => file.folderId !== folderId || file.path !== path))
}

/** What was opened in the Folders this person reads now; the rest is dropped, name and all. */
export function readableRecentFiles(scope: RecentScope, readable: ReadonlySet<string>): RecentFile[] {
  const all = recentFiles(scope), kept = all.filter(file => readable.has(file.folderId))
  if (kept.length !== all.length) keep(scope, kept)
  return kept
}
