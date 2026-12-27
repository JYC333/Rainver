import { vi } from 'vitest'
import type { ProjectUpdateFrame } from '@rainver/protocol'
import type { projectsApi } from '../api/client'

type StreamUpdates = typeof projectsApi.streamUpdates

/**
 * Stands in for the server's project stream (`lib/projectUpdates.ts`) behind a
 * mocked `projectsApi.streamUpdates`. A connection stays open until it is
 * aborted; with `ready` it says so for everything it watches at once. `beat`
 * is the server's heartbeat.
 */
export function fakeProjectStream(streamUpdates: StreamUpdates, { ready = false } = {}) {
  const connections: { watch: readonly string[]; signal?: AbortSignal; hear: (frame: ProjectUpdateFrame) => void; beat: () => void; fail: (error: Error) => void }[] = []
  /** Speaks on the newest connection, or on the one named: of one Project by its key, or of each one it watches. */
  const say = (type: ProjectUpdateFrame['type'], { key, project = true, conversations = [], on = connections.at(-1) }:
    { key?: string; project?: boolean; conversations?: string[]; on?: (typeof connections)[number] } = {}) => {
    const connection = on
    if (!connection) throw new Error('No project stream is open.')
    for (const about of key ? [key] : connection.watch) {
      const [space_id, project_id] = about.split(':') as [string, string]
      connection.hear(type === 'changed' ? { type, space_id, project_id, project, conversations } : { type, space_id, project_id })
    }
  }
  vi.mocked(streamUpdates).mockImplementation((watch, hear, options) => new Promise<void>((resolve, fail) => {
    options?.signal?.addEventListener('abort', () => resolve(), { once: true })
    connections.push({ watch, hear, signal: options?.signal, fail, beat: () => options?.onSign?.() })
    if (ready) say('ready')
  }))
  /** The newest connection breaks. */
  return { connections, say, fail: (error: Error) => connections.at(-1)?.fail(error) }
}
