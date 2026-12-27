import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import * as playwright from 'playwright-core'
import { preview } from 'vite'
import { READER_QUESTION_OPERATION_SCHEMAS, ReaderFileAnnotationCreateSchema, ReaderFileAnnotationDetailSchema, ReaderFilePositionWriteSchema, ReaderQuestionPreviewResultSchema, ReaderQuestionPreviewSchema } from '@rainver/protocol'
import { pdfDisplayQuote, pdfOrder } from '@rainver/reader-document'
import { bigPdf, serveBytes } from './file-serving.fixture.mjs'
import { paper, pdfWith } from './pdf-annotations.fixture.mjs'

// What a person does with a PDF, in the built app with an in-memory server: highlight, comment, mark an area, bookmark, come back, share, ask the Assistant. `PDF_BROWSER`
// is chromium, firefox or webkit; `PDF_SHOTS=<dir>` keeps screenshots, `PDF_DIST=<dir>` names another build than `dist`.
const engine = process.env.PDF_BROWSER ?? 'chromium', shots = process.env.PDF_SHOTS, web = join(import.meta.dirname, '../..')
const spaceId = 'space-pdf', me = 'user-p', now = '2026-12-01T08:00:00.000Z', version = 'version-1', bytes = paper.bytes()

let server, browser, baseUrl
before(async () => {
  const policy = /Content-Security-Policy "([^"]+)"/.exec(readFileSync(join(web, 'security-headers.conf'), 'utf8'))[1].replace('$sqlite_worker_script_src', '')
  server = await preview({ root: web, configFile: false, build: { outDir: process.env.PDF_DIST ?? 'dist' }, preview: { host: '127.0.0.1', port: 0, headers: { 'Content-Security-Policy': policy, 'X-Content-Type-Options': 'nosniff' } } })
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await playwright[engine].launch(engine === 'chromium' ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {})
})
after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.httpServer.close(resolve))
})

/** What the server keeps, by the rules of its own tests. */
function keeper() {
  const notes = new Map(), threads = new Map(), asked = []
  const state = { place: null, earlier: null, others: [], note: null, denied: false, gone: false, asked, notes, sent: [], saved: [], forgotten: [], model: 'fast', answered: 'The pools **keep** their species [[p:1]], and lose them later [[p:3]]. Nobody sent page ninety [[p:90]].' }
  let made = 0
  const shown = ({ anchor, removed, ...note }) => ({ ...note, comments: { count: (threads.get(note.id) ?? []).flatMap(thread => thread.comments).length, open: threads.has(note.id) } })
  const whole = note => ReaderFileAnnotationDetailSchema.parse({ ...shown(note), anchor: note.anchor, quote_text: note.quote })
  /** Another person's, shared with the Project. */
  state.add = (over = {}) => {
    const line = paper.pages[over.page ?? 0].lines[over.line ?? 0], id = `mark-${++made}`, rects = [[line.x, line.y - 3, line.to, line.y + 9]]
    const part = { page_index: over.page ?? 0, page_label: null, rects }, quote = line.words.map(word => word.text ?? '').join(' ') || 'their words'
    notes.set(id, { id, revision: 0, annotation_type: 'highlight', color: over.color ?? 'blue', label: null, parts: [part], order: [over.line ?? 0, 0], quote, quote_truncated: false, shared: true, is_mine: false, origin: 'person',
      author: { user_id: 'user-o', display_name: 'Omar' }, created_at: now, updated_at: now,
      anchor: { format: 'pdf_anchor', schema_version: 1, target: 'text', parts: [{ ...part, page_box: { view: [0, 0, 612, 792], rotate: 0, user_unit: 1 }, text_range: { start: 0, end: quote.length }, near_offset: null }], quote: { exact: quote, prefix: '', suffix: '' }, text_source: { engine: 'pdfjs', version: '1', normalizer: 'pdf_page_text_v1' } } })
    return id
  }
  /** One of many: where they are is all that counts. */
  state.addAt = (page_index, y) => {
    const id = state.add(), note = notes.get(id), part = { ...note.anchor.parts[0], page_index, rects: [[60, y, 300, y + 10]] }
    Object.assign(note, { is_mine: true, author: { user_id: me, display_name: 'Reader' }, parts: [{ page_index, page_label: null, rects: part.rects }], anchor: { ...note.anchor, parts: [part] } })
  }
  state.comment = (id, body, author = 'user-o') => {
    const thread = threads.get(id)?.[0] ?? { id: `thread-${id}`, space_id: spaceId, annotation_id: id, status: 'open', created_by_user_id: author, created_at: now, updated_at: now, comments: [] }
    thread.comments.push({ id: `comment-${++made}`, space_id: spaceId, thread_id: thread.id, body, status: 'active', created_by_user_id: author, origin: 'person', created_at: now, updated_at: now })
    threads.set(id, [thread])
    return thread
  }
  state.answer = (request, path, query) => {
    const method = request.method(), body = method === 'GET' || method === 'HEAD' || path === '/conversation-inputs/media' ? null : request.postDataJSON()
    const ok = data => ({ json: data }), refuse = (status, code) => ({ status, json: { detail: code, error: { code: status === 409 ? 'operation_conflict' : code, message: code, metadata: { code } } } })
    const done = (kind, id, more = {}) => ok({ status: 'succeeded', data: { id, space_id: spaceId, document_type: 'file_version', document_id: version, annotation_id: kind === 'position' ? null : more.annotation_id ?? id, kind, ...(kind === 'position' ? { accepted: true } : {}) } })
    const live = id => { const note = notes.get(id); return note && !note.removed ? note : null }
    if (path.startsWith('/reader/file-versions/') || path.startsWith('/reader/annotations')) { asked.push(`${method} ${path}${query}`); if (state.denied) return refuse(404, 'not_found') }
    const [, of, what, id] = /^\/reader\/file-versions\/([^/]+)\/(annotations|position)(?:\/([^/]+))?$/.exec(path) ?? []
    if (of && of !== version) return refuse(404, 'not_found')
    if (what === 'position') {
      if (method === 'GET') return ok({ position: state.place && { current: state.place, furthest: null, updated_at: now, revision: 1 }, earlier: state.place ? null : state.earlier })
      state.place = ReaderFilePositionWriteSchema.parse(body).current
      return done('position', version)
    }
    if (what && id) { const note = live(id); return note ? ok(whole(note)) : refuse(404, 'not_found') }
    if (what) {
      const all = [...notes.values()].filter(note => !note.removed).sort((a, b) => a.parts[0].page_index - b.parts[0].page_index || a.order[0] - b.order[0])
      const asks = new URLSearchParams(query), [from, to] = (asks.get('pages') ?? '1-99999').split('-').map(Number), start = Number(asks.get('cursor') ?? 0), end = start + Number(asks.get('limit') ?? 200)
      const wanted = all.filter(note => note.parts.some(part => part.page_index >= from - 1 && part.page_index < to))
      return ok({ document: { file_id: 'file-1', version_id: version, ordinal: 3, is_latest: true, open_path: `/library/items/paper?pdf=v2`, can_share: true },
        items: wanted.slice(start, end).map(shown), next_cursor: end < wanted.length ? String(end) : null, summary: { total: all.length, withheld_count: 0, other_versions: state.others } })
    }
    if (path === '/reader/annotations' && method === 'POST') {
      const { anchor, annotation_type, color = 'yellow', label = null } = ReaderFileAnnotationCreateSchema.parse(body), id = `mark-${++made}`
      const { sort_offset, sort_top } = pdfOrder(anchor.parts[0])
      notes.set(id, { id, revision: 0, annotation_type, color, label, parts: anchor.parts.map(({ page_index, page_label, rects }) => ({ page_index, page_label, rects })), order: [sort_offset, sort_top],
        quote: anchor.quote ? pdfDisplayQuote(anchor.quote.exact) : '', quote_truncated: false, shared: false, is_mine: true, origin: 'person', author: { user_id: me, display_name: 'Reader' }, created_at: now, updated_at: now, anchor })
      return done('annotation', id)
    }
    const [, mark, part] = /^\/reader\/annotations\/([^/]+)(?:\/(comments|threads))?$/.exec(path) ?? []
    if (mark) {
      const note = notes.get(mark)
      if (!note || (note.removed && method !== 'PATCH')) return refuse(404, 'not_found')
      if (part === 'threads') return ok({ items: threads.get(mark) ?? [] })
      if (part === 'comments') return done('comment', state.comment(mark, body.body, me).id, { annotation_id: mark })
      if (method === 'DELETE') { note.removed = true; note.revision++; return done('annotation', mark) }
      if (body.expected_revision !== note.revision) return refuse(409, 'annotation_changed')
      if (body.color) note.color = body.color
      if (body.status === 'active') note.removed = false
      note.revision++
      return done('annotation', mark)
    }
    if (path === `/reader/documents/file_version/${version}/note`) {
      if (method === 'POST') { state.note = { id: 'note-1', space_id: 'space-own', status: 'active' }; return done('document_note', 'note-1', { annotation_id: null }) }
      return ok({ note: state.note })
    }
    const thread = /^\/reader\/comment-threads\/thread-(.+)$/.exec(path)?.[1]
    if (thread) { threads.get(thread)[0].status = body.status; return done('thread', `thread-${thread}`, { annotation_id: thread }) }
    const access = /^\/content-access\/reader_annotation\/([^/]+)(\/demotion-disclosures\/.+)?$/.exec(path)
    if (access?.[2]) return ok({ confirmation_id: 'confirm-1', expires_at: now, resource_type: 'reader_annotation', resource_id: access[1], target_visibility: 'private', exposure: { readers: [{ user_id: 'user-o', display_name: 'Omar', access_count: 2, last_accessed_at: now, link: '/x' }], consuming_runs: [], shared_derived_outputs: [] } })
    if (access) return ok({ resource_type: 'reader_annotation', resource_id: access[1], space_id: spaceId, owner_user_id: me, visibility: live(access[1]).shared ? 'space_shared' : 'private', access_level: 'full', project_folder_id: null, project_id: 'p1', grants: [] })
    if (path === '/actions/content.demotion.disclose') return ok({ status: 'succeeded', data: { resource_type: body.resource_type, resource_id: body.resource_id, confirmation_id: 'confirm-1' } })
    if (path === '/actions/content.access.update') {
      asked.push(`access ${body.visibility} ${body.project_id} ${body.demotion_confirmation_id ?? ''}`.trim())
      const note = notes.get(body.resource_id); note.shared = body.visibility === 'space_shared'
      return ok({ status: 'succeeded', data: { resource_type: body.resource_type, resource_id: body.resource_id } })
    }
    const [, question, act] = /^\/reader\/questions(?:\/(preview|[^/]+)(?:\/(forget|save))?)?$/.exec(path) ?? []
    if (path === '/reader/questions/preview') {
      const { anchor, responder } = ReaderQuestionPreviewSchema.parse(body), model = responder?.model ?? state.model, takes = model === 'deep', about = anchor?.target ?? 'document'
      if (state.withheld) return refuse(409, 'reader_model_withheld')
      const pages = (anchor ? anchor.parts : paper.pages.map((_, page_index) => ({ page_index }))).map(({ page_index }) => ({ page_index, label: String(page_index + 1) }))
      return ok(ReaderQuestionPreviewResultSchema.parse({ title: 'Tide pools: a synthetic study', pages, passage: about === 'text' ? anchor.quote.exact : about === 'area' ? 'words that lie in the area' : null, before: about === 'text' ? 'What stands before it. ' : '', after: about === 'text' ? ' What stands after it.' : '',
        characters: about === 'document' ? 41_250 : 0, image: about !== 'area' ? 'none' : takes ? 'sent' : 'not_taken', responder: { runtime_profile_id: 'p1', name: 'OpenCode', model, model_name: takes ? 'Deep Two' : 'Fast One', takes_images: takes },
        responders: [{ runtime_profile_id: 'p1', name: 'OpenCode', takes_images: false, models: [{ id: 'fast', name: 'Fast One' }, { id: 'deep', name: 'Deep Two' }] }], answer_space_id: 'space-own' }))
    }
    if (path === '/conversation-inputs/media') { state.picture = request.postDataBuffer(); return { status: 201, json: { media_id: 'picture-1', filename: 'area.png', media_type: 'image/png', byte_size: state.picture.length, sha256: 'a'.repeat(64), expires_at: now } } }
    if (path === '/reader/questions') {
      const input = READER_QUESTION_OPERATION_SCHEMAS['reader.question.ask'].input.parse(body)
      state.sent.push(input)
      return ok({ status: 'succeeded', data: { question_id: `question-${state.sent.length}`, version_id: version, answer_space_id: 'space-own' } })
    }
    if (/^\/runs\/question-\d+\/turn/.test(path)) {
      assert.equal(request.headers()['x-rainver-space-id'], 'space-own')
      const turn = { schema_version: 'run_turn.v1', run_id: path.split('/')[2], state: state.answering ? 'working' : 'done', blocked_on: null, result_version: 1, cursor: '1', parts: [{ type: 'text', index: 0, text: state.answering ?? state.answered, streamed: Boolean(state.answering) }] }
      return path.endsWith('/stream') ? { contentType: 'text/event-stream', body: `event: turn.snapshot\ndata: ${JSON.stringify({ type: 'turn.snapshot', turn })}\n\n` } : ok({ ...turn, held: '1', parts_from: 0 })
    }
    if (question && act === 'forget') { state.forgotten.push(question); return ok({ status: 'succeeded', data: { question_id: question, version_id: version, answer_space_id: 'space-own' } }) }
    if (question && act === 'save') {
      const input = READER_QUESTION_OPERATION_SCHEMAS['reader.answer.save'].input.parse({ question_id: question, ...body }), saved = { question_id: question, version_id: version, annotation_id: null, note: null }
      state.saved.push(input)
      if (input.as === 'note') return ok({ status: 'succeeded', data: { ...saved, note: { id: 'note-1', space_id: 'space-own' } } })
      const id = state.add(), note = notes.get(id), { sort_offset, sort_top } = pdfOrder(input.anchor.parts[0])
      Object.assign(note, { anchor: input.anchor, annotation_type: input.anchor.target === 'area' ? 'area' : 'highlight', color: 'yellow', parts: input.anchor.parts.map(({ page_index, page_label, rects }) => ({ page_index, page_label, rects })), order: [sort_offset, sort_top], quote: input.anchor.quote ? pdfDisplayQuote(input.anchor.quote.exact) : '', shared: false, is_mine: true, author: { user_id: me, display_name: 'Reader' } })
      state.comment(id, input.text, me).comments[0].origin = 'agent'
      return ok({ status: 'succeeded', data: { ...saved, annotation_id: id } })
    }
    if (question) return ok(state.answering ? { question_id: question, status: 'working', text: null, citations: [], error_code: null } : { question_id: question, status: 'answered', text: state.answered, citations: [], error_code: null })
    if (path === `/spaces/${spaceId}/members`) return ok([{ user_id: 'user-o', display_name: 'Omar', email: 'o@example.test', avatar_url: null, role: 'member', joined_at: now }])
    return null
  }
  return state
}

const HOSTS = { library: '/library/items/paper', artifact: '/artifacts/project-pdf?project_id=p1' }
async function reader({ kept = keeper(), host = 'library', theme = 'light', locale = 'en', to = '', width = 1360, height = 900, touch = false, file = bytes, sent = () => {} } = {}) {
  // Firefox has no phone of its own.
  const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: 'block', hasTouch: touch, isMobile: touch && engine !== 'firefox' }), page = await context.newPage()
  page.setDefaultTimeout(15_000)
  await page.addInitScript(({ theme, locale }) => { if (!localStorage.getItem('rainver:locale')) { localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme) } }, { theme, locale })
  await page.route('**/api/v1/**', route => {
    const url = new URL(route.request().url()), path = url.pathname.replace('/api/v1', ''), json = data => route.fulfill({ json: data })
    const answer = kept.answer(route.request(), path, url.search)
    if (answer) return route.fulfill(answer)
    if (path === '/me') return json({ id: me, name: 'Reader', email: 'p@example.test', default_space_id: spaceId, instance_role: 'member' })
    if (path === '/me/spaces') return json([{ id: spaceId, name: 'PDF Space', type: 'team', role: 'member' }])
    if (path === '/me/plugins/effective') return json({ spaces: [] })
    if (/\/content$/.test(path)) return kept.gone ? route.fulfill({ status: 404, json: { detail: 'Not found' } }) : serveBytes(route, file, { etag: `"${version}"`, sent })
    if (/\/original$/.test(path)) return kept.gone ? route.fulfill({ status: 404, json: { detail: 'Not found' } }) : json({ original: { snapshot_id: 'v2', title: 'paper', captured_at: now, is_current: true, file_version_id: version }, text: 'none', text_snapshot_id: null, other_text: false, fetch: 'idle' })
    if (path === '/artifacts/project-pdf') return json({ id: 'project-pdf', space_id: spaceId, run_id: null, proposal_id: null, artifact_type: 'project_document', surface_role: 'user_output', title: 'Synthetic proposal.pdf', mime_type: 'application/pdf', exportable: true, preview: false,
      storage_ref: null, storage_path: 'documents/a.pdf', file_version_id: version, has_file: true, has_inline_content: false, visibility: 'space_shared', project_id: 'p1', created_at: now, updated_at: now })
    if (/^\/reader\/documents\/source_item\/\w+$/.test(path)) return json({ document_type: 'source_item', document_id: 'paper', space_id: spaceId, project_id: null, title: 'Tide pools: a synthetic study', plain_text: '', normalized_text: '', content_hash: 'c', structure_hash: 's', content_format: 'tiptap_json', content_schema_version: 1,
      content_json: { type: 'doc', content: [] }, source_item_id: 'paper', artifact_id: null, source_snapshot_id: null, raw_artifact_id: 'raw', extracted_artifact_id: null, source_uri: 'https://example.test/paper.pdf', content_state: 'snapshot_saved', retention_policy: null, can_annotate: true, image_policy: 'none' })
    if (/\/annotations$|\/versions$/.test(path)) return json({ items: [], next_offset: null })
    return route.fulfill({ status: 404, json: { detail: 'Unavailable in this fixture' } })
  })
  const address = `${HOSTS[host]}${to ? `${HOSTS[host].includes('?') ? '&' : '?'}${to}` : ''}`
  await page.goto(`${baseUrl}/spaces/${spaceId}${address}`)
  const at = {
    page, kept, context, panel: page.getByRole('complementary', { name: 'Reader inspector' }), toolbar: page.getByRole('toolbar', { name: 'Annotate selection' }), note: page.getByPlaceholder('Add a comment…'),
    close: () => context.close(), shot: name => shots && page.screenshot({ path: join(shots, `${engine}-reader-${name}.png`) }),
    drawn: (n = 1) => page.locator(`.rainver-pdf .page[data-page-number="${n}"] .endOfContent`).waitFor({ state: 'attached' }),
    pageShown: () => page.getByRole('textbox', { name: 'Go to page' }).inputValue(),
  }
  return at
}
/** Points of a page in the window. */
async function points(page, number) {
  const box = await page.locator(`.rainver-pdf .page[data-page-number="${number}"]`).boundingBox(), scale = box.width / 612
  return (x, y) => [Math.round(box.x + x * scale), Math.round(box.y + (792 - y) * scale)]
}
/** Selects from line to line of the first column, as a hand does. */
async function select({ page, toolbar }, number, from, to) {
  const at = await points(page, number), [first, last] = [paper.pages[number - 1].lines[from], paper.pages[number - 1].lines[to]]
  await page.mouse.move(...at(first.x + 6, first.y + 3)); await page.mouse.down()
  await page.mouse.move(...at(last.to - 6, last.y + 3), { steps: 8 }); await page.mouse.up()
  await toolbar.waitFor()
}
const mark = (page, id) => page.locator(`.rainver-pdf-marks path${id ? `[data-annotation="${id}"]` : ''}`)
const near = (box, [x, y], most = 14) => assert.ok(Math.abs(box.x - x) < most && Math.abs(box.y - y) < most, `${JSON.stringify(box)} is not at ${x}, ${y}`)

for (const host of ['library', 'artifact']) for (const theme of ['light', 'dark']) test(`a person highlights, comments, reloads and jumps back: ${host} page, ${theme} theme`, async () => {
  const at = await reader({ host, theme }), { page, kept, panel, toolbar, note } = at
  try {
    await at.drawn()
    const spot = await points(page, 1), low = paper.pages[0].lines[4], [x, y] = spot(low.x + 20, low.y + 8), words = () => page.screenshot({ clip: { x, y, width: 200, height: 10 } })
    const unselected = await words()
    await select(at, 1, 2, 4)
    assert.notDeepEqual(await words(), unselected)
    await at.shot(`${host}-${theme}-selection`)
    await toolbar.getByRole('button', { name: 'Highlight in green' }).click()
    await mark(page).waitFor()
    assert.equal(await mark(page).getAttribute('data-color'), 'green')
    await toolbar.waitFor({ state: 'hidden' })
    assert.equal(await page.evaluate(() => String(getSelection())), '')
    await select(at, 1, 10, 11)
    await toolbar.getByRole('button', { name: 'Comment' }).click()
    await note.waitFor()
    await page.waitForFunction(() => document.activeElement?.tagName === 'TEXTAREA')
    await page.keyboard.type('Compare with the second survey')
    await panel.getByRole('button', { name: 'Comment', exact: true }).last().click()
    await panel.getByText('Compare with the second survey').first().waitFor()
    await page.waitForFunction(() => document.querySelector('textarea[placeholder="Add a comment…"]').value === '')
    assert.equal(await panel.getByText('You', { exact: true }).count(), 1)
    await at.shot(`${host}-${theme}-comment`)

    // Away from there, and long enough for the place to be saved.
    await page.getByRole('textbox', { name: 'Go to page' }).fill('3'); await page.keyboard.press('Enter')
    await at.drawn(3)
    await page.waitForFunction(() => document.querySelector('[aria-label="Go to page"]').value === '3')
    for (let waited = 0; kept.place?.page_index !== 2 && waited < 40; waited++) await page.waitForTimeout(100)
    assert.equal(kept.place?.page_index, 2)
    await page.reload()
    await at.drawn(3)
    await page.waitForFunction(() => document.querySelector('[aria-label="Go to page"]').value === '3')

    if (!await panel.isVisible()) await page.getByRole('button', { name: 'Show inspector' }).click()
    const entries = panel.getByRole('region', { name: 'Annotation notebook' }).getByRole('button').filter({ hasText: 'Page 1' })
    await entries.nth(1).waitFor()
    assert.equal(await entries.count(), 2)
    await entries.nth(1).click()
    await page.waitForFunction(() => document.querySelector('[aria-label="Go to page"]').value === '1')
    await panel.getByText('Compare with the second survey').first().waitFor()
    const chosen = page.locator('.rainver-pdf-marks path[data-selected]')
    await chosen.waitFor()
    // Where the words are, in the window.
    const view = await page.getByRole('region', { name: 'PDF pages' }).boundingBox()
    await page.waitForFunction(({ top, bottom }) => { const { y } = document.querySelector('.rainver-pdf-marks path[data-selected]').getBoundingClientRect(); return y >= top && y < bottom }, { top: view.y, bottom: view.y + view.height })
    const place = await points(page, 1), line = paper.pages[0].lines[10]
    near(await chosen.boundingBox(), place(line.x, line.y + 9))
    await at.shot(`${host}-${theme}-return`)
    assert.equal(await mark(page).count(), 2)
  } finally { await at.close() }
})

test('a link opens at its annotation without losing the saved place, and says when it is gone', async () => {
  const kept = keeper(), id = kept.add({ page: 1, line: 12 })
  kept.comment(id, 'Where does this come from?')
  kept.place = { page_index: 2, x: 0, y: 792, progress: 0.2 }
  const at = await reader({ kept, to: `annotation=${id}` }), { page, panel } = at
  try {
    await page.locator('.rainver-pdf-marks path[data-selected]').waitFor()
    assert.equal(await at.pageShown(), '2')
    // Somebody else's: read, answered and linked, but not changed.
    await panel.getByText('Where does this come from?').waitFor()
    await panel.getByText('Omar', { exact: true }).first().waitFor()
    assert.deepEqual(await Promise.all(['Remove annotation', 'Make private', 'Share with the Project', 'Save as evidence'].map(name => panel.getByRole('button', { name }).count())), [0, 0, 0, 0])
    await panel.getByRole('button', { name: 'Copy link to this annotation' }).waitFor()
    await page.waitForTimeout(2000)
    assert.equal(kept.place.page_index, 2)
    await page.goto(`${baseUrl}/spaces/${spaceId}${HOSTS.library}?annotation=mark-9`)
    await page.getByText('That annotation was removed, or is not shared with you.').waitFor()
    await page.waitForFunction(() => document.querySelector('[aria-label="Go to page"]').value === '3')
  } finally { await at.close() }
})

test('a person shares an annotation, takes it back, changes its colour and undoes its removal', async () => {
  const at = await reader({ host: 'artifact' }), { page, kept, panel, toolbar } = at
  try {
    await at.drawn(); await select(at, 1, 5, 5)
    await page.keyboard.press('h')
    await mark(page).waitFor(); await toolbar.waitFor({ state: 'hidden' })
    const place = await points(page, 1), line = paper.pages[0].lines[5]
    await page.mouse.click(...place(line.x + 40, line.y + 3))
    await panel.getByRole('button', { name: 'Share with the Project' }).click()
    await panel.getByText('Everyone who can read this PDF in the Project sees this annotation and its comments.').waitFor()
    await panel.getByRole('button', { name: 'Make private' }).click()
    const dialog = page.getByRole('dialog', { name: 'Make this annotation private?' })
    await dialog.getByText('Already read by: Omar.').waitFor()
    await at.shot('make-private')
    await dialog.getByRole('button', { name: 'Make private' }).click()
    await panel.getByRole('button', { name: 'Share with the Project' }).waitFor()
    assert.deepEqual(kept.asked.filter(each => each.startsWith('access')), ['access space_shared p1', 'access private p1 confirm-1'])
    await panel.getByRole('button', { name: 'red', exact: true }).click()
    await page.locator('.rainver-pdf-marks path[data-color="red"]').waitFor()
    // Changed elsewhere meanwhile: shown as it is now, and said.
    const [note] = kept.notes.values(); note.color = 'blue'; note.revision++
    await panel.getByRole('button', { name: 'purple', exact: true }).click()
    await page.getByText('This annotation was changed elsewhere.').waitFor()
    await page.locator('.rainver-pdf-marks path[data-color="blue"]').waitFor()
    await panel.getByRole('button', { name: 'Remove annotation' }).click()
    await mark(page).waitFor({ state: 'detached' })
    await page.getByRole('button', { name: 'Undo' }).click()
    await mark(page).waitFor()
    assert.equal(kept.notes.size, 1)
  } finally { await at.close() }
})

for (const gone of [false, true]) test(`a refusal of the version ends every tool ${gone ? 'and closes a PDF that may no longer be read' : 'and leaves the pages to who may still read them'}`, async () => {
  const kept = keeper()
  kept.add({ line: 3 })
  const at = await reader({ kept }), { page } = at
  try {
    await mark(page).waitFor(); await at.drawn()
    kept.denied = true; kept.gone = gone
    await select(at, 1, 8, 8)
    await at.toolbar.getByRole('button', { name: 'Highlight in yellow' }).click()
    await page.getByText(gone ? 'You cannot open this PDF' : 'Annotations are not available to you here.').first().waitFor()
    assert.equal(await mark(page).count(), 0)
    assert.equal(await page.getByRole('button', { name: /inspector/ }).count(), 0)
    assert.equal(await page.locator('.rainver-pdf .page').count() > 0, !gone)
  } finally { await at.close() }
})

const openPanel = async ({ page, panel }) => { if (!await panel.isVisible()) await page.getByRole('button', { name: 'Show inspector' }).click(); await panel.waitFor() }
const onlyNote = kept => { const live = [...kept.notes.values()].filter(note => !note.removed); assert.equal(live.length, 1); return live[0] }
const madeNote = async (kept, count = 1) => { for (let waited = 0; kept.notes.size < count && waited < 60; waited++) await new Promise(done => setTimeout(done, 50)); return [...kept.notes.values()].at(-1) }
const nearRect = (rect, expected, most) => assert.ok(rect.every((value, index) => Math.abs(value - expected[index]) <= most), `${rect} is not ${expected}`)
const focus = page => page.evaluate(() => document.documentElement.dataset.readerFocus ?? null)

/** Shell's floating buttons stand beside what the open panel shows, or under the panel: never over its words. */
const clearOfLaunchers = async page => assert.deepEqual(await page.evaluate(() => {
  const panel = document.querySelector('.reader-inspector'), body = panel.querySelector('.reader-inspector-body').getBoundingClientRect(), all = [...document.querySelectorAll('[data-floating-launcher]')]
  if (all.length !== 2) return `${all.length} floating buttons`
  return all.filter(button => {
    const { left, right, top, bottom } = button.getBoundingClientRect()
    if (left >= body.right || right <= body.left || top >= body.bottom || bottom <= body.top) return false
    // A notice may lie over both for a moment.
    const above = (x, y) => document.elementsFromPoint(x, y).find(element => panel.contains(element) || button.contains(element))
    return [[left + 2, (top + bottom) / 2], [(left + right) / 2, top + 2], [(left + right) / 2, (top + bottom) / 2], [right - 2, (top + bottom) / 2], [(left + right) / 2, bottom - 2]].some(([x, y]) => !panel.contains(above(x, y)))
  }).length
}), 0)

for (const host of ['library', 'artifact']) for (const theme of ['light', 'dark']) test(`a person marks an area, bookmarks, writes a note and reads undisturbed: ${host} page, ${theme} theme`, async () => {
  const kept = keeper()
  kept.others = [{ version_id: 'version-0', ordinal: 2, open_path: '/artifacts/project-pdf?version=version-0', count: 3 }, { version_id: 'version-9', ordinal: 4, open_path: '/artifacts/project-pdf?version=version-9', count: 7 }]
  const at = await reader({ kept, host, theme }), { page, panel } = at
  try {
    await at.drawn()
    assert.equal(await focus(page), null)
    const spot = await points(page, 1), tool = page.getByRole('button', { name: 'Mark an area' })
    await tool.click(); await page.getByRole('button', { name: 'Stop marking an area' }).waitFor()
    await page.mouse.move(...spot(330, 650)); await page.mouse.down(); await page.mouse.move(...spot(500, 560), { steps: 5 })
    await page.locator('.rainver-pdf-area').waitFor(); await at.shot(`${host}-${theme}-area-drawing`)
    await page.mouse.up()
    await mark(page).waitFor()
    const [figure] = kept.notes.values()
    assert.equal(figure.annotation_type, 'area'); nearRect(figure.parts[0].rects[0], [330, 560, 500, 650], 1.5)
    // Beside the text of its own column.
    assert.equal(figure.anchor.parts[0].near_offset > 1000, true)
    assert.equal(await page.evaluate(() => String(getSelection())), '')
    await tool.waitFor()
    await page.getByRole('button', { name: 'Bookmark this page' }).click()
    await page.getByRole('button', { name: 'Remove the bookmark of this page' }).waitFor()
    await openPanel(at)
    const notebook = panel.getByRole('region', { name: 'Annotation notebook' })
    await notebook.getByRole('button', { name: /^bookmark.*Page 1/ }).waitFor()
    await notebook.getByRole('button', { name: '3 annotations on earlier versions' }).click()
    assert.match(await notebook.getByRole('link', { name: /Version 2/ }).getAttribute('href'), /version=version-0/)
    assert.equal(await notebook.getByRole('link').count(), 1)
    await notebook.getByRole('button', { name: /^area.*Page 1/ }).click()
    await page.locator('.rainver-pdf-marks path[data-area][data-selected]').waitFor()
    await at.shot(`${host}-${theme}-area-panel`)
    await panel.getByRole('button', { name: 'Document note' }).click()
    await page.getByRole('button', { name: 'Create private document note' }).click()
    await page.getByRole('link', { name: 'Open in Notes' }).waitFor()
    await page.keyboard.press('Escape')

    await page.getByRole('button', { name: 'Focus mode' }).click()
    assert.equal(await focus(page), 'true')
    assert.equal(await panel.isVisible(), false)
    assert.equal(await page.locator('[data-reader-frame], [data-shell-chrome]').evaluateAll(all => all.some(element => element.getClientRects().length > 0 || [...element.children].some(child => child.getClientRects().length > 0))), false)
    await at.shot(`${host}-${theme}-focus`)
    // First what is selected, then the mode.
    await page.keyboard.press('Escape'); assert.equal(await focus(page), 'true')
    await page.keyboard.press('Escape'); assert.equal(await focus(page), null)
    await panel.waitFor()

    await page.reload(); await mark(page).waitFor()
    await page.getByRole('button', { name: 'Remove the bookmark of this page' }).click()
    await page.getByRole('button', { name: 'Bookmark this page' }).waitFor()
    assert.equal(onlyNote(kept).annotation_type, 'area')
  } finally { await at.close() }
})

test('an area is marked with the keyboard alone, ended with Escape, and opens no link', async () => {
  const at = await reader({ to: 'page=4' }), { page, kept } = at
  try {
    await at.drawn(4)
    await page.keyboard.press('a'); await page.getByText('Draw a box on a page').waitFor()
    await page.keyboard.press('Enter'); await page.locator('.rainver-pdf-area').waitFor()
    await page.keyboard.press('Escape'); await page.locator('.rainver-pdf-area').waitFor({ state: 'detached' })
    assert.equal(kept.notes.size, 0)
    const save = async (...keys) => {
      const before = kept.notes.size
      await page.keyboard.press('a'); await page.getByText('Draw a box on a page').waitFor(); await page.keyboard.press('Enter'); await page.locator('.rainver-pdf-area').waitFor()
      for (const key of keys) await page.keyboard.press(key)
      if (keys.length) await at.shot('area-keyboard')
      await page.keyboard.press('Enter')
      return (await madeNote(kept, before + 1)).parts[0].rects[0]
    }
    const [x1, y1, x2, y2] = await save()
    assert.ok(x2 - x1 > 200 && y2 - y1 > 50)
    await page.locator('.rainver-pdf-area').waitFor({ state: 'detached' })
    nearRect(await save('ArrowRight', 'ArrowRight', 'ArrowDown', 'Shift+ArrowRight', 'Shift+ArrowUp'), [x1 + 10, y1, x2 + 15, y2 - 5], 0.01)
    // Two corners, the second on a link of the page.
    const { words, y } = paper.pages[3].lines[5], spot = await points(page, 4), opened = []
    page.context().on('page', page => opened.push(page))
    await page.keyboard.press('a'); await page.getByText('Draw a box on a page').waitFor()
    await page.mouse.click(...spot(60, y + 60)); await page.locator('.rainver-pdf-area[data-corner]').waitFor()
    await page.mouse.click(...spot(words[2].from + 3, y + 3))
    nearRect((await madeNote(kept, 3)).parts[0].rects[0], [60, y + 3, words[2].from + 3, y + 60], 1.5)
    await page.waitForTimeout(400); assert.deepEqual(opened, [])
  } finally { await at.close() }
})

test('a page without text says so, and keeps areas, bookmarks and the note', async () => {
  const at = await reader({ file: pdfWith([{ lines: [], extra: '' }, { lines: paper.pages[0].lines }]) }), { page, kept, panel } = at
  try {
    await page.locator('.rainver-pdf .page[data-page-number="1"] canvas').waitFor()
    await page.keyboard.press('h')
    await page.getByText('This page has no text to highlight.').waitFor()
    await openPanel(at)
    await panel.getByText('This page has no text to highlight.').waitFor(); await at.shot('scan')
    const spot = await points(page, 1)
    await page.keyboard.press('a'); await page.getByText('Draw a box on a page').waitFor()
    await page.mouse.move(...spot(100, 600)); await page.mouse.down(); await page.mouse.move(...spot(300, 500), { steps: 4 }); await page.mouse.up()
    assert.equal((await madeNote(kept)).anchor.parts[0].near_offset, null)
    await page.getByRole('textbox', { name: 'Go to page' }).fill('2'); await page.keyboard.press('Enter')
    await panel.getByText('This page has no text to highlight.').waitFor({ state: 'detached' })
  } finally { await at.close() }
})

/** A finger, in the one browser that lets a test move one. */
async function finger(page) {
  const session = await page.context().newCDPSession(page), send = (type, points = []) => session.send('Input.dispatchTouchEvent', { type, touchPoints: points })
  return {
    async swipe([ax, ay], [bx, by], end = 'touchEnd') {
      await send('touchStart', [{ x: ax, y: ay }])
      for (let step = 1; step <= 8; step++) { await send('touchMove', [{ x: ax + (bx - ax) * step / 8, y: ay + (by - ay) * step / 8 }]); await page.waitForTimeout(16) }
      await send(end)
    },
    /** Two fingers around a point, which go apart or together and move along. */
    async pinch([x, y], from, to, [dx, dy] = [0, 0]) {
      const at = share => [1, -1].map((side, id) => ({ id, x: x + dx * share + side * (from + (to - from) * share) / 2, y: y + dy * share }))
      await send('touchStart', at(0).slice(0, 1)); await send('touchStart', at(0))
      for (let step = 1; step <= 10; step++) { await send('touchMove', at(step / 10)); await page.waitForTimeout(16) }
      await send('touchEnd')
    },
  }
}
const scrolled = page => page.getByRole('region', { name: 'PDF pages' }).evaluate(box => box.scrollTop)

for (const [width, host, theme, locale] of [[390, 'library', 'light', 'en'], [390, 'artifact', 'dark', 'zh-CN'], [320, 'library', 'dark', 'en'], [820, 'artifact', 'light', 'en']]) test(`every tool can be touched on a screen of ${width}px: ${host} page, ${theme}, ${locale}`, async () => {
  const kept = keeper(); kept.add({ line: 6 })
  const at = await reader({ kept, host, theme, locale, width, height: width < 800 ? 844 : 1180, touch: true }), { page } = at
  try {
    await mark(page).waitFor(); await at.drawn(); await at.shot(`touch-${width}-${host}-${theme}`)
    const small = selector => page.locator(selector).evaluateAll(all => all.filter(element => element.getClientRects().length).map(element => ({ name: element.getAttribute('aria-label') ?? element.textContent, ...(({ width, height }) => ({ width, height }))(element.getBoundingClientRect()) })).filter(({ width, height }) => width < 43.9 || height < 43.9))
    assert.deepEqual(await small('.reader-tools button'), [])
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    const bar = await page.locator('.rainver-pdf [role="toolbar"]').boundingBox(); assert.ok(bar.height <= (width < 390 ? 150 : 104), `the toolbar is ${bar.height}px high`)
    // By their icons: the names are in the language of the app.
    const tool = icon => page.locator('.reader-tools button', { has: page.locator(`.lucide-${icon}`) })
    const spot = await points(page, 1)
    await tool('square-dashed').tap()
    const cancel = page.locator('.reading-touch button', { hasText: locale === 'en' ? 'Cancel' : '取消' }); await cancel.waitFor()
    assert.deepEqual(await small('.reading-touch button'), [])
    // Nothing lies over it: it ends the tool, which is then taken again.
    await cancel.tap(); await cancel.waitFor({ state: 'detached' }); await tool('square-dashed').tap(); await cancel.waitFor()
    await page.touchscreen.tap(...spot(80, 700)); await page.locator('.rainver-pdf-area[data-corner]').waitFor(); await at.shot(`touch-${width}-${host}-${theme}-corner`)
    await page.touchscreen.tap(...spot(280, 560))
    nearRect((await madeNote(kept, 2)).parts[0].rects[0], [80, 560, 280, 700], 3)
    await cancel.waitFor({ state: 'detached' })
    await tool('bookmark').tap(); await page.locator('.reader-tools button[aria-pressed="true"] .lucide-bookmark').waitFor()
    await tool('panel-right').tap()
    const panel = page.locator('.reader-inspector'); await panel.waitFor(); await at.shot(`touch-${width}-${host}-${theme}-panel`); await clearOfLaunchers(page)
    await panel.locator('button', { has: page.locator('.lucide-square-dashed') }).last().tap()
    await panel.locator('.annotation-swatch').first().waitFor()
    assert.deepEqual(await small('.reader-inspector button'), [])
    await at.shot(`touch-${width}-${host}-${theme}-selected`)
    await panel.locator('button', { has: page.locator('.lucide-x') }).first().tap()
    // A long press cannot be made here; what it leaves is a selection of the browser.
    await page.locator('.rainver-pdf .page[data-page-number="1"] .textLayer span:not(.markedContent)').nth(12).evaluate(span => getSelection().selectAllChildren(span))
    const toolbar = page.locator('.reader-selection-toolbar-docked'); await toolbar.waitFor(); await at.shot(`touch-${width}-${host}-${theme}-toolbar`)
    assert.deepEqual(await small('.reader-selection-toolbar button'), [])
    const bounds = await toolbar.boundingBox(); assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width, JSON.stringify(bounds))
    await toolbar.locator('button', { has: page.locator('.annotation-swatch[data-color="green"]') }).tap()
    await page.locator('.rainver-pdf-marks path[data-color="green"]').waitFor()
  } finally { await at.close() }
})

test('a swipe over a mark scrolls, and over the pages while an area is awaited it draws instead', { skip: engine !== 'chromium' && 'only Chromium moves a finger for a test' }, async () => {
  const kept = keeper(); kept.add({ line: 20 })
  const at = await reader({ kept, width: 390, height: 844, touch: true }), { page } = at
  try {
    await mark(page).waitFor(); await at.drawn()
    const { swipe } = await finger(page), line = paper.pages[0].lines[20]
    let spot = await points(page, 1); const [x, y] = spot(line.x + 60, line.y + 3)
    await swipe([x, y], [x, y - 150])
    await page.waitForFunction(() => document.querySelector('[aria-label="PDF pages"]').scrollTop > 60)
    assert.equal(await page.locator('.reader-inspector').count(), 0)
    assert.equal(await page.evaluate(() => String(getSelection())), '')
    // The pages glide on for a moment.
    let before = -1; for (let now = await scrolled(page); now !== before; now = await scrolled(page)) { before = now; await page.waitForTimeout(200) }
    spot = await points(page, 1)
    const { y: top } = await page.getByRole('region', { name: 'PDF pages' }).boundingBox(), high = Math.floor(792 - (top + 40 - spot(0, 792)[1]) / (spot(0, 0)[1] - spot(0, 792)[1]) * 792), low = high - 200
    await page.getByRole('button', { name: 'Mark an area' }).tap(); await page.getByText('with your finger').waitFor()
    const [from, to] = [spot(80, high), spot(280, low)]
    // Taken over by the system in the middle, it saves nothing and the person can draw again.
    await swipe(from, to, 'touchCancel'); await page.locator('.rainver-pdf-area').waitFor({ state: 'detached' })
    assert.equal(kept.notes.size, 1)
    await swipe(from, to)
    nearRect((await madeNote(kept, 2)).parts[0].rects[0], [80, low, 280, high], 3)
    assert.equal(await scrolled(page), before)
    await page.getByText('with your finger').waitFor({ state: 'detached' })
    await swipe(to, [to[0], to[1] - 150]); await page.waitForFunction(before => document.querySelector('[aria-label="PDF pages"]').scrollTop > before + 60, before)
  } finally { await at.close() }
})

/** How wide page 1 is in the window, and the zoom of the app around it. */
const sizes = page => page.evaluate(() => ({ page: document.querySelector('.rainver-pdf .page').getBoundingClientRect().width, app: visualViewport.scale }))
/** Where a point of a page lies once its zoom has been drawn. */
async function drawnAt(page, number, x, y) {
  await page.waitForTimeout(600)
  await page.waitForFunction(n => { const canvas = document.querySelector(`.rainver-pdf .page[data-page-number="${n}"] canvas`); return canvas && Math.abs(canvas.getBoundingClientRect().width - canvas.closest('.page').getBoundingClientRect().width) < 2 }, number)
  return (await points(page, number))(x, y)
}
const beside = ([ax, ay], [bx, by], most) => assert.ok(Math.hypot(ax - bx, ay - by) <= most, `${ax}, ${ay} is not at ${bx}, ${by}`)

test('a wheel with Ctrl zooms the pages under the pointer and leaves the app as it is', async () => {
  const kept = keeper(); kept.add({ line: 20 })
  const at = await reader({ kept }), { page } = at
  try {
    await mark(page).waitFor(); await at.drawn()
    await page.evaluate(() => { window.browserZooms = 0; addEventListener('wheel', event => { if (event.ctrlKey && !event.defaultPrevented) window.browserZooms++ }) })
    const line = paper.pages[0].lines[20], [x, y] = [line.x + 60, line.y + 3], turn = async (notches, by) => { await page.keyboard.down('Control'); for (let n = 0; n < notches; n++) await page.mouse.wheel(0, by); await page.keyboard.up('Control') }
    const first = await sizes(page)
    await page.mouse.move(...(await points(page, 1))(x, y)); await turn(3, -100)
    // The page is wider than its window from here on, so nothing keeps a point from staying.
    const pointer = await drawnAt(page, 1, x, y), larger = await sizes(page); await page.mouse.move(...pointer)
    assert.ok(Math.abs(larger.page / first.page - 1.35) < 0.02, `three notches: ${larger.page / first.page}`)
    await turn(4, -100); beside(await drawnAt(page, 1, x, y), pointer, 10)
    assert.ok(Math.abs((await sizes(page)).page / first.page - 2.01) < 0.03)
    // The mark is on its words still.
    near(await mark(page).boundingBox(), (await points(page, 1))(line.x, line.y + 9)); await at.shot('wheel-zoomed')
    // Without the key it scrolls, and over the controls and the panel the pages are zoomed as well.
    const before = await scrolled(page); await page.mouse.wheel(0, 200); await page.waitForFunction(before => document.querySelector('[aria-label="PDF pages"]').scrollTop > before + 100, before)
    await page.getByRole('button', { name: 'Fit width' }).hover(); await turn(7, 100); await page.waitForTimeout(600)
    assert.ok(Math.abs((await sizes(page)).page / first.page - 1) < 0.02)
    await page.getByRole('button', { name: 'Show inspector' }).click(); await at.panel.hover(); await turn(2, -100); await page.waitForTimeout(600)
    assert.ok(Math.abs((await sizes(page)).page / first.page - 1.22) < 0.02)
    assert.equal(await page.evaluate(() => window.browserZooms), 0)
  } finally { await at.close() }
})

test('two fingers zoom and move the pages, not the app', { skip: engine !== 'chromium' && 'only Chromium moves a finger for a test' }, async () => {
  const kept = keeper(); kept.add({ line: 20 })
  const at = await reader({ kept, width: 390, height: 844, touch: true }), { page } = at
  try {
    await mark(page).waitFor(); await at.drawn()
    const { pinch, swipe } = await finger(page), line = paper.pages[0].lines[20], [x, y] = [line.x + 60, line.y + 3], first = await sizes(page)
    await pinch((await points(page, 1))(x, y), 80, 200)
    const from = await drawnAt(page, 1, x, y), larger = await sizes(page); await at.shot('pinch-zoomed')
    assert.equal(larger.app, 1)
    // Fingers that have moved apart by less than 35 pixels may still mean to scroll.
    assert.ok(Math.abs(larger.page / first.page - 200 / 116) < 0.1, `the page became ${larger.page / first.page} times as wide`)
    await pinch(from, 120, 160, [-30, -60]); beside(await drawnAt(page, 1, x, y), [from[0] - 30, from[1] - 60], 16)
    // One finger scrolls, to the side too.
    const left = () => page.getByRole('region', { name: 'PDF pages' }).evaluate(box => box.scrollLeft), before = await left()
    await swipe([300, 500], [180, 500]); await page.waitForFunction(before => document.querySelector('[aria-label="PDF pages"]').scrollLeft > before + 40, before)
    await pinch([195, 500], 240, 60); await page.waitForTimeout(600)
    const smaller = await sizes(page); assert.ok(smaller.page < larger.page * 0.7); assert.equal(smaller.app, 1)
    assert.equal(kept.notes.size, 1); assert.equal(await page.locator('.reader-inspector').count(), 0)
  } finally { await at.close() }
})

test('a large file with thousands of annotations opens at its last page, is marked there, and is read in parts', async () => {
  const kept = keeper(), file = bigPdf({ pages: 600, megabytes: 60 }); let read = 0
  for (let n = 0; n < 3000; n++) kept.addAt(n % 600, 40 + n % 7 * 90)
  const started = performance.now(), at = await reader({ kept, file, to: 'page=600', sent: size => { read += size } }), { page, panel } = at
  try {
    await at.drawn(600); const shown = performance.now() - started
    await page.locator('.rainver-pdf .page[data-page-number="600"] .rainver-pdf-marks path').first().waitFor()
    await openPanel(at); await panel.getByText('3000 annotations').waitFor()
    if (process.env.PDF_FIGURES) console.log(`${engine}: last page of ${(file.length / 1048576).toFixed(0)} MB after ${Math.round(shown)} ms, all 3,000 annotations after ${Math.round(performance.now() - started)} ms, ${(read / 1048576).toFixed(1)} MB read`)
    assert.ok(read < file.length / 5, `${read} of ${file.length} bytes`)
    await page.keyboard.press('b'); assert.equal((await madeNote(kept, 3001)).parts[0].page_index, 599)
    const box = await page.locator('.rainver-pdf .page[data-page-number="600"]').boundingBox(), spot = (x, y) => [box.x + x * box.width / 595, box.y + (842 - y) * box.height / 842]
    await page.keyboard.press('a'); await page.getByText('Draw a box on a page').waitFor()
    const view = await page.getByRole('region', { name: 'PDF pages' }).boundingBox(), top = Math.max(box.y, view.y) + 40
    await page.mouse.move(spot(100, 0)[0], top); await page.mouse.down(); await page.mouse.move(spot(300, 0)[0], top + 120, { steps: 5 }); await page.mouse.up()
    const area = await madeNote(kept, 3002)
    assert.deepEqual([area.annotation_type, area.parts[0].page_index], ['area', 599])
    await page.locator('.rainver-pdf .page[data-page-number="600"] .rainver-pdf-marks path[data-area]').waitFor()
  } finally { await at.close() }
})

test('the page read in an earlier version is offered, not jumped to', async () => {
  const kept = keeper(); kept.earlier = { version_id: 'version-0', page_index: 2 }
  const at = await reader({ kept }), { page } = at
  try {
    await at.drawn(); await page.getByText('You read an earlier version of this file up to page 3.').waitFor(); await at.shot('earlier-place')
    assert.equal(await at.pageShown(), '1')
    await page.getByRole('button', { name: 'Go to page 3' }).click()
    await page.waitForFunction(() => document.querySelector('[aria-label="Go to page"]').value === '3')
    for (let waited = 0; kept.place?.page_index !== 2 && waited < 40; waited++) await page.waitForTimeout(100)
    assert.equal(kept.place?.page_index, 2)
  } finally { await at.close() }
})

const askPanel = page => page.getByRole('complementary', { name: 'Questions about this PDF' })
const eventually = async (page, what) => { for (let waited = 0; !what() && waited < 80; waited++) await page.waitForTimeout(50); assert.ok(what()) }

for (const theme of ['light', 'dark']) test(`a person asks about a passage, sees first what is sent, follows a cited page and saves the answer: ${theme} theme`, async () => {
  const kept = keeper(), at = await reader({ kept, theme }), { page, toolbar } = at, panel = askPanel(page)
  try {
    await at.drawn()
    await select(at, 1, 2, 4)
    await toolbar.getByRole('button', { name: 'Ask your Assistant about the selected text' }).click()
    const sent = panel.getByRole('group', { name: 'What is sent' })
    await sent.getByText('Tide pools: a synthetic study').waitFor()
    // Shown, framed on the page, and nothing asked yet.
    await page.locator('.rainver-pdf-marks path[data-annotation="question"]').waitFor()
    await sent.getByRole('button', { name: 'The text around it' }).click()
    await sent.getByText('What stands before it.').waitFor()
    assert.deepEqual(kept.sent, [])
    await at.shot(`${theme}-ask-preview`)
    kept.answering = 'The pools **keep** their spec'
    await panel.getByRole('button', { name: 'Translate' }).click()
    await panel.getByRole('button', { name: 'Send' }).click()
    await panel.getByText('Your Assistant is answering').waitFor()
    await panel.getByText('their spec').waitFor()
    await at.shot(`${theme}-ask-streaming`)
    kept.answering = undefined
    await panel.getByRole('button', { name: 'Save as annotation' }).waitFor()
    const passage = paper.pages[0].lines[2].words.map(word => word.text ?? '').join(' ')
    assert.equal(kept.sent[0].kind, 'translate'); assert.ok(kept.sent[0].anchor.quote.exact.includes(passage.split(' ')[1]))
    assert.equal(await panel.getByText('AI-generated').count(), 1)
    await eventually(page, () => kept.forgotten.length === 1)
    // A page that was sent is a way there; one that was not is no citation at all.
    assert.deepEqual(await panel.locator('.pdf-citation').allTextContents(), ['p. 1'])
    await panel.locator('.pdf-citation').click()
    await panel.getByRole('button', { name: 'Edit' }).click()
    await panel.getByRole('textbox', { name: 'Answer' }).fill('They keep their species [[p:1]].')
    await panel.getByRole('button', { name: 'Done' }).click()
    await panel.getByRole('button', { name: 'Add to note' }).click()
    await panel.getByRole('button', { name: 'Added to note' }).waitFor()
    await at.shot(`${theme}-ask-answer`)
    await clearOfLaunchers(page)
    await panel.getByRole('button', { name: 'Save as annotation' }).click()
    await panel.getByRole('button', { name: 'Saved as annotation' }).waitFor()
    assert.deepEqual(kept.saved.map(({ as, text }) => [as, text]), [['note', 'They keep their species (p. 1).'], ['annotation', 'They keep their species (p. 1).']])
    assert.deepEqual(kept.saved[0].pages, [0])
    await panel.getByRole('button', { name: 'Show annotations' }).click()
    await at.panel.getByRole('region', { name: 'Annotation notebook' }).getByRole('button').filter({ hasText: 'Page 1' }).click()
    await at.panel.getByText('They keep their species (p. 1).').waitFor()
    await at.panel.getByText('AI-generated').first().waitFor()
    assert.equal(await page.locator('.rainver-pdf-marks path[data-annotation="question"]').count(), 0)
    await at.shot(`${theme}-ask-saved`)
  } finally { await at.close() }
})

test('an area is sent as a picture drawn from the file, or as words alone to a model that takes none', async () => {
  const kept = keeper(), at = await reader({ kept }), { page } = at, panel = askPanel(page)
  try {
    await at.drawn()
    await page.getByRole('button', { name: 'Ask your Assistant about this PDF' }).first().click()
    await panel.getByRole('button', { name: 'An area of a page' }).click()
    const spot = await points(page, 1), low = paper.pages[0].lines[6]
    await page.mouse.move(...spot(low.x - 4, low.y + 40)); await page.mouse.down(); await page.mouse.move(...spot(low.to, low.y - 20), { steps: 6 }); await page.mouse.up()
    await panel.getByText('Fast One takes no pictures').waitFor()
    assert.equal(await panel.getByRole('img', { name: 'The picture of the area' }).count(), 0)
    await at.shot('ask-area-words')
    await panel.getByRole('button', { name: 'Who answers' }).click()
    await page.getByRole('option', { name: 'Deep Two' }).click()
    const picture = panel.getByRole('img', { name: 'The picture of the area' })
    await picture.waitFor()
    // Drawn anew at the size a model reads, not taken from the screen.
    const [width, height] = await picture.evaluate(async image => { await image.decode(); return [image.naturalWidth, image.naturalHeight] })
    assert.ok(Math.max(width, height) > 900 && Math.max(width, height) <= 1568, `${width} x ${height}`)
    await at.shot('ask-area-picture')
    // All of it, and said to be: neither side is cut, whatever its form.
    const shown = await picture.boundingBox(); assert.ok(Math.abs(shown.width / shown.height - width / height) < 0.05, JSON.stringify(shown))
    await panel.getByText(`${width} × ${height} pixels`).waitFor()
    await panel.getByRole('button', { name: 'Send' }).click()
    await panel.getByRole('button', { name: 'Add to note' }).waitFor()
    assert.ok(kept.picture.includes(Buffer.from([0x89, 0x50, 0x4e, 0x47])))
    assert.deepEqual([kept.sent[0].image_id, kept.sent[0].responder.model, kept.sent[0].anchor.target], ['picture-1', 'deep', 'area'])
    // It was asked about, not annotated.
    assert.equal(kept.notes.size, 0)
  } finally { await at.close() }
})

for (const theme of ['light', 'dark']) test(`the whole PDF is asked about on a phone, and a refusal says why nothing was sent: ${theme} theme`, async () => {
  const kept = keeper(), at = await reader({ kept, theme, locale: theme === 'dark' ? 'zh-CN' : 'en', width: 390, height: 844, touch: true }), { page } = at
  const zh = theme === 'dark', named = (en, other) => zh ? other : en, panel = page.getByRole('complementary', { name: named('Questions about this PDF', '关于这份 PDF 的提问') })
  try {
    await at.drawn()
    await page.getByRole('button', { name: named('Show inspector', '显示检查面板') }).click()
    await page.getByRole('button', { name: named('Ask your Assistant about this PDF', '就这份 PDF 向助理提问') }).click()
    await panel.getByRole('button', { name: named('The whole PDF', '整份 PDF') }).waitFor()
    await at.shot(`phone-${theme}-ask-start`)
    await clearOfLaunchers(page)
    kept.withheld = true
    await panel.getByRole('button', { name: named('The whole PDF', '整份 PDF') }).click()
    await panel.getByRole('alert').waitFor()
    assert.match(await panel.getByRole('alert').textContent(), zh ? /没有发送任何内容/ : /Nothing was sent/)
    assert.equal(await panel.getByRole('button', { name: named('Send', '发送'), exact: true }).isEnabled(), false)
    await at.shot(`phone-${theme}-ask-refused`)
    kept.withheld = false
    await panel.getByRole('button', { name: named('Try again', '重试') }).click()
    await panel.getByText('41,250').waitFor()
    const small = () => panel.locator('button:not(.pdf-citation)').evaluateAll(all => all.map(button => [button.textContent || button.getAttribute('aria-label'), button.getBoundingClientRect()]).filter(([, { width, height }]) => width < 44 || height < 44).map(([name]) => name))
    assert.deepEqual(await small(), [])
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await panel.getByRole('button', { name: named('Ask a question', '自由提问') }).click()
    await panel.getByRole('textbox', { name: named('Your question', '你的问题') }).fill('Which species return first?')
    await at.shot(`phone-${theme}-ask-document`)
    await panel.getByRole('button', { name: named('Send', '发送'), exact: true }).click()
    await panel.getByRole('button', { name: named('Add to note', '加入笔记') }).waitFor()
    assert.deepEqual([kept.sent[0].anchor, kept.sent[0].question, kept.sent[0].language], [null, 'Which species return first?', zh ? 'zh' : 'en'])
    assert.equal(await panel.locator('.pdf-citation').count(), 2)
    await panel.locator('.pdf-citation').nth(1).click()
    await page.waitForFunction(() => document.querySelector('[aria-label="Go to page"], [aria-label="跳转到页"], input[inputmode]')?.value === '3')
    await at.shot(`phone-${theme}-ask-answer`)
    await clearOfLaunchers(page)
    // With the answer came more buttons.
    assert.deepEqual(await small(), [])
  } finally { await at.close() }
})
