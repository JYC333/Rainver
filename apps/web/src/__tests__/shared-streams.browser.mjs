import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { page as workPage, run, turn } from '../modules/agent_work/fixtures.test-support.ts'
import { workspaceChange } from '../modules/runs/workspaceFixtures.test-support.ts'

// The built app over real HTTP/1.1, where a browser opens six connections to
// one origin for all its tabs together: Rooms open side by side, each with a
// reply under way, and Boards whose stream is slow, refused, or dead without saying so.
// No request reaches a backend.
const at = second => new Date(Date.UTC(2026, 10, 2, 9, 0, second)).toISOString()
const space = 'space-1', dist = resolve('dist')
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' }
const project = n => ({ id: `project-${n}`, space_id: space, name: `Project ${n}`, status: 'active', current_user_can_read: true, current_user_can_write: true })
const room = n => ({ id: `room-${n}`, space_id: space, project_id: `project-${n}`, project_folder_id: null, title: `Room ${n}`, status: 'active',
  created_by_user_id: 'user-1', created_at: at(0), updated_at: at(0), is_mainline: true })
const session = n => ({ id: `session-${n}`, room_id: `room-${n}`, space_id: space, project_id: `project-${n}`, title: 'Conversation', status: 'active', created_at: at(0), updated_at: at(0) })
const members = [{ agent_id: 'agent-1', agent_name: 'Assistant', role: 'manager', status: 'active' }]
const pageOf = items => ({ items, total: items.length, limit: 100, offset: 0 })
/** The one Task of a Project; its title says which version of the Board is shown. */
const board = (n, title) => ({ columns_revision: 'fixture', project: { id: `project-${n}`, name: `Project ${n}` }, viewer_user_id: 'user-ada', viewer_can_write: true,
  columns: [{ key: 'in_progress', board_id: null, status_key: 'in_progress', label: 'In progress', wip_limit: null, count: 1 }], filters: { all: 1, mine: 0, agent_held: 1, needs_me: 0 },
  cards: [{ id: `task-${n}`, title, status: 'in_progress', column_key: 'in_progress', priority: 'normal', risk_level: 'low', due_at: null, updated_at: at(0),
    responsible: { kind: 'agent', id: 'agent-1', display_name: 'Assistant' }, active_run_count: 1, latest_run_status: 'running', evaluation_recommendation: null, blocked_reason: null, completion: { ok: true, missing: [] } }] })
const frame = { type: 'attention.snapshot', seq: 1, version: 'v1', unread_count: 0, notices: [], page: workPage([]) }

/** `streams` are the open ones, `attempts` what each request for a Project stream asked to watch, `requests` what was read; `x-fixture-account` names a tab's account. */
async function fixture() {
  const numbered = path => Number(path.match(/-(\d+)/)?.[1])
  const streams = new Set(), attempts = [], requests = [], messages = new Map(), steps = new Map(), tasks = new Map(), refused = new Set(), merging = new Map(), discussing = new Map(), held = []
  let holding = null
  let projectStreams = 'answered'
  const said = n => messages.get(n) ?? messages.set(n, [`QUESTION ${n}`]).get(n)
  const live = n => turn({ run_id: `run-${n}`, state: 'working', parts: [{ type: 'text', index: 0, started_at: at(1), text: `${steps.get(n) ?? `FIRST STEP ${n}`}\n` }] })
  const answer = (path, account) => {
    const n = numbered(path)
    if (path === '/me') return { id: `user-${account}`, name: account, display_name: account, email: `${account}@example.invalid`, default_space_id: space, instance_role: 'member', account_handle: account }
    if (path === '/me/spaces') return [{ id: space, name: 'Space', type: 'personal', role: 'owner' }]
    if (path === '/me/plugins/effective') return { spaces: [] }
    if (path === '/me/agent-attention') return frame.page
    if (path === '/me/agent-attention/snapshot') return frame
    if (path === '/agents' || path.endsWith('/members')) return []
    if (path === '/projects') return pageOf([1, 2, 3].map(project))
    if (path === `/projects/project-${n}`) return project(n)
    if (path === `/projects/project-${n}/overview`) return { project: project(n), brief: null, attention: [], definition_status: { status: 'initialized' } }
    if (path === `/projects/project-${n}/board`) return board(n, tasks.get(n) ?? `TASK ${n}`)
    if (path === `/projects/project-${n}/updates`) return { items: [], next_cursor: null, viewer_can_write: true }
    if (path === `/projects/project-${n}/conversations`) return { items: [] }
    if (path === `/projects/project-${n}/rooms`) return { ...pageOf([room(n)]), viewer_can_write: true }
    if (path === `/rooms/room-${n}`) return { room: room(n), viewer_can_write: false, other_member_names: [], agent_count: 1, agent_members: members, user_members: [] }
    if (path === `/rooms/room-${n}/conversations`) return pageOf([session(n)])
    if (path === `/sessions/session-${n}/workspace-changes`) return { items: (merging.get(n) ?? []).map(id => ({ change: workspaceChange({ change_set_id: id, state: 'integrating' }), run: { id: `run-of-${id}`, status: 'succeeded', agent_id: null } })), next_cursor: null }
    if (path === `/rooms/room-${n}/conversations/session-${n}/discussions`) return { items: discussing.has(n) ? [discussing.get(n)] : [] }
    if (discussing.has(n) && path.endsWith(`/discussions/${discussing.get(n).id}`)) return { discussion: discussing.get(n), waves: [], usage: { priced_usd: 2, subscription: [] }, quota_hold: null }
    if (path.endsWith('/quota')) return { warn_pct: 80, logins: [], holds: [] }
    if (path.endsWith('/messages')) return { ...pageOf(said(n).map((content, index) => ({ id: `message-${n}-${index}`, session_id: `session-${n}`, space_id: space, role: 'user', user_id: 'user-1',
      sender_agent_id: null, run_id: null, content, ...(index && discussing.has(n) ? { discussion_id: discussing.get(n).id } : {}), metadata_json: index ? {} : { run_ids: [`run-${n}`] }, created_at: at(index) }))), conversation: session(n), active_run_ids: [`run-${n}`], queued: [] }
    if (path.startsWith(`/runs/run-${n}`) && refused.has(n)) return undefined
    if (path === `/runs/run-${n}`) return run({ id: `run-${n}`, space_id: space, session_id: `session-${n}`, agent_id: 'agent-1', owner_user_id: 'user-1', status: 'running', ended_at: null })
    if (path === `/runs/run-${n}/turn`) return live(n)
  }
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost'), path = url.pathname.replace('/api/v1', '')
    const account = request.headers['x-fixture-account'] ?? 'ada'
    if (path.endsWith('/stream') && !(path.startsWith('/runs/') && refused.has(numbered(path)))) {
      const stream = { kind: path === '/web-release/stream' ? 'release' : path.split('/')[2], path, account, watch: url.searchParams.getAll('watch'),
        send: (event, data) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) }
      if (path.startsWith('/runs/')) stream.kind = 'turn'
      if (stream.kind === 'project-updates') {
        attempts.push(stream.watch.map(key => key.split(':')[1]).sort().join(' '))
        if (projectStreams === 'refused') { response.writeHead(503); return response.end() }
      }
      stream.beat = () => {
        if (stream.kind === 'agent-attention') stream.send('attention.heartbeat', { ...frame, type: 'attention.heartbeat', seq: stream.seq += 1, page: null })
        else if (stream.kind !== 'project-updates' || projectStreams !== 'dead') response.write(': still here\n\n')
      }
      stream.ready = key => { stream.heard.add(key); stream.send('project.ready', { type: 'ready', space_id: space, project_id: key.split(':')[1] }) }
      stream.refuse = () => { stream.send('server.error', { error: 'run_not_found', message: 'Run not found', status: 404 }); response.end() }
      stream.heard = new Set(); stream.seq = 1
      streams.add(stream); response.once('close', () => streams.delete(stream))
      if (stream.kind === 'project-updates' && projectStreams === 'dead') return
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      response.write(': open\n\n')
      if (stream.kind === 'agent-attention') stream.send(frame.type, frame)
      if (stream.kind === 'turn') stream.send('turn.snapshot', { type: 'turn.snapshot', turn: live(numbered(path)) })
      if (projectStreams === 'answered') stream.watch.forEach(stream.ready)
      return
    }
    if (url.pathname.startsWith('/api/')) {
      requests.push({ path, account })
      if (path === holding) { const waiting = { path, closed: false }; held.push(waiting); response.once('close', () => { waiting.closed = true }); return }
      const data = answer(path, account)
      response.writeHead(data === undefined ? 404 : 200, { 'content-type': 'application/json', 'cache-control': 'private, no-store' })
      return response.end(JSON.stringify(data ?? { detail: 'Unavailable in this fixture' }))
    }
    const name = extname(path) ? path : '/index.html'
    const body = await readFile(dist + name).catch(() => null)
    response.writeHead(body ? 200 : 404, { 'content-type': mime[extname(name)] ?? 'application/octet-stream', 'cache-control': name.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache' })
    response.end(body)
  })
  await new Promise((ready, reject) => server.listen(0, '127.0.0.1', ready).once('error', reject))
  const url = `http://127.0.0.1:${server.address().port}`
  return {
    streams, attempts, requests,
    /** The open streams by kind, as `agent-attention agent-attention release`. */
    open: (account) => [...streams].filter(stream => !account || stream.account === account).map(({ kind }) => kind).sort().join(' '),
    watched: () => [...streams].flatMap(({ watch }) => watch).sort().join(' '),
    /** Someone writes in a conversation; the streams that watch its Project say so. */
    say: (n, content, account) => {
      said(n).push(content)
      for (const stream of streams) if (stream.watch.includes(`${space}:project-${n}`) && (!account || stream.account === account)) stream.send('project.changed', { type: 'changed', space_id: space, project_id: `project-${n}`, project: false, conversations: [`session-${n}`] })
    },
    /** What new Project streams get: `answered`, a failure at once (`refused`), nothing at all (`dead`), or a word for each Project only when `ready` gives it (`checking`). */
    setProjectStreams: next => { projectStreams = next },
    projectStreams: () => [...streams].filter(({ kind }) => kind === 'project-updates'),
    ready: n => { for (const stream of streams) if (stream.watch.includes(`${space}:project-${n}`) && !stream.heard.has(`${space}:project-${n}`)) stream.ready(`${space}:project-${n}`) },
    /** Every open stream that is not dead says that it is still there. */
    beat: () => { for (const stream of streams) stream.beat() },
    /** The Task's title from now on, in every read. Only `tell` lets the streams say so. */
    commit: (n, title) => { tasks.set(n, title) },
    tell: n => { for (const stream of streams) if (stream.heard.has(`${space}:project-${n}`)) stream.send('project.changed', { type: 'changed', space_id: space, project_id: `project-${n}`, project: true, conversations: [] }) },
    boardReads: n => requests.filter(({ path }) => path === `/projects/project-${n}/board`).length,
    /** The batches of a conversation that are being merged. */
    merge: (n, ids) => { merging.set(n, ids) },
    /** What is said in a conversation after its first message belongs to this discussion, which has ended. */
    discuss: (n, id) => { discussing.set(n, { id, room_id: `room-${n}`, session_id: `session-${n}`, kind: 'explicit', shape: 'open', status: 'closed', stop_reason: null, topic: 'Pick a database',
      opened_by_user_id: 'user-1', origin_message_id: `message-${n}-1`, participant_agent_ids: ['agent-1'], round_cap: 3, rounds_used: 1, round_base: 0, turns_used: 0, spend_cap_usd: 9, spend_usd: 2,
      held_mentions: [], conclusion_message_id: null, quota_override_by_user_id: null, created_at: at(0), updated_at: at(50) }) },
    /** Requests for this path get no answer from now on; `held` are those, and whether the browser has given them up. */
    held, hold: path => { holding = path },
    /** This person may no longer read the reply in full: its reads and its stream say so. */
    refuse: n => {
      refused.add(n)
      for (const stream of streams) if (stream.path === `/runs/run-${n}/turn/stream`) stream.refuse()
    },
    step: (n, text) => {
      steps.set(n, text)
      for (const stream of streams) if (stream.path === `/runs/run-${n}/turn/stream`) stream.send('turn.snapshot', { type: 'turn.snapshot', turn: live(n) })
    },
    async openProject(context, n, path, account = 'ada') {
      const page = await context.newPage()
      page.setDefaultTimeout(12_000)
      await page.setExtraHTTPHeaders({ 'x-fixture-account': account })
      await page.goto(`${url}/spaces/${space}/projects/project-${n}${path}`)
      return page
    },
    async openRoom(context, n, account = 'ada') {
      const page = await this.openProject(context, n, `/rooms?room=room-${n}&conversation=session-${n}`, account)
      await page.getByText(`QUESTION ${n}`).waitFor()
      await page.getByText(`FIRST STEP ${n}`).waitFor()
      return page
    },
    async close() { server.closeAllConnections(); await new Promise(done => server.close(done)) },
  }
}

let browser
before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE }) })
after(async () => { await browser?.close() })

async function until(read, expected, message, ms = 14_000) {
  const deadline = Date.now() + ms
  let value = read()
  while (value !== expected && Date.now() < deadline) { await pause(50); value = read() }
  assert.equal(value, expected, message)
}
const pause = ms => new Promise(done => setTimeout(done, ms))
/** Headless Chromium shows every page; the app is told otherwise the way the browser would. */
const show = (page, visible) => page.evaluate(visible => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visible ? 'visible' : 'hidden' })
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => !visible })
  document.dispatchEvent(new Event('visibilitychange'))
}, visible)
async function withRooms(run) {
  const app = await fixture(), context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block', locale: 'en' })
  try { await run(app, context) } finally { await context.close(); await app.close() }
}

test('three Rooms side by side share their streams, and each keeps hearing its own', () => withRooms(async (app, context) => {
  const pages = []
  for (const n of [1, 2, 3]) pages.push(await app.openRoom(context, n))
  await until(() => app.open(), 'agent-attention project-updates release turn', 'four connections for three tabs')
  await until(() => app.watched(), [1, 2, 3].map(n => `${space}:project-${n}`).join(' '), 'one stream watches all three Projects')

  for (const n of [1, 2, 3]) { app.say(n, `ADDED ${n}`); app.step(n, `SECOND STEP ${n}`) }
  // Well before the 20 s check: what one tab heard reached the others.
  await Promise.all(pages.flatMap((page, index) => [`ADDED ${index + 1}`, `SECOND STEP ${index + 1}`].map(text => page.getByText(text).waitFor({ timeout: 8_000 }))))
  assert.equal(await pages[1].getByText('ADDED 1').count(), 0)

  // Whichever tab holds a stream: another one takes it over.
  await pages.shift().close()
  await until(() => app.open(), 'agent-attention project-updates release turn', 'taken over after the first tab closed')
  await until(() => app.watched(), `${space}:project-2 ${space}:project-3`, 'the closed tab is no longer watched')
  app.say(2, 'AFTER THE CLOSE'); app.step(2, 'THIRD STEP 2')
  await Promise.all(['AFTER THE CLOSE', 'THIRD STEP 2'].map(text => pages[0].getByText(text).waitFor({ timeout: 8_000 })))
}))

test('a Room beside a busy one is still heard after half a minute, and when a third tab joins', () => withRooms(async (app, context) => {
  const quiet = [await app.openRoom(context, 1), await app.openRoom(context, 2)][1]
  await until(() => app.watched(), `${space}:project-1 ${space}:project-2`, 'one stream watches both Projects')
  let said = 0
  const busy = setInterval(() => app.say(1, `BUSY ${said += 1}`), 2000)
  try {
    await pause(33_000)
    const third = await app.openRoom(context, 3)
    await until(() => app.watched(), [1, 2, 3].map(n => `${space}:project-${n}`).join(' '), 'the wider stream watches all three Projects', 5_000)
    app.say(2, 'STILL HEARD'); app.say(3, 'HEARD TOO')
    await Promise.all([quiet.getByText('STILL HEARD'), third.getByText('HEARD TOO')].map(text => text.waitFor({ timeout: 8_000 })))
  } finally { clearInterval(busy) }
  assert.equal(app.open(), 'agent-attention project-updates release turn')
}))

test('hidden tabs keep one connection, for alerts, and read nothing until they are shown', () => withRooms(async (app, context) => {
  const pages = [await app.openRoom(context, 1), await app.openRoom(context, 2)]
  for (const page of pages) await show(page, false)
  await until(() => app.open(), 'agent-attention', 'only the alerts are still heard')
  await pause(1000)
  const before = app.requests.length
  app.say(1, 'WHILE HIDDEN'); app.step(1, 'SECOND STEP 1')
  await pause(6000)
  assert.deepEqual(app.requests.slice(before), [])

  await show(pages[0], true)
  await Promise.all(['WHILE HIDDEN', 'SECOND STEP 1'].map(text => pages[0].getByText(text).waitFor({ timeout: 5_000 })))
  await until(() => app.open(), 'agent-attention project-updates release turn', 'the shown tab hears again')
  assert.equal(app.watched(), `${space}:project-1`)
}))

test('a Room that is shown again reads anew at once what a periodic read from before was still waiting for', () => withRooms(async (app, context) => {
  // Nothing is heard of the Project, so the Room reads on the clock.
  app.setProjectStreams('refused')
  app.merge(1, ['first'])
  const page = await app.openRoom(context, 1)
  await page.getByText('1 unfinished workspace change in this conversation').waitFor()
  for (const [path, change, shown] of [
    ['/sessions/session-1/workspace-changes', () => app.merge(1, ['first', 'second']), '2 unfinished workspace changes in this conversation'],
    ['/runs/run-1', () => app.say(1, 'WHILE AWAY'), 'WHILE AWAY'],
  ]) {
    // A return has the Project read for as well, a second later while nothing is heard: only the clock is left after that.
    await pause(2_000)
    app.hold(path)
    const before = app.held.length
    await until(() => app.held.length > before, true, `a periodic read of ${path}`)
    const waiting = app.held.at(-1)
    await show(page, false)
    app.hold(null); change()
    await pause(300)
    assert.equal(waiting.closed, false)
    await show(page, true)
    await page.getByText(shown).waitFor({ timeout: 2_000 })
    await until(() => waiting.closed, true, `the read of ${path} from before is given up`, 1_000)
  }
}))

test('a Room that is shown again reads the discussion its last read did not come to, and that once', () => withRooms(async (app, context) => {
  app.setProjectStreams('refused')
  const page = await app.openRoom(context, 1), path = '/rooms/room-1/conversations/session-1/discussions/discussion-1'
  const reads = () => app.requests.filter(request => request.path === path).length
  app.hold(path); app.discuss(1, 'discussion-1'); app.say(1, 'IN THE DISCUSSION')
  await until(() => app.held.length, 1, 'the periodic read waits for the detail')
  await page.getByText('Pick a database').waitFor()
  await show(page, false)
  app.hold(null)
  await show(page, true)
  await page.getByText(/\$2\.00 of \$9\.00/).waitFor({ timeout: 2_000 })
  await until(() => app.held[0].closed, true, 'the read from before is given up', 1_000)
  await pause(7_000)
  assert.equal(reads(), 2)
}))

test('unfinished changes that nobody answers for are said to be unknown, and can be asked for again', () => withRooms(async (app, context) => {
  app.merge(1, ['first'])
  const page = await app.openRoom(context, 1)
  await page.getByText('1 unfinished workspace change in this conversation').waitFor()
  app.hold('/sessions/session-1/workspace-changes')
  const failure = page.getByText('Could not check this conversation for unfinished workspace changes.')
  await failure.waitFor({ timeout: 24_000 })
  await pause(4_000)
  assert.ok(await failure.isVisible())
  assert.ok(app.held.filter(read => !read.closed).length <= 2)
  app.hold(null); app.merge(1, ['first', 'second'])
  await failure.locator('..').getByRole('button', { name: 'Refresh' }).click()
  await page.getByText('2 unfinished workspace changes in this conversation').waitFor({ timeout: 2_000 })
  assert.equal(await failure.count(), 0)
  await until(() => app.held.filter(read => !read.closed).length, 0, 'what hung is given up', 1_000)
}))

test('tabs of two accounts hear nothing of each other', () => withRooms(async (app, context) => {
  const ada = await app.openRoom(context, 1, 'ada'), ben = await app.openRoom(context, 1, 'ben')
  for (const account of ['ada', 'ben']) await until(() => app.open(account).replace(/ ?(release|turn)/g, ''), 'agent-attention project-updates', `${account}'s own streams`)
  await until(() => app.open().match(/release/g)?.length, 1, 'the release is nobody\'s data')
  // The same Project, but only Ada's stream is told: Ben's tab is not.
  const before = app.requests.length
  app.say(1, 'FOR ADA', 'ada')
  await ada.getByText('FOR ADA').waitFor({ timeout: 8_000 })
  await pause(1500)
  assert.equal(await ben.getByText('FOR ADA').count(), 0)
  assert.deepEqual(app.requests.slice(before).filter(({ account, path }) => account === 'ben' && path.endsWith('/messages')), [])
}))

test('a Board and a Pulse show the final Task although their stream died without a word, and hear again once one is answered', () => withRooms(async (app, context) => {
  app.commit(1, 'DRAFT THE PROTOCOL')
  await context.clock.install()
  const pages = []
  for (const path of ['/board', '']) pages.push(await app.openProject(context, 1, path))
  const shown = title => Promise.all(pages.map(page => page.getByText(title).first().waitFor({ timeout: 8_000 })))
  /** Time jumps ahead in both tabs, again and again. No jump is longer than the time between two asks of a tab; in the pause after it the other one answers. */
  const later = async seconds => { for (let left = seconds; left > 0; left -= 9) { app.beat(); await context.clock.fastForward(9000); await pause(100) } }
  await shown('DRAFT THE PROTOCOL')
  await until(() => app.watched(), `${space}:project-1`, 'one stream for both')
  const [first] = app.projectStreams()
  await pause(1000)
  // As long as it says now and then that it is there, nothing is read again and no other is opened.
  const quiet = app.boardReads(1)
  await later(100)
  assert.equal(app.boardReads(1), quiet)
  assert.deepEqual(app.projectStreams(), [first])

  // The connection dies and stays open; whatever is opened after it gets no answer either.
  app.setProjectStreams('dead'); app.commit(1, 'PROTOCOL APPROVED')
  await later(80)
  await until(() => app.streams.has(first), false, 'the silent stream is given up')
  await until(() => app.projectStreams().length, 1, 'and tried again')
  const [unanswered] = app.projectStreams()
  await later(80)
  await shown('PROTOCOL APPROVED')
  await until(() => app.streams.has(unanswered), false, 'so is one that never answers')
  assert.ok(app.projectStreams().length <= 1, 'one attempt at a time')

  app.setProjectStreams('answered')
  const heard = () => app.projectStreams().filter(stream => stream.heard.size).length
  for (let times = 9; times && !heard(); times--) await later(10)
  assert.equal(heard(), 1)
  await pause(1000)
  app.commit(1, 'PROTOCOL PUBLISHED'); app.tell(1)
  await shown('PROTOCOL PUBLISHED')
  assert.equal(app.projectStreams().length, 1)
}))

test('while Project streams are refused, moving between Projects and tabs asks for none; the one that is due asks once for what is shown by then', () => withRooms(async (app, context) => {
  await context.clock.install()
  app.setProjectStreams('refused')
  const page = await app.openProject(context, 1, '/board'), attempts = () => app.attempts.length
  await page.getByText('TASK 1').waitFor()
  // Each pause is about twice as long as the last: after the seventh failure it is 45 seconds or more.
  for (let times = 40; times && attempts() < 7; times--) { await context.clock.fastForward(5000); await pause(100) }
  assert.deepEqual(app.attempts, Array(7).fill('project-1'))

  const go = async n => {
    await page.locator('[data-project-header-slot]').getByRole('link', { name: 'Back to projects', exact: true }).click()
    await page.getByRole('link', { name: `Project ${n}` }).first().click()
    await page.getByText(`TASK ${n}`).first().waitFor()
  }
  for (const n of [2, 1, 3]) await go(n)
  const beside = await app.openProject(context, 2, '/board')
  await beside.getByText('TASK 2').waitFor()
  const brief = await app.openProject(context, 1, '/board')
  await brief.getByText('TASK 1').waitFor()
  await brief.close()
  await pause(1000)
  assert.deepEqual(app.attempts.slice(7), [], 'every page was read, and no stream asked for before its time')

  app.setProjectStreams('answered')
  for (let times = 20; times && attempts() < 8; times--) { await context.clock.fastForward(5000); await pause(100) }
  await until(() => app.watched(), `${space}:project-2 ${space}:project-3`, 'heard again')
  app.commit(2, 'APPROVED 2'); app.commit(3, 'APPROVED 3'); app.tell(2); app.tell(3)
  await Promise.all([beside.getByText('APPROVED 2').waitFor(), page.getByText('APPROVED 3').first().waitFor()])
  assert.deepEqual(app.attempts.slice(7), ['project-2 project-3'])
}))

test('a wider stream takes over Project by Project, and each Board shows what the former still owed', () => withRooms(async (app, context) => {
  const pages = []
  for (const n of [1, 2]) {
    app.commit(n, `DRAFT ${n}`)
    pages.push(await app.openProject(context, n, '/board'))
    await pages.at(-1).getByText(`DRAFT ${n}`).waitFor()
  }
  await until(() => app.watched(), `${space}:project-1 ${space}:project-2`, 'one stream watches both Projects')
  const [former] = app.projectStreams()
  await pause(1000)
  const before = [1, 2].map(app.boardReads)
  // Committed while the open stream still finds out who may hear of it. A third Project is opened meanwhile.
  app.setProjectStreams('checking')
  for (const n of [1, 2]) app.commit(n, `FINAL ${n}`)
  await app.openProject(context, 3, '/board')
  await until(() => app.projectStreams().length, 2, 'the wider stream is opened beside it')
  app.ready(3); app.ready(1)
  await pages[0].getByText('FINAL 1').waitFor()
  // Nothing was said of the second Project yet: the former stream is still the one that would tell.
  await pause(3000)
  assert.equal(await pages[1].getByText('DRAFT 2').count(), 1)
  assert.ok(app.streams.has(former))
  app.ready(2)
  await pages[1].getByText('FINAL 2').waitFor()
  await until(() => app.streams.has(former), false, 'nothing depends on the former stream any more')
  await pause(1000)
  assert.deepEqual([1, 2].map(app.boardReads), before.map(count => count + 1), 'one read each')
  app.commit(2, 'LATER 2'); app.tell(2)
  await pages[1].getByText('LATER 2').waitFor()
}))

test('a reply that may no longer be read leaves the tab that streams it and the tab that reads it again and again', () => withRooms(async (app, context) => {
  const pages = [await app.openRoom(context, 1), await app.openRoom(context, 2)]
  await until(() => app.open(), 'agent-attention project-updates release turn', 'one of the two is streamed')
  for (const n of [1, 2]) app.refuse(n)
  await Promise.all(pages.map((page, index) => page.getByText(`FIRST STEP ${index + 1}`).waitFor({ state: 'detached', timeout: 8_000 })))
  await until(() => app.open(), 'agent-attention project-updates release', 'no longer followed')
  const before = app.requests.length
  await pause(4000)
  assert.deepEqual(app.requests.slice(before).filter(({ path }) => path.startsWith('/runs/')), [])
  for (const [index, page] of pages.entries()) assert.equal(await page.getByText(`QUESTION ${index + 1}`).count(), 1)
}))
