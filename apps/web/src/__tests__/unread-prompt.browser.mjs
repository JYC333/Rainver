import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'
import { page as workPage, run, statusPage, turn, work, workRun } from '../modules/agent_work/fixtures.test-support.ts'

// When unread is shown, on the built app with synthetic APIs: the rows, the
// number on For me and the navigation dot are one answer while Agents run, when
// they have ended and once the reply is read. Every phase arrives over a live
// reconnect, never a reload. Screenshots go to UNREAD_SHOTS.
const shots = process.env.UNREAD_SHOTS ?? '/tmp/rainver-unread-prompt'
mkdirSync(shots, { recursive: true })
const now = '2026-11-10T09:00:00.000Z'
const space = { id: 'space-unread', name: 'Team Space', type: 'team', role: 'owner' }
const project = { id: 'project-unread', space_id: space.id, name: 'Atlas research', status: 'active', current_user_can_read: true, current_user_can_write: true }
const room = { id: 'room-unread', space_id: space.id, project_id: project.id, project_folder_id: null, created_by_user_id: 'reader', title: 'Project conversation', status: 'active',
  created_at: now, updated_at: now, archived_at: null, is_mainline: true, roster_revision: 1 }
const titles = { plan: 'Plan the literature sweep', review: 'Review the draft', build: 'Build the figures' }
const conversations = Object.entries(titles).map(([id, title]) => ({ id, room_id: room.id, room_title: room.title, room_is_mainline: true, room_other_member_names: [], room_agent_count: 2, title,
  created_at: now, last_message_at: now, last_message_role: 'assistant', last_message_preview: 'The reply is ready.', message_count: 2 }))
const reply = (id, unread) => ({ subject: { kind: 'message', schema_version: 1, message_id: `message-${id}`, revision: 'r' }, unread, manual_unread: false, read_at: null, state_version: 0, conversation_session_id: id })
const asked = { kind: 'authorization', run_id: 'run-build', authorization_request_id: 'auth', responsible: { kind: 'user', id: 'reader', display_name: 'Avery' } }
/** One conversation's own work as the server projects it. Its unread is the real reading state. */
const item = (id, { activity = null, unread = false, needs = false } = {}) => work({ identity: { kind: 'session', source_id: id }, work_key: `${id}-key`, title: titles[id], space_id: space.id,
  project_id: project.id, project_name: project.name, activity, unread, unread_session_ids: unread ? [id] : [], active_session_ids: activity ? [id] : [], read_states: [reply(id, unread)],
  group: needs ? 'needs_you' : activity ? 'working' : unread ? 'recently_finished' : 'idle', reasons: needs ? [asked] : [],
  runs: [workRun({ run_id: `run-${id}`, agent_name: 'Reviewer', session_id: id, room_id: room.id, ...(needs ? { status: 'waiting_for_review', ended_at: null } : activity ? { status: 'running', ended_at: null } : {}) })],
  operations: [{ kind: 'open_session', space_id: space.id, session_id: id, room_id: room.id, agent_id: 'agent' }] })
/** What each phase is, and the server's personal count for it: the expected numbers are written out, not computed. */
const PHASES = [
  { name: 'running', items: [item('plan', { activity: 'executing', unread: true }), item('review', { activity: 'waiting', unread: true }), item('build', { activity: 'executing' })], unread: 0, needs: 0,
    rows: { plan: 'active', review: 'active', build: 'active' } },
  { name: 'needs-you', items: [item('plan', { activity: 'executing', unread: true }), item('review', { activity: 'waiting', unread: true }), item('build', { activity: 'awaiting_person', needs: true })], unread: 0, needs: 1,
    rows: { plan: 'active', review: 'active', build: 'active+needs' } },
  { name: 'ended', items: [item('plan', { unread: true }), item('review', { unread: true }), item('build')], unread: 2, needs: 0, rows: { plan: 'unread', review: 'unread', build: '' } },
  { name: 'read', items: [item('plan'), item('review'), item('build')], unread: 0, needs: 0, rows: { plan: '', review: '', build: '' } },
]

let server, browser
let base = process.env.LAYOUT_BASE_URL
before(async () => {
  if (!base) {
    server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
    base = `http://127.0.0.1:${server.httpServer.address().port}`
  }
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.httpServer.close(resolve))
})

async function mockApi(page, state) {
  const paged = items => ({ items, total: items.length, limit: 50, offset: 0 })
  await page.route('**/api/v1/**', route => {
    const url = new URL(route.request().url()), path = url.pathname.replace('/api/v1', ''), { items, unread, needs } = state.phase
    const list = workPage(items, { counts: { needs_you: needs, recently_finished: items.filter(entry => entry.group === 'recently_finished').length,
      working: items.filter(entry => entry.group === 'working').length, waiting: 0, idle: items.filter(entry => entry.group === 'idle').length } })
    const frame = { type: 'attention.snapshot', seq: 1, version: state.phase.name, unread_count: unread, notices: [], page: list }
    const answers = {
      '/me': { id: 'reader', display_name: 'Avery', email: 'avery@example.test', default_space_id: space.id },
      '/me/spaces': [space], '/auth/browser-accounts': { accounts: [], limit: 4 }, '/me/plugins/effective': { spaces: [] },
      '/me/agent-attention': list, '/me/agent-attention/snapshot': frame,
      '/me/agent-attention/conversation-status': statusPage(url.searchParams.getAll('conversation'), items),
      '/projects': paged([project]), [`/projects/${project.id}`]: project, [`/projects/${project.id}/overview`]: { project, brief: null, attention: [] }, [`/projects/${project.id}/rooms`]: { ...paged([]), viewer_can_write: true },
      [`/projects/${project.id}/conversations`]: { ...paged(conversations), empty_rooms: [], list_version: 'v', viewer_can_write: true },
      [`/projects/${project.id}/mainline-room`]: { room, joined: false, viewer_can_write: true }, [`/projects/${project.id}/readers`]: { readers: [] },
      '/sessions': paged([]), '/proposals': paged([]), '/rooms/pending-approvals': paged([]),
      '/sessions/directory/recent': { space_id: space.id, user_id: 'reader', list_version: 'v', total: 3, items: conversations.map(({ id, title }) => ({ id, title, room_id: room.id,
        project_id: project.id, project_name: project.name, agent_id: null, activity: now })) },
    }
    if (path === '/me/agent-attention/stream') return route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify(frame)}\n\n` })
    return path in answers ? route.fulfill({ json: answers[path] }) : route.fulfill({ status: 404, json: { detail: 'Outside the unread fixture' } })
  })
}

/** The stream says at once what `/snapshot` says, then stays open; `pushFrame` in the page sends one more frame. */
const keepStreamOpen = page => page.addInitScript(() => {
  const real = window.fetch
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url ?? String(input)
    if (!url.includes('/me/agent-attention/stream')) return real(input, init)
    const text = await (await real(url.replace('/stream', '/snapshot'), init)).text()
    return new Response(new ReadableStream({ start(controller) {
      window.pushFrame = data => controller.enqueue(new TextEncoder().encode(`data: ${data}\n\n`))
      window.pushFrame(text)
      init?.signal?.addEventListener('abort', () => { try { controller.error(new DOMException('Aborted', 'AbortError')) } catch { /* closed */ } })
    } }), { headers: { 'content-type': 'text/event-stream' } })
  }
})

/** What each row says, in words. */
const rows = (page, selector) => page.evaluate(({ selector, titles }) => Object.fromEntries(Object.entries(titles).map(([id, title]) => {
  const row = [...document.querySelectorAll(selector)].find(node => node.checkVisibility() && node.textContent.includes(title))
  if (!row) return [id, 'missing']
  const labels = [...row.querySelectorAll('[role="status"]')].map(node => node.getAttribute('aria-label') ?? '')
  return [id, [row.querySelector('[data-activity]') && 'active', labels.some(label => /^(Unread conversation|对话有未读内容)$/.test(label)) && 'unread',
    /Needs action|需要行动/.test(row.textContent) && 'needs', /Unread item|未读事项/.test(row.textContent) && 'item'].filter(Boolean).join('+')]
})), { selector, titles })
/** Every visible navigation dot; `Chats` in the rail, the phone's tab bar, or More. */
const dots = page => page.evaluate(() => [...document.querySelectorAll('nav [role="status"], aside [role="status"]')]
  .filter(node => node.checkVisibility() && node.className.includes('bg-destructive')).length)
async function eventually(read, expected, what) {
  let seen
  for (let attempt = 0; attempt < 60; attempt++) {
    seen = await read()
    try { assert.deepEqual(seen, expected); return } catch { await new Promise(resolve => setTimeout(resolve, 100)) }
  }
  assert.deepEqual(seen, expected, what)
}

for (const theme of ['light', 'dark']) for (const width of [390, 1280]) {
  test(`unread rows, counts and dots agree: ${theme} ${width}px`, async () => {
    const phone = width === 390, locale = theme === 'light' ? 'en' : 'zh-CN'
    const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 820 }, isMobile: phone, hasTouch: phone, serviceWorkers: 'block' })
    const state = { phase: PHASES[0] }, errors = []
    page.on('pageerror', error => errors.push(error.message))
    try {
      await page.addInitScript(({ locale, theme }) => { localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme) }, { locale, theme })
      await mockApi(page, state)
      const places = [
        { name: 'for-me', path: '/agent-work', selector: '[data-work-row]' },
        { name: 'recent', path: '/agent-work', selector: '[data-tree-row]', open: () => page.getByRole('button', { name: /^(Recent conversations|最近的?(对话|会话))$/ }).click() },
        { name: 'project', path: `/spaces/${space.id}/projects/${project.id}/conversations`, selector: '[data-testid^="conversation-"]' },
      ]
      for (const place of places) {
        state.phase = PHASES[0]
        await page.goto(base + place.path)
        if (place.open) { await page.locator('[data-work-row]').first().waitFor(); await place.open() }
        for (const phase of PHASES) {
          state.phase = phase
          await page.evaluate(() => window.dispatchEvent(new Event('online')))
          const what = `${place.name} ${phase.name}`
          await eventually(() => rows(page, place.selector), phase.rows, what)
          // A phone's Project frame has no navigation, so no dot to agree with.
          const navigation = !(phone && place.name === 'project')
          await eventually(async () => await dots(page) > 0, navigation && phase.unread + phase.needs > 0, `${what} dot`)
          if (place.path === '/agent-work') {
            const tab = page.getByRole('tab', { name: /For me|待我处理/ })
            await eventually(() => tab.locator('[aria-hidden="true"]').allInnerTexts(), [phase.needs, phase.unread].filter(Boolean).map(String), `${what} count`)
          }
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1, `${what} overflow`)
          await page.screenshot({ path: `${shots}/${place.name}-${phase.name}-${theme}-${width}.png`, animations: 'disabled' })
        }
      }
      assert.deepEqual(errors, [])
    } catch (error) {
      await page.screenshot({ path: `${shots}/failure-${theme}-${width}.png` })
      throw error
    } finally { await page.close() }
  })
}

/**
 * The same page without a single push: the stream says once what is true and then
 * stays open and silent, and after `stale` every list keeps answering with the
 * page it had. What the person confirms or refreshes must show regardless.
 */
async function quietApi(page, state) {
  /** An earlier message of the first conversation, marked unread by hand: the page never shows it. */
  const kept = session => ({ ...reply(session, true), subject: { ...reply(session, true).subject, message_id: `message-${session}-kept` }, manual_unread: true, state_version: 2 })
  const task = (id, sessions, keeps = []) => work({ identity: { kind: 'task', source_id: `task-${id}` }, work_key: `${id}-key`, title: titles[id], space_id: space.id, project_id: project.id, project_name: project.name, task_status: 'done',
    read_states: [...sessions.map(session => ({ ...reply(session, !state.read.has(session)), state_version: state.read.has(session) ? 1 : 0 })), ...keeps.map(kept)], unread: keeps.length > 0 || sessions.some(session => !state.read.has(session)),
    unread_session_ids: sessions.filter(session => keeps.includes(session) || !state.read.has(session)), active_session_ids: [], group: !keeps.length && sessions.every(session => state.read.has(session)) ? 'idle' : 'recently_finished',
    runs: sessions.map((session, index) => workRun({ run_id: `run-${session}`, agent_id: `agent-${session}`, agent_name: index ? 'Reviewer' : 'Writer', session_id: session, room_id: null, ended_at: `2026-10-20T1${2 - index}:00:00Z` })),
    operations: [{ kind: 'open_task', space_id: space.id, task_id: `task-${id}` }] })
  const works = () => [task('plan', ['plan']), task('review', ['review', 'other'], ['review']), item('build', state.built ? { unread: true } : { activity: 'executing' })]
  /** A Task read on its own: the execution speaking in its other conversation is on the next page. */
  const read = (id, cursor) => {
    const entry = works().find(({ identity }) => identity.source_id === id)
    if (id !== 'task-review') return entry
    const here = ({ session_id, conversation_session_id }) => ((session_id ?? conversation_session_id) === 'other') === Boolean(cursor)
    return { ...entry, runs: entry.runs.filter(here), read_states: entry.read_states.filter(here), runs_next_cursor: cursor ? null : 'more' }
  }
  const count = (items, group) => items.filter(entry => entry.group === group).length
  const pageNow = () => { const items = works(); return workPage(items, { counts: { needs_you: 0, recently_finished: count(items, 'recently_finished'), working: count(items, 'working'), waiting: 0, idle: count(items, 'idle') } }) }
  const first = pageNow()
  const list = () => state.stale ? first : pageNow()
  const frame = () => { const now = list(); return { type: 'attention.snapshot', seq: 1, version: 'quiet', unread_count: now.counts.recently_finished, notices: [], page: now } }
  await keepStreamOpen(page)
  await mockApi(page, { phase: PHASES[3] })
  await page.route(/\/api\/v1\/(me\/agent-attention|runs\/|tasks|home|proposals)/, async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname.replace('/api/v1', '')
    const json = data => route.fulfill({ json: data })
    if (path === '/me/agent-attention') return state.down ? route.fulfill({ status: 503, json: { detail: 'Busy' } }) : json(list())
    if (path === '/me/agent-attention/snapshot') return json(frame())
    if (path === '/me/agent-attention/conversation-status') return json(statusPage(url.searchParams.getAll('conversation'), works()))
    if (path === '/me/agent-attention/item') return json(read(url.searchParams.get('source_id'), url.searchParams.get('runs_cursor')))
    if (path === '/me/agent-attention/item/results') return json({ runs: works().find(entry => entry.identity.source_id === url.searchParams.get('source_id'))?.runs ?? [], next_cursor: null })
    if (path === '/me/agent-attention/read-state') {
      if (state.refuse) return route.fulfill({ status: 503, json: { detail: 'Busy' } })
      const { subject } = request.postDataJSON(), session = subject.message_id.replace('message-', '')
      state.read.add(session)
      return json({ status: 'succeeded', operation_id: 'attention.read_state.change', data: { state: { ...reply(session, false), read_at: now, state_version: 1 } } })
    }
    if (path === '/home/summary') return json({ recent_runs: [], active_tasks: [], recent_artifacts: [], suggested_actions: [], operations_in_progress: [],
      pending_proposals: { count: 0, items: [] }, task_summary: { total_open: 0, blocked_count: 0 }, run_stats_today: { created: 0 }, activity_summary: { raw_count: 0 },
      source_summary: { pending_reading_items: 0, candidate_evidence: 0 }, model_provider_status: { enabled_model_providers_count: 0 },
      runtime_status: { real_adapters_configured_count: 0, configured_runtime_keys: [] } })
    const [, id, part] = path.match(/^\/runs\/run-([^/]+)(?:\/(.+))?$/) ?? []
    if (id && !part) return json(run({ id: `run-${id}`, space_id: space.id, owner_user_id: 'reader', instructed_by_user_id: 'reader', session_id: id }))
    if (part === 'turn') return json(turn({ run_id: `run-${id}`, reading_subject: reply(id).subject, parts: [{ type: 'text', index: 0, text: 'Eleven papers fit the sweep.' }] }))
    if (part === 'artifacts') return json({ items: [], total: 0, limit: 50, offset: 0 })
    if (part) return json([])
    return route.fallback()
  })
}
/** Each shown heading and its number, by the group's position in the fixed order. */
const headings = page => page.evaluate(names => Object.fromEntries([...document.querySelectorAll('section[aria-label]')].flatMap(section => {
  const group = Object.keys(names).find(key => names[key].includes(section.getAttribute('aria-label')))
  return group && section.checkVisibility() ? [[group, [Number(section.firstElementChild.textContent.match(/\d+/)?.[0]), section.querySelectorAll('[data-work-row]').length]]] : []
})), { recent: ['Recently finished', '近期结束'], working: ['Working', '执行中'], idle: ['Idle', '空闲'] })

for (const theme of ['light', 'dark']) for (const width of [390, 1280]) {
  test(`groups follow a confirmed reading and a refresh without a push: ${theme} ${width}px`, async () => {
    const phone = width === 390, locale = theme === 'light' ? 'en' : 'zh-CN'
    const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 820 }, isMobile: phone, hasTouch: phone, serviceWorkers: 'block' })
    const state = { read: new Set(), built: false, stale: false, refuse: true, down: false }, errors = []
    page.on('pageerror', error => errors.push(error.message)); page.setDefaultTimeout(8000)
    const shot = name => page.screenshot({ path: `${shots}/quiet-${name}-${theme}-${width}.png`, animations: 'disabled' })
    const number = () => page.getByRole('tab', { name: /For me|待我处理/ }).locator('[aria-hidden="true"]').allInnerTexts()
    const open = async id => { await page.locator('[data-work-row]').filter({ hasText: titles[id] }).click(); await page.getByText('Eleven papers fit the sweep.').waitFor() }
    const elsewhere = () => page.locator('[data-unread-elsewhere] a').evaluateAll(links => links.map(link => link.getAttribute('href').replace(/.*\?session=/, '')))
    const back = async () => { if (phone) await page.getByRole('button', { name: /^(Back to list|返回列表)$/ }).click(); await page.locator('[data-work-row]').first().waitFor() }
    try {
      await page.addInitScript(({ locale, theme }) => { localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme) }, { locale, theme })
      await quietApi(page, state)
      await page.goto(base + '/agent-work')
      await eventually(() => headings(page), { recent: [2, 2], working: [1, 1] }, 'before')
      await eventually(number, ['2'], 'before count')
      state.stale = true
      // Shown, but the reading was not stored: nothing moves, and the reply keeps a way to it.
      await open('plan'); await eventually(elsewhere, ['plan'], 'a refused reading'); await shot('refused'); await back()
      await eventually(() => headings(page), { recent: [2, 2], working: [1, 1] }, 'refused')
      assert.equal(state.read.size, 0)
      state.refuse = false
      await open('review')
      // Neither its other reply nor the older one beside the shown reply was shown, so the Task is still unread.
      await eventually(() => [...state.read], ['review'], 'only the shown reply')
      await eventually(elsewhere, ['review'], 'the older reply beside the shown one')
      await shot('elsewhere-more')
      await page.getByRole('button', { name: /^(Show more conversations|显示更多会话)$/ }).click()
      await eventually(elsewhere, ['review', 'other'], 'every reply not shown')
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1, 'elsewhere overflow')
      await shot('elsewhere')
      await back()
      await eventually(() => headings(page), { recent: [2, 2], working: [1, 1] }, 'partly read')
      await open('plan'); await eventually(() => state.read.has('plan'), true, 'plan read')
      assert.deepEqual(await elsewhere(), [])
      await back()
      await eventually(() => headings(page), { recent: [1, 1], working: [1, 1], idle: [1, 1] }, 'read')
      await eventually(number, ['1'], 'read count')
      await shot('read')
      // The Agent ended and no frame says so; the person refreshes.
      state.built = true; state.stale = false
      await page.getByRole('button', { name: /^(Refresh|刷新)$/ }).first().click()
      await eventually(() => headings(page), { recent: [2, 2], idle: [1, 1] }, 'refreshed')
      assert.equal(await page.locator('[data-work-row] [data-activity]').count(), 0)
      await eventually(number, ['2'], 'refreshed count')
      await shot('refreshed')
      // Today keeps what it knew, says so, and recovers by itself.
      await page.goto(`${base}/spaces/${space.id}/today`)
      const row = page.getByRole('button', { name: new RegExp(titles.review) }).first(), hint = page.getByText(/Could not refresh\. Showing|刷新失败，显示的是上次/)
      await row.waitFor()
      assert.equal(await hint.count(), 0)
      state.down = true
      await page.evaluate(() => window.dispatchEvent(new Event('online')))
      await hint.waitFor({ timeout: 8000 })
      assert.ok(await row.isVisible())
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1, 'today overflow')
      await shot('today-stale')
      state.down = false
      await hint.waitFor({ state: 'detached', timeout: 8000 })
      assert.deepEqual(errors, [])
    } catch (error) {
      await page.screenshot({ path: `${shots}/failure-quiet-${theme}-${width}.png` })
      throw error
    } finally { await page.close() }
  })
}

/** A page of its own for one test; a failure leaves a screenshot. */
async function inBrowser({ theme, width, name }, run) {
  const phone = width === 390, locale = theme === 'light' ? 'en' : 'zh-CN'
  const page = await browser.newPage({ viewport: { width, height: phone ? 844 : 820 }, isMobile: phone, hasTouch: phone, serviceWorkers: 'block' })
  const errors = []
  page.on('pageerror', error => errors.push(error.message)); page.setDefaultTimeout(8000)
  try {
    await page.addInitScript(({ locale, theme }) => { localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme) }, { locale, theme })
    await run(page, async shot => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 1, `${shot} overflow`)
      await page.screenshot({ path: `${shots}/${name}-${shot}-${theme}-${width}.png`, animations: 'disabled' })
    })
    assert.deepEqual(errors, [])
  } catch (error) {
    await page.screenshot({ path: `${shots}/failure-${name}-${theme}-${width}.png` })
    throw error
  } finally { await page.close() }
}
/** Every different picture painted from now on, not only the last: `look` runs in the page before each paint. */
const record = (page, look, about) => page.evaluate(`(() => {
  const look = ${look}, about = ${JSON.stringify(about)}, seen = window.pictures = []
  const paint = () => {
    if (window.pictures !== seen) return
    const now = JSON.stringify(look(about))
    if (now !== seen.at(-1)) seen.push(now)
    requestAnimationFrame(paint)
  }
  paint()
})()`)
/** Read after one more paint: a change just found in the document may not have been painted, and so not recorded, yet. */
const painted = async page => (await page.evaluate(() => new Promise(done => requestAnimationFrame(() => done(window.pictures))))).map(picture => JSON.parse(picture))
const visit = (page, href) => page.locator(`nav a[href*="${href}"], aside a[href*="${href}"]`).filter({ visible: true }).first().click()

/**
 * The server's own clock and state, read on another device while this tab looks
 * at a page from before that. Lists come and go meanwhile, as they do whenever
 * the person changes page.
 */
for (const theme of ['light', 'dark']) for (const width of [390, 1280]) {
  test(`what was read elsewhere stays read while its lists come and go: ${theme} ${width}px`, () => inBrowser({ theme, width, name: 'transitions' }, async (page, shot) => {
    const server = { unread: true, clock: Date.parse(now), version: 1, names: false }
    const tick = () => new Date(server.clock += 1000).toISOString()
    const works = () => [item('plan', { unread: server.unread }), item('review'), item('build', { activity: 'executing' })]
    const all = items => statusPage(items.map(entry => `${space.id}:${entry.identity.source_id}`), items).items
    const list = names => { const items = works(); return workPage(items, { as_of: tick(), ...(names ? { conversations: all(items) } : {}),
      counts: { needs_you: 0, recently_finished: Number(server.unread), working: 1, waiting: 0, idle: 2 - Number(server.unread) } }) }
    const frame = (type, seq) => ({ type, seq, version: `v${server.version}`, unread_count: Number(server.unread), notices: [], page: list(server.names) })
    const push = async seq => { server.version++; await page.evaluate(data => window.pushFrame(data), JSON.stringify(frame('attention.invalidation', seq))) }
    await keepStreamOpen(page)
    await mockApi(page, { phase: PHASES[3] })
    await page.route(/\/api\/v1\/me\/agent-attention(\/snapshot|\/conversation-status)?(\?|$)/, route => {
      const request = route.request(), url = new URL(request.url())
      if (url.pathname.endsWith('/conversation-status')) return route.fulfill({ json: { ...statusPage(url.searchParams.getAll('conversation'), works()), as_of: tick() } })
      if (!url.pathname.endsWith('/snapshot')) return route.fulfill({ json: list(true) })
      // Only a client that asks for them is sent a page's conversations in a frame.
      server.names = request.headers()['x-rainver-attention-conversations'] === '1' || url.searchParams.get('conversations') === '1'
      return route.fulfill({ json: frame('attention.snapshot', 1) })
    })
    /** Only what is on the screen: `row` is null where no list shows the conversation. */
    const look = ({ title }) => {
      const visible = selector => [...document.querySelectorAll(selector)].filter(node => node.checkVisibility())
      const row = visible('[data-work-row]').find(node => node.textContent.includes(title))
      const tab = visible('[role="tab"]').find(node => /For me|待我处理/.test(node.textContent))
      return { row: row ? [...row.querySelectorAll('[role="status"]')].some(node => /^(Unread conversation|对话有未读内容)$/.test(node.getAttribute('aria-label') ?? '')) : null,
        number: tab ? [...tab.querySelectorAll('[aria-hidden="true"]')].map(node => node.textContent).join() : null,
        dot: visible('nav [role="status"], aside [role="status"]').some(node => node.className.includes('bg-destructive')) }
    }
    const about = { title: titles.plan }, current = () => page.evaluate(look, about)
    const UNREAD = { row: true, number: '1', dot: true }, READ = { row: false, number: '', dot: false }

    await page.goto(base + '/agent-work')
    await eventually(current, UNREAD, 'unread at first')
    server.unread = false
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await eventually(current, READ, 'read elsewhere')
    await record(page, look, about)
    // Every list goes, and the stream has said nothing since.
    await visit(page, '/projects')
    await page.getByText(project.name).filter({ visible: true }).first().waitFor()
    await page.waitForTimeout(300)
    await shot('away')
    await push(2)
    await visit(page, '/agent-work')
    await page.locator('[data-work-row]').first().waitFor()
    await page.waitForTimeout(300)
    await shot('back')
    const quiet = await painted(page)
    assert.deepEqual(quiet.filter(({ row, number, dot }) => row || number || dot), [], `nothing lights up again: ${JSON.stringify(quiet)}`)
    // A reply that is really new does, in one step.
    server.unread = true
    await push(3)
    await eventually(current, UNREAD, 'a new reply')
    const lit = (await painted(page)).slice(quiet.length)
    assert.deepEqual(lit, [UNREAD], `row, number and dot together: ${JSON.stringify(lit)}`)
    await shot('new-reply')
  }))
}

/** Recent across three Spaces, one of them slow and one that fails. */
for (const theme of ['light', 'dark']) for (const width of [390, 1280]) {
  test(`Recent shows each Space as it answers, and says which did not: ${theme} ${width}px`, () => inBrowser({ theme, width, name: 'recent-spaces' }, async (page, shot) => {
    const spaces = [space, { ...space, id: 'space-studio', name: 'Studio' }, { ...space, id: 'space-lab', name: 'Lab' }]
    const hour = at => `2026-11-10T${at}:00.000Z`
    const lists = {
      [space.id]: [['Outline the survey', '09:00'], ['Collect the references', '07:00']],
      'space-studio': [['Record the interview', '08:30'], ['Cut the trailer', '06:00']],
      'space-lab': [['Calibrate the sensor', '08:00']],
    }
    let release, lab = 503
    const slow = new Promise(resolve => { release = resolve })
    await mockApi(page, { phase: PHASES[3] })
    await page.route(/\/api\/v1\/(me\/spaces|sessions\/directory\/recent)/, async route => {
      const request = route.request(), id = request.headers()['x-rainver-space-id']
      if (request.url().includes('/me/spaces')) return route.fulfill({ json: spaces })
      if (id === 'space-studio') await slow
      if (id === 'space-lab' && lab !== 200) return route.fulfill({ status: lab, json: { detail: 'Not now' } })
      const items = lists[id].map(([title, at], index) => ({ id: `${id}-${index}`, title, room_id: room.id, project_id: project.id, project_name: project.name, agent_id: null, activity: hour(at) }))
      return route.fulfill({ json: { space_id: id, user_id: 'reader', list_version: 'v', total: items.length, items } })
    })
    const look = names => [...document.querySelectorAll('[data-tree-row]')].filter(node => node.checkVisibility())
      .map(({ textContent }) => names.find(name => textContent.includes(name)))
    const every = Object.values(lists).flat().map(([title]) => title)
    const shown = () => page.evaluate(look, every)
    const notice = page.getByRole('alert').filter({ hasText: /Lab/ }), refresh = () => page.getByRole('button', { name: /^(Refresh|刷新)$/ }).first().click()

    await page.goto(base + '/agent-work')
    await page.getByRole('button', { name: /^(Recent conversations|最近的?(对话|会话))$/ }).click()
    await eventually(shown, ['Outline the survey', 'Collect the references'], 'the Space that has answered')
    await notice.waitFor()
    await shot('first')
    await record(page, look, every)
    release()
    await eventually(shown, ['Outline the survey', 'Record the interview', 'Collect the references', 'Cut the trailer'], 'the slow Space in its place')
    lab = 200
    await notice.getByRole('button').click()
    const complete = ['Outline the survey', 'Record the interview', 'Calibrate the sensor', 'Collect the references', 'Cut the trailer']
    await eventually(shown, complete, 'the Space that failed at first')
    await notice.waitFor({ state: 'detached' })
    await shot('complete')
    lab = 503; await refresh()
    await notice.waitFor()
    assert.deepEqual(await shown(), complete, 'a failed refresh takes no row away')
    await shot('out-of-date')
    const before = await painted(page)
    assert.deepEqual(before.filter(names => !names.includes('Outline the survey')), [], 'rows on screen never go while another Space is read')
    lab = 403; await refresh()
    await eventually(shown, complete.filter(title => title !== 'Calibrate the sensor'), 'a Space that refuses')
    await page.getByText(/Conversations in Lab are no longer accessible|已无法访问Lab中的对话/).waitFor()
    assert.equal(await notice.count(), 0)
    await shot('refused')
  }))
}
