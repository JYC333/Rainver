import { readServerSentEvents } from '../../api/streams'
import { TabFeed } from '../../lib/tabFeed'
import { fetchLatestBuild, type ServedAppBuild } from './appVersion'

const HANDSHAKE_MS = 3000
// A release heartbeat arrives every 20 seconds. A handshake alone does not
// establish a stable connection or earn another fast retry.
const STABLE_STREAM_MS = 25_000

/**
 * Learns of another frontend being served while this tab is in the foreground.
 * One visible tab holds the release stream for all of them, whoever is signed
 * in; each tab reads the manifest itself.
 */
export function watchAppBuild(onBuild: (build: ServedAppBuild) => void) {
  let foreground: AbortController | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let manifest: AbortController | undefined
  let failures = 0
  let pageHidden = false
  const feed = new TabFeed<'accepted'>('release', {
    hold: () => {
      const session = new AbortController()
      void connect(session.signal, true)
      return () => { session.abort(); clearTimeout(retry); retry = undefined }
    },
    // The frontend that accepted the shared stream is the one a read sees from now on.
    follow: checkHere,
    heard: checkHere,
  })
  function checkHere() { if (foreground) void check(foreground.signal) }

  async function check(session: AbortSignal) {
    manifest?.abort()
    const current = new AbortController()
    manifest = current
    const signal = AbortSignal.any([session, current.signal])
    try {
      const build = await fetchLatestBuild(signal)
      if (!signal.aborted) onBuild(build)
    } catch { /* Keep the current notice through an inconclusive read. */ }
    finally { if (manifest === current) manifest = undefined }
  }

  async function connect(session: AbortSignal, firstAttempt: boolean) {
    const connection = new AbortController()
    const signal = AbortSignal.any([session, connection.signal])
    const handshake = setTimeout(() => connection.abort(), HANDSHAKE_MS)
    let stable: ReturnType<typeof setTimeout> | undefined
    let opened = false
    let reconnect = true
    try {
      const response = await fetch('/web-release/stream', {
        headers: { Accept: 'text/event-stream' },
        cache: 'no-store', credentials: 'omit', signal,
      })
      clearTimeout(handshake)
      if (signal.aborted) { await response.body?.cancel(); return }
      if (!response.ok || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
        // Static previews and older hosts may lack this route. A capacity
        // refusal is transient, like an upstream that is coming back up.
        reconnect = response.status === 429 || response.status >= 500
        await response.body?.cancel()
        return
      }
      opened = true
      stable = setTimeout(() => { failures = 0 }, STABLE_STREAM_MS)
      // Read after the handshake so a foreground check sees the frontend
      // that accepted the new stream, even across a container replacement.
      feed.say('accepted')
      void check(session)
      for await (const _frame of readServerSentEvents(response)) {
        // Heartbeats and frames never cause a manifest read.
      }
    } catch { /* A broken transport reconnects below. */ }
    finally {
      clearTimeout(handshake)
      clearTimeout(stable)
      if (!session.aborted) {
        if (!opened && firstAttempt) void check(session)
        if (reconnect) {
          const backoff = Math.min(30_000, 1000 * 2 ** Math.min(failures++, 5))
          const delay = Math.min(30_000, backoff * (0.75 + Math.random() * 0.5))
          retry = setTimeout(() => { retry = undefined; void connect(session, false) }, delay)
        }
      }
    }
  }

  function pause() {
    foreground?.abort()
    foreground = undefined
    feed.leave()
  }

  function syncForeground() {
    if (pageHidden || document.visibilityState !== 'visible' || !navigator.onLine) {
      pause()
    } else if (!foreground) {
      foreground = new AbortController()
      feed.join()
    }
  }

  function pageHide() { pageHidden = true; syncForeground() }
  function pageShow() { pageHidden = false; syncForeground() }

  document.addEventListener('visibilitychange', syncForeground)
  window.addEventListener('online', syncForeground)
  window.addEventListener('offline', syncForeground)
  window.addEventListener('pagehide', pageHide)
  window.addEventListener('pageshow', pageShow)
  syncForeground()
  return () => {
    pause()
    feed.close()
    document.removeEventListener('visibilitychange', syncForeground)
    window.removeEventListener('online', syncForeground)
    window.removeEventListener('offline', syncForeground)
    window.removeEventListener('pagehide', pageHide)
    window.removeEventListener('pageshow', pageShow)
  }
}
