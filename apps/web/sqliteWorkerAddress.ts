import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Plugin } from 'vite'

/** The directives nginx serves the worker script with, without comments. */
export function sqliteWorkerPolicy(webRoot: string) {
  return ['security-headers.conf', 'nginx.conf'].flatMap(name => readFileSync(join(webRoot, name), 'utf8').split('\n'))
    .map(line => line.trim()).filter(line => line && !line.startsWith('#')).join('\n')
}

/**
 * Names the SQLite worker after its response policy as well as its code.
 *
 * The HTTP cache and the service worker's caches keep a hashed asset with the
 * headers it arrived with, and a worker runs under its own response's CSP. If
 * only the policy changed, the same address would keep serving the old one
 * until the person cleared site data.
 */
export function sqliteWorkerAddress(policy: string): Plugin {
  return {
    name: 'rainver-sqlite-worker-address',
    augmentChunkHash: chunk => chunk.name === 'sqlite.worker' ? policy : undefined,
  }
}
