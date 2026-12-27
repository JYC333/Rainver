import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'
import { bigPdf, cover, serveBytes, wav, webm } from './file-serving.fixture.mjs'
import { phdWorkbench } from './phd-workbench.fixture.mjs'
import { mockWorkbench, space as workbenchSpace } from './project-workbench.fixture.mjs'

// The shared PDF viewer in the built app, under the production Content-Security-Policy, with an in-memory server and
// synthetic files only. `PDF_SHOTS=<dir>` keeps screenshots for a visual check.
const spaceId = 'space-pdf', now = '2026-12-01T08:00:00.000Z', shots = process.env.PDF_SHOTS

function pdfBytes(objects) {
  let out = '%PDF-1.7\n'; const offsets = []
  objects.forEach((body, index) => { offsets.push(out.length); out += `${index + 1} 0 obj\n${body}\nendobj\n` })
  const xref = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(at => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}
const stream = (dict, data) => `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`
/** Eight pages with an outline and a page link; `edition` tells versions apart. Page 2 uses a CJK font left to the reader. */
function textPdf(edition) {
  const pages = 8, first = 8, kids = Array.from({ length: pages }, (_, n) => `${first + n * 2} 0 R`)
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /Outlines 3 0 R >>', `<< /Type /Pages /Count ${pages} /Kids [${kids.join(' ')}] >>`,
    '<< /Type /Outlines /First 4 0 R /Last 5 0 R /Count 2 >>',
    `<< /Title (Introduction) /Parent 3 0 R /Next 5 0 R /Dest [${kids[0]} /Fit] >>`, `<< /Title (Results) /Parent 3 0 R /Prev 4 0 R /Dest [${kids[5]} /Fit] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /FontDescriptor << /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 80 >> >>] >>',
  ]
  for (let n = 1; n <= pages; n++) {
    const lines = Array.from({ length: 24 }, (_, row) => `0 -24 Td (Page ${n} line ${row + 1}: synthetic evidence about tide pools${n === 6 && row === 3 ? ' and marmalade' : ''}.) Tj`).join('\n')
    const chinese = n === 2 ? '\nBT /F2 20 Tf 72 90 Td <6F6E 6C60 89C2 5BDF> Tj ET' : ''
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 6 0 R /F2 7 0 R >> >> /Contents ${first + (n - 1) * 2 + 1} 0 R${n === 1 ? ` /Annots [<< /Type /Annot /Subtype /Link /Rect [72 60 300 80] /Border [0 0 0] /A << /S /URI /URI (javascript:alert\\(1\\)) >> >> << /Type /Annot /Subtype /Link /Rect [72 30 300 50] /Border [0 0 0] /A << /S /URI /URI (https://example.test/source) >> >>]` : ''} >>`)
    objects.push(stream('', `BT /F1 22 Tf 72 740 Td (${edition} edition, page ${n}) Tj /F1 13 Tf\n${lines} ET${chinese}`))
  }
  return pdfBytes(objects)
}
/** A scan: one JPEG 2000 image and no text, so it needs pdf.js's image decoder where the CSP refuses WebAssembly. */
const scan = Buffer.from('AAAADGpQICANCocKAAAAFGZ0eXBqcDIgAAAAAGpwMiAAAAAtanAyaAAAABZpaGRyAAAAyAAAAKAAAQcHAAAAAAAPY29scgEAAAAAABEAAAHQanAyY/9P/1EAKQAAAAAAoAAAAMgAAAAAAAAAAAAAAKAAAADIAAAAAAAAAAAAAQcBAf9SAAwAAAABAAUEBAAA/1wAI0J3IHbwdvB2wG8AbwBu4GdQZ1BnaFAFUAVQR1fTV9NXYv9kACUAAUNyZWF0ZWQgYnkgT3BlbkpQRUcgdmVyc2lvbiAyLjUuNP+QAAoAAAAAAT8AAf+Tz7x4FAFb2H7Xm3YkTlCO8mMTub6AP7s7eHig4JKSG5DJx9gbD6SEHzCgJiYO5JzdtCa3lpqlvReKB7GHTzrqGbvVcfuphLkmRW0ld/CisdUsx9BCPpMwfGLAGG9869yco5zBMxnGVn/Yuxr7kWT5X+bfhDBAcKwzdtjbH7oduXB8gL0V2mGrxLtTJsLdu8HFQccAH7RKBAc0rrOrryLiFzIsu5XIjG5F4cE4z5Ss+Y7DiJmuON/eazPZHrD9dgnKZIF1XsD89Ztq6XmoR5TxR6EoCrzKVbPzYsyD0o1hjW5dipoKmR+GCH8kECTj8Qz8Q0x+Ip+IaM8l4qYQYpD/UUBtHJML8Wt2cIjC4Aa4a+HPjKE78P834mBT2yHyAUum+XVqmowiekr12mSru/eyaOf/2Q==', 'base64').toString('latin1')
const scanPdf = () => pdfBytes(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 480 600] /Resources << /XObject << /S 4 0 R >> >> /Contents 5 0 R >>',
  stream('/Type /XObject /Subtype /Image /Width 160 /Height 200 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /JPXDecode', scan),
  stream('', 'q 480 0 0 600 0 0 cm /S Do Q')])

const artifact = { id: 'project-pdf', space_id: spaceId, run_id: null, proposal_id: null, artifact_type: 'project_document', surface_role: 'user_output', title: 'Synthetic proposal.pdf',
  mime_type: 'application/pdf', exportable: true, preview: false, storage_ref: null, storage_path: 'documents/a.pdf', has_file: true, has_inline_content: false, visibility: 'space_shared', project_id: 'p1', created_at: now, updated_at: now }
const document_ = (id, text) => ({ document_type: 'source_item', document_id: id, space_id: spaceId, project_id: null, title: id === 'scan' ? 'Scanned chapter' : 'Tide pools: a synthetic study', plain_text: text, normalized_text: text,
  content_hash: 'c', structure_hash: 's', content_format: 'tiptap_json', content_schema_version: 1, content_json: { type: 'doc', content: text ? [{ type: 'paragraph', content: [{ type: 'text', text }] }] : [] }, source_item_id: id, artifact_id: text ? 'first-text' : null,
  source_snapshot_id: null, raw_artifact_id: 'raw', extracted_artifact_id: null, source_uri: 'https://example.test/paper.pdf', content_state: text ? 'content_saved' : 'snapshot_saved', retention_policy: null, can_annotate: true, image_policy: 'none' })

let large
const largeFile = () => large ??= bigPdf()
/** The stored files that are no small PDF, by the id of their Artifact. */
const files = {
  large: { title: 'A large book.pdf', type: 'application/pdf', bytes: largeFile },
  picture: { title: 'Tide pool.png', type: 'image/png', bytes: () => png },
  recording: { title: 'Field recording.wav', type: 'audio/wav', bytes: () => recording },
  sound: { title: 'Interview.wav', type: 'audio/wav', bytes: wav },
  film: { title: 'Rock pool.webm', type: 'video/webm', bytes: () => webm },
  page: { title: 'Saved page.html', type: 'text/plain; charset=utf-8', bytes: () => Buffer.from('<!doctype html><script>window.ran = true; document.title = "ran"</script>\n<h1 onclick="ran()">A saved page</h1>\n' + 'Ein längerer Absatz über Gezeitentümpel. 潮间带观察记录。\n'.repeat(40)) },
  // It only has to ask for a password, which no word fits.
  locked: { title: 'Locked.pdf', type: 'application/pdf', bytes: () => Buffer.from(textPdf('Locked').toString('latin1').replace('/Root 1 0 R >>', `/Root 1 0 R /ID [<${'00'.repeat(16)}> <${'00'.repeat(16)}>] /Encrypt << /Filter /Standard /V 1 /R 2 /P -4 /O <${'11'.repeat(32)}> /U <${'22'.repeat(32)}> >> >>`), 'latin1') },
  letter: { title: 'Letter.docx', type: 'application/octet-stream', inline: false, bytes: () => Buffer.from('PK\u0003\u0004 synthetic') },
}
/** Long enough that a player asks for a later part only when it goes there. */
const recording = wav(1800)
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAf0lEQVR4nA3JIQFFMQhA0Z/khSAEIWgwg56ewVxNgxk0DSj2d+z5fYYYapjhxjHSKOP3LWShC1v44ixyUevFRja6sY1vziY3tV8EEmhggQcnyKDiRSKJJpZ4cpJMKl9c5KIXu/jlXPJS90UjjTbWeHOabKpfDDLoYIMPZ8ihhj8YZV+hf/BZoAAAAABJRU5ErkJggg==', 'base64')

function makeServer() {
  const state = { calls: [], fail: null, failOriginal: null, text: null, noExport: false, sent: [], upload: null }
  const original = (id, snapshot, text = 'none') => ({ original: { snapshot_id: snapshot, title: id, captured_at: now, is_current: snapshot !== 'v1' }, text, text_snapshot_id: text === 'current' ? 'text1' : null, other_text: false, fetch: 'idle', ...state.text })
  return { state, async route(route) {
    const url = new URL(route.request().url()), path = url.pathname.replace('/api/v1', '')
    state.calls.push(`${route.request().method()} ${path}${url.search}`)
    const json = data => route.fulfill({ json: data })
    const pdf = body => state.fail ? route.fulfill({ status: state.fail, json: { detail: 'refused' } }) : serveBytes(route, body, { sent: size => state.sent.push(size) })
    if (path === '/me') return json({ id: 'user-p', name: 'Reader', email: 'p@example.test', default_space_id: spaceId, instance_role: 'member' })
    if (path === '/me/spaces') return json([{ id: spaceId, name: 'PDF Space', type: 'personal', role: 'owner' }])
    if (path === '/me/plugins/effective') return json({ spaces: [] })
    const read = /^\/reader\/source-items\/(\w+)\/original(?:\/(\w+)\/content)?$/.exec(path)
    if (read?.[2]) return pdf(read[1] === 'scan' ? scanPdf() : textPdf(read[2] === 'v1' ? 'First' : 'Second'))
    if (read && state.failOriginal) return route.fulfill({ status: state.failOriginal, json: { detail: 'Temporarily unavailable' } })
    if (read) return json(original(read[1], url.searchParams.get('snapshot_id') ?? 'v2', read[1] === 'paper' ? 'current' : 'none'))
    const doc = /^\/reader\/documents\/source_item\/(\w+)$/.exec(path)
    if (doc) return json(document_(doc[1], doc[1] === 'paper' ? 'The extracted text version.' : ''))
    // A Project's records of `paper`: only V1 has a text, under an Agent's reading.
    if (/\/reader\/source-items\/\w+\/records$/.test(path)) {
      const first = { snapshot_id: 'text1', artifact_id: 'first-text', role: 'original', captured_at: now, origin_run_id: null, original_snapshot_id: null, format: 'source_text' }
      return json({ original: first, original_availability: 'retained', items: [first], next_offset: null, truncated: false })
    }
    if (/\/annotations$|\/versions$/.test(path)) return json({ items: [], next_offset: null })
    if (/\/processing$/.test(path)) return json({ status: 'idle' })
    const stored = files[/^\/artifacts\/([\w-]+)/.exec(path)?.[1]]
    if (stored && /^\/artifacts\/[\w-]+$/.test(path)) return json({ ...artifact, id: path.split('/')[2], title: stored.title, mime_type: stored.type, storage_path: null, exportable: true })
    if (stored && state.fail) return route.fulfill({ status: state.fail, json: { detail: 'refused' } })
    if (stored) return serveBytes(route, stored.bytes(), { type: stored.type, inline: stored.inline !== false && !path.endsWith('/export'), sent: size => state.sent.push(size) })
    if (path === '/artifacts') return json({ items: [{ ...artifact, has_cover: true }, { ...artifact, id: 'plain', title: 'A paper whose first page could not be drawn, with a title that is long enough to need the whole line.pdf', has_cover: false }], total: 2, limit: 25, offset: 0 })
    if (path === '/artifacts/project-pdf/cover') return route.fulfill({ status: 200, contentType: 'image/webp', body: cover })
    if (path === '/files/uploads/u1') return state.upload ? json(state.upload.state) : route.fulfill({ status: 404, json: { detail: 'Not found' } })
    if (path === '/files/uploads/u1/content') return !state.upload || state.upload.state.state === 'committed' ? route.fulfill({ status: 404, json: { detail: 'Not found' } })
      : serveBytes(route, state.upload.bytes, { type: state.upload.state.media_type ?? 'application/pdf', etag: '"u1"', stored: state.upload.state.received_bytes })
    if (path === '/artifacts/project-pdf') return json({ ...artifact, exportable: !state.noExport })
    if (path === '/artifacts/project-pdf/content') return pdf(textPdf('Uploaded'))
    if (path === '/artifacts/project-pdf/export' && state.fail === 'export') { state.noExport = true; state.fail = null; return route.fulfill({ status: 404, json: { detail: 'Artifact not found' } }) }
    if (path === '/artifacts/project-pdf/export') return serveBytes(route, textPdf('Uploaded'), { inline: false })
    return route.fulfill({ status: 404, json: { detail: 'Unavailable in PDF fixture' } })
  } }
}

const policy = /Content-Security-Policy "([^"]+)"/.exec(readFileSync(join(import.meta.dirname, '../../security-headers.conf'), 'utf8'))[1].replace('$sqlite_worker_script_src', '')
let server, browser, baseUrl
before(async () => {
  // The browser fetches a download itself, past any interception, so the server that has the app answers it.
  const downloads = { name: 'downloads', configurePreviewServer: ({ middlewares }) => { middlewares.use('/api/v1/artifacts', (request, response, next) => {
    if (!/^\/[\w-]+\/export\?/.test(request.url)) return next()
    response.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="Synthetic.pdf"' }); response.end(textPdf('Uploaded'))
  }) } }
  server = await preview({ configFile: false, plugins: [downloads], preview: { host: '127.0.0.1', port: 0, headers: { 'Content-Security-Policy': policy, 'X-Content-Type-Options': 'nosniff' } } })
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => { await browser?.close(); if (server) await new Promise(resolve => server.httpServer.close(resolve)) })

async function open(path, { width = 1280, height = 860, theme = 'dark', locale = 'en', text = null, failOriginal = null, touch = width < 600 } = {}) {
  const fixture = makeServer(), context = await browser.newContext({ viewport: { width, height }, serviceWorkers: 'block', hasTouch: touch, isMobile: touch && width >= 600, permissions: ['clipboard-read', 'clipboard-write'] })
  Object.assign(fixture.state, { text, failOriginal })
  const page = await context.newPage(), requests = []
  page.setDefaultTimeout(12_000)
  page.on('request', request => requests.push(request.url()))
  await page.addInitScript(({ theme, locale }) => { localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme) }, { theme, locale })
  await page.route('**/api/v1/**', route => fixture.route(route))
  await page.goto(`${baseUrl}/spaces/${spaceId}${path}`)
  return { page, fixture, requests, close: () => context.close(), shot: name => shots && page.screenshot({ path: join(shots, `${name}.png`) }) }
}
const pageShown = (page, number) => page.waitForFunction(n => document.querySelector('.rainver-pdf form input')?.value === String(n), number)
const drawn = (page, number) => page.locator(`.rainver-pdf .page[data-page-number="${number}"] canvas`).first().waitFor()
/** Dark pixels in a drawn page: something was really painted. */
const ink = (page, number) => page.waitForFunction(n => {
  const canvas = document.querySelector(`.rainver-pdf .page[data-page-number="${n}"] canvas`); if (!canvas?.width) return false
  const copy = document.createElement('canvas'); copy.width = 100; copy.height = 130; const draw = copy.getContext('2d'); draw.drawImage(canvas, 0, 0, 100, 130)
  const { data } = draw.getImageData(0, 0, 100, 130); let dark = 0; for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 0 && data[i] < 160) dark++
  return dark > 20
}, number, { timeout: 15000 })

test('a saved PDF opens in Rainver without its text: pages, find, outline, zoom, selection and a page link bound to its version', async () => {
  const { page, fixture, requests, close, shot } = await open('/library/items/paper')
  try {
    await drawn(page, 1); await ink(page, 1); await shot('library-dark-desktop')
    await page.getByRole('button', { name: 'Next page' }).click(); await pageShown(page, 2); await drawn(page, 2); await shot('library-cjk-page')
    await page.getByRole('textbox', { name: 'Go to page' }).fill('5'); await page.keyboard.press('Enter'); await pageShown(page, 5)
    await page.getByRole('button', { name: 'Table of contents' }).click(); await page.getByRole('button', { name: 'Results' }).click(); await pageShown(page, 6)

    await page.keyboard.press('Control+f')
    await page.getByRole('textbox', { name: 'Find in PDF' }).fill('marmalade')
    await page.getByText('1 of 1', { exact: true }).waitFor(); await page.locator('.textLayer .highlight.selected').waitFor(); await shot('library-find-outline')
    await page.getByRole('textbox', { name: 'Find in PDF' }).fill('no such words'); await page.getByText('No matches').waitFor()
    await page.keyboard.press('Escape')

    const width = () => page.locator('.rainver-pdf .page').first().evaluate(el => el.getBoundingClientRect().width)
    const before = await width(); await page.getByRole('button', { name: 'Zoom in' }).click()
    await page.waitForFunction(old => document.querySelector('.rainver-pdf .page').getBoundingClientRect().width > old, before)
    await page.getByRole('button', { name: 'Fit width' }).click()
    await page.waitForFunction(() => { const box = document.querySelector('.rainver-pdf [role="region"]'); return Math.abs(box.clientWidth - document.querySelector('.rainver-pdf .page').getBoundingClientRect().width) < 60 })

    await page.locator('.page[data-page-number="6"] .textLayer span').first().waitFor()
    assert.match(await page.evaluate(() => { const range = document.createRange(); range.selectNodeContents(document.querySelector('.page[data-page-number="6"] .textLayer span')); getSelection().removeAllRanges(); getSelection().addRange(range); return getSelection().toString() }), /Second edition, page 6/)

    await page.getByRole('button', { name: 'Copy link to this page' }).click()
    await page.getByText('Link to page 6 copied').waitFor()
    assert.equal(new URL(await page.evaluate(() => navigator.clipboard.readText())).search, '?pdf=v2&page=6')

    await page.getByRole('textbox', { name: 'Go to page' }).fill('1'); await page.keyboard.press('Enter')
    const links = page.locator('.page[data-page-number="1"] .annotationLayer a')
    await links.first().waitFor()
    const hrefs = await links.evaluateAll(all => all.map(link => [link.getAttribute('href'), link.target, link.rel]))
    assert.ok(!hrefs.some(([href]) => href?.startsWith('javascript')), JSON.stringify(hrefs))
    assert.deepEqual(hrefs.find(([href]) => href), ['https://example.test/source', '_blank', 'noopener noreferrer'])

    await page.getByRole('button', { name: 'Text version' }).click(); await page.getByText('The extracted text version.').waitFor()
    // Reading wrote nothing, framed nothing, and every file came from this origin.
    assert.deepEqual(fixture.state.calls.filter(call => /actions\/source\.item/.test(call)), [])
    assert.equal(await page.locator('iframe, embed, object').count(), 0)
    assert.deepEqual([...new Set(requests.filter(url => /^http/.test(url)).map(url => new URL(url).origin))], [baseUrl])
    assert.ok(requests.some(url => /\/assets\/pdfjs-[\d.]+\/pdf\.worker\.min\.js$/.test(url)))
  } finally { await close() }
})

test('a page link opens its own older version at its page', async () => {
  const { page, close } = await open('/library/items/paper?pdf=v1&page=4')
  try {
    await pageShown(page, 4); await drawn(page, 4)
    await page.getByText(/First edition, page 4/).waitFor({ state: 'attached' })
    await page.getByRole('button', { name: 'Open the current version' }).click()
    await page.getByText(/Second edition, page 1/).waitFor({ state: 'attached' })
  } finally { await close() }
})

for (const [theme, locale, find, hint] of [['light', 'zh-CN', '在 PDF 中查找', /可能是扫描件/], ['dark', 'en', 'Find in PDF', /may be a scan/]]) {
  test(`a scan reads on a phone in ${theme} (${locale}) and says why it cannot be searched`, async () => {
    const { page, close, shot } = await open('/library/items/scan', { width: 390, height: 844, theme, locale })
    try {
      await drawn(page, 1); await ink(page, 1)
      await page.getByRole('button', { name: find }).click(); await page.getByText(hint).waitFor(); await shot(`scan-phone-${theme}`)
      const small = await page.locator('.rainver-pdf [role="toolbar"] button, .rainver-pdf [role="search"] button').evaluateAll(all => all.filter(el => el.getBoundingClientRect().height < 44 || el.getBoundingClientRect().width < 44).map(el => el.getAttribute('aria-label')))
      assert.deepEqual(small, [])
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector('.rainver-pdf').getBoundingClientRect().right <= innerWidth))
    } finally { await close() }
  })
}

test('a Project PDF opens from its Artifact with an explicit download; refused, missing and damaged files say which', async () => {
  const { page, fixture, close, shot } = await open('/artifacts/project-pdf?project_id=p1&page=3', { theme: 'light' })
  try {
    await pageShown(page, 3); await ink(page, 3); await shot('artifact-light-desktop')
    assert.ok(fixture.state.calls.includes('GET /artifacts/project-pdf/content?project_id=p1&disposition=inline')); assert.ok(!fixture.state.calls.some(call => call.includes('/export')))
    const download = page.waitForEvent('download'); await page.getByRole('button', { name: 'Download PDF' }).click(); assert.equal((await download).suggestedFilename(), 'Synthetic.pdf')
    fixture.state.fail = 'export'; await page.getByRole('button', { name: 'Download PDF' }).click()
    await page.getByText('This PDF is not available to export. You can still read it here.').waitFor(); await ink(page, 3); await shot('artifact-not-exportable')
    assert.equal(await page.getByRole('button', { name: 'Download PDF' }).count(), 0)
    assert.ok(fixture.state.calls.includes('HEAD /artifacts/project-pdf/export?project_id=p1'))
    for (const [status, message] of [[404, 'You cannot open this PDF'], [410, 'The saved file is missing'], [422, 'This file cannot be read as a PDF']]) {
      fixture.state.fail = status; await page.reload(); await page.getByText(message).waitFor()
    }
    await shot('artifact-damaged')
  } finally { await close() }
  const phone = await open('/artifacts/project-pdf?project_id=p1', { width: 390, height: 844 })
  try { await ink(phone.page, 1); await phone.shot('artifact-phone-dark') } finally { await phone.close() }
})

for (const [theme, touch] of [['light', true], ['dark', true], ['light', false]]) {
  test(`the fields of the viewer are as large as its buttons for a finger, on a wide screen too, and compact for a mouse (${theme}, ${touch ? 'touch' : 'mouse'})`, async () => {
    const heights = page => page.locator('.rainver-pdf').locator('input, [role="toolbar"] button, [role="search"] button').evaluateAll(all => all.filter(each => each.getClientRects().length).map(each => [each.localName, each.getBoundingClientRect().height]))
    const right = (found, fields) => { assert.equal(found.filter(([name]) => name === 'input').length, fields); for (const [name, height] of found) assert.ok(touch ? height >= 44 : height < 44, `${name} ${height}`) }
    const paper = await open('/library/items/paper?pdf=v2', { width: 1024, theme, touch })
    try {
      await drawn(paper.page, 1); await paper.page.getByRole('button', { name: 'Find in PDF' }).click(); await paper.page.getByRole('search').getByRole('textbox').waitFor()
      right(await heights(paper.page), 2); await paper.shot(`fields-${theme}-${touch ? 'touch' : 'mouse'}`)
    } finally { await paper.close() }
    const locked = await open('/artifacts/locked', { width: 1024, theme, touch })
    try {
      await locked.page.locator('input[type="password"]').waitFor()
      right((await heights(locked.page)).filter(([name]) => name === 'input'), 2); await locked.shot(`password-${theme}-${touch ? 'touch' : 'mouse'}`)
    } finally { await locked.close() }
  })
}

test('an impossible page in a link opens the nearest real page instead of loading forever', async () => {
  for (const [asked, shown] of [['1.5', 1], ['4.9', 4], ['-3', 1], ['99999', 8], ['1e999', 1], ['x', 1]]) {
    const { page, close } = await open(`/library/items/paper?pdf=v2&page=${asked}`)
    try { await pageShown(page, shown); await drawn(page, shown) } finally { await close() }
  }
})

for (const [theme, width] of [['light', 1280], ['dark', 390]]) {
  test(`a failed text leaves the PDF and the other text version in reach (${theme}, ${width}px)`, async () => {
    const { page, close, shot } = await open('/library/items/paper', { theme, width, height: 844, text: { text: 'failed', text_snapshot_id: null, other_text: true } })
    try {
      await ink(page, 1); await page.getByText('The text could not be extracted. The PDF is still readable.').waitFor()
      await shot(`text-failed-${theme}-${width}`)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      await page.getByRole('button', { name: 'Other text version' }).click(); await page.getByText('The extracted text version.').waitFor()
    } finally { await close() }
  })
}

for (const [theme, locale, width, about, retained, latest] of [
  ['light', 'en', 1280, 'About this material', /A deterministic original version is available/, 'Read latest original'],
  ['light', 'zh-CN', 390, '资料信息', /有可用的确定性原文版本/, '查看最新原文'],
  ['dark', 'zh-CN', 390, '资料信息', /有可用的确定性原文版本/, '查看最新原文'],
]) {
  test(`a Project list opens the current PDF beside an earlier version's text (${theme}, ${width}px)`, async () => {
    const context = 'from=project&projectId=p1', { page, close, shot } = await open(`/library/items/paper?${context}&original=1`, { theme, locale, width, height: 844, text: { text: 'other_version', text_snapshot_id: null, other_text: true } })
    try {
      await ink(page, 1); await page.getByText(/Second edition, page 1/).waitFor({ state: 'attached' })
      assert.doesNotMatch(page.url(), /[?&](pdf|version)=/)
      await page.getByText(about).click(); await page.getByText(retained).waitFor()
      assert.equal(await page.getByRole('button', { name: latest }).count(), 0)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)); await shot(`project-current-${theme}-${width}`)
      // A named earlier version stays; its way to the latest original is the current PDF.
      await page.goto(`${baseUrl}/spaces/${spaceId}/library/items/paper?${context}&pdf=v1`)
      await page.getByText(/First edition, page 1/).waitFor({ state: 'attached' })
      await page.getByText(about).click(); const button = page.getByRole('button', { name: latest }); await button.waitFor()
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)); await shot(`project-earlier-${theme}-${width}`)
      await button.click(); await page.getByText(/Second edition, page 1/).waitFor({ state: 'attached' })
    } finally { await close() }
  })
}

for (const [theme, locale, retry] of [['light', 'en', 'Try again'], ['dark', 'zh-CN', '重试']]) {
  test(`a Project list says when the current original cannot be told, shows no earlier text, and opens it on retry (${theme}, 390px)`, async () => {
    const { page, fixture, close, shot } = await open('/library/items/paper?from=project&projectId=p1&original=1', { theme, locale, width: 390, height: 844, failOriginal: 503, text: { text: 'other_version', text_snapshot_id: null, other_text: true } })
    try {
      await page.getByRole('alert').waitFor(); await shot(`project-original-failed-${theme}`)
      assert.equal(await page.getByText('The extracted text version.').count(), 0)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      fixture.state.failOriginal = null
      const button = page.getByRole('button', { name: retry, exact: true })
      assert.ok((await button.boundingBox()).height >= 44, 'the retry is a touch target')
      await button.click()
      await ink(page, 1); await page.getByText(/Second edition, page 1/).waitFor({ state: 'attached' })
      assert.doesNotMatch(page.url(), /[?&](pdf|version)=/); await shot(`project-original-retried-${theme}`)
    } finally { await close() }
  })
}

for (const [theme, locale, retry] of [['light', 'en', 'Try again'], ['dark', 'zh-CN', '重试']]) {
  test(`a Project list drops the earlier text when watching for a PDF being fetched fails, and opens the PDF on retry (${theme}, 390px)`, async () => {
    const { page, fixture, close, shot } = await open('/library/items/paper?from=project&projectId=p1&original=1', { theme, locale, width: 390, height: 844, text: { original: null, fetch: 'pending' } })
    try {
      await page.getByText('The extracted text version.').waitFor(); await shot(`project-fetching-${theme}`)
      fixture.state.failOriginal = 503
      await page.getByRole('alert').filter({ hasText: 'Temporarily unavailable' }).waitFor(); await shot(`project-fetching-failed-${theme}`)
      assert.equal(await page.getByText('The extracted text version.').count(), 0)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      Object.assign(fixture.state, { failOriginal: null, text: { text: 'other_version', text_snapshot_id: null, other_text: true } })
      await page.getByRole('button', { name: retry, exact: true }).click()
      await ink(page, 1); await page.getByText(/Second edition, page 1/).waitFor({ state: 'attached' })
      assert.doesNotMatch(page.url(), /[?&](pdf|version)=/); await shot(`project-fetching-opened-${theme}`)
    } finally { await close() }
  })
}

const sum = list => list.reduce((total, size) => total + size, 0)
/** How often the bytes of a file were asked for. */
const reads = state => state.calls.filter(call => /\/content\?/.test(call)).length
const megabytes = size => `${(size / 1e6).toFixed(2)} MB`

test('a file of over 100 MB opens, and shows a page far inside, after a small part of it was read', async () => {
  const { page, fixture: { state }, close, shot } = await open('/artifacts/large')
  try {
    const size = largeFile().length
    assert.ok(size > 100e6)
    await pageShown(page, 1); await ink(page, 1); await page.waitForLoadState('networkidle')
    const first = sum(state.sent)
    await page.getByRole('textbox', { name: 'Go to page' }).fill('300'); await page.keyboard.press('Enter'); await pageShown(page, 300); await ink(page, 300)
    await page.waitForLoadState('networkidle'); await shot('large-page-300')
    const far = sum(state.sent)
    console.log(`read of ${megabytes(size)}: ${megabytes(first)} with page 1 (${state.sent.length} requests in all), ${megabytes(far)} with page 300`)
    assert.ok(first < 5e6, megabytes(first)); assert.ok(far < 9e6, megabytes(far))
    assert.ok(Math.max(...state.sent) < 2e6, 'no request takes the file as a whole')
  } finally { await close() }
})

test('someone who loses access while reading sees the document close, once and without being asked again', async () => {
  const { page, fixture: { state }, close, shot } = await open('/artifacts/large', { theme: 'light' })
  try {
    await ink(page, 1); await page.waitForLoadState('networkidle')
    state.fail = 404
    const before = reads(state)
    await page.getByRole('textbox', { name: 'Go to page' }).fill('400'); await page.keyboard.press('Enter')
    await page.getByRole('alert').getByText('You cannot open this PDF').waitFor(); await shot('access-lost-light')
    assert.equal(await page.locator('.rainver-pdf canvas').count(), 0)
    const asked = reads(state)
    await page.waitForTimeout(3500)
    assert.equal(reads(state), asked, 'nothing is asked again')
    assert.ok(asked - before < 8, `${asked - before} requests`)
  } finally { await close() }
})

for (const [theme, width, locale, notice, again] of [['dark', 1280, 'en', /Part of this PDF could not be loaded/, 'Load again'], ['light', 390, 'zh-CN', /一部分未能加载/, '重新加载']]) {
  test(`pages that were read stay when the server fails, and the rest loads when asked (${theme}, ${width}px)`, async () => {
    const { page, fixture: { state }, close, shot } = await open('/artifacts/large', { theme, width, height: 844, locale })
    try {
      await ink(page, 1); await page.waitForLoadState('networkidle')
      await page.locator('.rainver-pdf').evaluate(element => { element.dataset.same = 'yes' })
      state.fail = 503
      const input = page.locator('.rainver-pdf form input').first()
      await input.fill('200'); await page.keyboard.press('Enter')
      await page.getByText(notice).waitFor(); await shot(`stalled-${theme}-${width}`)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      const button = page.getByRole('button', { name: again })
      if (width < 768) assert.ok((await button.boundingBox()).height >= 44)
      const failed = reads(state)
      await page.waitForTimeout(3000); assert.equal(reads(state), failed, 'a person decides after the third attempt')
      await input.fill('1'); await page.keyboard.press('Enter'); await ink(page, 1)
      state.fail = null; await button.click()
      await input.fill('200'); await page.keyboard.press('Enter'); await ink(page, 200)
      assert.equal(await page.getByText(notice).count(), 0)
      assert.equal(await page.locator('.rainver-pdf').getAttribute('data-same'), 'yes', 'the document was not opened again')
    } finally { await close() }
  })
}

for (const [theme, width] of [['dark', 1280], ['light', 1280], ['dark', 390], ['light', 390]]) {
  test(`pictures, sound, video and text open in the page, and anything else is a download (${theme}, ${width}px)`, async () => {
    const { page, fixture: { state }, close, shot } = await open('/artifacts/picture', { theme, width, height: 844 })
    const fits = async name => { assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name); await shot(`inline-${name}-${theme}-${width}`) }
    const go = id => page.goto(`${baseUrl}/spaces/${spaceId}/artifacts/${id}`)
    try {
      await page.waitForFunction(() => document.querySelector('section[aria-label="Tide pool.png"] img')?.naturalWidth === 8); await fits('picture')
      const download = page.waitForEvent('download'); await page.getByRole('button', { name: 'Download' }).click(); assert.equal((await download).suggestedFilename(), 'Synthetic.pdf')
      await go('sound'); await page.waitForFunction(() => document.querySelector('audio')?.duration === 1); await fits('sound')
      await go('film'); await page.waitForFunction(() => document.querySelector('video')?.videoWidth === 64); await fits('film')
      await go('page'); await page.getByText('<h1 onclick="ran()">A saved page</h1>').waitFor(); await fits('text')
      assert.equal(await page.evaluate(() => window.ran), undefined); assert.notEqual(await page.title(), 'ran')
      await go('letter'); await page.getByText(/cannot be shown here/).waitFor(); await fits('download-only')
      assert.equal(await page.locator('iframe, embed, object').count(), 0)
      // Access lost: the sound closes, and says why.
      await go('sound'); await page.waitForFunction(() => document.querySelector('audio')?.duration === 1)
      state.fail = 404; await page.evaluate(() => document.querySelector('audio').load())
      await page.getByText('You cannot open this file').waitFor(); assert.equal(await page.locator('audio').count(), 0)
    } finally { await close() }
  })
}

const uploading = (received, over = {}) => ({ upload_id: 'u1', state: 'receiving', file_name: 'On its way.pdf', byte_size: largeFile().length, received_bytes: received, media_type: null, failure_code: null, expires_at: now, receipt: null, ...over })

for (const [theme, width] of [['dark', 1280], ['light', 390]]) {
  test(`an upload read on another device waits for its bytes and goes on at its committed address (${theme}, ${width}px)`, async () => {
    const { page, fixture: { state }, close, shot } = await open('/artifacts/uploads/none', { theme, width, height: 844 })
    try {
      const bytes = largeFile(), size = bytes.length, receipt = { file_id: 'f', version_id: 'v9', ordinal: 1, use: { kind: 'project_document', id: 'large' }, open_path: '/artifacts/large?version=v9' }
      state.upload = { bytes, state: uploading(Math.floor(size / 4)) }
      await page.goto(`${baseUrl}/spaces/${spaceId}/artifacts/uploads/u1`)
      await page.getByRole('status').filter({ hasText: 'Still uploading' }).waitFor(); await page.locator('.rainver-pdf').waitFor(); await shot(`upload-waiting-${theme}-${width}`)
      assert.equal(await page.getByRole('alert').count(), 0, 'missing bytes are no damage')
      state.upload.state = uploading(size, { state: 'verifying' })
      await ink(page, 1); await page.locator('.rainver-pdf').evaluate(element => { element.dataset.same = 'yes' }); await shot(`upload-open-${theme}-${width}`)
      state.upload.state = uploading(size, { state: 'committed', media_type: 'application/pdf', receipt })
      await page.getByText('The upload is finished and the file is saved.').waitFor()
      const input = page.locator('.rainver-pdf form input').first()
      await input.fill('500'); await page.keyboard.press('Enter'); await ink(page, 500); await shot(`upload-committed-${theme}-${width}`)
      assert.equal(await page.locator('.rainver-pdf').getAttribute('data-same'), 'yes', 'the document was not opened again')
      assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, `/spaces/${spaceId}/artifacts/large?version=v9`)
      assert.ok(state.calls.includes('GET /artifacts/large/content?version_id=v9'))
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      state.upload = null
      await page.goto(`${baseUrl}/spaces/${spaceId}/artifacts/uploads/u1`); await page.getByText('The upload has ended').waitFor(); await shot(`upload-ended-${theme}-${width}`)
    } finally { await close() }
  })
}

for (const [how, move] of [['goes to a later part', audio => { audio.currentTime = 1700 }], ['is loaded again', audio => { audio.currentTime = 1700; audio.load() }]]) {
  test(`a sound followed from another device goes on at its saved address when it ${how}`, async () => {
    const { page, fixture: { state }, close, shot } = await open('/artifacts/uploads/none', { width: 390, height: 844, theme: 'light' })
    try {
      const all = { file_name: 'Field recording.wav', byte_size: recording.length, media_type: 'audio/wav' }
      state.upload = { bytes: recording, state: uploading(recording.length, { ...all, state: 'received' }) }
      await page.goto(`${baseUrl}/spaces/${spaceId}/artifacts/uploads/u1`)
      await page.waitForFunction(() => document.querySelector('audio')?.duration === 1800)
      await page.locator('audio').evaluate(element => { element.dataset.same = 'yes' })
      state.upload.state = uploading(recording.length, { ...all, state: 'committed', receipt: { file_id: 'f', version_id: 'v9', ordinal: 1, use: { kind: 'project_document', id: 'recording' }, open_path: '/artifacts/recording?version=v9' } })
      await page.getByText('The upload is finished and the file is saved.').waitFor()
      assert.match(await page.locator('audio').getAttribute('src'), /uploads\/u1/, 'it is not started again without need')
      await page.locator('audio').evaluate(move)
      await page.waitForFunction(() => { const audio = document.querySelector('audio'); return audio?.dataset.same === 'yes' && /\/artifacts\/recording\/content/.test(audio.src) && audio.readyState >= 2 && audio.duration === 1800 && !audio.error })
      if (how.startsWith('goes')) assert.ok(await page.locator('audio').evaluate(audio => audio.currentTime) >= 1690)
      assert.equal(await page.getByRole('alert').count(), 0); await shot(`upload-sound-${how.split(' ')[0]}`)
    } finally { await close() }
  })
}

for (const [theme, width, locale] of [['light', 1280, 'en'], ['dark', 390, 'zh-CN'], ['light', 900, 'zh-CN']]) {
  test(`a file chosen on the PhD page is read from this device while it uploads, and stays open when it is saved (${theme}, ${width}px)`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 844 }, serviceWorkers: 'block', hasTouch: width < 600 })
    const shot = name => shots && page.screenshot({ path: join(shots, `${name}.png`) }), zh = locale === 'zh-CN'
    try {
      await page.addInitScript(([locale, theme]) => { localStorage.setItem('rainver:locale', locale); localStorage.setItem('rainver:theme', theme) }, [locale, theme])
      const phd = phdWorkbench(locale), bytes = textPdf('Local'), project = phd.project.id, calls = []
      let received = 0, saved = false, hold = null
      const document = { ...artifact, id: 'saved', space_id: workbenchSpace.id, project_id: project, title: 'Proposal.pdf', has_cover: true }
      const state = () => ({ upload_id: 'u1', state: saved ? 'committed' : received < bytes.length ? 'receiving' : 'received', file_name: 'Proposal.pdf', byte_size: bytes.length, received_bytes: received, media_type: null, failure_code: null, expires_at: now, receipt: null })
      const receipt = { file_id: 'f', version_id: 'v1', ordinal: 1, use: { kind: 'project_document', id: 'saved' }, open_path: '/artifacts/saved?version=v1' }
      await mockWorkbench(page, locale, { ...phd.options, extra: async (path, request, url) => {
        calls.push(`${request.method()} ${path}`)
        if (path === '/actions/file.upload.begin') return { status: 'succeeded', data: { upload_id: 'u1', upload_path: '/api/v1/files/uploads/u1', chunk_bytes: 4096, expires_at: now } }
        // What it has so far is asked before anything is sent.
        if (path === '/files/uploads/u1' && request.method() === 'HEAD') return { fulfill: { status: 200, headers: { 'Upload-Offset': String(received), 'Upload-Length': String(bytes.length) } } }
        if (path === '/files/uploads/u1' && request.method() === 'PATCH') { if (received) await hold; received = Math.min(bytes.length, received + 4096); return { fulfill: { status: 204, headers: { 'Upload-Offset': String(received) } } } }
        if (path === '/files/uploads/u1') return state()
        if (path === '/actions/file.upload.commit') { saved = true; return { status: 'succeeded', data: receipt } }
        if (path === '/artifacts') return { items: saved ? [document] : [], total: saved ? 1 : 0, limit: 50, offset: 0 }
        if (path === '/artifacts/saved') return document
        if (path === '/artifacts/saved/cover') return { fulfill: { status: 200, contentType: 'image/png', body: png } }
        return phd.options.extra(path, request, url)
      } })
      // Registered last, so it answers first: these come in parts.
      await page.route('**/api/v1/artifacts/saved/content*', route => { calls.push('part of the saved file'); return serveBytes(route, bytes) })
      let release; hold = new Promise(resolve => { release = resolve })
      await page.goto(`${baseUrl}/spaces/${workbenchSpace.id}/projects/${project}/plugins/${phd.options.data[project] ? 'phd_application' : ''}/materials?view=originals`)
      await page.getByLabel(zh ? '本地文件' : 'Local file').setInputFiles({ name: 'Proposal.pdf', mimeType: 'application/pdf', buffer: bytes })
      await page.getByRole('button', { name: zh ? '上传文档' : 'Upload document' }).click()
      const read = page.getByRole('button', { name: zh ? '边上传边阅读' : 'Read while it uploads' })
      await read.waitFor(); await shot(`phd-uploading-${theme}-${width}`)
      if (width < 768) assert.ok((await read.boundingBox()).height >= 44)
      await read.click()
      await ink(page, 1); await page.getByText(/Local edition, page 1/).waitFor({ state: 'attached' })
      await page.locator('.rainver-pdf').evaluate(element => { element.dataset.same = 'yes' }); await shot(`phd-reading-upload-${theme}-${width}`)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      assert.ok(!calls.some(call => /uploads\/u1\/content|part of/.test(call)), 'read from this device')
      release()
      await page.getByText(zh ? '上传完成，文件已保存。' : 'The upload is finished and the file is saved.').waitFor()
      const input = page.locator('.rainver-pdf form input').first()
      await input.fill('7'); await page.keyboard.press('Enter'); await ink(page, 7)
      assert.equal(await page.locator('.rainver-pdf').getAttribute('data-same'), 'yes', 'the document was not opened again')
      assert.equal(new URL(page.url()).searchParams.get('version'), 'v1')
      await page.locator('header a, a').filter({ hasText: zh ? '打开项目' : 'Open Project' }).first().click()
      await page.getByText('Proposal.pdf').waitFor()
      await page.waitForFunction(() => document.querySelector('[data-testid="file-cover"] img')?.naturalWidth > 0); await shot(`phd-list-${theme}-${width}`)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    } finally { await page.close() }
  })
}

for (const [theme, width] of [['dark', 1280], ['light', 900], ['light', 390]]) {
  test(`a list of files shows the first page of a PDF, or an icon (${theme}, ${width}px)`, async () => {
    const { page, close, shot } = await open('/artifacts', { theme, width, height: 844 })
    try {
      await page.waitForFunction(() => document.querySelector('[data-testid="file-cover"] img')?.naturalWidth > 0)
      assert.equal(await page.locator('[data-testid="file-cover"]').count(), 2)
      assert.equal(await page.locator('[data-testid="file-cover"] img').count(), 1)
      await page.locator('[data-testid="file-cover"]').first().scrollIntoViewIfNeeded()
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)); await shot(`list-covers-${theme}-${width}`)
    } finally { await close() }
  })
}
