import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { before, after } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const shots = '/tmp/rainver-browser-accounts-shots'
const space = 'accounts-space'
const people = {
  'session-a': { id: 'user-a', display_name: 'Ada Lovelace', email: 'ada.lovelace@example.invalid', avatar_url: null, default_space_id: space, created_at: '2026-01-01T00:00:00.000Z', last_login_at: null },
  'session-b': { id: 'user-b', display_name: 'Ben Okafor-Lindqvist with a long display name', email: 'ben.okafor-lindqvist.long.address@example.invalid', avatar_url: null, default_space_id: space, created_at: '2026-01-01T00:00:00.000Z', last_login_at: null },
}
let server, browser, baseUrl
before(async () => {
  await mkdir(shots, { recursive: true })
  server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.httpServer.close(resolve)) })

/**
 * One browser's server: the active account is shared by every tab of the
 * context, as the selector cookie is. `selected` is what the browser itself
 * last selected; `lateRevoked` a session a sign-out revoked whose late
 * answer selected it anyway, undone on the next request as the server does.
 */
function browserState() { return { active: 'session-a', selected: 'session-a', lateRevoked: null, accountBeforeRequest: null, logouts: 0, switches: [], stale: [], staleTabs: [], signIns: [], requests: [] } }

const attentionFrame = { type: 'attention.snapshot', seq: 1, version: 'v1', page: null, unread_count: 0, notices: [] }

async function fixtures(page, state, tab = 'page') {
  await page.route('**/api/v1/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname.replace('/api/v1', '')
    const handle = request.headers()['x-rainver-account']
    state.requests.push({ tab, method: request.method(), path, handle })
    // Stage the account change on the request this case intends to exercise.
    if (path === state.accountBeforeRequest?.path) {
      state.active = state.selected = state.accountBeforeRequest.handle
      state.accountBeforeRequest = null
    }
    if (state.lateRevoked && state.active === state.lateRevoked) state.active = state.selected
    const publicAuthConfig = request.method() === 'GET' && path === '/auth/config'
    if (handle !== undefined && handle !== state.active && path !== '/auth/logout' && !publicAuthConfig) {
      state.stale.push(path)
      state.staleTabs.push(tab)
      return route.fulfill({ status: 409, headers: { 'x-rainver-account-switched': '1' }, json: { code: 'account_switched', message: 'switched' } })
    }
    let data
    if (path === '/me' && state.active === '-') return route.fulfill({ status: 401, json: { code: 'authentication_required', message: 'Authentication required' } })
    if (path === '/me') data = { ...people[state.active], account_handle: state.active }
    else if (path === '/auth/logout') { state.active = state.selected = '-'; state.logouts += 1; return route.fulfill({ status: 204 }) }
    else if (path === '/me/spaces') data = [{ id: space, name: 'Accounts Space', type: 'personal', role: 'owner' }]
    else if (path === '/auth/config') data = { google_auth_available: true, bootstrap_registration_available: false, password_min_length: 15, password_max_length: 128 }
    else if (path === '/me/plugins/effective') data = { spaces: [] }
    else if (path === '/auth/browser-accounts') data = { accounts: Object.entries(people).map(([session, person]) => ({ user_id: person.id, email: person.email, display_name: person.display_name, avatar_url: null, active: session === state.active, remembered: true })), limit: 5 }
    else if (path === '/auth/browser-accounts/switch') {
      const target = Object.entries(people).find(([, person]) => person.id === request.postDataJSON().user_id)
      state.switches.push(handle)
      state.active = state.selected = target[0]
      data = { ok: true, account_handle: target[0] }
    }
    else if (path === '/auth/sign-in/email') {
      state.signIns.push({ ...request.postDataJSON(), handle })
      if (request.postDataJSON().password !== 'the right password') return route.fulfill({ status: 401, json: { code: 'invalid_credentials', message: 'Invalid email or password' } })
      state.active = state.selected = 'session-b'
      data = { user: people['session-b'], account_handle: 'session-b' }
    }
    else if (path === '/auth/accounts') data = [{ id: 'credential-a', provider: 'credential', account_id: 'user-a', created_at: '2026-01-01T00:00:00.000Z' }]
    else if (path === '/auth/reauth/status') data = { expires_at: new Date(Date.now() + 600_000).toISOString() }
    else if (path === '/auth/sessions') data = []
    else if (path === '/auth/password/change') {
      // Held until the test answers: Better Auth rotated the session, and the answer selects the new one in the browser.
      const logouts = state.logouts
      await new Promise(resolve => { state.answerChange = resolve })
      state.active = 'session-a2'
      if (state.logouts !== logouts) state.lateRevoked = 'session-a2'
      else state.selected = 'session-a2'
      // A tab that reloaded meanwhile no longer reads the answer; the browser still applied its cookies.
      return route.fulfill({ json: { ok: true, account_handle: 'session-a2' } }).catch(() => {})
    }
    else if (path === '/me/agent-attention/snapshot') data = attentionFrame
    else if (path === '/me/agent-attention/stream') return route.fulfill({ headers: { 'content-type': 'text/event-stream' }, body: `data: ${JSON.stringify(attentionFrame)}\n\n` })
    else if (path === '/hosts') data = { items: [] }
    else data = { items: [], total: 0, limit: 100, offset: 0 }
    return route.fulfill({ json: data })
  })
}

/** Waits for a fixture-side condition, failing after a few seconds. */
async function until(condition) {
  const deadline = Date.now() + 5000
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'condition not reached')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function capture(page, name) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), 'No horizontal overflow')
  await page.screenshot({ path: `${shots}/${name}.png` })
}

export { baseUrl, browser, browserState, capture, fixtures, people, space, until }
