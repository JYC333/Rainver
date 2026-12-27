import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'
import { chromium, webkit } from 'playwright-core'

const current = resolve(process.env.PWA_BUILD_DIR ?? 'dist')
const previous = process.env.PWA_PREVIOUS_BUILD_DIR ? resolve(process.env.PWA_PREVIOUS_BUILD_DIR) : null
const space = { id: 'space-pwa', name: 'PWA Space', type: 'personal', role: 'owner' }
const project = { id: 'project-pwa', name: 'PWA project', title: 'PWA project', space_id: space.id, viewer_can_write: true }
const folder = { id: 'folder-pwa', name: 'Workspace' }
const user = { id: 'user-pwa', name: 'PWA tester', email: 'test@example.test', default_space_id: space.id, instance_role: 'member' }
const file = { path: 'README.md', content: 'Installed PWA editor fixture\n', size: 29, line_count: 2, sha256: 'a'.repeat(64), encoding: 'utf8', writable: true }
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' }
const list = items => ({ items, total: items.length, limit: 50, offset: 0 })
const heldStream = '/api/v1/test/held/stream'
const retainScript = resolve(dirname(fileURLToPath(import.meta.url)), '../../docker/retain-previous-assets.sh')

function api(path, signedIn) {
  if (path === '/api/v1/me') return signedIn ? user : undefined
  if (path === '/api/v1/me/spaces') return signedIn ? [space] : undefined
  if (path === '/api/v1/me/plugins/effective') return { spaces: [] }
  if (path === '/api/v1/projects') return list([project])
  if (path === `/api/v1/projects/${project.id}`) return project
  if (path.endsWith('/overview')) return { project, brief: null, attention: [] }
  if (path.endsWith('/folders')) return list([folder])
  if (path.endsWith('/locations')) return [{ status: 'active', execution_ready: true, host_online: true }]
  if (path.endsWith('/tree')) return { name: 'Workspace', path: '.', type: 'dir', children: [{ name: file.path, path: file.path, type: 'file' }] }
  if (path.endsWith('/git/status')) return { is_repo: false, branch: null, files: [], truncated: false }
  if (path.endsWith('/file')) return file
  if (path.endsWith('/file/draft')) return null
  if (path.endsWith('/file/revisions')) return []
  return undefined
}

// `store` stands in for the frontend volume and `<store>.link` for the
// container's own fallback pointer: each start runs the production image's
// retention script, and a missing /assets/ file falls back to the previous
// build exactly as nginx.conf's try_files does.
async function fixture(initialDir, signedIn = false, store = null, releaseStream = false) {
  let directory = initialDir
  let apiOnline = true
  let releaseOverride
  let workerResponse = null
  let workerRevision = ''
  const releaseConnections = new Set()
  const start = dir => { if (store) execFileSync('sh', [retainScript], { env: { ...process.env, RAINVER_WEB_ROOT: dir, RAINVER_WEB_ASSET_STORE: store, RAINVER_WEB_PREVIOUS_LINK: `${store}.link/previous` }, stdio: 'ignore' }) }
  start(directory)
  const requests = []
  const responses = []
  const activated = new Set()
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost')
    const path = url.pathname
    requests.push(path)
    if (path === '/sw.js' && (workerResponse === 503 || (workerResponse === 'unversioned-error' && !url.searchParams.has('release')))) {
      responses.push({ path, status: 503 })
      response.writeHead(503, { 'Cache-Control': 'no-store' })
      response.end()
      return
    }
    if (path === '/web-release/stream' && releaseStream) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
      response.write(': web release\n\n')
      releaseConnections.add(response)
      response.once('close', () => releaseConnections.delete(response))
      return
    }
    if (path === '/version.json' && releaseOverride) {
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify(releaseOverride))
      return
    }
    if (path === '/__pwa-test-activated') {
      activated.add(url.searchParams.get('build'))
      response.writeHead(204)
      response.end()
      return
    }
    if (path === heldStream) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
      response.write(': open\n\n')
      return
    }
    if (path.startsWith('/api/')) {
      // Playwright's offline emulation also needs an unreachable upstream
      // for any fetch the service worker makes from its own target.
      if (!apiOnline) {
        response.destroy()
        return
      }
      const data = api(path, signedIn)
      const status = data !== undefined ? 200 : path === '/api/v1/me' ? 401 : 404
      responses.push({ path, status })
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify(status === 401 ? { code: 'authentication_required' } : data === undefined ? { detail: 'Unavailable in fixture' } : data))
      return
    }
    const name = extname(path) ? path.slice(1) : 'index.html'
    try {
      const selectedBuild = name === 'sw.js' && typeof workerResponse === 'string' && workerResponse !== 'unversioned-error' ? workerResponse : directory
      const body = await readFile(join(selectedBuild, name)).catch(error => {
        if (!store || !path.startsWith('/assets/')) throw error
        return readFile(join(`${store}.link`, 'previous', name))
      })
      responses.push({ path, status: 200 })
      response.writeHead(200, { 'Content-Type': mime[extname(name)] ?? 'application/octet-stream',
        'Cache-Control': path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache' })
      if (name === 'sw.js') {
        // Observe each generated worker's lifecycle even while there are no tabs.
        const report = `/__pwa-test-activated?build=${encodeURIComponent(selectedBuild)}`
        response.write(body)
        response.end(`\nself.addEventListener('activate', event => event.waitUntil(fetch(${JSON.stringify(report)})));\n${workerRevision}`)
      } else response.end(body)
    } catch {
      responses.push({ path, status: 404 })
      response.writeHead(404)
      response.end()
    }
  })
  await new Promise((ready, reject) => server.listen(0, '127.0.0.1', ready).once('error', reject))
  return { url: `http://127.0.0.1:${server.address().port}`, requests, responses, activated,
    signIn() { signedIn = true },
    setApiOnline(online) { apiOnline = online },
    setWorkerResponse(value) { workerResponse = value },
    // A worker script that differs in one comment installs as an update.
    reviseWorker() { workerRevision = '// revised\n' },
    update(newDir) { start(newDir); directory = newDir },
    publishRelease(build) {
      releaseOverride = build
      for (const connection of releaseConnections) connection.destroy()
    },
    async close() { await new Promise(ready => server.close(ready)) } }
}

let browser
before(async () => { browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE }) })
after(async () => { await browser?.close() })

async function loadControlled(page, url) {
  page.setDefaultTimeout(10_000)
  await page.goto(url)
  await page.evaluate(async () => {
    let timer
    try {
      await Promise.race([navigator.serviceWorker.ready, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Service worker did not activate')), 10_000)
      })])
    } finally { clearTimeout(timer) }
  })
  await page.reload()
  assert.ok(await page.evaluate(() => Boolean(navigator.serviceWorker.controller)), `Expected service-worker control for ${page.url()}`)
}

async function cacheContents(page, nameIncludes = '') {
  return page.evaluate(async name => {
    const names = (await caches.keys()).filter(key => key.includes(name))
    const keys = await Promise.all(names.map(async key => (await caches.open(key)).keys()))
    return keys.flat().map(request => new URL(request.url).pathname)
  }, nameIncludes)
}

test('a clean install caches the offline shell and optional features warm on first use', async () => {
  // The signed-in app (Shell, routes, their strings) is not part of the
  // sign-in shell: it loads, and is cached, on first sign-in.
  const app = await fixture(current)
  const context = await browser.newContext()
  const page = await context.newPage()
  const assetNames = await readdir(join(current, 'assets'))
  const optional = ['mermaid-', 'CodeMirrorEditor-', 'xterm-', 'AuthenticatedApp-'].map(prefix => {
    const name = assetNames.find(asset => asset.startsWith(prefix) && asset.endsWith('.js'))
    assert.ok(name, `${prefix} chunk missing from the fixture build`)
    return `/assets/${name}`
  })
  try {
    await loadControlled(page, `${app.url}/login`)
    const precache = await cacheContents(page, 'precache')
    assert.ok(precache.includes('/index.html'))
    assert.ok(precache.includes('/theme.js'))
    assert.ok(precache.some(path => path.endsWith('.css')))
    assert.ok(precache.some(path => /\/inter-latin-wght-normal-.*\.woff2$/.test(path)))
    const optionalFont = assetNames.find(name => /^inter-cyrillic-wght-normal-.*\.woff2$/.test(name))
    assert.ok(optionalFont)
    const optionalFontPath = `/assets/${optionalFont}`
    assert.ok(!precache.includes(optionalFontPath))
    for (const path of optional) assert.ok(!precache.includes(path) && !app.requests.includes(path), `${path} loaded at install`)
    // The build id lives in the HTML only: inlined into a chunk, it renamed
    // most hashed assets on every release, even with no source change.
    const { id } = JSON.parse(await readFile(join(current, 'version.json'), 'utf8'))
    for (const name of assetNames.filter(asset => asset.endsWith('.js'))) {
      assert.ok(!(await readFile(join(current, 'assets', name), 'utf8')).includes(id), `${name} embeds the build id`)
    }

    await context.setOffline(true)
    const offline = await context.newPage()
    const navigation = await offline.goto(`${app.url}/login`)
    assert.ok(navigation.fromServiceWorker())
    await offline.locator('input[type=password]').waitFor({ timeout: 10_000 })
    await offline.close()
    await context.setOffline(false)
    assert.equal(await page.evaluate(async path => (await fetch(path)).status, optionalFontPath), 200)
    await page.waitForFunction(async path => Boolean(await (await caches.open('hashed-static-v1')).match(path)), optionalFontPath)
    app.signIn()
    await page.goto(`${app.url}/spaces/${space.id}/projects/${project.id}/files?folder=${folder.id}&path=${file.path}`)
    await page.locator('.cm-content').getByText(file.content.trim()).waitFor()
    await page.evaluate(paths => Promise.all(paths.map(path => import(path))).then(() => true), [optional[0], optional[2]])
    await page.waitForFunction(async paths => {
      const cached = await caches.open('hashed-static-v1')
      return (await Promise.all(paths.map(path => cached.match(path)))).every(Boolean)
    }, optional)
    for (const path of optional) assert.ok(app.requests.includes(path), `${path} never fetched from the active build`)
  } finally {
    await context.close()
    await app.close()
  }
})

test('an inconclusive session check pauses the editor and restores unsaved work for the same user', async () => {
  const app = await fixture(current, true)
  const context = await browser.newContext({ serviceWorkers: 'block' })
  try {
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    const url = `${app.url}/spaces/${space.id}/projects/${project.id}/files?folder=${folder.id}&path=${file.path}`
    await page.goto(url)
    const editor = page.locator('.cm-content')
    await editor.getByText(file.content.trim()).waitFor()
    await editor.click()
    await page.keyboard.press('End')
    await page.keyboard.type(' unsaved draft')
    assert.ok((await editor.textContent()).includes('unsaved draft'))
    let checking = true
    await page.route('**/api/v1/me', route => checking
      ? route.fulfill({ status: 503, body: 'Unavailable' })
      : route.fallback())
    await page.route('**/api/v1/me/agent-attention/stream', route => route.fulfill({ status: 401 }), { times: 1 })
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await page.locator('[data-session-recovery]').waitFor()
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('[data-session-recovery]').isVisible(), true)
    assert.equal(await editor.isVisible(), false)
    assert.equal(page.url(), url)
    checking = false
    await page.locator('[data-session-recovery] button').click()
    await editor.waitFor()
    assert.ok((await editor.textContent()).includes('unsaved draft'))
    assert.equal(page.url(), url)
  } finally {
    await context.close()
    await app.close()
  }
})

test('an offline PWA reopens a protected deep link and recovers it on reconnect', async () => {
  const app = await fixture(current, true)
  const context = await browser.newContext()
  try {
    const installer = await context.newPage()
    const deepLink = `${app.url}/spaces/${space.id}/projects/${project.id}/files?folder=${folder.id}&path=${file.path}`
    await loadControlled(installer, deepLink)
    await installer.locator('.cm-content').getByText(file.content.trim()).waitFor()
    // Exercise a warmed installation, including the exact URL that will fail
    // offline. Checking one named cache would miss a worker using another name.
    assert.ok(app.responses.some(({ path, status }) => path === '/api/v1/me' && status === 200))
    assert.deepEqual((await cacheContents(installer)).filter(path => path.startsWith('/api/')), [])
    await installer.close()

    const successfulMeReads = () => app.responses.filter(({ path, status }) => path === '/api/v1/me' && status === 200).length
    const beforeOffline = successfulMeReads()
    app.setApiOnline(false)
    await context.setOffline(true)
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    const navigation = await page.goto(deepLink)
    assert.ok(navigation?.fromServiceWorker(), 'offline navigation used the installed worker')
    await page.locator('[data-session-recovery]').waitFor()
    assert.equal(page.url(), deepLink)
    assert.equal(await page.locator('input[type=password]').count(), 0)
    assert.equal(await page.evaluate(() => navigator.onLine), false)
    assert.equal(successfulMeReads(), beforeOffline)

    let documentLoads = 0
    page.on('load', () => { documentLoads += 1 })
    const meRecovered = page.waitForResponse(response =>
      new URL(response.url()).pathname === '/api/v1/me' && response.status() === 200)
    app.setApiOnline(true)
    await Promise.all([context.setOffline(false), meRecovered])
    await page.locator('.cm-content').getByText(file.content.trim()).waitFor()
    assert.equal(page.url(), deepLink)
    assert.ok(successfulMeReads() > beforeOffline, 'the recovered identity came from the API')
    assert.equal(documentLoads, 0, 'reconnect recovered the current document')
  } finally {
    await context.close()
    await app.close()
  }
})

test('a background update leaves open tabs intact and activates after they close', { skip: !previous }, async () => {
  const app = await fixture(previous)
  const context = await browser.newContext()
  try {
    const source = dir => readFile(join(dir, 'index.html'), 'utf8').then(html => /<script type="module" [^>]*src="([^"]+)"/.exec(html)[1])
    const expected = await source(current)
    const old = await source(previous)
    assert.notEqual(old, expected, 'use two distinct builds')
    const urls = `${app.url}/login`
    const first = await context.newPage()
    const second = await context.newPage()
    await loadControlled(first, urls)
    await second.goto(urls)
    await second.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 10_000 })
    const password = page => page.locator('input[type=password]')
    await password(first).fill('unsaved input')
    await password(second).fill('another draft')
    app.update(current)
    await first.evaluate(async () => { await (await navigator.serviceWorker.ready).update() })
    await first.waitForFunction(async () => (await navigator.serviceWorker.getRegistration())?.waiting?.state === 'installed')
    await second.waitForFunction(async () => (await navigator.serviceWorker.getRegistration())?.waiting?.state === 'installed', null, { timeout: 10_000 })
    assert.equal(await password(first).inputValue(), 'unsaved input')
    assert.equal(await password(second).inputValue(), 'another draft')
    await first.close()
    assert.equal(await password(second).inputValue(), 'another draft')
    const controllingShell = await second.evaluate(async () => (await fetch('/index.html')).text())
    assert.ok(controllingShell.includes(old), 'the remaining tab still uses the previous installation')
    assert.ok(!app.activated.has(current), 'the update waits while a previous tab remains')
    await second.close()
    // The browser activates the queued worker when no client keeps the old one.
    const deadline = Date.now() + 10_000
    while (!app.activated.has(current)) {
      assert.ok(Date.now() < deadline, 'waiting worker did not activate')
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    const reopened = await context.newPage()
    await reopened.goto(urls)
    assert.equal(await reopened.locator('script[type=module]').getAttribute('src'), expected)
  } finally {
    await context.close()
    await app.close()
  }
})

test('Settings applies an update and reloads only the requesting tab', { skip: !previous }, async () => {
  const app = await fixture(previous, true)
  const context = await browser.newContext()
  try {
    const oldId = JSON.parse(await readFile(join(previous, 'version.json'), 'utf8')).id
    const newId = JSON.parse(await readFile(join(current, 'version.json'), 'utf8')).id
    assert.notEqual(oldId, newId)
    const settings = await context.newPage()
    await loadControlled(settings, `${app.url}/settings`)
    await settings.getByText(oldId, { exact: true }).waitFor()
    const editing = await context.newPage()
    await editing.goto(`${app.url}/login`)
    await editing.evaluate(() => { window.pwaDraftFixture = 'still editing' })
    app.update(current)
    await settings.getByRole('button', { name: 'Check for updates' }).click()
    await settings.getByRole('button', { name: 'Update and reload' }).click()
    await settings.getByText(newId, { exact: true }).waitFor()
    assert.equal(await editing.evaluate(() => window.pwaDraftFixture), 'still editing')
  } finally {
    await context.close()
    await app.close()
  }
})

test('the release button applies an installed worker despite a transient script error', { skip: !previous }, async () => {
  const app = await fixture(previous, true, null, true)
  const context = await browser.newContext()
  const page = await context.newPage()
  try {
    const target = JSON.parse(await readFile(join(current, 'version.json'), 'utf8'))
    await loadControlled(page, `${app.url}/settings`)
    app.update(current)
    await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update())
    await page.waitForFunction(async () => (await navigator.serviceWorker.getRegistration())?.waiting?.state === 'installed')
    app.setWorkerResponse(503)
    app.publishRelease(target)
    await page.locator('[data-web-release]').getByRole('button', { name: 'Update and reload' }).click()
    await page.waitForFunction(id => document.querySelector('meta[name="rainver-build-id"]')?.content === id, target.id)
    assert.ok(app.responses.some(response => response.path === '/sw.js' && response.status === 503))
  } finally {
    await context.close()
    await app.close()
  }
})

test('an update applies while this tab and another hold API streams open', async () => {
  const app = await fixture(current, true, null, true)
  const context = await browser.newContext()
  const holdStream = page => page.evaluate(async path => {
    const response = await fetch(path)
    window.pwaHeldStream = response.body.getReader()
    await window.pwaHeldStream.read()
  }, heldStream)
  try {
    const page = await context.newPage()
    await loadControlled(page, `${app.url}/settings`)
    const other = await context.newPage()
    await other.goto(`${app.url}/settings`)
    await holdStream(other)
    await page.bringToFront()
    await holdStream(page)
    app.reviseWorker()
    await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update())
    await page.waitForFunction(async () => (await navigator.serviceWorker.getRegistration())?.waiting?.state === 'installed')
    app.publishRelease({ id: 'next-build', builtAt: '' })
    // The tab reloads only after the new worker activated.
    await page.locator('[data-web-release]').getByRole('button', { name: 'Update and reload' }).click()
    await page.waitForFunction(() => window.pwaHeldStream === undefined)
    assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).waiting), null)
    assert.ok(await other.evaluate(() => Boolean(window.pwaHeldStream)), 'the other tab must keep its document')
  } finally {
    await context.close()
    await app.close()
  }
})

test('the release button can fetch the versioned worker when no update has installed', { skip: !previous }, async () => {
  // The open tab must already contain the recovery code. Serve the
  // alternate build as a rollback so the current build performs recovery.
  const app = await fixture(current, true, null, true)
  const context = await browser.newContext()
  const page = await context.newPage()
  try {
    const target = JSON.parse(await readFile(join(previous, 'version.json'), 'utf8'))
    await loadControlled(page, `${app.url}/settings`)
    assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.waiting?.state ?? null), null)
    app.setWorkerResponse('unversioned-error')
    app.update(previous)
    app.publishRelease(target)
    await page.locator('[data-web-release]').getByRole('button', { name: 'Update and reload' }).click()
    await page.waitForFunction(id => document.querySelector('meta[name="rainver-build-id"]')?.content === id, target.id)
    assert.ok(app.responses.some(response => response.path === '/sw.js' && response.status === 503))
    assert.match(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? ''), /\/sw\.js\?release=/)
  } finally {
    await context.close()
    await app.close()
  }
})

test('a reload still on the old build reports the failure and can retry once the worker is available', { skip: !previous }, async () => {
  const app = await fixture(previous, true, null, true)
  const context = await browser.newContext()
  const page = await context.newPage()
  try {
    const oldId = JSON.parse(await readFile(join(previous, 'version.json'), 'utf8')).id
    const target = JSON.parse(await readFile(join(current, 'version.json'), 'utf8'))
    await loadControlled(page, `${app.url}/settings`)
    app.setWorkerResponse(previous)
    app.update(current)
    app.publishRelease(target)
    await page.locator('[data-web-release]').getByRole('button', { name: 'Update and reload' }).click()
    const notice = page.getByRole('alert').filter({ hasText: 'The latest version could not be confirmed after reloading' })
    await notice.waitFor()
    assert.equal(await page.locator('meta[name="rainver-build-id"]').getAttribute('content'), oldId)
    assert.equal(await page.evaluate(() => sessionStorage.getItem('rainver:update-target')), null)
    app.setWorkerResponse(null)
    await notice.getByRole('button', { name: 'Update and reload' }).click()
    await page.waitForFunction(id => document.querySelector('meta[name="rainver-build-id"]')?.content === id, target.id)
    await notice.waitFor({ state: 'hidden' })
  } finally {
    await context.close()
    await app.close()
  }
})

async function openPreviousBuildEditorAfterSwitch(retained) {
  const store = retained ? await mkdtemp(join(tmpdir(), 'rainver-web-assets-')) : null
  const app = await fixture(previous, true, store)
  const context = await browser.newContext()
  try {
    const assets = await Promise.all([previous, current].map(dir => readdir(join(dir, 'assets'))))
    // The Files route can change while its underlying CodeMirror library keeps the same hash.
    // Check the first changed import the tab will need when it opens the editor.
    const changed = ['ProjectFilesPage-', 'CodeMirrorEditor-'].map(prefix =>
      assets.map(names => names.find(name => name.startsWith(prefix) && name.endsWith('.js')))
    ).find(([oldName, newName]) => oldName && newName && oldName !== newName)
    assert.ok(changed, 'use two builds with a changed Files route or editor chunk')
    const [oldEditor, newEditor] = changed.map(name => `/assets/${name}`)
    const page = await context.newPage()
    await loadControlled(page, `${app.url}/spaces/${space.id}/projects/${project.id}`)
    await page.locator('header').getByText(project.name, { exact: true }).waitFor()
    await page.evaluate(() => { window.pwaDraftFixture = 'still editing' })
    assert.ok(!app.requests.includes(oldEditor), 'the editor must still be unloaded when the release switches')
    app.update(current)
    await page.evaluate(async () => { await (await navigator.serviceWorker.ready).update() })
    await page.waitForFunction(async () => (await navigator.serviceWorker.getRegistration())?.waiting?.state === 'installed')
    // Client-side navigation in the still-open tab: its router asks for the previous build's lazy chunks.
    await page.evaluate(path => { history.pushState(null, '', path); dispatchEvent(new PopStateEvent('popstate')) },
      `/spaces/${space.id}/projects/${project.id}/files?folder=${folder.id}&path=${file.path}`)
    const editor = page.locator('.cm-content')
    if (retained) {
      await editor.getByText(file.content.trim()).waitFor()
      await editor.click()
      await page.keyboard.press('End')
      await page.keyboard.type(' unsaved draft')
      assert.ok((await editor.textContent()).includes('unsaved draft'))
    } else {
      await page.getByRole('status').filter({ hasText: /Rainver was updated after this tab opened/ }).waitFor()
      assert.equal(await editor.count(), 0)
    }
    // A failed feature download never reloads the tab by itself.
    await new Promise(resolve => setTimeout(resolve, 1_000))
    assert.equal(await page.evaluate(() => window.pwaDraftFixture), 'still editing')
    assert.ok(app.responses.some(({ path, status }) => path === oldEditor && status === (retained ? 200 : 404)),
      'the origin served or refused the previous editor chunk according to asset retention')
    assert.ok(!app.requests.includes(newEditor), 'the open tab never mixed in the new build')
    assert.ok(!app.activated.has(current), 'the new worker still waits for the previous tab')
    assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.waiting?.state), 'installed')
  } finally {
    await context.close()
    await app.close()
    if (store) await Promise.all([store, `${store}.link`].map(dir => rm(dir, { recursive: true, force: true })))
  }
}

test('a tab left on the previous build opens its uncached editor after the release switch', { skip: !previous }, async () => {
  await openPreviousBuildEditorAfterSwitch(true)
})

test('without the retained previous build that same editor cannot load', { skip: !previous }, async () => {
  await openPreviousBuildEditorAfterSwitch(false)
})

// The tab's own lazy route is gone (no retained build), the panel offers the
// update, and the person holds unsaved input: staying at the browser's prompt
// must keep that input and activate nothing; leaving then applies the update.
const engines = { chromium, webkit }
async function withEngine(name, run) {
  assert.ok(engines[name], `unknown PWA_ENGINES entry ${name}`)
  const engine = await engines[name].launch(name === 'chromium' ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {})
  const context = await engine.newContext({ serviceWorkers: 'allow' })
  try { await run(context) } finally { await context.close(); await engine.close() }
}
const guardDraft = page => page.evaluate(() => {
  window.pwaDocument = Math.random()
  window.pwaDraft = 'unsaved'
  addEventListener('beforeunload', event => { if (window.pwaDraft) { event.preventDefault(); event.returnValue = '' } })
  return window.pwaDocument
})

test('a controlled idle tab shows a release, defers by build, and preserves a guarded draft', async () => {
  const app = await fixture(current, true, null, true)
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  const page = await context.newPage()
  page.on('dialog', dialog => void dialog.dismiss())
  try {
    await loadControlled(page, `${app.url}/settings`)
    await page.locator('header').first().getByRole('heading', { name: 'Settings' }).waitFor()
    const release = page.locator('[data-web-release]')
    await page.waitForFunction(() => performance.getEntriesByType('resource').some(entry => entry.name.includes('/version.json?check=')))
    const documentToken = await guardDraft(page)

    app.publishRelease({ id: 'compatible-build', builtAt: '' })
    await release.getByText('A new version is available').waitFor()
    assert.equal(await page.evaluate(() => window.pwaDocument), documentToken)
    await release.getByRole('button', { name: 'Later' }).click()

    app.publishRelease({ id: 'compatible-build', builtAt: '' })
    await page.waitForResponse(response => response.url().includes('/version.json?check='))
    await release.getByRole('button', { name: 'View available update' }).waitFor()
    assert.equal(await release.getByRole('button', { name: 'Later' }).count(), 0)
    await release.getByRole('button', { name: 'View available update' }).click()
    await release.getByRole('button', { name: 'Update and reload' }).waitFor()
    await release.getByRole('button', { name: 'Later' }).click()

    app.publishRelease({ id: 'another-compatible-build', builtAt: '' })
    await release.getByRole('button', { name: 'Later' }).waitFor()
    // Repeated replacement in this fixture deliberately trips transport backoff.
    // Switch away and return to exercise immediate foreground recovery as well.
    const publishWhileHidden = async build => {
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      })
      app.publishRelease(build)
      const manifest = page.waitForResponse(response => response.url().includes('/version.json?check='))
      await page.evaluate(() => {
        Reflect.deleteProperty(document, 'visibilityState')
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await manifest
    }
    const { compatibilityEpoch } = JSON.parse(await readFile(join(current, 'version.json'), 'utf8'))
    const raisedFloor = { builtAt: '', compatibilityEpoch: compatibilityEpoch + 1, minimumCompatibilityEpoch: compatibilityEpoch + 1 }
    await publishWhileHidden({ id: 'breaking-build', ...raisedFloor })
    await release.getByText('Update required', { exact: true }).waitFor()
    await publishWhileHidden({ id: 'after-breaking-build', ...raisedFloor })
    await release.getByText('Update required', { exact: true }).waitFor()
    await publishWhileHidden({ id: 'another-compatible-build', builtAt: '' })
    await release.getByText('A new version is available').waitFor()
    await publishWhileHidden({ id: 'after-breaking-build', ...raisedFloor })
    await release.getByText('Update required', { exact: true }).waitFor()
    assert.equal(await release.getByRole('button', { name: 'Later' }).count(), 0)
    await release.getByRole('button', { name: 'Update and reload' }).click({ noWaitAfter: true })
    await release.getByText(/Reload cancelled/).waitFor()
    assert.deepEqual(await page.evaluate(() => [window.pwaDocument, window.pwaDraft]), [documentToken, 'unsaved'])
  } finally {
    await context.close()
    await app.close()
  }
})

for (const name of (process.env.PWA_ENGINES ?? 'chromium,webkit').split(',')) {
  test(`${name}: Settings keeps unsaved input when the person stays, and updates when they leave`, { skip: !previous }, async () => {
    const app = await fixture(previous, true)
    try {
      await withEngine(name, async context => {
        const [oldId, newId] = await Promise.all([previous, current].map(async dir => JSON.parse(await readFile(join(dir, 'version.json'), 'utf8')).id))
        const page = await context.newPage()
        const dialogs = []
        let leave = false
        page.on('dialog', dialog => { dialogs.push(dialog.type()); void (leave ? dialog.accept() : dialog.dismiss()) })
        await loadControlled(page, `${app.url}/settings`)
        await page.getByText(oldId, { exact: true }).waitFor()
        const token = await guardDraft(page)
        app.update(current)
        await page.getByRole('button', { name: 'Check for updates' }).click()
        const updateButton = page.getByRole('button', { name: 'Update and reload' })
        await updateButton.click({ noWaitAfter: true })
        await page.getByText(/Reload cancelled\. Your unsaved input is still on this page/).waitFor({ timeout: 15_000 })
        assert.deepEqual(dialogs, ['beforeunload'])
        assert.deepEqual(await page.evaluate(() => [window.pwaDocument, window.pwaDraft]), [token, 'unsaved'])
        assert.ok(!app.activated.has(current), 'staying must not have activated the new worker')
        leave = true
        await updateButton.click({ noWaitAfter: true })
        await page.getByText(newId, { exact: true }).waitFor({ timeout: 20_000 })
        assert.ok(app.activated.has(current))
      })
    } finally { await app.close() }
  })

  test(`${name}: staying at the unsaved-input prompt keeps the tab recoverable, leaving updates it`, { skip: !previous }, async () => {
    const app = await fixture(previous, true)
    const route = async dir => `/assets/${(await readdir(join(dir, 'assets'))).find(file => file.startsWith('ProjectFilesPage-') && file.endsWith('.js'))}`
    const buildId = async dir => JSON.parse(await readFile(join(dir, 'version.json'), 'utf8')).id
    try { await withEngine(name, async context => {
      const [oldRoute, newRoute] = [await route(previous), await route(current)]
      assert.notEqual(oldRoute, newRoute, 'use two builds whose Files route chunks differ')
      const page = await context.newPage()
      const dialogs = []
      let leave = false
      page.on('dialog', dialog => { dialogs.push(dialog.type()); void (leave ? dialog.accept() : dialog.dismiss()) })
      await loadControlled(page, `${app.url}/spaces/${space.id}/projects/${project.id}`)
      await page.locator('header').getByText(project.name, { exact: true }).waitFor()
      const notFound = page.getByText('Project not found', { exact: true })
      assert.equal(await notFound.count(), 0, 'the fixture must serve the Project')
      assert.ok(app.responses.some(r => r.path === `/api/v1/projects/${project.id}` && r.status === 200))
      // Unsaved input, guarded the way the editor and comment drafts guard theirs.
      const documentToken = await guardDraft(page)
      app.update(current)
      await page.evaluate(async () => { await (await navigator.serviceWorker.ready).update() })
      await page.waitForFunction(async () => (await navigator.serviceWorker.getRegistration())?.waiting?.state === 'installed', null, { timeout: 15_000 })

      await page.evaluate(path => { history.pushState(null, '', path); dispatchEvent(new PopStateEvent('popstate')) },
        `/spaces/${space.id}/projects/${project.id}/files?folder=${folder.id}&path=${file.path}`)
      const status = page.getByRole('status').filter({ hasText: /Rainver was updated after this tab opened|Reload cancelled/ })
      await status.waitFor({ timeout: 15_000 })
      assert.deepEqual(app.responses.filter(r => r.path === oldRoute).map(r => r.status), [404], 'the tab asked for its own, deleted route chunk')
      assert.ok(!app.requests.includes(newRoute), 'the open tab never mixed in the new build')
      assert.equal(await notFound.count(), 0)

      const updateButton = page.getByRole('button', { name: 'Update and reload' })
      await updateButton.click({ noWaitAfter: true })
      await page.getByText(/Reload cancelled\. Your unsaved input is still on this page/).waitFor({ timeout: 15_000 })
      assert.deepEqual(dialogs, ['beforeunload'], 'the browser asked before discarding the input')
      assert.deepEqual(await page.evaluate(() => [window.pwaDocument, window.pwaDraft]), [documentToken, 'unsaved'])
      assert.ok(!app.activated.has(current), 'staying must not have activated the new worker')
      assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.waiting?.state), 'installed')
      assert.equal(await page.evaluate(() => sessionStorage.getItem('rainver:update-after-reload')), null)
      assert.ok(await updateButton.isEnabled(), 'the update can be tried again')

      leave = true
      await updateButton.click({ noWaitAfter: true })
      const newId = await buildId(current)
      await page.waitForFunction(id => document.querySelector('meta[name="rainver-build-id"]')?.content === id, newId, { timeout: 20_000 })
      await page.locator('.cm-content').getByText(file.content.trim()).waitFor({ timeout: 15_000 })
      assert.deepEqual(dialogs, ['beforeunload', 'beforeunload'])
      assert.ok(app.activated.has(current), 'the update was applied')
      assert.ok(app.requests.includes(newRoute), 'the reloaded tab opened the new build\'s route')
      assert.equal(await notFound.count(), 0)
      assert.equal(await page.evaluate(() => window.pwaDraft), undefined, 'a new document')
    }) } finally { await app.close() }
  })
}
