import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import * as playwright from 'playwright-core'
import { build, preview } from 'vite'
import { bigPdf, serveBytes } from './file-serving.fixture.mjs'
import { exposePdf, KINDS, metrics, paper } from './pdf-annotations.fixture.mjs'

// What the viewer tells of a selection and where it draws marks, against the known places of the letters in synthetic files, in the
// whole app under its production Content-Security-Policy. `PDF_BROWSER` is chromium, firefox or webkit; `PDF_SHOTS=<dir>` keeps
// screenshots, `PDF_FIGURES=<file>` what was measured, and `PDF_APP=<dir>` a build of the app for several runs.
const engine = process.env.PDF_BROWSER ?? 'chromium', shots = process.env.PDF_SHOTS, web = join(import.meta.dirname, '../..')
const spaceId = 'space-pdf', now = '2026-12-01T08:00:00.000Z', figures = {}
/** The most by which one place may differ from another reading of it, in units of the page. */
const EXACT = engine === 'webkit' ? 0.6 : 0.05

let app, server, browser, baseUrl, bytes, large
before(async () => {
  app = process.env.PDF_APP ?? await mkdtemp(join(tmpdir(), 'pdf-annotations-'))
  if (!process.env.PDF_APP) await build({ root: web, logLevel: 'error', plugins: [exposePdf], build: { outDir: app, emptyOutDir: true, minify: false, reportCompressedSize: false } })
  const policy = /Content-Security-Policy "([^"]+)"/.exec(readFileSync(join(web, 'security-headers.conf'), 'utf8'))[1].replace('$sqlite_worker_script_src', '')
  server = await preview({ root: web, configFile: false, build: { outDir: app }, preview: { host: '127.0.0.1', port: 0, headers: { 'Content-Security-Policy': policy, 'X-Content-Type-Options': 'nosniff' } } })
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
  bytes = process.env.PDF_FILE ? readFileSync(process.env.PDF_FILE) : paper.bytes()
  browser = await playwright[engine].launch(engine === 'chromium' ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {})
})
after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.httpServer.close(resolve))
  if (app && !process.env.PDF_APP) await rm(app, { recursive: true, force: true })
  if (process.env.PDF_FIGURES) writeFileSync(process.env.PDF_FIGURES, JSON.stringify({ engine, version: browser?.version(), figures }, null, 1))
})

const HOSTS = { library: '/library/items/paper', artifact: '/artifacts/project-pdf?project_id=p1' }
async function open(host = 'library', { width = 1280, height = 900, theme = 'light', page: at, file } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: 'block' }), page = await context.newPage(), sent = []
  page.setDefaultTimeout(20_000)
  await page.addInitScript(theme => { localStorage.setItem('rainver:locale', 'en'); localStorage.setItem('rainver:theme', theme)   // Every letter of a page's text layer, with its node.
  window.lettersOf = index => {
    const walker = document.createTreeWalker(window.pdf.viewer.getPageView(index).textLayer.div, NodeFilter.SHOW_TEXT), found = []
    for (let node; (node = walker.nextNode());) for (let at = 0; at < node.length; at++) if (/\S/.test(node.data[at])) found.push([node, at])
    return found
  } }, theme)
  await page.route('**/api/v1/**', route => {
    const url = new URL(route.request().url()), path = url.pathname.replace('/api/v1', ''), json = data => route.fulfill({ json: data })
    if (path === '/me') return json({ id: 'user-p', name: 'Reader', email: 'p@example.test', default_space_id: spaceId, instance_role: 'member' })
    if (path === '/me/spaces') return json([{ id: spaceId, name: 'PDF Space', type: 'personal', role: 'owner' }])
    if (path === '/me/plugins/effective') return json({ spaces: [] })
    if (/\/content$/.test(path)) return serveBytes(route, file ?? bytes, { sent: (size, start) => sent.push([start, start + size]) })
    if (/\/original$/.test(path)) return json({ original: { snapshot_id: 'v2', title: 'paper', captured_at: now, is_current: true }, text: 'none', text_snapshot_id: null, other_text: false, fetch: 'idle' })
    if (path === '/artifacts/project-pdf') return json({ id: 'project-pdf', space_id: spaceId, run_id: null, proposal_id: null, artifact_type: 'project_document', surface_role: 'user_output', title: 'Synthetic proposal.pdf', mime_type: 'application/pdf', exportable: true, preview: false,
      storage_ref: null, storage_path: 'documents/a.pdf', has_file: true, has_inline_content: false, visibility: 'space_shared', project_id: 'p1', created_at: now, updated_at: now })
    if (/^\/reader\/documents\/source_item\/\w+$/.test(path)) return json({ document_type: 'source_item', document_id: 'paper', space_id: spaceId, project_id: null, title: 'Tide pools: a synthetic study', plain_text: '', normalized_text: '', content_hash: 'c', structure_hash: 's', content_format: 'tiptap_json', content_schema_version: 1,
      content_json: { type: 'doc', content: [] }, source_item_id: 'paper', artifact_id: null, source_snapshot_id: null, raw_artifact_id: 'raw', extracted_artifact_id: null, source_uri: 'https://example.test/paper.pdf', content_state: 'snapshot_saved', retention_policy: null, can_annotate: true, image_policy: 'none' })
    if (/\/annotations$|\/versions$/.test(path)) return json({ items: [], next_offset: null })
    return route.fulfill({ status: 404, json: { detail: 'Unavailable in this fixture' } })
  })
  await page.goto(`${baseUrl}/spaces/${spaceId}${HOSTS[host]}${at ? `${HOSTS[host].includes('?') ? '&' : '?'}page=${at}` : ''}`)
  await page.waitForFunction(() => window.pdfs?.length)
  await page.evaluate(() => { window.pdf = window.pdfs.at(-1) })
  return { page, sent, close: () => context.close(), shot: name => shots && page.screenshot({ path: join(shots, `${engine}-${name}.png`) }) }
}
/** Waits until a page is drawn with its text at the zoom it now has. */
const ready = (page, index) => page.waitForFunction(index => { const view = window.pdf.viewer.getPageView(index); return view?.renderingState === 3 && view.textLayer?.div.isConnected && !view.textLayer.div.hidden && view.textLayer.div.querySelector('.endOfContent') }, index)
async function show(page, index, { zoom, turn, rect } = {}) {
  await page.evaluate(async ({ index, zoom, turn, rect }) => {
    const { viewer, surface } = window.pdf
    getSelection().removeAllRanges()
    if (turn !== undefined) viewer.pagesRotation = turn
    if (zoom) viewer.currentScale = zoom
    surface.goTo({ page_index: index, rect })
  }, { index, zoom, turn, rect })
  await ready(page, index)
  // The viewer hears of the cleared selection only once it rests, and tells the same one again only after that.
  await page.waitForTimeout(150)
  if (rect) await page.waitForFunction(({ index, rect }) => window.pdf.surface.rectOf([{ page_index: index, rects: [rect] }]), { index, rect })
  await page.evaluate(async () => { let last; for (let same = 0; same < 4;) { await new Promise(requestAnimationFrame); const { scrollTop, scrollLeft } = window.pdf.box, now = `${scrollTop} ${scrollLeft}`; same = now === last ? same + 1 : 0; last = now } })
}
/** Where a page is in the window, worked out from its box alone. */
async function onPage(page, index, turn = 0) {
  const box = await page.locator(`.rainver-pdf .page[data-page-number="${index + 1}"]`).evaluate(element => { const { left, top, width, height } = element.getBoundingClientRect(); return { left, top, width, height } })
  const { view: [x1, y1, x2, y2], rotate } = paper.pages[index], turned = (rotate + turn) % 360, wide = turned % 180 ? y2 - y1 : x2 - x1, scale = box.width / wide
  const place = (x, y) => { const [across, down] = turned === 90 ? [y - y1, x - x1] : turned === 180 ? [x2 - x, y - y1] : turned === 270 ? [y2 - y, x2 - x] : [x - x1, y2 - y]; return [box.left + across * scale, box.top + down * scale] }
  return { scale, box, at: place, rect: ([ax, ay, bx, by]) => { const [p, q] = [place(ax, ay), place(bx, by)]; return { left: Math.min(p[0], q[0]), top: Math.min(p[1], q[1]), right: Math.max(p[0], q[0]), bottom: Math.max(p[1], q[1]) } } }
}
/** Where a line stands, as wide as its letters and as high as the font. */
const lineRect = line => [line.x, line.y + metrics.descent * line.size, line.to, line.y + metrics.ascent * line.size]

/** Drags like a hand does, with the button pressed on a whole pixel, and gives what the viewer then tells. */
async function drag(page, [from, to], { steps = 12, scroll = 0 } = {}) {
  await page.evaluate(() => { getSelection().removeAllRanges(); window.pdf.heard.length = 0 })
  await page.mouse.move(...from.map(Math.round)); await page.mouse.down()
  await page.mouse.move(...to.map(Math.round), { steps })
  if (scroll) await page.waitForTimeout(scroll)
  await page.mouse.up()
  return heard(page)
}
async function heard(page) {
  await page.waitForFunction(() => window.pdf.heard.some(Boolean), null, { timeout: 1500 }).catch(() => {})
  return page.evaluate(() => ({ anchor: window.pdf.heard.at(-1) ?? null, shown: getSelection().toString() }))
}
const bare = text => text.replace(/\s+/g, '')
/** That an anchor is exactly these lines of a page, each a rectangle of its own that ends with its letters or, at the first and last, within them. */
function sameLines(anchor, expected, name) {
  assert.ok(anchor?.parts, `${name}: ${JSON.stringify(anchor)}`)
  const rects = anchor.parts.flatMap(({ page_index, rects }) => rects.map(rect => ({ page_index, rect })))
  assert.deepEqual(rects.map(({ page_index, rect }) => `${page_index}: ${Math.round((rect[1] + rect[3]) / 2)}`), expected.map(({ page_index, line }) => `${page_index}: ${Math.round((lineRect(line)[1] + lineRect(line)[3]) / 2)}`), name)
  rects.forEach(({ rect }, index) => {
    const { line } = expected[index], whole = lineRect(line)
    assert.ok(rect[0] >= whole[0] - 1 && rect[2] <= whole[2] + 1, `${name}, line ${index + 1}: ${rect} is not in ${whole}`)
    if (index > 0) assert.ok(rect[0] <= whole[0] + 1, `${name}, line ${index + 1} starts late`)
    if (index < rects.length - 1) assert.ok(rect[2] >= whole[2] - 1, `${name}, line ${index + 1} ends early`)
  })
}
const columns = index => [0, 1].map(column => paper.pages[index].lines.filter(line => line.column === column))
const random = seed => () => (seed = seed * 48271 % 2147483647) / 2147483647
const near = (a, b) => Math.max(...a.map((value, index) => Math.abs(value - b[index])))
const middle = line => line.y + 3

for (const zooms of [[0.8, 0.9], [1, 1.1], [1.25, 1.5, 2]]) test(`a drag over text at ${zooms.join(', ')} never loses its selection and marks exactly the lines meant`, async () => {
  const { page, close } = await open('artifact'), next = random(7)
  let drags = 0
  try {
    for (const zoom of zooms) {
      for (const index of [0, 1, paper.loose]) for (const [column, lines] of columns(index).entries()) {
        const first = Math.floor(next() * 40)
        await show(page, index, { zoom, rect: lineRect(lines[first]) })
        const { at } = await onPage(page, index), bottom = await page.evaluate(() => window.pdf.box.getBoundingClientRect().bottom)
        for (let n = 0; n < 6; n++) {
          const most = lines.slice(first).filter(line => at(line.x, line.y)[1] < bottom - 8).length, start = first + Math.floor(next() * 4), end = Math.min(first + most - 1, start + 1 + Math.floor(next() * 9))
          const inside = line => at(line.x + 8 + next() * (line.to - line.x - 16), middle(line)), ends = [inside(lines[start]), inside(lines[end])]
          const { anchor, shown } = await drag(page, n % 2 ? ends.reverse() : ends, { steps: n % 3 ? 10 : 4 })
          const name = `drag ${n} at ${zoom} on page ${index + 1}, column ${column + 1}`
          sameLines(anchor, lines.slice(start, end + 1).map(line => ({ page_index: index, line })), name)
          assert.equal(bare(anchor.quote.exact), bare(shown), name)
          drags++
        }
      }
    }
    figures.drags = (figures.drags ?? 0) + drags; assert.equal(drags, zooms.length * 36)
  } finally { await close() }
})

test('a drag that ends in the gutter, below the window, in the next column or on the next page keeps to the order of reading', async () => {
  const { page, close, shot } = await open()
  try {
    for (const zoom of [0.9, 1.1]) for (const steps of [5, 20]) {
      const [left, right] = columns(0), on = line => ({ page_index: 0, line })
      await show(page, 0, { zoom, rect: lineRect(left[10]) })
      let { at } = await onPage(page, 0)
      const name = `at ${zoom} in ${steps} steps`
      let { anchor, shown } = await drag(page, [at(100, middle(left[11])), at(306, middle(left[17]))], { steps })
      sameLines(anchor, left.slice(11, 18).map(on), `into the gutter ${name}`); assert.equal(bare(anchor.quote.exact), bare(shown))

      ;({ anchor, shown } = await drag(page, [at(100, middle(left[30])), at(400, middle(right[13]))], { steps }))
      sameLines(anchor, [...left.slice(30), ...right.slice(0, 14)].map(on), `into the next column ${name}`); assert.equal(bare(anchor.quote.exact), bare(shown))
      if (steps === 5) await shot(`next-column-${zoom}`)
      // A paragraph that ends early, with the mouse released in the blank after it, and one pressed there.
      ;({ anchor } = await drag(page, [at(100, middle(left[20])), at(290, middle(left[26]))], { steps }))
      sameLines(anchor, left.slice(20, 27).map(on), `after a short line ${name}`)
      ;({ anchor } = await drag(page, [at(285, middle(left[26])), at(100, middle(left[29]))], { steps }))
      sameLines(anchor, left.slice(27, 30).map(on), `from after a short line ${name}`)

      await show(page, 0, { zoom: zoom + 0.5, rect: lineRect(left[2]) })
      ;({ at } = await onPage(page, 0))
      // Held below the window or above it, the pages go on. Playwright's Firefox tells nothing of a mouse below its window.
      for (const [way, first] of [['below', 2], ['above', 38]].slice(engine === 'firefox' ? 1 : 0)) {
        await show(page, 0, { zoom: zoom + 0.5, rect: lineRect(left[first]) })
        ;({ at } = await onPage(page, 0))
        const { top, bottom } = await page.evaluate(() => { const { top, bottom } = window.pdf.box.getBoundingClientRect(); return { top, bottom } }), from = way === 'below' ? 4 : 44
        const seen = left.filter((line, row) => (way === 'below' ? row >= from : row <= from) && at(0, line.y)[1] < bottom && at(0, line.y)[1] > top).length
        ;({ anchor, shown } = await drag(page, [at(way === 'below' ? 100 : 60, middle(left[from])), [at(150, 0)[0], way === 'below' ? bottom + 40 : top - 40]], { steps, scroll: 150 }))
        assert.equal(anchor?.parts?.length, 1, `${way} the window ${name}: ${JSON.stringify(anchor)}`); assert.equal(bare(anchor.quote.exact), bare(shown))
        const { length } = anchor.parts[0].rects
        sameLines(anchor, (way === 'below' ? left.slice(from, from + length) : left.slice(from + 1 - length, from + 1)).map(on), `${way} the window ${name}`)
        assert.ok(length > seen, `the pages went on: ${length} lines, ${seen} in view`)
      }

      const [upper, lower] = [columns(0)[1], columns(1)[0]]
      await show(page, 0, { zoom, rect: lineRect(upper[40]) })
      ;({ at } = await onPage(page, 0))
      const { at: below } = await onPage(page, 1)
      ;({ anchor, shown } = await drag(page, [at(400, middle(upper[48])), below(150, middle(lower[4]))], { steps }))
      sameLines(anchor, [...upper.slice(48).map(on), ...lower.slice(0, 5).map(line => ({ page_index: 1, line }))], `onto the next page ${name}`)
      assert.equal(anchor.parts.length, 2); assert.equal(bare(anchor.quote.exact), bare(shown))
      const texts = anchor.parts.map(({ text_range: { start, end } }) => end - start); assert.equal(anchor.quote.exact[texts[0]], '\n'); assert.equal(anchor.quote.exact.length, texts[0] + 1 + texts[1])
    }
    // A file that is written row by row across both columns: what the browser selects is what is told.
    await show(page, 2, { zoom: 1.1, rect: lineRect(columns(2)[0][10]) })
    const { at } = await onPage(page, 2), { anchor, shown } = await drag(page, [at(100, middle(columns(2)[0][11])), at(200, middle(columns(2)[0][16]))])
    assert.equal(bare(anchor.quote.exact), bare(shown)); figures.rowByRow = `${anchor.parts[0].rects.length} rectangles for 6 lines`
  } finally { await close() }
})

test('a press just beside a column starts at that line', async () => {
  const { page, close } = await open('artifact')
  let presses = 0
  try {
    for (const zoom of [0.9, 1.1]) for (const steps of [4, 15]) {
      const [left, right] = columns(0), on = line => ({ page_index: 0, line })
      await show(page, 0, { zoom, rect: lineRect(left[10]) })
      const { at } = await onPage(page, 0)
      for (const far of [3, 6, 12, 20]) {
        for (const [side, lines] of [['left', left], ['right', right]]) {
          const edge = side === 'left' ? line => at(line.x, middle(line)) : line => at(line.to, middle(line)), beside = line => { const [x, y] = edge(line); return [x + (side === 'left' ? -far : far), y] }
          const inside = line => at(line.x + (line.to - line.x) / 2, middle(line)), name = `${far} px ${side} at ${zoom} in ${steps} steps`
          for (const [start, end] of side === 'left' ? [[12, 18], [20, 19]] : [[18, 12], [19, 24]]) {
            const { anchor, shown } = await drag(page, [beside(lines[start]), inside(lines[end])], { steps }), [from, to] = [Math.min(start, end), Math.max(start, end)]
            // From the left end upwards, and from the right end downwards, the line pressed beside is not in it.
            const expected = side === 'left' ? lines.slice(from, start < end ? to + 1 : to) : lines.slice(start < end ? from + 1 : from, to + 1)
            sameLines(anchor, expected.map(on), name); assert.equal(bare(anchor.quote.exact), bare(shown), name); presses++
          }
        }
      }
    }
    figures.presses = presses
  } finally { await close() }
})

/** Selects from a letter of a line to one of another, as the page writes its lines, and waits for the anchor. A line after the last is the Chinese one. */
async function select(page, index, [first, from, last, to = Infinity]) {
  const start = letters(index, first, from), end = letters(index, last, to)
  await page.evaluate(({ index, start, end }) => { window.pdf.heard.length = 0; const at = window.lettersOf(index); getSelection().removeAllRanges(); getSelection().setBaseAndExtent(...at[start], at[end - 1][0], at[end - 1][1] + 1) }, { index, start, end })
  return (await heard(page)).anchor
}
/** How many letters are written on a page before this one. White space does not count: pdf.js decides where there is any. */
function letters(index, line, before) {
  const { order, lines } = paper.pages[index], texts = [...(order ?? lines).map(line => bare(line.text)), '潮间带观察']
  return texts.slice(0, line).join('').length + Math.min(texts[line].length, before)
}
const selectAll = async (page, index) => {
  await page.evaluate(index => { window.pdf.heard.length = 0; getSelection().selectAllChildren(window.pdf.viewer.getPageView(index).textLayer.div) }, index)
  return (await heard(page)).anchor
}
const allRects = anchor => anchor.parts.flatMap(({ rects }) => rects.flat())

test('one selection has the same place at every zoom, in a turned view and on every kind of page', async () => {
  const { page, close, shot } = await open(), farthest = {}
  try {
    for (const [name, index, runs] of [['a paper', 0, [3, 5, 8, 21]], ['words that are runs', paper.loose, [3, 5, 8, 21]], ['text without its font', paper.kinds, [6, 1, 6, 4]]]) {
      let first
      for (const { zoom, turn = 0 } of [{ zoom: 1 }, { zoom: 0.8 }, { zoom: 1.5 }, { zoom: 2.5 }, { zoom: 1, turn: 90 }, { zoom: 1.5, turn: 270 }, { zoom: 1, turn: 0 }]) {
        await show(page, index, { zoom, turn })
        const anchor = await select(page, index, runs); assert.ok(anchor?.parts, `${name} at ${zoom} turned ${turn}: ${JSON.stringify(anchor)}`)
        first ??= anchor
        assert.deepEqual([anchor.quote, anchor.parts[0].text_range], [first.quote, first.parts[0].text_range])
        farthest[name] = Math.max(farthest[name] ?? 0, near(allRects(anchor), allRects(first)))
      }
    }
    for (const [name, runs] of [['the kinds of page', [1, 4, 4, 17]], ['the kinds of page without their font', [6, 1, 6, 4]]]) {
      let first
      for (const [n] of KINDS.entries()) {
        await show(page, paper.kinds + n, { zoom: 1 })
        const anchor = await select(page, paper.kinds + n, runs); assert.ok(anchor?.parts, `kind ${n}: ${JSON.stringify(anchor)}`)
        const { view, rotate, unit } = paper.pages[paper.kinds + n]; assert.deepEqual(anchor.parts[0].page_box, { view, rotate, user_unit: unit })
        first ??= anchor; farthest[name] = Math.max(farthest[name] ?? 0, near(allRects(anchor), allRects(first)))
      }
    }
    figures.farthest = farthest
    for (const [name, value] of Object.entries(farthest)) assert.ok(value <= EXACT, `${name}: ${value}`)
    await shot('kinds')
  } finally { await close() }
})

test('a mark lies on its text and is hit there alone, on every kind of page and at every zoom', async () => {
  const { page, close, shot } = await open('artifact')
  let farthest = 0, hits = 0
  try {
    for (const [n] of KINDS.entries()) {
      const index = paper.kinds + n, lines = paper.pages[index].lines
      await show(page, index, { zoom: 1 })
      const anchor = await select(page, index, [2, 0, 2]), rect = anchor.parts[0].rects[0]
      assert.ok(near(rect, lineRect(lines[2])) <= (engine === 'webkit' ? 0.6 : 0.2), `kind ${n}: ${rect} is not ${lineRect(lines[2])}`)
      await page.evaluate(({ parts }) => { getSelection().removeAllRanges(); window.pdf.surface.setMarks([{ id: 'one', color: 'yellow', selected: false, parts }]) }, anchor)
      for (const zoom of [0.7, 1, 1.3, 2.4]) {
        await show(page, index, { zoom, rect })
        const known = (await onPage(page, index)).rect(lineRect(lines[2])), mark = await page.locator(`.page[data-page-number="${index + 1}"] [data-annotation="one"]`).evaluate(element => { const { left, top, right, bottom } = element.getBoundingClientRect(); return { left, top, right, bottom } })
        if (zoom < 2) farthest = Math.max(farthest, near(Object.values(mark), Object.values(known)))
        if (zoom === 1.3) await shot(`mark-kind-${n}`)
        if (zoom === 1.3) continue
        await page.evaluate(() => { window.pdf.presses.length = 0 })
        const inside = [(mark.left + mark.right) / 2, (mark.top + mark.bottom) / 2], [upright, beside] = [mark.bottom - mark.top, mark.right - mark.left]
        const points = [inside, [mark.left + Math.min(3, beside / 3), inside[1]], [inside[0], mark.top - 3], [inside[0], mark.bottom + 3], [mark.left - 3, inside[1]], [mark.right + 3, inside[1]]]
        const seen = await page.evaluate(points => { const box = window.pdf.box.getBoundingClientRect(); return points.map(([x, y]) => x > box.left && x < box.right - 20 && y > box.top && y < box.bottom - 20) }, points)
        for (const [at, point] of points.entries()) {
          if (!seen[at] || upright < 1) continue
          await page.evaluate(() => { window.pdf.presses.length = 0 }); await page.mouse.click(...point)
          const [press] = await page.evaluate(() => window.pdf.presses); assert.ok(press, `kind ${n} at ${zoom}, point ${at}`)
          const hit = press.page_index === index && press.x >= rect[0] && press.x <= rect[2] && press.y >= rect[1] && press.y <= rect[3]
          assert.equal(hit, at < 2, `kind ${n} at ${zoom}, point ${at}: ${JSON.stringify(press)} and ${rect}`); hits++
        }
      }
    }
    Object.assign(figures, { markWithin: farthest, clicks: hits }); assert.ok(farthest <= 1, `${farthest} px`)
  } finally { await close() }
})

test('an area drawn on every kind of page has the place it was drawn at, beside the closest text, and is drawn there', async () => {
  const { page, close } = await open()
  try {
    for (let kind = 0; kind < KINDS.length; kind++) for (const zoom of [0.8, 1.3]) {
      const index = paper.kinds + kind, { lines, unit } = paper.pages[index], line = lines[3], rect = [line.x + 10, line.y - 30, line.x + 150, line.y + 5], name = `${JSON.stringify(KINDS[kind])} at ${zoom}`
      await show(page, index, { zoom, rect })
      const { rect: shownAt } = await onPage(page, index), { left, top, right, bottom } = shownAt(rect)
      await page.evaluate(() => { window.pdf.presses.length = 0; window.area = window.pdf.surface.selectArea(new AbortController().signal) })
      // From one corner to the opposite one.
      await page.mouse.move(right, bottom); await page.mouse.down(); await page.mouse.move(left, top, { steps: 3 }); await page.mouse.up()
      const anchor = await page.evaluate(() => window.area), [part] = anchor.parts, pixel = 1.5 / (await onPage(page, index)).scale
      assert.ok(part.rects[0].every((value, side) => Math.abs(value - rect[side]) <= pixel), `${name}: ${part.rects[0]} is not ${rect}`)
      const start = await page.evaluate(async ({ index, text }) => { const { items } = await (await window.pdf.pdf.getPage(index + 1)).getTextContent(); let at = 0; for (const { str, hasEOL } of items) { if (str && text.startsWith(str)) return at; at += str.length + (hasEOL ? 1 : 0) } }, { index, text: line.text })
      assert.equal(part.near_offset, start, name); assert.deepEqual([anchor.target, anchor.quote, part.page_index, part.page_box.user_unit], ['area', null, index, unit])
      await page.evaluate(({ parts }) => window.pdf.surface.setMarks([{ id: 'a', color: 'blue', selected: false, area: true, parts }]), anchor)
      const mark = await page.locator('.rainver-pdf-marks path').evaluate(path => {
        // Firefox counts the line around it to its bounds, so its corners are asked for.
        const { x, y, width, height } = path.getBBox(), to = path.getScreenCTM(), [a, b] = [new DOMPoint(x, y).matrixTransform(to), new DOMPoint(x + width, y + height).matrixTransform(to)]
        return [Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x, b.x), Math.max(a.y, b.y)]
      })
      assert.ok(mark.every((side, at) => Math.abs(side - [left, top, right, bottom][at]) <= 1.5), `${name}: drawn at ${mark}`)
      assert.deepEqual(await page.evaluate(() => window.pdf.presses), [], name)
    }
    // Ended by its host, by the next one, and with the document.
    assert.deepEqual(await page.evaluate(async () => {
      const { surface } = window.pdf, one = new AbortController(), first = surface.selectArea(one.signal), second = surface.selectArea(new AbortController().signal)
      one.abort(); history.pushState({}, '', '/'); dispatchEvent(new PopStateEvent('popstate'))
      return Promise.all([first, second])
    }), [null, null])
  } finally { await close() }
})

test('links and marked finds change nothing of a selection, and a link stays a link', async () => {
  const { page, close, shot } = await open()
  try {
    const index = paper.linked, runs = [1, 3, 10, 30]
    await show(page, index, { zoom: 1.1 }); await page.locator(`.page[data-page-number="${index + 1}"] .annotationLayer a`).first().waitFor()
    const plain = await select(page, index, runs); assert.ok(plain?.parts, JSON.stringify(plain))
    const text = paper.pages[index].lines.slice(1, 11).map(line => line.text).join(' '); assert.ok(bare(text).includes(bare(plain.quote.exact)))
    await page.keyboard.press('Control+f'); await page.getByRole('textbox', { name: 'Find in PDF' }).fill('the')
    await page.locator(`.page[data-page-number="${index + 1}"] .textLayer .highlight`).nth(3).waitFor()
    assert.deepEqual(await select(page, index, runs), plain); await shot('links-and-find')
    await page.getByRole('button', { name: 'Close find' }).click().catch(() => page.keyboard.press('Escape'))
    // Across the links with the mouse.
    const [left] = columns(index), { at } = await onPage(page, index)
    const { anchor } = await drag(page, [at(left[1].x + 4, middle(left[1])), at(left[12].to - 4, middle(left[12]))])
    sameLines(anchor, left.slice(1, 13).map(line => ({ page_index: index, line })), 'over links')
  } finally { await close() }
})

test('a large file read in parts gives the same anchor as the whole file, and its marks are there when a page appears', async () => {
  const file = large ??= bigPdf({ pages: 120, megabytes: 12 }), { page, sent, close } = await open('artifact', { page: 120, file })
  try {
    await ready(page, 119)
    const read = () => sent.reduce((sum, [from, to]) => sum + to - from, 0), some = read(), partly = await selectAll(page, 119)
    assert.ok(some < file.length / 3, `${some} of ${file.length} bytes`); assert.match(partly.quote.exact, /^Page 120 of a large file$/)
    figures.partly = `${(some / 1048576).toFixed(1)} of ${(file.length / 1048576).toFixed(1)} MB`
    await page.evaluate(({ parts }) => window.pdf.surface.setMarks([59, 119].map(page_index => ({ id: `p${page_index}`, color: 'green', selected: false, parts: [{ ...parts[0], page_index }] }))), partly)
    assert.equal(await page.locator('.page[data-page-number="120"] .rainver-pdf-marks').count(), 1)
    // Every canvas that is put in a page without its marks in the same task would be seen without them.
    await page.evaluate(() => {
      window.late = null
      const target = document.querySelector('.page[data-page-number="60"]')
      window.pdf.bus.on('pagerendered', ({ pageNumber }) => { if (pageNumber === 60) window.late ??= !target.querySelector('.rainver-pdf-marks [data-annotation="p59"]') })
    })
    await show(page, 59); assert.equal(await page.evaluate(() => window.late), false)
    await page.evaluate(async () => { await window.pdf.pdf.getData() }); await show(page, 119)
    assert.deepEqual(await selectAll(page, 119), partly)
    assert.ok(read() >= file.length * 0.9)
  } finally { await close() }
})

test('marks outlast zooming, turning and leaving, and appear without a new drawing', async () => {
  const { page, close, shot } = await open(), index = 1
  const marks = () => page.evaluate(index => {
    const view = window.pdf.viewer.getPageView(index), all = [...view.div.querySelectorAll('.rainver-pdf-marks')], box = element => { const { left, top, right, bottom } = element.getBoundingClientRect(); return [left, top, right, bottom] }
    return { count: all.length, paths: all[0]?.querySelectorAll('path').length ?? 0, off: all[0] ? Math.max(...box(all[0]).map((value, n) => Math.abs(value - box(view.textLayer.div)[n]))) : null }
  }, index)
  try {
    await show(page, index, { zoom: 1 })
    const anchor = await select(page, index, [2, 0, 6])
    const set = colours => page.evaluate(({ parts, colours }) => { getSelection().removeAllRanges(); window.pdf.surface.setMarks(colours.map((color, n) => ({ id: `m${n}`, color, selected: n === 1, parts }))) }, { parts: anchor.parts, colours })
    let rendered = 0; await page.exposeFunction('drew', () => { rendered++ }); await page.evaluate(() => window.pdf.bus.on('pagerendered', () => window.drew()))
    await page.waitForTimeout(300); rendered = 0
    await set(['yellow', 'red']); assert.deepEqual([(await marks()).count, (await marks()).paths], [1, 2]); await shot('two-marks')
    await set(['green']); assert.equal((await marks()).paths, 1); assert.equal(await page.locator('[data-annotation="m0"]').getAttribute('data-color'), 'green')
    await set([]); assert.equal((await marks()).count, 0); await set(['blue']); assert.equal((await marks()).count, 1); assert.equal(rendered, 0, 'nothing was drawn again')
    let off = 0
    for (const zoom of [0.7, 1.3, 2.4, 1]) {
      // How long the page is shown without its marks, frame by frame.
      const without = await page.evaluate(async ({ index, zoom }) => {
        const { viewer, bus } = window.pdf, view = viewer.getPageView(index), began = performance.now(); let gone = 0, before = began, done = false
        bus.on('pagerendered', ({ pageNumber }) => { if (pageNumber === index + 1) done = true }); viewer.currentScale = zoom
        while (!done && performance.now() - began < 5000) { await new Promise(requestAnimationFrame); const at = performance.now(); if (!view.div.querySelector('.rainver-pdf-marks')) gone += at - before; before = at }
        return gone
      }, { index, zoom })
      figures.withoutMarksWhileZooming = Math.max(figures.withoutMarksWhileZooming ?? 0, without)
      await show(page, index); const now = await marks(); assert.equal(now.count, 1, `at ${zoom}`); off = Math.max(off, now.off)
    }
    assert.equal(figures.withoutMarksWhileZooming, 0)
    for (const turn of [90, 180, 0]) { await show(page, index, { turn }); const now = await marks(); assert.equal(now.count, 1, `turned ${turn}`); off = Math.max(off, now.off) }
    for (let far = 1; far <= 25; far++) await show(page, index + far)
    await page.waitForFunction(index => window.pdf.viewer.getPageView(index).renderingState === 0, index)
    await show(page, index); const back = await marks(); assert.equal(back.count, 1); off = Math.max(off, back.off)
    figures.marksOffTextLayer = off; assert.ok(off <= 1, `${off} px`)
  } finally { await close() }
})

test('the edges of a word are where its letters are, and a full page is quick', async () => {
  const { page, close } = await open('artifact')
  try {
    const off = []
    for (const index of [0, 1]) {
      await show(page, index, { zoom: 1.1 })
      const words = paper.pages[index].lines.flatMap((line, row) => { let at = 0; return line.words.map(word => { const from = letters(index, row, at); at += word.text.length; return { from, to: from + word.text.length, edges: [word.from, word.to] } }) }).filter((_, n) => n % 4 !== 3)
      // Without the wait for rest, or this would take a minute.
      const found = await page.evaluate(async ({ index, words }) => {
        const wait = window.setTimeout; window.setTimeout = (call, after, ...rest) => wait(call, after === 100 ? 0 : after, ...rest)
        const at = window.lettersOf(index), out = []
        for (const { from, to } of words) {
          const heard = new Promise(resolve => { const stop = window.pdf.surface.onSelection(selection => { if (selection) { stop(); resolve(selection) } }) })
          getSelection().setBaseAndExtent(...at[from], at[to - 1][0], at[to - 1][1] + 1); out.push((await heard).parts[0].rects[0])
        }
        window.setTimeout = wait
        return out
      }, { index, words })
      found.forEach((rect, n) => off.push(Math.abs(rect[0] - words[n].edges[0]) / 10, Math.abs(rect[2] - words[n].edges[1]) / 10))
    }
    off.sort((a, b) => a - b)
    const [half, most, worst] = [off[off.length >> 1], off[Math.floor(off.length * 0.95)], off.at(-1)]
    figures.words = { count: off.length / 2, median: half, p95: most, worst }
    assert.ok(off.length / 2 >= 500); assert.ok(half <= 0.05 && most <= 0.15 && worst <= 0.3, JSON.stringify(figures.words))

    const times = await page.evaluate(async index => {
      const wait = window.setTimeout; window.setTimeout = (call, after, ...rest) => wait(call, after === 100 ? 0 : after, ...rest)
      const { surface, viewer } = window.pdf, layer = viewer.getPageView(index).textLayer.div, at = window.lettersOf(index), select = [], draw = []; let parts
      for (let n = 0; n < 10; n++) {
        getSelection().removeAllRanges(); await new Promise(resolve => wait(resolve, 30))
        const began = performance.now(), heard = new Promise(resolve => { const stop = surface.onSelection(selection => { if (selection) { stop(); resolve(selection) } }) })
        getSelection().setBaseAndExtent(...at[n], ...at.at(-1)); ({ parts } = await heard); select.push(performance.now() - began)
      }
      getSelection().removeAllRanges(); const rects = parts[0].rects
      for (let n = 0; n < 10; n++) {
        surface.setMarks([]); await new Promise(requestAnimationFrame)
        const marks = Array.from({ length: 500 }, (_, m) => ({ id: `m${m}`, color: 'yellow', selected: false, parts: [{ page_index: index, rects: rects.slice(m % 90, m % 90 + 5) }] })), began = performance.now()
        surface.setMarks(marks); layer.parentElement.querySelector('.rainver-pdf-marks path').getBoundingClientRect(); draw.push(performance.now() - began)
      }
      window.setTimeout = wait; const median = all => all.sort((a, b) => a - b)[5]
      return { lines: rects.length, select: median(select), draw: median(draw) }
    }, 1)
    figures.times = times; assert.ok(times.lines > 100 && times.select <= 100 && times.draw <= 100, JSON.stringify(times))
  } finally { await close() }
})
