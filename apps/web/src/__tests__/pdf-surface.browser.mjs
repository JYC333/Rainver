import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { build } from 'vite'

// What a host gets from the open document, measured against pdf.js itself: the viewer alone, built for this check, with the
// pdf.js files of the built app.
const web = join(import.meta.dirname, '../..'), types = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html' }
const pages = [{ rotate: 0 }, { rotate: 90 }, { rotate: 0, box: '100 50 500 700' }, { rotate: 270 }, { rotate: 0 }, { rotate: 180 }, { rotate: 0, unit: 2 }, { rotate: 0 }]
/** Pages with labels i, ii, 1, 2 …; some are turned, one has its corner elsewhere and one has units of 2 points. */
function file() {
  let out = '%PDF-1.7\n'; const offsets = []
  const object = body => { offsets.push(out.length); out += `${offsets.length} 0 obj\n${body}\nendobj\n` }
  object('<< /Type /Catalog /Pages 2 0 R /PageLabels << /Nums [0 << /S /r >> 2 << /S /D >>] >> >>')
  object(`<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, n) => `${3 + n} 0 R`).join(' ')}] >>`)
  for (const { rotate, box, unit } of pages) object(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]${box ? ` /CropBox [${box}]` : ''}${unit ? ` /UserUnit ${unit}` : ''} /Rotate ${rotate} >>`)
  const xref = out.length
  out += `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n${offsets.map(at => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

let browser, server, address, out
before(async () => {
  out = await mkdtemp(join(tmpdir(), 'pdf-surface-'))
  await build({ root: web, configFile: false, logLevel: 'error', publicDir: false, build: { outDir: out, emptyOutDir: true, minify: false, rollupOptions: { input: join(import.meta.dirname, 'pdf-surface.entry.tsx'), output: { entryFileNames: 'entry.js' } } } })
  const styles = (await readdir(join(web, 'dist/assets'))).filter(name => name.endsWith('.css')).map(name => `<link rel="stylesheet" href="/assets/${name}">`).join('')
  server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, 'http://x')
    if (pathname === '/') return response.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html>${styles}<div id="root" style="height:600px"></div><script type="module" src="/entry.js"></script>`)
    if (pathname.endsWith('.pdf')) return response.end(file())
    const found = await readFile(join(out, pathname)).catch(() => readFile(join(web, 'dist', pathname))).catch(() => null)
    response.writeHead(found ? 200 : 404, { 'content-type': types[extname(pathname)] ?? 'application/octet-stream' }).end(found ?? '')
  }).listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  address = `http://127.0.0.1:${server.address().port}/`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => { await browser?.close(); server?.close(); if (out) await rm(out, { recursive: true, force: true }) })

for (const width of [1280, 390]) {
  test(`the surface knows its pages, goes to a place and tells where the reader is (${width}px)`, async () => {
    const page = await browser.newPage({ viewport: { width, height: 700 } })
    page.setDefaultTimeout(12_000)
    try {
      await page.goto(address); await page.waitForFunction(() => window.open && window.surfaces)
      await page.evaluate(() => window.open('/one.pdf')); await page.waitForFunction(() => window.surfaces.length === 1)
      await page.waitForFunction(() => window.surfaces[0].pageLabel(1) !== null)
      assert.deepEqual(await page.evaluate(async () => {
        const surface = window.surfaces[0]
        return { count: surface.pageCount, labels: [0, 1, 2, 4].map(surface.pageLabel), boxes: await Promise.all([1, 2, 5, 6].map(surface.pageBox)) }
      }), { count: 8, labels: ['i', 'ii', '1', '3'], boxes: [{ view: [0, 0, 612, 792], rotate: 90, user_unit: 1 }, { view: [100, 50, 500, 700], rotate: 0, user_unit: 1 }, { view: [0, 0, 612, 792], rotate: 180, user_unit: 1 }, { view: [0, 0, 612, 792], rotate: 0, user_unit: 2 }] })

      // The marked corner of a rectangle comes under the top edge of the window, however its page is turned.
      for (const [page_index, rect] of [0, 1, 2, 3, 5, 6].map(index => [index, [200, 300, 260, 320]])) {
        const at = await page.evaluate(async ({ page_index, rect }) => {
          const surface = window.surfaces[0]; surface.goTo({ page_index, rect })
          await new Promise(resolve => setTimeout(resolve, 400))
          const box = document.querySelector('.rainver-pdf [role="region"]').getBoundingClientRect(), shown = document.querySelector(`.page[data-page-number="${page_index + 1}"]`)
          const area = shown.getBoundingClientRect(), style = getComputedStyle(shown), left = area.left + parseFloat(style.borderLeftWidth), top = area.top + parseFloat(style.borderTopWidth)
          const { view: [x1, y1, x2, y2], rotate } = await surface.pageBox(page_index), wide = rotate % 180 ? y2 - y1 : x2 - x1, scale = shown.clientWidth / wide
          // The rectangle in the turned page, worked out here on its own.
          const corners = [[rect[0], rect[1]], [rect[2], rect[3]]].map(([x, y]) => rotate === 90 ? [y - y1, x - x1] : rotate === 270 ? [y2 - y, x2 - x] : rotate === 180 ? [x2 - x, y - y1] : [x - x1, y2 - y])
          return { fromTop: top + Math.min(corners[0][1], corners[1][1]) * scale - box.top, fromLeft: left + Math.min(corners[0][0], corners[1][0]) * scale - box.left, height: box.height, width: box.width, place: surface.place() }
        }, { page_index, rect })
        assert.ok(at.fromTop >= 10 && at.fromTop < 60, `page ${page_index + 1}: ${at.fromTop} px from the top`)
        assert.ok(at.fromLeft >= 0 && at.fromLeft < at.width, `page ${page_index + 1}: ${at.fromLeft} px from the left`)
        assert.equal(at.place.page_index, page_index)
      }

      // A jump is over only when the place is where it led.
      for (const place of [{ page_index: 6, x: 0, y: 600 }, { page_index: 1 }, { page_index: 1 }, { page_index: 4, rect: [200, 300, 260, 320] }]) {
        assert.deepEqual(await page.evaluate(async place => { const surface = window.surfaces[0]; return [await surface.goTo(place), surface.place().page_index] }, place), [true, place.page_index])
      }

      const progress = await page.evaluate(async () => {
        const surface = window.surfaces[0], box = document.querySelector('.rainver-pdf [role="region"]'), heard = [], stop = surface.onPlace(place => heard.push(place.progress))
        const seen = []
        for (const share of [0, 0.25, 0.5, 0.75, 1]) { box.scrollTop = share * (box.scrollHeight - box.clientHeight); await new Promise(resolve => setTimeout(resolve, 300)); seen.push(surface.place().progress) }
        stop(); const told = heard.length; box.scrollTop = 0; await new Promise(resolve => setTimeout(resolve, 300))
        const first = [...document.querySelectorAll('.page')][0].getBoundingClientRect()
        return { seen, told, after: heard.length, start: surface.place().progress, expected: Math.min(1, (box.getBoundingClientRect().bottom - first.top) / first.height) / surface.pageCount }
      })
      assert.deepEqual([...progress.seen].sort((a, b) => a - b), progress.seen, 'it grows while reading on')
      assert.equal(progress.seen.at(-1), 1, 'the end is the end')
      if (width === 1280) assert.ok(Math.abs(progress.start - progress.expected) < 0.01, `${progress.start} is not ${progress.expected}`)
      assert.ok(progress.told > 0); assert.equal(progress.after, progress.told)

      await page.evaluate(() => window.surfaces[0].goTo({ page_index: 3, x: 500, y: 400 }))
      await page.waitForFunction(() => window.surfaces[0].place().page_index === 3)
      // A place that was told can be gone back to.
      const [kept, back] = await page.evaluate(async () => {
        const surface = window.surfaces[0], kept = surface.place(), rest = () => new Promise(resolve => setTimeout(resolve, 400))
        surface.goTo({ page_index: 0 }); await rest(); surface.goTo(kept); await rest()
        return [kept, surface.place()]
      })
      assert.equal(back.page_index, kept.page_index); assert.ok(Math.abs(back.x - kept.x) <= 3 && Math.abs(back.y - kept.y) <= 3, JSON.stringify([kept, back]))

      // Nobody gets anywhere while no page is in view, and the place stays the one that was seen.
      assert.deepEqual(await page.evaluate(async () => {
        const surface = window.surfaces[0], root = document.querySelector('#root'), before = surface.place().page_index
        root.style.display = 'none'
        const hidden = [await surface.goTo({ page_index: 6 }), await surface.goTo({ page_index: 5, x: 0, y: 600 }), surface.place().page_index === before]
        root.style.display = ''
        return [...hidden, await surface.goTo({ page_index: 3, x: 500, y: 400 }), surface.place().page_index]
      }), [false, false, true, true, 3])

      await page.evaluate(() => window.surfaces[0].openFind()); await page.getByRole('search').waitFor()
      await page.evaluate(() => window.open('/two.pdf')); await page.waitForFunction(() => window.surfaces.length === 3)
      assert.deepEqual(await page.evaluate(() => { const [old, none, next] = window.surfaces; const before = document.querySelector('.rainver-pdf form input').value; old.goTo({ page_index: 4 }); return [none, next === old, old.place().page_index, before] }), [null, false, 3, '1'])
    } finally { await page.close() }
  })
}
