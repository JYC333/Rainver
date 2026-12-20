import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { before, after, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const shots = '/tmp/rainver-subscription-usage-shots'
const space = 'quota-space', now = '2026-11-06T12:00:00.000Z'
const account = { provider: 'anthropic', product: 'claude', account_id: 'a'.repeat(64), organization_id: 'b'.repeat(64) }
const account_display = { email: 'person.long-account-name@example.invalid', workspace_name: 'Personal workspace' }
const quota = { account, account_display, available: true, session_pct: 42, session_resets: 'Resets 2026-11-06T13:45:00Z', week_pct: 68, week_resets: 'Resets 2026-11-10T12:00:00Z', error: null }
const copies = ['own', 'managed:1.0.0'].map(id => ({ id, version: '1.0.0', runtime_version: '2.1.232', logged_in: true, reports_subscription_quota: true, options: { config_options: [], cli_login_available: true } }))
const host = { id: 'desk', owner_user_id: 'quota-user', machine_id: 'desk-machine', machine_name: 'Desk', environment_kind: 'linux_native', name: 'Desk workstation', kind: 'remote', status: 'online', last_heartbeat_at: now, platform: 'linux', arch: 'x64', daemon_version: '0.4.7', created_at: now, updated_at: now, capabilities_json: { runtimes: ['claude'], installations: { claude_code: copies } } }
const pool = { id: 'shared-pool', account, account_display, label: `Claude · ${account_display.email} · ${account_display.workspace_name}`, windows: [
  { id: 'session', label: 'Session', used_pct: 42, resets: quota.session_resets, checked_at: now },
  { id: 'week', label: 'Weekly', used_pct: 68, resets: quota.week_resets, checked_at: now },
], connections: copies.map(copy => ({ host_id: host.id, host_name: host.name, runtime_key: 'claude_code', runtime_name: 'Claude Code', installation: copy.id, online: true, can_refresh: true, checked_at: now, error: null })) }
const usage = copies.map(copy => ({ host_id: host.id, runtime_key: 'claude_code', installation: copy.id, pool_id: pool.id, quota, checked_at: now }))
let server, browser, baseUrl
before(async () => {
  await mkdir(shots, { recursive: true })
  server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.httpServer.close(resolve)) })

async function fixtures(page, state) {
  await page.clock.setFixedTime(new Date(now))
  const scoped = { id: 'seven_day_opus', scope: 'model', label: 'Opus weekly', used_pct: 100, resets: null, checked_at: now }
  const selectedPool = state.modelFull ? { ...pool, windows: [...pool.windows, scoped] } : pool
  const selectedUsage = state.modelFull ? usage.map(item => ({ ...item, quota: { ...item.quota, windows: [scoped] } })) : usage
  await page.route('**/api/v1/**', async route => {
    const path = new URL(route.request().url()).pathname.replace('/api/v1', '')
    let data
    if (path === '/me') data = { id: 'quota-user', name: 'Quota tester', email: 'test@example.invalid', default_space_id: space, instance_role: 'admin', is_instance_admin: true }
    else if (path === '/me/spaces') data = [{ id: space, name: 'Quota Space', type: 'personal', role: 'owner' }]
    else if (path === '/plugins/effective') data = { plugins: {} }
    else if (path === '/hosts') data = { items: [host] }
    else if (path === '/providers/plan-usage') data = { items: state.apiPlans ? [{ provider_id: 'mini', name: 'My MiniMax Token Plan', vendor: 'minimax' }] : [],
      ...(state.cliCopies ? { cli_copies: [{ host_id: host.id, host_name: host.name, runtime_key: 'acp_minimax_code', runtime_name: 'MiniMax Code', installation: 'managed:0.8.8', state: state.linked ? 'linked' : 'unlinked', provider_id: state.linked ? 'mini' : null }] } : {}) }
    else if (path.startsWith('/providers/plan-usage/links/')) {
      // `provider.plan_usage.link.set` / `.delete`: a keyed write that asks no vendor or Host.
      assert.ok(route.request().headers()['idempotency-key'])
      assert.equal(decodeURIComponent(path), `/providers/plan-usage/links/${host.id}/acp_minimax_code/managed:0.8.8`)
      state.linked = route.request().method() === 'PUT'
      if (state.linked) assert.deepEqual(route.request().postDataJSON(), { provider_id: 'mini' })
      state.linkWrites = (state.linkWrites ?? 0) + 1
      data = { status: 'succeeded', data: { host_id: host.id, runtime_key: 'acp_minimax_code', installation: 'managed:0.8.8', space_id: space, ...(state.linked ? { provider_id: 'mini', linked: true } : { unlinked: true }) } }
    }
    else if (path === '/providers/mini/plan-usage') {
      // `provider.plan_usage.refresh` is a system command: the keyed POST admits it, the issuer's
      // status read carries the snapshot. Someone it is not theirs to read gets the hidden 404.
      assert.equal(route.request().method(), 'POST')
      assert.ok(route.request().headers()['idempotency-key'])
      state.apiRefreshes = (state.apiRefreshes ?? 0) + 1
      if (state.apiDenied) return route.fulfill({ status: 404, json: { error: { code: 'operation_not_found', domain: 'operations', message: 'operation not found', metadata: {}, retryable: false, request_id: 'r' } } })
      const id = `plan-${state.apiRefreshes}`
      state.commands = { ...state.commands, [id]: { provider_id: 'mini', checked_at: now, windows: [{ id: 'session', label: '5h', used_pct: 1, resets_at: '2026-11-06T16:00:00Z' }, { id: 'week', label: '7d', used_pct: 1, resets_at: '2026-11-08T16:00:00Z' }] } }
      data = { status: 'succeeded', data: { id, space_id: space, kind: 'provider_plan_usage_refresh', job_id: `job-${id}`, status: 'pending' } }
    }
    else if (path.startsWith('/system/commands/')) {
      const id = decodeURIComponent(path.split('/').pop())
      data = { id, space_id: space, kind: 'provider_plan_usage_refresh', job_id: `job-${id}`, status: 'succeeded', error: null, result: state.commands[id], created_at: now, updated_at: now }
    }
    else if (path === '/hosts/subscription-usage') {
      if (state.denied) return route.fulfill({ status: 403, json: { detail: 'Access denied' } })
      data = { items: state.unavailable ? [{ ...pool, account: null, windows: [], connections: pool.connections.map(c => ({ ...c, online: false, error: 'Host offline' })) }] : [selectedPool] , ...(state.unsupported ? { unsupported: [{ host_id: host.id, host_name: host.name, runtime_key: 'acp_minimax_code', runtime_name: 'MiniMax Code', installation: 'managed:0.8.8' }] } : {}) }
    }
    else if (path === '/hosts/runtime-definitions') data = { items: [{ runtime_key: 'claude_code', display_name: 'Claude Code', command: 'claude', remote_eligible: true, reports_managed_cli_version: true, supports_runtime_native: true, supports_model_provider: false }] }
    else if (path === '/hosts/desk/usage') data = { items: selectedUsage }
    else if (path === '/hosts/desk/cli-tools') data = { tools: [], operations: [], installable: false, availability: 'online' }
    else if (path === '/hosts/desk/tool-operations') data = { items: [] }
    else if (path.endsWith('/usage') && route.request().method() === 'POST') {
      if (path.includes('acp_minimax_code')) state.unsupportedProbes = (state.unsupportedProbes ?? 0) + 1
      // A quota check is a durable Host command: the POST admits it, the status read carries its
      // frozen outcome. A Host that did not answer still succeeds, with the reason in quota.error.
      state.refreshes++
      const id = `quota-check-${state.refreshes}`, row = selectedUsage[0]
      state.commands = { ...state.commands, [id]: state.probeFailure ? { ...row, quota: { ...row.quota, error: state.probeFailure } } : row }
      data = { status: 'succeeded', data: { id, space_id: space, host_id: host.id, kind: 'runtime_usage_refresh', job_id: `job-${id}`, status: 'pending' } }
    }
    else if (path.startsWith(`/hosts/${host.id}/commands/`)) {
      const id = decodeURIComponent(path.split('/').pop())
      data = { id, space_id: space, host_id: host.id, kind: 'runtime_usage_refresh', job_id: `job-${id}`, status: 'succeeded', error: null, result: state.commands[id], created_at: now, updated_at: now }
    }
    else if (path.endsWith('/attention')) data = { items: [], counts: { needs_you: 0, unread: 0 } }
    else if (path.endsWith('/quota')) data = { warn_pct: 70, reserve_pct: 100, logins: [], holds: [] }
    else if (state.settingsNavigation) return route.fulfill({ status: 503, json: { detail: 'Settings data unavailable in navigation fixture' } })
    else data = { items: [], total: 0, limit: 100, offset: 0 }
    return route.fulfill({ json: data })
  })
}
async function capture(page, name) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), 'No horizontal overflow')
  await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true })
}

/** Scrolled to the end of the page, nothing floating (the Shell launchers) is drawn over or pressed against the element. */
async function uncovered(locator, label) {
  const hit = await locator.evaluate(node => {
    for (let parent = node.parentElement; parent; parent = parent.parentElement) if (parent.scrollHeight > parent.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(parent).overflowY)) parent.scrollTop = parent.scrollHeight
    document.scrollingElement.scrollTop = document.scrollingElement.scrollHeight
    const box = node.getBoundingClientRect(), gap = 8
    const covered = [[.5, .5], [.02, .5], [.98, .5], [.5, .05], [.5, .95], [.02, .05], [.98, .95]].map(([x, y]) => {
      const top = document.elementFromPoint(box.left + box.width * x, box.top + box.height * y)
      return top && (node.contains(top) || top.contains(node)) ? null : `${Math.round(box.left + box.width * x)},${Math.round(box.top + box.height * y)} under ${top?.outerHTML.slice(0, 120)}`
    }).filter(Boolean)
    // Not pressed against a launcher either: keep a visible gap around each one.
    const pressed = [...document.querySelectorAll('[data-floating-launcher]')].map(launcher => launcher.getBoundingClientRect())
      .filter(l => l.width && box.left < l.right + gap && box.right > l.left - gap && box.top < l.bottom + gap && box.bottom > l.top - gap)
      .map(l => `within ${gap}px of a launcher at ${Math.round(l.left)},${Math.round(l.top)}`)
    return [...covered, ...pressed]
  })
  assert.deepEqual(hit, [], `${label}: nothing floats over it at the end of the page`)
}

for (const theme of ['light', 'dark']) test(`Cursor billing period and Claude reset on an open Usage page (${theme})`, async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 1080 }, serviceWorkers: 'block' })
  try {
    page.setDefaultTimeout(8000)
    await page.addInitScript(theme => {
      localStorage.setItem('rainver:locale', 'zh-CN')
      localStorage.setItem('rainver:theme', theme)
    }, theme)
    const state = { refreshes: 0 }
    await fixtures(page, state)
    const cursor = { id: 'cursor', label: 'Cursor', account: null, windows: [{
      id: 'cursor_billing_cycle', label: 'Billing cycle', used_pct: 44, checked_at: now,
      starts_at: '2026-10-30T12:00:00Z', resets: 'Resets 2026-11-27T12:00:00Z',
    }], connections: [{ ...pool.connections[0], runtime_key: 'acp_cursor', online: false }] }
    let renewed = false
    await page.route('**/hosts/subscription-usage', route => route.fulfill({ json: { items: [cursor,
      { ...pool, windows: [{ ...pool.windows[0], used_pct: renewed ? 1 : 3, checked_at: renewed ? "2026-11-06T12:02:00Z" : now,
        resets: renewed ? '2026-11-06T17:01:00Z' : '2026-11-06T12:01:00Z' }, pool.windows[1]] },
    ] } }))
    await page.goto(`${baseUrl}/spaces/${space}/usage?tab=quotas`)
    await page.locator('#quota-cursor').getByText(/已过 25%/).waitFor()
    const session = page.getByRole('progressbar', { name: 'Session' })
    await session.waitFor()
    await page.waitForFunction(() => document.querySelector('#quota-shared-pool button:enabled'))
    await page.clock.setFixedTime(new Date('2026-11-06T12:01:00Z'))
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
    await page.getByText('上期已用 3%').waitFor()
    await capture(page, `reset-${theme}`)
    renewed = true
    await page.clock.setFixedTime(new Date('2026-11-06T12:03:00Z'))
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')))
    await session.waitFor()
    assert.equal(await session.getAttribute('aria-valuenow'), '1')
    assert.equal(state.refreshes, 1, 'Only the original page entry requested a probe')
    await capture(page, `renewed-${theme}`)
  } finally { await page.close() }
})

for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
  test(`same account: Command Center entry, quota detail and return ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 960 }, serviceWorkers: 'block' })
    await context.addInitScript(({ locale }) => { localStorage.setItem('rainver:locale', locale) }, { locale })
    const page = await context.newPage(), state = { refreshes: 0 }, errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.setDefaultTimeout(10000)
    await fixtures(page, state)
    try {
      await page.goto(`${baseUrl}/spaces/${space}/command-center?host=desk`)
      if (theme === 'light') await page.evaluate(() => document.documentElement.classList.add('theme-light'))
      const links = page.getByRole('link', { name: locale === 'en' ? 'View quota' : '查看额度', exact: true })
      await links.first().waitFor()
      assert.equal(await links.count(), 2)
      assert.equal(await links.first().getAttribute('href'), await links.last().getAttribute('href'))
      assert.equal(await page.getByRole('progressbar').count(), 0)
      assert.equal(await page.getByText(`${account_display.email} · ${account_display.workspace_name}`, { exact: true }).count(), 2)
      await capture(page, `entry-${locale}-${theme}-${width}`)
      await links.first().click()
      await page.getByRole('heading', { name: pool.label }).waitFor()
      assert.equal(await page.getByRole('progressbar').count(), 2)
      const markers = page.getByRole('progressbar').locator('[aria-hidden="true"]')
      assert.equal(await markers.count(), 2)
      const ratios = await markers.evaluateAll(nodes => nodes.map(node => {
        const track = node.parentElement.getBoundingClientRect()
        return Math.round(100 * (node.getBoundingClientRect().x + node.offsetWidth / 2 - track.x) / track.width)
      }))
      assert.deepEqual(ratios, [65, 43])
      await page.getByText(locale === 'en' ? '2 connections' : '2 个关联连接', { exact: true }).click()
      await capture(page, `detail-${locale}-${theme}-${width}`)
      state.probeFailure = 'Claude usage updates the next time Claude runs.'
      const refreshed = page.waitForResponse(response => response.url().includes('/hosts/subscription-usage'))
      await page.getByRole('button', { name: locale === 'en' ? 'Refresh quota' : '刷新额度', exact: true }).click()
      await refreshed
      await page.locator(`#quota-${pool.id}`).getByRole('status').filter({ hasText: locale === 'en' ? 'the next time Claude runs' : '下次运行 Claude' }).waitFor()
      await capture(page, `waiting-${locale}-${theme}-${width}`)
      assert.equal(state.refreshes, 2)
      await page.getByRole('link', { name: /Desk workstation · Claude Code · own/ }).click()
      await page.getByTestId('host-agent-desk-claude_code').waitFor()
      assert.deepEqual(errors, [])
    } finally { await context.close() }
  })
}
for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
  test(`a transient refresh failure keeps the card, its last reading and its retry ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 960 }, serviceWorkers: 'block' })
    await context.addInitScript(({ locale }) => { localStorage.setItem('rainver:locale', locale) }, { locale })
    const page = await context.newPage(), state = { refreshes: 0, probeFailure: 'This host did not answer in time.' }, errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.setDefaultTimeout(10000)
    await fixtures(page, state)
    try {
      await page.goto(`${baseUrl}/spaces/${space}/usage?tab=quotas`)
      if (theme === 'light') await page.evaluate(() => document.documentElement.classList.add('theme-light'))
      const card = page.locator(`#quota-${pool.id}`)
      await card.getByRole('alert').waitFor()
      assert.match(await card.getByRole('alert').textContent(), locale === 'en' ? /Could not refresh: This host did not answer in time\. Showing the last successful measurement/ : /刷新失败：This host did not answer in time\. 显示的是上次成功测量/)
      assert.equal(await card.getByRole('progressbar').count(), 2)
      const retry = card.getByRole('button', { name: locale === 'en' ? 'Refresh quota' : '刷新额度', exact: true })
      await page.getByRole('button', { name: locale === 'en' ? 'Refresh all quotas' : '全部刷新', exact: true }).waitFor()
      assert.equal(await retry.isEnabled(), true)
      await capture(page, `transient-${locale}-${theme}-${width}`)
      state.probeFailure = null
      await retry.click()
      await card.getByRole('alert').waitFor({ state: 'detached' })
      assert.equal(state.refreshes, 2)
      assert.deepEqual(errors, [])
    } finally { await context.close() }
  })
}
for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
  test(`an installed CLI without a quota reader is labelled unsupported and never probed ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 960 }, serviceWorkers: 'block' })
    await context.addInitScript(({ locale }) => { localStorage.setItem('rainver:locale', locale) }, { locale })
    const page = await context.newPage(), state = { unsupported: true, refreshes: 0 }, errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.setDefaultTimeout(10000)
    await fixtures(page, state)
    try {
      await page.goto(`${baseUrl}/spaces/${space}/usage?tab=quotas`)
      if (theme === 'light') await page.evaluate(() => document.documentElement.classList.add('theme-light'))
      const heading = page.getByRole('heading', { name: locale === 'en' ? 'Installed CLIs without quota reading' : '已安装、无内置额度读取的 CLI' })
      await heading.waitFor()
      const section = page.locator('[aria-labelledby="quota-unsupported-title"]')
      await section.getByText(locale === 'en' ? 'No CLI quota reader' : '无 CLI 额度读取', { exact: true }).waitFor()
      const link = section.getByRole('link', { name: `${host.name} · MiniMax Code · managed:0.8.8` })
      assert.match(await link.getAttribute('href'), /runtime=acp_minimax_code/)
      assert.equal(await section.getByRole('progressbar').count(), 0)
      // The supported Claude pool still shows its meters beside it.
      await page.locator(`#quota-${pool.id}`).getByRole('progressbar').first().waitFor()
      await page.getByRole('button', { name: locale === 'en' ? 'Refresh CLI quotas' : '刷新 CLI 额度' }).waitFor()
      await capture(page, `unsupported-${locale}-${theme}-${width}`)
      assert.equal(state.unsupportedProbes ?? 0, 0)
      assert.deepEqual(errors, [])
    } finally { await context.close() }
  })
}
for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
  test(`a CLI copy is explicitly linked to an API plan and shares its one reading ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 960 }, serviceWorkers: 'block' })
    await context.addInitScript(({ locale }) => { localStorage.setItem('rainver:locale', locale) }, { locale })
    const page = await context.newPage(), state = { unsupported: true, apiPlans: true, cliCopies: true, apiRefreshes: 0, refreshes: 0 }, errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.setDefaultTimeout(10000)
    await fixtures(page, state)
    const en = locale === 'en'
    try {
      await page.goto(`${baseUrl}/spaces/${space}/usage?tab=quotas`)
      if (theme === 'light') await page.evaluate(() => document.documentElement.classList.add('theme-light'))
      const links = page.locator('[aria-labelledby="cli-plan-links-title"]')
      const copy = `${host.name} · MiniMax Code · managed:0.8.8`
      const picker = links.getByRole('button', { name: en ? `Quota source for ${copy}` : `${copy} 的额度来源` })
      await picker.waitFor()
      await page.locator('#api-plan-mini').getByRole('progressbar').first().waitFor()
      const unsupported = page.locator('[aria-labelledby="quota-unsupported-title"]')
      await unsupported.getByText(en ? 'No CLI quota reader' : '无 CLI 额度读取', { exact: true }).waitFor()
      await capture(page, `plan-link-unlinked-${locale}-${theme}-${width}`)
      await picker.click()
      await page.getByRole('option', { name: 'My MiniMax Token Plan' }).click()
      const source = unsupported.getByRole('link', { name: en ? 'Uses API plan quota: My MiniMax Token Plan' : '使用 API 套餐额度：My MiniMax Token Plan' })
      await source.waitFor()
      assert.equal(await source.getAttribute('href'), '#api-plan-mini')
      await page.locator('#api-plan-mini').getByText(copy).waitFor()
      // One vendor query on entry; linking re-reads the list only. The copy itself is never probed.
      assert.equal(state.apiRefreshes, 1)
      assert.equal(state.unsupportedProbes ?? 0, 0)
      assert.equal(await page.locator('#api-plan-mini').getByRole('progressbar').count(), 2)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
      await capture(page, `plan-link-linked-${locale}-${theme}-${width}`)
      // The last copy's name, its picker (with the arrow) and the page's last action clear the floating launchers.
      const last = links.locator('li').last()
      await uncovered(last.locator('p').first(), `${copy} name`)
      await uncovered(picker, `${copy} picker`)
      await uncovered(page.getByRole('link', { name: en ? 'Manage providers' : '管理模型服务' }).last(), 'last action')
      await page.screenshot({ path: `${shots}/plan-link-end-${locale}-${theme}-${width}.png` })
      await picker.click()
      await page.getByRole('option', { name: en ? 'No quota source' : '不指定额度来源' }).click()
      await unsupported.getByText(en ? 'No CLI quota reader' : '无 CLI 额度读取', { exact: true }).waitFor()
      assert.equal(state.linkWrites, 2)
      assert.equal(state.apiRefreshes, 1)
      assert.deepEqual(errors, [])
    } finally { await context.close() }
  })
}
test('without a MiniMax plan connection the link card guides setup', async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 960 }, serviceWorkers: 'block' })
  const page = await context.newPage(), state = { unsupported: true, cliCopies: true, refreshes: 0 }
  await fixtures(page, state)
  try {
    await page.goto(`${baseUrl}/spaces/${space}/usage?tab=quotas`)
    const links = page.locator('[aria-labelledby="cli-plan-links-title"]')
    await links.getByText(/Token Plan key in Providers/).waitFor()
    assert.ok(await links.getByRole('button', { name: /^Quota source for/ }).isDisabled())
    await capture(page, 'plan-link-setup-en-dark-390')
  } finally { await context.close() }
})
test('unavailable quotas and permission failures stay distinct from zero usage', async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 960 }, serviceWorkers: 'block' })
  const page = await context.newPage(), state = { unavailable: true, refreshes: 0 }
  await fixtures(page, state)
  try {
    await page.goto(`${baseUrl}/spaces/${space}/usage?tab=quotas`)
    await page.getByText(/Account not identified/).waitFor()
    assert.equal(await page.getByRole('progressbar').count(), 0)
    assert.equal(await page.getByRole('button', { name: 'Refresh quota', exact: true }).isDisabled(), true)
    await capture(page, 'unavailable-en-dark-390')
    state.denied = true
    await page.getByRole('button', { name: 'Refresh CLI quotas' }).click()
    await page.getByRole('alert').waitFor()
    assert.equal(await page.getByRole('heading', { name: pool.label }).count(), 0)
    // A refused list ends the cycle: nothing stays busy, and both ways to retry are live.
    await page.waitForFunction(() => ['Refresh CLI quotas', 'Try again'].every(name =>
      [...document.querySelectorAll('button')].some(button => button.textContent?.trim() === name && !button.disabled)))
    await capture(page, 'denied-en-dark-390')
  } finally { await context.close() }
})

// Navigation remains usable even while individual settings APIs are unavailable.
for (const { locale, theme, width } of [
  { locale: 'en', theme: 'dark', width: 1280 }, { locale: 'zh-CN', theme: 'light', width: 390 },
  { locale: 'en', theme: 'light', width: 390 }, { locale: 'zh-CN', theme: 'dark', width: 1280 },
]) test(`settings parents and return links ${locale}/${theme}/${width}`, async () => {
  const context = await browser.newContext({ viewport: { width, height: 960 }, serviceWorkers: 'block' })
  await context.addInitScript(({ locale, theme }) => { localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme) }, { locale, theme })
  const page = await context.newPage(), errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(10000)
  await fixtures(page, { refreshes: 0, settingsNavigation: true })
  const navName = locale === 'en' ? 'Settings navigation' : '设置导航'
  try {
    await page.goto(`${baseUrl}/settings`)
    if (theme === 'light') await page.evaluate(() => document.documentElement.classList.add('theme-light'))
    await page.locator('main h1, main h2').first().waitFor()
    assert.equal(await page.getByRole('navigation', { name: navName }).count(), 0)
    await capture(page, `settings-root-${locale}-${theme}-${width}`)
    for (const target of [`/spaces/${space}/usage`, `/spaces/${space}/providers`, '/settings/security']) {
      await page.locator(`main a[href="${target}"]`).first().click()
      const back = page.getByRole('navigation', { name: navName }).getByRole('link', { name: locale === 'en' ? 'Back to Settings' : '返回设置', exact: true })
      await back.waitFor()
      await page.locator('main h1, main h2').first().waitFor()
      if (target.endsWith('/usage')) {
        if (width >= 768) assert.equal(await page.getByRole('navigation', { name: locale === 'en' ? 'Global navigation' : '全局导航' }).getByRole('link', { name: locale === 'en' ? 'Settings' : '设置', exact: true }).getAttribute('aria-current'), 'page')
        if (width < 768) {
          await page.getByRole('button', { name: locale === 'en' ? 'More' : '更多', exact: true }).click()
          assert.equal(await page.getByRole('dialog').getByRole('link', { name: locale === 'en' ? 'Settings' : '设置', exact: true }).getAttribute('aria-current'), 'page')
          await page.keyboard.press('Escape')
          await page.getByRole('dialog').waitFor({ state: 'hidden' })
        }
        await capture(page, `settings-usage-${locale}-${theme}-${width}`)
      }
      await back.click()
      await page.waitForURL(`${baseUrl}/settings`)
      await page.locator('main h1, main h2').first().waitFor()
    }
    await page.goto(`${baseUrl}/spaces/${space}/space-settings`)
    await page.locator('main h1, main h2').first().waitFor()
    assert.equal(await page.getByRole('navigation', { name: navName }).count(), 0)
    for (const child of ['plugins', 'network-profiles', 'retrieval-settings', 'prompts']) {
      await page.locator(`main a[href="/spaces/${space}/${child}"]`).first().click()
      const back = page.getByRole('navigation', { name: navName }).getByRole('link', { name: locale === 'en' ? 'Back to Space Settings' : '返回空间设置', exact: true })
      await back.waitFor()
      await page.locator('main h1, main h2').first().waitFor()
      if (child === 'prompts') assert.equal(await page.locator('main a[href*="library/reading?settings=reading"]').count(), 0)
      await capture(page, `settings-${child}-${locale}-${theme}-${width}`)
      await back.click()
      await page.waitForURL(`${baseUrl}/spaces/${space}/space-settings`)
    }
    await page.goto(`${baseUrl}/spaces/${space}/prompts?reading_method=1&item_id=item-a&project_id=project-a`)
    await page.locator('main h1, main h2').first().waitFor()
    assert.equal(await page.getByRole('navigation', { name: navName }).count(), 0)
    assert.equal(await page.locator('main a[href*="library/items/item-a"]').count(), 1)
    await page.goto(`${baseUrl}/instance-settings`)
    await page.locator('main h1, main h2').first().waitFor()
    assert.equal(await page.getByRole('navigation', { name: navName }).count(), 0)
    await capture(page, `instance-settings-${locale}-${theme}-${width}`)
    assert.deepEqual(errors, [])
  } finally { await context.close() }
})


for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
  test(`API plan automatic quota, refresh all and denied refresh ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 960 }, serviceWorkers: 'block' })
    await context.addInitScript(({ locale }) => { localStorage.setItem('rainver:locale', locale) }, { locale })
    const page = await context.newPage(), state = { apiPlans: true, apiRefreshes: 0, refreshes: 0 }
    page.setDefaultTimeout(10000)
    await fixtures(page, state)
    try {
      await page.goto(`${baseUrl}/spaces/${space}/usage`)
      if (theme === 'light') await page.evaluate(() => document.documentElement.classList.add('theme-light'))
      const panel = page.getByRole('region', { name: locale === 'en' ? 'API plan quota' : 'API 套餐额度', exact: true })
      await panel.getByRole('heading', { name: 'My MiniMax Token Plan' }).waitFor()
      await panel.getByRole('progressbar').first().waitFor()
      const all = page.getByRole('button', { name: locale === 'en' ? 'Refresh all quotas' : '全部刷新', exact: true })
      await all.waitFor()
      assert.equal(state.apiRefreshes, 1)
      assert.equal(state.refreshes, 1)
      assert.equal(await panel.getByRole('progressbar').locator('[aria-hidden="true"]').count(), 2)
      await panel.scrollIntoViewIfNeeded()
      await capture(page, `api-entry-${locale}-${theme}-${width}`)
      await all.click()
      await all.waitFor({ state: 'visible' })
      assert.equal(state.apiRefreshes, 2)
      assert.equal(state.refreshes, 2)
      assert.equal(await panel.getByRole('progressbar').count(), 2)
      assert.equal(await panel.getByRole('progressbar').first().getAttribute('aria-valuenow'), '1')
      await panel.evaluate(el => el.scrollIntoView({ block: 'center' }))
      await capture(page, `api-quota-${locale}-${theme}-${width}`)
      state.apiDenied = true
      await panel.getByRole('button', { name: locale === 'en' ? 'Refresh quota' : '刷新额度', exact: true }).click()
      await panel.getByRole('alert').waitFor()
      assert.equal(await panel.getByRole('progressbar').count(), 0)
      await capture(page, `api-denied-${locale}-${theme}-${width}`)
    } finally { await context.close() }
  })
}

for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
  test(`independent model exhaustion: ${locale}/${theme}/${width}`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 960 }, serviceWorkers: 'block' })
    await context.addInitScript(({ locale }) => localStorage.setItem('rainver:locale', locale), { locale })
    const page = await context.newPage()
    try {
      await fixtures(page, { refreshes: 0, modelFull: true })
      await page.goto(`${baseUrl}/spaces/${space}/command-center?host=desk`)
      if (theme === 'light') await page.evaluate(() => document.documentElement.classList.add('theme-light'))
      const warning = page.getByRole('link', { name: locale === 'en' ? /Some model allowances are full/ : /部分模型额度已用尽/ })
      await warning.waitFor()
      await capture(page, `model-entry-${locale}-${theme}-${width}`)
      await warning.click()
      await page.getByRole('progressbar', { name: 'Opus weekly' }).waitFor()
      assert.equal(await page.getByRole('progressbar', { name: 'Opus weekly' }).getAttribute('aria-valuenow'), '100')
      assert.equal(await page.getByRole('progressbar', { name: 'Weekly', exact: true }).getAttribute('aria-valuenow'), '68')
      await capture(page, `model-detail-${locale}-${theme}-${width}`)
    } finally { await context.close() }
  })
}
