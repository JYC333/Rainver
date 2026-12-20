// Each worker carries its own inventory before Workbox imports the script.
const manifest = __NOTES_MANIFEST__
const { build } = manifest
// The page's own functions, written in by vite.config.ts. Its cache route for
// hashed assets uses the first one as well.
self.sqliteWorkerBlocked = __SQLITE_WORKER_BLOCKED__
const isQuotaError = __IS_QUOTA_ERROR__
const cacheName = 'rainver-notes-static-v1'
const manifestPath = '/notes-offline-assets.json'
const trustPath = '/notes-offline-assets.json?trusted'
const verifiedPath = manifestPath + '?build=' + build
let warming

async function prepareNotes() {
  const cache = await caches.open(cacheName)
  const saved = await cache.match(verifiedPath)
  async function usable({ path }) {
    const response = await cache.match(path)
    return response && !self.sqliteWorkerBlocked(path, response)
  }
  if (saved && (await Promise.all((await saved.json()).assets.map(usable))).every(Boolean)) return
  const signal = AbortSignal.timeout(120_000)
  // A sign-in proxy in front of Rainver may need its cookie on static files too.
  // These paths are on this origin, and the hash refuses any other answer.
  const options = { cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal }
  async function matches(resource, sha256) {
    if (!resource?.ok) return false
    const hash = await crypto.subtle.digest('SHA-256', await resource.clone().arrayBuffer())
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('') === sha256
  }
  for (const { path, sha256 } of manifest.assets) {
    signal.throwIfAborted()
    const cached = await cache.match(path)
    if (!self.sqliteWorkerBlocked(path, cached) && await matches(cached, sha256)) continue
    const resource = await fetch(path, options)
    if (!await matches(resource, sha256)) throw new Error('A Notes application resource could not be downloaded')
    // After a rollback an older server can hold this script and send it with a
    // policy that stops it. The same address is fine once the release returns.
    if (self.sqliteWorkerBlocked(path, resource))
      throw Object.assign(new Error('The server does not let the Notes worker start'), { failure: 'startup' })
    await cache.put(path, resource)
  }
  await cache.put(verifiedPath, new Response(JSON.stringify(manifest)))
}

function warm() {
  warming ??= prepareNotes().finally(() => { warming = undefined })
  return warming
}

// An installed worker can activate without a page. Reject installation on
// failure so a trusted device keeps the previous, complete offline shell.
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    if (await caches.match(trustPath, { cacheName }) ||
        await caches.match(manifestPath, { cacheName })) await warm()
  })())
})

self.addEventListener('message', event => {
  if (event.data?.type !== 'WARM_NOTES' || !event.ports[0]) return
  event.waitUntil((async () => {
    const port = event.ports[0]
    try {
      if (event.data.build && event.data.build !== build) throw new Error('Notes build changed')
      await warm()
      port.postMessage(true)
    } catch (error) {
      // Pages from before this reply treat anything but true as a failure.
      port.postMessage(isQuotaError(error) ? 'quota' : error?.failure ?? false)
    }
  })())
})
