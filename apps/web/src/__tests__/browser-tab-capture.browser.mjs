import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { BrowserPageExchangeSchema } from '@rainver/protocol'

// A server from before masked capture (9e9469592): its strict exchange has no masked_capture field and it advertises only
// supports_capture, which extension 0.8.2 and later do not act on.
const OlderExchangeSchema = BrowserPageExchangeSchema.omit({ masked_capture: true })

test('the installed extension captures only the shared tab, in front or not, with sensitive fields blacked out', { timeout: 180_000 }, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'rainver-capture-test-'))
  let server, context
  t.after(async () => {
    await context?.close()
    server?.closeAllConnections()
    if (server?.listening) await new Promise(resolve => server.close(resolve))
    await rm(temp, { recursive: true, force: true })
  })
  const extension = join(temp, 'extension')
  await cp(new URL('../../../browser-extension/', import.meta.url), extension, { recursive: true })
  const manifestPath = join(extension, 'manifest.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  assert.deepEqual(manifest.permissions, ['activeTab', 'scripting', 'storage', 'tabCapture'])
  // The toolbar gesture that grants activeTab is outside Playwright. This temporary copy instead holds every site, and
  // Chromium's allowlisted-extension switch stands in for the tab-capture grant on every tab, including the Rainver
  // tab: target isolation must come from the extension's own checks. browser-tab-background.browser.mjs covers the
  // real gesture and a hidden tab.
  manifest.host_permissions = ['<all_urls>']
  await writeFile(manifestPath, JSON.stringify(manifest))
  // An unpacked extension's id is derived from its absolute path.
  const extensionId = [...createHash('sha256').update(extension).digest('hex').slice(0, 32)]
    .map(digit => String.fromCharCode(97 + parseInt(digit, 16))).join('')
  // Test hooks around the frame grab let the page change exactly while the frame is taken.
  const panelPath = join(extension, 'panel.js')
  const panelSource = await readFile(panelPath, 'utf8')
  const captureCall = '      const frame = await grab();\n'
  assert.equal(panelSource.split(captureCall).length, 2)
  await writeFile(panelPath, panelSource.replace(captureCall,
    '      await globalThis.beforeCapture?.(tabId);\n' + captureCall + '      await globalThis.afterCapture?.(tabId);\n'))

  const fixture = await readFile(new URL('./fixtures/browser-capture.html', import.meta.url))
  let pending, older = false
  const rejected = [], polls = []
  server = createServer(async (request, response) => {
    if (!request.url.startsWith('/api/v1/browser-page/exchange')) {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      // The Rainver tab is cyan, so any capture of it is visible in the pixels.
      return response.end(request.url === '/capture' ? fixture : '<body style="margin:0;background:rgb(0,255,255)">Rainver</body>')
    }
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const payload = JSON.parse(Buffer.concat(chunks))
    if (!(older ? OlderExchangeSchema : BrowserPageExchangeSchema).safeParse(payload).success) {
      rejected.push(payload)
      pending?.resolve({ status: 'relay_rejected' })
      pending = undefined
      response.writeHead(422, { 'Content-Type': 'application/json' })
      return response.end('{}')
    }
    let data = { command: null }
    if (payload.select) Object.assign(data, { supports_interaction: true, supports_interaction_feedback: true,
      supports_focused_field: true, supports_focused_field_poll: true, supports_wide_occurrence: true,
      supports_continuation: true, supports_wait: true, supports_capture: true, ...(!older && { supports_masked_capture: true }) })
    else if (payload.disconnect) {
      if (pending?.delivered) pending.resolve({ status: 'disconnected' })
      pending = undefined
    } else if (pending && payload.result?.id === pending.command.id) {
      pending.resolve(payload.result.outcome)
      pending = undefined
    } else if (!payload.result) {
      polls.push(payload)
      // Like the server, a capture reaches only a poll that declares masked capture.
      if (pending && !pending.delivered && (pending.command.input.action !== 'capture' || payload.masked_capture)) {
        data = { command: pending.command }
        pending.delivered = true
      }
    }
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(data))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const origin = 'http://127.0.0.1:' + port
  const targetOrigin = 'http://localhost:' + port
  context = await chromium.launchPersistentContext(join(temp, 'profile'), { channel: 'chromium', headless: true,
    viewport: null, args: ['--window-size=1200,800', '--disable-extensions-except=' + extension, '--load-extension=' + extension,
      '--allowlisted-extension-id=' + extensionId] })
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker')
  const relay = context.pages()[0] ?? await context.newPage()
  await relay.goto(origin)
  const target = await context.newPage()
  await target.goto(targetOrigin + '/capture')
  const tabId = await worker.evaluate(async ({ server, url }) => {
    await chrome.storage.local.set({ browserBinding: { server, token: 'a'.repeat(64) } })
    return (await chrome.tabs.query({ url }))[0].id
  }, { server: origin, url: target.url() })
  const newPanel = context.waitForEvent('page')
  await worker.evaluate(tabId => chrome.windows.create({ url: chrome.runtime.getURL('panel.html#' + tabId), type: 'popup' }), tabId)
  const panel = await newPanel
  await panel.getByText('Sharing this tab. Keep this window open.').waitFor()
  const command = input => {
    assert.equal(pending, undefined)
    return new Promise(resolve => { pending = { command: { id: crypto.randomUUID(), context_id: 'run-launch', input }, resolve } })
  }
  const capture = () => command({ action: 'capture' })
  const front = async page => {
    await page.bringToFront()
    await worker.evaluate(async url => {
      const [tab] = await chrome.tabs.query({ url })
      await chrome.tabs.update(tab.id, { active: true })
    }, page.url())
  }

  // Decode the returned image in a browser and sample it at CSS positions of the target viewport.
  async function pixels(result, points) {
    const viewport = await target.evaluate(() => ({ width: innerWidth, height: innerHeight }))
    return relay.evaluate(async ({ image, viewport, points }) => {
      const bitmap = await createImageBitmap(await (await fetch(`data:${image.mime_type};base64,${image.data}`)).blob())
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      const context = canvas.getContext('2d')
      context.drawImage(bitmap, 0, 0)
      const scale = bitmap.width / viewport.width
      return Object.fromEntries(Object.entries(points).map(([name, [x, y]]) =>
        [name, [...context.getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1).data.slice(0, 3)]]))
    }, { image: result.image, viewport, points })
  }
  const near = (actual, expected) => actual.every((value, index) => Math.abs(value - expected[index]) <= 24)

  await front(target)
  await target.getByRole('button', { name: 'Create' }).click()
  await target.locator('#editor').click()
  const shot = await capture()
  assert.equal(shot.status, 'image', JSON.stringify({ ...shot, image: undefined }))
  assert.equal(shot.image.mime_type, 'image/png')
  assert.ok(shot.image.width > 600 && shot.image.width <= 2000 && shot.image.height > 300)
  assert.ok(shot.masked >= 8)
  if (process.env.BROWSER_CAPTURE_SHOT) await writeFile(process.env.BROWSER_CAPTURE_SHOT, Buffer.from(shot.image.data, 'base64'))
  // Bottom-right corners inside each box, clear of text and of the 2 px mask margin.
  const at = (left, top, height, width = 160) => [left + width - 8, top + height - 8]
  const sample = await pixels(shot, {
    brand: at(0, 0, 100), title: at(220, 20, 40), editor: at(440, 20, 80), menu: at(660, 20, 80),
    password: at(0, 140, 40), key: at(220, 140, 40), shadow: at(440, 140, 40), frame: at(660, 140, 80),
    card: at(0, 240, 40), loginUser: at(220, 240, 40), linkedUser: at(0, 320, 40), billingUser: at(220, 320, 40),
    chart: at(660, 240, 80), svgField: at(440, 240, 40, 200), mathField: at(440, 320, 40, 200), page: [1000, 400],
    svgSecret: at(0, 400, 40), svgGroup: at(220, 400, 40), svgShape: at(420, 400, 40), mathSecret: at(600, 400, 40),
  })
  // The page, an ordinary field, an editor and an open menu stay visible.
  assert.ok(near(sample.brand, [255, 0, 0]), JSON.stringify(sample))
  assert.ok(near(sample.title, [255, 255, 0]), JSON.stringify(sample))
  assert.ok(near(sample.editor, [0, 160, 0]), JSON.stringify(sample))
  assert.ok(near(sample.menu, [255, 128, 0]), JSON.stringify(sample))
  assert.ok(near(sample.page, [255, 255, 255]), JSON.stringify(sample))
  // SVG drawings stay visible; the shadow root check skips their non-HTML elements, yet SVG and MathML elements that
  // are explicitly sensitive fields, and HTML fields inside a foreignObject or MathML text, are masked.
  assert.ok(near(sample.chart, [128, 0, 255]), JSON.stringify(sample))
  assert.ok(near(sample.svgShape, [128, 0, 255]), JSON.stringify(sample))
  // Password, sensitive-name, closed-shadow, payment, guarded-form and embedded content are blacked out, including
  // ordinary fields of forms whose password is associated from outside or whose payment autofill has a section.
  for (const name of ['password', 'key', 'shadow', 'frame', 'card', 'loginUser', 'linkedUser', 'billingUser', 'svgField', 'mathField',
    'svgSecret', 'svgGroup', 'mathSecret']) {
    assert.deepEqual(sample[name], [0, 0, 0], name + ' ' + JSON.stringify(sample))
  }
  // Polls declare masked capture only to a server that advertised it, and never the unverified capture field.
  assert.ok(polls.length && polls.every(payload => payload.masked_capture === true && payload.capture === undefined))

  // Another tab in front of the shared one: the shared tab is captured, not the (cyan) Rainver tab the extension could
  // also capture here, and the Rainver tab stays in front.
  await front(relay)
  const behind = await capture()
  assert.equal(behind.status, 'image', JSON.stringify({ ...behind, image: undefined }))
  const behindSample = await pixels(behind, { brand: at(0, 0, 100), password: at(0, 140, 40), page: [1000, 400] })
  assert.ok(near(behindSample.brand, [255, 0, 0]) && near(behindSample.page, [255, 255, 255]), JSON.stringify(behindSample))
  assert.deepEqual(behindSample.password, [0, 0, 0])
  assert.equal(await worker.evaluate(async url => (await chrome.tabs.query({ url }))[0].active, relay.url()), true)
  await front(target)
  // A page that keeps scrolling while the browser captures is refused rather than masked at stale positions.
  await target.evaluate(() => {
    const step = () => { scrollBy(0, 1); globalThis.scrolling = requestAnimationFrame(step) }
    step()
  })
  assert.deepEqual(await capture(), { status: 'capture_refused', reason: 'page_unstable' })
  await target.evaluate(() => { cancelAnimationFrame(globalThis.scrolling); scrollTo(0, 0) })
  const again = await capture()
  assert.equal(again.status, 'image')
  assert.deepEqual((await pixels(again, { password: [8, 172] })).password, [0, 0, 0])

  // A sensitive field that moves while the frame is taken and is back before the rescan: the scans around the capture
  // agree, but the frames in between did not, so nothing is returned. The page is left as it was.
  const moveField = (tabId, top) => chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', args: [top],
    func: top => new Promise(resolve => {
      document.getElementById('password').style.top = top
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    }) })
  await panel.evaluate(moveField => {
    const move = eval(moveField)
    globalThis.beforeCapture = tabId => move(tabId, '400px')
    globalThis.afterCapture = tabId => move(tabId, '')
  }, moveField.toString())
  assert.deepEqual(await capture(), { status: 'capture_refused', reason: 'page_unstable' })
  await panel.evaluate(() => { delete globalThis.beforeCapture; delete globalThis.afterCapture })
  assert.equal(await target.locator('rainver-capture-mask').count(), 0)
  assert.equal((await capture()).status, 'image')
  // A scan that cannot run is reported as such, not as a page change, whether it fails before the masks are painted or
  // while they are shown; the page is left without masks. The extension's isolated world is patched so that measuring
  // a field throws. While the masks are shown, the hook waits two painted frames, so the per-frame rescan runs before
  // the final one rather than racing it.
  const failScans = (tabId, when, settle = false) => chrome.scripting.executeScript({ target: { tabId }, args: [when, settle],
    func: (when, settle) => {
      globalThis.failScans = when
      if (!globalThis.failingScans) {
        globalThis.failingScans = true
        const measure = Element.prototype.getBoundingClientRect
        Element.prototype.getBoundingClientRect = function () {
          if (globalThis.failScans && this.id === 'password') throw new TypeError('scan failure')
          return measure.call(this)
        }
      }
      if (settle) return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    } })
  await panel.evaluate(failScans => { globalThis.failScans = eval(failScans) }, failScans.toString())
  // The failed stage and error name stay in the panel's console; only the protocol reason is sent.
  const failures = []
  const onConsole = async message => {
    if (message.text().startsWith('Rainver capture scan failed')) failures.push(await message.args()[1].jsonValue())
  }
  panel.on('console', onConsole)
  await panel.evaluate(tabId => failScans(tabId, true), tabId)
  assert.deepEqual(await capture(), { status: 'capture_refused', reason: 'cannot_mask' })
  assert.equal(await target.locator('rainver-capture-mask').count(), 0)
  await panel.evaluate(tabId => {
    failScans(tabId, false)
    globalThis.beforeCapture = tabId => failScans(tabId, true, true)
  }, tabId)
  assert.deepEqual(await capture(), { status: 'capture_refused', reason: 'cannot_mask' })
  await panel.evaluate(tabId => { delete globalThis.beforeCapture; return failScans(tabId, false) }, tabId)
  assert.equal(await target.locator('rainver-capture-mask').count(), 0)
  panel.off('console', onConsole)
  assert.deepEqual(failures, [{ stage: 'begin', error: 'TypeError' }, { stage: 'watch', error: 'TypeError' }])
  assert.equal((await capture()).status, 'image')
  // A stable full-viewport embed under the marker corner: its mask and the marker overlap and the image is released,
  // with both blacked out.
  await target.evaluate(() => {
    const cover = Object.assign(document.createElement('iframe'), { id: 'cover', srcdoc: "<body style='background:#f0f'>" })
    cover.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:100vh;border:0;z-index:10'
    document.body.append(cover)
    return new Promise(resolve => cover.onload = resolve)
  })
  const covered = await capture()
  assert.equal(covered.status, 'image', JSON.stringify({ ...covered, image: undefined }))
  const coveredSample = await pixels(covered, { marker: [4, 4], white: [12, 12], page: [1000, 400], brand: [100, 50] })
  for (const [name, value] of Object.entries(coveredSample)) assert.deepEqual(value, [0, 0, 0], name + ' ' + JSON.stringify(coveredSample))
  await target.evaluate(() => document.getElementById('cover').remove())
  // Without this capture's marker and black regions in the frame, the image is not released.
  const verified = await panel.evaluate(async () => {
    const { maskedImage } = await import('./capture.js')
    const canvas = new OffscreenCanvas(400, 200)
    const context = canvas.getContext('2d')
    context.fillStyle = '#fff'
    context.fillRect(0, 0, 400, 200)
    const snapshot = async () => createImageBitmap(await canvas.convertToBlob({ type: 'image/png' }))
    const blank = await snapshot()
    const marker = [0, 1].map(index => ({ x: index * 8, y: 0, width: 8, height: 8, white: index === 1 }))
    const scan = { viewport: { width: 400, height: 200 }, masks: [{ x: 100, y: 100, width: 50, height: 30 }], marker }
    const current = async () => maskedImage(await snapshot(), scan)
    const plain = await maskedImage(blank, scan)
    context.fillStyle = '#000'
    context.fillRect(100, 100, 50, 30)
    const masksOnly = await current()
    context.fillStyle = '#fff'
    context.fillRect(100, 100, 50, 30)
    context.fillStyle = '#000'
    context.fillRect(0, 0, 8, 8)
    const markerOnly = await current()
    context.fillRect(100, 100, 50, 30)
    const shown = await current()
    // A mask that covers the marker corner: the frame shows the white marker block above the black mask.
    const overlapping = { ...scan, masks: [{ x: 0, y: 0, width: 400, height: 200 }] }
    context.fillRect(0, 0, 400, 200)
    const allBlack = await maskedImage(await snapshot(), overlapping)
    context.fillStyle = '#fff'
    context.fillRect(8, 0, 8, 8)
    const overlap = await maskedImage(await snapshot(), overlapping)
    // At scale 1 the edge tolerance is 2 px (ceil(scale) + 1): the marker covers x < 16, y < 8, so mask pixels with
    // x < 18 and y < 10 are left to the marker blocks, whose own checks skip 2 px inside each block edge. A non-black
    // pixel within that band is tolerated; one just past it is not.
    const frame = async () => maskedImage(await snapshot(), overlapping)
    const probe = async (x, y, width, height) => {
      context.fillStyle = '#fff'
      context.fillRect(x, y, width, height)
      const result = await frame()
      context.fillStyle = '#000'
      context.fillRect(x, y, width, height)
      return result.image?.mime_type ?? result.reason
    }
    const boundary = {
      rightBand: await probe(16, 4, 2, 1), pastRight: await probe(18, 4, 1, 1),
      lowerBand: await probe(4, 8, 1, 2), pastLower: await probe(4, 10, 1, 1),
      seam: await probe(6, 2, 2, 4), insideBlack: await probe(5, 4, 1, 1),
    }
    context.fillStyle = '#fff'
    // White outside the marker corner is still a mask that was not painted.
    context.fillRect(60, 40, 20, 20)
    const leak = await maskedImage(await snapshot(), overlapping)
    return { plain, masksOnly, markerOnly, shown: shown.image?.mime_type, allBlack, overlap: overlap.image?.mime_type, boundary, leak }
  })
  const unbound = { reason: 'page_unstable' }
  assert.deepEqual(verified, { plain: unbound, masksOnly: unbound, markerOnly: unbound, shown: 'image/png',
    allBlack: unbound, overlap: 'image/png', leak: unbound, boundary: {
      rightBand: 'image/png', pastRight: 'page_unstable', lowerBand: 'image/png', pastLower: 'page_unstable',
      seam: 'image/png', insideBlack: 'page_unstable',
    } })

  // Page scans are counted in the extension's isolated world of the shared document, where captureScan runs: a scan
  // walks the DOM from captureScan itself (begin, end) or from the per-frame watcher while the masks are shown.
  const scanWalks = () => panel.evaluate(async tabId => (await chrome.scripting.executeScript({ target: { tabId },
    func: () => {
      const counts = globalThis.scanWalks ??= { direct: 0, watch: 0 }
      if (!globalThis.countingWalks) {
        globalThis.countingWalks = true
        const walker = Document.prototype.createTreeWalker
        Document.prototype.createTreeWalker = function (...args) {
          // One walk per scan starts at the document; shadow roots follow it.
          if (args[0] === document) counts[/\bat watch\b/.test(new Error().stack) ? 'watch' : 'direct']++
          return walker.apply(this, args)
        }
      }
      const result = { ...counts }
      Object.assign(counts, { direct: 0, watch: 0 })
      return result
    } }))[0].result, tabId)
  await scanWalks()
  // Removing the masks of a share that ended requires this capture's document and token and does not scan the page.
  const released = await panel.evaluate(async ({ tabId, origin }) => {
    const { captureScan } = await import('./capture.js')
    const [{ documentId }] = await chrome.scripting.executeScript({ target: { tabId }, func: () => {} })
    const scan = (mode, token, documentIds = [documentId]) => chrome.scripting.executeScript({ target: { tabId, documentIds },
      func: captureScan, args: [origin, 'password', mode, token] })
      .then(([result]) => result.result, error => ({ error: true }))
    const masks = async () => (await chrome.scripting.executeScript({ target: { tabId },
      func: () => document.querySelectorAll('rainver-capture-mask').length }))[0].result
    const begin = await scan('begin', 'synthetic')
    const shown = await masks()
    const otherToken = await scan('release', 'other')
    const otherDocument = await scan('release', 'synthetic', ['0'.repeat(32)])
    const kept = await masks()
    const own = await scan('release', 'synthetic')
    return { begun: Boolean(begin.masks), shown, otherToken, otherDocument, kept, own, left: await masks() }
  }, { tabId, origin: targetOrigin })
  assert.deepEqual(released, { begun: true, shown: 1, otherToken: { released: false }, otherDocument: { error: true },
    kept: 1, own: { released: true }, left: 0 })
  // The begin scanned once; no release scanned.
  assert.equal((await scanWalks()).direct, 1)

  // Two begins overlapping in the same document: the newer one takes the capture while the older one still waits for
  // its frames. The older one then neither scans nor paints and returns a refusal, and its exit leaves the newer
  // capture's masks and listeners in place: the newer capture still ends normally, and a scroll after the older one
  // has returned still refuses it.
  const overlapping = async scrollBeforeEnd => {
    await scanWalks()
    const outcome = await panel.evaluate(async ({ tabId, origin, scrollBeforeEnd }) => {
      const { captureScan } = await import('./capture.js')
      const scan = (mode, token) => chrome.scripting.executeScript({ target: { tabId },
        func: captureScan, args: [origin, 'password', mode, token] }).then(([result]) => result.result)
      const page = async func => (await chrome.scripting.executeScript({ target: { tabId }, func }))[0].result
      const [older, newer] = await Promise.all([scan('begin', 'older'), scan('begin', 'newer')])
      const masks = await page(() => document.querySelectorAll('rainver-capture-mask').length)
      if (scrollBeforeEnd) await page(() => { dispatchEvent(new Event('scroll')) })
      const end = await scan('end', 'newer')
      return { older, newer: newer.token, masks, end,
        left: await page(() => document.querySelectorAll('rainver-capture-mask').length) }
    }, { tabId, origin: targetOrigin, scrollBeforeEnd })
    return { ...outcome, walks: (await scanWalks()).direct }
  }
  assert.deepEqual(await overlapping(false), { older: { reason: 'page_unstable' }, newer: 'newer', masks: 1,
    end: { ok: true }, left: 0, walks: 2 })
  assert.deepEqual(await overlapping(true), { older: { reason: 'page_unstable' }, newer: 'newer', masks: 1,
    end: { reason: 'page_unstable' }, left: 0, walks: 2 })

  // Stopping the share while a capture is in progress ends that capture at once, at every stage: the panel's own
  // injections, stream opening and frame grabs are counted, and each stage can stop the share from inside the panel.
  await panel.evaluate(tabId => {
    const log = globalThis.captureLog = { sized: 0, opened: 0, grabs: 0, scans: [], tracks: [] }
    const inject = chrome.scripting.executeScript.bind(chrome.scripting)
    chrome.scripting.executeScript = async details => {
      if (details.func.name === 'captureSize') log.sized++
      if (details.func.name === 'captureScan') log.scans.push(details.args[2])
      // The masks a late release finds on the page.
      if (details.args?.[2] === 'release') log.maskedAtRelease = (await inject({ target: { tabId },
        func: () => document.querySelectorAll('rainver-capture-mask').length }))[0].result
      await globalThis.beforeInjection?.(details.func.name)
      const injecting = inject(details)
      globalThis.whileInjecting?.(details.args?.[2])
      return injecting
    }
    const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getUserMedia = async constraints => {
      log.opened++
      const opening = open(constraints)
      await globalThis.beforeOpened?.()
      const stream = await opening
      log.tracks.push(...stream.getTracks())
      return stream
    }
    const grabFrame = ImageCapture.prototype.grabFrame
    ImageCapture.prototype.grabFrame = function () {
      log.grabs++
      return globalThis.beforeGrab ? globalThis.beforeGrab().then(() => grabFrame.call(this)) : grabFrame.call(this)
    }
    globalThis.stopSharing = () => {
      log.grabsAtStop = log.grabs
      document.getElementById('disconnect').click()
      // Stopping is synchronous: every track held so far has ended by the time the click returns.
      log.endedAtStop = log.tracks.every(track => track.readyState === 'ended')
    }
  }, tabId)
  const revokedCapture = async (hooks, expected, walks = 0) => {
    await scanWalks()
    await panel.evaluate(hooks => {
      Object.assign(globalThis.captureLog, { sized: 0, opened: 0, grabs: 0, grabsAtStop: 0, scans: [], tracks: [],
        endedAtStop: undefined, maskedAtRelease: undefined })
      for (const [name, source] of Object.entries(hooks)) globalThis[name] = eval(source)
    }, hooks)
    assert.deepEqual(await capture(), { status: 'disconnected' })
    await panel.getByRole('button', { name: 'Share this tab' }).waitFor()
    // Anything a late step would still do happens within this wait.
    await new Promise(resolve => setTimeout(resolve, 1500))
    const log = await panel.evaluate(() => {
      const { tracks, grabs, grabsAtStop, ...log } = globalThis.captureLog
      delete globalThis.beforeInjection; delete globalThis.whileInjecting; delete globalThis.beforeOpened; delete globalThis.beforeGrab
      // No frame is requested after the share ended.
      return { ...log, grabbed: grabsAtStop > 0, lateGrabs: grabs - grabsAtStop,
        live: tracks.filter(track => track.readyState !== 'ended').length }
    })
    assert.deepEqual(log, { maskedAtRelease: undefined, ...expected, lateGrabs: 0, live: 0 })
    assert.equal(await target.locator('rainver-capture-mask').count(), 0)
    // Only a begin scans the page; removing its masks after the share ended does not.
    assert.equal((await scanWalks()).direct, walks)
    await panel.getByRole('button', { name: 'Share this tab' }).click()
    await panel.getByText('Sharing this tab. Keep this window open.').waitFor()
  }
  // Before the stream: none is requested.
  await revokedCapture({ beforeInjection: "name => { if (name === 'captureSize') stopSharing() }" },
    { sized: 1, opened: 0, grabbed: false, scans: [], endedAtStop: true })
  // While the stream opens: it opens after the share ended and is stopped at once, with no frame or scan.
  await revokedCapture({ beforeOpened: '() => { stopSharing(); return new Promise(resolve => setTimeout(resolve, 300)) }' },
    { sized: 1, opened: 1, grabbed: false, scans: [], endedAtStop: true })
  // While waiting for the first frame: the open track ends with the click and nothing is scanned or masked.
  await revokedCapture({ beforeGrab: '() => { stopSharing(); return Promise.resolve() }' },
    { sized: 1, opened: 1, grabbed: true, scans: [], endedAtStop: true })
  // While the masks are shown: no further frame is taken and the only later injection removes the masks, without
  // scanning the page again.
  await revokedCapture({ beforeGrab: '() => { if (captureLog.scans.length) stopSharing(); return Promise.resolve() }' },
    { sized: 1, opened: 1, grabbed: true, scans: ['begin', 'release'], maskedAtRelease: 1, endedAtStop: true }, 1)
  // While the scan that paints the masks is still running: its masks appear after the share ended and are then
  // removed, again without a rescan.
  await revokedCapture({ whileInjecting: "mode => { if (mode === 'begin') stopSharing() }" },
    { sized: 1, opened: 1, grabbed: true, scans: ['begin', 'release'], maskedAtRelease: 1, endedAtStop: true }, 1)
  // An uninterrupted capture after re-sharing still returns the masked image, checks the page again before releasing
  // it and closes its stream.
  await scanWalks()
  await panel.evaluate(() => Object.assign(globalThis.captureLog, { tracks: [], scans: [] }))
  const resumed = await capture()
  assert.equal(resumed.status, 'image', JSON.stringify({ ...resumed, image: undefined }))
  assert.deepEqual(await panel.evaluate(() => ({ scans: captureLog.scans,
    live: captureLog.tracks.filter(track => track.readyState !== 'ended').length })), { scans: ['begin', 'end'], live: 0 })
  assert.equal((await scanWalks()).direct, 2)

  // Stopping the share revokes it: the extension disconnects and receives nothing more.
  await panel.getByRole('button', { name: 'Stop sharing' }).click()
  await panel.getByRole('button', { name: 'Share this tab' }).waitFor()
  const stoppedPolls = polls.length
  const stopped = capture()
  await new Promise(resolve => setTimeout(resolve, 2500))
  assert.equal(polls.length, stoppedPolls)
  pending.resolve({ status: 'disconnected' })
  pending = undefined
  assert.deepEqual(await stopped, { status: 'disconnected' })

  // With a server that advertises only the unverified capture, the extension keeps its plain polls and its share.
  older = true
  await panel.getByRole('button', { name: 'Share this tab' }).click()
  await panel.getByText('Sharing this tab. Keep this window open.').waitFor()
  const olderPolls = polls.length
  await new Promise(resolve => setTimeout(resolve, 2500))
  assert.ok(polls.length > olderPolls)
  assert.ok(polls.slice(olderPolls).every(payload => payload.capture === undefined && payload.masked_capture === undefined))
  assert.deepEqual((await command({ action: 'inspect' })).status, 'page')
  assert.deepEqual(rejected, [])
})
