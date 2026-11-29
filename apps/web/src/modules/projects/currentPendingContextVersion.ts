interface ProjectContextVersion {
  version: string
  status: 'draft' | 'in_review' | 'published' | 'archived'
}

function versionOrdinal(version: string): number {
  const match = /^v([1-9][0-9]*)$/.exec(version)
  return match ? Number(match[1]) : -1
}

/** Ignore abandoned drafts that can no longer be published after a newer
 * immutable version became active, then select the newest remaining version. */
export function currentPendingContextVersion<T extends ProjectContextVersion>(versions: T[]): T | null {
  let activeOrdinal = -1
  let pendingOrdinal = -1
  let pending: T | null = null
  for (const version of versions) {
    if (version.status === 'published') {
      activeOrdinal = Math.max(activeOrdinal, versionOrdinal(version.version))
    } else if (version.status === 'in_review' || version.status === 'draft') {
      const ordinal = versionOrdinal(version.version)
      if (ordinal > pendingOrdinal) {
        pendingOrdinal = ordinal
        pending = version
      }
    }
  }
  return pendingOrdinal > activeOrdinal ? pending : null
}
