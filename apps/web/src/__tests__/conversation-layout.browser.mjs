import { assertComposerActionsReachable, assertDraftGrowth, assertDraftLines, shrinkVisualViewport } from './draft-growth.fixture.mjs'
import {SESSION_OPERATION_SCHEMAS, ROOM_OPERATION_SCHEMAS, AGENT_OPERATION_SCHEMAS} from '@rainver/protocol'
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { mkdirSync } from 'node:fs'
import { chromium, firefox, webkit } from 'playwright-core'
import { preview } from 'vite'
import { work, workRun, run, turn, page as workPage, statusPage } from '../modules/agent_work/fixtures.test-support.ts'
import { workspaceChange } from '../modules/runs/workspaceFixtures.test-support.ts'

// Exercise the built app, including Shell and Project layout. No request reaches
// a backend: the same mixed Markdown reply is read in Rooms and Agent Work.
const now = '2026-10-23T18:00:00.000Z'
const room = {
  id: 'room-layout', space_id: 'space-layout', project_id: 'project-layout', project_folder_id: 'folder-layout',
  title: 'Layout reproduction', status: 'active', created_by_user_id: 'user-layout',
  created_at: now, updated_at: now, is_mainline: true,
}
const session = { id: 'session-layout', room_id: room.id, space_id: room.space_id, project_id: room.project_id,
  title: 'Conversation', status: 'active', created_at: now, updated_at: now }
const folder = { id: room.project_folder_id, name: `workspace_${'long-folder-name-'.repeat(9)}` }
const project = { id: room.project_id, space_id: room.space_id, name: 'Layout project', status: 'active', current_user_can_read: true, current_user_can_write: true }
const markdown = [
  '- 列表项包含 `apps/web/src/modules/conversation/ConversationSurface.tsx` 和 **加粗说明**，每行末尾都应该可见。'.repeat(3),
  '  - 嵌套列表也应在可用宽度内换行。',
  '- 第二项不能按照超出可见区域的列宽换行。', '',
  `| ${'UnbrokenHeading'.repeat(12)} | Another heading |`, '|---|---|', '| data | value |', '',
  '```text', `long line ${'0123456789'.repeat(90)}`, '```',
].join('\n')
const message = { id: 'message-layout', session_id: session.id, space_id: room.space_id, role: 'assistant',
  sender_agent_id: null, run_id: null, content: markdown, metadata_json: {}, created_at: now }
const item = work({ identity: { kind: 'session', source_id: session.id }, title: 'Layout work',
  space_id: room.space_id, project_id: project.id, project_name: project.name, runs: [], read_states: [], visible_run_count: 0,
  operations: [{ kind: 'open_session', space_id: room.space_id, session_id: session.id, room_id: room.id, agent_id: 'agent-layout' }] })
const pageOf = items => ({ items, total: items.length, limit: 100, offset: 0 })

async function assertMenuUnclipped(page) {
  const result = await page.getByRole('listbox').evaluate(menu => {
    const bounds = menu.getBoundingClientRect()
    for (let parent = menu.parentElement; parent; parent = parent.parentElement) {
      if (!/(auto|scroll|hidden|clip)/.test(getComputedStyle(parent).overflowY)) continue
      const clip = parent.getBoundingClientRect()
      if (bounds.top < clip.top - 1 || bounds.bottom > clip.bottom + 1) return false
    }
    return bounds.height > 24
  })
  assert.ok(result, 'model menu must fit clipping ancestors and scroll its own options')
}

/**
 * Turns of live Runs. Their streams are held open as the server holds a working
 * turn's: an opening snapshot, then nothing until the reader leaves. An empty body
 * would be a stream that broke before the turn settled, which the surface reopens on
 * every poll; the default 404 would be a refusal, which removes the Run's turn.
 * Over HTTP/1.1 only the newest one is streamed and the others are read.
 */
async function holdTurnStreams(page, runIds, overrides = {}) {
  await page.addInitScript(({ snapshots }) => {
    const fetch = window.fetch.bind(window)
    window.fetch = (url, options) => {
      const [, runId, streamed] = String(url).match(/\/runs\/([^/?]+)\/turn(?:(\/stream)|\?held=.*)$/) ?? []
      const snapshot = runId && snapshots[decodeURIComponent(runId)]
      if (!snapshot) return fetch(url, options)
      if (!streamed) return Promise.resolve(Response.json({ ...snapshot, held: '', parts_from: 0 }))
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`event: turn.snapshot\ndata: ${JSON.stringify({ type: 'turn.snapshot', turn: snapshot })}\n\n`))
          options?.signal?.addEventListener('abort', () => controller.close(), { once: true })
        },
      })
      return Promise.resolve(new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }))
    }
  }, { snapshots: Object.fromEntries(runIds.map(runId => [runId, turn({ run_id: runId, state: 'working', parts: [], ...overrides[runId] })])) })
}

async function mockApi(page, conversations = [session], messages = [message]) {
  let shortcuts = { binding: 'default' }
  await page.route('**/api/v1/**', async route => {
    const path = new URL(route.request().url()).pathname.replace('/api/v1', '')
    if (path === '/me/keyboard-shortcuts/voice_record') {
      if (route.request().method() === 'PUT') shortcuts = route.request().postDataJSON()
      return route.fulfill({ json: shortcuts })
    }
    let data
    if (path === '/me') data = { id: 'user-layout', name: 'Layout tester', email: 'layout@example.test',
      default_space_id: room.space_id, instance_role: 'member' }
    else if (path === '/me/spaces') data = [{ id: room.space_id, name: 'Layout Space', type: 'personal', role: 'owner' }]
    else if (path === '/me/plugins/effective') data = { spaces: [] }
    else if (path === '/me/summary') data = { pending_proposals_count: 0, assigned_tasks_count: 0, recent_runs: [], recent_participation: [], accessible_spaces_count: 1, spaces: [{ space_id: room.space_id, name: 'Layout Space', type: 'personal', pending_proposals_count: 0, assigned_tasks_count: 0, recent_failed_runs_count: 0 }] }
    else if (path === '/me/timeline' || path === '/me/pending') data = []
    else if (path === '/me/tasks') data = pageOf([])
    else if (path === '/rooms') data = pageOf([room])
    else if (path === `/rooms/${room.id}`) data = { room, viewer_can_write: false,
      other_member_names: [], agent_count: 0, agent_members: [], user_members: [] }
    else if (path === `/rooms/${room.id}/conversations`) data = pageOf(conversations)
    else if (path.endsWith('/messages')) data = { ...pageOf(messages), queued: [] }
    else if (path === '/projects') data = pageOf([project])
    else if (path === `/projects/${project.id}`) data = project
    else if (path === `/projects/${project.id}/overview`) data = { project, brief: null, attention: [] }
    else if (path.endsWith('/folders')) data = pageOf([folder])
    else if (path.endsWith('/locations')) data = [{ status: 'active', execution_ready: true }]
    else if (path.endsWith('/tree')) data = { name: 'source', path: '.', type: 'dir', children:
      ['first.txt', 'second.txt', 'third.txt', 'example.ts', 'README.md', 'pnpm-workspace.yaml', 'a-very-long-file-name-that-must-remain-fully-visible-in-the-tab.md'].map(name => ({ name, path: name, type: 'file' })) }
    else if (path.endsWith('/git/status')) data = { is_repo: false, branch: null, files: [], truncated: false }
    else if (path.endsWith('/file')) {
      const filePath = new URL(route.request().url()).searchParams.get('path')
      data = { path: filePath, content: filePath.endsWith('.ts') ? 'const greeting = "Hello Rainver";' : filePath, size: filePath.length, line_count: 1 }
    }
    else if (path.endsWith('/file/draft')) data = null
    else if (path.endsWith('/file/revisions')) data = []
    else if (path.endsWith('/readers')) data = { readers: [] }
    else if (path === '/agents' || path.endsWith('/members')) data = []
    else if (path.endsWith('/quota')) data = { warn_pct: 80, logins: [], holds: [] }
    else if (path === '/rooms/pending-approvals' || path === '/proposals') data = pageOf([])
    else if (path === '/me/agent-attention/conversation-status') data = statusPage(new URL(route.request().url()).searchParams.getAll('conversation'), [item, ...conversations.flatMap(conversation => conversation.activity
      ? [work({ space_id: room.space_id, identity: { kind: 'session', source_id: conversation.id }, group: 'working', activity: conversation.activity, runs: [], unread: false })] : [])])
    else if (path === '/me/agent-attention/item') data = item
    else if (path === '/me/agent-attention') data = workPage([item])
    else if (path === '/me/agent-attention/snapshot') data = { type: 'attention.snapshot', seq: 1,
      version: 'layout', unread_count: 0, page: workPage([item]), notices: [] }
    else if (path === '/me/agent-attention/stream') return route.fulfill({ status: 503, body: '' })
    else return route.fulfill({ status: 404, json: { detail: 'Unavailable in layout fixture' } })
    return route.fulfill({ json: data })
  })
}

let server, browser
let baseUrl = process.env.LAYOUT_BASE_URL
before(async () => {
  if (!baseUrl) {
    server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
    baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
  }
  const engine = { chromium, firefox, webkit }[process.env.LAYOUT_BROWSER ?? 'chromium']
  browser = await engine.launch(engine === chromium ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {})
})
after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.httpServer.close(resolve))
})

test('Room grows a typed draft and keeps attachment and send reachable on a shortened viewport', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, serviceWorkers: 'block' })
  try {
    await page.addInitScript(() => localStorage.setItem('rainver:locale', 'en'))
    await mockApi(page)
    await page.route('**/api/v1/**/execution-context', route => route.fulfill({ json: {
      summary: { session_id: session.id, state: 'initialized', can_send: true,
        host: { host_id: 'host-layout', host_name: 'Laptop', online: true, managed_workspace_available: true },
        primary: { kind: 'managed', managed_workspace_id: session.id }, attachments: [] },
      available_hosts: [], available_runtime_profiles: [], available_primary_locations: [],
    } }))
    await page.route('**/api/v1/actions/room.message.send', route => route.fulfill({ json: {
      status: 'succeeded', data: { status: 'queued', room_id: room.id, session_id: session.id, space_id: room.space_id, queued_id: 'layout-draft' },
    } }))
    await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
    const editor = page.getByRole('textbox', { name: 'Room message' })
    await assertDraftLines(editor)
    const short = await editor.boundingBox()
    const draft = 'Review the source references. '.repeat(40)
    await editor.fill(draft)
    assert.ok((await editor.boundingBox()).height > short.height * 2)
    await shrinkVisualViewport(page)
    await assertComposerActionsReachable(page)
    const attach = page.getByRole('button', { name: 'Attach image', exact: true })
    const send = page.getByRole('button', { name: 'Send', exact: true })
    if (process.env.MOBILE_CONVERSATION_SHOTS) {
      mkdirSync(process.env.MOBILE_CONVERSATION_SHOTS, { recursive: true })
      await page.screenshot({ path: `${process.env.MOBILE_CONVERSATION_SHOTS}/shortened-viewport.png` })
    }
    const chooser = page.waitForEvent('filechooser')
    await attach.click()
    await (await chooser).setFiles([])
    const request = page.waitForRequest('**/actions/room.message.send')
    await send.click()
    assert.equal((await request).postDataJSON().content.trim(), draft.trim())
  } finally {
    await page.close()
  }
})

test('Room keeps long user text compact and shows saved images after reload', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 840 }, serviceWorkers: 'block' })
  const content = `Please review this.\n\n${'A long line of pasted text.\n'.repeat(60)}`
  const shortMessage = Array.from({ length: 10 }, (_, index) => `Short message line ${index + 1}`).join('\n')
  try {
    await mockApi(page, [session], [
      { ...message, id: 'message-short', role: 'user', user_id: 'user-layout', content: shortMessage },
      {
        ...message, role: 'user', user_id: 'user-layout', content,
        input_parts: [{ kind: 'image', media_id: 'media-layout', filename: 'saved.png', media_type: 'image/png', byte_size: 68 }],
      },
    ])
    await page.route('**/conversation-inputs/media/media-layout', route => {
      assert.equal(route.request().headers()['x-rainver-space-id'], room.space_id)
      return route.fulfill({
        contentType: 'image/png',
        body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN8sAAAAASUVORK5CYII=', 'base64'),
      })
    })
    await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
    const preview = page.getByRole('button', { name: 'View full message' })
    await preview.waitFor({ timeout: 15_000 })
    assert.ok(await page.getByText('Short message line 10', { exact: false }).isVisible())
    assert.ok((await preview.boundingBox()).height < 48)
    assert.equal(await page.getByRole('dialog').count(), 0)
    await preview.click()
    const dialog = page.getByRole('dialog', { name: 'View full message' })
    assert.equal(await dialog.getByRole('textbox').inputValue(), content)
    await page.keyboard.press('Escape')
    await page.reload()
    await preview.waitFor()
    await page.getByAltText('saved.png').waitFor()
    await page.waitForFunction(() => document.querySelector('img[alt="saved.png"]')?.naturalWidth > 0)
  } finally {
    await page.close()
  }
})

test('Project Files closes a failed save from the editor toolbar across locales, themes and widths', async () => {
  const path = 'README.md'
  const hash = 'a'.repeat(64)
  const intentId = 'failed-save'
  const screenshots = process.env.FOLDER_SAVE_RECOVERY_SHOTS
  if (screenshots) mkdirSync(screenshots, { recursive: true })
  let closed = 0
  const labels = {
    en: { save: 'Save to Folder', close: 'Close failed save', title: 'Close this failed save?' },
    'zh-CN': { save: '保存到文件夹', close: '关闭失败的保存', title: '关闭这次失败的保存？' },
  }
  for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      await mockApi(page)
      await page.route('**/api/v1/**/file?*', route => route.fulfill({ json: {
        path, content: 'Original file\n', size: 14, line_count: 2, sha256: hash, encoding: 'utf8', line_ending_mode: 'lf', writable: true,
      } }))
      await page.route('**/api/v1/**/file/draft?*', route => route.fulfill({ json: {
        id: 'draft-layout', space_id: room.space_id, project_id: project.id, project_folder_id: folder.id,
        owner_user_id: 'user-layout', workspace_location_id: 'location-layout', target_kind: 'existing', relative_path: path,
        version: 2, content: 'Keep this private draft\n', byte_size: 24, content_sha256: 'b'.repeat(64),
        base_exists: true, base_sha256: hash, source_encoding: 'utf8', preserve_bom: false, line_ending_mode: 'lf', updated_at: now, expires_at: now,
      } }))
      await page.route('**/api/v1/actions/project.folder.draft.save', route => route.fulfill({ status: 409, json: {
        status: 'refused', error: { code: 'operation_conflict', metadata: { code: 'folder_io_needs_attention', intent_id: intentId } },
      } }))
      await page.route('**/api/v1/actions/project.folder.draft.close_save', route => {
        assert.equal(route.request().postDataJSON().intent_id, intentId)
        closed += 1
        return route.fulfill({ json: { status: 'succeeded', data: { id: intentId } } })
      })
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/files?folder=${folder.id}&path=${path}`)
      await page.getByRole('button', { name: labels[locale].save, exact: true }).click()
      const close = page.getByRole('button', { name: labels[locale].close, exact: true })
      await close.waitFor()
      if (screenshots) await page.screenshot({ path: `${screenshots}/${locale}-${theme}-${width}-toolbar.png`, animations: 'disabled' })
      await close.click()
      const dialog = page.getByRole('dialog', { name: labels[locale].title })
      await dialog.waitFor()
      if (screenshots) await page.screenshot({ path: `${screenshots}/${locale}-${theme}-${width}-dialog.png`, animations: 'disabled' })
      await dialog.getByRole('button', { name: labels[locale].close, exact: true }).click()
      await close.waitFor({ state: 'hidden' })
      assert.ok(await page.locator('.cm-content').getByText('Keep this private draft').isVisible())
    } finally {
      await page.close()
    }
  }
  assert.equal(closed, 8)
})

for (const surface of ['Room', 'Agent Work']) {
  test(`${surface} keeps list lines visible across responsive breakpoints`, async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 1000 }, serviceWorkers: 'block' })
    try {
      await mockApi(page)
      const path = surface === 'Room'
        ? `/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`
        : '/agent-work'
      await page.goto(baseUrl + path)
      if (surface === 'Agent Work') await page.locator('[data-work-row]').first().click()
      await page.locator('[data-role="agent"] li').first().waitFor()
      if (surface === 'Agent Work') assert.equal(await page.getByRole('region', { name: /Runs/ }).count(), 0)
      await page.evaluate(() => document.fonts.ready)

      for (const width of [380, 800, 1023, 1024, 1280, 1440]) {
        await page.setViewportSize({ width, height: 1000 })
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        const result = await page.evaluate(() => {
          const viewport = document.documentElement.clientWidth
          const li = document.querySelector('[data-role="agent"] li')
          const bounds = li.getBoundingClientRect()
          const ancestors = []
          for (let el = li.parentElement; el; el = el.parentElement) {
            const rect = el.getBoundingClientRect()
            if (getComputedStyle(el).overflowX !== 'visible') {
              ancestors.push({ tag: el.tagName, label: el.getAttribute('aria-label'),
                left: rect.left, right: rect.right, client: el.clientWidth, scroll: el.scrollWidth })
            }
          }
          const log = li.closest('[role="log"]')
          return { viewport, document: document.documentElement.scrollWidth,
            left: bounds.left, right: bounds.right, ancestors, logClient: log.clientWidth, logScroll: log.scrollWidth }
        })
        assert.ok(result.document <= result.viewport + 1, JSON.stringify({ width, ...result }))
        assert.ok(result.left >= -1 && result.right <= result.viewport + 1, JSON.stringify({ width, ...result }))
        // Root scrollWidth alone misses clipping by Shell and the embedded panel.
        for (const ancestor of result.ancestors) {
          assert.ok(result.left >= ancestor.left - 1 && result.right <= ancestor.right + 1,
            JSON.stringify({ width, ...result }))
        }
        assert.ok(result.logScroll <= result.logClient + 1, JSON.stringify({ width, ...result }))
      }

      const markdownStyles = await page.locator('[data-role="agent"]').first().evaluate(el => {
        const list = el.querySelector('ul')
        const tableScroll = el.querySelector('table').parentElement
        const codeScroll = el.querySelector('[data-streamdown="code-block-body"]')
        return { marker: getComputedStyle(list).listStylePosition,
          nestedPadding: parseFloat(getComputedStyle(list.querySelector('ul')).paddingLeft),
          tableOverflow: getComputedStyle(tableScroll).overflowX,
          codeOverflow: getComputedStyle(codeScroll).overflowX,
          blocks: [tableScroll, codeScroll].map(block => ({ right: block.getBoundingClientRect().right,
            parentRight: el.getBoundingClientRect().right })) }
      })
      assert.equal(markdownStyles.marker, 'inside')
      assert.ok(markdownStyles.nestedPadding > 0)
      assert.equal(markdownStyles.tableOverflow, 'auto')
      assert.equal(markdownStyles.codeOverflow, 'auto')
      for (const block of markdownStyles.blocks) assert.ok(block.right <= block.parentRight + 1)
    } finally {
      await page.close()
    }
  })
}


test('Files opens previews and fixed internal tabs with native mouse gestures', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' })
  try {
    await mockApi(page)
    await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/files`)
    const file = name => page.getByRole('button', { name, exact: true })
    await file('first.txt').click()
    await page.getByRole('tab', { name: 'first.txt' }).waitFor()
    await file('second.txt').click()
    await page.getByRole('tab', { name: 'second.txt' }).waitFor()
    assert.equal(await page.getByRole('tab', { name: 'first.txt' }).count(), 0)
    await file('second.txt').dblclick()
    assert.equal(await page.getByRole('tab', { name: 'second.txt' }).getAttribute('data-preview'), 'false')
    await file('first.txt').click({ button: 'middle' })
    await page.getByRole('tab', { name: 'first.txt' }).waitFor()
    assert.equal(await page.getByRole('tab', { name: 'first.txt' }).getAttribute('data-preview'), 'false')
    await file('third.txt').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open in new tab' }).click()
    await page.getByRole('tab', { name: 'third.txt' }).waitFor()
    assert.equal(await page.getByRole('tab', { name: 'third.txt' }).getAttribute('data-preview'), 'false')
    assert.equal(await page.getByRole('tablist', { name: 'Open files' }).getByRole('tab').count(), 3)
    assert.equal(page.context().pages().length, 1)
  } finally {
    await page.close()
  }
})


test('Files shares document tabs and follows light and dark editor themes', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' })
  try {
    await mockApi(page)
    await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/files`)
    await page.getByRole('button', { name: 'example.ts', exact: true }).click()
    await page.locator('.cm-line span[class]').first().waitFor()
    const tab = page.getByRole('tab', { name: 'example.ts' })
    assert.equal(await tab.locator('..').locator('.note-tab__bg').count(), 1)
    const inspect = () => page.locator('.cm-editor').evaluate(editor => ({
      foreground: getComputedStyle(editor).color,
      token: getComputedStyle(editor.querySelector('.cm-line span')).color,
      fontSize: getComputedStyle(editor.querySelector('.cm-scroller')).fontSize,
      content: editor.querySelector('.cm-content').textContent,
    }))
    const dark = await inspect()
    assert.ok(parseFloat(dark.fontSize) >= 12)
    await page.screenshot({ path: '/tmp/rainver-files-dark.png' })
    await page.getByTitle('Switch to light theme').click()
    await page.locator('html.theme-light').waitFor()
    const light = await inspect()
    assert.notEqual(light.foreground, dark.foreground)
    assert.notEqual(light.token, dark.token)
    assert.equal(light.content, dark.content)
    await page.screenshot({ path: '/tmp/rainver-files-light.png' })
    for (const width of [800, 1440]) {
      await page.setViewportSize({ width, height: 1000 })
      const geometry = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }))
      assert.ok(geometry.scroll <= geometry.viewport + 1, JSON.stringify(geometry))
    }
  } finally {
    await page.close()
  }
})


for (const viewport of [{ width: 1000, height: 800 }, { width: 390, height: 844 }]) {
test(`All working delegation members stay after returned results (${viewport.width})`, async () => {
  const page = await browser.newPage({ viewport, serviceWorkers: 'block' })
  try {
    await holdTurnStreams(page, ['parent-live', 'child-live'])
    await mockApi(page)
    await page.route('**/api/v1/**', async route => {
      const path = new URL(route.request().url()).pathname
      if (path.endsWith('/messages')) return route.fulfill({ json: { ...pageOf([
        { ...message, id: 'request', role: 'user', user_id: 'user-layout', content: 'Investigate together', metadata_json: { run_ids: ['parent-live'], delegated_run_ids: ['child-done', 'child-live'] } },
        { ...message, id: 'child-reply', run_id: 'child-done', content: 'Returned child findings' },
      ]), queued: [] } })
      if (path.endsWith('/runs/parent-live')) return route.fulfill({ json: { id: 'parent-live', status: 'running', parent_run_id: null } })
      if (path.endsWith('/runs/child-live')) return route.fulfill({ json: { id: 'child-live', status: 'running', parent_run_id: 'parent-live' } })
      if (path.endsWith('/runs/child-done')) return route.fulfill({ json: { id: 'child-done', status: 'succeeded', parent_run_id: 'parent-live' } })
      return route.fallback()
    })
    await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
    const parent = page.getByTestId('turn-parent-live')
    await parent.waitFor()
    // Both Agents are rows of one card; the parent's own turn goes on below it.
    const card = page.getByTestId('delegation-card')
    await card.waitFor()
    assert.equal(await card.count(), 1)
    const rows = card.locator('[data-delegated-run]')
    assert.deepEqual(await rows.evaluateAll(items => items.map(item => [item.dataset.delegatedRun, item.dataset.state]).sort()), [['child-done', 'done'], ['child-live', 'working']])
    await card.getByText('Returned child findings').filter({ visible: true }).waitFor()
    assert.ok(await card.evaluate(node => Boolean(node.compareDocumentPosition(document.querySelector('[data-testid="turn-parent-live"]')) & Node.DOCUMENT_POSITION_FOLLOWING)))
    assert.equal(await page.getByTestId('turn-child-live').count(), 0)
    assert.equal(await parent.count(), 1)
    assert.equal(await page.getByTestId('turn-child-done').count(), 0)
  } finally { await page.close() }
})
}


test('Room shows the latest messages while Run details are still pending', async () => {
  const page = await browser.newPage({ serviceWorkers: 'block' })
  let releaseRun
  const runGate = new Promise(resolve => { releaseRun = resolve })
  try {
    await page.addInitScript(() => localStorage.setItem('rainver:locale', 'en'))
    await mockApi(page, [session], [{ ...message, run_id: 'slow-run', content: 'Latest message is ready.' }])
    await page.route('**/api/v1/runs/slow-run', async route => {
      await runGate
      await route.fulfill({ json: run({ id: 'slow-run', status: 'succeeded' }) })
    })
    const runRequest = page.waitForRequest('**/api/v1/runs/slow-run')
    await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
    await runRequest
    const transcript = page.getByRole('log', { name: 'Conversation messages', exact: true })
    await transcript.getByText('Latest message is ready.', { exact: true }).waitFor()
    assert.equal(await transcript.getByText('Loading messages…', { exact: true }).count(), 0)
  } finally {
    releaseRun()
    await page.close()
  }
})

test('Room distinguishes recovered and unresolved tool calls in a completed reply', async () => {
  const id = 'tool-outcomes-run'
  const calls = [
    { type: 'tool_call', index: 0, call_id: 'different-page', name: 'Read records', kind: 'read', status: 'failed', input: null, output: 'The requested page was not read.' },
    { type: 'tool_call', index: 1, call_id: 'recovered-page', name: 'Read records', kind: 'read', status: 'failed', input: null, output: null, recovered: true },
    { type: 'tool_call', index: 2, call_id: 'write', name: 'Update project', kind: 'edit', status: 'succeeded', input: null, output: null },
  ]
  for (const [locale, theme, width] of [['en', 'dark', 1280], ['zh-CN', 'light', 390]]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      await mockApi(page, [session], [{ ...message, run_id: id, content: 'Available records were updated.' }])
      await page.route(`**/api/v1/runs/${id}`, route => route.fulfill({ json: run({ id, status: 'succeeded' }) }))
      await page.route(`**/api/v1/runs/${id}/turn`, route => route.fulfill({ json: turn({ run_id: id, parts: calls }) }))
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      await page.getByText('Available records were updated.', { exact: true }).waitFor()
      const work = page.locator('[data-conversation-disclosure]').first()
      assert.equal(await work.getAttribute('aria-expanded'), 'false')
      await work.press('Enter')
      const group = page.getByRole('button', { name: locale === 'en' ? /Tools.*1 failed.*1 recovered/ : /工具.*1 步失败.*1 步已恢复/ })
      await group.waitFor()
      await page.screenshot({ path: `/tmp/rainver-tool-outcomes-${locale}-${width}.png` })
      await group.press('Enter')
      await page.getByText(locale === 'en' ? 'Read/search unsuccessful' : '读取或搜索未成功', { exact: true }).waitFor()
      await page.getByText(locale === 'en' ? 'Recovered' : '已恢复', { exact: true }).waitFor()
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    } finally { await page.close() }
  }
})

test('Room keeps live delegation below a late cancellation', async () => {
  const shots = '/tmp/rainver-room-live-delegation'
  mkdirSync(shots, { recursive: true })
  const manager = { agent_id: 'agent-manager', agent_name: 'Assistant', role: 'manager', status: 'active' }
  const specialist = { agent_id: 'agent-claude', agent_name: 'Claude', role: 'member', status: 'active' }
  const previousIds = ['previous-review-1', 'previous-review-2']
  const previous = previousIds.map((id, index) => ({
    ...message, id: `message-${id}`, run_id: id, sender_agent_id: specialist.agent_id,
    content: `Earlier review ${index + 1}`,
  }))
  const recent = { ...message, content: 'The previous review was cancelled.' }
  const request = { ...message, id: 'current-request', role: 'user', content: 'Start a new review', metadata_json: { run_ids: ['parent-live'], delegated_run_ids: previousIds } }
  for (const [surface, locale, theme, width] of [
    ['Room', 'en', 'light', 1280],
    ['Room', 'zh-CN', 'dark', 390],
    ['Sidecar', 'en', 'dark', 390],
    ['Sidecar', 'zh-CN', 'light', 1280],
  ]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    try {
      await page.addInitScript(({ locale, theme, snapshot }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
        localStorage.setItem('project.sidecar.project-layout.open', 'true')
        const fetch = window.fetch.bind(window)
        window.fetch = (url, options) => {
          if (!String(url).endsWith('/runs/child-live/turn/stream')) return fetch(url, options)
          const stream = new ReadableStream({
            start(controller) {
              const send = frame => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`))
              const step = { type: 'tool_call', index: 0, call_id: 'inspect', name: 'Inspect changed files',
                kind: null, status: 'running', input: '{"path":"src/app.ts"}', output: null }
              send({ type: 'turn.snapshot', turn: snapshot })
              send({ type: 'turn.part_appended', run_id: snapshot.run_id, cursor: 2, part: step })
              window.addEventListener('fixture:finish-delegation', () => {
                send({ type: 'turn.part_updated', run_id: snapshot.run_id, cursor: 3,
                  part: { ...step, status: 'succeeded', output: 'Review files loaded.' } })
                send({ type: 'turn.state_changed', run_id: snapshot.run_id, state: 'done', blocked_on: null })
              }, { once: true, signal: options.signal })
              options.signal.addEventListener('abort', () => controller.close(), { once: true })
            },
          })
          return Promise.resolve(new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }))
        }
      }, { locale, theme, snapshot: turn({ run_id: 'child-live', state: 'working', parts: [] }) })
      // The manager's stream; the delegated Run's is the scripted one above.
      await holdTurnStreams(page, ['parent-live'])
      await mockApi(page)
      let child = 'absent'
      const result = { ...message, id: 'child-result', run_id: 'child-live',
        sender_agent_id: specialist.agent_id, content: 'The delegated review is complete.' }
      await page.route('**/api/v1/**', async route => {
        const path = new URL(route.request().url()).pathname
        if (path.endsWith('/mainline-room')) return route.fulfill({ json: { room, viewer_can_write: true } })
        if (path.endsWith('/retrieval')) return route.fulfill({ json: { enabled: false, preferred_domains: [] } })
        // The viewer's own Gmail allows Agent reads; the composer still has no separate Gmail entry (ADR 0033 §6).
        if (path.endsWith('/sources/gmail/connections')) return route.fulfill({ json: { configured: true, connections: [{ id: 'conn-1', mailbox_email: 'layout@example.test',
          status: 'active', granted_scopes: [], last_error_class: null, connected_at: '2026-11-02T08:30:00.000Z', disconnected_at: null,
          agent_read_enabled: true, agent_read_grants: [], updated_at: '2026-11-02T08:30:00.000Z' }] } })
        if (path.endsWith(`/rooms/${room.id}`)) return route.fulfill({ json: {
          room, viewer_can_write: true, other_member_names: [], agent_count: 2,
          agent_members: [manager, specialist], user_members: [],
        } })
        if (path.endsWith('/messages')) return route.fulfill({ json: {
          ...pageOf(child === 'succeeded' ? [request, ...previous, recent, result] : [request, ...previous, recent]), conversation: session, queued: [],
          active_run_ids: child === 'running' ? ['parent-live', 'child-live'] : ['parent-live'],
        } })
        if (path.endsWith(`/sessions/${session.id}/workspace-changes`)) return route.fulfill({ json: {
          items: [{ change: workspaceChange({ change_set_id: 'pending-layout', state: 'open' }), run: { id: 'run-pending', status: 'failed', agent_id: manager.agent_id } }],
          next_cursor: null,
        } })
        const earlier = previousIds.find(id => path.endsWith(`/runs/${id}`))
        if (earlier) return route.fulfill({ json: {
          id: earlier, agent_id: specialist.agent_id, status: 'succeeded', created_at: '2026-10-23T17:00:00.000Z',
          delegation_id: `delegation-${earlier}`, parent_run_id: 'parent-live',
        } })
        if (path.endsWith('/runs/parent-live')) return route.fulfill({ json: {
          id: 'parent-live', agent_id: manager.agent_id, owner_user_id: 'user-layout', status: 'waiting_for_dependency',
        } })
        if (path.endsWith('/runs/child-live')) return route.fulfill({ json: {
          id: 'child-live', agent_id: specialist.agent_id, owner_user_id: 'user-layout', created_at: now,
          status: child === 'finalizing' ? 'succeeded' : child,
          delegation_id: 'delegation-live', parent_run_id: 'parent-live',
        } })
        if (path.endsWith('/runs/child-live/turn')) return route.fulfill({ json: turn({ run_id: 'child-live', parts: [] }) })
        return route.fallback()
      })

      const projectUrl = `${baseUrl}/spaces/${room.space_id}/projects/${project.id}`
      await page.goto(surface === 'Room' ? `${projectUrl}/rooms?room=${room.id}&conversation=${session.id}` : `${projectUrl}/files`)
      if (surface === 'Sidecar' && width < 1024) await page.getByRole('button', { name: 'Open Project chat', exact: true }).click()
      const activity = page.getByRole('status', { name: locale === 'en' ? 'Current activity' : '当前工作状态' })
      const waiting = activity.getByRole('button', { name: locale === 'en' ? 'Assistant · Waiting for other Agents…' : 'Assistant · 等待其他 Agent 返回…' })
      const tags = activity.getByRole('listitem')
      const stopAll = activity.getByRole('button', { name: locale === 'en' ? 'Stop all' : '全部停止' })
      await waiting.waitFor()
      assert.equal(await tags.count(), 1)
      assert.equal(await stopAll.count(), 0)
      const row = id => page.locator(`[data-delegated-run="${id}"]`)
      for (const id of previousIds) await row(id).waitFor()
      assert.equal(await row(previousIds[0]).getAttribute('data-state'), 'done')
      assert.match(await row(previousIds[0]).innerText(), /Earlier review 1/)

      child = 'running'
      await stopAll.waitFor()
      await page.locator('[data-conversation-composer] [contenteditable="true"]').first().waitFor()
      if (surface === 'Room') {
        // A Gmail request is written in the ordinary composer; no dedicated query box or hand-off link exists.
        assert.equal(await page.getByTestId('gmail-private-read-entry').count(), 0)
      }
      // Every active Run is directly visible with its own stop control; tapping a name shows its detail.
      assert.equal(await tags.count(), 2)
      for (const name of ['Assistant', 'Claude']) {
        assert.ok(await activity.getByRole('button', { name: `${locale === 'en' ? 'Stop' : '停止'} ${name}`, exact: true }).isVisible())
      }
      await activity.getByRole('button', { name: /^Claude/ }).click()
      const detail = page.locator('[data-activity-detail]')
      await detail.getByText(locale === 'en' ? 'Working…' : '处理中…', { exact: true }).waitFor()
      const shot = `${shots}/${surface}-${locale}-${theme}-${width}`
      await page.screenshot({ path: `${shot}-list.png`, animations: 'disabled' })
      await page.keyboard.press('Escape')
      await detail.waitFor({ state: 'hidden' })
      await stopAll.click()
      const confirm = page.getByRole('dialog', { name: locale === 'en' ? 'Stop all 2 active runs?' : '停止全部 2 项工作？' })
      await confirm.waitFor()
      await page.screenshot({ path: `${shot}-confirm.png`, animations: 'disabled' })
      await confirm.getByRole('button', { name: locale === 'en' ? 'Cancel' : '取消', exact: true }).click()
      await confirm.waitFor({ state: 'hidden' })
      const card = page.getByTestId('delegation-card').filter({ has: row('child-live') })
      await card.waitFor()
      const pendingChanges = page.getByTestId('conversation-pending-work')
      const current = await card.elementHandle()
      assert.ok(await pendingChanges.evaluate((pending, card) =>
        Boolean(card.compareDocumentPosition(pending) & Node.DOCUMENT_POSITION_FOLLOWING), current))
      const cancelled = await page.getByText(recent.content, { exact: true }).elementHandle()
      assert.ok(await card.evaluate((current, previous) =>
        Boolean(previous.compareDocumentPosition(current) & Node.DOCUMENT_POSITION_FOLLOWING), cancelled))
      await row('child-live').click()
      const pane = page.getByTestId('delegated-run-pane')
      const liveTurn = pane.getByTestId('turn-child-live')
      const tool = liveTurn.getByRole('button', { name: /Inspect changed files/ })
      await tool.waitFor()
      assert.equal(await liveTurn.count(), 1)
      assert.ok(await liveTurn.getByText('Claude', { exact: true }).isVisible())
      await tool.click()
      await liveTurn.getByText(/src\/app\.ts/).waitFor()
      const bounds = await pane.boundingBox()
      assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1)
      await page.screenshot({ path: `${shot}.png`, animations: 'disabled' })

      child = 'finalizing'
      await stopAll.waitFor({ state: 'detached' })
      assert.ok(await tool.isVisible())
      child = 'succeeded'
      await page.evaluate(() => window.dispatchEvent(new Event('fixture:finish-delegation')))
      await liveTurn.waitFor({ state: 'detached' })
      await pane.getByText(result.content, { exact: true }).waitFor()
      // Escape gives the conversation back, with the result on the row.
      await pane.getByRole('button').first().focus()
      await page.keyboard.press('Escape')
      await pane.waitFor({ state: 'detached' })
      assert.equal(await row('child-live').getAttribute('data-state'), 'done')
      assert.match(await row('child-live').innerText(), /The delegated review is complete/)
      assert.ok(await waiting.isVisible())
    } finally { await page.close() }
  }
})

// The status word follows the strip's content box, which can be narrower than
// the viewport even on a phone because the conversation has its own gutters.
async function activityHasRoomForStatus(activity) {
  return activity.evaluate(strip => {
    const style = getComputedStyle(strip)
    return strip.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) >= 360
  })
}

test('Room activity strip shows each Run as a tag, scrolls past visible rows and stops only the chosen Run', async () => {
  const shots = '/tmp/rainver-activity-strip'
  mkdirSync(shots, { recursive: true })
  const longName = 'Comparative literature and long-form evidence review specialist'
  const names = ['Assistant', longName, 'Claude', 'Codex', 'Gemini', 'Reviewer', 'Planner', 'Translator', 'Designer', 'Tester']
  const members = names.map((agent_name, index) => ({ agent_id: `agent-${index}`, agent_name, role: index ? 'member' : 'manager', status: 'active' }))
  // Claude holds two concurrent Runs; one Run waits for approval and one is queued.
  const runs = [...members.map((member, index) => ({ id: `run-${index}`, agent_id: member.agent_id })), { id: 'run-claude-2', agent_id: 'agent-2' }]
  const statusOf = { 'run-3': 'waiting_for_review', 'run-4': 'queued' }
  const ids = runs.map(item => item.id)
  const request = { ...message, id: 'activity-request', role: 'user', content: 'Review everything in parallel', metadata_json: { run_ids: ids } }
  for (const [locale, theme, width] of [['en', 'light', 1280], ['zh-CN', 'dark', 390], ['en', 'dark', 390], ['zh-CN', 'light', 1280], ['en', 'light', 320]]) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, serviceWorkers: 'block', hasTouch: width < 1024 })
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      await holdTurnStreams(page, ids, { 'run-3': { state: 'blocked', blocked_on: 'authorization' } })
      await mockApi(page)
      const stopped = []
      await page.route('**/api/v1/**', async route => {
        const path = new URL(route.request().url()).pathname
        if (path.endsWith('/actions/run.stop')) {
          stopped.push(route.request().postDataJSON().run_id)
          return route.fulfill({ json: { status: 'succeeded', data: {} } })
        }
        if (path.endsWith('/mainline-room')) return route.fulfill({ json: { room, viewer_can_write: true } })
        if (path.endsWith('/retrieval')) return route.fulfill({ json: { enabled: false, preferred_domains: [] } })
        if (path.endsWith(`/rooms/${room.id}`)) return route.fulfill({ json: {
          room, viewer_can_write: true, other_member_names: [], agent_count: members.length, agent_members: members, user_members: [],
        } })
        if (path.endsWith('/messages')) return route.fulfill({ json: { ...pageOf([request]), conversation: session, queued: [], active_run_ids: ids } })
        const target = runs.find(item => path.endsWith(`/runs/${item.id}`))
        if (target) return route.fulfill({ json: {
          ...target, session_id: session.id, owner_user_id: 'user-layout', instructed_by_user_id: 'user-layout', created_at: now,
          status: stopped.includes(target.id) ? 'cancelled' : statusOf[target.id] ?? 'running',
        } })
        return route.fallback()
      })
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      const activity = page.getByRole('status', { name: locale === 'en' ? 'Current activity' : '当前工作状态' })
      const tags = activity.getByRole('listitem')
      await page.waitForFunction(count => document.querySelectorAll('[data-activity-list] > li').length === count, runs.length)
      const stop = name => activity.getByRole('button', { name: `${locale === 'en' ? 'Stop' : '停止'} ${name}`, exact: true })
      assert.equal(await page.locator('[data-activity-popover], [data-activity-summary]').count(), 0)

      const layout = await page.locator('[data-activity-list]').evaluate(list => {
        const box = list.getBoundingClientRect()
        const items = [...list.children].map(item => {
          const own = item.getBoundingClientRect()
          const button = item.querySelector('[data-activity-stop]')?.getBoundingClientRect()
          return { top: Math.round(own.top + list.scrollTop), left: own.left, right: own.right, height: own.height,
            stopInside: !button || (button.width >= 20 && button.left >= own.left && button.right <= own.right + 0.5) }
        })
        return { client: list.clientHeight, scroll: list.scrollHeight, left: box.left, right: box.right, items,
          rows: new Set(items.map(item => item.top)).size, rowHeight: items[0].height,
          document: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth }
      })
      assert.ok(layout.document <= layout.viewport + 1, JSON.stringify(layout))
      for (const item of layout.items) {
        assert.ok(item.stopInside, JSON.stringify(item))
        assert.ok(item.left >= layout.left - 0.5 && item.right <= layout.right + 0.5, JSON.stringify(item))
      }
      assert.ok(layout.client <= layout.rowHeight * 3 + 12, JSON.stringify(layout))
      if (layout.rows > 3) assert.ok(layout.scroll > layout.client + 1, JSON.stringify(layout))
      if (width < 1024) {
        const header = await page.locator('[data-mobile-conversation-header]').boundingBox()
        assert.ok(header.height <= 52, JSON.stringify(header))
        const working = page.getByTestId('turn-run-0')
        await working.getByText(locale === 'en' ? 'Working…' : '处理中…').waitFor()
        const bounds = await working.boundingBox()
        assert.ok(bounds.height <= 48, JSON.stringify(bounds))
      }
      const shot = `${shots}/${locale}-${theme}-${width}`
      await page.screenshot({ path: `${shot}.png`, animations: 'disabled' })

      // Same-name runs are distinguishable and approval needs attention in words.
      for (const name of ['Claude #1', 'Claude #2']) assert.ok(await stop(name).count())
      const approval = activity.getByRole('button', { name: /^Codex/ })
      assert.match(await approval.getAttribute('aria-label'), locale === 'en' ? /approval needed/ : /需要批准/)
      // The short word shows while the strip has room; below that the icon and detail carry it.
      if (await activityHasRoomForStatus(activity)) {
        assert.match(await approval.innerText(), locale === 'en' ? /approval needed/ : /需批准/)
      } else {
        assert.equal(await approval.innerText(), 'Codex')
        assert.ok(await approval.locator('svg').isVisible())
      }

      // The full long name is available from the tag: hover on desktop, tap on a phone.
      const longTag = activity.getByRole('button', { name: new RegExp(`^${longName}`) })
      const detail = page.locator('[data-activity-detail]')
      const composerSelector = '[data-conversation-composer] [contenteditable="true"]'
      // Waits past the hover-close delay and any asynchronous focus restore before reading focus.
      const settledFocus = async () => {
        await detail.waitFor({ state: 'hidden' })
        await page.waitForTimeout(550)
        return page.evaluate(selector => {
          const active = document.activeElement
          if (active === document.querySelector(selector)) return 'composer'
          return active?.hasAttribute('data-activity-chip') ? 'chip' : active?.tagName ?? 'none'
        }, composerSelector)
      }
      if (width >= 1024) {
        // Hover alone never takes focus from the message the person is writing,
        // whether the detail closes by leaving or by Escape.
        for (const close of ['leave', 'escape']) {
          await page.locator(composerSelector).focus()
          await longTag.hover()
          await detail.getByText(longName, { exact: true }).waitFor()
          if (close === 'escape') await page.keyboard.press('Escape')
          await page.mouse.move(0, 0)
          assert.equal(await settledFocus(), 'composer', close)
        }
        // Keyboard opening still returns focus to the tag on Escape.
        await longTag.focus()
        await page.keyboard.press('Enter')
        await detail.getByText(longName, { exact: true }).waitFor()
        await page.keyboard.press('Escape')
        assert.equal(await settledFocus(), 'chip')
        await longTag.hover()
      } else {
        await longTag.tap()
      }
      await detail.getByText(longName, { exact: true }).waitFor()
      const detailBox = await detail.boundingBox()
      assert.ok(detailBox && detailBox.x >= 0 && detailBox.x + detailBox.width <= width + 1)
      await page.screenshot({ path: `${shot}-detail.png`, animations: 'disabled' })
      assert.deepEqual(stopped, [])
      await page.keyboard.press('Escape')
      if (width >= 1024) await page.mouse.move(0, 0)
      await detail.waitFor({ state: 'hidden' })

      // Stop All is confirmed first and cancelling sends nothing.
      await activity.getByRole('button', { name: locale === 'en' ? 'Stop all' : '全部停止' }).click()
      const confirm = page.getByRole('dialog', { name: locale === 'en' ? `Stop all ${runs.length} active runs?` : `停止全部 ${runs.length} 项工作？` })
      await confirm.waitFor()
      await page.screenshot({ path: `${shot}-confirm.png`, animations: 'disabled' })
      await confirm.getByRole('button', { name: locale === 'en' ? 'Cancel' : '取消', exact: true }).click()
      await confirm.waitFor({ state: 'hidden' })
      assert.deepEqual(stopped, [])

      // A tag's own stop affects that Run only; the duplicate-name sibling keeps running.
      if (width >= 1024) {
        await stop('Claude #2').hover()
        await page.getByRole('tooltip').getByText(`${locale === 'en' ? 'Stop' : '停止'} Claude #2`).first().waitFor()
      }
      if (width >= 1024) await stop('Claude #2').click()
      else await stop('Claude #2').tap()
      await page.waitForFunction(count => document.querySelectorAll('[data-activity-list] > li').length === count, runs.length - 1)
      assert.deepEqual(stopped, ['run-claude-2'])
      assert.equal(await tags.count(), runs.length - 1)
      assert.ok(await stop('Claude').isVisible())
      await page.screenshot({ path: `${shot}-after-stop.png`, animations: 'disabled' })

      // The same busy Room in Conversations has Shell launchers above the strip.
      if (width >= 1024) {
        await page.goto(baseUrl + '/agent-work')
        await page.locator('[data-work-row]').first().click()
        await page.locator('html[data-conversation-seam]').waitFor()
        const stopAll = page.locator('[data-work-detail] [data-activity-stop-all]')
        await stopAll.click({ trial: true })
        const strip = await page.locator('[data-work-detail] [data-conversation-activity]').boundingBox()
        const stopBox = await stopAll.boundingBox()
        const rightGap = strip.x + strip.width - stopBox.x - stopBox.width
        assert.ok(rightGap >= 0 && rightGap <= 16, `Stop all inset: ${rightGap}px`)
        const capture = page.locator('[data-floating-launcher=""]')
        const launcher = await capture.boundingBox()
        assert.ok(Math.abs(strip.y - launcher.y - launcher.height - 16) <= 1)
        await capture.click()
        const panel = await page.locator('[data-quick-capture-panel]').boundingBox()
        assert.ok(panel.y >= 0 && panel.y + panel.height < launcher.y)
      }
    } finally { await page.close() }
  }
})

test('Room moves the activity strip, the turn and one shared poll together when a Run is stopped beside its turn', async () => {
  const shots = '/tmp/rainver-stop-beside-turn'
  mkdirSync(shots, { recursive: true })
  const member = { agent_id: 'agent-0', agent_name: 'Assistant', role: 'manager', status: 'active' }
  const request = { ...message, id: 'stop-request', role: 'user', content: 'Review everything', metadata_json: { run_ids: ['stopped-run'] } }
  for (const [locale, theme, width] of [['en', 'light', 1280], ['zh-CN', 'dark', 390]]) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(8_000)
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
        // The turn itself never answers: only the Run says how it goes.
        const fetch = window.fetch.bind(window)
        window.fetch = (url, options) => /\/runs\/stopped-run\/turn/.test(String(url)) ? new Promise(() => {}) : fetch(url, options)
      }, { locale, theme })
      await mockApi(page)
      let status = 'running', reads = []
      await page.route('**/api/v1/**', async route => {
        const path = new URL(route.request().url()).pathname
        if (path.endsWith('/actions/run.stop')) {
          status = 'cancelling'
          return route.fulfill({ json: { status: 'succeeded', data: {} } })
        }
        if (path.endsWith('/mainline-room')) return route.fulfill({ json: { room, viewer_can_write: true } })
        if (path.endsWith('/retrieval')) return route.fulfill({ json: { enabled: false, preferred_domains: [] } })
        if (path.endsWith(`/rooms/${room.id}`)) return route.fulfill({ json: {
          room, viewer_can_write: true, other_member_names: [], agent_count: 1, agent_members: [member], user_members: [],
        } })
        if (path.endsWith('/messages')) return route.fulfill({ json: { ...pageOf([request]), conversation: session, queued: [], active_run_ids: status === 'cancelled' ? [] : ['stopped-run'] } })
        if (path.endsWith('/runs/stopped-run')) {
          reads.push(Date.now())
          return route.fulfill({ json: { id: 'stopped-run', space_id: room.space_id, agent_id: member.agent_id, session_id: session.id,
            owner_user_id: 'user-layout', instructed_by_user_id: 'user-layout', created_at: now, status } })
        }
        return route.fallback()
      })
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      const activity = page.getByRole('status', { name: locale === 'en' ? 'Current activity' : '当前工作状态' })
      const beside = page.getByTestId('conversation-run-controls-stopped-run')
      const stop = beside.getByRole('button', { name: locale === 'en' ? 'Stop' : '停止', exact: true })
      await activity.waitFor()
      const composer = page.locator('[data-conversation-composer] [contenteditable="true"]')
      await composer.click()
      await page.keyboard.type('Half-written thought')
      await stop.click()
      const stopping = locale === 'en' ? /Stopping/ : /正在停止/
      await activity.getByText(stopping).first().waitFor()
      assert.ok(await stop.isDisabled())
      await page.screenshot({ path: `${shots}/${locale}-${theme}-${width}-stopping.png`, animations: 'disabled' })

      // Shown at two places and followed once: one read about every 700 ms.
      reads = []
      await page.waitForTimeout(2_200)
      assert.ok(reads.length >= 2 && reads.length <= 4, `reads while stopping: ${reads.length}`)

      status = 'cancelled'
      await beside.getByText(locale === 'en' ? /^Turn cancelled/ : /已取消/).waitFor()
      await activity.waitFor({ state: 'hidden' })
      assert.equal(await stop.count(), 0)
      assert.equal(await composer.innerText(), 'Half-written thought')
      reads = []
      await page.waitForTimeout(1_500)
      assert.equal(reads.length, 0, 'an ended Run is no longer followed')
      await page.screenshot({ path: `${shots}/${locale}-${theme}-${width}-cancelled.png`, animations: 'disabled' })
    } catch (error) {
      await page.screenshot({ path: `${shots}/failure-${locale}-${width}.png` })
      throw error
    } finally { await page.close() }
  }
})

test('Room activity strip keeps long same-name ordinals, mixed permission scope and the composer reachable on narrow, short screens', async () => {
  const shots = '/tmp/rainver-activity-strip'
  mkdirSync(shots, { recursive: true })
  const longName = 'Comparative literature and long-form evidence review specialist'
  const members = [
    { agent_id: 'agent-long', agent_name: longName, role: 'manager', status: 'active' },
    { agent_id: 'agent-codex', agent_name: 'Codex', role: 'member', status: 'active' },
    { agent_id: 'agent-gemini', agent_name: 'Gemini', role: 'member', status: 'active' },
  ]
  // The viewer asked for both long-named Runs; another member asked Codex (waiting for approval) and Gemini.
  const runs = [
    { id: 'run-long-1', agent_id: 'agent-long', owner: 'user-layout' },
    { id: 'run-long-2', agent_id: 'agent-long', owner: 'user-layout' },
    { id: 'run-codex', agent_id: 'agent-codex', owner: 'user-other', status: 'waiting_for_review' },
    { id: 'run-gemini', agent_id: 'agent-gemini', owner: 'user-other' },
  ]
  const ids = runs.map(item => item.id)
  const request = { ...message, id: 'activity-mixed-request', role: 'user', content: 'Review this chapter together', metadata_json: { run_ids: ids } }
  // About 350px stays visible on a short phone, or above an open soft keyboard (only the visual viewport shrinks).
  for (const [locale, theme, width, layoutHeight, keyboardHeight] of [['en', 'light', 320, 800], ['zh-CN', 'dark', 320, 350], ['en', 'dark', 390, 800, 350]]) {
    const height = keyboardHeight ?? layoutHeight
    const page = await browser.newPage({ viewport: { width, height: layoutHeight }, serviceWorkers: 'block', hasTouch: true })
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      await holdTurnStreams(page, ids, { 'run-codex': { state: 'blocked', blocked_on: 'authorization' } })
      await mockApi(page)
      await page.route('**/api/v1/**/execution-context', route => route.fulfill({ json: {
        summary: { session_id: session.id, state: 'initialized', can_send: true,
          host: { host_id: 'host-layout', host_name: 'Laptop', online: true, managed_workspace_available: true },
          primary: { kind: 'managed', managed_workspace_id: session.id }, attachments: [] },
        available_hosts: [], available_runtime_profiles: [], available_primary_locations: [],
      } }))
      const stopped = []
      await page.route('**/api/v1/**', async route => {
        const path = new URL(route.request().url()).pathname
        if (path.endsWith('/actions/run.stop')) {
          stopped.push(route.request().postDataJSON().run_id)
          return route.fulfill({ json: { status: 'succeeded', data: {} } })
        }
        if (path.endsWith('/mainline-room')) return route.fulfill({ json: { room, viewer_can_write: true } })
        if (path.endsWith('/retrieval')) return route.fulfill({ json: { enabled: false, preferred_domains: [] } })
        if (path.endsWith(`/rooms/${room.id}`)) return route.fulfill({ json: {
          room, viewer_can_write: true, other_member_names: ['Other member'], agent_count: members.length, agent_members: members, user_members: [],
        } })
        if (path.endsWith('/messages')) return route.fulfill({ json: { ...pageOf([request]), conversation: session, queued: [], active_run_ids: ids } })
        const target = runs.find(item => path.endsWith(`/runs/${item.id}`))
        if (target) return route.fulfill({ json: {
          id: target.id, agent_id: target.agent_id, session_id: session.id, created_at: now,
          owner_user_id: target.owner, instructed_by_user_id: target.owner,
          status: stopped.includes(target.id) ? 'cancelled' : target.status ?? 'running',
        } })
        return route.fallback()
      })
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      const en = locale === 'en'
      const activity = page.getByRole('status', { name: en ? 'Current activity' : '当前工作状态' })
      await page.waitForFunction(count => document.querySelectorAll('[data-activity-list] > li').length === count, runs.length)
      const stop = name => activity.getByRole('button', { name: `${en ? 'Stop' : '停止'} ${name}`, exact: true })
      const stopAll = activity.getByRole('button', { name: en ? 'Stop controllable (2)' : '停止可控制项 (2)', exact: true })
      await stopAll.waitFor()
      const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches)
      const editor = page.locator('[data-conversation-composer] [contenteditable="true"]').first()
      await editor.fill('Draft')
      if (keyboardHeight) {
        await page.evaluate(visible => {
          Object.defineProperty(visualViewport, 'height', { configurable: true, value: visible })
          visualViewport.dispatchEvent(new Event('resize'))
        }, keyboardHeight)
      }
      const expectedRows = height < 440 ? 1 : height < 640 ? 2 : 3
      await page.locator(`[data-conversation-activity][data-activity-rows="${expectedRows}"]`).waitFor()

      const layout = await page.locator('[data-conversation-activity]').evaluate(strip => {
        const box = node => {
          const rect = node.getBoundingClientRect()
          return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height }
        }
        const list = strip.querySelector('[data-activity-list]')
        const tags = [...list.children].map(item => {
          const name = item.querySelector('[data-activity-name]')
          const ordinal = item.querySelector('[data-activity-ordinal]')
          const status = item.querySelector('[data-activity-short-status]')
          const stopButton = item.querySelector('[data-activity-stop]')
          return { id: item.dataset.activityRunId, box: box(item), truncated: name.scrollWidth > name.clientWidth + 1, nameWidth: name.clientWidth,
            ordinal: ordinal ? { text: ordinal.textContent, box: box(ordinal) } : null,
            statusShown: Boolean(status && status.getBoundingClientRect().width > 0),
            chip: item.querySelector('[data-activity-chip]').getAttribute('aria-label'),
            stop: stopButton ? box(stopButton) : null }
        })
        const stopAllButton = strip.querySelector('[data-activity-stop-all]')
        const compact = stopAllButton.querySelector('[data-activity-stop-all-compact]')
        return { strip: box(strip), list: box(list), client: list.clientHeight, scroll: list.scrollHeight, rows: Number(strip.dataset.activityRows),
          overflowHint: Boolean(strip.querySelector('[data-activity-list] + [data-activity-overflow]')),
          tags, stopAll: box(stopAllButton), compactShown: Boolean(compact && compact.getBoundingClientRect().width > 0), compactText: compact?.textContent ?? '',
          composer: box(document.querySelector('[data-conversation-composer]')),
          document: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth }
      })
      const json = JSON.stringify(layout)
      assert.ok(layout.document <= layout.viewport + 1, json)
      // Repeated long names keep a visible ordinal beside the truncated name, inside the tag and viewport.
      for (const [index, id] of ['run-long-1', 'run-long-2'].entries()) {
        const tag = layout.tags.find(item => item.id === id)
        assert.equal(tag.ordinal?.text, `#${index + 1}`, json)
        assert.ok(tag.ordinal.box.width > 0 && tag.ordinal.box.right <= tag.box.right + 0.5 && tag.box.right <= width + 0.5, json)
        assert.ok(tag.nameWidth >= 24, json)
        if (width <= 390) assert.ok(tag.truncated, json)
        assert.ok(tag.chip.startsWith(`${longName} #${index + 1} · `), json)
        assert.ok(tag.stop && tag.stop.left >= tag.box.left && tag.stop.right <= tag.box.right + 0.5, json)
        assert.ok(await stop(`${longName} #${index + 1}`).isVisible())
      }
      // Runs another member asked for have no stop of the viewer's; the scope stays named and separate at the right.
      for (const name of ['Codex', 'Gemini']) assert.equal(await stop(name).count(), 0)
      assert.ok(layout.stopAll.right <= width + 0.5 && layout.stopAll.left >= layout.list.right - 0.5, json)
      assert.ok(layout.compactShown && layout.compactText === '2/4', json)
      const codex = layout.tags.find(item => item.id === 'run-codex')
      assert.match(codex.chip, en ? /^Codex · approval needed$/ : /^Codex · 需要批准$/)
      // Below 360px of strip the short word moves to the detail; the attention icon and spoken name remain.
      assert.equal(codex.statusShown, await activityHasRoomForStatus(activity), json)
      if (coarse) {
        for (const tag of layout.tags) {
          assert.equal(tag.box.height, 30, json)
          if (tag.stop) assert.ok(tag.stop.width >= 43.5 && tag.stop.height === tag.box.height, json)
        }
        assert.equal(layout.stopAll.height, 30, json)
      }
      // Normal phones wrap rather than hiding the second row. A keyboard can limit the available space.
      assert.equal(layout.rows, expectedRows, json)
      if (expectedRows > 1) assert.ok(layout.tags[1].box.bottom <= layout.list.bottom + 1, json)
      const rowHeight = layout.tags[0].box.height
      assert.ok(layout.client <= rowHeight * layout.rows + 8 * (layout.rows - 1) + 1, json)
      if (layout.scroll > layout.client + 1) assert.ok(layout.overflowHint, json)
      assert.ok(layout.strip.height <= Math.max(88, height * 0.35) + 1, json)
      assert.ok(layout.strip.bottom <= layout.composer.top + 1, json)
      // Send stays enabled, unobscured and inside the visible area.
      const send = page.getByRole('button', { name: en ? 'Send' : '发送', exact: true })
      await page.waitForFunction(el => {
        const r = el.getBoundingClientRect()
        const top = visualViewport.offsetTop
        return !el.disabled && r.top >= top && r.bottom <= top + visualViewport.height
          && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
      }, await send.elementHandle(), { timeout: 8000 })
      const shot = `${shots}/mixed-${locale}-${theme}-${width}x${height}`
      await page.screenshot({ path: `${shot}.png`, animations: 'disabled' })

      // The detail is named by the full ordinal name, matching the tag and its Stop.
      await activity.getByRole('button', { name: new RegExp(`^${longName} #2 · `) }).tap()
      const detail = page.getByRole('dialog', { name: `${longName} #2` })
      await detail.waitFor()
      const detailBox = await detail.boundingBox()
      assert.ok(detailBox && detailBox.x >= 0 && detailBox.x + detailBox.width <= width + 1)
      await page.screenshot({ path: `${shot}-detail.png`, animations: 'disabled' })
      await page.keyboard.press('Escape')
      await detail.waitFor({ state: 'hidden' })

      // The compact batch action still confirms only the viewer's Runs.
      await stopAll.tap()
      const confirm = page.getByRole('dialog', { name: en ? 'Stop 2 controllable runs?' : '停止 2 项可控制的工作？' })
      await confirm.waitFor()
      await page.screenshot({ path: `${shot}-confirm.png`, animations: 'disabled' })
      await confirm.getByRole('button', { name: en ? 'Cancel' : '取消', exact: true }).click()
      await confirm.waitFor({ state: 'hidden' })
      assert.deepEqual(stopped, [])
      await stop(`${longName} #2`).tap()
      await page.waitForFunction(count => document.querySelectorAll('[data-activity-list] > li').length === count, runs.length - 1)
      assert.deepEqual(stopped, ['run-long-2'])
    } finally { await page.close() }
  }
})

test('File tabs show complete names and leave room for italic overhang', async () => {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 }, serviceWorkers: 'block' })
  try {
    await mockApi(page)
    await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/files`)
    for (const name of ['pnpm-workspace.yaml', 'a-very-long-file-name-that-must-remain-fully-visible-in-the-tab.md']) {
      await page.getByRole('button', { name, exact: true }).click({ button: 'middle' })
      await page.getByRole('tab', { name, exact: true }).waitFor()
    }
    // Return to an italic preview without replacing the fixed files.
    await page.getByRole('button', { name: 'README.md', exact: true }).click()
    await page.getByRole('tab', { name: 'README.md' }).waitFor()
    const layout = await page.getByRole('tablist', { name: 'Open files' }).evaluate(strip => {
      const tabs = [...strip.querySelectorAll('[role="tab"]')].map(tab => {
        const text = tab.querySelector('.note-tab__label > span')
        const range = document.createRange()
        range.selectNodeContents(text)
        const glyph = range.getBoundingClientRect()
        const label = text.getBoundingClientRect()
        const close = tab.parentElement.querySelector('.note-tab__close').getBoundingClientRect()
        const fills = [...tab.parentElement.querySelectorAll('.note-tab__fill')]
        const inside = (x, y) => fills.some(path => path.isPointInFill(new DOMPoint(x, y).matrixTransform(path.getScreenCTM().inverse())))
        return { name: tab.textContent, width: text.clientWidth, scroll: text.scrollWidth,
          overflow: getComputedStyle(text).overflowX, ellipsis: getComputedStyle(text).textOverflow,
          insideOutline: inside(glyph.left + 1, (glyph.top + glyph.bottom) / 2)
            && inside(glyph.right - 1, (glyph.top + glyph.bottom) / 2)
            && inside((close.left + close.right) / 2, (close.top + close.bottom) / 2),
          endPadding: label.right - glyph.right, clearOfClose: close.left - glyph.right }
      })
      return { tabs, width: strip.clientWidth, scroll: strip.scrollWidth,
        viewport: document.documentElement.clientWidth, document: document.documentElement.scrollWidth }
    })
    assert.ok(layout.scroll > layout.width, JSON.stringify(layout))
    assert.ok(layout.document <= layout.viewport + 1, JSON.stringify(layout))
    for (const tab of layout.tabs) {
      assert.ok(tab.scroll <= tab.width + 1, JSON.stringify(tab))
      assert.notEqual(tab.ellipsis, 'ellipsis')
      assert.equal(tab.overflow, 'visible')
      assert.ok(tab.endPadding >= 3, JSON.stringify(tab))
      assert.ok(tab.clearOfClose >= 6, JSON.stringify(tab))
      assert.ok(tab.insideOutline, JSON.stringify(tab))
    }
    await page.getByRole('tab', { name: 'README.md' }).scrollIntoViewIfNeeded()
    await page.screenshot({ path: '/tmp/rainver-file-tab-names.png' })
    await page.evaluate(() => document.documentElement.classList.add('theme-light'))
    await page.getByRole('tab', { name: 'a-very-long-file-name-that-must-remain-fully-visible-in-the-tab.md', exact: true }).click()
    await page.getByRole('tablist', { name: 'Open files' }).screenshot({ path: '/tmp/rainver-file-tab-light.png' })
    const shape = await page.locator('.note-tab--active .note-tab__bg').evaluate(background => {
      const box = background.getBoundingClientRect()
      const [left, middle, right] = [...background.children].map(node => node.getBoundingClientRect())
      const fills = [...background.querySelectorAll('.note-tab__fill')]
      const inside = (x, y) => fills.some(path => path.isPointInFill(new DOMPoint(x, y).matrixTransform(path.getScreenCTM().inverse())))
      return { middleEnd: middle.right, rightStart: right.left, leftEnd: left.right, middleStart: middle.left,
        height: box.height, capHeight: right.height,
        outsideRight: inside(box.right - 2, box.top + box.height / 2),
        outsideLeft: inside(box.left + 2, box.top + box.height / 2) }
    })
    assert.ok(Math.abs(shape.middleEnd - shape.rightStart) < 1, JSON.stringify(shape))
    assert.ok(Math.abs(shape.leftEnd - shape.middleStart) < 1, JSON.stringify(shape))
    assert.equal(shape.capHeight, shape.height)
    assert.equal(shape.outsideRight, false, JSON.stringify(shape))
    assert.equal(shape.outsideLeft, false, JSON.stringify(shape))
  } finally {
    await page.close()
  }
})


test('Message file attachments stay compact below image thumbnails', async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 }, serviceWorkers: 'block' })
  try {
    await mockApi(page)
    const inputs = [
      { kind: 'image', media_id: 'image-layout', filename: 'image.png', media_type: 'image/png', byte_size: 68, sha256: 'a'.repeat(64) },
      { kind: 'input_resource', resource_id: 'resource-layout', source_state: 'saved', display_name: 'pnpm-workspace.yaml',
        relative_path: 'pnpm-workspace.yaml', media_type: 'text/plain', byte_size: 382, sha256: 'b'.repeat(64) },
    ]
    await page.route('**/api/v1/**/messages*', route => route.fulfill({ json: { ...pageOf([
      { ...message, id: 'attachment-message', role: 'user', user_id: 'user-layout', sender_agent_id: null, content: 'Please inspect these attachments.', input_parts: inputs },
    ]), queued: [] } }))
    await page.route('**/api/v1/conversation-inputs/media/image-layout', route => route.fulfill({
      contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0ioAAAAASUVORK5CYII=', 'base64'),
    }))
    await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
    const file = page.getByLabel('Current file pnpm-workspace.yaml', { exact: true })
    const image = page.getByRole('img', { name: 'image.png', exact: true })
    await image.waitFor()
    await file.waitFor()
    for (const width of [380, 1280]) {
      await page.setViewportSize({ width, height: 1000 })
      const imageBounds = await image.boundingBox()
      const fileBounds = await file.boundingBox()
      assert.ok(fileBounds.y >= imageBounds.y + imageBounds.height, JSON.stringify({ imageBounds, fileBounds }))
      assert.ok(fileBounds.height <= 32, JSON.stringify(fileBounds))
      const textSize = await file.evaluate(el => parseFloat(getComputedStyle(el).fontSize))
      assert.ok(textSize <= 14)
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      assert.ok(overflow <= 1)
    }
    await page.screenshot({ path: '/tmp/rainver-message-file-row.png' })
  } finally {
    await page.close()
  }
})

test('mobile navigation and More fit narrow screens and keep all Spaces from a personal page', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 700 }, serviceWorkers: 'block' })
  try {
    await mockApi(page)
    await page.goto(`${baseUrl}/agent-work`)
    const nav = page.getByRole('navigation', { name: 'Primary', exact: true })
    await nav.getByRole('link', { name: 'Projects', exact: true }).waitFor()
    assert.equal(await nav.getByRole('link').count(), 4)
    assert.equal(await nav.getByRole('link', { name: 'Chats' }).getAttribute('href'), '/agent-work')
    assert.equal(await nav.getByRole('link', { name: 'Projects', exact: true }).getAttribute('href'), '/projects')
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 640 })
      await nav.getByRole('button', { name: 'More', exact: true }).click()
      const dialog = page.getByRole('dialog')
      await dialog.waitFor()
      await dialog.evaluate(async element => {
        await Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {})))
      })
      const box = await dialog.boundingBox()
      assert.ok(box.x >= 0 && box.x + box.width <= width, 'More fits horizontally')
      assert.ok(box.y >= 0 && box.y + box.height <= 640, 'More fits vertically')
      await dialog.getByRole('link', { name: 'Evolution', exact: true }).scrollIntoViewIfNeeded()
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
    }
    await nav.getByRole('link', { name: 'Inbox', exact: true }).click()
    assert.equal(new URL(page.url()).pathname, '/activity')
  } finally { await page.close() }
})

test('mobile shell stays in the viewport and Project history scrolls independently', async () => {
  const page = await browser.newPage({ viewport: { width: 393, height: 680 }, isMobile: true, serviceWorkers: 'block' })
  try {
    await mockApi(page)
    await page.route('**/api/v1/**/messages*', route => route.fulfill({ json: {
      ...pageOf(Array.from({ length: 30 }, (_, i) => ({ ...message, id: `scroll-message-${i}`, content: `Message ${i}\n\n${markdown}` }))), queued: [],
    } }))
    await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
    assert.equal(await page.locator('meta[name="apple-mobile-web-app-status-bar-style"]').count(),0,
      'do not opt into deprecated iOS translucent status-bar geometry')
    assert.match(await page.locator('meta[name="viewport"]').getAttribute('content'),/viewport-fit=cover/)
    const log = page.getByRole('log', {name:'Conversation messages',exact:true}).locator('.overscroll-y-contain').first()
    await log.locator('[data-role="agent"]').first().waitFor()
    const nav = page.getByRole('navigation', { name: 'Primary', exact: true })
    await log.scrollIntoViewIfNeeded()
    assert.equal(await nav.isVisible(), false)
    const before = await page.locator('[data-mobile-conversation-header]').boundingBox()
    const result = await log.evaluate(element => {
      const outer = document.querySelector('main.flex-1, main.min-h-0')
      const outerBefore = outer?.scrollTop
      element.scrollTop = 0
      element.scrollTop = 150
      return { height: element.clientHeight, total: element.scrollHeight, scroll: element.scrollTop,
        containment: getComputedStyle(element).overscrollBehaviorY, outerBefore, outerAfter: outer?.scrollTop,
        bodyHeight: document.scrollingElement.scrollHeight, viewport: innerHeight }
    })
    assert.ok(result.total > result.height && result.scroll > 0, 'history owns a working scroll container '+JSON.stringify(result))
    assert.equal(result.containment, 'contain')
    assert.equal(result.outerAfter, result.outerBefore)
    assert.ok(result.bodyHeight <= result.viewport, 'document must not scroll behind the shell')
    await page.setViewportSize({ width: 393, height: 550 })
    const after = await page.locator('[data-mobile-conversation-header]').boundingBox()
    assert.ok(before.bottom === undefined || before.y + before.height <= 680)
    assert.ok(after.y + after.height <= 551, 'navigation follows the dynamic viewport')
  } finally { await page.close() }
})


test('mobile Project chat close remains reachable and the panel can reopen', async () => {
  const page = await browser.newPage({ viewport: { width: 393, height: 680 }, isMobile: true, serviceWorkers: 'block' })
  try {
    await mockApi(page)
    await page.route('**/api/v1/projects/*/overview',route=>route.fulfill({json:{project,brief:null,attention:[{id:'gate-layout',title:'Approve pending work',reason:'A person must decide',href:`/projects/${project.id}/board`,attention_class:'gate'}]}}))
    await page.route('**/api/v1/projects/*/mainline-room',route=>route.fulfill({json:{room,viewer_can_write:false}}))
    await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/files`)
    // Desktop browser emulation does not supply physical notch insets. Exercise
    // the shared layout contract with nonzero top, bottom and landscape insets.
    await page.evaluate(() => {
      for (const [edge, value] of Object.entries({ top: 59, bottom: 34, left: 12, right: 12 })) {
        document.documentElement.style.setProperty(`--app-safe-${edge}`, `${value}px`)
      }
    })
    await page.getByRole('button', { name: 'Open Project chat', exact: true }).click()
    const close = page.getByRole('button', { name: 'Back to Project page', exact: true })
    const box = await close.boundingBox()
    assert.ok(box.width >= 32 && box.height >= 32)
    assert.ok(box.x >= 12 && box.y >= 59 && box.y + box.height <= 646)
    assert.equal((await close.textContent()).trim(), '', 'uses the original icon without a new text button')
    const gate = page.getByTestId('project-chat-sidecar').getByRole('link', {
      name: 'Approve pending work A person must decide', exact: true,
    })
    await gate.waitFor()
    assert.equal(await gate.getAttribute('href'), `/spaces/${room.space_id}/projects/${project.id}/board`)
    assert.ok(await gate.isVisible(),'Project attention remains visible when Shell navigation yields')
    mkdirSync('/tmp/rainver-mobile-conversation',{recursive:true})
    await page.screenshot({animations:'disabled',path:'/tmp/rainver-mobile-conversation/sidecar-attention.png'})
    const transcript=page.getByTestId('project-chat-sidecar').getByRole('log',{name:'Conversation messages',exact:true})
    await transcript.waitFor()
    await transcript.evaluate(el=>{el.dataset.lifetime='sidecar'})
    await page.setViewportSize({width:1280,height:680})
    await page.waitForFunction(()=>!document.documentElement.hasAttribute('data-mobile-conversation'))
    assert.equal(await transcript.getAttribute('data-lifetime'),'sidecar')
    await page.setViewportSize({width:393,height:680})
    await page.waitForFunction(()=>document.documentElement.hasAttribute('data-mobile-conversation'))
    assert.equal(await transcript.getAttribute('data-lifetime'),'sidecar')
    const panelBox = await page.getByTestId('project-chat-sidecar').boundingBox()
    assert.ok(panelBox.y >= 59 && panelBox.y + panelBox.height <= 646)
    assert.ok(panelBox.x >= 12 && panelBox.x + panelBox.width <= 381)
    const headerBox = await page.locator('[data-mobile-conversation-header]').boundingBox()
    assert.ok(headerBox.y >= 59, 'Shell header also clears the status bar')
    await close.click()
    await page.getByTestId('project-chat-sidecar').waitFor({ state: 'hidden' })
    const reopen = page.getByRole('button', { name: 'Open Project chat', exact: true })
    const reopenBox = await reopen.boundingBox()
    assert.equal(await page.getByRole('navigation', { name: 'Primary', exact: true }).count(), 0, 'no bottom bar inside a Project')
    assert.ok(reopenBox.y + reopenBox.height <= 646, 'reopen clears the home indicator')
    const capture = await page.getByRole('button', { name: 'Quick capture', exact: true }).boundingBox()
    assert.ok(capture.y + capture.height <= 646, 'quick capture clears the home indicator')
    await reopen.click()
    await close.waitFor()
  } finally { await page.close() }
})

for (const [label, drawer] of [['phone chat', false], ['phone chat and its conversation drawer', true]]) test(`widening over the ${label} leaves no overlay entry for Back to land on`, async () => {
  const page = await browser.newPage({ viewport: { width: 393, height: 680 }, serviceWorkers: 'block' })
  try {
    await mockApi(page)
    await page.route('**/api/v1/projects/*/mainline-room',route=>route.fulfill({json:{room,viewer_can_write:false}}))
    const params = () => new URL(page.url()).searchParams
    await page.goto(`${baseUrl}/home`)
    await page.getByRole('navigation',{name:'Primary',exact:true}).waitFor()
    // The board leaves the chat room beside it by default; Files, with a sidebar of its own, does not.
    await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/board`)
    await page.getByRole('button',{name:'Open Project chat',exact:true}).click()
    await page.getByTestId('project-chat-sidecar').getByRole('log',{name:'Conversation messages',exact:true}).waitFor()
    assert.equal(params().get('projectChat'),'1')
    if (drawer) {
      await page.getByRole('button',{name:'Conversations and Room details',exact:true}).click()
      await page.getByRole('dialog').waitFor()
      assert.equal(params().get('conversationDrawer'),'1')
    }
    await page.setViewportSize({width:1280,height:680})
    await page.waitForFunction(()=>!/projectChat|conversationDrawer/.test(location.search))
    await page.getByTestId('project-chat-sidecar').waitFor()
    // Back leaves the Project page: no overlay entry is left behind to bounce on or close itself again.
    await page.goBack()
    await page.waitForURL(url=>new URL(url).pathname==='/home')
    // Forward returns to the Project page with the chat beside it, not to a phone overlay.
    await page.goForward()
    await page.waitForFunction(()=>location.pathname.endsWith('/board') && !/projectChat|conversationDrawer/.test(location.search))
    await page.getByTestId('project-chat-sidecar').waitFor()
  } finally { await page.close() }
})

test('a phone chat carried through widen and narrow keeps its drawer, closes, and leaves no overlay entry', async () => {
  const page = await browser.newPage({ viewport: { width: 393, height: 680 }, serviceWorkers: 'block' })
  try {
    await mockApi(page)
    await page.route('**/api/v1/projects/*/overview', route => route.fulfill({ json: {
      project, brief: null, attention: [{ id: 'attention-1', title: 'Review workspace cleanup', href: '/runs/run-layout',
        attention_class: 'gate', area_kind: 'workspaces', source_type: 'run', source_id: 'run-layout', severity: 'normal' }],
    } }))
    await page.route('**/api/v1/projects/*/mainline-room',route=>route.fulfill({json:{room,viewer_can_write:false}}))
    const params = () => new URL(page.url()).searchParams
    const sidecar = page.getByTestId('project-chat-sidecar')
    const close = page.getByRole('button', { name: 'Back to Project page', exact: true })
    await page.goto(`${baseUrl}/home`)
    await page.getByRole('navigation',{name:'Primary',exact:true}).waitFor()
    await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/files`)
    await page.getByRole('button',{name:'Open Project chat',exact:true}).click()
    await sidecar.getByRole('log',{name:'Conversation messages',exact:true}).waitFor()
    // The phone chat covers the Project header, so it carries the pending items; beside the page it leaves them to the header.
    await sidecar.getByText('Review workspace cleanup', { exact: true }).waitFor()
    await page.setViewportSize({width:1280,height:680})
    await page.waitForFunction(()=>!/projectChat/.test(location.search))
    await sidecar.getByText('Review workspace cleanup', { exact: true }).waitFor({ state: 'detached' })
    await page.setViewportSize({width:393,height:680})
    await page.waitForFunction(()=>document.documentElement.hasAttribute('data-mobile-conversation'))
    await close.waitFor()
    // Second layer over the carried chat, then widen again: the drawer's entry goes too.
    await page.getByRole('button',{name:'Conversations and Room details',exact:true}).click()
    await page.getByRole('dialog').waitFor()
    assert.equal(params().get('conversationDrawer'),'1')
    await page.setViewportSize({width:1280,height:680})
    await page.waitForFunction(()=>!/projectChat|conversationDrawer/.test(location.search))
    await sidecar.waitFor()
    // Narrowed on the page it was opened on, the chat is still open and closes in place.
    await page.setViewportSize({width:393,height:680})
    await page.waitForFunction(()=>document.documentElement.hasAttribute('data-mobile-conversation'))
    await close.click()
    await sidecar.waitFor({ state: 'hidden' })
    assert.ok(!/projectChat|conversationDrawer/.test(new URL(page.url()).search))
    // Back leaves the Project page and Forward returns to it; neither lands on an overlay entry.
    await page.goBack()
    await page.waitForURL(url=>new URL(url).pathname==='/home')
    await page.goForward()
    await page.waitForFunction(()=>location.pathname.endsWith('/files') && !/projectChat|conversationDrawer/.test(location.search))
    await page.getByRole('button',{name:'Open Project chat',exact:true}).waitFor()
  } finally { await page.close() }
})

test('Settings verifies the running build and exposes opt-in mobile layout diagnostics', async () => {
  const page = await browser.newPage({ viewport: { width: 393, height: 680 }, isMobile: true, serviceWorkers: 'block' })
  try {
    await mockApi(page)
    await page.goto(`${baseUrl}/settings`)
    const check = page.getByRole('button', { name: 'Check for updates', exact: true })
    await check.click()
    await page.getByText('This page matches the build currently served by this address.', { exact: true }).waitFor()
    await page.getByText('Layout diagnostics', { exact: true }).click()
    await page.getByRole('button', { name: 'Collect diagnostics (select text to copy)', exact: true }).click()
    const diagnostic = JSON.parse(await page.getByRole('textbox', { name: 'Layout diagnostics', exact: true }).inputValue())
    const served = await (await page.request.get(`${baseUrl}/version.json`)).json()
    assert.equal(diagnostic.build, served.id)
    assert.equal(diagnostic.window.width, 393)
    assert.ok(diagnostic.shell.rect.height > 0)
    assert.equal(diagnostic.meta.statusBarStyle.length, 0)
    assert.deepEqual(diagnostic.meta.buildInputs, [served.inputsHash])
    assert.ok(diagnostic.viewportUnits['100dvh'].rect.height > 0)
    assert.equal(typeof diagnostic.standalone.displayMode, 'boolean')
    assert.equal('url' in diagnostic, false)
    assert.equal('user' in diagnostic, false)
  } finally { await page.close() }
})

test('The Project header and tabs stay put while a page scrolls, and the file separators use theme borders', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 800 }, serviceWorkers: 'block' })
  try {
    await mockApi(page)
    await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/files`)
    const tabs = page.locator('[data-project-tabs]')
    const content = page.locator('[data-project-area-content]')
    await tabs.waitFor()
    await page.getByRole('button', { name: 'first.txt', exact: true }).waitFor()
    const themeBorder = await tabs.evaluate(element => getComputedStyle(element).borderBottomColor)
    assert.equal(await content.locator('.border-r').first().evaluate(element => getComputedStyle(element).borderRightColor), themeBorder)
    // Files keeps its own scroll; the overview scrolls as a page under the same tabs.
    await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}`)
    await content.getByRole('heading', { level: 1 }).waitFor()
    await page.evaluate(() => {
      const extra = document.createElement('div'); extra.style.height = '2400px'
      document.querySelector('[data-project-area-content]').append(extra)
    })
    const before = await tabs.boundingBox(), contentBox = await content.boundingBox()
    await page.mouse.move(contentBox.x + 30, contentBox.y + 30)
    await page.mouse.wheel(0, 400)
    await page.waitForFunction(() => document.querySelector('[data-project-area-content]').scrollTop > 0)
    assert.equal((await tabs.boundingBox()).y, before.y)
    assert.equal(await page.locator('.app-safe-shell > div > main').evaluate(element => element.scrollTop), 0)
  } finally { await page.close() }
})

test('Board borders enclose long card lists without moving Project navigation', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 800 }, serviceWorkers: 'block' })
  try {
    await mockApi(page)
    await page.route('**/api/v1/projects/*/board', route => route.fulfill({ json: {
      project: { id: project.id, name: project.name }, viewer_can_write: false, viewer_user_id: 'user-layout', filters: { all: 20, mine: 0, agent_held: 0, needs_me: 0 },
      columns_revision: 'layout-fixture',
      columns: [{ key: 'ready', board_id: null, status_key: 'ready', label: 'Ready', wip_limit: null, count: 20 }],
      cards: Array.from({ length: 20 }, (_, index) => ({ id: `board-long-${index}`, title: `Long Board card ${index}`, status: 'ready', column_key: 'ready', priority: 'normal', risk_level: 'low', due_at: null,
        updated_at: now, responsible: { kind: null, id: null, display_name: null }, active_run_count: 0, latest_run_status: null, evaluation_recommendation: null, blocked_reason: null, completion: { ok: true, missing: [] } })),
    } }))
    await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/board`)
    const last = page.getByTestId('board-card-board-long-19')
    await last.waitFor({ state: 'attached' })
    // The Board fills the Area height; each lane scrolls its own card list inside its border.
    const laneLocator = page.getByTestId('board-column-ready')
    const lane = await laneLocator.boundingBox()
    assert.ok(lane.y + lane.height <= 800 + 1, 'the lane stays within the viewport')
    const list = await last.evaluate(card => {
      let node = card.parentElement
      while (node && !['auto', 'scroll'].includes(getComputedStyle(node).overflowY)) node = node.parentElement
      if (!node) return null
      node.dataset.layoutLaneList = 'true'
      return { scrolls: node.scrollHeight > node.clientHeight + 1, insideLane: node.closest('[data-board-lane]') !== null }
    })
    assert.deepEqual(list, { scrolls: true, insideLane: true }, 'a long card list scrolls inside its lane')
    const listBox = await page.locator('[data-layout-lane-list]').boundingBox()
    assert.ok(listBox.y >= lane.y && listBox.y + listBox.height <= lane.y + lane.height + 1, 'column border encloses the card list')
    const sidebar = page.locator('[data-project-navigation]')
    const top = (await sidebar.boundingBox()).y
    await last.scrollIntoViewIfNeeded()
    const lastBox = await last.boundingBox()
    assert.ok(lastBox.y >= lane.y && lastBox.y + lastBox.height <= lane.y + lane.height + 1, 'column border encloses the last card')
    assert.ok(await page.locator('[data-layout-lane-list]').evaluate(element => element.scrollTop > 0))
    assert.equal((await sidebar.boundingBox()).y, top)
    assert.deepEqual(await laneLocator.boundingBox(), lane, 'scrolling cards does not move the lane')
  } finally { await page.close() }
})

test('Execution context has no empty notice gap and aggregates expired Agents', async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
  let expired = 0
  try {
    await mockApi(page)
    await page.route('**/api/v1/sessions/*/execution-context', route => route.fulfill({ json: {
      summary: { session_id: session.id, state: 'initialized', host: null, runtime: null,
        runtimes: Array.from({ length: expired }, (_, index) => ({ agent_id: `expired-${index}`, runtime_profile_id: `profile-${index}`, runtime_key: 'claude_code', runtime_installation: 'own', last_run_ended_at: '2020-01-01T00:00:00Z', prompt_cache_ttl_seconds: 3600 })),
        primary: null, attachments: [], dispatch_locked: false, queue_paused_at: null, can_send: true, blocked_reason: null },
      available_hosts: [], available_runtime_profiles: [], available_primary_locations: [],
    } }))
    const path = `${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`
    await page.goto(path)
    const button=page.getByRole('button',{name:/Conversation settings ·/})
    await button.waitFor()
    assert.ok((await button.boundingBox()).height<44)
    expired = 4
    await page.reload()
    await button.click()
    await page.getByRole('tab',{name:'Runtime environment'}).click()
    const panel=page.getByRole('dialog')
    await panel.getByText('Agent session diagnostics and recovery',{exact:true}).click()
    await panel.getByText('Prompt cache estimated expired (4)', { exact: true }).waitFor()
    assert.equal(await panel.getByRole('button', { name: /New session for/ }).count(), 4)
  } finally { await page.close() }
})

test('Reply files open Files & Code and text and images preview in a closable dialog on desktop and phone', async () => {
  for (const width of [390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    const png = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 2400; canvas.height = 1600
      const context = canvas.getContext('2d')
      context.fillStyle = '#e2e8f0'; context.fillRect(0, 0, 2400, 1600)
      context.fillStyle = '#0f172a'; context.font = '72px sans-serif'; context.fillText('Large preview fixture', 80, 140)
      return canvas.toDataURL('image/png').split(',')[1]
    })
    const fileName = 'catalog/agent_roles/phd_application.assistant/role.yaml'
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    try {
      await mockApi(page)
      await page.route('**/api/v1/**', async route => {
        const url = new URL(route.request().url())
        if (url.pathname.endsWith('/messages')) return route.fulfill({ json: { ...pageOf([{ ...message, run_id: 'run-preview', metadata_json: { delegated_run_ids: ['child-preview'] }, content: '[Open report](/home/person/project/README.md)\n\n![Show image](/__run_output__/preview.png)\n\n[Show text](/__run_output__/role.yaml)\n\n[Expired preview](/tmp/missing.png)' }]), queued: [] } })
        if (url.pathname.endsWith('/runs/run-preview/file-preview')) {
          const path = url.searchParams.get('path')
          if (path === '/__run_output__/role.yaml') return route.fulfill({ json: {
            kind: 'text', name: fileName, content: 'key: phd_application.assistant\n'.repeat(180),
          } })
          if (path === '/tmp/missing.png') return route.fulfill({ status: 404, json: { detail: 'Preview expired' } })
          return route.fulfill({ json: path === '/__run_output__/preview.png'
            ? { kind: 'image', name: 'preview.png', mime_type: 'image/png', content_base64: png }
            : { kind: 'workspace', project_id: project.id, folder_id: folder.id, path: 'README.md' } })
        }
        return route.fallback()
      })
      const source = `${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`
      await page.goto(source)
      await page.getByRole('button', { name: 'Show image', exact: true }).click()
      const dialog = page.getByRole('dialog')
      const image = dialog.getByRole('img', { name: 'preview.png' })
      await image.waitFor()
      await page.waitForFunction(() => { const image = document.querySelector('[role="dialog"] img'); return image?.complete && image.naturalWidth > 0 })
      await dialog.evaluate(el => Promise.allSettled(el.getAnimations().map(animation => animation.finished)))
      const bounds = await image.boundingBox()
      assert.ok(bounds.width <= width && bounds.height <= 900 * 0.8, 'Large images stay inside the viewport')
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1))
      assert.equal(new URL(page.url()).pathname, `/spaces/${room.space_id}/projects/${project.id}/rooms`)
      await page.screenshot({ path: `/tmp/rainver-preview-dialog-${width}.png` })
      const imageViewport = dialog.getByRole('group', { name: /^Image preview\./ })
      const centerX = bounds.x + bounds.width / 2
      const centerY = bounds.y + bounds.height / 2
      await page.mouse.move(centerX, centerY)
      await page.mouse.wheel(0, -380)
      await page.waitForFunction(({ width, height }) => {
        const picture = document.querySelector('[role="dialog"] img')?.getBoundingClientRect()
        return picture?.width > width * 1.5 && picture.height > height * 1.5
      }, bounds)
      const zoomed = await image.boundingBox()
      await page.mouse.down()
      await page.mouse.move(centerX + 45, centerY + 20, { steps: 4 })
      await page.mouse.up()
      assert.ok((await image.boundingBox()).x > zoomed.x + 35, 'Dragging moves the zoomed image')
      await dialog.screenshot({ path: `/tmp/rainver-image-preview-zoom-${width}.png`, animations: 'disabled' })
      await page.mouse.wheel(0, 580)
      await page.waitForFunction(width => Math.abs(document.querySelector('[role="dialog"] img').getBoundingClientRect().width - width) < 1, bounds.width)
      await imageViewport.press('+')
      assert.ok((await image.boundingBox()).width > bounds.width)
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
      await page.getByRole('button', { name: 'Show image', exact: true }).click()
      await page.waitForFunction(width => Math.abs(document.querySelector('[role="dialog"] img')?.getBoundingClientRect().width - width) < 1, bounds.width)
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
      await page.getByRole('link', { name: 'Show text', exact: true }).click()
      const title = dialog.getByRole('heading', { name: fileName, exact: true })
      const textBody = dialog.locator('pre')
      await title.waitFor()
      await dialog.evaluate(el => Promise.allSettled(el.getAnimations().map(animation => animation.finished)))
      const titleBox = await title.boundingBox()
      const bodyBox = await textBody.boundingBox()
      assert.ok(titleBox.height >= (await title.evaluate(el => parseFloat(getComputedStyle(el).lineHeight))) - 0.5 && titleBox.y + titleBox.height < bodyBox.y, JSON.stringify({ titleBox, bodyBox }))
      assert.ok(await textBody.evaluate(el => el.scrollHeight > el.clientHeight && el.clientHeight > 0))
      await textBody.evaluate(el => { el.scrollTop = 300 })
      assert.ok(await textBody.evaluate(el => el.scrollTop > 0))
      assert.deepEqual(await title.boundingBox(), titleBox, 'Scrolling the body leaves the title in place')
      await dialog.screenshot({ path: `/tmp/rainver-text-preview-title-${width}.png`, animations: 'disabled' })
      await dialog.getByRole('button', { name: 'Close', exact: true }).click()
      await page.getByRole('link', { name: 'Expired preview', exact: true }).click()
      await page.getByRole('alert').filter({ hasText: 'unavailable' }).waitFor()
      await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click()
      await page.getByRole('link', { name: 'Open report', exact: true }).click()
      await page.waitForURL(url => url.pathname.endsWith('/files') && url.searchParams.get('path') === 'README.md')
      await page.locator('.cm-editor').waitFor()
      assert.equal(new URL(page.url()).searchParams.get('folder'), folder.id)
      assert.equal(errors.length, 0, errors.join('\n'))
    } finally { await page.close() }
  }
})


test('Agent Work presents the whole work and never its separate executions across themes, languages and phone widths', async () => {
  for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 960 }, serviceWorkers: 'block' })
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      await mockApi(page)
      const currentId = '55555555-5555-4555-8555-555555555555'
      const olderId = '66666666-6666-4666-8666-666666666666'
      const selected = work({ title: '阅读结果 · Reading result', space_id: room.space_id, project_id: null,
        identity: { kind: 'run', source_id: currentId },
        runs: [workRun({ run_id: currentId, agent_name: 'Reading assistant', started_at: now, ended_at: now }), workRun({ run_id: olderId, agent_name: 'Reading assistant' })],
        visible_run_count: 2, unread: false, read_states: [] })
      await page.route('**/api/v1/**', async route => {
        const path = new URL(route.request().url()).pathname.replace('/api/v1', '')
        if (path === '/me/agent-attention/item') return route.fulfill({ json: selected })
        if (path === '/me/agent-attention') return route.fulfill({ json: workPage([selected]) })
        if (path === '/me/agent-attention/snapshot') return route.fulfill({ json: { type: 'attention.snapshot', seq: 1, version: 'result', unread_count: 0, page: workPage([selected]), notices: [] } })
        if (path.startsWith('/runs/')) {
          const id = path.split('/')[2]
          if (path.endsWith('/turn')) return route.fulfill({ json: turn({ run_id: id, parts: [{ type: 'text', index: 0, text: id === currentId ? '本次结果已经可以阅读。The result is ready to read.' : 'Earlier result' }] }) })
          if (path.endsWith('/authorization-requests')) return route.fulfill({ json: [] })
          if (path === `/runs/${id}`) return route.fulfill({ json: run({ id, space_id: room.space_id }) })
        }
        return route.fallback()
      })
      await page.goto(baseUrl + '/agent-work')
      await page.locator('[data-work-row]').first().click()
      await page.getByText('本次结果已经可以阅读。The result is ready to read.').waitFor()
      // The whole work: its latest result only, with no list of executions, identifiers or a page of one execution.
      assert.equal(await page.getByText('Earlier result', { exact: true }).count(), 0)
      const shown = await page.locator('body').innerText()
      assert.doesNotMatch(shown, /[0-9a-f]{8}-[0-9a-f]{4}|55555555|66666666|\bRuns?\b|Execution \d|第 \d 次执行|执行记录/)
      assert.equal(await page.locator('a[href*="/runs/"]').count(), 0)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      await page.screenshot({ path: `/tmp/rainver-work-result-${locale}-${theme}-${width}.png` })
    } finally { await page.close() }
  }
})

test('Current turn offers a saved output only once its own launch delivered it, without hiding the reply', async () => {
  for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 960 }, serviceWorkers: 'block' })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      await mockApi(page)
      const runId = '77777777-7777-4777-8777-777777777777'
      const refA = 'a'.repeat(32)
      const refB = 'b'.repeat(32)
      const previews = []
      const selected = work({ title: 'Output links', space_id: room.space_id, project_id: null,
        identity: { kind: 'run', source_id: runId },
        runs: [workRun({ run_id: runId, agent_name: 'Coordinator', started_at: now, ended_at: now })],
        visible_run_count: 1, unread: false, read_states: [] })
      await page.route('**/api/v1/**', async route => {
        const url = new URL(route.request().url())
        const path = url.pathname.replace('/api/v1', '')
        if (path === '/me/agent-attention/item') return route.fulfill({ json: selected })
        if (path === '/me/agent-attention') return route.fulfill({ json: workPage([selected]) })
        if (path === '/me/agent-attention/snapshot') return route.fulfill({ json: { type: 'attention.snapshot', seq: 1, version: 'outputs', unread_count: 0, page: workPage([selected]), notices: [] } })
        if (path === `/runs/${runId}/file-preview`) {
          previews.push({ path: url.searchParams.get('path'), ref: url.searchParams.get('output_ref') })
          return route.fulfill({ json: { kind: 'text', name: 'summary.md', content: 'From the first launch' } })
        }
        if (path === `/runs/${runId}/turn`) return route.fulfill({ json: turn({ run_id: runId, parts: [
          { type: 'text', index: 0, text: 'Before the wait: [Summary](/__run_output__/summary.md).', output_ref: refA },
          { type: 'text', index: 1, text: 'After resuming: [New summary](/__run_output__/summary.md) and ![Chart](/__run_output__/chart.png). The reply continues here.', output_ref: refB },
        ], outputs: [{ ref: refA, state: 'delivered', files: ['summary.md'] }, { ref: refB, state: 'pending', files: [] }] }) })
        if (path === `/runs/${runId}/authorization-requests`) return route.fulfill({ json: [] })
        if (path === `/runs/${runId}`) return route.fulfill({ json: run({ id: runId, space_id: room.space_id }) })
        return route.fallback()
      })
      await page.goto(baseUrl + '/agent-work')
      await page.locator('[data-work-row]').first().click()
      await page.getByText(/The reply continues here\./).waitFor()
      const pending = locale === 'en' ? '· not uploaded yet' : '· 尚未上传'
      assert.equal(await page.getByText(pending, { exact: true }).count(), 2, 'Both links of the pending launch say why')
      assert.equal(await page.getByRole('link', { name: 'New summary', exact: true }).count(), 0)
      assert.equal(await page.getByRole('button', { name: 'Chart', exact: true }).count(), 0)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
      // The first launch's text is folded with the finished turn's work.
      await page.locator('[data-conversation-disclosure]').first().click()
      await page.getByRole('link', { name: 'Summary', exact: true }).waitFor()
      await page.screenshot({ path: `/tmp/rainver-output-links-${locale}-${theme}-${width}.png` })
      await page.getByRole('link', { name: 'Summary', exact: true }).click()
      await page.getByRole('dialog').getByText('From the first launch').waitFor()
      assert.deepEqual(previews, [{ path: '/__run_output__/summary.md', ref: refA }])
      await page.getByRole('dialog').getByRole('button', { name: locale === 'en' ? 'Close' : /Close|关闭/ }).first().click()
      assert.equal(errors.length, 0, errors.join('\n'))
    } finally { await page.close() }
  }
})

test('Agent Work gives phone lists and conversations their height and keeps desktop compact', async () => {
  const shots = process.env.LAYOUT_SCREENSHOT_DIR ?? '/tmp'
  const writer = { room, viewer_can_write: true, other_member_names: [], agent_count: 1, agent_members: [{ agent_id: 'agent-layout', agent_name: 'Layout manager', role: 'manager' }], user_members: [] }
  const waiting = work({ title: 'Waiting on a long dependency chain', work_key: 'waiting-key', group: 'waiting', identity: { kind: 'run', source_id: 'run-waiting' }, unread: false, read_states: [],
    project_name: project.name, visible_run_count: 2, runs: [
      workRun({ agent_id: 'codex', agent_name: 'Codex', status: 'running' }),
      workRun({ run_id: 'run-waiting', agent_id: 'claude', agent_name: 'Claude', status: 'waiting_for_dependency' }),
    ] })
  const counts = { needs_you: 0, recently_finished: 1, working: 0, waiting: 1, idle: 0 }
  for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' })
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      await mockApi(page)
      await page.route('**/api/v1/**', route => {
        const path = new URL(route.request().url()).pathname.replace('/api/v1', '')
        if (path === `/rooms/${room.id}`) return route.fulfill({ json: writer })
        if (path === '/me/agent-attention') return route.fulfill({ json: workPage([item, waiting], { counts }) })
        if (path === '/me/agent-attention/snapshot') return route.fulfill({ json: { type: 'attention.snapshot', seq: 1, version: 'layout', unread_count: 0, page: workPage([item, waiting], { counts }), notices: [] } })
        return route.fallback()
      })
      await page.goto(baseUrl + '/agent-work')
      const rows = page.locator('[data-work-row]')
      await rows.first().waitFor()
      assert.ok((await rows.first().innerText()).includes(project.name))
      const en = locale === 'en'
      const waitRow = rows.filter({ hasText: waiting.title })
      assert.ok(await waitRow.getByText(en ? 'Running: Codex' : '运行中：Codex', { exact: true }).isVisible())
      // The strongest thing said once: who runs, not also who waits for them.
      assert.equal(await waitRow.getByText(en ? 'Waiting: Claude' : '等待中：Claude', { exact: true }).count(), 0)
      assert.equal(await waitRow.getByRole('status').count(), 1)
      await waitRow.getByRole('status', { name: en ? 'Conversation running' : '对话运行中' }).waitFor()
      // Phone list: compact toolbar, filters and notification settings collapsed, groups with work first.
      const filters = page.getByRole('button', { name: en ? /Filters/ : /筛选/ })
      assert.equal(await filters.getAttribute('aria-expanded'), 'false')
      assert.equal(await page.getByRole('button', { name: en ? 'Notifications' : '通知设置' }).getAttribute('aria-expanded'), 'false')
      const list = await page.evaluate(() => ({
        firstRow: document.querySelector('[data-work-row]').getBoundingClientRect().top,
        groups: [...document.querySelectorAll('[role="region"] section')].map(section => section.getAttribute('aria-label')),
        overflow: document.documentElement.scrollWidth - innerWidth,
      }))
      const notifications = page.getByRole('button', { name: en ? 'Notifications' : '通知设置' })
      await notifications.click()
      const notificationMenu = page.getByRole('dialog', { name: en ? 'Notifications' : '通知设置' })
      await notificationMenu.waitFor()
      assert.equal(await notificationMenu.getByRole('checkbox').count(), 2)
      const menuBox = await notificationMenu.boundingBox()
      assert.ok(menuBox.x >= 0 && menuBox.x + menuBox.width <= 390)
      assert.equal(await rows.first().evaluate(el => el.getBoundingClientRect().top), list.firstRow)
      await notificationMenu.screenshot({ path: `/tmp/rainver-notifications-${locale}-${theme}.png`, animations: 'disabled' })
      await page.keyboard.press('Escape')
      await notificationMenu.waitFor({ state: 'hidden' })
      // The bottom tab bar is found by its localized name and is visible on the list, so its absence below is meaningful.
      const tabBar = page.getByRole('navigation', { name: en ? 'Primary' : '主导航', exact: true })
      assert.equal(await tabBar.count(), 1)
      assert.ok(await tabBar.isVisible())
      assert.ok(list.firstRow < 260, JSON.stringify(list))
      assert.equal(list.groups.length, 2, JSON.stringify(list))
      const headers = page.locator('[role="region"] section > h2')
      assert.deepEqual(await headers.evaluateAll(nodes => nodes.map(node => getComputedStyle(node).position)), ['static', 'static'])
      assert.ok(list.overflow <= 1, JSON.stringify(list))
      await page.screenshot({ path: `${shots}/rainver-agent-work-phone-list-${locale}-${theme}.png` })
      await filters.click()
      await page.getByRole('group', { name: en ? 'Filters' : '筛选' }).waitFor()
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
      await page.screenshot({ path: `${shots}/rainver-agent-work-phone-filters-${locale}-${theme}.png` })

      // Phone conversation: Shell chrome yields; transcript and composer get the height.
      await rows.first().click()
      await page.locator('[data-role="agent"] li').first().waitFor()
      const chat = await page.evaluate(navName => {
        const header = document.querySelector('aside [data-mobile-conversation-header]').getBoundingClientRect()
        const log = document.querySelector('aside [role="log"]').getBoundingClientRect()
        const composer = document.querySelector('aside [data-conversation-composer]')?.getBoundingClientRect()
        const nav = document.querySelector(`nav[aria-label="${navName}"]`)
        return { mode: document.documentElement.hasAttribute('data-mobile-conversation'), header: header.height, logTop: log.top, log: log.height,
          composerBottom: composer?.bottom ?? null, navVisible: Boolean(nav && nav.getClientRects().length), height: innerHeight, overflow: document.documentElement.scrollWidth - innerWidth }
      }, en ? 'Primary' : '主导航')
      assert.ok(chat.mode && !chat.navVisible, JSON.stringify(chat))
      assert.ok(chat.header <= 64 && chat.logTop < 170, JSON.stringify(chat))
      assert.ok(chat.log >= chat.height * 0.4, JSON.stringify(chat))
      assert.ok(chat.composerBottom !== null && chat.composerBottom <= chat.height + 1, JSON.stringify(chat))
      assert.ok(chat.overflow <= 1, JSON.stringify(chat))
      await page.screenshot({ path: `${shots}/rainver-agent-work-phone-chat-${locale}-${theme}.png` })
      await page.getByRole('button', { name: en ? 'More actions' : '更多操作' }).click()
      const menu = page.getByRole('menu')
      await menu.getByRole('menuitem', { name: en ? 'Open full conversation' : '打开完整会话' }).waitFor()
      await menu.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {}))))
      await page.screenshot({ path: `${shots}/rainver-agent-work-phone-menu-${locale}-${theme}.png` })
      await page.keyboard.press('Escape')
      await page.getByRole('button', { name: en ? 'Back to list' : '返回列表' }).click()
      await rows.first().waitFor()
      assert.equal(await page.evaluate(() => document.documentElement.hasAttribute('data-mobile-conversation')), false)

    } finally { await page.close() }
    // Desktop (mouse, no touch): two columns, filters at the list, notification settings collapsed, one refresh entry.
    const desktop = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' })
    try {
      const page = desktop
      const en = locale === 'en'
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      await mockApi(page)
      await page.route('**/api/v1/**', route => {
        const path = new URL(route.request().url()).pathname.replace('/api/v1', '')
        if (path === `/rooms/${room.id}`) return route.fulfill({ json: writer })
        if (path === '/me/agent-attention') return route.fulfill({ json: workPage([item, waiting], { counts }) })
        return route.fallback()
      })
      await page.goto(baseUrl + '/agent-work')
      const rows = page.locator('[data-work-row]')
      await rows.first().click()
      assert.equal(await page.locator('[role="region"] section > h2').first().evaluate(node => getComputedStyle(node).position), 'sticky')
      await page.locator('[data-role="agent"] li').first().waitFor()
      const desk = await page.evaluate(() => {
        const list = document.querySelector('[data-work-row]').closest('[role="region"]').getBoundingClientRect()
        const detail = document.querySelector('aside').getBoundingClientRect()
        const log = document.querySelector('aside [role="log"]').getBoundingClientRect()
        return { side: list.right <= detail.left, logTop: log.top - detail.top, detail: detail.height, log: log.height }
      })
      assert.ok(desk.side, JSON.stringify(desk))
      assert.equal(await page.getByRole('button', { name: en ? /Filters/ : /筛选/ }).getAttribute('aria-expanded'), 'false')
      assert.ok(desk.logTop < 110 && desk.log >= desk.detail * 0.6, JSON.stringify(desk))
      assert.equal(await page.getByRole('button', { name: en ? 'Notifications' : '通知设置' }).getAttribute('aria-expanded'), 'false')
      assert.ok(await page.getByRole('link', { name: en ? 'Open full conversation' : '打开完整会话' }).isVisible())
      assert.equal(await page.getByRole('button', { name: en ? /Refresh/ : /刷新/ }).count(), 1)
      await page.screenshot({ path: `${shots}/rainver-agent-work-desktop-${locale}-${theme}.png` })
      await page.reload()
      await page.locator('[data-role="agent"] li').first().waitFor()
      assert.equal(await page.getByRole('button', { name: en ? /Filters/ : /筛选/ }).getAttribute('aria-expanded'), 'false')
    } finally { await page.close() }
  }
})

test('Conversation launchers find the message line when Spaces load late, fail, and load again', async () => {
  const shots = process.env.LAYOUT_SCREENSHOT_DIR ?? '/tmp'
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' })
  // Each Spaces read waits for the test, so the page always renders without its detail first.
  const reads = []
  const nextRead = async () => {
    const deadline = Date.now() + 10_000
    while (!reads.length) {
      assert.ok(Date.now() < deadline, 'Spaces were not requested')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return reads.shift()
  }
  const open = async shot => {
    const row = page.locator('[data-work-row]').first()
    const detail = page.locator('aside[data-work-detail]')
    await row.waitFor()
    if (!await detail.count()) await row.click()
    await detail.locator('[data-conversation-input]').waitFor()
    await page.waitForFunction(() => {
      const line = document.querySelector('aside [data-conversation-transcript]').getBoundingClientRect().bottom
      const launchers = [...document.querySelectorAll('[data-floating-launcher]')].map(node => node.getBoundingClientRect())
      return launchers.length === 2 && launchers.every(box => Math.abs(line - box.bottom - 16) <= 1)
    }, undefined, { timeout: 5_000 })
    await page.screenshot({ path: `${shots}/rainver-agent-work-late-spaces-${shot}.png` })
  }
  try {
    await page.addInitScript(() => localStorage.setItem('rainver:locale', 'en'))
    await mockApi(page)
    await page.route(`**/api/v1/rooms/${room.id}`, route => route.fulfill({ json: { room, viewer_can_write: true, other_member_names: [], agent_count: 1,
      agent_members: [{ agent_id: 'agent-layout', agent_name: 'Layout manager', role: 'manager' }], user_members: [] } }))
    await page.route('**/api/v1/me/spaces', route => new Promise(resolve => {
      reads.push(failed => resolve(failed ? route.fulfill({ status: 503, json: { detail: 'Unavailable' } }) : route.fallback()))
    }))

    // Slow first read.
    await page.goto(baseUrl + '/agent-work')
    let answer = await nextRead()
    await page.locator('main [role="status"]').first().waitFor()
    assert.equal(await page.locator('aside[aria-label]').count(), 0)
    answer()
    await open('slow')

    // They step back only while someone writes in the conversation.
    const launchers = opacity => page.waitForFunction(opacity => [...document.querySelectorAll('[data-floating-launcher]')]
      .every(launcher => getComputedStyle(launcher).opacity === opacity), opacity, { timeout: 5_000 })
    const field = page.locator('[data-work-detail] [data-conversation-input]').locator('textarea, [contenteditable="true"]').first()
    await field.click()
    await launchers('0.7')
    await field.blur()
    await launchers('1')
    await field.click()
    await launchers('0.7')

    // Failed first read, then Retry.
    await page.reload()
    answer = await nextRead()
    answer(true)
    const retry = page.getByRole('alert').getByRole('button', { name: 'Retry' })
    await retry.waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.hasAttribute('data-conversation-seam')), false)
    await retry.click()
    answer = await nextRead()
    answer()
    await open('retry')
    await field.click()
    await launchers('0.7')

    // Leaving, even while writing, clears the line; coming back with the Spaces already read finds it again.
    await page.getByRole('navigation', { name: 'Global navigation' }).getByRole('link', { name: 'Home', exact: true }).click()
    await page.waitForFunction(() => !document.querySelector('[data-work-detail]') && !document.documentElement.hasAttribute('data-conversation-seam'))
    await launchers('1')
    await page.goBack()
    await open('return')
  } finally { await page.close() }
})

// Lets a page whose clock is paused run its short timers, slower than real time and for less than one 5s poll in all.
function shortTimers(page) {
  let running = true
  const done = (async () => {
    for (let time = 0; running && time < 4800; time += 16) {
      await page.clock.runFor(16)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  })()
  done.catch(() => {})
  return { stop: () => { running = false; return done } }
}

for (const [width, theme, locale] of [[1800, 'light', 'zh-CN'], [1800, 'dark', 'zh-CN'], [1280, 'light', 'en'], [390, 'dark', 'zh-CN']]) test(`Agent Work reads a delegated Agent beside its conversation, or over it with a way back (${width} ${theme})`, async () => {
  const shots = '/tmp/rainver-delegated-pane'
  mkdirSync(shots, { recursive: true })
  const page = await browser.newPage({ viewport: { width, height: 900 }, isMobile: width === 390, serviceWorkers: 'block' })
  try {
    await page.addInitScript(({ theme, locale }) => { localStorage.setItem('rainver:theme', theme); localStorage.setItem('rainver:locale', locale) }, { theme, locale })
    await mockApi(page, [session], [
      { ...message, id: 'ask', role: 'user', user_id: 'user-layout', run_id: null, content: 'Check the export', created_at: now, metadata_json: { run_ids: ['lead'], delegated_run_ids: ['helper'] } },
      { ...message, id: 'helper-reply', run_id: 'helper', sender_agent_id: 'agent-helper', content: 'The export is complete.' },
      { ...message, id: 'lead-reply', run_id: 'lead', content: 'All of it is ready.' },
    ])
    await page.route('**/api/v1/rooms/room-layout', route => route.fulfill({ json: { room, viewer_can_write: true, other_member_names: [], agent_count: 2,
      agent_members: [{ agent_id: 'agent-layout', agent_name: 'Layout manager', role: 'manager' }, { agent_id: 'agent-helper', agent_name: 'Helper', role: 'member' }], user_members: [] } }))
    for (const id of ['lead', 'helper']) {
      await page.route(`**/api/v1/runs/${id}`, route => route.fulfill({ json: run({ id, session_id: session.id, space_id: room.space_id, status: 'succeeded', created_at: now,
        ...(id === 'helper' ? { agent_id: 'agent-helper', parent_run_id: 'lead', delegation_id: 'delegation-helper', instruction: 'Compare every exported column.' } : { agent_id: 'agent-layout' }) }) }))
      await page.route(`**/api/v1/runs/${id}/turn`, route => route.fulfill({ json: turn({ run_id: id }) }))
    }
    await page.goto(baseUrl + '/agent-work')
    await page.locator('[data-work-row]').first().click()
    const row = page.locator('[data-delegated-run="helper"]')
    await row.waitFor()
    await row.click()
    const pane = page.getByTestId('delegated-run-pane')
    await pane.getByText('Compare every exported column.').waitFor()
    await pane.getByText('The export is complete.').waitFor()
    assert.equal(await pane.getAttribute('data-layout'), width >= 1280 ? 'beside' : 'cover')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    await page.screenshot({ path: `${shots}/agent-work-${width}-${theme}.png`, animations: 'disabled' })
    await pane.getByRole('button', { name: /^(Back|返回|Close this work|关闭过程)$/ }).click()
    await pane.waitFor({ state: 'detached' })
    await page.getByText('All of it is ready.').waitFor()
  } finally { await page.close() }
})

/** The one work of the list opens this conversation: a direct chat with its Agent, or a Room whose replies have Runs. */
async function mockOpening(page, direct, onTurn = () => {}) {
  if (direct) {
    const chat = { ...item, project_id: null, operations: [{ ...item.operations[0], room_id: null }] }
    await page.route('**/api/v1/me/agent-attention/item?*', route => route.fulfill({ json: chat }))
    await page.route('**/api/v1/agents/agent-layout', route => route.fulfill({ json: {
      id: 'agent-layout', space_id: room.space_id, name: 'Direct Agent', status: 'active', agent_kind: 'standard',
    } }))
    await page.route('**/api/v1/agents/*/conversation-backends**', route => route.fulfill({ json: {
      options: [{ runtime_profile_id: 'profile', name: 'CLI', runtime_key: 'claude_code', usable: true }],
      binding: { runtime_profile_id: 'profile', runtime_key: 'claude_code' }, session_config: [],
    } }))
  } else {
    await page.route('**/api/v1/rooms/room-layout', route => route.fulfill({ json: {
      room, viewer_can_write: true, other_member_names: [], agent_count: 1,
      agent_members: [{ agent_id: 'agent-layout', agent_name: 'Layout manager', role: 'manager' }], user_members: [],
    } }))
    await page.route('**/api/v1/runs/history-*', route => route.fulfill({ json: run({
      id: new URL(route.request().url()).pathname.split('/').at(-1), session_id: session.id, space_id: room.space_id,
    }) }))
    await page.route('**/api/v1/runs/history-*/turn', route => {
      const id = new URL(route.request().url()).pathname.split('/').at(-2)
      onTurn(id)
      return route.fulfill({ json: turn({ run_id: id }) })
    })
  }
}

for (const direct of [false, true]) test(`Agent Work opens ${direct ? 'direct chat' : 'Room'} history at the tail and follows viewport changes`, async () => {
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: width === 390, serviceWorkers: 'block' })
    const history = Array.from({ length: 50 }, (_, index) => ({
      ...message, id: 'row-' + index, run_id: direct ? null : 'history-' + index,
      content: 'Reply ' + index + ' — ' + 'The saved conversation stays readable. '.repeat(5),
    }))
    const turns = new Set()
    const details = Promise.withResolvers()
    const backfill = Promise.withResolvers()
    let pages = 0
    let opening
    try {
      await page.addInitScript(() => localStorage.setItem('rainver:locale', 'en'))
      // The page's timers advance only as given here, so opening is over before anything periodic is due however slow the
      // machine is; polling is let through at the end. Frames stay the browser's own, because the first one is measured.
      await page.addInitScript(() => { window.nativeFrames = [window.requestAnimationFrame, window.cancelAnimationFrame] })
      await page.clock.install()
      await page.addInitScript(() => { [window.requestAnimationFrame, window.cancelAnimationFrame] = window.nativeFrames })
      await page.clock.pauseAt(Date.now() + 1000)
      opening = shortTimers(page)
      await mockApi(page, [session], history)
      await mockOpening(page, direct, id => turns.add(id))
      await page.route(direct ? '**/api/v1/agents/agent-layout' : '**/api/v1/rooms/room-layout', async route => {
        await details.promise
        await route.fallback()
      })
      await page.route('**/api/v1/**/messages**', async route => {
        const probe = new URL(route.request().url()).searchParams.get('limit') === '1'
        if (!probe && ++pages > 1) await backfill.promise
        const rows = probe ? history.slice(-1) : history
        await route.fulfill({ json: direct ? rows : { ...pageOf(rows), conversation: session, queued: [] } })
      })
      await page.goto(baseUrl + '/agent-work')
      // Record the first frame, not just the eventual position after an animation: as it is painted, so after the
      // transcript's resize observers, which make up for a composer that got its editor in this same frame.
      await page.evaluate(() => {
        const watch = () => {
          const el = document.querySelector('[data-work-detail] [data-conversation-content]')?.parentElement
          if (!el?.querySelector('[data-message-id="row-49"]')) return requestAnimationFrame(watch)
          new ResizeObserver((_, observer) => {
            observer.disconnect()
            window.firstGap = el.scrollHeight - el.clientHeight - el.scrollTop
          }).observe(el)
        }
        requestAnimationFrame(watch)
      })
      const newest = direct ? null : page.waitForRequest('**/runs/history-49/turn')
      const historyReady = page.waitForResponse('**/api/v1/**/messages**', { timeout: 5000 })
      const row = page.locator('[data-work-row]').first()
      await row.click()
      await historyReady
      assert.equal(await page.locator('[data-message-id="row-49"]').count(), 0, 'wait for authorized detail')
      details.resolve()
      await page.waitForFunction(() => window.firstGap !== undefined)
      assert.ok(Math.abs(await page.evaluate(() => window.firstGap)) < 3)
      await newest
      assert.ok(!turns.has('history-0'))
      const content = page.locator('[data-work-detail] [data-conversation-content]')
      // Run details can change the layout during any frame. Sample after the
      // transcript's resize observers have run, still before the next paint.
      const gap = () => content.evaluate(node => new Promise(resolve => {
        const observer = new ResizeObserver(() => {
          observer.disconnect()
          const el = node.parentElement
          resolve(el.scrollHeight - el.clientHeight - el.scrollTop)
        })
        observer.observe(node)
      }))
      const editor = page.locator('[data-work-detail] [data-conversation-input] textarea, [data-work-detail] [data-conversation-input] [contenteditable="true"]').first()
      const height = await content.evaluate(node => node.parentElement.clientHeight)
      await editor.fill('Long draft\n'.repeat(8))
      assert.ok(Math.abs(await gap()) < 3)
      assert.ok(await content.evaluate(node => node.parentElement.clientHeight) < height)
      await editor.fill('')
      assert.ok(Math.abs(await gap()) < 3)
      await editor.fill('Another draft\n'.repeat(8))
      assert.ok(Math.abs(await gap()) < 3)
      const oldest = direct ? null : page.waitForRequest('**/runs/history-0/turn')
      await content.evaluate(node => { node.parentElement.scrollTop = 0 })
      await oldest
      assert.ok(await gap() > 500)
      await editor.fill('')
      assert.ok(await gap() > 500)
      await page.getByRole('button', { name: 'Scroll to latest' }).click()
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-work-detail] [data-conversation-content]').parentElement
        return el.scrollHeight - el.clientHeight - el.scrollTop < 3
      })
      assert.equal(pages, 1, 'consume the parallel page exactly once')
      if (width === 390) {
        await page.locator('[data-detail-action=back]').click()
        await row.click()
        await page.locator('[data-message-id="row-49"]').waitFor()
        assert.equal(await page.locator('[data-message-id="row-0"]').count(), 0)
        assert.ok(Math.abs(await gap()) < 3)
        backfill.resolve()
        await page.locator('[data-message-id="row-0"]').waitFor()
        assert.ok(Math.abs(await gap()) < 3)
        assert.equal(pages, 2)
      }
      await opening.stop()
      // The next poll waits for the one before it, so none may be held.
      backfill.resolve()
      // This conversation's own page reads: not the one-message probes, nor another conversation's.
      const messages = direct ? `/api/v1/sessions/${session.id}/messages` : `/api/v1/rooms/${room.id}/conversations/${session.id}/messages`
      let polls = 0
      page.on('request', request => {
        const url = new URL(request.url())
        if (url.pathname === messages && url.searchParams.get('limit') !== '1') polls += 1
      })
      const advance = async time => {
        await page.clock.runFor(time)
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      // Opening used part of the first interval. From the poll that ends it, the next is one whole interval away.
      for (let time = 0; !polls && time < 5000; time += 100) await advance(100)
      assert.equal(polls, 1, 'the open conversation is polled')
      await advance(4800)
      assert.equal(polls, 1, 'not again before five seconds')
      const polled = page.waitForRequest(request => new URL(request.url()).pathname === messages, { timeout: 5000 })
      await advance(300)
      await polled
      assert.equal(polls, 2)
    } finally {
      await opening?.stop().catch(() => {})
      details.resolve()
      backfill.resolve()
      await page.close()
    }
  }
})

// `named`: the page says which Runs were delegated. A server before that does not, and their replies fold into cards only
// once the Runs are read: the transcript then gets much shorter under its reader.
for (const named of [true, false]) test(`Agent Work keeps the place someone reads while Runs and turns arrive late (delegated Runs ${named ? 'named' : 'not named'} by the page)`, async () => {
  const at = minute => new Date(Date.parse('2026-10-23T08:00:00Z') + minute * 60_000).toISOString()
  const prose = name => Array.from({ length: 5 }, (_, index) => `${name} paragraph ${index}. ${'It is read while the rest still loads. '.repeat(4)}`).join('\n\n')
  const code = '\n\n```ts\n' + Array.from({ length: 30 }, (_, index) => `const line${index} = ${index}`).join('\n') + '\n```\n'
  const runs = {}, history = []
  const said = (id, runId, minute, content, more = {}) => {
    runs[runId] = run({ id: runId, session_id: session.id, space_id: room.space_id, agent_id: 'agent-layout', created_at: at(minute), started_at: at(minute), ended_at: at(minute + 1), ...more })
    history.push({ ...message, id, run_id: runId, sender_agent_id: 'agent-layout', content, created_at: at(minute + 1) })
  }
  for (let round = 0; round < 12; round++) {
    const minute = round * 10
    said(`answer-${round}`, `history-${round}`, minute + 6, prose(`Answer ${round}`) + code, { created_at: at(minute) })
    if (round < 8) for (const child of [0, 1]) said(`child-${round}-${child}`, `history-child-${round}-${child}`, minute + 1, prose('Child'), { parent_run_id: `history-${round}`, delegation_id: `d-${round}-${child}` })
  }
  history.sort((a, b) => a.created_at.localeCompare(b.created_at))
  for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: width === 390, serviceWorkers: 'block' })
    const details = Promise.withResolvers(), work = Promise.withResolvers()
    try {
      await page.addInitScript(() => localStorage.setItem('rainver:locale', 'en'))
      await mockApi(page, [session], history)
      await mockOpening(page, false)
      await page.route('**/api/v1/runs/history-*', async route => { await details.promise; return route.fulfill({ json: runs[new URL(route.request().url()).pathname.split('/').at(-1)] }) })
      await page.route('**/api/v1/runs/details?*', async route => {
        await details.promise
        return route.fulfill({ json: { items: new URL(route.request().url()).searchParams.getAll('run_id').map(id => ({ run_id: id, run: runs[id] })) } })
      })
      await page.route('**/api/v1/runs/history-*/turn', async route => {
        const id = new URL(route.request().url()).pathname.split('/').at(-2)
        await work.promise
        return route.fulfill({ json: turn({ run_id: id, parts: [
          ...Array.from({ length: 3 }, (_, index) => ({ type: 'tool_call', index, tool_call_id: `tool-${index}`, name: 'Read', status: 'completed' })),
          { type: 'text', index: 3, text: history.find(item => item.run_id === id).content },
        ] }) })
      })
      await page.route('**/api/v1/**/messages**', route => {
        const rows = new URL(route.request().url()).searchParams.get('limit') === '1' ? history.slice(-1) : history
        return route.fulfill({ json: { ...pageOf(rows), conversation: session, queued: [], ...named && { delegated_runs: Object.values(runs).filter(item => item.delegation_id) } } })
      })
      await page.goto(baseUrl + '/agent-work')
      // As in Safari, which does not keep a place by itself.
      await page.addStyleTag({ content: '* { overflow-anchor: none !important; }' })
      await page.locator('[data-work-row]').first().click()
      const content = page.locator('[data-work-detail] [data-conversation-content]')
      await page.locator('[data-message-id="answer-0"]').waitFor({ state: 'attached' })
      const cards = content.locator('[data-testid="delegation-card"]'), children = content.locator('[data-message-id^="child-"]')
      assert.equal(await cards.count(), named ? 8 : 0)
      assert.equal(await children.count(), named ? 0 : 16)

      // Read in the middle of an answer: what is above it, and the line its work folds into, all come later.
      const read = content.getByText(/^Answer 10 paragraph 3\./)
      await read.evaluate(node => {
        window.read = node
        const viewport = node.closest('[data-conversation-content]').parentElement
        viewport.scrollTop += node.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 40
      })
      await page.waitForTimeout(100)
      const place = () => read.evaluate(node => ({ same: node === window.read,
        top: node.getBoundingClientRect().top - node.closest('[data-conversation-content]').parentElement.getBoundingClientRect().top }))
      const before = await place()
      assert.ok(Math.abs(before.top - 40) < 3, JSON.stringify(before))
      const stays = async what => {
        await page.waitForTimeout(150)
        const now = await place()
        assert.ok(now.same, `${width} ${what}: the reply is drawn anew`)
        assert.ok(Math.abs(now.top - before.top) < 3, `${width} ${what}: ${before.top} became ${now.top}`)
      }
      details.resolve()
      await page.waitForFunction(count => document.querySelectorAll('[data-testid="delegation-card"]').length === count, 8)
      assert.equal(await children.count(), 0)
      await stays('Runs')
      work.resolve()
      await content.locator('[data-message-id="answer-10"]').getByRole('button', { name: /show work/ }).waitFor({ state: 'attached' })
      await stays('turns')
      // A code block further up is as high before it is seen as after: scrolling to it moves nothing else.
      const heights = () => content.locator('[data-streamdown="code-block"]').evaluateAll(blocks => blocks.map(block => Math.round(block.getBoundingClientRect().height)))
      assert.equal(new Set(await heights()).size, 1)
      await page.getByRole('button', { name: 'Scroll to latest' }).click()
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-work-detail] [data-conversation-content]').parentElement
        return el.scrollHeight - el.clientHeight - el.scrollTop < 3
      })
    } finally {
      details.resolve()
      work.resolve()
      await page.close()
    }
  }
})

for (const direct of [false, true]) test(`Agent Work reopens ${direct ? 'direct chat' : 'Room'} history from its tail, once, and shows nothing kept that changed or was refused`, async () => {
  const history = Array.from({ length: 50 }, (_, index) => ({ ...message, id: 'row-' + index, run_id: null, content: `Reply ${index}.` }))
  // A Room listens to its Project first: the handshake comes before the Room's detail, long after it, or not at all.
  for (const handshake of direct ? [0] : [0, 120, null]) for (const then of ['same', 'changed', 'refused']) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, serviceWorkers: 'block' })
    const said = `${handshake}/${then}`
    let revisit = false, reads = [], full = Promise.withResolvers()
    try {
      await page.addInitScript(({ handshake, project }) => {
        localStorage.setItem('rainver:locale', 'en')
        const fetch = window.fetch.bind(window)
        window.fetch = (url, options) => {
          if (handshake === null || !String(url).includes('/me/project-updates/stream')) return fetch(url, options)
          return Promise.resolve(new Response(new ReadableStream({ start(controller) {
            const frame = `event: project.ready\ndata: ${JSON.stringify({ type: 'ready', space_id: project.space_id, project_id: project.id })}\n\n`
            setTimeout(() => { try { controller.enqueue(new TextEncoder().encode(frame)) } catch { /* The reader has left. */ } }, handshake)
            options?.signal?.addEventListener('abort', () => { try { controller.error(options.signal.reason) } catch { /* Closed already. */ } })
          } }), { headers: { 'Content-Type': 'text/event-stream' } }))
        }
      }, { handshake, project })
      await mockApi(page, [session], history)
      await mockOpening(page, direct)
      await page.route('**/api/v1/**/messages**', async route => {
        const probe = new URL(route.request().url()).searchParams.get('limit') === '1'
        if (revisit) reads.push(probe ? 'probe' : 'page')
        if (revisit && !probe) await full.promise
        if (revisit && then === 'refused') return route.fulfill({ status: 404, json: { detail: 'Not found' } })
        const now = revisit && then === 'changed' ? [...history.slice(1), { ...history[0], id: 'row-50', content: 'Reply 50.' }] : history
        const rows = probe ? now.slice(-1) : now
        return route.fulfill({ json: direct ? rows : { ...pageOf(rows), conversation: session, queued: [] } })
      })
      await page.goto(baseUrl + '/agent-work')
      const rows = page.locator('[data-work-detail] [data-message-id^="row-"]'), work = page.locator('[data-work-row]').first()
      await work.click()
      await page.locator('[data-message-id="row-0"]').waitFor()
      await page.locator('[data-detail-action=back]').click()
      await rows.first().waitFor({ state: 'detached' })
      revisit = true
      await work.click()
      if (then === 'same') {
        await page.locator('[data-message-id="row-49"]').waitFor()
        assert.equal(await rows.count(), 10, `${said}: only the tail before the whole page`)
      } else {
        for (let wait = 0; reads.length < 2 && wait < 40; wait++) await page.waitForTimeout(50)
        await page.waitForTimeout(150)
        assert.equal(await rows.count(), 0, `${said}: nothing kept is shown`)
      }
      full.resolve()
      if (then === 'refused') {
        await page.waitForTimeout(200)
        assert.equal(await rows.count(), 0, said)
      } else {
        // The end is drawn first, then all that is above it.
        await page.locator(`[data-message-id="${then === 'same' ? 'row-0' : 'row-50'}"]`).waitFor()
        await page.locator(`[data-message-id="${then === 'same' ? 'row-0' : 'row-1'}"]`).waitFor({ state: 'attached' })
        assert.equal(await rows.count(), 50, said)
      }
      if (then !== 'refused') assert.deepEqual(reads.toSorted(), ['page', 'probe'], `${said}: each read once`)
    } finally {
      full.resolve()
      await page.close()
    }
  }
})

test('Agent Work shares one desktop frame with a draggable divider, hides and restores the list, and finds Projects by name', async () => {
  const shots = process.env.LAYOUT_SCREENSHOT_DIR ?? '/tmp'
  const checkComposer = async page => {
    const detail = page.locator('aside[data-work-detail]')
    const input = await detail.locator('[data-conversation-input]').boundingBox()
    const frame = await detail.boundingBox()
    const transcript = await detail.locator('[data-conversation-transcript]').boundingBox()
    const gap = frame.y + frame.height - input.y - input.height
    assert.ok(gap >= 0 && gap <= 16, `Unexpected space below the input: ${gap}px`)
    assert.ok(frame.width - input.width <= 32, JSON.stringify({ frame, input }))
    assert.equal(await page.locator('[data-floating-launcher]:visible').count(), 2)
    const composer = await detail.locator('[data-conversation-composer]').boundingBox()
    assert.ok(Math.abs(composer.y - transcript.y - transcript.height) <= 1, 'no spacer above composer')
    // The buttons float above the divider without pushing the composer down.
    for (const [kind, right] of [['', 18], ['personal', 64]]) {
      const box = await page.locator(`[data-floating-launcher="${kind}"]`).boundingBox()
      assert.ok(Math.abs(box.width - 36) <= 1 && Math.abs(transcript.y + transcript.height - box.y - box.height - 16) <= 1
        && Math.abs(frame.x + frame.width - box.x - box.width - right) <= 1 && box.y + box.height <= input.y, JSON.stringify({ frame, transcript, input, box }))
    }
    return transcript.y + transcript.height
  }
  const writer = { room, viewer_can_write: true, other_member_names: [], agent_count: 1, agent_members: [{ agent_id: 'agent-layout', agent_name: 'Layout manager', role: 'manager' }], user_members: [] }
  const team = { id: 'space-team', name: 'Team Space', type: 'shared', role: 'member' }
  const waiting = Array.from({ length: 30 }, (_, index) => work({ title: `Waiting dependency ${index + 1}`, work_key: `waiting-${index}`, group: 'waiting',
    identity: { kind: 'run', source_id: `run-waiting-${index}` }, unread: false, read_states: [] }))
  const items = [item, ...waiting]
  const counts = { needs_you: 0, recently_finished: 1, working: 0, waiting: waiting.length, idle: 0 }
  const transcript = Array.from({ length: 40 }, (_, index) => ({ ...message, id: `message-${index}`, content: `- Progress note ${index + 1}: ${'the layout keeps this conversation readable. '.repeat(3)}` }))
  const listed = (id, name, space, extra = {}) => ({ ...project, id, name, space_id: space, current_user_can_write: false, ...extra })
  // The owner's Space spans two Project pages; the team Space has a same-named, read-only Project and an archived one.
  const projects = {
    [room.space_id]: [...Array.from({ length: 204 }, (_, index) => listed(`filler-${index}`, `Filler project ${index + 1}`, room.space_id, { current_user_can_write: true })),
      listed('release-own', 'Release plan', room.space_id, { current_user_can_write: true })],
    [team.id]: [listed('release-team', 'Release plan', team.id), listed('archive-team', 'Archive notes', team.id, { status: 'archived', current_user_can_read: false })],
  }
  /** `from` starts on another page and enters from the Global Rail; `teamFailures` refuses that many team Project reads first. */
  const open = async (page, { locale, theme, projectReads = [], attentionReads = [], rail = false, from = null, teamFailures = 0 }) => {
    await page.addInitScript(({ locale, theme, rail }) => {
      localStorage.setItem('rainver:locale', locale)
      localStorage.setItem('rainver:theme', theme)
      if (rail) localStorage.setItem('rainver:rail-expanded', 'true')
    }, { locale, theme, rail })
    await mockApi(page, [session], transcript)
    await page.route('**/api/v1/**', route => {
      const url = new URL(route.request().url())
      const path = url.pathname.replace('/api/v1', '')
      if (path === '/me/spaces') return route.fulfill({ json: [{ id: room.space_id, name: 'Layout Space', type: 'personal', role: 'owner' }, team] })
      if (path === `/rooms/${room.id}`) return route.fulfill({ json: writer })
      if (path === '/projects') {
        const space = route.request().headers()['x-rainver-space-id']
        const rows = projects[space] ?? []
        const offset = Number(url.searchParams.get('offset') ?? 0), limit = Number(url.searchParams.get('limit') ?? 50)
        projectReads.push({ space, offset, limit })
        if (space === team.id && teamFailures > 0) { teamFailures -= 1; return route.fulfill({ status: 503, json: { detail: 'Unavailable' } }) }
        return route.fulfill({ json: { items: rows.slice(offset, offset + limit), total: rows.length, limit, offset, list_version: `v-${space}` } })
      }
      if (path === '/me/agent-attention') {
        attentionReads.push(Object.fromEntries(url.searchParams))
        return route.fulfill({ json: workPage(items, { counts }) })
      }
      if (path === '/me/agent-attention/snapshot') return route.fulfill({ json: { type: 'attention.snapshot', seq: 1, version: 'frame', unread_count: 0, page: workPage(items, { counts }), notices: [] } })
      return route.fallback()
    })
    if (from) {
      await page.goto(baseUrl + from)
      await page.getByRole('navigation', { name: locale === 'en' ? 'Global navigation' : '全局导航' })
        .getByRole('link', { name: locale === 'en' ? 'Conversations' : '对话' }).click()
    } else await page.goto(baseUrl + '/agent-work')
    await page.locator('[data-work-row]').first().waitFor()
  }
  /** List column, divider and detail boxes, and which of them draw their own outer border. */
  const frame = page => page.evaluate(() => {
    const column = document.getElementById('agent-work-list')
    const separator = document.querySelector('[role="separator"]')
    const aside = document.querySelector('aside')
    const box = element => element ? element.getBoundingClientRect() : null
    const border = element => element ? getComputedStyle(element).borderLeftWidth : null
    const outer = column.parentElement
    return { list: box(column)?.width, listRight: box(column)?.right, separatorLeft: box(separator)?.left, separatorRight: box(separator)?.right,
      detailLeft: box(aside).left, detail: box(aside).width, frameBorder: border(outer), listBorder: border(column), detailBorder: border(aside),
      sameFrame: aside.parentElement === outer, overflow: document.documentElement.scrollWidth - innerWidth }
  })
  /** The transcript's own scroller (the scrolling box holding the Agent messages). */
  const transcriptScroll = (page, value) => page.evaluate(value => {
    const element = [...document.querySelectorAll('aside *')].find(candidate => /(auto|scroll)/.test(getComputedStyle(candidate).overflowY)
      && candidate.scrollHeight > candidate.clientHeight + 10 && candidate.querySelector('[data-role="agent"]'))
    if (!element) return null
    if (value !== undefined) element.scrollTop = value
    return element.scrollTop
  }, value)
  const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  /** Whether focus reaches the element; a closing popover returns focus after its own timeout. */
  const focusSettlesOn = locator => locator.evaluate(element => new Promise(resolve => {
    const start = performance.now()
    const check = () => element === document.activeElement ? resolve(true) : performance.now() - start > 2000 ? resolve(false) : requestAnimationFrame(check)
    check()
  }))
  /**
   * The first message or row at the top of a scroller. A width change reflows
   * text, and the browser's scroll anchoring then moves scrollTop to keep this
   * same item in view, so the item (not the raw offset) is the kept position.
   */
  const topItem = (page, which) => page.evaluate(which => {
    const scroller = which === 'list' ? document.querySelector('#agent-work-list [role="region"]')
      : [...document.querySelectorAll('aside *')].find(candidate => /(auto|scroll)/.test(getComputedStyle(candidate).overflowY)
        && candidate.scrollHeight > candidate.clientHeight + 10 && candidate.querySelector('[data-role="agent"]'))
    const attribute = which === 'list' ? 'data-work-row' : 'data-message-id'
    const top = scroller.getBoundingClientRect().top
    return [...scroller.querySelectorAll(`[${attribute}]`)].find(element => element.getBoundingClientRect().bottom > top + 4)?.getAttribute(attribute) ?? null
  }, which)

  for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) {
    const en = locale === 'en'
    const suffix = `${locale}-${theme}`
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' })
    const projectReads = [], attentionReads = []
    try {
      await open(page, { locale, theme, projectReads, attentionReads })
      await page.locator('[data-work-row]').first().click()
      await page.locator('[data-role="agent"] li').first().waitFor()
      // One frame: list, a 1px divider and detail touch, and only the frame draws the outer border.
      let box = await frame(page)
      assert.ok(box.sameFrame && box.frameBorder === '1px' && box.listBorder === '0px' && box.detailBorder === '0px', JSON.stringify(box))
      assert.ok(Math.abs(box.separatorLeft - box.listRight) <= 1 && Math.abs(box.detailLeft - box.separatorRight) <= 1 && box.separatorRight - box.separatorLeft <= 2, JSON.stringify(box))
      assert.ok(box.overflow <= 1, JSON.stringify(box))
      assert.equal(await page.locator('aside').getByRole('button', { name: en ? 'Back to list' : '返回列表' }).count(), 0)
      const listHeader = await page.locator('[data-work-list-header]').boundingBox()
      const detailHeader = await page.locator('[data-work-detail-header]').boundingBox()
      assert.ok(Math.abs(listHeader.y + listHeader.height - detailHeader.y - detailHeader.height) <= 1)
      assert.equal(await page.locator('[data-work-transcript]').evaluate(element => getComputedStyle(element).borderLeftWidth), '0px')
      const seam = await checkComposer(page)
      await page.screenshot({ path: `${shots}/rainver-agent-work-frame-${suffix}.png` })

      // Independent scrolling: a draft, the transcript position and the list position survive every layout change.
      const editor = page.locator('aside [data-conversation-composer] textarea, aside [data-conversation-composer] [contenteditable="true"]').first()
      const draft = en ? 'Draft kept across layout changes' : '布局变化时保留的草稿'
      await editor.fill(draft)
      // A taller draft moves the line and the launchers with it.
      await editor.fill(Array.from({ length: 5 }, (_, line) => `Line ${line + 1}`).join('\n'))
      await settle(page)
      assert.ok(await checkComposer(page) < seam - 20)
      await editor.fill(draft)
      await settle(page)
      assert.ok(Math.abs(await checkComposer(page) - seam) <= 1)
      const readDraft = () => editor.evaluate(element => 'value' in element ? element.value : element.textContent)
      assert.ok(await transcriptScroll(page, 300) > 0)
      const transcriptTop = await topItem(page, 'transcript')
      const list = page.getByRole('region', { name: en ? 'Work list' : '工作列表' })
      await list.evaluate(element => { element.scrollTop = 240 })
      assert.ok(await list.evaluate(element => element.scrollTop) > 0)
      const listTop = await topItem(page, 'list')
      assert.ok(transcriptTop && listTop && transcriptTop !== 'message-0' && listTop !== item.work_key, `${transcriptTop} ${listTop}`)

      // Drag the divider, then the keyboard: Arrow keys move 16px within the bounds.
      const separator = page.getByRole('separator', { name: en ? 'Resize list' : '调整列表宽度' })
      const handle = await separator.boundingBox()
      await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2)
      await page.mouse.down()
      await page.mouse.move(handle.x + handle.width / 2 + 120, handle.y + handle.height / 2, { steps: 6 })
      await page.mouse.up()
      await checkComposer(page)
      const dragged = await frame(page)
      assert.ok(Math.abs(dragged.list - box.list - 120) <= 2, `${box.list} → ${dragged.list}`)
      assert.equal(Number(await separator.getAttribute('aria-valuenow')), Math.round(dragged.list))
      await separator.focus()
      await page.keyboard.press('ArrowLeft')
      assert.equal(Number(await separator.getAttribute('aria-valuenow')), Math.round(dragged.list) - 16)
      await page.screenshot({ path: `${shots}/rainver-agent-work-resized-${suffix}.png` })
      // The widest list still leaves the detail its minimum; a narrower window shrinks the list, and widening restores the choice.
      await page.keyboard.press('End')
      const widest = await frame(page)
      assert.ok(widest.detail >= 360 && widest.overflow <= 1, JSON.stringify(widest))
      const chosen = widest.list
      await page.setViewportSize({ width: 900, height: 900 })
      await settle(page)
      const narrowed = await frame(page)
      assert.ok(narrowed.list >= 280 && narrowed.detail >= 359 && narrowed.list < chosen && narrowed.overflow <= 1, JSON.stringify(narrowed))
      await checkComposer(page)
      await page.screenshot({ path: `${shots}/rainver-agent-work-window-900-${suffix}.png` })
      await page.setViewportSize({ width: 1280, height: 900 })
      await settle(page)
      assert.ok(Math.abs((await frame(page)).list - chosen) <= 1)
      assert.equal(await readDraft(), draft)
      assert.equal(await topItem(page, 'transcript'), transcriptTop)
      assert.equal(await topItem(page, 'list'), listTop)

      // Hide the list: the detail takes the width, the restore entry is at the frame's left edge and takes focus.
      await page.getByRole('button', { name: en ? 'Hide list' : '收起列表' }).click()
      const show = page.getByRole('button', { name: en ? 'Show list' : '展开列表' })
      assert.ok(await show.evaluate(element => element === document.activeElement))
      const hidden = await frame(page)
      assert.ok(hidden.detail > widest.detail + 200 && hidden.overflow <= 1, JSON.stringify(hidden))
      assert.equal(await page.locator('[data-work-row]').first().isVisible(), false)
      assert.equal(await readDraft(), draft)
      await page.screenshot({ path: `${shots}/rainver-agent-work-list-hidden-${suffix}.png` })
      await show.click()
      assert.ok(await page.getByRole('button', { name: en ? 'Hide list' : '收起列表' }).evaluate(element => element === document.activeElement))
      assert.equal(await topItem(page, 'list'), listTop)
      assert.equal(await topItem(page, 'transcript'), transcriptTop)
      assert.equal(await readDraft(), draft)
      // Escape from the transcript area returns to the opened row, keeping the conversation open.
      await page.locator('aside h2').first().focus()
      await page.keyboard.press('Escape')
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-work-row')), item.work_key)
      assert.ok(await page.locator('aside [role="log"]').isVisible())

      // Project filter: search by name across every page of each Space; same names show Space and access.
      await page.getByRole('button', { name: en ? /Filters/ : /筛选/ }).click()
      const trigger = page.getByRole('button', { name: 'Project', exact: true })
      await trigger.click()
      const search = page.getByRole('combobox', { name: en ? 'Search Projects by name' : '按名称搜索 Project' })
      await search.waitFor()
      await page.waitForFunction(() => !document.querySelector('[role="dialog"] [role="status"]'))
      assert.ok(projectReads.some(read => read.space === room.space_id && read.offset === 200), JSON.stringify(projectReads))
      assert.ok(projectReads.some(read => read.space === team.id), JSON.stringify(projectReads))
      await search.fill(en ? 'release' : 'Release')
      const options = page.getByRole('option', { name: /Release plan/ })
      assert.equal(await options.count(), 2)
      assert.deepEqual(await options.evaluateAll(nodes => nodes.map(node => node.querySelectorAll('span span')[1]?.textContent)),
        en ? ['Layout Space · Can edit', 'Team Space · Read only'] : ['Layout Space · 可编辑', 'Team Space · 只读'])
      const pickerBox = await page.getByRole('dialog').boundingBox()
      assert.ok(pickerBox.x >= 0 && pickerBox.x + pickerBox.width <= 1280 && pickerBox.y + pickerBox.height <= 900, JSON.stringify(pickerBox))
      await page.screenshot({ path: `${shots}/rainver-agent-work-project-picker-${suffix}.png` })
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('Enter')
      await page.waitForFunction(() => !document.querySelector('[role="combobox"]'))
      assert.equal(await trigger.textContent(), 'Release plan · Team Space')
      await settle(page)
      assert.ok(attentionReads.some(read => read.project_id === 'release-team' && !read.space_id), JSON.stringify(attentionReads.slice(-3)))
      // Choosing another Space removes a Project that cannot match there, and says so.
      await page.getByRole('button', { name: en ? 'Space' : 'Space', exact: true }).click()
      await page.getByRole('option', { name: 'Layout Space' }).click()
      await page.getByText(en ? 'Project filter cleared: Release plan is in another Space.' : '已清除 Project 筛选：Release plan 属于其他 Space。').waitFor()
      assert.equal(await trigger.textContent(), en ? 'All Projects' : '全部 Project')
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1)
      await page.screenshot({ path: `${shots}/rainver-agent-work-project-cleared-${suffix}.png` })
      // The width and hidden state belong to this account in this browser.
      await page.reload()
      await page.locator('[data-work-row]').first().waitFor()
      assert.ok(Math.abs((await page.locator('#agent-work-list').boundingBox()).width - chosen) <= 1)
    } finally { await page.close() }

    // The narrowest two-column width keeps both readable in one frame.
    const narrowDesktop = await browser.newPage({ viewport: { width: 820, height: 760 }, serviceWorkers: 'block' })
    try {
      await open(narrowDesktop, { locale, theme })
      await narrowDesktop.locator('[data-work-row]').first().click()
      await narrowDesktop.locator('[data-role="agent"] li').first().waitFor()
      const box = await frame(narrowDesktop)
      assert.ok(box.list >= 280 && box.detail >= 359 && box.overflow <= 1, JSON.stringify(box))
      await narrowDesktop.screenshot({ path: `${shots}/rainver-agent-work-frame-820-${suffix}.png` })
    } finally { await narrowDesktop.close() }

    // 820px with the Global Rail expanded: the frame cannot hold both panes' minimums, so Agent Work,
    // entered from the rail, shows one pane at a time with Back; collapsing the rail brings the shared frame back.
    const railed = await browser.newPage({ viewport: { width: 820, height: 760 }, serviceWorkers: 'block' })
    try {
      const attentionReads = []
      await open(railed, { locale, theme, rail: true, from: '/home', teamFailures: 1, attentionReads })
      const rail = railed.getByRole('navigation', { name: en ? 'Global navigation' : '全局导航' })
      assert.ok((await rail.boundingBox()).width >= 170)
      const back = railed.locator('aside').getByRole('button', { name: en ? 'Back to list' : '返回列表' })
      const single = () => railed.evaluate(() => {
        const frame = document.getElementById('agent-work-list').parentElement.getBoundingClientRect()
        const list = document.getElementById('agent-work-list').getBoundingClientRect()
        const aside = document.querySelector('aside').getBoundingClientRect()
        return { frame: frame.width, list: list.width, detail: aside.width, separators: document.querySelectorAll('[role="separator"]').length,
          phoneChrome: document.documentElement.hasAttribute('data-mobile-conversation'), overflow: document.documentElement.scrollWidth - innerWidth }
      })
      let box = await single()
      assert.ok(box.separators === 0 && Math.abs(box.list - (box.frame - 2)) <= 1 && box.detail === 0 && box.overflow <= 1, JSON.stringify(box))
      assert.equal(await railed.getByRole('button', { name: en ? 'Hide list' : '收起列表' }).count(), 0)
      await railed.screenshot({ path: `${shots}/rainver-agent-work-820-rail-list-${suffix}.png` })
      // Keyboard open: the detail takes the frame, focus is on its Back, and the Shell keeps its desktop chrome.
      await railed.locator('[data-work-row]').first().focus()
      await railed.keyboard.press('Enter')
      await railed.locator('[data-role="agent"] li').first().waitFor()
      box = await single()
      assert.ok(box.separators === 0 && box.list === 0 && box.detail >= box.frame - 3 && box.detail >= 360 && !box.phoneChrome && box.overflow <= 1, JSON.stringify(box))
      assert.ok(await back.evaluate(element => element === document.activeElement))
      const editor = railed.locator('aside [data-conversation-composer] textarea, aside [data-conversation-composer] [contenteditable="true"]').first()
      const draft = en ? 'Draft kept while the rail moves' : '导航栏变化时保留的草稿'
      await editor.fill(draft)
      const readDraft = () => editor.evaluate(element => 'value' in element ? element.value : element.textContent)
      await railed.screenshot({ path: `${shots}/rainver-agent-work-820-rail-detail-${suffix}.png` })
      // Collapsing the rail leaves room for both: the shared frame and divider return beside the same draft.
      await rail.getByRole('button', { name: en ? 'Collapse rail' : '收起导航栏' }).click()
      await railed.getByRole('separator').waitFor()
      box = await single()
      assert.ok(box.list >= 280 && box.detail >= 359 && box.overflow <= 1, JSON.stringify(box))
      assert.equal(await back.count(), 0)
      assert.equal(await readDraft(), draft)
      await railed.screenshot({ path: `${shots}/rainver-agent-work-820-rail-collapsed-${suffix}.png` })
      // A hidden list stays hidden only where both panes fit: one pane shows the detail with Back, and Back shows the list.
      await railed.getByRole('button', { name: en ? 'Hide list' : '收起列表' }).click()
      await rail.getByRole('button', { name: en ? 'Expand rail' : '展开导航栏' }).click()
      await back.waitFor()
      assert.equal(await readDraft(), draft)
      await back.click()
      await railed.locator('[data-work-row]').first().waitFor()
      assert.equal(await railed.evaluate(() => document.activeElement?.getAttribute('data-work-row')), item.work_key)
      box = await single()
      assert.ok(box.detail === 0 && Math.abs(box.list - (box.frame - 2)) <= 1, JSON.stringify(box))
      await railed.screenshot({ path: `${shots}/rainver-agent-work-820-rail-back-${suffix}.png` })

      // The Project picker by keyboard: Retry for the Space that failed, then focus back in the search field.
      await railed.getByRole('button', { name: en ? /Filters/ : /筛选/ }).click()
      const trigger = railed.getByRole('button', { name: 'Project', exact: true })
      await trigger.focus()
      await railed.keyboard.press('ArrowDown')
      const search = railed.getByRole('combobox', { name: en ? 'Search Projects by name' : '按名称搜索 Project' })
      await search.waitFor()
      const retry = railed.getByRole('dialog').getByRole('button', { name: en ? 'Retry' : '重试' })
      await retry.waitFor()
      const focused = () => railed.evaluate(() => {
        const element = document.activeElement
        return { role: element?.getAttribute('role'), label: element?.getAttribute('aria-label'), body: element === document.body, inMenu: Boolean(element?.closest('[role="dialog"]')) }
      })
      assert.equal((await focused()).role, 'combobox')
      await railed.keyboard.press('Tab')
      assert.ok(await retry.evaluate(element => element === document.activeElement))
      await railed.screenshot({ path: `${shots}/rainver-agent-work-820-project-retry-${suffix}.png` })
      await railed.keyboard.press('Enter')
      await railed.getByRole('option', { name: /Release plan.*Team Space/ }).waitFor()
      assert.equal((await focused()).role, 'combobox')
      // ArrowDown moves the active descendant to an option that is shown highlighted.
      await railed.keyboard.press('ArrowDown')
      const active = () => search.evaluate(input => {
        const option = document.getElementById(input.getAttribute('aria-activedescendant') ?? '')
        const list = option?.closest('[role="listbox"]')?.getBoundingClientRect(), box = option?.getBoundingClientRect()
        return option && { text: option.textContent, highlighted: option.classList.contains('bg-accent'), inView: box.top >= list.top - 1 && box.bottom <= list.bottom + 1 }
      })
      assert.ok((await active())?.highlighted, JSON.stringify(await active()))
      // Tab past the menu leaves after the trigger; Shift+Tab before it reaches the Group filter. Neither drops focus.
      await railed.keyboard.press('Tab')
      await railed.waitForFunction(() => !document.querySelector('[role="combobox"]'))
      let after = await focused()
      assert.ok(!after.body && !after.inMenu && await trigger.evaluate(element => Boolean(element.compareDocumentPosition(document.activeElement) & Node.DOCUMENT_POSITION_FOLLOWING)), JSON.stringify(after))
      await trigger.click()
      await search.waitFor()
      await railed.keyboard.press('Shift+Tab')
      await railed.waitForFunction(() => !document.querySelector('[role="combobox"]'))
      after = await focused()
      assert.equal(after.label, en ? 'Group' : '分组', JSON.stringify(after))
      // An input method's composing Enter chooses nothing; the ordinary Enter does.
      await trigger.click()
      await search.fill('release')
      await search.evaluate(input => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })))
      assert.ok(await search.isVisible())
      assert.ok(!attentionReads.some(read => read.project_id), JSON.stringify(attentionReads.slice(-2)))
      assert.match((await active()).text, /Release planLayout Space/)
      // Escape and Tab/Shift+Tab marked only by keyCode 229 or isComposing stay with the input method: the menu stays open,
      // Tab is not cancelled, and the popover's focus scope neither moves focus nor selects the typed text.
      const imeKey = (key, init) => search.evaluate((input, [key, init]) => {
        const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
        if (init.keyCode) Object.defineProperty(event, 'keyCode', { get: () => init.keyCode })
        const notCancelled = input.dispatchEvent(event)
        return { notCancelled, focused: document.activeElement === input, selection: [input.selectionStart, input.selectionEnd], open: Boolean(document.querySelector('[role="combobox"]')) }
      }, [key, init])
      for (const [key, init] of [['Escape', { keyCode: 229 }], ['Tab', { isComposing: true }], ['Tab', { shiftKey: true, keyCode: 229 }]]) {
        const result = await imeKey(key, init)
        assert.ok(result.open && result.focused && result.selection[0] === 7 && result.selection[1] === 7 && (key === 'Escape' || result.notCancelled), `${key} ${JSON.stringify({ init, result })}`)
      }
      assert.match((await active()).text, /Release planLayout Space/)
      await railed.keyboard.press('Enter')
      await railed.waitForFunction(() => !document.querySelector('[role="combobox"]'))
      assert.equal(await trigger.textContent(), 'Release plan · Layout Space')
      assert.ok(await focusSettlesOn(trigger))
      // Reopening shows the chosen Project, far down the list, highlighted and scrolled into view.
      await railed.keyboard.press('ArrowDown')
      await search.waitFor()
      await railed.waitForFunction(() => {
        const input = document.querySelector('[role="combobox"]')
        const option = document.getElementById(input?.getAttribute('aria-activedescendant') ?? '')
        const list = option?.closest('[role="listbox"]')
        return option && list && list.scrollTop > 0 && option.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom + 1
      })
      const reopened = await active()
      assert.ok(reopened.inView && reopened.highlighted && /Release planLayout Space/.test(reopened.text), JSON.stringify(reopened))
      const pickerBox = await railed.getByRole('dialog').boundingBox()
      assert.ok(pickerBox.x >= 0 && pickerBox.x + pickerBox.width <= 820 && pickerBox.y + pickerBox.height <= 760, JSON.stringify(pickerBox))
      await railed.screenshot({ path: `${shots}/rainver-agent-work-820-project-reopened-${suffix}.png` })
      // Escape returns to the trigger; the clear button removes the choice and keeps focus on the trigger.
      await railed.keyboard.press('Escape')
      assert.ok(await focusSettlesOn(trigger))
      await railed.getByRole('button', { name: en ? 'Clear Project filter' : '清除 Project 筛选' }).click()
      assert.equal(await trigger.textContent(), en ? 'All Projects' : '全部 Project')
      assert.ok(await focusSettlesOn(trigger))
      assert.ok(await railed.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1)
    } finally { await railed.close() }

    // A phone keeps its list → detail → Back to list flow, with the Project picker inside the viewport.
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' })
    try {
      await open(phone, { locale, theme })
      assert.equal(await phone.getByRole('separator').count(), 0)
      assert.equal(await phone.getByRole('button', { name: en ? 'Hide list' : '收起列表' }).count(), 0)
      await phone.getByRole('button', { name: en ? /Filters/ : /筛选/ }).click()
      await phone.getByRole('button', { name: 'Project', exact: true }).click()
      await phone.getByRole('option', { name: /Release plan/ }).first().waitFor()
      const picker = await phone.getByRole('dialog').boundingBox()
      assert.ok(picker.x >= 0 && picker.x + picker.width <= 390 && picker.y + picker.height <= 844, JSON.stringify(picker))
      await phone.screenshot({ path: `${shots}/rainver-agent-work-phone-project-picker-${suffix}.png` })
      await phone.keyboard.press('Escape')
      assert.ok(await focusSettlesOn(phone.getByRole('button', { name: 'Project', exact: true })))
      await phone.locator('[data-work-row]').first().click()
      await phone.locator('[data-role="agent"] li').first().waitFor()
      assert.equal(await phone.evaluate(() => document.documentElement.hasAttribute('data-mobile-conversation')), true)
      await phone.screenshot({ path: `${shots}/rainver-agent-work-phone-frame-detail-${suffix}.png` })
      await phone.getByRole('button', { name: en ? 'Back to list' : '返回列表' }).click()
      await phone.locator('[data-work-row]').first().waitFor()
      assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1)
      await phone.screenshot({ path: `${shots}/rainver-agent-work-phone-frame-list-${suffix}.png` })
    } finally { await phone.close() }
  }
})

test('Agent Work switches between For me and the conversation directory and opens results on demand', async () => {
  const shots = process.env.LAYOUT_SCREENSHOT_DIR ?? '/tmp'
  const writer = { room, viewer_can_write: true, other_member_names: [], agent_count: 1, agent_members: [{ agent_id: 'agent-layout', agent_name: 'Layout manager', role: 'manager' }], user_members: [] }
  const asked = work({ identity: { kind: 'session', source_id: session.id }, work_key: 'asked-key', title: 'Choose the release branch', group: 'needs_you', unread: true,
    space_id: room.space_id, project_id: project.id, project_name: project.name, visible_run_count: 1,
    runs: [workRun({ run_id: 'run-asked', agent_id: 'agent-layout', agent_name: 'Layout manager', session_id: session.id, room_id: room.id })],
    reasons: [{ kind: 'awaiting_answer', message_id: message.id, session_id: session.id, agent_id: 'agent-layout', responsible: { kind: 'user', id: 'user-layout', display_name: 'Layout tester' } }],
    read_states: [{ subject: { kind: 'message', schema_version: 1, message_id: message.id, revision: 'rev-asked' }, unread: true, manual_unread: false, read_at: null, state_version: 0 }],
    operations: [{ kind: 'open_session', space_id: room.space_id, session_id: session.id, room_id: room.id, agent_id: 'agent-layout' }] })
  const taskOnly = work({ identity: { kind: 'task', source_id: 'task-layout' }, work_key: 'task-key', title: 'Review the migration plan before Friday', group: 'needs_you', unread: false, read_states: [],
    space_id: room.space_id, project_id: project.id, project_name: project.name, runs: [], visible_run_count: 0,
    reasons: [{ kind: 'task', task_id: 'task-layout', status: 'blocked', responsible: { kind: 'user', id: 'user-layout', display_name: 'Layout tester' } }],
    operations: [{ kind: 'open_task', space_id: room.space_id, task_id: 'task-layout' }] })
  const counts = { needs_you: 2, recently_finished: 0, working: 0, waiting: 0, idle: 0 }
  const conversations = [
    { id: session.id, room_id: room.id, room_title: room.title, room_is_mainline: true, room_other_member_names: [], room_agent_count: 1, title: 'Choose the release branch',
      created_at: now, last_message_at: now, last_message_role: 'assistant', last_message_preview: 'Which branch?', message_count: 2 },
    { id: 'session-old', room_id: room.id, room_title: room.title, room_is_mainline: true, room_other_member_names: [], room_agent_count: 1, title: 'Notes from the kickoff conversation that never ran an Agent',
      created_at: now, last_message_at: null, last_message_role: null, last_message_preview: null, message_count: 0 },
    { id: 'session-task', room_id: room.id, room_title: room.title, room_is_mainline: true, room_other_member_names: [], room_agent_count: 1, title: 'Task follow-up in the release room',
      created_at: now, last_message_at: now, last_message_role: 'assistant', last_message_preview: 'Which branch?', message_count: 2 },
  ]
  // A Task's conversation: only its own question and its own Task Run, read through the conversation's gate.
  const taskQuestion = { kind: 'awaiting_answer', message_id: message.id, session_id: 'session-task', agent_id: 'agent-layout', responsible: { kind: 'user', id: 'user-layout', display_name: 'Layout tester' } }
  const taskRun = workRun({ run_id: 'run-task', agent_id: 'agent-layout', agent_name: 'Task agent', session_id: 'session-task', room_id: room.id })
  const conversationRead = sessionId => sessionId === 'session-task'
    ? { space_id: room.space_id, session_id: sessionId, reasons: [taskQuestion], task_ids: ['task-layout'], runs: [taskRun], next_cursor: null }
    : { space_id: room.space_id, session_id: sessionId, reasons: [], task_ids: [], runs: [], next_cursor: null }
  const directChats = [
    { id: 'direct-agent', space_id: room.space_id, user_id: 'user-layout', title: 'Direct chat with the layout agent', status: 'active', project_folder_id: null, project_id: null, agent_id: 'agent-layout', created_at: now, updated_at: now },
    { id: 'direct-plain', space_id: room.space_id, user_id: 'user-layout', title: null, status: 'active', project_folder_id: null, project_id: null, agent_id: null, created_at: now, updated_at: now },
  ]
  const askedMessage = { ...message, content: 'Which branch should the release use?', metadata_json: { awaiting_answer: true } }
  for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
    const phone = width === 390
    const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 820 }, isMobile: phone, hasTouch: phone, serviceWorkers: 'block' })
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      await mockApi(page, [session], [askedMessage])
      const conversationListReads = []
      await page.route('**/api/v1/**', route => {
        const url = new URL(route.request().url())
        const path = url.pathname.replace('/api/v1', '')
        if (path === `/rooms/${room.id}`) return route.fulfill({ json: writer })
        if (path === '/me/agent-attention/conversation') return route.fulfill({ json: conversationRead(url.searchParams.get('session_id')) })
        if (path === '/me/agent-attention/item/results') return route.fulfill({ json: { runs: url.searchParams.get('source_id') === session.id ? asked.runs : [], next_cursor: null } })
        if (path === '/runs/run-task/artifacts') return route.fulfill({ json: { items: [{ id: 'artifact-task', title: 'Migration plan', artifact_type: 'document' }], total: 1, limit: 100, offset: 0 } })
        if (path === '/runs/run-asked/artifacts') return route.fulfill({ json: { items: [], total: 0, limit: 100, offset: 0 } })
        if (path === '/runs/run-task') return route.fulfill({ json: run({ id: 'run-task', space_id: room.space_id, agent_id: 'agent-layout', session_id: 'session-task' }) })
        if (path === '/me/agent-attention/conversation-status') return route.fulfill({ json: statusPage(url.searchParams.getAll('conversation'), [asked, taskOnly]) })
        if (path === '/me/agent-attention') return route.fulfill({ json: workPage([asked, taskOnly], { counts }) })
        if (path === '/me/agent-attention/snapshot') return route.fulfill({ json: { type: 'attention.snapshot', seq: 1, version: 'directory', unread_count: 1, page: workPage([asked, taskOnly], { counts }), notices: [] } })
        if (path === '/me/agent-attention/item') return route.fulfill(url.searchParams.get('source_id') === session.id ? { json: asked } : { status: 404, json: { detail: 'missing' } })
        if (path === `/projects/${project.id}/conversations`) {
          conversationListReads.push(url.searchParams.get('enrol'))
          return route.fulfill({ json: { items: conversations, empty_rooms: [], total: conversations.length, limit: 50, offset: 0, viewer_can_write: true } })
        }
        if (path === '/sessions') return route.fulfill({ json: { items: directChats, total: 2, limit: 50, offset: 0 } })
        if (path === '/runs/run-asked') return route.fulfill({ json: run({ id: 'run-asked', space_id: room.space_id, agent_id: 'agent-layout', session_id: session.id }) })
        return route.fallback()
      })
      await page.goto(baseUrl + '/agent-work')
      const en = locale === 'en'
      const suffix = `${width}-${locale}-${theme}`
      // For me keeps the existing list; its tab shows distinct needs-action and unread counts.
      const forMe = page.getByRole('tab', { name: en ? /For me/ : /待我处理/ })
      await page.locator('[data-work-row]').first().waitFor()
      assert.equal(await forMe.getAttribute('aria-selected'), 'true')
      const taskRow = page.locator('[data-work-row="task-key"]')
      assert.ok(await taskRow.getByText(en ? 'Needs action' : '需要行动', { exact: true }).isVisible())
      assert.ok(await page.locator('[data-work-row="asked-key"]').getByRole('status', { name: en ? 'Unread conversation' : '对话有未读内容' }).isVisible())
      await page.screenshot({ path: `${shots}/rainver-agent-work-for-me-${suffix}.png` })
      // The directory: a single Space starts open; Projects and Direct chats expand on demand.
      await page.getByRole('tab', { name: en ? /All conversations/ : /全部会话/ }).click()
      const directory = page.getByRole('region', { name: en ? 'All conversations' : '全部会话' })
      await directory.getByRole('button', { name: new RegExp(project.name) }).click()
      await directory.getByRole('button', { name: en ? /Direct chats/ : /直接对话/ }).click()
      const askedRow = directory.locator(`[data-tree-row="${room.space_id}:${session.id}"]`)
      await askedRow.waitFor()
      await directory.locator('[data-tree-row$=":direct-plain"]').waitFor()
      assert.ok(await askedRow.getByText(en ? 'Needs action' : '需要行动', { exact: true }).isVisible())
      // Two distinct works need action in the Project: the question and the Task without a conversation.
      assert.match(await directory.getByRole('button', { name: new RegExp(project.name) }).getAttribute('aria-expanded'), /true/)
      assert.ok((await directory.getByRole('button', { name: new RegExp(project.name) }).innerText()).includes('2'))
      assert.ok(await directory.getByText(en ? 'Untitled conversation' : '未命名会话').isVisible())
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1)
      await page.screenshot({ path: `${shots}/rainver-agent-work-directory-${suffix}.png` })
      // A conversation that never ran opens on its own, at full height.
      await directory.locator('[data-tree-row$=":session-old"]').click()
      const detail = page.getByRole('complementary', { name: en ? 'Work detail' : '工作详情' })
      await detail.getByRole('heading', { name: /Notes from the kickoff/ }).waitFor()
      await detail.getByRole('textbox').first().waitFor()
      if (phone) assert.equal(await directory.isVisible(), false)
      else {
        const side = await page.evaluate(() => document.querySelector('[data-tree-row]').closest('[role="region"]').getBoundingClientRect().right <= document.querySelector('aside').getBoundingClientRect().left)
        assert.ok(side)
      }
      await page.screenshot({ path: `${shots}/rainver-agent-work-directory-open-${suffix}.png` })
      // Results on demand: nothing recorded is said plainly.
      if (phone) {
        await detail.getByRole('button', { name: en ? 'More actions' : '更多操作' }).click()
        await page.getByRole('menuitem', { name: en ? 'Outputs and options' : '成果与选项', exact: true }).click()
      } else await detail.getByRole('button', { name: en ? 'Outputs and options' : '成果与选项', exact: true }).click()
      const drawer = page.getByRole('dialog', { name: en ? 'Outputs and options' : '成果与选项', exact: true })
      await drawer.getByText(en ? 'No files or code changes were left by this work.' : '这项工作没有留下文件或代码改动。').waitFor()
      await page.screenshot({ path: `${shots}/rainver-agent-work-results-empty-${suffix}.png`, animations: 'disabled' })
      await page.keyboard.press('Escape')
      await drawer.waitFor({ state: 'hidden' })
      // Expanding the Project read it without entering it.
      assert.ok(conversationListReads.length > 0 && conversationListReads.every(value => value === 'false'))
      // A Task's conversation keeps its own question, located, and its own Task Run in Results.
      if (phone) {
        await detail.getByRole('button', { name: en ? 'Back to list' : '返回列表' }).click()
        await directory.waitFor()
      }
      await directory.locator('[data-tree-row$=":session-task"]').click()
      await detail.getByRole('heading', { name: 'Task follow-up in the release room' }).waitFor()
      await page.locator('[data-located-message]').waitFor()
      assert.ok(await detail.getByRole('button', { name: en ? 'Go to question' : '定位到问题' }).isVisible())
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1)
      await page.screenshot({ path: `${shots}/rainver-agent-work-task-conversation-${suffix}.png` })
      if (phone) {
        await detail.getByRole('button', { name: en ? 'More actions' : '更多操作' }).click()
        await page.getByRole('menuitem', { name: en ? 'Outputs and options' : '成果与选项', exact: true }).click()
      } else await detail.getByRole('button', { name: en ? 'Outputs and options' : '成果与选项', exact: true }).click()
      await drawer.getByRole('region', { name: 'Task agent' }).waitFor()
      await drawer.getByRole('link', { name: 'Migration plan' }).waitFor()
      await page.screenshot({ path: `${shots}/rainver-agent-work-task-results-${suffix}.png`, animations: 'disabled' })
      await page.keyboard.press('Escape')
      await drawer.waitFor({ state: 'hidden' })
      // Switching views keeps the open conversation.
      if (!phone) {
        await forMe.click()
        await page.locator('[data-work-row]').first().waitFor()
        assert.ok(await detail.getByRole('heading', { name: 'Task follow-up in the release room' }).isVisible())
        await page.getByRole('tab', { name: en ? /All conversations/ : /全部会话/ }).click()
      } else {
        await detail.getByRole('button', { name: en ? 'Back to list' : '返回列表' }).click()
        await directory.waitFor()
      }
      // The conversation awaiting an answer opens as its work with the question in view.
      await askedRow.click()
      await detail.getByRole('heading', { name: 'Choose the release branch' }).waitFor()
      await page.locator('[data-located-message]').waitFor()
      assert.ok(await page.locator('[data-located-message]').isVisible())
      assert.ok(await detail.getByRole('button', { name: en ? 'Go to question' : '定位到问题' }).isVisible())
      await page.screenshot({ path: `${shots}/rainver-agent-work-question-${suffix}.png` })
      if (phone) {
        await detail.getByRole('button', { name: en ? 'More actions' : '更多操作' }).click()
        await page.getByRole('menuitem', { name: en ? 'Outputs and options' : '成果与选项', exact: true }).click()
      } else await detail.getByRole('button', { name: en ? 'Outputs and options' : '成果与选项', exact: true }).click()
      await drawer.getByText(en ? 'No files or code changes were left by this work.' : '这项工作没有留下文件或代码改动。').waitFor()
      assert.equal(await page.locator('a[href*="/runs/"]').count(), 0)
      await page.screenshot({ path: `${shots}/rainver-agent-work-results-${suffix}.png`, animations: 'disabled' })
    } finally { await page.close() }
  }
})

test('Agent Work marks the exact rows while a Room send waits and clears them when it fails', async () => {
  const shots = process.env.LAYOUT_SCREENSHOT_DIR ?? '/tmp'
  const writer = { room, viewer_can_write: true, other_member_names: [], agent_count: 1, agent_members: [{ agent_id: 'agent-layout', agent_name: 'Layout manager', role: 'manager' }], user_members: [] }
  const finished = work({ identity: { kind: 'session', source_id: session.id }, work_key: 'send-key', title: 'Release notes conversation', group: 'recently_finished', unread: false, read_states: [],
    space_id: room.space_id, project_id: project.id, project_name: project.name, visible_run_count: 1,
    runs: [workRun({ run_id: 'run-done', agent_id: 'agent-layout', agent_name: 'Layout manager', session_id: session.id, room_id: room.id })],
    operations: [{ kind: 'open_session', space_id: room.space_id, session_id: session.id, room_id: room.id, agent_id: 'agent-layout' }] })
  const other = work({ identity: { kind: 'session', source_id: 'session-other' }, work_key: 'other-key', title: 'Another conversation in this Project', group: 'recently_finished', unread: false, read_states: [],
    space_id: room.space_id, project_id: project.id, project_name: project.name, runs: [], visible_run_count: 0,
    operations: [{ kind: 'open_session', space_id: room.space_id, session_id: 'session-other', room_id: room.id, agent_id: 'agent-layout' }] })
  const counts = { needs_you: 0, recently_finished: 2, working: 0, waiting: 0, idle: 0 }
  const conversations = [session.id, 'session-other'].map(id => ({ id, room_id: room.id, room_title: room.title, room_is_mainline: true, room_other_member_names: [], room_agent_count: 1,
    title: id === session.id ? 'Release notes conversation' : 'Another conversation in this Project', created_at: now, last_message_at: now, last_message_role: 'assistant', last_message_preview: 'Done', message_count: 2 }))
  for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
    const phone = width === 390
    const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 820 }, isMobile: phone, hasTouch: phone, serviceWorkers: 'block' })
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      await mockApi(page, [session], [message])
      await page.route('**/api/v1/**/execution-context', route => route.fulfill({ json: {
        summary: { session_id: session.id, state: 'initialized', can_send: true,
          host: { host_id: 'host-layout', host_name: 'Laptop', online: true, managed_workspace_available: true },
          primary: { kind: 'managed', managed_workspace_id: session.id }, attachments: [] },
        available_hosts: [], available_runtime_profiles: [], available_primary_locations: [],
      } }))
      // The send is slow, then refused: the request stays open until the case releases it.
      let release
      const held = new Promise(resolve => { release = resolve })
      await page.route('**/api/v1/**', async route => {
        const url = new URL(route.request().url())
        const path = url.pathname.replace('/api/v1', '')
        if (path === '/actions/room.message.send') { await held; return route.fulfill({ status: 500, json: { detail: 'Send failed in layout fixture' } }) }
        if (path === `/rooms/${room.id}`) return route.fulfill({ json: writer })
        if (path === '/me/agent-attention/conversation') return route.fulfill({ json: { space_id: room.space_id, session_id: url.searchParams.get('session_id'), reasons: [], task_ids: [], runs: [], next_cursor: null } })
        if (path === '/me/agent-attention/item/results') return route.fulfill({ json: { runs: [], next_cursor: null } })
        if (path === '/me/agent-attention/conversation-status') return route.fulfill({ json: statusPage(url.searchParams.getAll('conversation'), [finished, other]) })
        if (path === '/me/agent-attention') return route.fulfill({ json: workPage([finished, other], { counts }) })
        if (path === '/me/agent-attention/snapshot') return route.fulfill({ json: { type: 'attention.snapshot', seq: 1, version: 'send', unread_count: 0, page: workPage([finished, other], { counts }), notices: [] } })
        if (path === '/me/agent-attention/item') return route.fulfill({ json: url.searchParams.get('source_id') === session.id ? finished : other })
        if (path === `/projects/${project.id}/conversations`) return route.fulfill({ json: { items: conversations, empty_rooms: [], total: 2, limit: 50, offset: 0, list_version: 'send', viewer_can_write: true } })
        if (path === '/sessions') return route.fulfill({ json: { items: [], total: 0, limit: 50, offset: 0 } })
        if (path === '/runs/run-done') return route.fulfill({ json: run({ id: 'run-done', space_id: room.space_id, agent_id: 'agent-layout', session_id: session.id }) })
        return route.fallback()
      })
      await page.goto(baseUrl + '/agent-work')
      const en = locale === 'en'
      const suffix = `${width}-${locale}-${theme}`
      const sending = en ? 'Sending…' : '正在发送…'
      const row = page.locator('[data-work-row="send-key"]')
      await row.click()
      const detail = page.getByRole('complementary', { name: en ? 'Work detail' : '工作详情' })
      await detail.getByRole('heading', { name: 'Release notes conversation' }).waitFor()
      const editor = detail.getByRole('textbox').first()
      await editor.waitFor()
      await editor.click()
      await page.keyboard.type(en ? 'Please add the migration note' : '请补充迁移说明')
      const send = detail.getByRole('button', { name: en ? 'Send' : '发送', exact: true })
      await send.click()
      if (!phone) {
        // The parent entry: only the conversation's own row says it is sending, beside the open detail.
        await row.getByText(sending).waitFor()
        assert.equal(await page.locator('[data-work-row="other-key"]').getByText(sending).count(), 0)
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1)
        await page.screenshot({ path: `${shots}/rainver-agent-work-sending-for-me-${suffix}.png` })
        await page.getByRole('tab', { name: en ? /All conversations/ : /全部会话/ }).click()
        const directory = page.getByRole('region', { name: en ? 'All conversations' : '全部会话' })
        await directory.getByRole('button', { name: new RegExp(project.name) }).click()
        const treeRow = directory.locator(`[data-tree-row="${room.space_id}:${session.id}"]`)
        await treeRow.getByText(sending).waitFor()
        assert.equal(await directory.locator(`[data-tree-row="${room.space_id}:session-other"]`).getByText(sending).count(), 0)
        await page.screenshot({ path: `${shots}/rainver-agent-work-sending-directory-${suffix}.png` })
        release()
        await treeRow.getByText(sending).waitFor({ state: 'detached' })
        await page.getByRole('tab', { name: en ? /For me/ : /待我处理/ }).click()
        assert.equal(await row.getByText(sending).count(), 0)
        // The existing failure stays with the composer: the draft is kept to send again.
        assert.match(await editor.innerText().catch(() => editor.inputValue()), en ? /migration note/ : /迁移说明/)
        await page.screenshot({ path: `${shots}/rainver-agent-work-send-failed-${suffix}.png` })
      } else {
        // On a phone the list is hidden while the conversation is open; the destination shows the send.
        await page.screenshot({ path: `${shots}/rainver-agent-work-sending-phone-${suffix}.png` })
        release()
        await page.waitForTimeout(200)
        await detail.getByRole('button', { name: en ? 'Back to list' : '返回列表' }).click()
        await row.waitFor()
        assert.equal(await row.getByText(sending).count(), 0)
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1)
        await page.screenshot({ path: `${shots}/rainver-agent-work-send-failed-phone-${suffix}.png` })
      }
    } finally { await page.close() }
  }
})

test('Agent Work keeps a long title and every status readable in a crowded narrow row', async () => {
  const shots = process.env.LAYOUT_SCREENSHOT_DIR ?? '/tmp'
  const writer = { room, viewer_can_write: true, other_member_names: [], agent_count: 1, agent_members: [{ agent_id: 'agent-layout', agent_name: 'Layout manager', role: 'manager' }], user_members: [] }
  const held = workRun({ run_id: 'run-held', agent_id: 'agent-layout', agent_name: 'Layout manager', status: 'waiting_for_review', turn_state: 'blocked', session_id: session.id, room_id: room.id, ended_at: null, started_at: now })
  const live = workRun({ run_id: 'run-live', agent_id: 'agent-review', agent_name: 'Reviewer', status: 'running', turn_state: 'working', session_id: session.id, room_id: room.id, ended_at: null, started_at: now })
  const reason = { kind: 'authorization', run_id: 'run-held', authorization_request_id: 'auth-layout', responsible: { kind: 'user', id: 'user-layout', display_name: 'Layout tester' } }
  const request = { id: 'auth-layout', space_id: room.space_id, run_id: 'run-held', agent_id: 'agent-layout', instructed_by_user_id: 'user-layout', policy_decision_record_id: 'pdr-layout',
    action_id: 'project.files.write', policy_action: 'write', project_id: project.id, resource_kind: null, resource_id: null, reason: 'Write the release notes file',
    status: 'pending', resulting_action_grant_id: null, decided_by_user_id: null, requested_at: now, decided_at: null, approver: 'space_owner' }
  const counts = { needs_you: 2, recently_finished: 0, working: 0, waiting: 0, idle: 0 }
  for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 820]) {
    const phone = width === 390
    const en = locale === 'en'
    const title = en
      ? 'Prepare the quarterly migration rollout notes for every regional team and confirm the database maintenance window'
      : '为每个区域团队准备季度迁移发布说明，并确认数据库维护窗口与回滚步骤的最终安排'
    // The open conversation's own work, and a Task holding the same decision that stays in the list unread.
    const own = work({ identity: { kind: 'session', source_id: session.id }, work_key: 'crowded-session', title, group: 'needs_you', unread: true, read_states: [],
      space_id: room.space_id, project_id: project.id, project_name: project.name, runs: [held, live], reasons: [reason], visible_run_count: 2,
      operations: [{ kind: 'open_session', space_id: room.space_id, session_id: session.id, room_id: room.id, agent_id: 'agent-layout' }] })
    // The fixture's unread result stays real in the data; the row shows it only once nothing runs.
    const task = work({ identity: { kind: 'task', source_id: 'task-layout' }, work_key: 'crowded-task', title, group: 'needs_you', unread: true,
      space_id: room.space_id, project_id: project.id, project_name: project.name, runs: [held, live, workRun()], reasons: [reason], visible_run_count: 3,
      operations: [{ kind: 'open_task', space_id: room.space_id, task_id: 'task-layout' }] })
    const listing = { items: [{ id: session.id, room_id: room.id, room_title: room.title, room_is_mainline: true, room_other_member_names: [], room_agent_count: 2,
      title, created_at: now, last_message_at: now, last_message_role: 'assistant', last_message_preview: 'Waiting', message_count: 2 }],
      empty_rooms: [], total: 1, limit: 50, offset: 0, list_version: 'crowded', viewer_can_write: true }
    const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 760 }, isMobile: phone, hasTouch: phone, serviceWorkers: 'block' })
    let release = () => {}
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      await holdTurnStreams(page, ['run-live'])
      await mockApi(page, [session], [message])
      await page.route('**/api/v1/**/execution-context', route => route.fulfill({ json: {
        summary: { session_id: session.id, state: 'initialized', can_send: true,
          host: { host_id: 'host-layout', host_name: 'Laptop', online: true, managed_workspace_available: true },
          primary: { kind: 'managed', managed_workspace_id: session.id }, attachments: [] },
        available_hosts: [], available_runtime_profiles: [], available_primary_locations: [],
      } }))
      // The decision is slow: it stays open until the case releases it, then fails.
      const decided = new Promise(resolve => { release = resolve })
      await page.route('**/api/v1/**', async route => {
        const url = new URL(route.request().url())
        const path = url.pathname.replace('/api/v1', '')
        if (path === '/authorization-requests/auth-layout/approve') { await decided; return route.fulfill({ status: 500, json: { detail: 'Decision failed in layout fixture' } }) }
        if (path === `/rooms/${room.id}`) return route.fulfill({ json: writer })
        if (path === '/me/agent-attention/conversation') return route.fulfill({ json: { space_id: room.space_id, session_id: url.searchParams.get('session_id'), reasons: [reason], task_ids: [], runs: [held, live], next_cursor: null } })
        if (path === '/me/agent-attention/item/results') return route.fulfill({ json: { runs: [], next_cursor: null } })
        if (path === '/me/agent-attention/conversation-status') return route.fulfill({ json: statusPage(url.searchParams.getAll('conversation'), [own, task]) })
        if (path === '/me/agent-attention') return route.fulfill({ json: workPage([own, task], { counts }) })
        if (path === '/me/agent-attention/snapshot') return route.fulfill({ json: { type: 'attention.snapshot', seq: 1, version: 'crowded', unread_count: 0, page: workPage([own, task], { counts }), notices: [] } })
        if (path === '/me/agent-attention/item') return route.fulfill({ json: url.searchParams.get('source_id') === session.id ? own : task })
        if (path === `/projects/${project.id}/conversations`) return route.fulfill({ json: listing })
        if (path === '/sessions') return route.fulfill({ json: { items: [], total: 0, limit: 50, offset: 0 } })
        if (path === '/runs/run-held/authorization-requests') return route.fulfill({ json: [request] })
        if (path === '/runs/run-live/authorization-requests') return route.fulfill({ json: [] })
        if (path === '/runs/run-held') return route.fulfill({ json: run({ id: 'run-held', space_id: room.space_id, agent_id: 'agent-layout', session_id: session.id, status: 'waiting_for_review', ended_at: null }) })
        if (path === '/runs/run-live') return route.fulfill({ json: run({ id: 'run-live', space_id: room.space_id, agent_id: 'agent-review', session_id: session.id, status: 'running', ended_at: null }) })
        if (path === '/runs/run-held/turn') return route.fulfill({ json: turn({ run_id: 'run-held', state: 'blocked', parts: [] }) })
        if (path === '/runs/run-live/turn') return route.fulfill({ json: turn({ run_id: 'run-live', state: 'working', parts: [] }) })
        return route.fallback()
      })
      await page.goto(baseUrl + '/agent-work')
      const suffix = `${width}-${locale}-${theme}`
      const labels = { approving: en ? 'Submitting decision…' : '正在提交审批…', needs: en ? 'Needs action' : '需要行动', unread: en ? 'Unread conversation' : '对话有未读内容', running: en ? 'Conversation running' : '对话运行中' }
      /** Title keeps a readable width and every status sits inside the row, with nothing overflowing the page. */
      const assertReadable = async (row, expected) => {
        for (const text of expected) await row.getByText(text, { exact: true }).first().waitFor()
        await row.getByRole('status', { name: labels.running }).first().waitFor()
        // Real unread results are waiting, but not while an Agent of this row still runs: one activity mark, no unread.
        assert.equal(await row.locator('[data-activity]').count(), 1)
        assert.equal(await row.getByRole('status', { name: labels.unread }).count(), 0)
        const box = await row.evaluate(element => {
          const bounds = element.getBoundingClientRect()
          const heading = element.querySelector('[data-row-heading]')
          const titleBox = heading.firstElementChild.getBoundingClientRect()
          const parts = [...heading.querySelectorAll('[data-row-statuses] [role="status"], [data-row-statuses] [data-local-activity], [data-row-statuses] > span:not(:has(*))')].map(part => part.getBoundingClientRect())
          return { row: { left: bounds.left, right: bounds.right }, title: titleBox.width, parts: parts.map(part => ({ left: part.left, right: part.right, width: part.width })),
            overflow: document.documentElement.scrollWidth - innerWidth }
        })
        assert.ok(box.title >= 120, `title keeps a readable width (${box.title}px)`)
        for (const part of box.parts) assert.ok(part.width > 0 && part.left >= box.row.left - 1 && part.right <= box.row.right + 1, `status stays inside the row: ${JSON.stringify(part)} in ${JSON.stringify(box.row)}`)
        assert.ok(box.overflow <= 1, `no horizontal overflow (${box.overflow}px)`)
        // The running indicator shares its line with another status rather than wrapping alone.
        const alone = await row.evaluate(element => {
          const spinner = element.querySelector('[data-row-statuses] svg[role="status"]')
          if (!spinner) return false
          const top = spinner.getBoundingClientRect().top
          return ![...element.querySelectorAll('[data-row-statuses] > *, [data-row-statuses] > * > *')]
            .some(other => !other.contains(spinner) && other !== spinner && Math.abs(other.getBoundingClientRect().top - top) < 12)
        })
        assert.equal(alone, false, 'running indicator is not orphaned on its own line')
      }
      const taskRow = page.locator('[data-work-row="crowded-task"]')
      if (!phone) {
        await page.locator('[data-work-row="crowded-session"]').click()
        const detail = page.getByRole('complementary', { name: en ? 'Work detail' : '工作详情' })
        await detail.getByRole('button', { name: en ? 'Approve authorization' : '批准授权' }).first().click()
        // Narrow desktop: the list column beside the open detail carries the whole set at once.
        await assertReadable(taskRow, [labels.approving, labels.needs])
        await taskRow.screenshot({ path: `${shots}/rainver-agent-work-crowded-row-${suffix}.png` })
        await page.screenshot({ path: `${shots}/rainver-agent-work-crowded-for-me-${suffix}.png` })
        await page.getByRole('tab', { name: en ? /All conversations/ : /全部会话/ }).click()
        const directory = page.getByRole('region', { name: en ? 'All conversations' : '全部会话' })
        const projectLevel = directory.getByRole('button', { name: new RegExp(project.name) })
        if (await projectLevel.getAttribute('aria-expanded') === 'false') await projectLevel.click()
        const treeRow = directory.locator(`[data-tree-row="${room.space_id}:${session.id}"]`)
        await assertReadable(treeRow, [labels.approving, labels.needs])
        await page.screenshot({ path: `${shots}/rainver-agent-work-crowded-directory-${suffix}.png` })
        release()
        await treeRow.getByText(labels.approving).waitFor({ state: 'detached' })
        assert.ok(await treeRow.getByText(labels.needs).isVisible())
      } else {
        // Phone: the list is full width and hidden while a detail is open (a pending hint ends with
        // its surface), so it shows the crowded server state; the narrow desktop column is narrower.
        await assertReadable(taskRow, [labels.needs])
        await page.screenshot({ path: `${shots}/rainver-agent-work-crowded-phone-${suffix}.png` })
        await page.getByRole('tab', { name: en ? /All conversations/ : /全部会话/ }).click()
        const directory = page.getByRole('region', { name: en ? 'All conversations' : '全部会话' })
        const projectLevel = directory.getByRole('button', { name: new RegExp(project.name) })
        if (await projectLevel.getAttribute('aria-expanded') === 'false') await projectLevel.click()
        const treeRow = directory.locator(`[data-tree-row="${room.space_id}:${session.id}"]`)
        await assertReadable(treeRow, [labels.needs])
        await page.screenshot({ path: `${shots}/rainver-agent-work-crowded-directory-phone-${suffix}.png` })
      }
    } finally { release(); await page.close() }
  }
})

/** Parts of `selector`'s box hidden by the viewport or any clipping ancestor (px per side). */
async function clipping(page, selector) {
  return page.evaluate(selector => {
    const element = document.querySelector(selector)
    if (!element) return { missing: selector }
    const box = element.getBoundingClientRect()
    const clip = { left: 0, top: 0, right: innerWidth, bottom: innerHeight }
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent)
      if (!/(auto|scroll|hidden|clip)/.test(style.overflowX + style.overflowY)) continue
      const rect = parent.getBoundingClientRect()
      clip.left = Math.max(clip.left, rect.left); clip.top = Math.max(clip.top, rect.top)
      clip.right = Math.min(clip.right, rect.right); clip.bottom = Math.min(clip.bottom, rect.bottom)
    }
    return { left: Math.max(0, clip.left - box.left), right: Math.max(0, box.right - clip.right), top: Math.max(0, clip.top - box.top), bottom: Math.max(0, box.bottom - clip.bottom) }
  }, selector)
}
const unclipped = clip => !clip.missing && clip.left <= 1 && clip.right <= 1 && clip.top <= 1 && clip.bottom <= 1

test('Agent Work keeps focus, breakpoints, the Since calendar and crowded detail actions usable', async () => {
  const shots = process.env.LAYOUT_SCREENSHOT_DIR ?? '/tmp'
  const writer = { room, viewer_can_write: true, other_member_names: [], agent_count: 1, agent_members: [{ agent_id: 'agent-layout', agent_name: 'Layout manager', role: 'manager' }], user_members: [] }
  // A long list, so returning from a phone detail must keep scroll as well as focus.
  const waiting = Array.from({ length: 24 }, (_, index) => work({ title: `Waiting dependency ${index + 1}`, work_key: `waiting-${index}`, group: 'waiting',
    space_id: room.space_id, project_id: project.id,
    identity: { kind: 'run', source_id: `run-waiting-${index}` }, unread: false, read_states: [] }))
  // Every header action at once: conversation, Task, two Proposals and Mark unread.
  const crowded = work({ ...item, work_key: 'crowded-key', title: 'Coordinate the reviewer handoff and publication checklist for the quarterly report',
    operations: [...item.operations, { kind: 'open_task', space_id: room.space_id, task_id: 'task-layout' }],
    reasons: ['proposal-a', 'proposal-b'].map(proposal_id => ({ kind: 'proposal', proposal_id, responsible: { kind: 'user', id: 'user', display_name: 'Reader' } })),
    read_states: [{ subject: { kind: 'proposal', schema_version: 1, proposal_id: 'proposal-a', revision: 'rev-a' }, unread: true, manual_unread: false, read_at: null, state_version: 0 }] })
  // Only one link (the conversation) and no Mark unread: wide panes keep it inline and need no menu.
  const single = work({ ...item, work_key: 'single-key', title: 'Single link review', group: 'waiting', identity: { kind: 'session', source_id: 'single-source' }, unread: false, read_states: [] })
  const items = [crowded, ...waiting, single]
  const counts = { needs_you: 0, recently_finished: 1, working: 0, waiting: waiting.length + 1, idle: 0 }
  const open = async (page, { width, height, locale = 'en', theme = 'dark', touch = false }) => {
    await page.setViewportSize({ width, height })
    await page.addInitScript(({ locale, theme }) => {
      localStorage.setItem('rainver:locale', locale)
      localStorage.setItem('rainver:theme', theme)
    }, { locale, theme })
    await mockApi(page)
    await page.route('**/api/v1/**', route => {
      const url = new URL(route.request().url())
      const path = url.pathname.replace('/api/v1', '')
      if (path === `/rooms/${room.id}`) return route.fulfill({ json: writer })
      // Showing a proposal reads it; without an answer the page takes the refusal for lost access.
      if (path === '/me/agent-attention/read-state') {
        const { subject, state_version, action } = route.request().postDataJSON()
        const unread = action === 'unread'
        return route.fulfill({ json: { subject, unread, manual_unread: unread, read_at: unread ? null : '2026-10-20T12:00:00Z', state_version: state_version + 1 } })
      }
      if (path === '/me/agent-attention/item') return route.fulfill({ json: items.find(candidate => candidate.identity.source_id === url.searchParams.get('source_id')) ?? crowded })
      if (path === '/me/agent-attention') return route.fulfill({ json: workPage(items, { counts }) })
      if (path === '/me/agent-attention/snapshot') return route.fulfill({ json: { type: 'attention.snapshot', seq: 1, version: 'focus', unread_count: 0, page: workPage(items, { counts }), notices: [] } })
      return route.fallback()
    })
    await page.goto(baseUrl + '/agent-work')
    await page.locator('[data-work-row]').first().waitFor()
  }
  const focused = page => page.evaluate(() => ({ row: document.activeElement?.getAttribute('data-work-row') ?? null, label: document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.trim() ?? null,
    inDetail: Boolean(document.activeElement?.closest('aside')) }))

  for (const locale of ['en', 'zh-CN']) {
    const en = locale === 'en'
    const back = en ? 'Back to list' : '返回列表'
    // Phone, keyboard: Enter hands focus to the detail; Escape returns to the same row with the list scroll kept.
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' })
    try {
      await open(phone, { width: 390, height: 844, locale })
      const list = phone.getByRole('region', { name: en ? 'Work list' : '工作列表' })
      const target = phone.locator('[data-work-row="waiting-17"]')
      await target.scrollIntoViewIfNeeded()
      const scrollTop = await list.evaluate(element => element.scrollTop)
      assert.ok(scrollTop > 0, String(scrollTop))
      await target.click()
      await phone.waitForFunction(() => document.activeElement?.matches('aside [data-detail-title]'))
      await phone.getByRole('button', { name: back }).click()
      await target.waitFor()
      await target.focus()
      await phone.keyboard.press('Enter')
      await phone.getByRole('button', { name: back }).waitFor()
      await phone.waitForFunction(() => document.activeElement?.closest('aside [data-mobile-conversation-header]'))
      let now = await focused(phone)
      assert.ok(now.inDetail && now.label === back, JSON.stringify(now))
      await phone.keyboard.press('Escape')
      await target.waitFor()
      now = await focused(phone)
      assert.equal(now.row, 'waiting-17', JSON.stringify(now))
      assert.equal(await list.evaluate(element => element.scrollTop), scrollTop)

      // Phone conversation spans the detail: no side or bottom clipping of transcript or composer.
      await phone.locator('[data-work-row="crowded-key"]').scrollIntoViewIfNeeded()
      await phone.locator('[data-work-row="crowded-key"]').click()
      await phone.locator('aside [data-conversation-composer]').waitFor()
      const edges = await phone.evaluate(() => {
        const aside = document.querySelector('aside').getBoundingClientRect()
        const log = document.querySelector('aside [role="log"]').getBoundingClientRect()
        return { left: log.left - aside.left, right: aside.right - log.right }
      })
      assert.ok(Math.abs(edges.left) <= 1 && Math.abs(edges.right) <= 1, JSON.stringify(edges))
      for (const selector of ['aside [role="log"]', 'aside [data-conversation-composer]']) {
        const clip = await clipping(phone, selector)
        assert.ok(unclipped(clip), `${selector} ${JSON.stringify(clip)}`)
      }
      // The phone menu holds every action and stays within the viewport.
      await phone.getByRole('button', { name: en ? 'More actions' : '更多操作' }).click()
      const menu = phone.getByRole('menu')
      await menu.getByRole('menuitem', { name: en ? 'Open Task' : '打开 Task' }).waitFor()
      // Refresh, Results, Mark unread and the four links.
      assert.equal(await menu.getByRole('menuitem').count(), 7)
      assert.ok(unclipped(await clipping(phone, '[role="menu"]')))
      await phone.keyboard.press('Escape')
      await phone.getByRole('button', { name: back }).click()
      await phone.locator('[data-work-row="crowded-key"]').waitFor()
      assert.equal((await focused(phone)).row, 'crowded-key')
    } finally { await phone.close() }

    // Since calendar: a selectable, unclipped calendar on a phone, a short desktop and the narrowest two-column list.
    for (const viewport of [{ width: 390, height: 844, touch: true }, { width: 390, height: 520, touch: true }, { width: 1280, height: 560 }, { width: 768, height: 600 }]) {
      const page = await browser.newPage({ viewport, isMobile: viewport.touch, hasTouch: viewport.touch, serviceWorkers: 'block' })
      try {
        await open(page, { ...viewport, locale })
        const filters = page.getByRole('button', { name: en ? /Filters/ : /筛选/ })
        if (await filters.getAttribute('aria-expanded') === 'false') await filters.click()
        await page.getByRole('button', { name: en ? 'Window' : '时间窗口' }).click()
        await page.getByRole('option', { name: en ? 'History' : '历史工作' }).click()
        const since = page.getByRole('button', { name: en ? 'Since' : '起始日期', exact: true })
        await since.click()
        const calendar = page.getByRole('dialog', { name: en ? 'Since' : '起始日期' })
        await calendar.waitFor()
        await calendar.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {}))))
        // Every weekday column and both month controls are reachable inside the viewport.
        const clip = await clipping(page, '[role="dialog"]')
        const fits = await calendar.evaluate(element => element.scrollHeight <= element.clientHeight + 1 || getComputedStyle(element).overflowY === 'auto')
        assert.ok(unclipped(clip) && fits, `${JSON.stringify(viewport)} ${JSON.stringify(clip)}`)
        await page.screenshot({ path: `${shots}/rainver-agent-work-since-open-${viewport.width}x${viewport.height}-${locale}.png` })
        await calendar.getByRole('button', { name: en ? 'Next month' : '下个月' }).click()
        await calendar.getByRole('button', { name: en ? 'Previous month' : '上个月' }).click()
        const day = calendar.locator('[data-date$="-15"]')
        await day.scrollIntoViewIfNeeded()
        const date = await day.getAttribute('data-date')
        await day.click()
        await calendar.waitFor({ state: 'detached' })
        assert.notEqual(await since.textContent(), en ? 'Choose a date' : '选择日期')
        // Selecting returns focus to exactly the Since trigger, not just any labelled control.
        assert.ok(await since.evaluate(element => element === document.activeElement), `${date} ${JSON.stringify(await focused(page))}`)
        // Escape inside the calendar closes it and also returns to the Since trigger.
        await since.click()
        await calendar.waitFor()
        assert.ok(await calendar.evaluate(element => element.contains(document.activeElement)))
        await page.keyboard.press('Escape')
        await calendar.waitFor({ state: 'detached' })
        assert.ok(await since.evaluate(element => element === document.activeElement), JSON.stringify(await focused(page)))
        // History and the start date both count, with readable text for the number.
        assert.match(await filters.evaluate(element => element.textContent), en ? /2 active/ : /已启用 2 项/)
        await page.screenshot({ path: `${shots}/rainver-agent-work-since-${viewport.width}x${viewport.height}-${locale}.png` })
      } finally { await page.close() }
    }
  }

  // Breakpoint: JS and CSS switch together at md (48rem), including while a detail stays open across it.
  const edge = await browser.newPage({ viewport: { width: 768, height: 900 }, serviceWorkers: 'block' })
  try {
    await open(edge, { width: 768, height: 900 })
    const state = () => edge.evaluate(() => {
      const list = document.querySelector('[role="region"][aria-label="Work list"]')
      return { listShown: Boolean(list?.getClientRects().length), mobileHeader: Boolean(document.querySelector('aside [data-mobile-conversation-header]')),
        mobileMode: document.documentElement.hasAttribute('data-mobile-conversation') }
    })
    await edge.locator('[data-work-row="crowded-key"]').click()
    await edge.locator('aside h2').waitFor()
    assert.deepEqual(await state(), { listShown: true, mobileHeader: false, mobileMode: false })
    // Narrow two-column detail: the title keeps its width; secondary links move into More actions.
    const header = await edge.evaluate(() => {
      const title = document.querySelector('aside h2').getBoundingClientRect()
      const row = document.querySelector('aside h2').parentElement
      return { title: title.width, overflow: row.scrollWidth - row.clientWidth, inlineLinks: row.querySelectorAll('a').length, overflowPage: document.documentElement.scrollWidth - innerWidth }
    })
    assert.ok(header.title >= 150 && header.overflow <= 1 && header.overflowPage <= 1 && header.inlineLinks === 0, JSON.stringify(header))
    // Icon-only actions in the narrow pane keep their names and show them as tooltips.
    // The list is beside the detail, so the desktop header has no Back.
    assert.equal(await edge.locator('aside').getByRole('button', { name: 'Back to list', exact: true }).count(), 0)
    for (const name of ['Mark unread and return', 'More actions']) {
      const button = edge.getByRole('button', { name, exact: true })
      assert.ok(await button.isVisible(), name)
      assert.equal(await button.getAttribute('title'), name)
    }
    await edge.getByRole('button', { name: 'More actions' }).click()
    const menu = edge.getByRole('menu')
    for (const name of ['Open full conversation', 'Open Task']) await menu.getByRole('menuitem', { name }).waitFor()
    assert.equal(await menu.getByRole('menuitem', { name: 'Review Proposal' }).count(), 2)
    assert.ok(unclipped(await clipping(edge, '[role="menu"]')))
    await menu.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {}))))
    await edge.screenshot({ path: `${shots}/rainver-agent-work-desktop-768-menu.png` })
    await edge.keyboard.press('Escape')
    await edge.setViewportSize({ width: 767, height: 900 })
    await edge.waitForFunction(() => document.querySelector('aside [data-mobile-conversation-header]'))
    assert.deepEqual(await state(), { listShown: false, mobileHeader: true, mobileMode: true })
    await edge.setViewportSize({ width: 768, height: 900 })
    await edge.waitForFunction(() => !document.querySelector('aside [data-mobile-conversation-header]'))
    assert.deepEqual(await state(), { listShown: true, mobileHeader: false, mobileMode: false })
    // Crossing 48rem in both directions: a focused control the switch removes or
    // hides hands focus to the same action, else More actions or Back (the
    // phone's Back widens to the opened row); other focus stays where it is.
    const active = () => edge.evaluate(() => {
      const element = document.activeElement
      return { label: element?.getAttribute('aria-label') ?? element?.textContent?.trim().slice(0, 60) ?? null, phone: Boolean(element?.closest('[data-mobile-conversation-header]')),
        header: Boolean(element?.closest('[data-detail-action]')), composer: Boolean(element?.closest('aside [data-conversation-composer]')), row: element?.getAttribute('data-work-row') ?? null, body: element === document.body }
    })
    const cross = async width => {
      await edge.setViewportSize({ width, height: 900 })
      await edge.waitForFunction(phone => Boolean(document.querySelector('aside [data-mobile-conversation-header]')) === phone, width < 768)
      await edge.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    }
    const desktopAction = name => edge.locator(`aside [data-detail-action]:not([data-mobile-conversation-header] *)`).and(edge.getByRole('button', { name, exact: true }))
    const phoneAction = name => edge.locator('aside [data-mobile-conversation-header]').getByRole('button', { name, exact: true })
    for (const [from, to] of [['Mark unread and return', 'More actions'], ['More actions', 'More actions']]) {
      await desktopAction(from).focus()
      await cross(767)
      assert.deepEqual(await active(), { label: to, phone: true, header: true, composer: false, row: null, body: false }, `${from} → phone`)
      await cross(768)
      const back = await active()
      assert.ok(back.header && !back.phone && back.label === 'More actions', `${from} → desktop ${JSON.stringify(back)}`)
    }
    await cross(767)
    await phoneAction('Back to list').focus()
    await cross(768)
    assert.equal((await active()).row, 'crowded-key', 'phone Back → desktop opened row')
    await cross(767)
    await phoneAction('More actions').focus()
    await cross(768)
    assert.equal((await active()).label, 'More actions')
    // A list row hidden by the phone layout hands focus to the detail's Back.
    await edge.locator('[data-work-row="crowded-key"]').focus()
    await cross(767)
    assert.deepEqual(await active(), { label: 'Back to list', phone: true, header: true, composer: false, row: null, body: false })
    // Focus that the switch keeps (the composer) is never moved, in either direction.
    const composer = edge.locator('aside [data-conversation-composer] textarea, aside [data-conversation-composer] [contenteditable="true"]').first()
    await composer.focus()
    await cross(768)
    assert.ok((await active()).composer, JSON.stringify(await active()))
    await cross(767)
    assert.ok((await active()).composer, JSON.stringify(await active()))
    await cross(768)
    // Wide desktop keeps the first link inline beside Mark unread; the rest stay in the menu.
    await edge.setViewportSize({ width: 1280, height: 900 })
    await edge.getByRole('link', { name: 'Open full conversation' }).waitFor()
    const wide = await edge.evaluate(() => {
      const row = document.querySelector('aside h2').parentElement
      return { title: document.querySelector('aside h2').getBoundingClientRect().width, overflow: row.scrollWidth - row.clientWidth, inlineLinks: row.querySelectorAll('a').length }
    })
    assert.ok(wide.title >= 200 && wide.overflow <= 1 && wide.inlineLinks === 1, JSON.stringify(wide))
    await edge.screenshot({ path: `${shots}/rainver-agent-work-desktop-1280-crowded.png` })
    // Narrowing the pane below 640px moves the focused inline link into More actions, and focus with it;
    // Mark unread keeps its focus while its label turns into an icon.
    const narrowPane = async width => {
      await edge.setViewportSize({ width, height: 900 })
      await edge.waitForFunction(inline => Boolean(document.querySelector('aside [data-detail-action^="link:"]')) === inline, width >= 1280)
      await edge.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    }
    await edge.getByRole('link', { name: 'Open full conversation' }).focus()
    await narrowPane(900)
    assert.deepEqual(await active(), { label: 'More actions', phone: false, header: true, composer: false, row: null, body: false })
    await narrowPane(1280)
    assert.equal((await active()).label, 'More actions')
    await edge.getByRole('button', { name: 'Mark unread and return', exact: true }).focus()
    await narrowPane(900)
    assert.equal((await active()).label, 'Mark unread and return')
    // A single link: its menu item and inline link share one action name, so widening
    // across 640px from the focused menu item focuses that same inline link and the menu disappears.
    await edge.locator('[data-work-row="single-key"]').click()
    await edge.getByRole('heading', { name: 'Single link review' }).waitFor()
    await edge.getByRole('button', { name: 'More actions', exact: true }).click()
    const singleItem = edge.getByRole('menu').getByRole('menuitem', { name: 'Open full conversation' })
    await singleItem.focus()
    assert.equal(await edge.getByRole('menu').getByRole('menuitem').count(), 1)
    assert.ok(await singleItem.evaluate(element => element === document.activeElement && element.getAttribute('data-detail-action') === 'link:conversation'))
    await narrowPane(1280)
    await edge.waitForFunction(() => !document.querySelector('[data-detail-menu], [role="menu"]'))
    await edge.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)))
    const single = await edge.evaluate(() => {
      const element = document.activeElement
      return { tag: element?.tagName, action: element?.getAttribute('data-detail-action'), inHeader: Boolean(element?.closest('aside') && !element.closest('[role="menu"]')),
        text: element?.textContent?.trim(), menus: document.querySelectorAll('[role="menu"], [data-detail-menu]').length,
        more: document.querySelectorAll('aside [data-detail-action="more"]').length, inline: document.querySelectorAll('aside [data-detail-action="link:conversation"]').length }
    })
    assert.deepEqual(single, { tag: 'A', action: 'link:conversation', inHeader: true, text: 'Open full conversation', menus: 0, more: 0, inline: 1 })
  } finally { await edge.close() }
})

test('Host Antigravity own installation shows the update action', async () => {
  const hostId = 'host-antigravity'
  const runtime = 'acp_antigravity_acp'
  const entry = { id: 'antigravity-acp', name: 'Google Antigravity', version: '1.5.11' }
  mkdirSync('/tmp/host-antigravity-update', { recursive: true })
  for (const [locale, theme, width] of [['en', 'dark', 390], ['zh-CN', 'light', 1280]]) {
    const context = await browser.newContext({ viewport: { width, height: 1000 }, serviceWorkers: 'block' })
    const page = await context.newPage()
    try {
      await page.addInitScript(({locale, theme}) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      await mockApi(page)
      await page.route('**/api/v1/**', async route => {
        const path = new URL(route.request().url()).pathname.replace('/api/v1', '')
        if (path === '/hosts') return route.fulfill({json:{items:[{
          id: hostId, owner_user_id: 'user-layout', machine_id: 'machine-antigravity', name: 'Laptop', kind: 'remote',
          status: 'online', platform: 'linux', last_heartbeat_at: now, capabilities_json: {
            runtimes: [], antigravity_own_updates: true, installations: { [runtime]: [{ id: 'own', version: '1.5.2', logged_in: true, options: null }] },
          },
        }]}})
        if (path === '/hosts/runtime-definitions') return route.fulfill({json:{items:[{
          runtime_key: runtime, registry_id: entry.id, display_name: entry.name, command: 'agy', remote_eligible: true,
          latest_managed_version: '1.5.10',
        }]}})
        if (path === '/acp-agents/registry') return route.fulfill({json:{items:[entry]}})
        if (path === '/acp-agents' || path === `/hosts/${hostId}/usage` || path === `/hosts/${hostId}/tool-operations`) {
          return route.fulfill({json:{items:[]}})
        }
        return route.fallback()
      })
      await page.goto(`${baseUrl}/spaces/${room.space_id}/command-center`)
      const host = page.getByTestId(`host-agents-${hostId}`)
      const row = host.getByTestId(`host-agent-${hostId}-${runtime}`)
      const label = locale === 'en' ? 'Install managed' : '安装受管版'
      await row.getByText(`${label} 1.5.10`, {exact:true}).waitFor()
      await host.getByRole('button', {name:'Add agent…', exact:true}).click()
      await row.getByText(`${label} 1.5.11`, {exact:true}).waitFor()
      assert.equal(await row.getByRole('button', {name:'Update own Google Antigravity on Laptop'}).isEnabled(), true)
      await host.getByRole('list', {name: locale === 'en' ? 'Agent catalog' : 'Agent 目录'}).getByText(entry.name).waitFor()
      await page.evaluate(() => document.fonts.ready)
      await host.screenshot({path:`/tmp/host-antigravity-update/${locale}-${theme}-${width}.png`,animations:'disabled'})
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    } finally { await context.close() }
  }
})

test('Host Agent catalog keeps installed Agents first and upgrades the selected release', async () => {
  const {mkdir}=await import('node:fs/promises');await mkdir('/tmp/host-agent-catalog',{recursive:true})
  for(const locale of ['en','zh-CN'])for(const theme of ['dark','light'])for(const width of [390,1280]){
    const context=await browser.newContext({viewport:{width,height:1000},serviceWorkers:'block'}),page=await context.newPage();let current='1.2.3',previous='1.0.0',writes=0
    // Install and rollback are durable Host commands: the POST admits one, its status read carries the frozen result.
    const commands={},admit=(kind,result)=>{const id=`catalog-command-${writes}`;commands[id]={id,space_id:room.space_id,host_id:'host-catalog',kind,job_id:`job-${id}`,result};return{status:'succeeded',data:{...commands[id],result:undefined,status:'pending'}}}
    const agent={id:'goose',name:'goose',version:'2.0.0',description:'Research agent / 研究助手',distribution:{kind:'npx',package:'goose-acp@2.0.0',args:[],env:{}}}
    try{
      await page.addInitScript(({locale,theme})=>{localStorage.setItem('rainver:locale',locale);localStorage.setItem('rainver:theme',theme)},{locale,theme})
      await mockApi(page)
      await page.route('**/api/v1/**',async route=>{
        const path=new URL(route.request().url()).pathname.replace('/api/v1','');let data
        if(path==='/me')data={id:'user-layout',name:'Tester',email:'layout@example.test',default_space_id:room.space_id,instance_role:'admin',is_instance_admin:true}
        else if(path==='/hosts')data={items:[{id:'host-catalog',owner_user_id:'user-layout',machine_id:'machine-catalog',name:'Laptop',kind:'remote',status:'online',platform:'linux',last_heartbeat_at:now,capabilities_json:{runtimes:[],versions:{},installations:{acp_goose:[{id:`managed:${current}`,version:current,rollback_version:previous,logged_in:false}]}}}]}
        else if(path==='/hosts/runtime-definitions')data={items:[{runtime_key:'acp_goose',registry_id:'goose',display_name:'goose',command:'goose',remote_eligible:true,latest_managed_version:'2.0.0'}]}
        else if(path==='/acp-agents/registry')data={items:[{...agent,id:'alpha',name:'A new research agent / 新的研究助手'},agent]}
        else if(path==='/acp-agents')data={items:[{...agent,runtime_key:'acp_goose',version:'1.2.3',installed_on:[{host_id:'host-catalog',name:'Laptop'}]}]}
        else if(path==='/hosts/host-catalog/usage')data={items:[]}
        else if(path==='/hosts/host-catalog/installations/acp_goose/rollback'){writes++;current='1.2.3';previous=null;data=admit('runtime_rollback',{ok:true,installation:'managed:1.2.3',host_id:'host-catalog',runtime_key:'acp_goose',error:null})}
        else if(path==='/hosts/host-catalog/installations/acp_goose'){assert.equal(route.request().method(),'POST');assert.equal(route.request().postDataJSON().expected_version,'2.0.0');writes++;previous=current;current='2.0.0';data=admit('runtime_install',{ok:true,installation:'managed:2.0.0',host_id:'host-catalog',runtime_key:'acp_goose',error:null})}
        else if(path.startsWith('/hosts/host-catalog/commands/')){const command=commands[decodeURIComponent(path.split('/').pop())];data={...command,status:'succeeded',error:null,created_at:now,updated_at:now}}
        else return route.fallback()
        return route.fulfill({json:data})
      })
      await page.goto(`${baseUrl}/spaces/${room.space_id}/command-center`)
      const host=page.getByTestId('host-agents-host-catalog');await host.getByRole('button',{name:'Add agent…',exact:true}).click()
      const list=host.getByRole('list',{name:locale==='en'?'Agent catalog':'Agent 目录',exact:true});await list.getByText('goose',{exact:true}).waitFor()
      assert.equal(await list.locator('li').first().getAttribute('data-registry-agent'),'goose')
      assert.equal(await list.locator('li').count(),2)
      await page.evaluate(()=>document.fonts.ready);await host.getByTestId('host-add-agent-host-catalog').scrollIntoViewIfNeeded()
      await page.screenshot({path:`/tmp/host-agent-catalog/${width}-${theme}-${locale}-before.png`,animations:'disabled'})
      await list.getByRole('button',{name:locale==='en'?'Upgrade goose on Laptop':'升级 Laptop 上的 goose',exact:true}).click()
      await list.getByText(locale==='en'?'2.0.0 · Available 2.0.0':'2.0.0 · 可用 2.0.0',{exact:true}).waitFor()
      assert.equal(await list.getByRole('button',{name:/Upgrade|升级/}).count(),0);assert.equal(writes,1)
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false)
      await page.screenshot({path:`/tmp/host-agent-catalog/${width}-${theme}-${locale}-after.png`,animations:'disabled'})
      assert.equal(await host.getByRole('button',{name:locale==='en'?'Roll back to 1.2.3':'回退到 1.2.3',exact:true}).count(),0)
      await host.getByRole('button',{name:locale==='en'?'More for goose on Laptop':'Laptop 上 goose 的更多操作',exact:true}).click()
      await page.getByRole('menuitem',{name:locale==='en'?'Version management':'版本管理',exact:true}).click()
      const dialog=page.getByRole('dialog',{name:locale==='en'?'Version management · goose':'版本管理 · goose',exact:true})
      await dialog.waitFor();await page.screenshot({path:`/tmp/host-agent-catalog/${width}-${theme}-${locale}-versions.png`,animations:'disabled'})
      await dialog.getByRole('button',{name:locale==='en'?'Roll back to 1.2.3':'回退到 1.2.3',exact:true}).click()
      await list.getByText(locale==='en'?'1.2.3 · Available 2.0.0':'1.2.3 · 可用 2.0.0',{exact:true}).waitFor()
      assert.equal(writes,2)
      await dialog.waitFor({state:'hidden'})
      await host.getByRole('button',{name:locale==='en'?'More for goose on Laptop':'Laptop 上 goose 的更多操作',exact:true}).click()
      await page.getByRole('menuitem',{name:locale==='en'?'Version management':'版本管理',exact:true}).click()
      await dialog.getByText(locale==='en'?'No previous version retained':'没有保留的上一版本',{exact:true}).waitFor()

    }finally{await context.close()}
  }
})


// ADR 0036: the owner's application-update card in the Room where they asked, with its scope and what it runs on chosen
// on the card in two levels — an Agent with one runtime profile, then that configuration's model: an unavailable
// configuration names why once, every model its picker offers is listed under it, accepting waits for a
// saved model, choosing another configuration clears it again, and it fits a phone.
test('Room application-update card shows its scope, explains unavailable configurations once and accepts only after a configuration and its model are saved', async () => {
  const shots = process.env.ROOM_LAYOUT_SHOTS ?? '/tmp/rainver-room-gmail-execution-shots'
  mkdirSync(shots, { recursive: true })
  const card = { action_id: 'source.gmail.application_updates.propose', proposal_id: 'card-apps', proposal_type: 'gmail_digest_create', status: 'proposed',
    title: 'Automatic application updates from Gmail · layout@example.test',
    summary: 'Mailbox layout@example.test: in the background, the Agent and model you choose on this card checks new inbox and sent mail from acceptance and records facts on the matching application — interviews, deadlines and correspondence. No Agent and model is chosen yet: choose one that can run it before accepting.',
    risk_level: 'high', decidable_by_user_id: 'user-layout', scope: { project_id: project.id } }
  const reply = { ...message, id: 'message-apps', sender_agent_id: 'agent-layout', content: 'I drafted the card for automatic application updates.' }
  const configuration = (extra) => ({ agent_id: 'agent-layout', agent_name: 'Layout Agent', agent_kind: 'standard', runtime_profile_id: 'profile-codex', profile_name: 'Codex on Laptop',
    runtime_key: 'codex_cli', backend_mode: 'runtime_native', available: false, reason: 'host_offline', models: [], omitted_models: 0, models_cursor: null, ...extra })
  const saved = { agent_id: 'assistant', runtime_profile_id: 'profile-provider', model: 'provider-large-2026' }
  const options = (selected, summary) => ({ status: 'succeeded', data: { proposal_id: 'card-apps', applies: true, selected, summary, next_cursor: null, card_revision: (selected ? 'b' : 'a').repeat(64),
    scope: { mailbox_email: 'layout@example.test', include_sent: true, effects: ['interview', 'deadline', 'contact'], results_to: 'room', room_title: 'Admissions planning', reader_names: ['Layout User', 'Peer Reviewer'], reader_count: 2 },
    configurations: [
      configuration({}),
      configuration({ agent_id: 'agent-other', agent_name: 'Research Agent', runtime_profile_id: 'profile-other', profile_name: 'Shared Host', runtime_key: 'claude_code', reason: 'host_not_owner' }),
      configuration({ agent_id: 'agent-paired', agent_name: 'Paired Agent', runtime_profile_id: 'profile-paired', profile_name: 'Provider on Laptop', runtime_key: 'opencode', backend_mode: 'model_provider', reason: 'provider_unsupported' }),
      configuration({ agent_id: 'agent-folder', agent_name: 'Folder Agent', runtime_profile_id: 'profile-folder', profile_name: 'Provider in Project folder', runtime_key: 'opencode', backend_mode: 'model_provider', reason: 'provider_endpoint_missing' }),
      configuration({ agent_id: 'assistant', agent_name: 'Project Assistant', agent_kind: 'system_assistant', runtime_profile_id: 'profile-provider', profile_name: 'Team provider',
        runtime_key: 'opencode', backend_mode: 'model_provider', available: true, reason: null, models: [{ model: 'provider-large-2026', name: null }] }),
      configuration({ agent_id: 'agent-writer', agent_name: 'Writer', runtime_profile_id: 'profile-writer', profile_name: 'My laptop', runtime_key: 'claude_code', available: true, reason: null,
        models: [{ model: 'synthetic-full-model-a', name: null }, { model: 'opus', name: 'Opus' }], omitted_models: 3, models_cursor: '2.b3B1cw' }),
    ] } })
  for (const [width, locale, theme] of [[1280, 'en', 'light'], [390, 'zh-CN', 'dark'], [390, 'en', 'light'], [1280, 'zh-CN', 'dark']]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 }, serviceWorkers: 'block' })
    try {
      await page.addInitScript(([locale, theme]) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, [locale, theme])
      await mockApi(page)
      const posts = []
      let chosen = false
      await page.route('**/api/v1/**', async route => {
        const request = route.request(), path = new URL(request.url()).pathname.replace('/api/v1', '')
        if (request.method() !== 'GET') posts.push(path)
        if (path.endsWith('/messages')) return route.fulfill({ json: { ...pageOf([{ ...reply, metadata_json: { action_previews: [card] } }]), queued: [] } })
        if (path === '/proposals/card-apps') return route.fulfill({ json: { id: 'card-apps', status: 'pending', expired: false } })
        if (path === '/queries/source.gmail.application_updates.execution_options') return route.fulfill({ json: options(chosen ? saved : null, card.summary) })
        if (path === '/actions/source.gmail.application_updates.select_execution') {
          chosen = true
          return route.fulfill({ json: options(saved,
            card.summary.replace('the Agent and model you choose on this card', 'Project Assistant on provider-large-2026 (Team provider)').replace(' No Agent and model is chosen yet: choose one that can run it before accepting.', '')) })
        }
        return route.fallback()
      })
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      await page.getByText('I drafted the card for automatic application updates.').waitFor()
      const previews = page.getByTestId('previews-message-apps')
      const box = previews.getByTestId('gmail-application-execution')
      await box.waitFor()
      const en = locale === 'en'
      await box.getByText(en ? 'Mailbox: layout@example.test' : '邮箱：layout@example.test', { exact: true }).waitFor()
      await box.getByText(en ? /new inbox and sent mail/ : /新收到和新发送的邮件/).waitFor()
      await box.getByText(en ? /application email correspondence/ : /申请邮件联络记录/).waitFor()
      await box.getByText(en ? /Layout Agent · Codex on Laptop: its execution Host is offline/ : /Layout Agent · Codex on Laptop：其执行 Host 离线/).waitFor()
      await box.getByText(en ? /Research Agent · Shared Host: its runtime is on another person/ : /Research Agent · Shared Host：其运行时在他人的 Host 上/).waitFor()
      await box.getByText(en ? /Paired Agent · Provider on Laptop: this runtime cannot be bound to a ModelProvider/ : /Paired Agent · Provider on Laptop：该运行时不能绑定 ModelProvider/).waitFor()
      await box.getByText(en ? /Folder Agent · Provider in Project folder: its ModelProvider has no compatible endpoint/ : /Folder Agent · Provider in Project folder：其 ModelProvider 没有该运行时所需的兼容端点/).waitFor()
      // Each unavailable configuration is named once; no model level is shown before a configuration is chosen.
      assert.equal(await box.getByText(en ? /its runtime is on another person/ : /其运行时在他人的 Host 上/).count(), 1)
      const configLevel = box.getByRole('button', { name: en ? 'Agent and runtime' : 'Agent 与运行配置', exact: true })
      const modelLevel = box.getByRole('button', { name: en ? 'Model' : '模型', exact: true })
      assert.equal(await modelLevel.count(), 0)
      const accept = previews.getByRole('button', { name: en ? 'Accept' : '接受', exact: true })
      assert.equal(await accept.isDisabled(), true)
      await page.evaluate(() => document.fonts.ready)
      const fits = async () => {
        const fit = await previews.evaluate(el => ({ right: el.getBoundingClientRect().right, scroll: el.scrollWidth, client: el.clientWidth, viewport: innerWidth }))
        assert.ok(fit.right <= fit.viewport + 1 && fit.scroll <= fit.client + 1, JSON.stringify(fit))
      }
      await fits()
      await previews.screenshot({ path: `${shots}/${locale}-${theme}-${width}-unchosen.png` })
      // First level: a configuration. Nothing is saved yet, and the card still cannot be accepted.
      await configLevel.click()
      await page.getByRole('option', { name: en ? 'Project Assistant (Assistant) · Team provider' : 'Project Assistant（系统助手） · Team provider' }).click()
      await modelLevel.waitFor()
      assert.equal(await accept.isDisabled(), true)
      await fits()
      await previews.screenshot({ path: `${shots}/${locale}-${theme}-${width}-configuration.png` })
      // Second level: its model, saved on the card; then it can be accepted.
      await modelLevel.click()
      await page.getByRole('option', { name: 'provider-large-2026', exact: true }).click()
      await previews.getByText(/Project Assistant on provider-large-2026 \(Team provider\)/).waitFor()
      await page.waitForFunction(() => { const b = [...document.querySelectorAll('[data-testid="previews-message-apps"] button')].find(x => /^(Accept|接受)$/.test(x.textContent?.trim() ?? '')); return b && !b.disabled })
      await fits()
      await previews.screenshot({ path: `${shots}/${locale}-${theme}-${width}-chosen.png` })
      await page.screenshot({ path: `${shots}/${locale}-${theme}-${width}-room.png` })
      // Another configuration clears the model shown and blocks accepting again.
      await configLevel.click()
      await page.getByRole('option', { name: 'Writer · My laptop' }).click()
      assert.match((await modelLevel.textContent()) ?? '', en ? /Choose a model/ : /选择模型/)
      assert.equal(await accept.isDisabled(), true)
      // Its further models are counted and reachable from here.
      await box.getByText(en ? '3 more models of this runtime are not shown yet.' : '该运行配置另有 3 个模型尚未显示。', { exact: true }).waitFor()
      await box.getByRole('button', { name: en ? 'Show more models' : '显示更多模型', exact: true }).waitFor()
      await fits()
      await previews.screenshot({ path: `${shots}/${locale}-${theme}-${width}-switched.png` })
      assert.deepEqual(posts.filter(path => path !== '/me/agent-attention/views'), ['/actions/source.gmail.application_updates.select_execution'])
    } finally { await page.close() }
  }
})

test('Proposal detail and the private Agent chat offer the application-update choice to its owner only, on standalone and combined cards', async () => {
  const shots = process.env.ROOM_LAYOUT_SHOTS ?? '/tmp/rainver-proposal-gmail-execution-shots'
  mkdirSync(shots, { recursive: true })
  const summary = 'Mailbox layout@example.test: in the background, Project Assistant on provider-large-2026 (Team provider) checks new inbox and sent mail from acceptance and records facts on the matching application — interviews, deadlines and correspondence.'
  // What GET /proposals/:id returns for a strict Gmail card: no owner in its payload, so owner_user_id is the row's own.
  const dto = (id, proposalType, owner) => ({
    id, space_id: room.space_id, user_id: owner, project_folder_id: null, source_session_id: null, source_task_id: null, source_run_id: 'run-apps',
    created_by_run_id: 'run-apps', proposal_type: proposalType, target_scope: '', target_namespace: '', memory_type: '',
    proposed_title: proposalType === 'gmail_setup' ? 'Gmail for this Project · layout@example.test' : 'Automatic application updates from Gmail · layout@example.test',
    title_parts: null, proposed_content: '', rationale: '', status: 'pending', risk_level: 'high', urgency: 'normal', visibility: 'private', preview: false,
    review_deadline: null, expires_at: null, expired: false, created_at: now, decided_at: null, resulting_memory_id: null, owner_user_id: owner,
    subject_user_id: null, sensitivity_level: null, access_level: null, provenance_entries: null, source_activity_id: null, grant_id: null,
    required_approver_user_id: null, required_approver_user_ids: null, requires_approval_type: null, egress_approval_status: null, egress_approval_id: null,
    project_id: project.id, target_memory_id: null, chosen_on_card: true,
  })
  const options = id => ({ status: 'succeeded', data: { proposal_id: id, applies: true, selected: { agent_id: 'assistant', runtime_profile_id: 'profile-provider', model: 'provider-large-2026' },
    summary, next_cursor: null, card_revision: 'c'.repeat(64),
    scope: { mailbox_email: 'layout@example.test', include_sent: true, effects: ['interview', 'deadline', 'contact'], results_to: 'private', room_title: null, reader_names: [], reader_count: 0 },
    configurations: [{ agent_id: 'assistant', agent_name: 'Project Assistant', agent_kind: 'system_assistant', runtime_profile_id: 'profile-provider', profile_name: 'Team provider',
      runtime_key: 'opencode', backend_mode: 'model_provider', available: true, reason: null, models: [{ model: 'provider-large-2026', name: null }], omitted_models: 0, models_cursor: null }] } })
  const cards = { 'card-apps': dto('card-apps', 'gmail_digest_create', 'user-layout'), 'card-setup': dto('card-setup', 'gmail_setup', 'user-layout'),
    'card-other': dto('card-other', 'gmail_digest_create', 'user-other') }
  const chatSession = { ...session, id: 'session-private', room_id: null, title: 'Private chat' }
  const chatCard = { action_id: 'source.gmail.application_updates.propose', proposal_id: 'card-apps', proposal_type: 'gmail_digest_create', status: 'proposed',
    title: cards['card-apps'].proposed_title, summary, risk_level: 'high', decidable_by_user_id: 'user-layout', scope: { project_id: project.id } }
  const chatReply = { ...message, id: 'message-private-apps', session_id: chatSession.id, sender_agent_id: 'agent-layout', content: 'I drafted the card for automatic application updates.',
    metadata_json: { action_previews: [chatCard] } }
  const agent = { id: 'agent-layout', space_id: room.space_id, name: 'Layout Agent', agent_kind: 'standard', status: 'active', description: null, created_at: now, updated_at: now }
  const fits = async locator => {
    const fit = await locator.evaluate(el => ({ right: el.getBoundingClientRect().right, scroll: el.scrollWidth, client: el.clientWidth, viewport: innerWidth }))
    assert.ok(fit.right <= fit.viewport + 1 && fit.scroll <= fit.client + 1, JSON.stringify(fit))
  }
  for (const [width, locale, theme] of [[1280, 'en', 'light'], [390, 'zh-CN', 'dark']]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 }, serviceWorkers: 'block' })
    const en = locale === 'en'
    try {
      await page.addInitScript(([locale, theme]) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, [locale, theme])
      await mockApi(page)
      const queried = []
      await page.route('**/api/v1/**', async route => {
        const url = new URL(route.request().url()), path = url.pathname.replace('/api/v1', '')
        const card = path.startsWith('/proposals/') ? cards[path.slice('/proposals/'.length)] : null
        if (card) return route.fulfill({ json: card })
        if (path === '/queries/source.gmail.application_updates.execution_options') {
          const id = JSON.parse(url.searchParams.get('input') ?? '{}').proposal_id
          queried.push(id)
          return route.fulfill({ json: options(id) })
        }
        if (path === `/agents/${agent.id}`) return route.fulfill({ json: agent })
        if (path === `/projects/${project.id}/agents/${agent.id}`) return route.fulfill({ json: { agent_id: agent.id, project_id: project.id, status: 'active' } })
        if (path === `/sessions/${chatSession.id}/messages`) return route.fulfill({ json: [chatReply] })
        if (path === `/sessions/${chatSession.id}`) return route.fulfill({ json: chatSession })
        if (path.startsWith(`/agents/${agent.id}/conversation-backends`)) return route.fulfill({ json: { options: [], selected_runtime_profile_id: null, session_config: [] } })
        if (path === '/hosts') return route.fulfill({ json: { items: [] } })
        return route.fallback()
      })
      for (const id of ['card-apps', 'card-setup']) {
        await page.goto(`${baseUrl}/spaces/${room.space_id}/proposals/${id}`)
        const box = page.getByTestId('gmail-application-execution')
        await box.waitFor()
        await page.getByText(summary).first().waitFor()
        await box.getByText(en ? /application email correspondence/ : /申请邮件联络记录/).waitFor()
        // The same control as in conversation: the saved choice is echoed on both levels.
        assert.match((await box.getByRole('button', { name: en ? 'Agent and runtime' : 'Agent 与运行配置', exact: true }).textContent()) ?? '', /Project Assistant.*Team provider/)
        assert.match((await box.getByRole('button', { name: en ? 'Model' : '模型', exact: true }).textContent()) ?? '', /provider-large-2026/)
        await page.waitForFunction(() => { const b = [...document.querySelectorAll('button')].find(x => /^(Accept|接受)$/.test(x.textContent?.trim() ?? '')); return b && !b.disabled })
        await page.evaluate(() => document.fonts.ready)
        await fits(page.locator('main').first())
        await page.screenshot({ path: `${shots}/${locale}-${theme}-${width}-detail-${id}.png`, animations: 'disabled', fullPage: true })
      }
      await page.goto(`${baseUrl}/spaces/${room.space_id}/proposals/card-other`)
      await page.getByText(en ? /Only the mailbox owner chooses the Agent and model/ : /只有邮箱所有者/).waitFor()
      assert.equal(await page.getByTestId('gmail-application-execution').count(), 0)
      // The detail page's decision buttons are not translated yet.
      assert.equal(await page.getByRole('button', { name: 'Accept', exact: true }).isDisabled(), true)
      await page.screenshot({ path: `${shots}/${locale}-${theme}-${width}-detail-not-owner.png`, animations: 'disabled', fullPage: true })
      assert.deepEqual(queried, ['card-apps', 'card-setup'])
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/agents/${agent.id}/chat?session=${chatSession.id}`)
      await page.getByText('I drafted the card for automatic application updates.').waitFor()
      const chatBox = page.getByTestId('gmail-application-execution')
      await chatBox.waitFor()
      await chatBox.getByText(en ? /application email correspondence/ : /申请邮件联络记录/).waitFor()
      await page.waitForFunction(() => { const b = [...document.querySelectorAll('[data-testid="gmail-application-execution"]')].length && [...document.querySelectorAll('button')].find(x => /^(Accept|接受)$/.test(x.textContent?.trim() ?? '')); return b && !b.disabled })
      await page.evaluate(() => document.fonts.ready)
      await fits(chatBox)
      await page.screenshot({ path: `${shots}/${locale}-${theme}-${width}-private-chat.png`, animations: 'disabled' })
    } finally { await page.close() }
  }
})

test('Room fills the desktop area and scrolls long conversation lists internally', async () => {
  const shots = process.env.ROOM_LAYOUT_SHOTS ?? '/tmp/rainver-room-height-shots'
  mkdirSync(shots, { recursive: true })
  for (const [locale, theme] of [['en', 'light'], ['zh-CN', 'dark']]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 }, serviceWorkers: 'block' })
    try {
      await page.addInitScript(([locale, theme]) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, [locale, theme])
      await mockApi(page, [session, ...Array.from({ length: 80 }, (_, i) => ({ ...session, id: `extra-${i}`, title: `Conversation ${i}` }))])
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}`)
      await page.getByRole('navigation', { name: locale === 'en' ? 'Conversations' : '对话' }).getByRole('button').first().waitFor()
      await page.screenshot({ path: `${shots}/${locale}-${theme}-entry.png` })
      await page.getByRole('navigation', { name: locale === 'en' ? 'Conversations' : '对话' }).getByRole('button').first().click()
      await page.locator('[data-role="agent"] li').first().waitFor()
      for (const [width, height] of [[1024, 800], [1280, 1000], [1920, 1400]]) {
        await page.setViewportSize({ width, height })
        await page.evaluate(() => document.fonts.ready)
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        const nav = page.getByRole('navigation', { name: 'Conversations', exact: true })
        const metrics = await nav.evaluate(el => {
          const area = document.querySelector('[data-project-area-content]')
          const chat = document.querySelector('main[aria-label="Conversation"]')
          const card = chat.firstElementChild
          return { areaBottom: area.getBoundingClientRect().bottom, chatBottom: card.getBoundingClientRect().bottom,
            navBottom: el.getBoundingClientRect().bottom, chatHeight: card.clientHeight,
            client: el.clientHeight, scroll: el.scrollHeight, areaClient: area.clientHeight, areaScroll: area.scrollHeight,
            documentHeight: document.documentElement.scrollHeight, viewport: innerHeight }
        })
        assert.ok(metrics.scroll > metrics.client + 100, JSON.stringify(metrics))
        assert.ok(metrics.areaBottom - metrics.chatBottom >= 0 && metrics.areaBottom - metrics.chatBottom <= 24, JSON.stringify(metrics))
        assert.ok(metrics.navBottom <= metrics.chatBottom + 1, JSON.stringify(metrics))
        if (width >= 1280) assert.ok(metrics.chatBottom - metrics.navBottom <= 12, JSON.stringify(metrics))
        assert.ok(metrics.areaScroll <= metrics.areaClient + 1, JSON.stringify(metrics))
        assert.ok(metrics.documentHeight <= metrics.viewport + 1, JSON.stringify(metrics))
        if (height === 1400) assert.ok(metrics.chatHeight > 1000, JSON.stringify(metrics))
        await nav.evaluate(el => { el.scrollTop = el.scrollHeight })
        assert.ok(await nav.evaluate(el => el.scrollTop > 0))
        await nav.getByRole('button').last().scrollIntoViewIfNeeded()
        await page.screenshot({ path: `${shots}/${locale}-${theme}-${width}.png` })
      }
      await page.setViewportSize({ width: 390, height: 900 })
      await page.locator('main[aria-label="Conversation"]').scrollIntoViewIfNeeded()
      await page.screenshot({ path: `${shots}/${locale}-${theme}-390.png` })
    } finally { await page.close() }
  }
})

for (const [width, locale, theme] of [[1280, 'en', 'dark'], [1280, 'zh-CN', 'light'], [390, 'en', 'light'], [390, 'zh-CN', 'dark']]) {
  test(`short Project sidecar keeps setup and message entry reachable (${width} ${locale} ${theme})`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 520 }, serviceWorkers: 'block' })
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
        localStorage.setItem('project.sidecar.project-layout.open', 'true')
      }, { locale, theme })
      await mockApi(page)
      await page.route('**/api/v1/projects/*/mainline-room', route => route.fulfill({ json: { room, viewer_can_write: true } }))
      await page.route('**/api/v1/sessions/*/execution-context', route => route.fulfill({ json: {
        summary: { session_id: session.id, state: 'uninitialized', host: null, runtime: null, primary: null,
          attachments: [], dispatch_locked: false, can_send: false, blocked_reason: null },
        available_hosts: [], available_runtime_profiles: [], available_primary_locations: [],
      } }))
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/files`)
      if (width < 1024) await page.getByRole('button', { name: locale === 'en' ? 'Open Project chat' : '打开项目对话', exact: true }).click()
      const sidecar = page.getByTestId('project-chat-sidecar')
      const entry=sidecar.getByRole('button',{name:locale==='en'?/Conversation settings ·/:/对话设置 ·/})
      await entry.waitFor()
      const editor=sidecar.locator('[contenteditable="true"]').first()
      await editor.waitFor();await editor.fill('Keep this draft visible')
      await entry.click()
      const dialog=page.getByRole('dialog')
      await dialog.getByRole('tab',{name:locale==='en'?'Runtime environment':'运行环境'}).click()
      const confirm=dialog.getByRole('button',{name:locale==='en'?'Confirm execution context':'确认执行上下文',exact:true})
      await confirm.scrollIntoViewIfNeeded()
      const box=await confirm.boundingBox();assert.ok(box.y>=0&&box.y+box.height<=520)
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      await editor.fill('Keep this draft visible')
      await editor.press('Tab')
      assert.equal(await editor.textContent(), 'Keep this draft visible')
      await page.screenshot({ path: `/tmp/rainver-layout-shots/sidecar-short-${width}-${locale}-${theme}.png` })
    } finally { await page.close() }
  })
}

test('Room quota clocks pair the composer reading with its own reset and open per-window detail', async () => {
  const shots = process.env.QUOTA_CLOCK_SHOTS ?? '/tmp/rainver-quota-clocks'
  mkdirSync(shots, { recursive: true })
  for (const locale of ['en', 'zh-CN']) for (const theme of ['light', 'dark']) for (const width of [390, 900, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 820 }, serviceWorkers: 'block', hasTouch: width < 1024 })
    try {
      page.setDefaultTimeout(8000)
      await page.clock.setFixedTime(new Date('2026-11-06T12:00:00Z'))
      await page.addInitScript(([locale, theme]) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, [locale, theme])
      await mockApi(page, [session], [{ ...message, content: locale === 'en' ? 'The weekly report is ready for review.' : '本周报告已经整理好，可以查看了。' }])
      const checked_at = '2026-11-06T12:00:00Z'
      await page.route('**/quota', route => route.fulfill({ json: { warn_pct: 80, reserve_pct: 100, holds: [], logins: [{
        account_label: 'Cursor', login_key: 'cursor', checked_at, window: null,
        display_windows: [
          { id: 'cursor_billing_cycle', label: 'Billing cycle', group: 'account', utilization: 68,
            starts_at: '2026-10-30T12:00:00Z', resets: 'Resets 2026-11-27T12:00:00Z', checked_at },
        ],
      }, {
        account_label: 'Claude Code', login_key: 'demo', checked_at, window: null,
        display_windows: [
          { id: 'five_hour', label: 'Session', group: 'account', utilization: 93, resets: '2026-11-06T11:57:00Z', checked_at: '2026-11-06T11:44:00Z' },
          { id: 'week', label: 'Weekly', group: 'account', utilization: 36, resets: 'Resets 2026-11-09T12:00:00Z', checked_at },
        ],
      }] } }))
      await page.route('**/retrieval', route => route.fulfill({ json: { enabled: false, preferred_domains: [] } }))
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      const button = page.getByRole('button', { name: locale === 'en' ? 'Usage: 68% used' : '用量: 已用 68%' })
      await button.waitFor()
      assert.match(await button.getAttribute('title'), /25%/)
      const prefix = `${shots}/${locale}-${theme}-${width}`
      await page.screenshot({ path: prefix + '.png', animations: 'disabled' })
      await button.click()
      const detail = page.getByRole('dialog', { name: locale === 'en' ? 'Usage' : '用量', exact: true })
      await detail.getByText(locale === 'en' ? '· 21d' : '· 21天', { exact: true }).waitFor()
      await detail.getByText(locale === 'en' ? '· awaiting a reading' : '· 等待新读数', { exact: true }).waitFor()
      await detail.getByText(locale === 'en' ? '· 3d' : '· 3天', { exact: true }).waitFor()
      await detail.getByRole('button', { name: 'Claude Code', exact: true }).click()
      await detail.getByText(/Previous: 93% used|上期已用 93%/).waitFor()
      assert.ok(await detail.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
      await page.screenshot({ path: prefix + '-detail.png', animations: 'disabled' })
      await page.keyboard.press('Escape')
      await detail.waitFor({ state: 'hidden' })
    } finally { await page.close() }
  }
})

test('Room usage reads the conversation\'s MiniMax plan once on entry and shows it beside native logins', async () => {
  const shots = process.env.PLAN_USAGE_SHOTS ?? '/tmp/rainver-conversation-plan'
  mkdirSync(shots, { recursive: true })
  for (const locale of ['en', 'zh-CN']) for (const theme of ['light', 'dark']) for (const width of [390, 900, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 820 }, serviceWorkers: 'block', hasTouch: width < 1024 })
    try {
      page.setDefaultTimeout(8000)
      await page.clock.setFixedTime(new Date('2026-11-06T12:00:00Z'))
      await page.addInitScript(([locale, theme]) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, [locale, theme])
      await mockApi(page, [session], [{ ...message, content: locale === 'en' ? 'The weekly report is ready for review.' : '本周报告已经整理好，可以查看了。' }])
      const checked_at = '2026-11-06T12:00:00Z'
      let planReads = 0
      await page.route('**/quota', route => route.fulfill({ json: { warn_pct: 80, reserve_pct: 100, holds: [], logins: [{
        account_label: 'Claude Code · Laptop', login_key: 'claude', checked_at, window: null, agent_ids: ['agent-review'],
        display_windows: [{ id: 'five_hour', label: 'Session', group: 'account', utilization: 41, resets: '2026-11-06T14:00:00Z', checked_at }],
      }], plan_sources: [
        { key: 'provider:plan-mini', state: 'available', provider_id: 'plan-mini', label: 'My MiniMax Token Plan', agent_ids: ['agent-layout', 'agent-code'], via: ['cli_link', 'model_provider'] },
        { key: 'copy:desk', state: 'unlinked', provider_id: null, label: 'MiniMax Code · Desk', agent_ids: ['agent-desk'], via: [] },
      ] } }))
      await page.route('**/providers/plan-mini/plan-usage', route => {
        assert.equal(route.request().method(), 'POST')
        planReads += 1
        return route.fulfill({ json: { status: 'succeeded', data: { id: `plan-${planReads}`, space_id: room.space_id, kind: 'provider_plan_usage_refresh', job_id: 'job-plan', status: 'pending' } } })
      })
      await page.route('**/system/commands/**', route => route.fulfill({ json: { id: 'plan-1', space_id: room.space_id, kind: 'provider_plan_usage_refresh', job_id: 'job-plan',
        status: 'succeeded', error: null, created_at: checked_at, updated_at: checked_at,
        result: { provider_id: 'plan-mini', checked_at, windows: [
          { id: 'session-0', label: '5h', used_pct: 72, resets_at: '2026-11-06T15:00:00Z' },
          { id: 'week-0', label: '7d', used_pct: 18, resets_at: '2026-11-10T12:00:00Z' },
        ] } } }))
      await page.route('**/retrieval', route => route.fulfill({ json: { enabled: false, preferred_domains: [] } }))
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      // Entering the conversation reads the plan; the composer's ring follows the highest current window.
      const button = page.getByRole('button', { name: locale === 'en' ? 'Usage: 72% used' : '用量: 已用 72%' })
      await button.waitFor()
      assert.equal(planReads, 1)
      const prefix = `${shots}/${locale}-${theme}-${width}`
      await page.screenshot({ path: prefix + '.png', animations: 'disabled' })
      await button.click()
      const detail = page.getByRole('dialog', { name: locale === 'en' ? 'Usage' : '用量', exact: true })
      await detail.getByText('My MiniMax Token Plan').waitFor()
      await detail.getByRole('button', { name: 'My MiniMax Token Plan', exact: true }).click()
      await detail.getByText(locale === 'en' ? /API plan · your CLI copy/ : /API 套餐 · 你为 CLI 副本/).waitFor()
      await detail.getByRole('link', { name: locale === 'en' ? 'Manage on the Usage page' : '在用量页管理' }).waitFor()
      assert.match(await detail.innerText(), /18%/)
      assert.ok(await detail.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
      await page.screenshot({ path: prefix + '-detail.png', animations: 'disabled' })
      const hint = detail.getByText(locale === 'en' ? /has no quota reader/ : /没有额度读取/)
      await hint.scrollIntoViewIfNeeded()
      await page.screenshot({ path: prefix + '-hint.png', animations: 'disabled' })
      // A refresh right after the entry reading reuses it; reopening asks the vendor nothing.
      await detail.getByRole('button', { name: locale === 'en' ? 'Refresh plan' : '刷新套餐' }).click()
      await page.keyboard.press('Escape')
      await detail.waitFor({ state: 'hidden' })
      await button.click()
      await page.keyboard.press('Escape')
      assert.equal(planReads, 1)
    } finally { await page.close() }
  }
})

for (const [locale, theme, workDetail] of [
  ['en', 'dark', false], ['zh-CN', 'light', false],
  ['en', 'light', true], ['zh-CN', 'dark', true],
]) {
  test(`Quota warning keeps dismissal centered at the right edge and clear of launchers (${locale} ${theme})`, async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 }, serviceWorkers: 'block' })
    try {
      await page.addInitScript(([locale, theme]) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, [locale, theme])
      await mockApi(page)
      await page.route('**/quota', route => route.fulfill({ json: { warn_pct: 70, reserve_pct: 100, holds: [], logins: [{
        account_label: 'Codex CLI · server-desktop-test', login_key: 'layout-quota',
        window: { kind: 'week', utilization: 70, resets_at: new Date(Date.now() + 3_600_000).toISOString() },
        checked_at: new Date().toISOString(),
      }] } }))
      if (workDetail) {
        await page.route(`**/api/v1/rooms/${room.id}`, route => route.fulfill({ json: {
          room, viewer_can_write: true, other_member_names: [], agent_count: 1,
          agent_members: [{ agent_id: 'agent-layout', agent_name: 'Layout manager', role: 'manager' }], user_members: [],
        } }))
        await page.goto(baseUrl + '/agent-work')
        await page.locator('[data-work-row]').first().click()
        await page.locator('html[data-conversation-seam]').waitFor()
      } else await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      const warning = page.getByTestId('conversation-quota-line')
      await warning.waitFor()
      for (const width of (workDetail ? [1920, 390, 900, 1280] : [1920, 1280, 900, 390])) {
        await page.setViewportSize({ width, height: width === 900 ? 520 : 1000 })
        await page.evaluate(() => document.fonts.ready)
        await warning.scrollIntoViewIfNeeded()
        const geometry = await warning.evaluate(el => {
          const banner = el.getBoundingClientRect()
          const content = el.firstElementChild.getBoundingClientRect()
          const close = el.querySelector('button').getBoundingClientRect()
          const composer = el.closest('[data-conversation-composer]')
          const launchers = [...document.querySelectorAll('[data-floating-launcher]')]
            .map(button => button.getBoundingClientRect()).filter(box => box.width > 0)
          return {
            delta: Math.abs((content.top + content.bottom - close.top - close.bottom) / 2),
            rightGap: banner.right - close.right,
            widthGap: composer.clientWidth - banner.width - parseFloat(getComputedStyle(composer).paddingLeft)
              - parseFloat(getComputedStyle(composer).paddingRight),
            fits: el.scrollWidth <= el.clientWidth + 1,
            launchers: launchers.length,
            clear: launchers.every(box => box.bottom <= banner.top || box.left >= banner.right || box.right <= banner.left),
          }
        })
        const info = JSON.stringify({ width, ...geometry })
        assert.ok(geometry.delta <= 1 && Math.abs(geometry.widthGap) <= 1, info)
        assert.ok(geometry.rightGap >= 0 && geometry.rightGap <= 8, info)
        assert.ok(geometry.fits, 'wrapped warning fits its parent surface')
        if (workDetail && width >= 900) assert.equal(geometry.launchers, 2, info)
        assert.ok(geometry.clear, info)
        await warning.getByRole('button').click({ trial: true })
        await page.screenshot({ path: `/tmp/quota-center-${locale}-${theme}-${width}.png` })
        if (workDetail && width === 900) {
          const gap = await page.locator('[data-work-detail] [data-conversation-composer]').evaluate(composer => {
            composer.scrollTop = composer.scrollHeight
            const top = composer.getBoundingClientRect().top + composer.clientTop
            return top - Math.max(...[...document.querySelectorAll('[data-floating-launcher]')].map(el => el.getBoundingClientRect().bottom))
          })
          assert.ok(gap >= -0.5, `Scrolled composer content can overlap the launchers by ${-gap}px`)
        }
      }
      await warning.getByRole('button').click()
      await warning.waitFor({ state: 'detached' })
    } finally { await page.close() }
  })
}

test('Conversation settings unify Room sidecar and Agent Work with strict HTTP and bounded scrolling', async () => {
  const shots='/tmp/rainver-conversation-settings';mkdirSync(shots,{recursive:true})
  for(const locale of ['en','zh-CN'])for(const theme of ['dark','light'])for(const width of [390,1280])for(const surface of ['Room','Sidecar','Agent Work']){
    const page=await browser.newPage({viewport:{width,height:900},serviceWorkers:'block'})
    try{
      await page.addInitScript(({locale,theme})=>{localStorage.setItem('rainver:locale',locale);localStorage.setItem('rainver:theme',theme);localStorage.setItem('project.sidecar.project-layout.open','true')},{locale,theme})
      await mockApi(page)
      const manager={agent_id:'agent-layout',agent_name:'Assistant',agent_kind:'system_assistant',role:'manager',status:'active'}
      const optional={agent_id:'specialist-layout',agent_name:'Codex',agent_kind:'standard',role:'member',status:'active'}
      const members=[manager,...Array.from({length:24},(_,i)=>({agent_id:'joined-'+i,agent_name:'Participant '+String(i).padStart(2,'0'),agent_kind:'standard',role:'member',status:'active'})),optional]
      const runtime={agent_id:manager.agent_id,runtime_profile_id:'runtime-layout',runtime_key:'claude_code',runtime_installation:'own',session_config:[{id:'model',type:'select',category:'model',value:'current-model'}]}
      let joined=false,retained=false,saves=0,refuseNext=true,revision=1,model='current-model',failRefresh=false,firstPreflight=true,offline=false,showAttachment=false
      let dispatchLocked = false
      let releasePreflight
      const initialPreflight=new Promise(resolve=>{releasePreflight=resolve})
      const detail={room,viewer_can_write:true,other_member_names:[],agent_count:members.length,agent_members:members,user_members:[]}
      const profiles=members.map(member=>({agent_id:member.agent_id,agent_name:member.agent_name,runtime_profile_id:member===manager?'runtime-layout':'profile-'+member.agent_id,runtime_key:'claude_code',runtime_installation:'own',execution_host_id:'host-layout',workspace_mode:'managed',workspace_location_id:null,preferred:true,usable:true,reason:null}))
      await page.route('**/api/v1/**',async route=>{
        const path=new URL(route.request().url()).pathname.replace('/api/v1','')
        if(path==='/skills/available')return route.fulfill({json:[{kind:'skill',skill_package_id:'skill-audit',package_hash:'a'.repeat(64),display_name:'Audit'}]})
        if(path===`/rooms/${room.id}`)return route.fulfill({json:detail})
        if(path.endsWith('/mainline-room'))return route.fulfill({json:{room,viewer_can_write:true}})
        if(path.endsWith('/retrieval'))return route.fulfill({json:{enabled:false,preferred_domains:[]}})
        if(path.endsWith('/messages'))return route.fulfill({json:{...pageOf([]),queued:[]}})
        if(path.endsWith('/execution-context')){
          if(firstPreflight){firstPreflight=false;await initialPreflight}
          if(failRefresh){failRefresh=false;return route.fulfill({status:503,json:{detail:'Synthetic preflight outage'}})}
          return route.fulfill({json:{summary:{participant_agent_ids:[...members.filter(m=>m!==optional).map(m=>m.agent_id),'hidden-layout',...(joined?[optional.agent_id]:[])],participants_revision:String(revision),session_id:session.id,state:'initialized',host:{host_id:'host-layout',host_name:'Laptop',host_kind:'remote',online:!offline,managed_workspace_available:true,daemon_last_heartbeat_at:now},runtime:joined?{...runtime,agent_id:optional.agent_id,runtime_profile_id:profiles.at(-1).runtime_profile_id}:runtime,runtimes:profiles.filter(p=>p.agent_id!==optional.agent_id||joined).map(p=>({...runtime,...p,session_config:p.agent_id===manager.agent_id?[{id:'model',type:'select',category:'model',value:model}]:[]})),primary:{kind:'managed',managed_workspace_id:session.id,display_path:null},attachments:showAttachment?[{id:'attachment-layout',workspace_location_id:'docs-layout',folder_name:'Shared docs',display_path:'/work/shared/research-documents',access_mode:'read',status:'active'}]:[],dispatch_locked:dispatchLocked,queue_paused_at:null,can_send:!offline,blocked_reason:offline?'Device offline':null},available_hosts:[],available_runtime_profiles:profiles.map(p=>({...p,retained_binding:p.agent_id===optional.agent_id?retained:true})),available_primary_locations:[]}})
        }
        if(path.endsWith('/conversation-backends')){
          const id=path.split('/')[2],p=profiles.find(p=>p.agent_id===id)
          const config=(id===manager.agent_id||id==='joined-0')?[{id:'model',name:'Model',description:null,type:'select',category:'model',current_value:'current-model',options:[{value:'current-model',name:'Gemini 4 Pro Preview'},...Array.from({length:6},(_,i)=>({value:'middle-'+i,name:'Middle model '+i})),{value:'next-model',name:'Next model'}]}]:[]
          return route.fulfill({json:{options:[{...p,name:'CLI',session_config_options:config}],binding:{...runtime,...p},session_config:id===manager.agent_id?[{id:'model',type:'select',category:'model',value:model}]:[]}})
        }
        if(path==='/actions/conversation.execution.initialize'){
          const body=route.request().postDataJSON();SESSION_OPERATION_SCHEMAS['conversation.execution.initialize'].input.parse(body)
          assert.equal(body.participants_revision,String(revision));assert.equal(body.runtime.agent_id,manager.agent_id)
          assert.deepEqual(Object.keys(body.runtime).sort(),['agent_id','runtime_installation','runtime_key','runtime_profile_id'])
          assert.deepEqual(body.participant_changes,[{agent_id:optional.agent_id,participating:!joined}]);assert.equal(body.additional_runtimes.length,!joined&&!retained?1:0);assert.equal(body.participant_agent_ids,undefined)
          if(refuseNext){refuseNext=false;revision++;return route.fulfill({status:409,json:{detail:'Participants changed; refresh and retry your selection'}})}
          joined=!joined;retained=true;revision++;saves++
          return route.fulfill({json:{status:'succeeded',data:{id:session.id,session_id:session.id,space_id:room.space_id}}})
        }
        if(path==='/actions/conversation.session_config.save'){
          const body=route.request().postDataJSON();AGENT_OPERATION_SCHEMAS['conversation.session_config.save'].input.parse(body)
          assert.equal(body.allow_quota_model_switch,undefined)
          model=body.session_config.find(s=>s.category==='model').value
          return route.fulfill({json:{status:'succeeded',data:{id:session.id,session_id:session.id,space_id:room.space_id}}})
        }
        return route.fallback()
      })
      const path=surface==='Room'?`/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`:surface==='Sidecar'?`/spaces/${room.space_id}/projects/${project.id}/files`:'/agent-work'
      await page.goto(baseUrl+path)
      if(surface==='Sidecar' && width<1024) await page.getByRole('button',{name:locale==='en'?'Open Project chat':'打开项目对话',exact:true}).click()
      if(surface==='Agent Work')await page.locator('[data-work-row]').first().click()
      const unknownEntry=page.getByRole('button',{name:locale==='en'?'Conversation settings':'对话设置',exact:true})
      await unknownEntry.click()
      const loadingDialog=page.getByRole('dialog')
      await loadingDialog.getByRole('status').waitFor()
      assert.equal(await loadingDialog.getByRole('button',{name:locale==='en'?'Add Agent from Room':'从Room添加Agent',exact:true}).count(),0)
      await page.screenshot({animations:'disabled',path:`${shots}/${surface}-${locale}-${theme}-${width}-loading.png`})
      releasePreflight()
      await loadingDialog.getByRole('button',{name:locale==='en'?'Add Agent from Room':'从Room添加Agent',exact:true}).waitFor()
      await page.keyboard.press('Escape')
      const entry=page.getByRole('button',{name:locale==='en'?'Conversation settings · 26':'对话设置 · 26',exact:true})
      await entry.waitFor()
      const editor=page.locator('[contenteditable="true"]').first()
      await editor.fill('@Ass')
      await page.getByRole('option',{name:'@Assistant',exact:true}).click()
      assert.match(await editor.innerText(),/Assistant/)
      await editor.fill('/Au')
      const skillOption=page.getByRole('option').filter({hasText:'/Audit'})
      await skillOption.waitFor();await assertMenuUnclipped(page)
      assert.ok(await editor.evaluate(el=>el===document.activeElement),'autocomplete keeps typing focus')
      await page.screenshot({path:`${shots}/${surface}-${locale}-${theme}-${width}-skill-suggestions.png`,animations:'disabled'})
      await skillOption.click();assert.match(await editor.innerText(),/Audit/)
      await editor.fill('Keep this message draft')
      await entry.scrollIntoViewIfNeeded()
      await page.locator('[data-sonner-toast]').last().waitFor({state:'hidden'}).catch(()=>{})
      for(const control of [entry,page.getByRole('button',{name:locale==='en'?'Send':'发送',exact:true}).last()]) {
        const box=await control.boundingBox();assert.ok(box&&box.y>=0&&box.y+box.height<=900,JSON.stringify({surface,box}))
        assert.ok(await control.evaluate(el=>{const b=el.getBoundingClientRect();return el.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2))}),surface+' control is unobstructed')
      }
      await page.screenshot({animations:'disabled',path:`${shots}/${surface}-${locale}-${theme}-${width}-entry.png`})
      assert.equal(await page.getByTestId('execution-preflight-collapsed').count(),0)
      await entry.click()
      const dialog=page.getByRole('dialog'),add=dialog.getByRole('button',{name:locale==='en'?'Add Agent from Room':'从Room添加Agent',exact:true})
      await add.waitFor();assert.equal(await dialog.getByText('Codex',{exact:true}).count(),0)
      failRefresh=true
      await page.evaluate(()=>window.dispatchEvent(new Event('focus')))
      await dialog.getByRole('status').filter({hasText:'Synthetic preflight outage'}).waitFor()
      assert.equal(await dialog.getByRole('button',{name:locale==='en'?'Add Agent from Room':'从Room添加Agent',exact:true}).count(),0)
      await page.screenshot({animations:'disabled',path:`${shots}/${surface}-${locale}-${theme}-${width}-refresh-failure.png`})
      await dialog.getByRole('button',{name:locale==='en'?'Retry':'重试',exact:true}).click()
      await add.waitFor()

      await add.click({trial:true})
      for (const trigger of await dialog.getByRole('button', {name:'Model', exact:true}).all()) {
        assert.ok(await trigger.locator('span').evaluate(el=>el.scrollWidth<=el.clientWidth+1), 'selected model name must be fully visible')
      }
      await page.screenshot({animations:'disabled',path:`${shots}/${surface}-${locale}-${theme}-${width}-compact.png`})
      const firstAgent=dialog.locator('[data-agent-settings]').filter({has:page.getByText('Assistant',{exact:true})})
      dispatchLocked = true
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      const switchNotice = dialog.getByText(locale === 'en' ? /Running and queued work keeps its model/ : /正在执行和已排队的工作沿用原模型/).first()
      await switchNotice.waitFor()
      assert.ok(await add.isDisabled())
      await firstAgent.getByRole('button', {name:'Model',exact:true}).click({trial:true})
      await page.screenshot({animations:'disabled',path:`${shots}/${surface}-${locale}-${theme}-${width}-running.png`})
      dispatchLocked = false
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await switchNotice.waitFor({state:'hidden'})
      const disclosure=firstAgent.getByRole('button',{name:/Other parameters|其他参数/})
      await firstAgent.getByText('Assistant',{exact:true}).click()
      assert.equal(await disclosure.getAttribute('aria-expanded'),'true')
      await firstAgent.getByText('Assistant',{exact:true}).click()
      assert.equal(await disclosure.getAttribute('aria-expanded'),'false')
      const rowBounds=await disclosure.boundingBox()
      await disclosure.click({position:{x:rowBounds.width-12,y:rowBounds.height/2}})
      assert.equal(await disclosure.getAttribute('aria-expanded'),'true')
      await firstAgent.getByText('Assistant',{exact:true}).click()
      assert.equal(await disclosure.getAttribute('aria-expanded'),'false')
      const list=dialog.locator('div.overflow-y-auto').first()
      assert.ok(await list.evaluate(el=>el.scrollHeight>el.clientHeight+100))
      await list.evaluate(el=>el.scrollTop=el.scrollHeight)
      assert.ok(await add.isVisible());await add.click()
      const search=dialog.getByRole('textbox');await search.fill('code')
      await dialog.getByRole('button',{name:'Codex',exact:true}).click()
      const save=dialog.getByRole('button',{name:locale==='en'?'Add to conversation':'加入对话',exact:true})
      await save.click();await dialog.getByRole('alert').filter({hasText:'Participants changed; refresh and retry your selection'}).waitFor();assert.equal(saves,0)
      await page.screenshot({animations:'disabled',path:`${shots}/${surface}-${locale}-${theme}-${width}-failure.png`})
      await dialog.getByRole('button',{name:locale==='en'?'Retry':'重试',exact:true}).click()
      await dialog.getByRole('button',{name:'Codex',exact:true}).click()
      await save.click();await save.waitFor({state:'hidden'});assert.equal(saves,1)
      const codex=dialog.locator('[data-agent-settings]').filter({has:page.getByText('Codex',{exact:true})})
      await codex.getByRole('button',{name:locale==='en'?'Remove':'移除',exact:true}).click();await codex.getByRole('button',{name:locale==='en'?'Confirm removal':'确认移出',exact:true}).click();await codex.waitFor({state:'hidden'});assert.equal(saves,2)
      await add.click();await search.fill('code');await dialog.getByRole('button',{name:'Codex',exact:true}).click();await save.click();await save.waitFor({state:'hidden'});assert.equal(saves,3)
      const other=dialog.locator('[data-agent-settings]').filter({has:page.getByText('Participant 00',{exact:true})})
      await other.getByRole('button',{name:/Other parameters|其他参数/}).press('Enter')
      await other.getByRole('checkbox').check()
      const assistant=dialog.locator('[data-agent-settings]').filter({has:page.getByText('Assistant',{exact:true})});await assistant.getByRole('button',{name:/Other parameters|其他参数/}).press('Enter')
      const scrollBefore = await list.evaluate(el=>({height:el.scrollHeight, top:el.scrollTop}))
      await assistant.getByRole('button',{name:'Model',exact:true}).click();await assert.equal(await list.evaluate(el=>el.scrollHeight),scrollBefore.height, 'opening model menu must not grow the dialog scroll area');await page.getByRole('option',{name:'Gemini 4 Pro Preview',exact:true}).click({trial:true});await assertMenuUnclipped(page);await page.screenshot({path:`${shots}/${surface}-${locale}-${theme}-${width}-eight-models.png`,animations:'disabled'});await page.getByRole('option',{name:'Next model',exact:true}).click()
      await assistant.getByRole('button',{name:'Model',exact:true}).filter({hasText:'Next model'}).waitFor();
      await assistant.getByRole('status').waitFor({state:'hidden'});assert.equal(model,'next-model')
      assert.equal(await other.getByRole('button',{name:'Model',exact:true}).textContent(),'Gemini 4 Pro Preview')
      await other.getByRole('status').filter({hasText:locale==='en'?'Not saved':'尚未保存'}).waitFor()
      await other.getByRole('button',{name:locale==='en'?'Discard changes':'放弃修改',exact:true}).click({trial:true})
      await page.screenshot({animations:'disabled',path:`${shots}/${surface}-${locale}-${theme}-${width}-agents.png`})
      await dialog.getByRole('tab',{name:locale==='en'?'Runtime environment':'运行环境',exact:true}).click()
      await dialog.getByText(locale==='en'?'Device':'设备',{exact:true}).waitFor()
      assert.equal(await dialog.getByText(locale==='en'?/Host and primary directory are fixed/:/初始化后Host和主目录固定/).count(),0)
      await dialog.getByRole('button',{name:locale==='en'?'Add folder':'添加目录',exact:true}).click({trial:true})
      await page.screenshot({animations:'disabled',path:`${shots}/${surface}-${locale}-${theme}-${width}-environment.png`})
      showAttachment=true;await page.evaluate(()=>window.dispatchEvent(new Event('focus')))
      await dialog.getByText(/Shared docs/).waitFor()
      const accessBadge=dialog.locator('span').filter({hasText:locale==='en'?/^Read only$/:/^只读$/})
      assert.ok(await accessBadge.isVisible())
      assert.ok(await accessBadge.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
      await page.screenshot({animations:'disabled',path:`${shots}/${surface}-${locale}-${theme}-${width}-folders.png`})
      offline=true;await page.evaluate(()=>window.dispatchEvent(new Event('focus')))
      await dialog.getByText('Device offline',{exact:true}).waitFor()
      await page.screenshot({animations:'disabled',path:`${shots}/${surface}-${locale}-${theme}-${width}-offline.png`})
      offline=false;showAttachment=false;await page.evaluate(()=>window.dispatchEvent(new Event('focus')))
      await dialog.getByText('Device offline',{exact:true}).waitFor({state:'hidden'})
      assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
      await page.keyboard.press('Escape');assert.equal(await editor.innerText(),'Keep this message draft')
      await page.getByRole('button',{name:locale==='en'?'Send':'发送',exact:true}).last().click()
      await dialog.waitFor()
      await dialog.getByRole('note').filter({hasText:locale==='en'?'Save or discard':'发送前请保存'}).waitFor()
      await dialog.getByRole('tab',{name:locale==='en'?'Agents':'Agent',exact:true}).click()
      await other.getByRole('button',{name:/Other parameters|其他参数/}).press('Enter')
      await other.getByRole('button',{name:locale==='en'?'Discard changes':'放弃修改',exact:true}).click()
      await other.getByRole('status').waitFor({state:'hidden'})
      await page.keyboard.press('Escape')
      assert.equal(await editor.innerText(),'Keep this message draft')
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1))
    }finally{await page.close()}
  }
})

test('Direct Agent restore follows the private Note grant in both themes', async () => {
  for (const theme of ['dark','light']) for (const mode of ['off','read']) {
    const page = await browser.newPage({viewport:{width:1120,height:720},serviceWorkers:'block'})
    try {
      await page.addInitScript(theme => {
        localStorage.setItem('rainver:locale','en')
        localStorage.setItem('rainver:theme',theme)
      },theme)
      await mockApi(page)
      await page.route('**/api/v1/**', async route => {
        const path = new URL(route.request().url()).pathname.replace('/api/v1','')
        if (path === '/agents/agent-layout') return route.fulfill({json:{id:'agent-layout',space_id:room.space_id,
          name:'Ada',status:'active',agent_kind:'standard',note_grant:{mode,folder_id:null,revision:1}}})
        if (path === '/hosts') return route.fulfill({json:{items:[{id:'desk',owner_user_id:'user-layout',
          name:'Desktop',status:'online',managed_workspaces_json:[{agent_id:'agent-layout',container_kind:'direct',
            container_id:'user-layout',archived_available:true}]}]}})
        if (path.endsWith('/conversation-backends')) return route.fulfill({json:{options:[{
          runtime_profile_id:'runtime-layout',name:'CLI',runtime_key:'claude_code',usable:true,host_bound:true,
          host_id:'desk',host_name:'Desktop',workspace_mode:'managed',host_owner_is_me:true,host_online:true}],binding:null}})
        return route.fallback()
      })
      await page.goto(`${baseUrl}/spaces/${room.space_id}/agents/agent-layout/chat`)
      await page.getByText(/Managed workspace on Desktop/).first().waitFor({timeout:8000})
      const restore = page.getByLabel(/restore previous managed workspace/i)
      if (mode==='off') await restore.waitFor({timeout:3000})
      assert.equal(await restore.count(),mode==='off'?1:0)
      assert.equal(await page.getByRole('button',{name:'Reset context'}).count(),mode==='off'?1:0)
      if (process.env.NOTE_CHAT_SHOTS) await page.screenshot({path:`${process.env.NOTE_CHAT_SHOTS}/${theme}-${mode}.png`})
    } finally { await page.close() }
  }
})

test('Direct Agent settings keep failed drafts visible and guard sends across appearance variants', async () => {
  const shots = '/tmp/rainver-conversation-settings'; mkdirSync(shots, { recursive: true })
  for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    try {
      await page.addInitScript(({locale,theme}) => { localStorage.setItem('rainver:locale',locale); localStorage.setItem('rainver:theme',theme) }, {locale,theme})
      await mockApi(page)
      let sends = 0, writes = 0, model = 'current', readFailures = 0
      await page.route('**/api/v1/**', async route => {
        const path = new URL(route.request().url()).pathname.replace('/api/v1','')
        if(path==='/skills/available')return route.fulfill({json:[{kind:'skill',skill_package_id:'skill-audit',package_hash:'a'.repeat(64),display_name:'Audit'}]})
        if (path === '/agents/agent-layout') return route.fulfill({json:{id:'agent-layout', space_id:room.space_id, name:'Assistant', status:'active', agent_kind:'system_assistant'}})
        if (path.endsWith('/conversation-backends')) {
          if(readFailures){readFailures--;return route.fulfill({status:503,json:{detail:'Synthetic read failure'}})}
          return route.fulfill({json:{
          options:[{runtime_profile_id:'runtime-layout', name:'CLI', runtime_key:'claude_code', usable:true,
            session_config_options:[{id:'model',name:'Model',type:'select',category:'model',current_value:'current',options:[{value:'current',name:'Gemini 4 Pro Preview'},...Array.from({length:6},(_,i)=>({value:'middle-'+i,name:'Middle model '+i})),{value:'next',name:'Next model'}]}]}],
          binding:{runtime_profile_id:'runtime-layout',runtime_key:'claude_code'},session_config:[{id:'model',type:'select',category:'model',value:model}],
        }})}
        if (path.endsWith('/retrieval')) return route.fulfill({json:{enabled:false,preferred_domains:[]}})
        if (path.endsWith('/messages')) return route.fulfill({json:[]})
        if (path === '/actions/conversation.session_config.save') {
          writes++;if(writes===1)return route.fulfill({status:503,json:{detail:'Synthetic save failure'}})
          assert.equal(route.request().postDataJSON().allow_quota_model_switch,undefined)
          model='next';readFailures=1
          return route.fulfill({json:{status:'succeeded',data:{id:session.id,session_id:session.id,space_id:room.space_id}}})
        }
        if (path.endsWith('/chat')) { sends++; return route.fulfill({status:500,json:{detail:'Must not send'}}) }
        return route.fallback()
      })
      await page.goto(`${baseUrl}/spaces/${room.space_id}/agents/agent-layout/chat?session=${session.id}`)
      const entry = page.getByRole('button',{name:locale==='en'?'Conversation settings · 1':'对话设置 · 1',exact:true})
      await entry.waitFor()
      const skillInput=page.locator('textarea').last()
      await skillInput.fill('/Au')
      const skillOption=page.getByRole('option').filter({hasText:'/Audit'})
      await skillOption.waitFor();await assertMenuUnclipped(page)
      assert.ok(await skillInput.evaluate(el=>el===document.activeElement),'plain composer keeps typing focus')
      await page.screenshot({path:`${shots}/Direct-${locale}-${theme}-${width}-skill-suggestions.png`,animations:'disabled'})
      await skillOption.click();assert.match(await skillInput.inputValue(),/Audit/)
      const draftFont = () => skillInput.evaluate(input => {
        const content = input.closest('.conversation-editor-content')
        const style = getComputedStyle(input)
        return { css: style.fontSize, visual: parseFloat(style.fontSize) * content.getBoundingClientRect().width / content.offsetWidth }
      })
      const focusedFont = await draftFont()
      if (width === 390) {
        assert.equal(focusedFont.css, '16px')
        assert.ok(Math.abs(focusedFont.visual - 14) < 0.1)
      } else {
        assert.ok(Math.abs(focusedFont.visual - parseFloat(focusedFont.css)) < 0.1)
      }
      await skillInput.blur()
      assert.deepEqual(await draftFont(), focusedFont)
      assert.equal(await page.locator('[data-conversation-draft-backdrop]').evaluate(element => getComputedStyle(element).fontSize), focusedFont.css)
      await skillInput.fill('')
      await entry.click()
      const dialog = page.getByRole('dialog')
      await page.screenshot({path:`${shots}/Direct-${locale}-${theme}-${width}-normal.png`,animations:'disabled'})
      await dialog.getByRole('button',{name:'Model',exact:true}).click()
      await page.getByRole('option',{name:'Gemini 4 Pro Preview',exact:true}).click({trial:true})
      await assertMenuUnclipped(page)
      await page.screenshot({path:`${shots}/Direct-${locale}-${theme}-${width}-eight-models.png`,animations:'disabled'})
      await page.getByRole('option',{name:'Next model',exact:true}).click()
      await dialog.getByRole('alert').filter({hasText:'Synthetic save failure'}).waitFor()
      await page.screenshot({path:`${shots}/Direct-${locale}-${theme}-${width}-failed.png`,animations:'disabled'})
      await page.keyboard.press('Escape')
      const input = page.locator('textarea').last(); await input.fill('Keep direct message')
      await page.screenshot({path:`${shots}/Direct-${locale}-${theme}-${width}-entry.png`,animations:'disabled'})
      await page.getByRole('button',{name:locale==='en'?'Send':'发送',exact:true}).click()
      await dialog.getByRole('note').filter({hasText:locale==='en'?'Save or discard':'发送前请保存'}).waitFor()
      assert.equal(sends,0)
      await dialog.getByRole('button',{name:locale==='en'?'Retry':'重试',exact:true}).click()
      const refresh=dialog.getByRole('button',{name:locale==='en'?'Refresh saved settings':'重新读取已保存设置',exact:true})
      await refresh.waitFor()
      await page.screenshot({path:`${shots}/Direct-${locale}-${theme}-${width}-read-failed.png`,animations:'disabled'})
      await refresh.click()
      await dialog.getByRole('alert').waitFor({state:'hidden'})
      assert.equal(writes,2)
      assert.equal(await dialog.getByRole('button',{name:'Model',exact:true}).textContent(),'Next model')
      await page.keyboard.press('Escape')
      assert.equal(await input.inputValue(),'Keep direct message')
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1))
    } finally { await page.close() }
  }
})

test('Direct first-message drafts become the accepted baseline and allow the second send', async () => {
  const page = await browser.newPage({viewport:{width:390,height:900},serviceWorkers:'block'})
  try {
    await page.addInitScript(() => localStorage.setItem('rainver:locale','en'))
    await mockApi(page)
    let sends = 0, saved = [], reads = 0
    const options = [
      {id:'model',name:'Model',type:'select',category:'model',current_value:'default',options:[{value:'default'},{value:'next',name:'Next model'}]},
      {id:'fast',name:'Fast mode',type:'boolean',category:'model_config',current_value:false},
    ]
    await page.route('**/api/v1/**', async route => {
      const path = new URL(route.request().url()).pathname.replace('/api/v1','')
      if(path==='/agents/agent-layout')return route.fulfill({json:{id:'agent-layout',space_id:room.space_id,name:'Assistant',status:'active',agent_kind:'system_assistant'}})
      if(path.endsWith('/conversation-backends')) { reads++; return route.fulfill({json:{options:[{runtime_profile_id:'runtime-layout',name:'CLI',runtime_key:'claude_code',usable:true,session_config_options:options}],binding:{runtime_profile_id:'runtime-layout',runtime_key:'claude_code'},session_config:saved}}) }
      if(path.endsWith('/retrieval'))return route.fulfill({json:{enabled:false,preferred_domains:[]}})
      if(path.endsWith('/messages'))return route.fulfill({json:[]})
      if(path==='/actions/conversation.session_config.save')throw new Error('First drafts must use first send')
      if(path==='/actions/agent.chat.send') {
        sends++
        const body=route.request().postDataJSON()
        if(sends===1){assert.equal(body.session_id,undefined);saved=body.session_config;assert.equal(saved.find(s=>s.id==='model').value,'next');assert.equal(saved.find(s=>s.id==='fast').value,true)}
        else {assert.equal(body.session_id,session.id);assert.equal(body.session_config,undefined)}
        return route.fulfill({status:202,json:{status:'succeeded',data:{space_id:room.space_id,schema_version:'chat_turn_accepted.v1',session_id:session.id,run_id:'first-draft-run',user_message_id:'first-draft-message',status:'queued',event_stream_url:'/api/v1/runs/first-draft-run/turn/stream',backend:{runtime_profile_id:'runtime-layout',runtime_key:'claude_code'}}}})
      }
      // The turn settles, which is what hands the composer back: a broken stream no longer ends a turn, it is followed again.
      if(path==='/runs/first-draft-run/turn/stream')return route.fulfill({contentType:'text/event-stream',body:`event: turn.snapshot\ndata: ${JSON.stringify({type:'turn.snapshot',turn:{schema_version:'run_turn.v1',run_id:'first-draft-run',state:'failed',source:'run_events',parts:[],blocked_on:null,cursor:0,updated_at:null}})}\n\n`})
      return route.fallback()
    })
    await page.goto(`${baseUrl}/spaces/${room.space_id}/agents/agent-layout/chat`)
    await page.getByRole('button',{name:'Conversation settings · 1',exact:true}).click()
    const dialog=page.getByRole('dialog')
    const model = dialog.getByRole('button',{name:'Model',exact:true})
    await model.filter({hasText:'Runtime default'}).waitFor()
    await model.click()
    await page.getByRole('option',{name:'Next model',exact:true}).click()
    await page.getByRole('listbox').waitFor({state:'hidden'})
    await dialog.getByRole('switch',{name:'Fast mode'}).click()
    await page.keyboard.press('Escape')
    const input=page.locator('textarea').last()
    await input.fill('First message')
    await assertComposerActionsReachable(page)
    await shrinkVisualViewport(page)
    await assertDraftGrowth(page, input)
    await input.fill('Review the source references. '.repeat(180))
    await assertComposerActionsReachable(page)
    if (process.env.MOBILE_CONVERSATION_SHOTS) {
      mkdirSync(process.env.MOBILE_CONVERSATION_SHOTS, { recursive: true })
      await page.screenshot({ path: `${process.env.MOBILE_CONVERSATION_SHOTS}/direct-keyboard.png` })
    }
    const chooser = page.waitForEvent('filechooser')
    await page.getByRole('button', { name: 'Attach image', exact: true }).click()
    await (await chooser).setFiles([])
    await page.getByRole('button',{name:'Send',exact:true}).click()
    await page.waitForURL('**?session='+session.id)
    await page.evaluate(() => {
      delete visualViewport.height
      visualViewport.dispatchEvent(new Event('resize'))
    })
    await page.waitForFunction(() => document.querySelector('textarea')?.value === '' && !document.querySelector('textarea')?.disabled)
    await input.fill('Second message')
    await assertComposerActionsReachable(page)
    const send=page.getByRole('button',{name:'Send',exact:true})
    await send.click()
    await page.waitForFunction(()=>document.querySelector('textarea')?.value==='')
    assert.equal(sends,2);assert.ok(reads>=2)
    assert.equal(await dialog.count(),0)
  } finally {await page.close()}
})

test('Project mobile full viewport preserves one transcript, Room drawer history and viewport recovery', async () => {
  const shots = process.env.MOBILE_CONVERSATION_SHOTS ?? '/tmp/rainver-mobile-conversation'; mkdirSync(shots, { recursive: true })
  for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) {
    const page = await browser.newPage({ viewport: { width: 402, height: 812 }, serviceWorkers: 'block' })
    try {
      await page.addInitScript(({locale,theme}) => {
        localStorage.setItem('rainver:locale',locale); localStorage.setItem('rainver:theme',theme)
      }, {locale,theme})
      await mockApi(page, [session, {...session,id:'other-layout',title:'Other conversation',is_running:true,activity:'executing'}])
      await page.goto(baseUrl + '/home')
      await page.getByRole('navigation',{name:locale==='en'?'Primary':'主导航',exact:true}).waitFor()
      await page.waitForFunction(() => document.querySelector('.page-dashboard') && !document.querySelector('.page-dashboard .animate-pulse'))
      await page.screenshot({animations:'disabled',path:`${shots}/${locale}-${theme}-home.png`})
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}`)
      const list = page.getByRole('navigation',{name:locale==='en'?'Conversations':'对话',exact:true})
      await list.getByRole('button').first().waitFor()
      await page.screenshot({animations:'disabled',path:`${shots}/${locale}-${theme}-entry.png`})
      await list.getByRole('button').first().click()
      const log = page.getByRole('log',{name:locale==='en'?'Conversation messages':'对话消息',exact:true})
      await log.locator('[data-role="agent"]').first().waitFor()
      await log.evaluate(el => { el.dataset.lifetime = 'same' })
      for (const [width,height] of [[390,844],[402,812],[844,390],[402,812],[1280,900],[402,812]]) {
        await page.setViewportSize({width,height})
        await page.waitForFunction(({width,height}) => document.documentElement.hasAttribute('data-mobile-conversation') === (width < 1024) && (width >= 1024 || Math.abs(document.querySelector('.app-safe-shell').getBoundingClientRect().height-height)<2), {width,height})
        assert.equal(await log.count(),1)
        assert.equal(await log.getAttribute('data-lifetime'),'same','breakpoint must retain transcript lifetime')
        const metrics = await page.evaluate(() => {
          const rect = document.querySelector('.conversation-card').getBoundingClientRect()
          return { top:rect.top,bottom:rect.bottom,height:rect.height,doc:document.documentElement.scrollHeight,inner:innerHeight,visual:visualViewport.height,css:document.documentElement.style.getPropertyValue('--conversation-visual-height'),width:document.documentElement.scrollWidth,focused:document.documentElement.hasAttribute('data-mobile-conversation') }
        })
        assert.equal(metrics.focused,width<1024)
        assert.ok(metrics.doc<=height+1 && metrics.width<=width+1,JSON.stringify(metrics))
        if(width<1024) { assert.ok(metrics.top<100 && Math.abs(metrics.bottom-height)<2,JSON.stringify(metrics)) }
        await page.screenshot({animations:'disabled',path:`${shots}/${locale}-${theme}-${width}-${height}.png`})
      }
      const drawerButton = page.getByRole('button',{name:locale==='en'?'Conversations and Room details':'对话与 Room 详情',exact:true})
      await drawerButton.click()
      const dialog=page.getByRole('dialog'); await dialog.waitFor()
      const drawerBox=await dialog.boundingBox()
      assert.ok(drawerBox.x>=0 && drawerBox.y>=0 && drawerBox.x+drawerBox.width<=403 && drawerBox.y+drawerBox.height<=813,JSON.stringify(drawerBox))
      await dialog.getByRole('textbox').fill('Other')
      assert.equal(await dialog.getByRole('button',{name:/Other conversation/}).count(),1)
      await page.screenshot({animations:'disabled',path:`${shots}/${locale}-${theme}-drawer.png`})
      await page.goBack()
      await dialog.waitFor({state:'hidden'})
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label')?.includes('Room'))
      assert.equal(await log.getAttribute('data-lifetime'),'same')
      await page.evaluate(() => {
        for (const [edge,value] of Object.entries({top:62,bottom:34,left:12,right:12})) document.documentElement.style.setProperty(`--app-safe-${edge}`,`${value}px`)
        Object.defineProperties(visualViewport,{height:{configurable:true,value:350},offsetTop:{configurable:true,value:24},scale:{configurable:true,value:1}})
        visualViewport.dispatchEvent(new Event('resize'))
        visualViewport.dispatchEvent(new Event('scroll'))
      })
      const keyboard = await page.locator('.app-safe-shell').boundingBox()
      assert.ok(Math.abs(keyboard.y-24)<1 && Math.abs(keyboard.height-350)<1,JSON.stringify(keyboard))
      const card = await page.locator('.conversation-card').boundingBox()
      assert.ok(card.y>=86 && card.y+card.height<=375,JSON.stringify(card))
      const send=await page.getByRole('button',{name:locale==='en'?'Send':'发送',exact:true}).boundingBox()
      assert.ok(send.y>=card.y && send.y+send.height<=card.y+card.height+1,JSON.stringify({send,card}))
      await page.screenshot({animations:'disabled',path:`${shots}/${locale}-${theme}-keyboard-insets.png`})
      await page.evaluate(() => {Object.defineProperty(visualViewport,'scale',{configurable:true,value:1.5});visualViewport.dispatchEvent(new Event('resize'))})
      const zoom = await page.locator('.app-safe-shell').boundingBox()
      assert.ok(Math.abs(zoom.y)<1 && Math.abs(zoom.height-812)<1,'pinch zoom is not keyboard compensation')
      await page.evaluate(() => {
        for(const key of ['height','offsetTop','scale']) delete visualViewport[key]
        visualViewport.dispatchEvent(new Event('resize'))
      })
      const restored=await page.locator('.conversation-card').boundingBox()
      assert.ok(restored.y>=62 && Math.abs(restored.y+restored.height-778)<2,JSON.stringify(restored))
      assert.equal(await log.getAttribute('data-lifetime'),'same')
      await page.screenshot({animations:'disabled',path:`${shots}/${locale}-${theme}-restored-insets.png`})
    } finally { await page.close() }
  }
})

for (const surface of ['Room','Sidecar']) test(`mobile ${surface} conversation selection restores its draft and reading position without duplicate transcripts`, async () => {
  const page=await browser.newPage({viewport:{width:402,height:812},serviceWorkers:'block'})
  try {
    await mockApi(page,[session,{...session,id:'other-layout',title:'Other conversation'}])
    await page.route('**/api/v1/**/messages*',route=>route.fulfill({json:{...pageOf(Array.from({length:30},(_,i)=>({...message,id:`reading-${i}`,content:`Reading ${i}\n\n${markdown}`}))),queued:[]}}))
    if(surface==='Sidecar') {
      await page.route('**/api/v1/projects/*/mainline-room',route=>route.fulfill({json:{room,viewer_can_write:false}}))
      await page.route(`**/api/v1/rooms/${room.id}`,async route=>{
        await new Promise(resolve=>setTimeout(resolve,300))
        await route.fulfill({json:{room,viewer_can_write:false,other_member_names:[],agent_count:0,agent_members:[],user_members:[]}})
      })
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/files?projectChat=1`)
    } else {
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
    }
    const log=page.getByRole('log',{name:'Conversation messages',exact:true})
    const scroller=log.locator('.overscroll-y-contain').first()
    await log.locator('[data-role="agent"]').first().waitFor()
    const editor=page.locator('[contenteditable="true"]').first()
    await editor.fill('Draft belongs to the first conversation')
    await scroller.evaluate(el=>{el.scrollTop=el.scrollHeight})
    const scrollBox=await scroller.boundingBox()
    await page.mouse.move(scrollBox.x+2,scrollBox.y+2)
    await page.mouse.wheel(0,-300)
    await page.waitForFunction(()=>{const el=document.querySelector('[role="log"] .overscroll-y-contain');return el.scrollHeight-el.clientHeight-el.scrollTop>100})
    await page.evaluate(()=>document.fonts.ready)
    await scroller.evaluate(el=>{el.scrollTop=150;el.dispatchEvent(new Event('scroll'))})
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
    const pick=async(name)=>{
      await page.getByRole('button',{name:'Conversations and Room details',exact:true}).click()
      await page.getByRole('dialog').getByRole('button',{name:new RegExp('^'+name)}).click()
      await page.getByRole('dialog').waitFor({state:'hidden'})
      await log.locator('[data-role="agent"]').first().waitFor()
    }
    await pick('Other conversation')
    assert.equal(await log.count(),1)
    assert.equal(await editor.textContent(),'')
    await editor.fill('Another draft')
    await pick('Conversation')
    await page.waitForFunction(()=>document.querySelector('[contenteditable="true"]')?.textContent==='Draft belongs to the first conversation')
    await page.waitForFunction(() => {
      const el = document.querySelector('[role="log"] .overscroll-y-contain')
      return el && el.scrollHeight - el.clientHeight - el.scrollTop < 2
    })
    assert.equal(await log.count(),1)
  } finally {await page.close()}
})

for (const surface of ['Room', 'Sidecar']) test(`mobile ${surface} follows transcript growth immediately and preserves a manual scroll`, async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: process.env.LAYOUT_BROWSER !== 'webkit', serviceWorkers: 'block' })
  try {
    await mockApi(page, [session], Array.from({ length: 30 }, (_, index) => ({
      ...message, id: `scroll-fixture-${index}`, content: `Message ${index}\n\n${markdown}`,
    })))
    if (surface === 'Sidecar') {
      await page.route('**/api/v1/projects/*/mainline-room', route => route.fulfill({ json: { room, viewer_can_write: false } }))
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/files?projectChat=1`)
    } else await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
    const selector = '[role="log"] .overscroll-y-contain'
    const scroller = page.locator(selector).first()
    const gap = () => scroller.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)
    await page.getByText('Message 29', { exact: true }).waitFor()
    await page.evaluate(() => document.fonts.ready)
    await page.waitForFunction(selector => {
      const el = document.querySelector(selector)
      return el && el.scrollHeight - el.clientHeight - el.scrollTop < 3
    }, selector)

    const growTranscript = (pinned) => scroller.evaluate(async (el, pinned) => {
      const block = document.createElement('div')
      block.style.minHeight = '480px'
      el.firstElementChild.append(block)
      const start = performance.now()
      do {
        await new Promise(requestAnimationFrame)
        if (pinned && el.scrollHeight - el.clientHeight - el.scrollTop < 3) return true
      } while (performance.now() - start < 110)
      return !pinned
    }, pinned)
    assert.ok(await growTranscript(true), 'late content stays pinned without a smooth catch-up')

    const box = await scroller.boundingBox()
    const x = Math.round(box.x + box.width / 2)
    if (process.env.LAYOUT_BROWSER === 'webkit') {
      await page.mouse.move(x, box.y + box.height / 2)
      await page.mouse.wheel(0, -360)
    } else {
      const touch = await page.context().newCDPSession(page)
      const y = Math.round(box.y + box.height / 5)
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
      for (let step = 1; step <= 12; step++) {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + step * box.height / 20 }] })
      }
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await touch.detach()
    }
    await scroller.evaluate(el => new Promise((resolve, reject) => {
      const deadline = performance.now() + 5000
      let previous = el.scrollTop
      let stableSince = performance.now()
      const sample = now => {
        if (el.scrollTop !== previous) stableSince = now
        previous = el.scrollTop
        if (now > deadline) reject(new Error('Scroll did not settle above the tail'))
        else if (el.scrollHeight - el.clientHeight - previous > 100 && now - stableSince >= 120) resolve()
        else requestAnimationFrame(sample)
      }
      requestAnimationFrame(sample)
    }))
    const readingGap = await gap()
    await growTranscript(false)
    assert.ok(await gap() > readingGap + 400, 'late content does not pull the reader back to the tail')
  } finally {
    await page.close()
  }
})

test('mobile whole-thread carry is reachable at 390 and 768 and desktop has one entry', async () => {
  for (const width of [390,768,1280]) for (const locale of ['en','zh-CN']) {
    const page=await browser.newPage({viewport:{width,height:900},serviceWorkers:'block'})
    try {
      await page.addInitScript(locale=>{localStorage.setItem('rainver:locale',locale);localStorage.setItem('rainver:theme',locale==='en'?'dark':'light')},locale)
      await mockApi(page)
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      await page.getByRole('log').locator('[data-role="agent"]').first().waitFor()
      const carryName=locale==='en'?'Carry into a new thread':'带入新的对话'
      if(width<1024) {
        await page.getByRole('button',{name:locale==='en'?'Conversations and Room details':'对话与 Room 详情',exact:true}).click()
        await page.getByRole('dialog').getByText(locale==='en'?'Everyone in this Project':'本项目所有成员',{exact:true}).waitFor()
      }
      const carry=page.getByRole('button',{name:carryName,exact:true})
      assert.equal(await carry.count(),1,'one accessible carry entry at each breakpoint')
      await carry.scrollIntoViewIfNeeded()
      await page.screenshot({path:`/tmp/review-carry-${locale}-${width}.png`,animations:'disabled'})
      await carry.click()
      await page.waitForURL(url=>url.searchParams.get('new')==='1'&&!url.searchParams.has('conversationDrawer'))
      await page.getByText(locale==='en'?'A conversation will be attached to this conversation before the message':'一个对话 将在发送消息前附加到此对话',{exact:true}).waitFor()
      assert.equal(await page.getByRole('log').count(),1)
      assert.equal(await page.getByRole('button',{name:carryName,exact:true}).count(),0,'draft has no whole-thread source')
      await page.screenshot({path:`/tmp/review-carry-${locale}-${width}-draft.png`,animations:'disabled'})
    } finally {await page.close()}
  }
})

test('mobile sidecar consumes owned history and preserves a closed desktop preference', async () => {
  const page=await browser.newPage({viewport:{width:390,height:844},serviceWorkers:'block'})
  try {
    await page.addInitScript(()=>{
      localStorage.setItem('rainver:locale','en')
      localStorage.setItem('project.sidecar.project-layout.open','false')
    })
    await mockApi(page,[session,{...session,id:'other-layout',title:'Other conversation'}])
    await page.route('**/api/v1/projects/*/mainline-room',route=>route.fulfill({json:{room,viewer_can_write:false}}))
    await page.goto(baseUrl+'/home')
    await page.locator('.page-dashboard').waitFor()
    assert.equal(new URL(page.url()).pathname,'/home','establish an authenticated source before testing back navigation')
    const source=`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/files`
    await page.goto(source)
    const open=page.getByRole('button',{name:'Open Project chat',exact:true})
    const close=page.getByRole('button',{name:'Back to Project page',exact:true})
    for(const choice of ['Other conversation','New conversation',null]) {
      await open.click()
      await page.getByRole('button',{name:'Conversations and Room details',exact:true}).click()
      const dialog=page.getByRole('dialog')
      if(choice) await dialog.getByRole('button',{name:choice,exact:true}).click()
      else await dialog.getByRole('button',{name:'Close',exact:true}).click()
      await dialog.waitFor({state:'hidden'})
      assert.ok(!new URL(page.url()).searchParams.has('conversationDrawer'))
      await close.click()
      await open.waitFor()
      assert.equal(page.url(),source)
      assert.equal(await page.evaluate(()=>localStorage.getItem('project.sidecar.project-layout.open')),'false')
    }
    await page.setViewportSize({width:1280,height:900})
    await open.waitFor()
    assert.equal(await page.getByTestId('project-chat-sidecar').count(),0)
    assert.equal(await page.evaluate(()=>localStorage.getItem('project.sidecar.project-layout.open')),'false')
    await page.goBack()
    assert.equal(new URL(page.url()).pathname,'/home','one back after close reaches the source history entry')
    await page.setViewportSize({width:390,height:844})
    await page.goto(source+'?projectChat=1&conversationDrawer=1')
    await page.getByRole('dialog').getByRole('button',{name:'Close',exact:true}).click()
    await close.click()
    await open.waitFor()
    assert.equal(page.url(),source,'direct overlay deep link closes in place')
  } finally {await page.close()}
})

// Insets/short heights are synthetic. Neither engine proves installed iOS coverage.
test('Viewport probe entry, layout comparisons and input privacy', async () => {
  const shots = '/tmp/rainver-viewport-probe'
  mkdirSync(shots, { recursive: true })
  for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) for (const width of [390, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 812 }, serviceWorkers: 'block' })
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      await mockApi(page)
      await page.goto(baseUrl + '/settings')
      const diagnostics = page.locator('details').filter({ has: page.locator('summary', { hasText: locale === 'en' ? 'Layout diagnostics' : '布局诊断' }) })
      await diagnostics.locator('summary').click()
      const link = diagnostics.getByRole('link', { name: locale === 'en' ? 'Open viewport test' : '打开视口对照测试' })
      await link.scrollIntoViewIfNeeded()
      await page.screenshot({ path: `${shots}/entry-${locale}-${theme}-${width}.png` })
      let apiCalls = 0
      page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) apiCalls++ })
      await link.click()
      await page.waitForURL('**/viewport-test/index.html?**')
      await page.getByRole('heading', { name: locale === 'en' ? 'iPhone viewport test' : 'iPhone 视口对照' }).waitFor()
      assert.equal(await page.locator('.viewport-test-shell').getAttribute('data-mode'), 'flow-vh', 'start with the phone-validated C layout')
      assert.deepEqual(await page.locator('link[rel="manifest"]').evaluateAll(links => links.map(link => link.getAttribute('href'))), ['/viewport-test/manifest.webmanifest'])
      const manifest = await (await page.request.get(baseUrl + '/viewport-test/manifest.webmanifest')).json()
      assert.equal(manifest.id, '/viewport-test/')
      assert.equal(manifest.scope, '/viewport-test/')
      assert.equal(manifest.start_url, '/viewport-test/index.html')
      assert.equal(await page.locator('[data-app-chrome]').count(), 0)
      assert.match(await page.locator('meta[name="rainver-build-inputs"]').getAttribute('content'), /^[a-f0-9]{64}$/)
      await page.evaluate(() => {
        document.documentElement.style.setProperty('--app-safe-top', '62px')
        document.documentElement.style.setProperty('--app-safe-bottom', '34px')
      })
      const input = page.getByRole('textbox', { name: locale === 'en' ? 'Type here to test the keyboard' : '在此输入以测试键盘', exact: true })
      assert.equal(await input.evaluate(element => getComputedStyle(element).fontSize), '16px', 'actual pixels, not rem under the 14px root')
      const headerState = await page.locator('.viewport-test-shell').evaluate(shell => {
        const header = shell.querySelector('header'), heading = header.querySelector('h1'), main = shell.querySelector('main')
        return { top: header.getBoundingClientRect().top, bottom: header.getBoundingClientRect().bottom,
          titleTop: heading.getBoundingClientRect().top, mainTop: main.getBoundingClientRect().top,
          background: getComputedStyle(header).backgroundColor, pageBackground: getComputedStyle(shell).backgroundColor,
          safeBackingHeight: getComputedStyle(shell, '::before').height }
      })
      assert.equal(headerState.top, 0)
      assert.ok(headerState.titleTop >= 62, 'title below top safe area')
      assert.ok(headerState.mainTop >= headerState.bottom, 'scroll content below opaque header')
      assert.equal(headerState.background, headerState.pageBackground)
      assert.notEqual(headerState.background, 'rgba(0, 0, 0, 0)')
      assert.equal(headerState.safeBackingHeight, 'auto', 'baseline has no hidden fixed backing')
      await input.fill('PRIVATE-UNSENT-PROBE-TEXT')
      for (const [index, mode] of ['fixed', 'flow-dvh', 'flow-vh'].entries()) {
        await page.getByRole('group', { name: locale === 'en' ? 'Layout comparison' : '布局对照', exact: true }).getByRole('button').nth(index).click()
        await page.getByRole('button', { name: locale === 'en' ? /Bottom button/ : /底部按钮/ }).click()
        for (const height of [420, 812]) {
          await page.setViewportSize({ width, height })
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
          const geometry = await page.locator('.viewport-test-shell').evaluate(shell => {
            const rect = shell.getBoundingClientRect(), footer = shell.querySelector('footer').getBoundingClientRect()
            return { bottom: rect.bottom, footer: footer.bottom, overflow: document.documentElement.scrollWidth > innerWidth }
          })
          assert.ok(Math.abs(geometry.bottom - height) < 1, JSON.stringify({ mode, geometry, height }))
          assert.ok(Math.abs(geometry.footer - height) < 1)
          assert.equal(geometry.overflow, false)
        }
        await page.screenshot({ path: `${shots}/${locale}-${theme}-${width}-${mode}.png` })
      }
      assert.equal(await input.inputValue(), 'PRIVATE-UNSENT-PROBE-TEXT')
      await page.getByRole('button', { name: locale === 'en' ? 'Record layout' : '采集布局', exact: true }).click()
      await page.getByText(locale === 'en' ? 'Results (select to copy)' : '结果（选中文字复制）', { exact: true }).click()
      assert.equal(await page.getByRole('textbox', { name: locale === 'en' ? 'Results (select to copy)' : '结果（选中文字复制）', exact: true }).evaluate(element => getComputedStyle(element).fontSize), '16px')
      await page.locator('.viewport-test-shell main').evaluate(element => { element.scrollTop = element.scrollHeight })
      assert.equal(await page.locator('.viewport-test-shell header').evaluate(element => element.getBoundingClientRect().top), 0, 'scrolling the report must not scroll text into the notch')
      const report = await page.getByRole('textbox', { name: locale === 'en' ? 'Results (select to copy)' : '结果（选中文字复制）', exact: true }).inputValue()
      assert.ok(!report.includes('PRIVATE-UNSENT-PROBE-TEXT'))
      const samples = JSON.parse(report)
      assert.ok(samples.length > 0 && samples.length <= 12)
      const last = samples.at(-1)
      assert.equal(last.mode, 'flow-vh')
      assert.equal(last.safeArea.bottom, '34px')
      assert.equal(last.taps, 3)
      assert.equal(last.footer.bottom, 812)
      assert.equal(apiCalls, 0, 'probe must not ask for identity or product content')
      assert.deepEqual(await page.evaluate(() => Object.keys(localStorage).filter(key => localStorage.getItem(key)?.includes('PRIVATE-UNSENT-PROBE-TEXT'))), [])
    } finally { await page.close() }
  }
})

test('Viewport probe survives the existing root service worker without registering another', async () => {
  const context = await browser.newContext({ serviceWorkers: 'allow' })
  try {
    const page = await context.newPage()
    await mockApi(page)
    await page.goto(baseUrl + '/settings')
    await page.evaluate(() => navigator.serviceWorker.ready)
    // The worker never claims a page that is already open; it controls the next load.
    await page.reload()
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller))
    await page.goto(baseUrl + '/viewport-test/index.html')
    await page.getByRole('heading', { name: 'iPhone viewport test' }).waitFor()
    await page.reload()
    await page.getByRole('heading', { name: 'iPhone viewport test' }).waitFor()
    assert.equal(await page.locator('link[rel="manifest"]').getAttribute('href'), '/viewport-test/manifest.webmanifest')
    const scopes = await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map(registration => new URL(registration.scope).pathname))
    assert.deepEqual(scopes, ['/'])
  } finally { await context.close() }
  const fresh = await browser.newContext({ serviceWorkers: 'allow' })
  try {
    const page = await fresh.newPage()
    await page.goto(baseUrl + '/viewport-test/index.html')
    await page.getByRole('heading', { name: 'iPhone viewport test' }).waitFor()
    assert.deepEqual(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map(registration => registration.scope)), [])
  } finally { await fresh.close() }
})

// Synthetic WebKit geometry only: CSS large viewport 874, API readout 812.
// The real phone established C in the probe; these protect production wiring.
test('iPhone PWA uses Flow B on normal Home Settings Room and Project sidecar', async () => {
  const shots = '/tmp/rainver-pwa-production'
  mkdirSync(shots, { recursive: true })
  for (const locale of ['en', 'zh-CN']) for (const theme of ['dark', 'light']) {
    const page = await browser.newPage({ viewport: { width: 402, height: 874 }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148', serviceWorkers: 'block' })
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
        Object.defineProperty(navigator, 'standalone', { configurable: true, value: true })
        Object.defineProperty(window, 'innerHeight', { configurable: true, value: 812 })
        const viewport = Object.assign(new EventTarget(), { height: 812, width: 402, offsetTop: 0, offsetLeft: 0, scale: 1 })
        Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport })
      }, { locale, theme })
      await mockApi(page)
      await page.route('**/api/v1/projects/*/mainline-room', route => route.fulfill({ json: { room, viewer_can_write: false } }))
      const safe = () => page.evaluate(() => {
        document.documentElement.style.setProperty('--app-safe-top', '62px')
        document.documentElement.style.setProperty('--app-safe-bottom', '34px')
      })
      const bounds = () => page.locator('.app-safe-shell').evaluate(shell => {
        const rect = shell.getBoundingClientRect(), nav = shell.querySelector('nav.md\\:hidden')
        return { top: rect.top, bottom: rect.bottom, position: getComputedStyle(shell).position,
          padBottom: getComputedStyle(shell).paddingBottom, navBottom: nav?.getBoundingClientRect().bottom,
          navPadding: nav ? getComputedStyle(nav).paddingBottom : null }
      })
      await page.goto(baseUrl + '/home')
      await page.locator('.page-dashboard').waitFor()
      await safe()
      await page.waitForFunction(() => document.documentElement.hasAttribute('data-iphone-pwa'))
      assert.deepEqual(await bounds(), { top: 0, bottom: 874, position: 'relative', padBottom: '0px', navBottom: 874, navPadding: '34px' })
      assert.equal(await page.getByText('Bottom boundary + safe area', { exact: true }).count(), 0)
      assert.equal(await page.locator('.app-safe-shell').evaluate(shell => getComputedStyle(shell).paddingTop), '62px')
      assert.equal(await page.locator('.app-safe-shell header').first().evaluate(header => header.getBoundingClientRect().top), 62)

      await page.screenshot({ path: `${shots}/home-${locale}-${theme}.png` })
      await page.goto(baseUrl + '/settings')
      await safe()
      await page.locator('input').first().waitFor()
      assert.equal(await page.locator('input').first().evaluate(input => getComputedStyle(input).fontSize), '16px')
      await page.evaluate(() => { Object.assign(visualViewport, { height: 350, offsetTop: 24 }); visualViewport.dispatchEvent(new Event('resize')) })
      await page.waitForFunction(() => document.querySelector('.app-safe-shell').getBoundingClientRect().height === 350)
      assert.equal((await bounds()).bottom, 374)
      assert.equal((await bounds()).navPadding, '0px')
      await page.evaluate(() => { Object.assign(visualViewport, { scale: 1.5 }); visualViewport.dispatchEvent(new Event('resize')) })
      assert.equal((await bounds()).bottom, 874, 'pinch must not be treated as keyboard')
      await page.evaluate(() => { Object.assign(visualViewport, { height: 812, offsetTop: 0, scale: 1 }); visualViewport.dispatchEvent(new Event('resize')) })
      assert.equal((await bounds()).bottom, 874)
      await page.screenshot({ path: `${shots}/settings-${locale}-${theme}.png` })
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      await safe()
      await page.getByRole('log', { name: locale === 'en' ? 'Conversation messages' : '对话消息', exact: true }).waitFor()
      assert.equal((await bounds()).bottom, 874)
      assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue('--conversation-visual-height')), '100dvh')
      await page.screenshot({ path: `${shots}/room-${locale}-${theme}.png` })
      const mobileHeader = page.locator('[data-mobile-conversation-header]')
      assert.equal((await mobileHeader.boundingBox()).y, 62)
      await mobileHeader.locator('button').last().click()
      const drawer = page.locator('.mobile-conversation-drawer')
      await drawer.waitFor()
      assert.equal((await drawer.boundingBox()).y, 62)
      assert.equal(await drawer.locator('input').first().evaluate(input => getComputedStyle(input).fontSize), '16px')
      await page.screenshot({ path: `${shots}/initial-drawer-${locale}-${theme}.png`, animations: 'disabled' })
      await page.keyboard.press('Escape')
      await drawer.waitFor({ state: 'detached' })

      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/files`)
      await safe()
      await page.getByRole('button', { name: locale === 'en' ? 'Open Project chat' : '打开项目对话', exact: true }).click()
      const panel = page.getByTestId('project-chat-sidecar')
      await panel.getByRole('log', { name: locale === 'en' ? 'Conversation messages' : '对话消息', exact: true }).waitFor()
      const box = await panel.boundingBox()
      assert.ok(Math.abs(box.y - 62) < 1 && Math.abs(box.y + box.height - 840) < 1, JSON.stringify(box))
      await page.screenshot({ path: `${shots}/sidecar-${locale}-${theme}.png` })
      await page.setViewportSize({ width: 1280, height: 874 })
      await page.waitForFunction(() => !document.documentElement.hasAttribute('data-iphone-pwa'))
      assert.equal((await bounds()).position, 'fixed', 'desktop breakpoint restores original shell')
      assert.equal(await page.locator('.app-safe-shell').evaluate(shell => getComputedStyle(shell).paddingTop), '62px')


    } finally { await page.close() }
  }
})

// Model the WebKit split explicitly: a layout owner can be taller than the
// viewport used by fixed inset:0. This is not native keyboard/zoom emulation.
test('mobile Room drawer covers the viewport, avoids search autofocus and keeps touch input at 16px', async () => {
  const shots = '/tmp/rainver-pwa-drawer'
  mkdirSync(shots, { recursive: true })
  const scenarios = [
    { name: 'iphone-pwa', ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X)', installed: true, locale: 'en', theme: 'light' },
    { name: 'desktop-ua-pwa', ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)', installed: true, locale: 'zh-CN', theme: 'dark' },
    { name: 'iphone-browser', ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X)', installed: false, locale: 'en', theme: 'dark' },
  ]
  for (const scenario of scenarios) {
    const page = await browser.newPage({ viewport: { width: 402, height: 812 }, isMobile: true, hasTouch: true, userAgent: scenario.ua, serviceWorkers: 'block' })
    try {
      await page.addInitScript(scenario => {
        localStorage.setItem('rainver:locale', scenario.locale)
        localStorage.setItem('rainver:theme', scenario.theme)
        Object.defineProperty(navigator, 'standalone', { configurable: true, value: scenario.installed })
        const viewport = Object.assign(new EventTarget(), { height: 812, width: 402, offsetTop: 0, offsetLeft: 0, scale: 1 })
        Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport })
      }, scenario)
      await mockApi(page, [{ ...session, title: 'Conversation alpha' }, { ...session, id: 'session-beta', title: 'Conversation beta' }])
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      const transcript = page.getByRole('log', { name: scenario.locale === 'en' ? 'Conversation messages' : '对话消息', exact: true })
      await transcript.waitFor()
      await page.addStyleTag({ content: 'html[data-test-large-viewport] { --app-pwa-height: 874px !important; --conversation-visual-height: 874px !important; }' })
      await transcript.evaluate(element => { element.dataset.drawerLifetime = 'retained' })
      assert.equal(await page.evaluate(() => document.documentElement.hasAttribute('data-iphone-pwa')), scenario.installed)


      const applyGeometry = () => page.evaluate(installed => {
        const root = document.documentElement
        root.style.setProperty('--app-safe-top', '62px')
        root.style.setProperty('--app-safe-bottom', '34px')
        if (installed) {
          root.setAttribute('data-test-large-viewport', '')
          root.style.setProperty('--app-pwa-height', '874px')
          root.style.setProperty('--conversation-visual-height', '874px')
        }
      }, scenario.installed)
      await applyGeometry()
      const composer = page.locator('[data-conversation-input]')
      const editor = composer.getByRole('textbox')
      const editorMetrics = field => field.evaluate(element => {
        const { fontSize } = getComputedStyle(element)
        const editor = element.closest('.conversation-editor-content')
        return {
          fontSize,
          visualFontSize: parseFloat(fontSize) * editor.getBoundingClientRect().width / editor.offsetWidth,
          width: editor.getBoundingClientRect().width,
          height: element.getBoundingClientRect().height,
        }
      })
      const placeholder = await editorMetrics(composer.locator('[data-conversation-placeholder]'))
      assert.ok(Math.abs(placeholder.visualFontSize - 14) < 0.1)
      await editor.fill('Draft text stays the same size. '.repeat(4))
      const focused = await editorMetrics(editor)
      assert.equal(focused.fontSize, '16px')
      assert.ok(Math.abs(focused.visualFontSize - 14) < 0.1)
      assert.ok(Math.abs(focused.width - (await composer.locator('.conversation-editor-viewport').boundingBox()).width) < 1)
      await page.screenshot({ path: `${shots}/${scenario.name}-draft-focused.png`, animations: 'disabled' })
      await editor.blur()
      assert.deepEqual(await editorMetrics(editor), focused)
      await page.screenshot({ path: `${shots}/${scenario.name}-draft-blurred.png`, animations: 'disabled' })
      await editor.fill('')
      await editor.blur()
      const trigger = page.locator('[data-mobile-conversation-header] button').last()
      await trigger.click()
      const drawer = page.locator('.mobile-conversation-drawer')
      await drawer.waitFor()
      assert.equal(await drawer.evaluate(element => document.activeElement === element), true, 'open focuses the labelled container, not a text field')
      const search = drawer.getByRole('textbox')
      assert.equal(await search.evaluate(element => getComputedStyle(element).fontSize), '16px', 'portal font guard also works without the PWA flag')
      await applyGeometry()
      const backdrop = page.locator('[data-dialog-overlay]')
      const total = scenario.installed ? 874 : 812
      assert.ok((await backdrop.boundingBox()).height >= total, 'backdrop must cover the layout owner, not stop at the short fixed viewport')
      const rest = await drawer.boundingBox()
      assert.ok(Math.abs(rest.y - (62)) < 1 && Math.abs(rest.y + rest.height - total) < 1, JSON.stringify(rest))
      assert.ok(await drawer.evaluate(element => parseFloat(getComputedStyle(element).paddingBottom) >= 34), 'bottom safe area belongs inside the drawer background')
      const shot = await page.screenshot({ path: `${shots}/${scenario.name}-open.png`, fullPage: true, animations: 'disabled' })
      if (scenario.theme === 'light') {
        const pixels = await page.evaluate(async base64 => {
          const image = new Image()
          image.src = 'data:image/png;base64,' + base64
          await image.decode()
          const canvas = document.createElement('canvas')
          canvas.width = image.width; canvas.height = image.height
          const context = canvas.getContext('2d')
          context.drawImage(image, 0, 0)
          const bottom = [...context.getImageData(image.width - 10, image.height - 10, 1, 1).data].slice(0, 3)
          context.fillStyle = getComputedStyle(document.body).backgroundColor
          context.fillRect(0, 0, 1, 1)
          const background = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3)
          return { bottom, background }
        }, shot.toString('base64'))
        const paintBounds = await backdrop.evaluate(element => ({ position: getComputedStyle(element).position, height: element.getBoundingClientRect().height,
          cssHeight: document.documentElement.style.getPropertyValue('--app-pwa-height'), scrollHeight: document.documentElement.scrollHeight }))
        assert.ok(pixels.bottom.reduce((a, b) => a + b, 0) < pixels.background.reduce((a, b) => a + b, 0) * 0.8,
          'backdrop must actually paint the bottom, not just report a taller rect: ' + JSON.stringify({ pixels, paintBounds }))
      }
      await search.fill('alpha')
      assert.equal(await drawer.locator('nav button').count(), 1, 'search remains usable')
      await page.evaluate(() => { document.documentElement.removeAttribute('data-test-large-viewport'); Object.assign(visualViewport, { height: 350, offsetTop: 24 }); visualViewport.dispatchEvent(new Event('resize')) })
      const keyboard = await drawer.boundingBox()
      assert.equal(keyboard.y, 86, 'keyboard top includes each owned inset once')
      assert.ok(Math.abs(keyboard.y + keyboard.height - 374) < 1, 'no extra 34px above the keyboard: ' + JSON.stringify(keyboard))
      assert.equal(await search.evaluate(element => document.activeElement === element), true)
      await page.screenshot({ path: `${shots}/${scenario.name}-keyboard.png`, fullPage: true, animations: 'disabled' })
      await page.evaluate(() => { Object.assign(visualViewport, { height: 812, offsetTop: 0 }); visualViewport.dispatchEvent(new Event('resize')) })
      await applyGeometry()
      assert.ok((await backdrop.boundingBox()).height >= total)
      await search.press('Escape')
      await drawer.waitFor({ state: 'hidden' })
      assert.equal(await transcript.getAttribute('data-drawer-lifetime'), 'retained')
      await page.waitForFunction(() => document.activeElement?.closest('[data-mobile-conversation-header]'))
      await backdrop.waitFor({ state: 'detached' })
      assert.equal(await page.locator('[data-dialog-overlay]').count(), 0)
    } finally { await page.close() }
  }
})

test('iPhone PWA allows native dragging without scroll corrections and restores keyboard and zoom', async () => {
  // Mobile WebKit automation has no wheel API. Its desktop mode checks the
  // same scroll containment; neither engine recreates native iPhone bounce.
  const page = await browser.newPage({ viewport: { width: 402, height: 812 }, hasTouch: true, isMobile: process.env.LAYOUT_BROWSER !== 'webkit',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X)', serviceWorkers: 'block' })
  try {
    await page.addInitScript(() => {
      localStorage.setItem('rainver:locale', 'en')
      localStorage.setItem('rainver:theme', 'light')
      Object.defineProperty(navigator, 'standalone', { configurable: true, value: true })
      const viewport = Object.assign(new EventTarget(), { height: 812, width: 402, offsetTop: 0, offsetLeft: 0, scale: 1 })
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport })
      window.__rootCorrections = 0
      const original = window.scrollTo.bind(window)
      window.scrollTo = (...args) => { window.__rootCorrections++; return original(...args) }
    })
    await mockApi(page)
    await page.goto(baseUrl + '/home')
    await page.locator('.page-dashboard').waitFor()
    await page.addStyleTag({ content: 'html[data-test-large-viewport] { --app-pwa-height: 874px !important; --conversation-visual-height: 874px !important; }' })
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-test-large-viewport', '')
      document.documentElement.style.setProperty('--app-safe-top', '62px')
      document.documentElement.style.setProperty('--app-safe-bottom', '34px')
      document.querySelector('.app-safe-shell main').scrollTop = 50
    })
    if (process.env.LAYOUT_BROWSER === 'webkit') {
      await page.mouse.move(200, 300)
      await page.mouse.wheel(0, 200)
    } else {
      // Actual browser touch input, not a scrollTop assignment or wheel proxy.
      const touch = await page.context().newCDPSession(page)
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 200, y: 500 }] })
      for (let step = 1; step <= 10; step++) {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 200, y: 500 - step * 15 }] })
      }
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await touch.detach()
    }
    await page.waitForFunction(() => document.querySelector('.app-safe-shell main').scrollTop > 50)
    // WebKit wheel scrolling is asynchronous; sample after it settles, not
    // between animation frames, before checking unrelated root-edge input.
    await page.evaluate(() => new Promise((resolve, reject) => {
      const main = document.querySelector('.app-safe-shell main')
      const deadline = performance.now() + 5000
      let previous = -1, stable = 0
      const next = () => {
        const value = main.scrollTop
        stable = value === previous ? stable + 1 : 0
        previous = value
        if (stable >= 8) resolve()
        else if (performance.now() > deadline) reject(new Error('inner scroll did not settle'))
        else requestAnimationFrame(next)
      }
      requestAnimationFrame(next)
    }))

    const mainScroll = await page.locator('.app-safe-shell main').evaluate(el => el.scrollTop)
    await page.mouse.move(200, 20)
    await page.mouse.wheel(0, 500)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await page.waitForFunction(() => scrollY > 0)
    assert.ok(await page.evaluate(() => scrollY > 0), 'outer edge dragging must remain possible')
    assert.equal(await page.locator('.app-safe-shell main').evaluate(el => el.scrollTop), mainScroll)
    await page.evaluate(() => { document.scrollingElement.scrollTop = 0 }) // test setup for idle offset checks
    await page.waitForFunction(() => scrollY === 0)
    for (const offset of [-120, -24, 24, 120, -8, 0]) {
      await page.evaluate(offset => {
        visualViewport.offsetTop = offset
        visualViewport.dispatchEvent(new Event('scroll'))
        window.dispatchEvent(new Event('scroll'))
      }, offset)
      assert.equal(await page.locator('.app-safe-shell header').first().evaluate(el => el.getBoundingClientRect().top), 62,
        'idle viewport offsets must not create a moving layout feedback loop')
    }
    assert.equal(await page.evaluate(() => window.__rootCorrections), 0)
    await page.evaluate(() => { visualViewport.scale = 1.5; visualViewport.dispatchEvent(new Event('resize')) })
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).overflowY), 'visible')
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).overflowY), 'visible', 'release root for zoom panning')
    assert.equal(await page.evaluate(() => visualViewport.scale), 1.5)
    await page.evaluate(() => {
      document.documentElement.removeAttribute('data-test-large-viewport')
      Object.assign(visualViewport, { height: 350, offsetTop: 24, scale: 1 })
      visualViewport.dispatchEvent(new Event('resize'))
    })
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).overflowY), 'visible')
    assert.equal(await page.locator('.app-safe-shell').evaluate(el => el.getBoundingClientRect().bottom), 374)
    await page.evaluate(() => {
      Object.assign(visualViewport, { height: 812, offsetTop: 24 })
      visualViewport.dispatchEvent(new Event('resize'))
      document.documentElement.setAttribute('data-test-large-viewport', '')
    })
    assert.equal(await page.locator('.app-safe-shell header').first().evaluate(el => el.getBoundingClientRect().top), 62)
    assert.equal(await page.locator('.app-safe-shell').evaluate(el => el.getBoundingClientRect().bottom), 874)
    assert.equal(await page.evaluate(() => window.__rootCorrections), 0)
    mkdirSync('/tmp/rainver-pwa-no-jitter', { recursive: true })
    await page.screenshot({ path: '/tmp/rainver-pwa-no-jitter/home.png', fullPage: true, animations: 'disabled' })
    await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
    await page.getByRole('log', { name: 'Conversation messages', exact: true }).waitFor()
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--app-safe-top', '62px')
      document.documentElement.style.setProperty('--app-safe-bottom', '34px')
    })
    await page.locator('[data-mobile-conversation-header] button').last().click()
    const drawer = page.locator('.mobile-conversation-drawer')
    await drawer.waitFor()
    assert.equal((await drawer.boundingBox()).y, 62)
    await page.screenshot({ path: '/tmp/rainver-pwa-no-jitter/drawer.png', fullPage: true, animations: 'disabled' })
    assert.equal(await page.evaluate(() => window.__rootCorrections), 0)
  } finally { await page.close() }
})

test('Viewport top schemes show version evidence and preserve only bounded verdicts across reload', async () => {
  const shots = '/tmp/rainver-top-comparison'
  mkdirSync(shots, { recursive: true })
  for (const locale of ['en', 'zh-CN']) for (const theme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 390, height: 874 }, serviceWorkers: 'block' })
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      let apiCalls = 0
      page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/')) apiCalls++ })
      await page.goto(baseUrl + '/viewport-test/index.html')
      await page.locator('[data-probe-version-status="current"]').waitFor()
      await page.getByText(locale === 'en' ? 'Test page version · TOP-TEST-2' : '测试页版本 · TOP-TEST-2', { exact: true }).waitFor()
      const modes = ['baseline', 'solid', 'text-clip', 'clearance', 'sticky']
      const group = page.getByRole('group', { name: locale === 'en' ? 'Top-edge comparison' : '顶部方案对照', exact: true })
      for (const [index, mode] of modes.entries()) {
        await group.getByRole('button').nth(index).click()
        await page.evaluate(() => {
          document.documentElement.style.setProperty('--app-safe-top', '62px')
          document.documentElement.style.setProperty('--app-safe-bottom', '34px')
          document.querySelector('.viewport-test-shell main').scrollTop = 0
        })
        const geometry = await page.locator('.viewport-test-shell').evaluate(shell => {
          const target = shell.querySelector('[data-top-target]'), edge = document.querySelector('.viewport-test-top-surface')
          return { target: target.getBoundingClientRect().top, bottom: shell.getBoundingClientRect().bottom,
            inset: getComputedStyle(shell.querySelector('header')).paddingTop,
            surface: edge ? { parent: edge.parentElement.tagName, height: edge.getBoundingClientRect().height,
              clip: getComputedStyle(edge).backgroundClip, pointer: getComputedStyle(edge).pointerEvents } : null,
            overflow: document.documentElement.scrollWidth > innerWidth }
        })
        assert.equal(geometry.bottom, 874, 'top comparison must not change C bottom height')
        assert.equal(geometry.overflow, false)
        assert.ok(geometry.target >= 62)
        assert.equal(parseFloat(geometry.inset), 62 + 10.5 + (mode === 'clearance' ? 16 : 0))
        if (mode === 'solid' || mode === 'text-clip') {
          assert.equal(geometry.surface.parent, 'BODY', 'surface must not be inside clipped Shell')
          assert.equal(geometry.surface.height, mode === 'solid' ? 62 : 11)
          assert.equal(geometry.surface.pointer, 'none')
          if (mode === 'text-clip') assert.equal(geometry.surface.clip, 'text')
        } else assert.equal(geometry.surface, null)
        assert.equal(new URL(page.url()).searchParams.get('top'), mode)
        await page.screenshot({ path: `${shots}/${locale}-${theme}-${mode}.png`, animations: 'disabled' })
        await page.getByRole('button', { name: locale === 'en' ? 'Still blurred' : '仍虚化', exact: true }).click()
      }
      const editor = page.getByRole('textbox', { name: locale === 'en' ? 'Type here to test the keyboard' : '在此输入以测试键盘', exact: true })
      await editor.fill('PRIVATE-TOP-COMPARISON')
      assert.equal(await editor.evaluate(el => getComputedStyle(el).fontSize), '16px')
      await page.reload()
      assert.equal(await page.locator('.viewport-test-shell').getAttribute('data-top'), 'sticky')
      const outcomes = page.getByRole('list', { name: locale === 'en' ? 'Your comparison results' : '我的对照结果', exact: true })
      assert.equal(await outcomes.locator('li').count(), 5)
      assert.equal(await outcomes.getByText(locale === 'en' ? /Still blurred/ : /仍虚化/).count(), 5)
      assert.equal(await editor.inputValue(), '')
      assert.ok(!(await page.evaluate(() => sessionStorage.getItem('rainver:viewport-top-observations'))).includes('PRIVATE-TOP-COMPARISON'))
      await page.route('**/version.json?*', route => route.fulfill({ json: { id: 'different-server-build', builtAt: 'today' } }))
      await page.getByRole('button', { name: locale === 'en' ? 'Check for updates' : '检查更新', exact: true }).click()
      await page.locator('[data-probe-version-status="available"]').waitFor()
      assert.equal(await page.getByText(/different-server-build/).count(), 1)
      await page.route('**/version.json?*', route => route.abort())
      await page.getByRole('button', { name: locale === 'en' ? 'Check for updates' : '检查更新', exact: true }).click()
      await page.locator('[data-probe-version-status="error"]').waitFor()
      assert.equal(apiCalls, 0)
    } finally { await page.close() }
  }
})

test('Collaboration threshold reminder stays above the composer and dismisses only that notice', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 900 }, serviceWorkers: 'block' })
  try {
    await page.addInitScript(() => localStorage.setItem('rainver:locale', 'en'))
    await mockApi(page)
    let collaborationReads = 0
    await page.route('**/api/v1/queries/room.collaboration.get**', route => {
      collaborationReads++
      return route.fulfill({ json: { status: 'succeeded', data: { collaboration: null } } })
    })
    const notices = []
    const notice = count => ({ ...message, id: `reminder-${count}`, role: 'system',
      content: `Reached ${count} handoffs. Latest result: finished.`,
      metadata_json: { room_display: 'system_notice', execution_event: 'collaboration_reminder',
        execution_details: { delegations_used: count } } })
    await page.route('**/api/v1/**/messages*', route => route.fulfill({ json: { ...pageOf([message, ...notices]), queued: [] } }))
    const url = `${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`
    const banner = page.getByTestId('conversation-collaboration-reminder')
    await page.goto(url)
    await page.getByRole('log').getByText('UnbrokenHeading', { exact: false }).first().waitFor()
    assert.equal(await banner.count(), 0)
    assert.equal(await page.getByText('Task collaboration', { exact: true }).count(), 0)
    notices.push(notice(25))
    await banner.getByText('Task collaboration reached 25 handoffs. Work continues.').waitFor()
    const composer = page.locator('[data-conversation-composer]')
    assert.ok((await banner.boundingBox()).y < (await composer.boundingBox()).y)
    assert.equal(await page.getByRole('log').getByText('Reached 25 handoffs.', { exact: false }).count(), 0)
    await banner.getByText('Show task collaboration details', { exact: true }).click()
    await banner.getByText('Latest result: finished.', { exact: false }).waitFor()
    await page.screenshot({ path: '/tmp/rainver-threshold-reminder-mobile.png' })
    await banner.getByRole('button', { name: 'Dismiss task collaboration reminder' }).click()
    await banner.waitFor({ state: 'detached' })
    await page.reload()
    await page.getByRole('log').getByText('UnbrokenHeading', { exact: false }).first().waitFor()
    assert.equal(await banner.count(), 0)
    notices.push(notice(50))
    await banner.getByText('Task collaboration reached 50 handoffs. Work continues.').waitFor()

    await page.setViewportSize({ width: 1280, height: 900 })
    await page.route('**/api/v1/projects/*/mainline-room', route => route.fulfill({ json: { room, viewer_can_write: true } }))
    await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/files`)
    const sidecar = page.getByTestId('project-chat-sidecar')
    // Beside Files, which has a sidebar of its own, the chat waits behind its button.
    await page.getByRole('button', { name: 'Open Project chat', exact: true }).click()
    await sidecar.getByTestId('conversation-collaboration-reminder').getByText('Task collaboration reached 50 handoffs. Work continues.').waitFor()
    assert.equal(await sidecar.getByText('Task collaboration', { exact: true }).count(), 0)
    assert.equal(collaborationReads, 0, 'Room and Project chat do not fetch the removed collaboration controls')
    await page.screenshot({ path: '/tmp/rainver-threshold-reminder-sidecar.png' })
  } finally {
    await page.close()
  }
})

test('Project Runtime settings opens the Assistant defaults on a phone', async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' })
  try {
    await mockApi(page)
    await page.route(`**/api/v1/projects/${project.id}`, route => route.fulfill({ json: { ...project, owner_user_id: 'user-layout' } }))
    await page.route('**/api/v1/agents/system-assistant?*', route => route.fulfill({ json: { assistant: { id: 'project-assistant' } } }))
    await page.route('**/api/v1/agents/project-assistant/runtime-profiles', route => route.fulfill({ json: [
      { id: 'default-cli', name: 'Claude on Host', runtime_key: 'claude_code', is_default: true },
      { id: 'other-cli', name: 'Codex on Host', runtime_key: 'codex_cli', is_default: false },
    ] }))
    await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}?settings=runtime`)
    const dialog = page.getByRole('dialog', { name: 'Runtime settings' })
    await dialog.getByRole('radio', { name: /Claude on Host/ }).waitFor()
    assert.equal(await dialog.getByRole('radio', { name: /Claude on Host/ }).isChecked(), true)
    await page.screenshot({ path: `/tmp/rainver-project-assistant-runtime-390.png` })
  } finally { await page.close() }
})

test('Project chat header keeps its size beside the Files sidebar, which names a long host and branch', async () => {
  const screenshots = process.env.PROJECT_CHAT_HEADER_SHOTS
  if (screenshots) mkdirSync(screenshots, { recursive: true })
  for (const [locale, theme] of [['en', 'dark'], ['zh-CN', 'light']]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' })
    try {
      await mockApi(page, [
        { ...session, title: 'Rainver Agent 角色化与插件架构评估'.repeat(4) },
        ...Array.from({ length: 24 }, (_, index) => ({ ...session, id: `history-${index}`, title: `History ${index}`, created_at: '2026-10-22T18:00:00.000Z', updated_at: '2026-10-22T18:00:00.000Z' })),
      ])
      await page.route('**/api/v1/projects/*/mainline-room', route => route.fulfill({ json: { room, viewer_can_write: false } }))
      const host = 'server-desktop-' + 'long-host-name-'.repeat(8)
      const branch = 'feature/' + 'long-branch-name-'.repeat(8)
      await page.route('**/api/v1/**/locations', route => route.fulfill({ json: [{
        id: 'location-layout', status: 'active', execution_ready: true, execution_host_kind: 'remote',
        host_name: host, display_path: '/workspace/' + 'long-path-segment/'.repeat(12),
      }] }))
      await page.route('**/api/v1/**/git/status', route => route.fulfill({ json: {
        is_repo: true, branch, files: [], truncated: false,
      } }))
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/files`)
      const files = page.getByTestId('files-sidebar')
      const switcher = page.getByTestId('sidecar-switcher')
      const header = page.getByTestId('sidecar-desktop-header')
      // Beside Files, which has a sidebar of its own, the chat waits behind its button.
      await page.getByRole('button', { name: locale === 'en' ? 'Open Project chat' : '打开项目对话', exact: true }).click()
      await switcher.getByText(/Rainver Agent/).waitFor({ timeout: 10_000 })
      await files.waitFor()
      const hostBadge = files.getByText(host, { exact: false })
      const branchBadge = files.getByTitle(branch, { exact: true }).locator('.truncate')
      await hostBadge.waitFor({ timeout: 10_000 })
      await branchBadge.waitFor({ timeout: 10_000 })
      for (const badge of [hostBadge, branchBadge]) {
        assert.ok(await badge.evaluate(label => label.scrollWidth > label.clientWidth))
      }
      assert.ok(await files.evaluate(el => el.scrollWidth <= el.clientWidth))
      const chatBounds = await header.boundingBox()
      assert.ok(await header.getByTestId('sidecar-audience').isVisible())
      if (screenshots) await page.screenshot({ path: `${screenshots}/${locale}-${theme}.png` })
      await switcher.click()
      assert.equal(await switcher.getAttribute('aria-expanded'), 'true')
      const menu = page.getByTestId('sidecar-navigator')
      await menu.waitFor()
      const popover = page.getByRole('dialog').filter({ has: menu })
      const menuBounds = await popover.boundingBox()
      assert.ok(Math.abs(menuBounds.x - chatBounds.x - 8) <= 1)
      assert.ok(Math.abs(chatBounds.x + chatBounds.width - menuBounds.x - menuBounds.width - 8) <= 1)
      assert.ok(Math.abs(menuBounds.y - chatBounds.y - chatBounds.height - 8) <= 1)
      assert.ok(menuBounds.height > 352 && menuBounds.y + menuBounds.height <= 900)
      assert.ok(await menu.getByRole('tabpanel').evaluate(el => el.scrollHeight > el.clientHeight))
      assert.ok(await page.getByText('第二项不能按照超出可见区域的列宽换行。').isVisible())
      if (screenshots) await page.screenshot({ path: `${screenshots}/${locale}-${theme}-menu.png` })
      await page.keyboard.press('Escape')
      await menu.waitFor({ state: 'hidden' })
      assert.equal(await switcher.getAttribute('aria-expanded'), 'false')
      await page.locator('[data-testid="sidecar-switcher"]:focus').waitFor({ timeout: 2_000 })
      const resize = header.locator('..').getByRole('separator')
      const handle = await resize.boundingBox()
      await page.mouse.move(handle.x + handle.width / 2, handle.y + 25)
      await page.mouse.down()
      await page.mouse.move(handle.x - 290, handle.y + 25, { steps: 8 })
      await page.mouse.up()
      assert.ok(await files.getByRole('button', { name: locale === 'en' ? 'New Folder' : '新建文件夹' }).isVisible())
      assert.ok(await files.getByRole('button', { name: locale === 'en' ? 'New File' : '新建文件', exact: true }).isVisible())
      assert.ok(await files.evaluate(el => el.scrollWidth <= el.clientWidth))
      assert.equal((await header.boundingBox()).height, chatBounds.height)
      if (screenshots) await page.screenshot({ path: `${screenshots}/${locale}-${theme}-narrow.png` })
    } finally {
      await page.close()
    }
  }
})

test('Keyboard shortcuts save a captured key with a pointer click', async () => {
  const page = await browser.newPage({ serviceWorkers: 'block' })
  try {
    await page.addInitScript(() => localStorage.setItem('rainver:locale', 'en'))
    await mockApi(page)
    await page.goto(baseUrl + '/settings')
    await page.getByRole('link', { name: 'Open keyboard shortcuts' }).click()
    await page.getByRole('button', { name: 'Change' }).click()
    const recorder = page.getByRole('button', { name: 'Press a key or combination' })
    await page.waitForFunction(() => document.activeElement?.textContent === 'Press a key or combination')
    await page.keyboard.press('J')
    await page.getByRole('button', { name: 'J', exact: true }).waitFor()
    await page.keyboard.press('Alt+KeyJ')
    assert.equal(await recorder.count(), 0)
    await page.getByRole('button', { name: 'Alt + J', exact: true }).waitFor()
    const shots = process.env.VOICE_INPUT_SHOTS
    if (shots) {
      mkdirSync(shots, { recursive: true })
      await page.screenshot({ path: `${shots}/shortcut-capture.png` })
    }
    const save = page.getByRole('button', { name: 'Save', exact: true })
    await save.hover()
    await page.mouse.down()
    assert.ok(await save.isVisible())
    await page.mouse.up()
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    await page.getByText('Shortcut saved.', { exact: true }).waitFor()
    await page.reload()
    await page.getByText('Alt + J', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Change' }).click()
    await recorder.press('ShiftLeft')
    await save.click()
    await page.locator('kbd').getByText('Left Shift', { exact: true }).waitFor()
  } finally {
    await page.close()
  }
})

test('Conversation voice input can cancel in Agent Work, keep a draft, or send directly', async () => {
  const shots = process.env.VOICE_INPUT_SHOTS
  if (shots) mkdirSync(shots, { recursive: true })
  for (const [locale, theme, width, agentWork, touch, projectChat, directChat] of [['zh-CN', 'dark', 390], ['en', 'light', 1280], ['en', 'dark', 390, true], ['en', 'light', 1440, true], ['en', 'light', 390, false, true], ['en', 'light', 1280, false, false, true], ['en', 'light', 1280, false, false, false, true]]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, hasTouch: !!touch, serviceWorkers: 'block' })
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
        window.voiceMicrophoneStops = 0
        navigator.mediaDevices.getUserMedia = async () => {
          const stream = new MediaStream()
          stream.getTracks = () => [{ stop: () => { window.voiceMicrophoneStops += 1 } }]
          return stream
        }
        window.AudioContext = class {
          createMediaStreamSource() { return { connect() {}, disconnect() {} } }
          createAnalyser() {
            return { getFloatTimeDomainData(samples) { samples.fill(0.2) } }
          }
          async resume() {}
          async close() {}
        }
        window.MediaRecorder = class {
          static isTypeSupported() { return true }
          mimeType = 'audio/webm;codecs=opus'
          state = 'inactive'
          start() { this.state = 'recording' }
          stop() {
            this.state = 'inactive'
            this.ondataavailable({ data: new Blob(['sample'], { type: this.mimeType }) })
            this.onstop()
          }
        }
      }, { locale, theme })
      await mockApi(page, [session], [])
      let writable = true
      await page.route(`**/api/v1/rooms/${room.id}`, route => route.fulfill({ json: {
        room, viewer_can_write: writable, other_member_names: [], agent_count: 0, agent_members: [], user_members: [],
      } }))
      await page.route('**/api/v1/**/execution-context', route => route.fulfill({ json: {
        summary: {
          session_id: session.id, state: 'initialized', can_send: true,
          host: { host_id: 'host-layout', host_name: 'Laptop', online: true, managed_workspace_available: true },
          primary: { kind: 'managed', managed_workspace_id: session.id, display_path: null }, attachments: [],
        },
        available_hosts: [], available_runtime_profiles: [], available_primary_locations: [],
      } }))
      const sent = []
      const sendKeys = []
      let dispatchFailure = null
      let dispatchGate
      await page.route('**/api/v1/actions/room.message.send', async route => {
        sent.push(route.request().postDataJSON())
        sendKeys.push(route.request().headers()['idempotency-key'])
        assert.equal(route.request().headers()['x-rainver-space-id'], room.space_id)
        if (dispatchGate) await dispatchGate
        if (dispatchFailure === 'refusal') return route.fulfill({ status: 409, json: { error: { code: 'operation_conflict', message: 'Original conversation unavailable' } } })
        if (dispatchFailure === 'unknown') return route.fulfill({ status: 503, json: { detail: 'Receipt unavailable' } })
        return route.fulfill({ json: { status: 'succeeded', data: {
          status: 'queued', room_id: room.id, session_id: session.id, space_id: room.space_id, queued_id: 'queued-voice',
        } } })
      })
      await page.route('**/api/v1/**/messages?*', route => route.fulfill({ json: {
        ...pageOf([]), queued: sent.map(({ content }) => ({
          id: 'queued-voice', room_id: room.id, session_id: session.id, user_id: 'user-layout',
          content, status: 'queued', released_message_id: null, failure_reason: null, created_at: now,
        })),
      } }))
      let uploads = 0
      let transcriptionGate
      let failTranscription = false
      await page.route('**/api/v1/conversation-inputs/voice', async route => {
        if (route.request().method() === 'GET') return route.fulfill({ json: { available: true } })
        uploads += 1
        assert.equal(route.request().headers()['x-rainver-space-id'], room.space_id)
        assert.match(route.request().postData(), /Content-Type: audio\/webm/)
        if (transcriptionGate) await transcriptionGate
        if (failTranscription) {
          failTranscription = false
          return route.fulfill({ status: 504, json: { code: 'voice_timeout' } })
        }
        return route.fulfill({ json: { text: '用 Groq 转写 ACP。' } })
      })
      if (directChat) {
        await page.route('**/api/v1/agents/agent-layout', route => route.fulfill({ json: {
          id: 'agent-layout', space_id: room.space_id, name: 'Assistant', status: 'active', agent_kind: 'system_assistant',
        } }))
        await page.route('**/api/v1/agents/*/conversation-backends?*', route => route.fulfill({ json: {
          options: [{ runtime_profile_id: 'runtime-layout', name: 'CLI', runtime_key: 'claude_code', usable: true }],
          binding: { runtime_profile_id: 'runtime-layout', runtime_key: 'claude_code' }, session_config: [],
        } }))
        await page.route(`**/api/v1/sessions/${session.id}/messages`, route => route.fulfill({ json: [] }))
        await page.route(`**/api/v1/sessions/${session.id}`, route => route.fulfill({ json: session }))
        await page.route('**/api/v1/actions/agent.chat.send', route => {
          sent.push(route.request().postDataJSON())
          assert.equal(route.request().headers()['x-rainver-space-id'], room.space_id)
          return route.fulfill({ json: { status: 'succeeded', data: { session_id: session.id, space_id: room.space_id, run_id: 'voice-run' } } })
        })
        await page.goto(`${baseUrl}/spaces/${room.space_id}/agents/agent-layout/chat?session=${session.id}`)
        await page.locator('[data-conversation-input] textarea').fill('Keep this direct draft')
        await page.getByRole('button', { name: 'Record voice and transcribe' }).click()
        await page.getByRole('button', { name: 'Stop recording and transcribe' }).waitFor()
        await page.locator('[data-app-chrome] nav a[href="/home"]:visible').first().click()
        await page.waitForURL('**/home')
        const floating = page.getByRole('region', { name: 'Continuing voice recording' })
        await floating.locator('[data-floating-voice-waveform]').waitFor()
        const receipt = page.waitForResponse(response => response.url().endsWith('/actions/agent.chat.send'))
        await floating.getByRole('button', { name: 'Send', exact: true }).click()
        await receipt
        await floating.waitFor({ state: 'hidden' })
        assert.equal(uploads, 1)
        assert.equal(sent.length, 1)
        assert.equal(sent[0].session_id, session.id)
        assert.equal(sent[0].agent_id, 'agent-layout')
        assert.equal(sent[0].message, '用 Groq 转写 ACP。')
        continue
      }
      if (width >= 1280) {
        await page.goto(baseUrl + '/settings')
        await page.getByRole('link', { name: 'Open keyboard shortcuts' }).click()
        await page.getByRole('heading', { name: 'Keyboard shortcuts' }).waitFor()
        await page.getByRole('button', { name: 'Turn off' }).click()
        await page.getByText('Off', { exact: true }).waitFor()
        await page.getByRole('button', { name: 'Restore default' }).click()
        await page.getByText('Alt + Shift + V', { exact: true }).waitFor()
        await page.getByRole('button', { name: 'Change' }).click()
        const recorder = page.getByRole('button', { name: 'Press a key or combination' })
        await recorder.press('Escape')
        await page.getByRole('dialog').waitFor({ state: 'hidden' })
        await page.getByRole('button', { name: 'Change' }).click()
        await recorder.press('AltRight')
        await page.getByRole('button', { name: 'Save', exact: true }).click()
        await page.getByRole('button', { name: 'Test', exact: true }).click()
        await page.getByRole('button', { name: 'Press your shortcut' }).press('AltRight')
        await page.getByText('Shortcut detected.', { exact: true }).waitFor()
        if (shots) await page.screenshot({ path: `${shots}/keyboard-shortcuts.png` })
      }
      if (agentWork) {
        await page.goto(baseUrl + '/agent-work')
        await page.locator('[data-work-row]').first().click()
      } else if (projectChat) {
        await page.route('**/api/v1/projects/*/mainline-room', route => route.fulfill({ json: { room, viewer_can_write: true } }))
        await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/files?projectChat=1`)
      } else await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      const editor = page.getByRole('textbox', { name: 'Room message' })
      const record = page.getByRole('button', { name: locale === 'en' ? 'Record voice and transcribe' : '录音并转写' })
      const stop = page.getByRole('button', { name: locale === 'en' ? 'Stop recording and transcribe' : '结束录音并转写' })
      const sendVoice = page.getByRole('button', { name: locale === 'en' ? 'Stop recording and send' : '结束录音并发送' })
      if (projectChat) {
        const sidecar = page.getByTestId('project-chat-sidecar')
        await sidecar.getByRole('textbox', { name: 'Room message' }).fill('Keep this project draft')
        await record.click()
        await stop.waitFor()
        await page.locator('[data-app-chrome] nav a[href="/home"]:visible').first().click()
        await page.waitForURL('**/home')
        const floating = page.getByRole('region', { name: 'Continuing voice recording' })
        await floating.locator('[data-floating-voice-waveform]').waitFor()
        assert.equal(uploads, 0)
        const sentRequest = page.waitForResponse(response => response.url().endsWith('/actions/room.message.send'))
        await floating.getByRole('button', { name: 'Send', exact: true }).click()
        await sentRequest
        await floating.waitFor({ state: 'hidden' })
        assert.equal(uploads, 1)
        assert.equal(sent.length, 1)
        assert.equal(sent[0].session_id, session.id)
        assert.equal(sent[0].room_id, room.id)
        assert.equal(sent[0].content, '用 Groq 转写 ACP。')
        continue
      }
      if (touch) {
        const composer = page.locator('[data-conversation-input]')
        assert.ok((await editor.boundingBox()).height <= 48)
        await editor.fill('Keep this draft')
        await page.getByRole('button', { name: 'Switch to hold to talk' }).tap()
        const hold = page.getByRole('button', { name: 'Hold to talk' })
        await hold.waitFor()
        assert.equal(await editor.isVisible(), false)
        assert.ok((await composer.boundingBox()).height <= 58)
        assert.ok(await page.getByRole('button', { name: 'Switch to keyboard' }).evaluate(button => button === document.activeElement))
        await page.getByRole('button', { name: 'Switch to keyboard' }).tap()
        await editor.waitFor()
        assert.equal(await editor.innerText(), 'Keep this draft')
        assert.ok(await editor.evaluate(element => element === document.activeElement))
        await page.getByRole('button', { name: 'Switch to hold to talk' }).tap()
        const bounds = await hold.boundingBox()
        const point = { x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2) }
        const cdp = await page.context().newCDPSession(page)
        const touchEvent = (type, touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints })
        await touchEvent('touchStart', [point])
        await hold.getByText(/Release to send/).waitFor()
        await touchEvent('touchMove', [{ ...point, y: point.y - 65 }])
        await hold.getByText('Release to cancel', { exact: true }).waitFor()
        await touchEvent('touchEnd', [])
        await page.getByText('Hold to talk', { exact: true }).waitFor()
        assert.equal(uploads, 0)
        assert.equal(sent.length, 0)
        if (shots) await page.locator('[data-conversation-input]').screenshot({ path: `${shots}/hold-to-talk.png` })
        await touchEvent('touchStart', [point])
        await hold.getByText(/Release to send/).waitFor()
        const sentRequest = page.waitForResponse(response => response.url().endsWith('/actions/room.message.send'))
        await touchEvent('touchEnd', [])
        await sentRequest
        assert.equal(uploads, 1)
        assert.equal(sent.length, 1)
        assert.match(sent[0].content, /^Keep this draft\s+用 Groq 转写 ACP。$/)
        await page.getByRole('button', { name: 'Switch to keyboard' }).tap()
        await record.waitFor()
        continue
      }
      if (agentWork) {
        await record.waitFor()
        const shortcut = width < 1024 ? 'Alt+Shift+KeyV' : 'AltRight'
        await editor.fill('Keep this draft')
        if (width < 1024) {
          await page.locator('[data-mobile-conversation-header] button').first().focus()
        } else {
          const link = page.locator('[data-app-chrome] nav a[href="/home"]:visible').first()
          await link.focus()
          assert.ok(await link.evaluate(element => !element.closest('[data-conversation-shortcut-context]')))
        }
        await page.keyboard.press(shortcut)
        await stop.waitFor()
        await page.keyboard.press('Escape')
        await record.waitFor()
        await page.waitForFunction(() => window.voiceMicrophoneStops === 1)
        assert.equal(await editor.innerText(), 'Keep this draft')
        assert.ok(await editor.evaluate(element => document.activeElement === element))
        assert.equal(uploads, 0)
        assert.equal(sent.length, 0)
        await editor.evaluate(element => element.blur())
        assert.ok(await page.evaluate(() => document.activeElement === document.body))
        await page.keyboard.press(shortcut)
        await stop.waitFor()
        await page.keyboard.press('Escape')
        await record.waitFor()
        await page.waitForFunction(() => window.voiceMicrophoneStops === 2)
        if (width >= 1024) {
          const home = page.locator('[data-app-chrome] nav a[href="/home"]:visible').first()
          const floating = page.getByRole('region', { name: 'Continuing voice recording' })
          for (const [index, failure] of [null, 'refusal', 'unknown'].entries()) {
            dispatchFailure = failure
            await record.click()
            await stop.waitFor()
            await home.click()
            await page.waitForURL('**/home')
            await floating.waitFor()
            assert.equal(await editor.count(), 0)
            await floating.getByText(item.title, { exact: true }).waitFor()
            assert.equal(uploads, index)
            const sentRequest = page.waitForResponse(response => response.url().endsWith('/actions/room.message.send'))
            await floating.getByRole('button', { name: 'Send', exact: true }).click()
            await sentRequest
            assert.equal(sent.at(-1).session_id, session.id)
            assert.equal(sent.at(-1).room_id, room.id)
            assert.equal(sent.at(-1).content, '用 Groq 转写 ACP。')
            if (failure) {
              await floating.getByText('用 Groq 转写 ACP。', { exact: true }).waitFor()
              await floating.getByRole('link', { name: 'Open original conversation' }).waitFor()
              dispatchFailure = null
              const retried = page.waitForResponse(response => response.url().endsWith('/actions/room.message.send'))
              await floating.getByRole('button', { name: 'Retry', exact: true }).click()
              await retried
              if (failure === 'refusal') assert.notEqual(sendKeys.at(-1), sendKeys.at(-2))
              else assert.equal(sendKeys.at(-1), sendKeys.at(-2))
            }
            await floating.waitFor({ state: 'hidden' })
            if (index < 2) {
              await page.locator('[data-app-chrome] nav a[href="/agent-work"]:visible').first().click()
              await page.locator('[data-work-row]').first().click()
              await editor.getByText('Keep this draft', { exact: true }).waitFor()
            }
          }
          assert.equal(uploads, 3)
          assert.equal(sent.length, 5)
          await page.locator('[data-app-chrome] nav a[href="/agent-work"]:visible').first().click()
          await page.locator('[data-work-row]').first().click()
          await record.click()
          await stop.waitFor()
          await home.click()
          await floating.waitFor()
          await floating.locator('[data-floating-voice-waveform] span[style*="scaleY(0.8"]').first().waitFor()
          await floating.getByRole('button', { name: 'Convert to text and save to original draft' }).click()
          await floating.waitFor({ state: 'hidden' })
          assert.ok(page.url().endsWith('/home'))
          assert.equal(uploads, 4)
          assert.equal(sent.length, 5)
          await page.locator('[data-app-chrome] nav a[href="/agent-work"]:visible').first().click()
          await page.locator('[data-work-row]').first().click()
          await editor.getByText('用 Groq 转写 ACP。', { exact: true }).waitFor()
          assert.match(await editor.innerText(), /Keep this draft/)
          await record.click()
          await stop.waitFor()
          await home.click()
          await floating.waitFor()
          writable = false
          await floating.getByRole('button', { name: 'Send', exact: true }).click()
          await floating.waitFor({ state: 'hidden' })
          assert.equal(uploads, 4)
          assert.equal(sent.length, 5)
        }
        continue
      }
      if (locale === 'en') await page.clock.install()
      await editor.fill('保留现有草稿')
      if (locale === 'en') {
        await page.keyboard.down('AltRight')
        await page.keyboard.press('Shift')
        await page.keyboard.up('AltRight')
        assert.equal(await stop.count(), 0)
        await page.keyboard.down('AltRight')
        await editor.fill('保留现有草稿和更新')
        await record.focus()
        await page.keyboard.up('AltRight')
      }
      else await record.click()
      await stop.waitFor()
      const composer = page.locator('[data-conversation-input]')
      await page.mouse.move(0, 0)
      const frame = await composer.boundingBox()
      const stopBox = await stop.boundingBox()
      const sendBox = await sendVoice.boundingBox()
      assert.ok(Math.abs(stopBox.width - frame.width / 2) <= 2)
      assert.ok(Math.abs(sendBox.width - frame.width / 2) <= 2)
      assert.ok(Math.abs(sendBox.x - stopBox.x - stopBox.width) <= 1)
      assert.ok(Math.min(stopBox.height, sendBox.height) >= frame.height - 2)
      const stopIcon = await stop.locator('svg').boundingBox()
      const sendIcon = await sendVoice.locator('svg').boundingBox()
      assert.ok(Math.abs(stopIcon.y + stopIcon.height / 2 - (stopBox.y + stopBox.height / 2)) <= 1)
      assert.ok(Math.abs(sendIcon.y + sendIcon.height / 2 - (sendBox.y + sendBox.height / 2)) <= 1)
      const colors = () => composer.locator('[data-voice-stop] button').evaluateAll(buttons =>
        buttons.map(button => getComputedStyle(button).backgroundColor))
      const neutral = await colors()
      assert.equal(neutral[0], neutral[1])
      await stop.hover()
      await page.waitForFunction(color => getComputedStyle(document.querySelector('[data-voice-stop] button')).backgroundColor !== color, neutral[0])
      assert.equal((await colors())[1], neutral[1])
      await page.mouse.move(0, 0)
      await page.waitForFunction(color => getComputedStyle(document.querySelector('[data-voice-stop] button')).backgroundColor === color, neutral[0])
      await composer.locator('span[style*="scaleY(0.8"]').first().waitFor()
      assert.equal(uploads, 0)
      if (shots) await page.locator('[data-conversation-input]').screenshot({ path: `${shots}/${locale}-recording.png` })
      await page.evaluate(() => {
        const after = window.setTimeout
        const held = []
        window.setTimeout = (run, delay, ...args) => delay === 20 ? held.push(() => run(...args)) : after(run, delay, ...args)
        window.runFocusRestores = () => { window.setTimeout = after; held.forEach(run => run()); return held.length }
      })
      if (locale === 'en') {
        await page.clock.fastForward('04:59')
        assert.equal(uploads, 0)
        await page.clock.fastForward('00:01')
      } else {
        await stop.click({ position: { x: 8, y: 8 } })
      }
      await editor.getByText('用 Groq 转写 ACP。', { exact: true }).waitFor()
      assert.match(await editor.innerText(), /保留现有草稿/)
      assert.ok(await editor.evaluate(element => document.activeElement === element))
      assert.equal(uploads, 1)
      assert.equal(sent.length, 0)
      if (shots) await page.locator('[data-conversation-input]').screenshot({ path: `${shots}/${locale}-draft.png` })
      const draft = locale === 'en' ? '' : '与语音一起发送'
      // Replaced at once, as a person does: the cursor the editor restores 20ms after regaining focus lands between the two keys.
      await page.keyboard.press('ControlOrMeta+a')
      assert.ok(await page.evaluate(() => window.runFocusRestores()) > 0)
      if (draft) await page.keyboard.insertText(draft)
      else await page.keyboard.press('Backspace')
      assert.equal((await editor.innerText()).trim(), draft)
      await editor.evaluate(element => {
        window.voiceDraftSeen = false
        const observer = new MutationObserver(records => {
          if (element.textContent.includes('用 Groq 转写 ACP。') || records.some(record =>
            record.oldValue?.includes('用 Groq 转写 ACP。') || [...record.addedNodes].some(node => node.textContent.includes('用 Groq 转写 ACP。')))) window.voiceDraftSeen = true
        })
        observer.observe(element, { childList: true, characterData: true, characterDataOldValue: true, subtree: true })
      })
      await record.click()
      const sentRequest = page.waitForResponse(response => response.url().endsWith('/actions/room.message.send'))
      await sendVoice.waitFor()
      if (locale === 'en') await page.keyboard.press('Enter')
      else await sendVoice.click()
      await sentRequest
      assert.equal(uploads, 2)
      assert.equal(sent.length, 1)
      if (draft) assert.match(sent[0].content, /^与语音一起发送\s+用 Groq 转写 ACP。$/)
      else assert.equal(sent[0].content.trim(), '用 Groq 转写 ACP。')
      assert.equal(sent[0].session_id, session.id)
      await page.getByTestId('queued-queued-voice').getByText(/用 Groq 转写 ACP。/).waitFor()
      assert.equal(await page.evaluate(() => window.voiceDraftSeen), false, 'direct send must never insert the transcript into the draft')
      if (locale === 'zh-CN') {
        failTranscription = true
        const stops = await page.evaluate(() => window.voiceMicrophoneStops)
        await record.click()
        await stop.click()
        const retry = page.getByRole('button', { name: '重试转写' })
        await retry.waitFor()
        assert.equal(uploads, 3)
        await retry.click()
        await editor.getByText('用 Groq 转写 ACP。', { exact: true }).waitFor()
        assert.equal(uploads, 4)
        assert.equal(sent.length, 1)
        assert.equal(await page.evaluate(() => window.voiceMicrophoneStops), stops + 1)
      }
      if (width === 1280) {
        failTranscription = true
        let releaseTranscription
        let releaseDispatch
        dispatchGate = new Promise(resolve => { releaseDispatch = resolve })
        transcriptionGate = new Promise(resolve => { releaseTranscription = resolve })
        try {
          await record.click()
          await sendVoice.click()
          await page.getByText('Processing voice…', { exact: true }).waitFor()
          await page.locator('[data-app-chrome] nav a[href="/home"]:visible').first().click()
          await page.waitForURL('**/home')
          const floating = page.getByRole('region', { name: 'Continuing voice recording' })
          await floating.getByText('Processing voice…', { exact: true }).waitFor()
          assert.equal(sent.length, 1)
          releaseTranscription()
          const retry = floating.getByRole('button', { name: 'Retry transcription' })
          await retry.waitFor()
          assert.equal(uploads, 3)
          assert.equal(sent.length, 1)
          const delivered = page.waitForResponse(response => response.url().endsWith('/actions/room.message.send'))
          await retry.click()
          await floating.getByText('Sending…', { exact: true }).waitFor()
          releaseDispatch()
          await delivered
          await floating.waitFor({ state: 'hidden' })
          assert.equal(uploads, 4)
          assert.equal(sent.length, 2)
          assert.equal(sent[1].session_id, session.id)
          assert.equal(sent[1].content, '用 Groq 转写 ACP。')
        } finally {
          releaseTranscription()
          releaseDispatch()
        }
      }
      if (locale === 'zh-CN') {
        await editor.fill('保留这句')
        dispatchFailure = 'refusal'
        await record.click()
        await sendVoice.waitFor()
        const refused = page.waitForResponse(response => response.url().endsWith('/actions/room.message.send'))
        await sendVoice.click()
        assert.equal((await refused).status(), 409)
        const recovered = page.locator('[data-conversation-input]').getByText('用 Groq 转写 ACP。', { exact: true })
        await recovered.waitFor()
        await page.reload()
        await recovered.waitFor()
        assert.match(await editor.innerText(), /保留这句/)
        dispatchFailure = null
        const retried = page.waitForResponse(response => response.url().endsWith('/actions/room.message.send'))
        await page.getByRole('button', { name: '发送', exact: true }).click()
        assert.equal((await retried).status(), 200)
        assert.match(sent.at(-1).content, /^保留这句\s+用 Groq 转写 ACP。$/)
        await recovered.waitFor({ state: 'hidden' })
      }
    } finally {
      await page.close()
    }
  }
})

test('Instance Settings exposes Groq inside Voice transcription', async () => {
  const shots = process.env.VOICE_INPUT_SHOTS
  if (shots) mkdirSync(shots, { recursive: true })
  for (const [locale, theme, width] of [['zh-CN', 'dark', 390], ['en', 'light', 1280]]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    const chinese = locale === 'zh-CN'
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      await mockApi(page)
      await page.route('**/api/v1/me', route => route.fulfill({ json: {
        id: 'user-layout', name: 'Tester', email: 'layout@example.test',
        default_space_id: room.space_id, instance_role: 'admin', is_instance_admin: true,
      } }))
      let voice = { enabled: false, has_api_key: false, cleanup_providers: [{ id: 'text-layout', name: 'Text API', space_name: 'Personal', models: ['chat-model'] }], provider: 'groq', model: 'whisper-large-v3', providers: [
        { id: 'groq', label: 'Groq', models: [
          { id: 'whisper-large-v3', label: 'Whisper Large V3' },
          { id: 'whisper-large-v3-turbo', label: 'Whisper Large V3 Turbo' },
        ] },
      ] }
      let saves = 0
      await page.route('**/api/v1/system/instance-settings', route => {
        const request = route.request()
        if (request.method() === 'GET') return route.fulfill({ json: { voice_transcription: voice } })
        assert.equal(request.method(), 'PUT')
        const expected = {
          voice_transcription_enabled: saves < 2,
          voice_transcription_provider: 'groq',
          voice_transcription_model: saves === 0 ? 'whisper-large-v3' : 'whisper-large-v3-turbo',
          ...(saves === 0 ? { voice_transcription_api_key: 'test-key', voice_transcription_cleanup_enabled: true, voice_transcription_cleanup_selection: { provider_id: 'text-layout', model: 'chat-model' } } : {}),
        }
        assert.deepEqual(request.postDataJSON(), expected)
        saves += 1
        voice = { ...voice, enabled: expected.voice_transcription_enabled, cleanup_enabled: true, cleanup_selection: { provider_id: 'text-layout', model: 'chat-model' }, model: expected.voice_transcription_model, has_api_key: true }
        return route.fulfill({ json: { status: 'succeeded', data: { voice_transcription: voice } } })
      })
      await page.goto(`${baseUrl}/instance-settings`)
      const section = page.getByRole('region', { name: chinese ? '语音转写' : 'Voice transcription' })
      assert.match(await section.getByRole('button', { name: chinese ? '供应商' : 'Provider', exact: true }).innerText(), /Groq/)
      const toggle = section.getByRole('switch', { name: chinese ? '为所有空间启用语音转写' : 'Enable voice transcription for all Spaces' })
      const key = section.getByLabel(chinese ? 'API Key' : 'API key', { exact: true })
      await key.waitFor()
      if (shots) await page.screenshot({ path: `${shots}/${locale}-instance-settings.png` })
      await toggle.check()
      const save = section.getByRole('button', { name: chinese ? '保存设置' : 'Save settings' })
      assert.equal(await save.isDisabled(), true)
      const cleanup = section.getByRole('switch', { name: chinese ? '允许轻度整理语音转录' : 'Allow light transcript cleanup' })
      await section.getByRole('button', { name: chinese ? '整理供应商' : 'Cleanup provider' }).click()
      await page.getByRole('option', { name: 'Text API · Personal' }).click()
      assert.match(await section.getByRole('button', { name: chinese ? '整理模型' : 'Cleanup model' }).innerText(), /chat-model/)
      await cleanup.check()
      await key.fill('test-key')
      await save.click()
      const replacement = section.getByLabel(chinese ? '更换 API Key' : 'Replace API key', { exact: true })
      await replacement.waitFor()
      assert.equal(await replacement.inputValue(), '')
      if (shots) await section.screenshot({ path: `${shots}/${locale}-instance-configured.png` })
      await page.reload()
      await replacement.waitFor()
      assert.equal(await toggle.isChecked(), true)
      assert.equal(await cleanup.isChecked(), true)
      const model = section.getByRole('button', { name: chinese ? '模型' : 'Model', exact: true })
      await model.click()
      if (shots) await page.screenshot({ path: `${shots}/${locale}-models.png` })
      await page.getByRole('option', { name: 'Whisper Large V3 Turbo' }).click()
      await save.click()
      await section.getByText(chinese ? '语音转写设置已保存。' : 'Voice transcription settings saved.').waitFor()
      await page.reload()
      await replacement.waitFor()
      assert.match(await model.innerText(), /Turbo/)
      await toggle.uncheck()
      await save.click()
      await section.getByText(chinese ? '语音转写设置已保存。' : 'Voice transcription settings saved.').waitFor()
      assert.equal(saves, 3)
    } finally {
      await page.close()
    }
  }
})

test('new Project Agent chat references a file on a nested directory page', async () => {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 }, serviceWorkers: 'block' })
  try {
    await mockApi(page, [], [])
    const agent = { id: 'picker-agent', space_id: room.space_id, name: 'Picker tester', status: 'active' }
    await page.route('**/api/v1/**/agents/picker-agent', route => route.fulfill({ json: agent }))
    await page.route('**/api/v1/agents/picker-agent', route => route.fulfill({ json: agent }))
    await page.route('**/api/v1/agents/*/conversation-backends?*', route => route.fulfill({ json: {
      options: [{ runtime_profile_id: 'runtime-layout', name: 'CLI', runtime_key: 'claude_code', usable: true,
        workspace_mode: 'location', project_folder_id: folder.id, workspace_location_id: 'picker-location' }],
      binding: { runtime_profile_id: 'runtime-layout', runtime_key: 'claude_code' }, session_config: [],
    } }))
    const reads = []
    await page.route('**/api/v1/**/tree?*', route => {
      const params = new URL(route.request().url()).searchParams
      const path = params.get('path'), offset = Number(params.get('offset'))
      reads.push([path, offset])
      const node = { name: path, type: 'dir', path, children: [] }
      if (path === '.') node.children.push({ name: 'notes', path: 'notes', type: 'dir' })
      else if (offset === 0) node.next_offset = 43
      else node.children.push({ name: 'sample.txt', path: 'notes/sample.txt', type: 'file', size: 16 })
      return route.fulfill({ json: node })
    })
    await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/agents/${agent.id}/chat`)
    await page.getByRole('button', { name: 'Reference file', exact: true }).click()
    await page.getByRole('option', { name: /notes\// }).click()
    await page.getByRole('option', { name: /Next page/ }).click()
    const file = page.getByRole('option', { name: /sample\.txt/ })
    await file.waitFor()
    await assertMenuUnclipped(page)
    if (process.env.LAYOUT_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.LAYOUT_SCREENSHOT_DIR}/conversation-file-picker.png` })
    await file.click()
    await page.getByLabel('Referenced files').getByText('notes/sample.txt').waitFor()
    assert.deepEqual(reads, [['.', 0], ['notes', 0], ['notes', 43]])
  } finally { await page.close() }
})

test('Conversations shares the account draft and opens the exact sidecar session', async () => {
  for (const [width, locale, theme] of [[1280, 'en', 'dark'], [390, 'zh-CN', 'light']]) {
    const phone = width === 390
    const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: phone, serviceWorkers: 'block' })
    page.setDefaultTimeout(8000)
    const shots = process.env.LAYOUT_SCREENSHOT_DIR ?? '/tmp'
    const shot = name => page.screenshot({ path: `${shots}/conversations-${width}-${name}.png`, animations: 'disabled' })
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      await mockApi(page, [session], [{ ...message, content: 'Room history' }])
      const sends = [], secondarySends = []
      let second, busy = true, queued, chair = 'Ada'
      const main = { chair: 'Assistant', members: ['Assistant'], invitation_names: ['Ada'], revision: 'initial' }
      await page.route('**/api/v1/me/assistant**', route => {
        assert.equal(route.request().headers()['x-rainver-space-id'], undefined)
        const path = new URL(route.request().url()).pathname
        if (path.endsWith('/threads')) {
          if (route.request().method() === 'GET') return route.fulfill({ json: { items: second ? [second] : [] } })
          assert.ok(route.request().headers()['idempotency-key'])
          second = { session_id: 'second', created_at: new Date().toISOString() }
          return route.fulfill({ json: { status: 'succeeded', data: second } })
        }
        if (new URL(route.request().url()).searchParams.get('session_id') === 'second') {
          return route.fulfill({ json: { session_id: 'second', messages: [], busy, failed: false, participants: { chair, members: ['Assistant','Ada'], revision: 'v1' },
            queue: queued ? [queued] : [],
            latest_run: { id: 'private-run', space_id: room.space_id, status: busy ? 'running' : 'succeeded', stoppable: busy } } })
        }
        if (path.endsWith('/turns')) {
          const { session_id, text } = route.request().postDataJSON()
          if (session_id === 'second') {
            const body = route.request().postDataJSON()
            if (body.participant_revision) {
              assert.equal(body.participant_revision, 'v1')
              chair = 'Assistant'
              return route.fulfill({ json: { status: 'changed' } })
            }
            assert.equal(body.routing_revision, 'v1')
            assert.equal(body.after_run_id, 'private-run')
            assert.equal(body.queue, true)
            assert.equal(body.typed_end, '@Assistant '.length)
            assert.equal(body.literal, true)
            queued = { request_id: body.request_id, text, recipient: 'Assistant', status: 'queued' }
            secondarySends.push(text)
            return route.fulfill({ json: { status: 'queued' } })
          } else {
            const body = route.request().postDataJSON()
            if (body.participant_revision) {
              assert.equal(body.participant_revision, main.revision)
              assert.equal(text, phone ? '把 Ada 拉进来' : 'Invite Ada to this conversation')
              main.members.push('Ada')
              main.revision = 'joined'
              return route.fulfill({ json: { status: 'changed' } })
            }
            assert.equal(body.routing_revision, main.revision)
            if (text.startsWith('Make Ada') || text.startsWith('@Ada')) {
              assert.equal(body.literal, true)
              if (text.includes('log')) assert.equal(text.slice(0, body.typed_end).trim(), '@Ada')
              else assert.equal(body.typed_end, undefined)
            }
            sends.push(text)
          }
        }
        return route.fulfill({ json: path.endsWith('/latest-reply') ? { reply_id: null } :
          { participants: main, messages: [{ id: 'account', role: 'assistant', content: phone ? '欢迎回来' : 'Welcome back', input_parts: [] }], busy: false, failed: false } })
      })
      const writer = { room, viewer_can_write: true, other_member_names: [], agent_count: 1,
        agent_members: [{ agent_id: 'agent-layout', agent_name: 'Layout manager', role: 'manager' }], user_members: [] }
      await page.route('**/api/v1/projects/*/mainline-room', route => route.fulfill({ json: writer }))
      await page.route('**/api/v1/rooms/room-layout', route => route.fulfill({ json: writer }))
      await page.route('**/api/v1/projects/*/conversations?*', route => route.fulfill({ json: pageOf([session]) }))
      await page.route('**/api/v1/rooms/*/conversations/*/messages?*', route => route.fulfill({ json: {
        ...pageOf([{ ...message, content: 'Room history' }]), queued: [], conversation: { ...session, audience: { restricted: true, other_member_names: ['Casey'] } },
      } }))
      const chats = Array.from({ length: 18 }, (_, i) => ({ ...session, id: 'direct-' + i, title: 'Chat ' + i,
        room_id: null, project_id: null, user_id: 'user-layout' }))
      const recentRoom = { id: session.id, room_id: room.id, project_id: project.id, project_name: project.name,
        title: session.title, activity: now, agent_id: null }
      const recentPage = items => ({ space_id: room.space_id, user_id: 'user-layout', list_version: 'v1', total: items.length, items })
      const recentRoute = '**/api/v1/sessions/directory/recent?*'
      await page.route(recentRoute, route => route.fulfill({ json: recentPage([recentRoom,
        ...chats.map(({ id, title }) => ({ id, title, room_id: null, project_id: null, project_name: null,
          activity: now, agent_id: 'agent-layout' }))]) }))
      await page.route('**/api/v1/me/agent-attention/conversation?*', route => route.fulfill({ json:
        { space_id: room.space_id, session_id: session.id, reasons: [], task_ids: [], runs: [], next_cursor: null } }))
      await page.goto(baseUrl + '/agent-work')
      const pin = page.locator('#agent-work-list').getByRole('button', { name: phone ? '个人助理' : 'Personal assistant' })
      await pin.waitFor()
      await page.route('**/api/v1/me/agents?*', route => route.fulfill({ json: { revision: '1', total: 2, items: [
        { agent_id: 'agent-layout', name: 'Direct Agent', space_id: room.space_id, space_name: 'Layout Space', can_direct_chat: true },
        { agent_id: 'restricted', name: 'Room-only Agent', space_id: room.space_id, space_name: 'Layout Space', can_direct_chat: false },
      ] } }))
      await page.getByRole('button', { name: phone ? '选择 Agent 直聊' : 'Chat with an agent' }).click()
      const link = page.getByRole('link', { name: /Direct Agent/ })
      await link.waitFor()
      assert.equal(await link.getAttribute('href'), `/spaces/${room.space_id}/agents/agent-layout/chat`)
      assert.equal(await page.getByText('Room-only Agent').count(), 0)
      await shot('picker')
      await page.route('**/api/v1/agents/agent-layout', route => route.fulfill({ json: {
        id: 'agent-layout', space_id: room.space_id, name: 'Direct Agent', status: 'active', agent_kind: 'standard',
      } }))
      await page.route('**/api/v1/agents/*/conversation-backends**', route => route.fulfill({ json: {
        options: [{ runtime_profile_id: 'runtime-layout', name: 'CLI', runtime_key: 'claude_code', usable: true }],
        binding: { runtime_profile_id: 'runtime-layout', runtime_key: 'claude_code' }, session_config: [],
      } }))
      await link.click()
      await page.waitForURL('**/agents/agent-layout/chat')
      await page.locator('[data-conversation-input] textarea').first().waitFor()
      await shot('direct')
      await page.goBack()
      await pin.waitFor()
      await page.locator('[data-floating-launcher="personal"]').click()
      await page.getByRole('dialog').getByRole('textbox').fill('Account draft')
      await page.getByRole('dialog').getByRole('button', { name: phone ? '返回' : 'Minimize', exact: true }).click()
      await page.getByRole('button', { name: phone ? '最近对话' : 'Recent conversations' }).click()
      await page.locator('[data-tree-row]').first().waitFor()
      await shot('entry')
      if (phone) {
        const recent = page.getByRole('region', { name: '最近对话' })
        const top = await recent.evaluate(list => (list.scrollTop = 150, list.scrollTop))
        assert.ok(top > 0)
        await pin.press('Enter')
        await page.getByRole('button', { name: '返回列表' }).click()
        assert.ok(await pin.evaluate(button => document.activeElement === button))
        assert.equal(await recent.evaluate(list => list.scrollTop), top)
      }
      await pin.click()
      const editor = page.locator('aside').getByRole('textbox')
      assert.equal(await editor.inputValue(), 'Account draft')
      await page.getByText(phone ? '欢迎回来' : 'Welcome back').waitFor()
      await shot('assistant')
      await page.getByRole('button', { name: phone ? '新建私聊' : 'New chat', exact: true }).click()
      await page.getByText(phone ? '私聊 1' : 'Private chat 1', { exact: true }).waitFor()
      assert.equal(await editor.inputValue(), '')
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
      const paste = async text => {
        await page.evaluate(value => navigator.clipboard.writeText(value), text)
        await editor.press('Control+v')
      }
      const recipient = name => page.locator('aside').getByText((phone ? '发给 ' : 'To ') + name, { exact: true })
      await editor.fill('@Assistant ')
      await paste('@Ada Separate draft')
      await recipient('Assistant').waitFor()
      await shot('private')
      await page.reload()
      await page.getByText(phone ? '私聊 1' : 'Private chat 1', { exact: true }).waitFor()
      assert.equal(await editor.inputValue(), '@Assistant @Ada Separate draft')
      await recipient('Assistant').waitFor()
      await page.getByRole('button', { name: phone ? '回复后发送' : 'Send after this reply' }).click()
      await page.waitForFunction(() => !document.querySelector('aside textarea')?.value)
      assert.deepEqual(secondarySends, ['@Assistant @Ada Separate draft'])
      await page.getByRole('button', { name: phone ? '取消排队' : 'Cancel queued send' }).waitFor()
      await page.locator('aside summary').filter({ hasText: / · Assistant · @Assistant/ }).waitFor()
      await shot('queued')
      busy = false
      queued = undefined
      await editor.fill('Kept draft')
      await page.getByRole('button', { name: phone ? '取消排队' : 'Cancel queued send' }).waitFor({ state: 'hidden' })
      const chairControl = page.locator('aside').getByRole('button', { name: phone ? '更换本对话的主持' : 'Change the chair of this conversation' })
      assert.equal((await chairControl.innerText()).trim(), 'Ada')
      await chairControl.click()
      await shot('chair-menu')
      await page.getByRole('option', { name: 'Assistant', exact: true }).click()
      await recipient('Assistant').waitFor()
      assert.equal((await chairControl.innerText()).trim(), 'Assistant')
      assert.equal(await editor.inputValue(), 'Kept draft')
      await editor.fill('')
      await shot('chair')
      await page.getByRole('button', { name: phone ? '选择私人会话' : 'Choose private conversation' }).click()
      await page.getByRole('option', { name: phone ? '主会话' : 'Main conversation' }).click()
      // The draft can restore before the selected thread has finished loading.
      await page.getByRole('listbox').waitFor({ state: 'hidden' })
      await page.getByText(phone ? '欢迎回来' : 'Welcome back').waitFor()
      assert.equal(await editor.inputValue(), 'Account draft')
      const send = page.locator('aside').getByRole('button', { name: phone ? '发送' : 'Send', exact: true })
      assert.ok(await send.evaluate(button => {
        const box = button.getBoundingClientRect()
        return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
      }))
      await send.click()
      await page.waitForFunction(() => !document.querySelector('aside textarea')?.value)
      await editor.fill(phone ? '把 Ada 拉进来' : 'Invite Ada to this conversation')
      await page.locator('aside [role=status]').filter({ hasText: /Sending will|发送后更新/ }).waitFor()
      await shot('invite')
      await send.click()
      await page.locator('aside summary').filter({ hasText: /Assistant · Ada/ }).waitFor()
      await shot('joined')
      await editor.fill('移除依赖')
      await editor.press('Enter')
      await page.waitForFunction(() => !document.querySelector('aside textarea')?.value)
      const sendDraft = async () => {
        await send.click()
        await page.waitForFunction(() => !document.querySelector('aside textarea')?.value)
      }
      await editor.fill('把昨天的会议纪要拉进来')
      await sendDraft()
      await paste('Make Ada the chair')
      await sendDraft()
      await paste('@Ada pasted')
      await recipient('Assistant').waitFor()
      await sendDraft()
      await editor.fill('@Ada ')
      await paste('@Assistant log')
      await recipient('Ada').waitFor()
      await shot('mixed')
      await sendDraft()
      const log = 'log'.repeat(401)
      await editor.fill('@Ada')
      await paste(log)
      await recipient('Ada').waitFor()
      await sendDraft()
      await paste(log)
      await page.getByRole('button', { name: phone ? '移除粘贴文本' : 'Remove pasted text' }).click()
      await editor.fill('Make Ada the chair')
      await page.locator('aside [role=status]').filter({ hasText: /Sending will|发送后更新/ }).waitFor()
      await editor.fill('')
      assert.deepEqual(sends, ['Account draft', '移除依赖', '把昨天的会议纪要拉进来', 'Make Ada the chair',
        '@Ada pasted', '@Ada @Assistant log', '@Ada\n\n' + log])
      assert.deepEqual(secondarySends, ['@Assistant @Ada Separate draft'])
      await page.reload()
      await page.locator('aside [data-personal-assistant-transcript]').waitFor()
      {
        await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/files`)
        const expand = page.getByRole('button', { name: phone ? '在对话中展开' : 'Open in Conversations' })
        const open = page.getByRole('button', { name: phone ? '打开项目对话' : 'Open Project chat', exact: true })
        await expand.or(open).first().waitFor()
        if (await open.isVisible()) await open.click()

        const roomEditor = page.locator('aside [data-conversation-composer] textarea, aside [data-conversation-composer] [contenteditable="true"]').first()
        await roomEditor.fill('Unsent room draft')
        if (phone) await page.getByRole('button', { name: '对话与 Room 详情' }).click()
        await expand.waitFor()
        await shot('sidecar')
        let attempts = 0
        await page.route('**/api/v1/projects?*', route => route.fulfill({ json: pageOf([]) }))
        await page.route(recentRoute, route => {
          const query = new URL(route.request().url()).searchParams
          if (!query.has('session_id')) return route.fallback()
          assert.equal(query.get('session_id'), session.id)
          assert.equal(query.get('limit'), '1')
          assert.equal(route.request().headers()['x-rainver-space-id'], room.space_id)
          return route.fulfill(++attempts === 1 ? { status: 503, json: { detail: 'Unavailable' } }
            : { json: recentPage([recentRoom]) })
        })
        await expand.click()
        const retry = page.locator('#agent-work-list [role="alert"] button')
        await retry.waitFor()
        if (phone) assert.ok(await retry.evaluate(button => button.getBoundingClientRect().height >= 44))
        await shot('retry')
        await retry.click()
        await page.locator('[data-work-transcript]').getByText('Room history').waitFor()
        assert.equal(new URL(page.url()).pathname, '/agent-work')
        assert.equal(await page.locator('aside [data-personal-assistant-transcript]').count(), 0)
        await page.locator('aside').getByText(/Casey/).waitFor()
        await page.waitForFunction(() => {
          const input = document.querySelector('aside [data-conversation-composer] textarea, aside [data-conversation-composer] [contenteditable="true"]')
          return (input?.value ?? input?.textContent) === 'Unsent room draft'
        })
        await shot('room')
        if (!phone) {
          const transcript = await page.locator('[data-work-transcript]').elementHandle()
          await page.getByRole('navigation', { name: 'Global navigation' }).getByRole('link', { name: 'Conversations' }).click()
          await page.waitForFunction(() => !history.state?.usr?.sidecar)
          assert.ok(await transcript.evaluate(node => node.isConnected))
        }
        const saved = () => page.evaluate(() => localStorage.getItem('rainver:agent-work:last-conversation:user-layout'))
        const address = await saved()
        assert.equal(JSON.parse(address).sessionId, session.id)
        let unavailable = true
        await page.route('**/api/v1/me/spaces', route => unavailable
          ? route.fulfill({ status: 503, json: { detail: 'Unavailable' } }) : route.fallback())
        await page.reload()
        const retrySpaces = page.getByRole('alert').getByRole('button', { name: phone ? '重试' : 'Retry' })
        await retrySpaces.waitFor()
        assert.equal(await saved(), address)
        assert.equal(await page.getByText('Room history').count(), 0)
        await shot('spaces')
        unavailable = false
        await retrySpaces.click()
        await page.locator('[data-work-transcript]').getByText('Room history').waitFor()
        if (phone) await page.getByRole('button', { name: '返回列表' }).click()
        await pin.click()
        assert.equal(await editor.inputValue(), '')
        assert.equal(await page.getByText('Room history').count(), 0)
      }
    } catch (error) { await shot('error'); throw error }
    finally { await page.close() }
  }
})

test('Personal assistant launcher distinguishes quoted messages and typed removals', async () => {
  for (const [width, locale, theme] of [[390, 'en', 'dark'], [1280, 'zh-CN', 'light']]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: width === 390, serviceWorkers: 'block' })
    page.setDefaultTimeout(15000)
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      await mockApi(page)
      const command = locale === 'en' ? 'Remove Ada from this conversation' : '移除 Ada'
      const participants = { revision: 'joined', members: ['Assistant', 'Ada'], chair: 'Assistant' }
      const sends = []
      await page.route('**/api/v1/me/assistant**', route => {
        const path = new URL(route.request().url()).pathname
        if (path.endsWith('/latest-reply')) return route.fulfill({ json: { reply_id: null } })
        if (path.endsWith('/threads')) return route.fulfill({ json: { items: [] } })
        if (path.endsWith('/turns')) {
          const body = route.request().postDataJSON()
          sends.push(body)
          if (body.participant_revision) {
            participants.members.pop()
            participants.revision = 'removed'
            return route.fulfill({ json: { status: 'changed' } })
          }
          return route.fulfill({ json: { run_id: 'quoted' } })
        }
        return route.fulfill({ json: { participants, messages: [], busy: false, failed: false } })
      })
      await page.goto(baseUrl + '/agent-work')
      await page.locator('[data-floating-launcher="personal"]').click()
      const dialog = page.getByRole('dialog')
      const editor = dialog.getByRole('textbox')
      const roster = dialog.locator('summary').filter({ hasText: /Assistant/ })
      await roster.filter({ hasText: /Ada/ }).waitFor()
      await editor.fill('> ' + command)
      await editor.press('Enter')
      await page.waitForFunction(() => document.querySelector('[data-assistant-panel] textarea')?.value === '')
      await editor.fill(command)
      await dialog.getByRole('status').filter({ hasText: /Sending will|发送后更新/ }).waitFor()
      await page.screenshot({ path: `${process.env.LAYOUT_SCREENSHOT_DIR ?? '/tmp'}/remove-${width}.png`, animations: 'disabled' })
      await editor.press('Enter')
      await roster.filter({ hasNotText: /Ada/ }).waitFor()
      assert.deepEqual(sends.map(body => [body.text, body.routing_revision, body.participant_revision]),
        [['> ' + command, 'joined', undefined], [command, undefined, 'joined']])
      assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth))
    } finally { await page.close() }
  }
})

async function openPersonalDraft(t) {
  const page = await browser.newPage({ serviceWorkers: 'block', permissions: ['clipboard-read', 'clipboard-write'] })
  t.after(() => page.close())
  await page.addInitScript(() => localStorage.setItem('rainver:locale', 'en'))
  await mockApi(page)
  await page.route('**/api/v1/skills/available**', route => route.fulfill({ json: [
    { kind: 'skill', skill_package_id: 'review', package_hash: 'a'.repeat(64), display_name: 'Code Review' },
  ] }))
  const participants = { revision: 'joined', members: ['Assistant', 'Ada'], chair: 'Assistant' }
  await page.route('**/api/v1/me/assistant**', route => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/latest-reply')) return route.fulfill({ json: { reply_id: null } })
    if (path.endsWith('/threads')) return route.fulfill({ json: { items: [] } })
    if (path.endsWith('/turns')) return route.fulfill({ json: { run_id: 'sent' } })
    return route.fulfill({ json: { participants, messages: [], busy: false, failed: false } })
  })
  await page.goto(baseUrl + '/agent-work')
  await page.locator('[data-floating-launcher="personal"]').click()
  const panel = page.locator('[data-assistant-panel]')
  await panel.getByText('To Assistant', { exact: true }).waitFor()
  const editor = panel.getByRole('textbox')
  const paste = async (field, text) => {
    await page.evaluate(value => navigator.clipboard.writeText(value), text)
    await field.press('Control+v')
  }
  const send = async () => {
    const request = page.waitForRequest('**/api/v1/me/assistant/turns')
    await editor.press('Enter')
    return (await request).postDataJSON()
  }
  return { page, panel, editor, paste, send }
}

for (const text of ['移除 Ada', '@Ada log']) {
  test(`Personal assistant draft keeps pasted "${text}" literal after deleting a Skill`, async t => {
    const { page, panel, editor, paste, send } = await openPersonalDraft(t)
    await editor.fill('/Code')
    await page.getByRole('option', { name: /Code Review/ }).click()
    await paste(editor, text)
    assert.equal(await editor.inputValue(), '/Code Review ' + text)
    await editor.evaluate((field, end) => field.setSelectionRange(end, end), '/Code Review'.length)
    await editor.press('Backspace')
    assert.equal(await editor.inputValue(), ' ' + text)
    assert.equal(await panel.getByText('To Assistant', { exact: true }).count(), 1)
    const body = await send()
    assert.equal(body.text, text)
    assert.equal(body.literal, true)
    assert.equal(body.typed_end, undefined)
    assert.equal(body.participant_revision, undefined)
    assert.deepEqual(body.input_parts, [])
  })
}

for (const save of [false, true]) {
  test(`Personal assistant draft retains typed recipient after attachment paste and ${save ? 'save' : 'cancel'}`, async t => {
    const { page, panel, editor, paste, send } = await openPersonalDraft(t)
    const original = 'log'.repeat(401)
    await editor.pressSequentially('@Ada check')
    await paste(editor, original)
    await panel.getByRole('button', { name: 'Edit message draft' }).click()
    const attachment = page.getByRole('textbox', { name: 'Edit message draft' })
    await attachment.selectText()
    await paste(attachment, 'replacement')
    assert.equal(await attachment.inputValue(), 'replacement')
    if (save) await page.getByRole('button', { name: 'Done', exact: true }).click()
    else await attachment.press('Escape')
    await attachment.waitFor({ state: 'hidden' })
    assert.equal(await editor.inputValue(), '@Ada check')
    assert.equal(await panel.getByText('To Ada', { exact: true }).count(), 1)
    const body = await send()
    assert.equal(body.text, '@Ada check\n\n' + (save ? 'replacement' : original))
    assert.equal(body.typed_end, '@Ada check'.length)
  })
}

for (const width of [390, 1366]) test(`Room cites a pinned note paragraph without copying its text at ${width}`, async () => {
  const page = await browser.newPage({ viewport: { width, height: 844 }, serviceWorkers: 'block' })
  try {
    await page.addInitScript(() => localStorage.setItem('rainver:locale', 'en'))
    await mockApi(page)
    await page.route('**/api/v1/**/execution-context', route => route.fulfill({ json: {
      summary: { session_id: session.id, state: 'initialized', can_send: true,
        host: { host_id: 'host-layout', host_name: 'Laptop', online: true, managed_workspace_available: true },
        primary: { kind: 'managed', managed_workspace_id: session.id }, attachments: [] },
      available_hosts: [], available_runtime_profiles: [], available_primary_locations: [],
    } }))
    await page.route('**/api/v1/me/notes?*', route => route.fulfill({ json: { items: [
      { id: 'research', title: 'Literature review', space_id: room.space_id, space_name: 'Research', project_id: project.id },
    ] } }))
    await page.route('**/api/v1/knowledge/notes/research/revisions?*', route => route.fulfill({json:[
      {version:7,content_json:{content:[{type:'paragraph',attrs:{blockId:'methods'},content:[{type:'text',text:'Methods and limitations'}]}]}},
    ]}))
    await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
    const cite = page.getByRole('button', { name: 'Cite a note', exact:true })
    await cite.waitFor({ timeout: 12000 })
    if (process.env.NOTE_SHOTS) await page.screenshot({path:`${process.env.NOTE_SHOTS}/composer-${width}.png`})
    await cite.click()
    await page.getByText('Layout Space · Literature review').click({timeout:5000})
    const block = page.getByText('¶ Methods and limitations')
    await block.waitFor({timeout:5000})
    if (process.env.NOTE_SHOTS) await page.screenshot({path:`${process.env.NOTE_SHOTS}/notes-${width}.png`})
    await block.click()
    const value = await page.getByRole('textbox', { name: 'Room message' }).evaluate(el => el.value ?? el.innerText)
    assert.match(value, /\/knowledge\/notes\/research#note-version-7-block-methods/)
    assert.ok(value.includes('[Source note · v7 · ¶]('))
    assert.ok(!value.includes('Methods and limitations') && !value.includes('Literature review'))
  } finally { await page.close() }
})

for (const [width, locale, theme] of [[390, 'zh-CN', 'light'], [1280, 'zh-CN', 'dark'], [390, 'en', 'dark'], [1280, 'en', 'light']]) {
  test(`Room chair is changed from the line that names it at ${width}px in ${locale}/${theme}`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: width === 390, serviceWorkers: 'block' })
    page.setDefaultTimeout(8000)
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      await mockApi(page)
      const members = ['Assistant', 'Claude', 'Codex'].map((agent_name, index) => ({
        agent_id: `agent-${index}`, agent_name, role: index ? 'member' : 'manager', status: 'active' }))
      const runtimes = members.map(member => ({ agent_id: member.agent_id, runtime_profile_id: `profile-${member.agent_id}`,
        runtime_key: 'claude_code', runtime_installation: 'managed:1.0.0' }))
      const changes = []
      let chair
      await page.route('**/api/v1/**', async route => {
        const path = new URL(route.request().url()).pathname
        if (path.endsWith('/actions/conversation.execution.initialize')) {
          const body = route.request().postDataJSON()
          changes.push(body)
          if (changes.length === 1) return route.fulfill({ status: 409, json: { detail: 'Participants changed or work is pending.' } })
          chair = body.chair_agent_id
          return route.fulfill({ json: { status: 'succeeded', data: { session_id: session.id, space_id: room.space_id } } })
        }
        if (path.endsWith(`/rooms/${room.id}`)) return route.fulfill({ json: {
          room, viewer_can_write: true, other_member_names: [], agent_count: members.length, agent_members: members, user_members: [] } })
        if (path.endsWith('/messages')) return route.fulfill({ json: { ...pageOf([message]), queued: [],
          conversation: { ...session, ...(chair && { chair_agent_id: chair, chair_unavailable: false }) } } })
        if (path.endsWith('/execution-context')) return route.fulfill({ json: {
          summary: { session_id: session.id, state: 'initialized', can_send: true, dispatch_locked: false, participants_revision: 'v1',
            participant_agent_ids: members.map(member => member.agent_id), runtime: runtimes[0], runtimes,
            host: { host_id: 'host-layout', host_name: 'Laptop', online: true, managed_workspace_available: true },
            primary: { kind: 'managed', managed_workspace_id: session.id }, attachments: [] },
          available_hosts: [], available_runtime_profiles: [], available_primary_locations: [] } })
        return route.fallback()
      })
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      const control = page.getByRole('button', { name: locale === 'en' ? 'Change the chair of this conversation' : '更换本对话的主持' })
      await control.waitFor()
      assert.equal((await control.innerText()).trim(), 'Assistant')
      if (width === 390) assert.ok((await control.boundingBox()).height >= 44)
      const choose = async name => { await control.click(); await page.getByRole('option', { name, exact: true }).click() }
      const shot = name => process.env.LAYOUT_SCREENSHOT_DIR
        && page.screenshot({ path: `${process.env.LAYOUT_SCREENSHOT_DIR}/room-chair-${width}-${locale}-${name}.png`, animations: 'disabled' })
      await control.click()
      const menu = await page.getByRole('listbox').boundingBox()
      assert.ok(menu.x >= 0 && menu.y >= 0 && menu.x + menu.width <= width && menu.y + menu.height <= 844)
      await shot('menu')
      await page.keyboard.press('Escape')
      // A queued message keeps the chair, and says why.
      await choose('Claude')
      await page.getByText(locale === 'en' ? /A message is still queued/ : /还有消息在排队/).waitFor()
      assert.equal((await control.innerText()).trim(), 'Assistant')
      await choose('Claude')
      await control.filter({ hasText: 'Claude' }).waitFor()
      assert.deepEqual(changes.map(body => [body.chair_agent_id, body.participants_revision, body.participant_changes]),
        [['agent-1', 'v1', undefined], ['agent-1', 'v1', undefined]])
      await shot('changed')
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
    } finally { await page.close() }
  })
}

for (const [width, locale, theme] of [[1280, 'zh-CN', 'light'], [390, 'zh-CN', 'dark'], [1280, 'en', 'dark'], [390, 'en', 'light']]) {
  test(`One row sets the model an Agent's clones use at ${width}px in ${locale}/${theme}`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 900 }, hasTouch: width === 390, serviceWorkers: 'block' })
    page.setDefaultTimeout(8000)
    try {
      await page.addInitScript(({ locale, theme }) => {
        localStorage.setItem('rainver:locale', locale)
        localStorage.setItem('rainver:theme', theme)
      }, { locale, theme })
      await mockApi(page)
      const members = ['Claude', 'Codex', 'Kimi'].map((agent_name, index) => ({
        agent_id: `agent-${index}`, agent_name, role: index ? 'member' : 'manager', status: 'active' }))
      const runtimes = members.map(member => ({ agent_id: member.agent_id, agent_name: member.agent_name, runtime_profile_id: `profile-${member.agent_id}`,
        runtime_key: 'claude_code', runtime_installation: 'managed:1.0.0', usable: true }))
      const select = (id, category, name, choices) => ({ id, name, description: null, type: 'select', category, current_value: choices[0].toLowerCase(),
        options: choices.map(name => ({ value: name.toLowerCase(), name })) })
      // Whatever each CLI reports; the third reports no model list at all.
      const offered = [
        [select('model', 'model', 'Model', ['Opus 5.6', 'Sonnet 5.6', 'Haiku 5.5']), select('effort', 'thought_level', 'Effort', ['High', 'Medium', 'Low'])],
        [select('model', 'model', 'Model', ['GPT-6 Codex', 'GPT-6 Codex Mini'])],
        [],
      ]
      const saved = []
      const clones = {}
      let refuse = true
      await page.route('**/api/v1/**', async route => {
        const path = new URL(route.request().url()).pathname
        if (path.endsWith('/actions/conversation.session_config.save')) {
          const body = route.request().postDataJSON()
          AGENT_OPERATION_SCHEMAS['conversation.session_config.save'].input.parse(body)
          if (refuse) { refuse = false; return route.fulfill({ status: 422, json: { detail: 'Value is not available' } }) }
          saved.push([body.agent_id, body.clone_config?.map(item => item.value) ?? null])
          clones[body.agent_id] = body.clone_config
          return route.fulfill({ json: { status: 'succeeded', data: { id: session.id, session_id: session.id, space_id: room.space_id } } })
        }
        if (path.endsWith('/queries/room.settings.read')) return route.fulfill({ json: { status: 'succeeded', data: { room_id: room.id, session_id: null, revision: 1,
          defaults: members.map((member, index) => ({ agent_id: member.agent_id, participating: true, runtime_profile_id: runtimes[index].runtime_profile_id, session_config: [] })),
          agents: members.map((member, index) => ({ agent_id: member.agent_id, options: [{ ...runtimes[index], name: 'CLI', session_config_options: offered[index] }] })) } } })
        if (path.endsWith('/conversation-backends')) {
          const index = Number(path.split('/').at(-2).split('-')[1])
          return route.fulfill({ json: { options: [{ ...runtimes[index], name: 'CLI', session_config_options: offered[index] }], binding: runtimes[index],
            session_config: [], clone_config: clones[`agent-${index}`] ?? null } })
        }
        if (path.endsWith(`/rooms/${room.id}`)) return route.fulfill({ json: {
          room, viewer_can_write: true, other_member_names: [], agent_count: members.length, agent_members: members, user_members: [] } })
        if (path.endsWith('/messages')) return route.fulfill({ json: { ...pageOf([message]), queued: [], conversation: session } })
        if (path.endsWith('/execution-context')) return route.fulfill({ json: {
          summary: { session_id: session.id, state: 'initialized', can_send: true, dispatch_locked: false, participants_revision: 'v1',
            participant_agent_ids: members.map(member => member.agent_id), runtime: runtimes[0], runtimes,
            host: { host_id: 'host-layout', host_name: 'Laptop', online: true, managed_workspace_available: true },
            primary: { kind: 'location', workspace_location_id: 'location-layout', display_path: '/work/app' }, attachments: [] },
          available_hosts: [], available_runtime_profiles: runtimes, available_primary_locations: [] } })
        return route.fallback()
      })
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`)
      const zh = locale !== 'en'
      await page.getByRole('button', { name: zh ? '对话设置 · 3' : 'Conversation settings · 3', exact: true }).click()
      const dialog = page.getByRole('dialog')
      const shot = name => process.env.LAYOUT_SCREENSHOT_DIR
        && page.screenshot({ path: `${process.env.LAYOUT_SCREENSHOT_DIR}/clone-setting-${width}-${locale}-${name}.png`, animations: 'disabled' })
      const card = name => dialog.locator('[data-agent-settings]').filter({ has: page.getByText(name, { exact: true }) })
      const row = name => card(name).getByRole('group', { name: zh ? '派分身时用' : 'For its clones' })
      const expand = name => card(name).getByText(name, { exact: true }).click()
      const model = name => row(name).getByRole('button', { name: zh ? `${name} 派分身时用的模型` : `Model for clones of ${name}` })
      const effort = row('Claude').getByRole('button', { name: zh ? 'Claude 派分身时用的思考强度' : 'Effort for clones of Claude' })
      const choose = async (control, name) => { await control.click(); await page.getByRole('option', { name, exact: true }).click() }
      await expand('Claude')
      await model('Claude').filter({ hasText: zh ? '与自己相同' : 'Same as itself' }).waitFor()
      assert.equal(await effort.count(), 0)
      await shot('same')
      await choose(model('Claude'), 'Sonnet 5.6')
      await row('Claude').getByRole('alert').waitFor()
      assert.equal(await effort.count(), 0)
      await model('Claude').click()
      await assertMenuUnclipped(page)
      await shot('menu')
      await page.getByRole('option', { name: 'Sonnet 5.6', exact: true }).click()
      await choose(effort, 'Medium')
      await effort.filter({ hasText: 'Medium' }).waitFor()
      await row('Claude').getByRole('status').waitFor({ state: 'detached' })
      await shot('chosen')
      // A CLI without an effort choice is not asked for one; one without a model list has no row.
      await expand('Codex')
      await choose(model('Codex'), 'GPT-6 Codex Mini')
      await row('Codex').getByRole('status').waitFor({ state: 'detached' })
      assert.equal(await row('Codex').getByRole('button').count(), 1)
      await expand('Kimi')
      assert.equal(await row('Kimi').count(), 0)
      await shot('all')
      await choose(model('Claude'), zh ? '与自己相同' : 'Same as itself')
      await effort.waitFor({ state: 'detached' })
      await row('Claude').getByRole('status').waitFor({ state: 'detached' })
      assert.deepEqual(saved, [['agent-0', ['sonnet 5.6']], ['agent-0', ['sonnet 5.6', 'medium']], ['agent-1', ['gpt-6 codex mini']], ['agent-0', null]])
      assert.ok(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1))
      // The Room's defaults for new conversations carry the same row.
      await page.goto(`${baseUrl}/spaces/${room.space_id}/projects/${project.id}/rooms?room=${room.id}&view=members`)
      await page.getByRole('button', { name: zh ? '编辑默认设置' : 'Edit defaults' }).click()
      const defaults = page.getByRole('group', { name: zh ? '派分身时用' : 'For its clones' }).first()
      await defaults.getByRole('button').first().click()
      await page.getByRole('option', { name: 'Sonnet 5.6', exact: true }).click()
      await defaults.getByRole('button').nth(1).waitFor()
      await defaults.scrollIntoViewIfNeeded()
      await shot('defaults')
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
    } finally { await page.close() }
  })
}
