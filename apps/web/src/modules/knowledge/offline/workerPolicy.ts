/**
 * Whether the policy on this copy of the SQLite worker script stops it from
 * compiling WebAssembly. Other scripts and other policies never do.
 *
 * Caches keep an immutable script with the headers it arrived with, and after
 * a rollback an older server can be the first to answer a newer address.
 *
 * vite.config.ts also writes this function into the service worker, so it
 * must not refer to anything outside its own body.
 */
export function sqliteWorkerBlocked(url: string, response?: Pick<Response, 'headers'>): boolean {
  if (!response || !/\/assets\/sqlite\.worker-[\w-]+\.js$/.test(url)) return false
  // Every comma-separated policy applies, each through its first script-src.
  return (response.headers.get('content-security-policy') ?? '').toLowerCase().split(',').some(policy => {
    const directives = policy.split(';').map(directive => directive.trim().split(/\s+/))
    const sources = directives.find(([name]) => name === 'script-src') ?? directives.find(([name]) => name === 'default-src')
    return sources !== undefined && !sources.includes("'wasm-unsafe-eval'") && !sources.includes("'unsafe-eval'")
  })
}
