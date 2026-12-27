import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

/** The storage page, its entry in Settings and the admin's panels, in the built app over a synthetic server. */
const shots = process.env.FILE_STORAGE_SCREENSHOTS ?? '/tmp/rainver-file-storage'
const MB = 1024 ** 2, GB = 1024 ** 3
const spaces = [{ id: 'home', name: 'Home', type: 'personal', role: 'owner' }, { id: 'lab', name: 'Lab', type: 'team', role: 'owner' }]
let server, browser, baseUrl
before(async () => {
  await mkdir(shots, { recursive: true })
  server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.httpServer.close(resolve)) })

const place = (kind, label, more = {}) => ({ kind, label, open_path: label && `/library/items/x`, can_remove: true, ...more })
const file = (id, more = {}) => ({
  file_id: id, space_id: 'lab', space_name: 'Lab', title: `${id}.pdf`, charged_bytes: 12.4 * MB, version_count: 1, media_type: 'application/pdf',
  uses: [place('source_item', `${id}.pdf`)], trashed_at: null, purge_after: null, can_restore: false, can_purge: false, ...more,
})
const LONG = 'A very long title of a survey on retrieval augmented generation with every author named in it 一篇标题很长的综述论文'

function answers() {
  let live = [
    file('survey', { title: LONG, charged_bytes: 180 * MB, version_count: 4, uses: [place('project_document', LONG), place('source_item', 'Reading list of the group', { can_remove: false })] }),
    file('attention'),
    file('hidden', { title: null, uses: [place('source_item', null, { can_remove: false })] }),
    file('left', { title: null, space_id: 'gone', space_name: null, uses: [] }),
  ]
  let bin = ['draft', 'old-slides'].map(id => file(id, { uses: [], trashed_at: '2026-07-01T00:00:00Z', purge_after: '2026-07-31T00:00:00Z', can_restore: true, can_purge: true }))
  const account = (id, used, quota, own) => ({ user_id: id, display_name: id, email: `${id.toLowerCase().replaceAll(' ', '.')}@example.invalid`, quota_bytes: quota, is_default_quota: !own, used_bytes: used, recycle_bin_bytes: 30 * MB, file_count: 12 })
  let accounts = [account('Ada Lovelace', 6 * GB, 5 * GB, true), account('Ben Okafor-Lindqvist with a long display name', GB, 5 * GB, false)]
  const sent = []
  const ok = data => ({ status: 'succeeded', data })
  return {
    sent,
    async route(route) {
      const request = route.request(), url = new URL(request.url()), path = url.pathname.replace('/api/v1', '')
      const input = request.method() === 'GET' ? JSON.parse(url.searchParams.get('input') ?? '{}') : request.postDataJSON()
      if (path.startsWith('/actions/file.')) sent.push([path.slice('/actions/'.length), input, request.headers()['x-rainver-space-id']])
      let data
      if (path === '/me') data = { id: 'user', display_name: 'Ada Lovelace', email: 'ada@example.invalid', avatar_url: null, default_space_id: 'home', is_instance_admin: true, created_at: '', last_login_at: null }
      else if (path === '/me/spaces') data = spaces
      else if (path === '/plugins/effective') data = { plugins: {} }
      else if (path === '/auth/admin/users' || path === '/auth/admin/registration-intents') data = []
      else if (path === '/me/agent-attention/snapshot') data = { type: 'attention.snapshot', seq: 1, version: 'v1', page: null, unread_count: 0, notices: [] }
      else if (path === '/me/agent-attention/stream') return route.fulfill({ headers: { 'content-type': 'text/event-stream' }, body: '' })
      else if (path === '/system/instance-settings') data = {
        backup_service_enabled: true, backup_interval_hours: 24, backup_retention_count: 7, backup_include_logs: false, backup_on_startup: true,
        content_access_log_retention_enabled: true, content_access_log_retention_days: 90, managed_host_egress_mode: 'direct', managed_host_proxy_url: null,
        managed_host_no_proxy: null, file_storage_default_quota_bytes: 5 * GB, updated_at: null, ...(request.method() === 'GET' ? {} : input),
      }
      else if (path === '/queries/file.storage.usage') {
        const files = input.view === 'files' ? live : bin, held = bin.length * 12.4 * MB
        data = ok({ quota_bytes: 500 * MB, used_bytes: 217.2 * MB + held, older_versions_bytes: 60 * MB, recycle_bin_bytes: held, reserved_bytes: 20 * MB, unfinished_uploads: 1,
          recycle_bin_space_ids: bin.length ? ['lab'] : [], files, next_cursor: null })
      }
      else if (path === '/actions/file.use.remove') { live = live.filter(each => each.file_id !== input.file_id); data = ok({ file_id: input.file_id, trashed: false, purge_after: null, kept: [{ kind: 'source_item', label: 'Reading list of the group' }] }) }
      else if (path === '/actions/file.restore') { bin = bin.filter(each => each.file_id !== input.file_id); data = ok({ file_id: input.file_id, uses: [{ kind: 'source_item', id: 'x' }] }) }
      else if (path === '/actions/file.purge') { const purged = bin.length; bin = []; data = ok({ purged, more: false }) }
      else if (path === '/queries/file.storage.accounts') data = ok({ default_quota_bytes: 5 * GB, accounts, next_cursor: null })
      else if (path === '/actions/file.storage.quota.set') {
        accounts = accounts.map(each => each.user_id === input.user_id ? { ...each, quota_bytes: input.quota_bytes, is_default_quota: false } : each)
        data = ok(accounts.find(each => each.user_id === input.user_id))
      }
      // The other cards of both pages say that they are unavailable.
      return data ? route.fulfill({ json: data }) : route.fulfill({ status: 404, json: { code: 'not_found', message: 'Not found' } })
    },
  }
}

async function open(path, { locale, theme, width }) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
  await context.addInitScript(([locale, theme]) => { localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme) }, [locale, theme])
  const page = await context.newPage(), api = answers(), errors = []
  page.setDefaultTimeout(10_000)
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/api/v1/**', route => api.route(route))
  await page.goto(`${baseUrl}${path}`)
  const shot = async (name, target) => {
    if (target) await target.scrollIntoViewIfNeeded()
    await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== 'running' || animation.effect.getTiming().iterations === Infinity))
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), `${name} overflows`)
    await page.screenshot({ path: `${shots}/${name}-${locale}-${theme}-${width}.png` })
  }
  return { page, api, errors, shot, close: () => context.close() }
}

const words = {
  en: { open: 'Open file storage', delete: `Delete ${LONG}`, confirm: 'Delete', bin: 'Recycle bin', restore: 'Restore draft.pdf', empty: 'Empty recycle bin', change: /Change the limit of Ben/, limit: 'Limit (GB)', save: 'Save', field: 'File space per person (GB)' },
  'zh-CN': { open: '打开文件存储', delete: `删除 ${LONG}`, confirm: '删除', bin: '回收站', restore: '恢复 draft.pdf', empty: '清空回收站', change: /更改 Ben/, limit: '上限（GB）', save: '保存', field: '每人的文件容量（GB）' },
}

for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [320, 390, 900, 1280]) {
  test(`storage page ${locale}/${theme}/${width}`, async () => {
    const say = words[locale], { page, api, errors, shot, close } = await open('/settings', { locale, theme, width })
    try {
      const entry = page.getByRole('link', { name: say.open })
      await shot('settings', entry)
      await entry.click()
      const remove = page.getByRole('button', { name: say.delete })
      await remove.waitFor()
      await shot('files')
      if (width < 768) {
        const box = await remove.boundingBox()
        assert.ok(box.height >= 44 && box.width >= 44, 'a target of 44px')
      }
      await remove.click()
      const dialog = page.getByRole('dialog')
      await dialog.waitFor()
      await shot('delete')
      await dialog.getByRole('button', { name: say.confirm, exact: true }).click()
      await remove.waitFor({ state: 'detached' })
      assert.deepEqual(api.sent.at(-1), ['file.use.remove', { file_id: 'survey' }, 'lab'])
      await shot('deleted')
      await page.getByRole('tab', { name: say.bin }).press('Enter')
      const restore = page.getByRole('button', { name: say.restore })
      await restore.waitFor()
      await shot('bin')
      await restore.click()
      await restore.waitFor({ state: 'detached' })
      await page.getByRole('button', { name: say.empty }).click()
      await dialog.getByRole('button', { name: say.empty }).click()
      await page.getByRole('button', { name: say.empty }).waitFor({ state: 'detached' })
      assert.deepEqual(api.sent.at(-1), ['file.purge', { all: true }, 'lab'])
      await shot('empty')
      assert.deepEqual(errors, [])
    } finally { await close() }
  })

  test(`instance admin ${locale}/${theme}/${width}`, async () => {
    const say = words[locale], { page, api, errors, shot, close } = await open('/instance-settings', { locale, theme, width })
    try {
      const change = page.getByRole('button', { name: say.change })
      await change.waitFor()
      await shot('default-quota', page.getByLabel(say.field))
      await shot('accounts', change)
      await change.click()
      await page.getByLabel(say.limit).fill('0.5')
      await shot('limit')
      await page.getByRole('dialog').getByRole('button', { name: say.save, exact: true }).click()
      await page.getByRole('dialog').waitFor({ state: 'detached' })
      assert.deepEqual(api.sent.at(-1).slice(0, 2), ['file.storage.quota.set', { user_id: 'Ben Okafor-Lindqvist with a long display name', quota_bytes: 0.5 * GB }])
      assert.deepEqual(errors, [])
    } finally { await close() }
  })
}
