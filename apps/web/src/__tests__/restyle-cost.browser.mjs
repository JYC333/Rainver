import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'
import { page as workPage } from '../modules/agent_work/fixtures.test-support.ts'

// How many elements the browser matches styles for when one character is typed, and the page states that used to
// be asked of the whole page with `:has()`: held-to-talk voice input, an open note, and a phone inside a Project.
// Counts, never milliseconds. No request reaches a backend. RESTYLE_SHOTS keeps screenshots.
const shots = process.env.RESTYLE_SHOTS
if (shots) mkdirSync(shots, { recursive: true })
const PER_KEY = 40
const space = 'space-1', now = '2026-11-28T12:00:00Z'
const project = { id: 'project-1', space_id: space, name: 'Restyle project', title: 'Restyle project', status: 'active', mode: 'general', current_user_can_read: true, current_user_can_write: true }
const room = { id: 'room-1', space_id: space, project_id: project.id, project_folder_id: null, title: 'Restyle room', status: 'active', created_by_user_id: 'user-1', created_at: now, updated_at: now, is_mainline: true }
const session = { id: 'session-1', room_id: room.id, space_id: space, project_id: project.id, title: 'Long conversation', status: 'active', created_at: now, updated_at: now }
const paged = items => ({ items, total: items.length, limit: 200, offset: 0 })
const messages = Array.from({ length: 200 }, (_, index) => ({ id: `message-${index}`, session_id: session.id, space_id: space, role: index % 2 ? 'assistant' : 'user',
  user_id: index % 2 ? null : 'user-1', sender_agent_id: index % 2 ? 'agent-1' : null, run_id: null, content: `Message ${index} with **some** text and a [link](https://example.test/${index}).`,
  metadata_json: {}, created_at: new Date(Date.UTC(2026, 10, 28, 6, index)).toISOString() }))
const text = value => ({ type: 'paragraph', attrs: { blockId: `block-${value}` }, content: [{ type: 'text', text: value }] })
const note = (id, title) => ({ id, title, space_id: space, can_read_content: true, status: 'active', version: 1, primary_project_id: null, project_role: null, role_project_id: null,
  content_format: 'prosemirror_json', content_schema_version: 1, content_json: { type: 'doc', content: Array.from({ length: 80 }, (_, index) => text(`${title} paragraph ${index}`)) },
  plain_text: title, excerpt: title, placements: [{ collection_id: 'folder', sort_order: 0 }], created_at: now, updated_at: now })
const notes = [note('note-1', 'First note'), note('note-2', 'Second note')]
const folder = { id: 'folder', name: 'Folder', space_id: space, parent_id: null, sort_order: 0, is_hidden: false, is_system: false, system_role: 'normal', created_at: now, updated_at: now }

let server, browser, baseUrl
before(async () => {
  server = await preview({ configFile: false, build: { outDir: process.env.RESTYLE_BUILD_DIR ?? 'dist' }, preview: { host: '127.0.0.1', port: 0 } })
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.httpServer.close(resolve))
})

function answer(path) {
  if (path === '/me') return { id: 'user-1', name: 'Reader', email: 'reader@example.test', default_space_id: space, instance_role: 'member' }
  if (path === '/me/spaces') return [{ id: space, name: 'Space', type: 'personal', role: 'owner' }]
  if (path === '/me/plugins/effective') return { spaces: [] }
  if (path === '/rooms') return paged([room])
  if (path === `/rooms/${room.id}` || path === `/projects/${project.id}/mainline-room`) return { room, viewer_can_write: true, other_member_names: [], agent_count: 1,
    agent_members: [{ agent_id: 'agent-1', agent_name: 'Assistant', role: 'manager', status: 'active' }], user_members: [] }
  if (path === `/rooms/${room.id}/conversations`) return paged([session])
  if (path === `/sessions/${session.id}/messages`) return messages
  if (path.endsWith('/messages')) return { ...paged(messages), conversation: session, queued: [] }
  if (path.endsWith('/execution-context')) return { summary: { session_id: session.id, state: 'initialized', can_send: true,
    host: { host_id: 'host-1', host_name: 'Laptop', online: true, managed_workspace_available: true }, primary: { kind: 'managed', managed_workspace_id: session.id, display_path: null }, attachments: [] },
  available_hosts: [], available_runtime_profiles: [], available_primary_locations: [] }
  if (path === '/projects') return paged([project])
  if (path === `/projects/${project.id}`) return project
  if (path === `/projects/${project.id}/overview`) return { project, brief: null, attention: [] }
  if (path === '/me/agent-attention') return workPage([])
  if (path === '/conversation-inputs/voice') return { available: true }
  if (path === '/notes/collections') return [folder]
  if (path === '/actions/knowledge.collection.ensure_project') return { status: 'succeeded', data: { id: folder.id, space_id: space } }
  if (path === '/knowledge/notes') return paged(notes)
  if (path === '/me/notes/organizer') return { personal_space_id: space, spaces: [{ id: space, name: 'Space' }], folders: [], projects: [] }
  if (path === '/me/notes/graph') return { incoming: [], outgoing: [] }
  if (path === '/me/notes') return { has_more: false, items: notes.map(({ id, title, version, status }) => ({ id, title, space_id: space, version, updated_at: now, status, can_read_content: true, can_edit: true,
    space_name: 'Space', project_id: null, restore_status: 'active', favorite: false, position: null })) }
  const read = path.match(/^\/knowledge\/notes\/(note-\d)$/)?.[1]
  if (read) return notes.find(item => item.id === read)
  if (path === '/agents/agent-1') return { id: 'agent-1', space_id: space, name: 'Assistant', status: 'active', agent_kind: 'system_assistant' }
  if (path === '/agents/agent-1/conversation-backends') return { options: [{ runtime_profile_id: 'runtime-1', name: 'CLI', runtime_key: 'claude_code', usable: true }],
    binding: { runtime_profile_id: 'runtime-1', runtime_key: 'claude_code' }, session_config: [] }
  if (path === `/sessions/${session.id}`) return session
  if (path === '/agents' || path.endsWith('/members') || /^\/knowledge\/notes\/note-\d\/(links|backlinks|block-backlinks|shares)$/.test(path) || ['/focus-areas', '/providers/usable'].includes(path)) return []
  return null
}

async function open(path, { width = 1280, theme = 'light', touch = false } = {}) {
  const context = await browser.newContext({ viewport: { width, height: width < 768 ? 844 : 900 }, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' })
  const page = await context.newPage()
  page.setDefaultTimeout(12_000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(theme => { localStorage.setItem('rainver:locale', 'en'); localStorage.setItem('rainver:theme', theme) }, theme)
  await page.route('**/api/v1/**', route => {
    const data = answer(new URL(route.request().url()).pathname.replace('/api/v1', ''))
    return data ? route.fulfill({ json: data }) : route.fulfill({ status: 404, json: { detail: 'Unavailable in this fixture' } })
  })
  await page.goto(baseUrl + path)
  return {
    page,
    /** How many elements each of these characters restyled. */
    typing: async characters => {
      const counts = []
      for (const character of characters) {
        await browser.startTracing(page, { categories: ['devtools.timeline', 'disabled-by-default-devtools.timeline'] })
        await page.keyboard.type(character)
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        const { traceEvents } = JSON.parse((await browser.stopTracing()).toString())
        counts.push(traceEvents.reduce((sum, event) => sum + (event.name === 'UpdateLayoutTree' ? event.args.elementCount ?? 0 : 0), 0))
      }
      if (process.env.RESTYLE_COUNTS) console.log(`elements restyled per character: ${counts.join(', ')}`)
      return counts
    },
    box: async selector => {
      const found = page.locator(selector).first()
      if (!await found.count()) return null
      const box = await found.boundingBox()
      return box && Object.fromEntries(Object.entries(box).map(([key, value]) => [key, Math.round(value)]))
    },
    shoot: async name => { if (shots) await page.screenshot({ path: `${shots}/${name}-${theme}-${width}.png`, animations: 'disabled' }) },
    close: async () => { try { assert.deepEqual(errors, []) } finally { await context.close() } },
  }
}
const conversation = `/spaces/${space}/projects/${project.id}/rooms?room=${room.id}&conversation=${session.id}`
const directChat = `/spaces/${space}/agents/agent-1/chat?session=${session.id}`
const projectNotes = `/spaces/${space}/projects/${project.id}/notes`
const globalNotes = `/spaces/${space}/knowledge/notes`
const launchers = ['[data-floating-launcher=""]', '[data-floating-launcher="personal"]', '[data-project-chat-trigger]']

// A direct chat types into a textarea, whose own inner elements change with every character. That is what sets a
// `:has()` further up looking; text typed in a Room or a note changes no element, and restyled nothing before either.
test('a character typed in a long conversation restyles only what it changes', async () => {
  const view = await open(directChat)
  await view.page.getByText('Message 199 with').waitFor()
  assert.equal(await view.page.getByText(/^Message \d+ with/).count(), 200)
  await view.page.locator('[data-conversation-input] textarea').click()
  // The first characters turn the send button on; what follows is ordinary typing.
  await view.page.keyboard.type('ab')
  const counts = await view.typing('cdefg')
  assert.ok(counts.every(count => count > 0), `no restyling was observed at all: ${counts}`)
  assert.ok(Math.max(...counts) <= PER_KEY, `one character restyled ${counts} elements`)
  await view.close()
})

for (const [name, path, field] of [
  ['Room', conversation, '[data-conversation-input] [contenteditable="true"]'], ['note', `${globalNotes}/note-1`, '.rich-text-editor-surface:visible'],
]) test(`a character typed in a ${name} restyles only what it changes`, async () => {
  const view = await open(path)
  await view.page.locator(field).first().click()
  await view.page.keyboard.type('ab')
  const counts = await view.typing('cdefg')
  assert.ok(Math.max(...counts) <= PER_KEY, `one character restyled ${counts} elements`)
  await view.close()
})

for (const theme of ['light', 'dark']) for (const width of [1280, 390]) test(`an open note moves what floats beside it, and closing it moves it back (${theme} ${width})`, async () => {
  const phone = width < 768
  for (const path of [projectNotes, globalNotes]) {
    const inside = path === projectNotes, name = inside ? 'project-note' : 'global-note'
    const view = await open(path, { width, theme, touch: phone })
    const floating = async () => Object.fromEntries(await Promise.all(launchers.map(async selector => [selector, await view.box(selector)])))
    const opened = () => view.page.locator('[data-writing] .rich-text-editor-surface:visible')
    // On a phone the places come first, and the list is in one of them.
    if (phone && !inside) await view.page.getByRole('button', { name: 'All notes', exact: true }).click()
    await view.page.getByRole('button', { name: /^First note/ }).first().waitFor()
    const closed = await floating()
    if (inside) assert.equal(await view.page.locator('[data-project-navigation]').isVisible(), true)
    await view.shoot(`${name}-closed`)
    await view.page.getByRole('button', { name: /^First note/ }).first().click()
    await opened().getByText('First note paragraph 3', { exact: true }).waitFor()
    const beside = await floating()
    assert.equal(beside['[data-floating-launcher=""]'].width, phone ? 44 : 32)
    assert.notDeepEqual(beside, closed)
    if (inside) assert.equal(await view.page.locator('[data-project-navigation]').isVisible(), !phone)
    await view.shoot(`${name}-open`)
    // Another note keeps the same places: neither page of the switch leaves the mark off or on twice.
    await view.page.evaluate(path => { history.pushState(null, '', path); dispatchEvent(new PopStateEvent('popstate')) }, `${path}/note-2`)
    await opened().getByText('Second note paragraph 3', { exact: true }).waitFor()
    assert.deepEqual(await floating(), beside)
    await view.page.evaluate(path => { history.pushState(null, '', path); dispatchEvent(new PopStateEvent('popstate')) }, path)
    await view.page.locator('[data-notes-workspace]:not([data-writing])').waitFor()
    assert.deepEqual(await floating(), closed)
    // Leaving the page with a note open clears it as well: everything is where it is for someone who opened that page.
    await view.page.evaluate(path => { history.pushState(null, '', path); dispatchEvent(new PopStateEvent('popstate')) }, `${path}/note-1`)
    await opened().getByText('First note paragraph 3', { exact: true }).waitFor()
    await view.page.evaluate(path => { history.pushState(null, '', path); dispatchEvent(new PopStateEvent('popstate')) }, `/spaces/${space}/projects`)
    await view.page.locator('[data-notes-workspace]').waitFor({ state: 'detached' })
    assert.equal(await view.page.locator('[data-note-open]').count(), 0)
    const left = await floating()
    await view.page.goto(`${baseUrl}/spaces/${space}/projects`)
    await view.page.locator('[data-floating-launcher=""]').waitFor()
    assert.deepEqual(left, await floating())
    await view.close()
  }
})

for (const theme of ['light', 'dark']) test(`held to talk, the composer shows only that; back at the keyboard it is as before (${theme})`, async () => {
  const view = await open(conversation, { width: 390, theme, touch: true })
  const composer = view.page.locator('[data-conversation-input]')
  const editor = composer.locator('textarea, [contenteditable="true"]').first()
  await editor.fill('Keep this draft')
  const typing = await composer.boundingBox()
  await view.page.getByRole('button', { name: 'Switch to hold to talk' }).tap()
  const hold = view.page.getByRole('button', { name: 'Hold to talk' })
  await hold.waitFor()
  const shown = () => composer.locator('button').evaluateAll(buttons => buttons.filter(button => button.getClientRects().length).map(button => button.getAttribute('aria-label')))
  assert.deepEqual(await shown(), ['Switch to keyboard', 'Hold to talk'])
  assert.equal(await editor.isVisible(), false)
  assert.ok((await composer.boundingBox()).height <= 58)
  await view.shoot('hold-to-talk')
  await view.page.getByRole('button', { name: 'Switch to keyboard' }).tap()
  await editor.waitFor()
  assert.ok(await editor.evaluate(element => element === document.activeElement))
  assert.equal(await composer.getAttribute('data-voice'), null)
  assert.deepEqual((await composer.boundingBox()).height, typing.height)
  await view.shoot('keyboard')
  await view.close()
})
