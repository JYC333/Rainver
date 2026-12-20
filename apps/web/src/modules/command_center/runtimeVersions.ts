import { hasStableUpdate } from '@rainver/protocol'

export { hasStableUpdate }

/** An update applies to the runtime as a whole. An unknown or newer copy
 * prevents an older copy from offering an update that could downgrade it. */
export function hasManagedUpdate(current: readonly (string | null)[], latest: string | null | undefined): boolean {
  return current.length > 0 && current.every(version => hasStableUpdate(version, latest))
}

/** Version probes often repeat the CLI name; the surface already names the runtime. */
export function shortVersion(version: string): string {
  const numeric = version.match(/\bv?\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.-]+)?\b/)?.[0]
  return numeric?.replace(/^v/, '') ?? version
}

/**
 * The version a copy actually runs, the same on Host and Agent pages; null
 * when its Host did not report one. A managed copy's `version` can be its ACP
 * bridge's, which is never shown as the CLI's where the runtime tells them apart.
 */
export function installationVersion(
  entry: { id: string; version: string | null; runtime_version?: string | null },
  adapter: { reports_managed_cli_version?: boolean } | null | undefined,
): string | null {
  if (entry.id === 'own') return entry.version && shortVersion(entry.version)
  if (entry.runtime_version) return shortVersion(entry.runtime_version)
  return adapter?.reports_managed_cli_version || !entry.version ? null : shortVersion(entry.version)
}
