import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

test('production graph loads the renderer for data and draws each interactive layout', { timeout: 60_000 }, async () => {
  const server = await preview({ configFile: false, build: { outDir: process.env.PWA_BUILD_DIR ?? 'dist' },
    preview: { host: '127.0.0.1', port: 0 } })
  let browser
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, args: ['--enable-unsafe-swiftshader'] })
    const page = await browser.newPage({ serviceWorkers: 'block' })
    await page.addInitScript(() => {
      const acquire = HTMLCanvasElement.prototype.getContext
      HTMLCanvasElement.prototype.getContext = function (type, ...options) {
        const ctx = acquire.call(this, type, ...options)
        if (ctx) this.dataset.testContext = type
        return ctx
      }
    })
    const failures = []
    const assets = []
    page.on('pageerror', error => failures.push(error.stack ?? error.message))
    page.on('console', message => {
      if (/not registered|extension .*not found|Graph renderer update failed|\[ErrorBoundary\]/i.test(message.text())) failures.push(message.text())
    })
    page.on('request', request => assets.push(new URL(request.url()).pathname))
    const space = { id: 'graph-space', name: 'Graph space', type: 'personal', role: 'owner' }
    const nodes = [{ id: 'n1', kind: 'note', label: 'Research note' }, { id: 'n2', kind: 'cluster', label: 'Notes' }]
    let populated = false
    await page.route('**/api/v1/**', async route => {
      const path = new URL(route.request().url()).pathname.slice('/api/v1'.length)
      let data
      if (path === '/me') data = { id: 'graph-owner', name: 'Graph owner', default_space_id: space.id, instance_role: 'member' }
      else if (path === '/me/spaces') data = [space]
      else if (path === '/me/plugins/effective') data = { spaces: [] }
      else if (path === '/graph/projection') data = {
        nodes: populated ? nodes : [], edges: populated ? [{ id: 'e1', source: 'n1', target: 'n2', kind: 'related' }] : [],
        view: { mode: 'global', generatedAt: '2026-11-01T12:00:00.000Z' },
      }
      else if (path === '/graph/view-state') data = { state_json: {}, scope_key: 'core:graph', updated_at: null }
      else if (path === '/actions/graph.view_state.save') data = { status: 'succeeded', data: route.request().postDataJSON() }
      else return route.fulfill({ status: 404, json: { detail: 'Unavailable in graph fixture' } })
      return route.fulfill({ json: data })
    })
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/spaces/${space.id}/graph`)
    await page.getByRole('paragraph').filter({ hasText: '0 nodes · 0 edges' }).waitFor()
    assert.ok(!assets.some(path => path.includes('/graphEngine-')))
    populated = true
    await page.getByRole('button', { name: 'Refresh', exact: true }).click()
    const container = page.getByTestId('graph-canvas')
    await container.locator('canvas').first().waitFor()
    assert.ok(assets.some(path => path.includes('/graphEngine-')))
    const painted = () => page.waitForFunction(() => [...document.querySelectorAll('[data-testid="graph-canvas"] canvas')].some(canvas => {
      const ctx = canvas.getContext('2d')
      if (!ctx || !canvas.width || !canvas.height) return false
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      const rgba = new Uint32Array(data.buffer)
      return rgba.some(pixel => pixel !== rgba[0])
    }))
    await painted()
    // Observe the real engine's completed layout promises. A changed select value
    // alone could pass even if the underlying asynchronously loaded layout fails.
    await page.evaluate(async url => {
      const { Graph } = await import(url)
      const layout = Graph.prototype.layout
      window.completedGraphLayouts = 0
      Graph.prototype.layout = async function (...args) {
        const result = await layout.apply(this, args)
        window.layoutGraph = this
        window.completedGraphLayouts++
        return result
      }
    }, assets.find(path => path.includes('/graphEngine-')))
    const layout = page.getByRole('combobox', { name: 'Graph layout', exact: true })
    for (const mode of ['circular', 'concentric', 'radial', 'clustered', 'force']) {
      const previous = await page.evaluate(() => window.completedGraphLayouts)
      await layout.selectOption(mode)
      await page.waitForFunction(count => window.completedGraphLayouts > count, previous)
      assert.equal(await layout.inputValue(), mode)
      await painted()
    }
    assert.match(await page.evaluate(() => window.layoutGraph.toDataURL()), /^data:image\/png;base64,/)
    const renderer = page.getByRole('combobox', { name: 'Graph renderer', exact: true })
    await renderer.selectOption('webgl')
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="graph-canvas"] canvas')].some(canvas =>
      /^(?:experimental-)?webgl2?$/.test(canvas.dataset.testContext)))
    await renderer.selectOption('canvas')
    await painted()
    assert.deepEqual(failures, [])
  } finally {
    await browser?.close()
    await new Promise(resolve => server.httpServer.close(resolve))
  }
})
