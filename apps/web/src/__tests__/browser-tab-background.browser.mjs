import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { BrowserPageExchangeSchema } from '@rainver/protocol'

// Background use of a shared tab in a real, uninstrumented Chromium: Playwright keeps its pages rendering as if in
// front, so this journey drives Chromium directly over the DevTools protocol. The share starts from the person's
// real invocation of the extension (its keyboard shortcut, pressed through X input) on the target tab; the extension
// has no host access to that site, so its page access and tab capture come only from that activeTab grant.
// Run under an X server, for example `xvfb-run -a node --test src/__tests__/browser-tab-background.browser.mjs`.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const xInput = fileURLToPath(new URL('./fixtures/xtest-input.py', import.meta.url))

test('a shared tab in the background is captured and operated in place, without taking the front or focus', {
  timeout: 180_000, skip: process.env.DISPLAY ? false : 'needs an X display (xvfb-run)',
}, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'rainver-background-test-'))
  let server, browser
  const sockets = []
  t.after(async () => {
    sockets.forEach(socket => socket.close())
    if (browser && browser.exitCode === null) {
      const exited = new Promise(resolve => browser.once('exit', resolve))
      browser.kill()
      await exited
    }
    server?.closeAllConnections()
    if (server?.listening) await new Promise(resolve => server.close(resolve))
    await rm(temp, { recursive: true, force: true })
  })
  const extension = join(temp, 'extension')
  await cp(new URL('../../../browser-extension/', import.meta.url), extension, { recursive: true })
  const manifestPath = join(extension, 'manifest.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  assert.deepEqual(manifest.permissions, ['activeTab', 'scripting', 'storage', 'tabCapture'])
  // Test copy only: a shortcut for the toolbar action (pressed below), and the Rainver origin the person grants
  // while pairing. The target site gets no host permission.
  manifest.commands = { _execute_action: { suggested_key: { default: 'Ctrl+Shift+Y' } } }
  manifest.host_permissions = ['http://127.0.0.1/*']
  await writeFile(manifestPath, JSON.stringify(manifest))

  const fixture = await readFile(new URL('./fixtures/browser-background.html', import.meta.url))
  // The Rainver tab is cyan and holds controls with the same names as the target's, which must stay untouched.
  const relayPage = '<body style="margin:0;background:rgb(0,255,255)"><textarea id="notes" aria-label="Notes"></textarea>' +
    '<button id="save" type="button" onclick="document.getElementById(\'saved\').textContent=\'Saved\'">Save</button><p id="saved"></p></body>'
  let pending
  const selections = [], polls = [], rejected = []
  server = createServer(async (request, response) => {
    if (!request.url.startsWith('/api/v1/browser-page/exchange')) {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      return response.end(request.url === '/background' ? fixture : relayPage)
    }
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const payload = JSON.parse(Buffer.concat(chunks))
    if (!BrowserPageExchangeSchema.safeParse(payload).success) {
      rejected.push(payload)
      response.writeHead(422, { 'Content-Type': 'application/json' })
      return response.end('{}')
    }
    let data = { command: null }
    if (payload.select) {
      selections.push(payload)
      Object.assign(data, { supports_interaction: true, supports_interaction_feedback: true, supports_focused_field: true,
        supports_focused_field_poll: true, supports_wide_occurrence: true, supports_continuation: true, supports_wait: true,
        supports_capture: true, supports_masked_capture: true })
    } else if (payload.disconnect) {
      if (pending?.delivered) pending.resolve({ status: 'disconnected' })
      if (pending?.delivered) pending = undefined
    } else if (pending && payload.result?.id === pending.command.id) {
      pending.resolve(payload.result.outcome)
      pending = undefined
    } else if (!payload.result) {
      polls.push(payload)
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
  const targetUrl = 'http://localhost:' + port + '/background'

  const profile = join(temp, 'profile')
  browser = spawn(process.env.CHROMIUM_EXECUTABLE ?? chromium.executablePath(), ['--user-data-dir=' + profile,
    '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--force-color-profile=srgb',
    '--window-position=0,0', '--window-size=1000,700', '--disable-extensions-except=' + extension,
    '--load-extension=' + extension, origin + '/'], { stdio: 'ignore' })
  let debugPort
  for (let attempt = 0; attempt < 100 && !debugPort; attempt++) {
    await sleep(100)
    debugPort = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0]
  }
  assert.ok(debugPort, 'Chromium did not start')
  // Evaluates a function with JSON arguments in a DevTools target (a service worker or an extension page).
  async function connect(predicate) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then(r => r.json()).catch(() => [])
      const found = targets.find(predicate)
      if (found) {
        const socket = new WebSocket(found.webSocketDebuggerUrl)
        sockets.push(socket)
        await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
        let sequence = 0
        const waiting = new Map()
        socket.onmessage = event => {
          const message = JSON.parse(event.data)
          waiting.get(message.id)?.(message)
          waiting.delete(message.id)
        }
        // A string is evaluated as is; a function is called with the arguments.
        return (fn, ...args) => new Promise(resolve => {
          const id = ++sequence
          waiting.set(id, resolve)
          socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: {
            expression: typeof fn === 'string' ? fn : `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true } }))
        }).then(({ result }) => {
          if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'evaluation failed')
          return result.result.value
        })
      }
      await sleep(100)
    }
    throw new Error('DevTools target not found')
  }
  const worker = await connect(target => target.type === 'service_worker' && target.url.endsWith('/background.js'))
  const { relayTab, windowId } = await worker(async server => {
    await chrome.storage.local.set({ browserBinding: { server, token: 'a'.repeat(64) } })
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
    return { relayTab: tab.id, windowId: tab.windowId }
  }, origin)
  const targetTab = await worker(async url => {
    const tab = await chrome.tabs.create({ url, active: true })
    for (let i = 0; i < 50 && (await chrome.tabs.get(tab.id)).status !== 'complete'; i++) await new Promise(r => setTimeout(r, 100))
    return tab.id
  }, targetUrl)

  // Without the person's invocation the extension can neither read nor capture the target.
  assert.deepEqual(await worker(async tabId => [
    await chrome.scripting.executeScript({ target: { tabId }, func: () => 1 }).then(() => 'read', () => 'refused'),
    await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }).then(() => 'captured', () => 'refused'),
  ], targetTab), ['refused', 'refused'])

  // The person invokes the extension on the target tab, which opens the panel and shares that tab.
  await promisify(execFile)('python3', [xInput, '300', '300', 'Control_L', 'Shift_L', 'y'])
  const panel = await connect(target => target.url.includes('/panel.html#' + targetTab))
  const waitFor = async (check, label) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await check()) return
      await sleep(100)
    }
    throw new Error('timed out: ' + label)
  }
  const panelStatus = () => panel(() => document.getElementById('status').textContent)
  await waitFor(async () => await panelStatus() === 'Sharing this tab. Keep this window open.', 'sharing')
  // Interaction needs the person's explicit consent in the panel.
  const consent = selections.length
  await panel(() => document.getElementById('interaction').click())
  await waitFor(async () => selections.length > consent && await panelStatus() === 'Sharing this tab. Keep this window open.', 'interactive')
  assert.equal(selections.at(-1).interactive, true)

  const command = input => {
    assert.equal(pending, undefined)
    return new Promise(resolve => { pending = { command: { id: crypto.randomUUID(), context_id: 'run-launch', input }, resolve } })
  }
  // Observations inside the target document (through the extension's activeTab access).
  const inTarget = (fn, ...args) => worker(`chrome.scripting.executeScript({ target: { tabId: ${targetTab} }, func: ${fn},
    args: ${JSON.stringify(args)} }).then(([injection]) => injection.result)`)
  const front = () => worker(async (windowId, targetTab) => ({
    active: (await chrome.tabs.query({ active: true, windowId }))[0].id,
    focusedWindow: (await chrome.windows.getLastFocused()).id,
    targetActive: (await chrome.tabs.get(targetTab)).active,
  }), windowId, targetTab)

  // The person switches to another tab of the same window. Switching does not end the share or its interaction.
  await worker(tabId => chrome.tabs.update(tabId, { active: true }), relayTab)
  await waitFor(async () => await inTarget(() => document.visibilityState) === 'hidden', 'target hidden')
  await inTarget(() => {
    globalThis.watch = { log: [], frames: 0 }
    const frame = () => { globalThis.watch.frames++; requestAnimationFrame(frame) }
    requestAnimationFrame(frame)
    document.addEventListener('visibilitychange', () => globalThis.watch.log.push(document.visibilityState))
    addEventListener('focus', () => globalThis.watch.log.push('focus'))
    addEventListener('resize', () => globalThis.watch.log.push('resize'))
  })
  await sleep(300)
  assert.equal(await inTarget(() => globalThis.watch.frames), 0, 'a background tab paints nothing')
  const before = await front()
  assert.equal(before.active, relayTab)
  assert.equal(before.targetActive, false)
  assert.equal(await panelStatus(), 'Sharing this tab. Keep this window open.')

  const shot = await command({ action: 'capture' })
  assert.equal(shot.status, 'image', JSON.stringify({ ...shot, image: undefined }))
  assert.ok(shot.masked >= 1)
  if (process.env.BROWSER_BACKGROUND_SHOT) await writeFile(process.env.BROWSER_BACKGROUND_SHOT, Buffer.from(shot.image.data, 'base64'))
  // The image is the shared (magenta) tab with its password field black, not the (cyan) tab in front.
  const sample = await worker(async (image, points, width) => {
    const bitmap = await createImageBitmap(await (await fetch(`data:${image.mime_type};base64,${image.data}`)).blob())
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')
    context.drawImage(bitmap, 0, 0)
    const scale = bitmap.width / width
    return Object.fromEntries(Object.entries(points).map(([name, [x, y]]) =>
      [name, [...context.getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1).data.slice(0, 3)]]))
  }, shot.image, { page: [600, 400], password: [210, 50] }, await inTarget(() => innerWidth))
  const near = (actual, expected) => actual.every((value, index) => Math.abs(value - expected[index]) <= 24)
  assert.ok(near(sample.page, [255, 0, 255]), JSON.stringify(sample))
  assert.deepEqual(sample.password, [0, 0, 0])
  // The tab was rendered only for the capture and is hidden again; nothing moved to the front or took focus.
  await waitFor(async () => await inTarget(() => document.visibilityState) === 'hidden', 'hidden after capture')
  const captured = await inTarget(() => ({ log: globalThis.watch.log.splice(0), overlay: document.querySelector('rainver-capture-mask') !== null }))
  assert.deepEqual(captured, { log: ['visible', 'hidden'], overlay: false })
  assert.deepEqual(await front(), before)
  const settled = await inTarget(() => globalThis.watch.frames)
  await sleep(300)
  assert.equal(await inTarget(() => globalThis.watch.frames), settled, 'no frames once the stream is closed')

  // Interaction acts on the shared tab's document, while the other tab stays in front and untouched.
  const listed = await command({ action: 'list_controls' })
  assert.equal(listed.status, 'controls', JSON.stringify(listed))
  assert.deepEqual(listed.controls.map(({ kind, label }) => kind + ':' + label).sort(), ['click:Save', 'insert_text:Notes'])
  const field = await command({ action: 'prepare', kind: 'insert_text', label: 'Notes' })
  assert.equal(field.status, 'prepared')
  assert.deepEqual(await command({ action: 'insert_text', target: field.target, text: 'from the background' }), { status: 'acted' })
  const button = await command({ action: 'prepare', kind: 'click', label: 'Save' })
  assert.deepEqual(await command({ action: 'click', target: button.target }), { status: 'acted' })
  assert.deepEqual(await inTarget(() => ({ notes: document.getElementById('notes').value,
    saved: document.getElementById('saved').textContent, visibility: document.visibilityState, focused: document.hasFocus() })),
  { notes: 'from the background', saved: 'Saved: from the background', visibility: 'hidden', focused: false })
  assert.deepEqual(await worker(async tabId => (await chrome.scripting.executeScript({ target: { tabId },
    func: () => [document.getElementById('notes').value, document.getElementById('saved').textContent] }))[0].result, relayTab), ['', ''])
  assert.deepEqual(await front(), before)
  assert.deepEqual(await inTarget(() => globalThis.watch.log), [])

  // Revocation: turning interaction off refuses further operation; stopping the share ends delivery.
  const revoked = selections.length
  await panel(() => document.getElementById('interaction').click())
  await waitFor(async () => selections.length > revoked && await panelStatus() === 'Sharing this tab. Keep this window open.', 'read-only')
  assert.equal(selections.at(-1).interactive, undefined)
  assert.deepEqual(await command({ action: 'list_controls' }), { status: 'interaction_disabled' })
  await panel(() => document.getElementById('disconnect').click())
  await waitFor(async () => await panelStatus() === 'Sharing stopped.', 'stopped')
  const stoppedPolls = polls.length
  const stopped = command({ action: 'capture' })
  await sleep(2500)
  assert.equal(polls.length, stoppedPolls)
  pending.resolve({ status: 'disconnected' })
  pending = undefined
  assert.deepEqual(await stopped, { status: 'disconnected' })
  assert.deepEqual(rejected, [])
})
