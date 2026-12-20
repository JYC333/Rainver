import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { after, before } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'
import { mockWorkbench } from './project-workbench.fixture.mjs'
import { phdWorkbench } from './phd-workbench.fixture.mjs'

// What the workbench checks share: the built app, one browser, and a page whose every request is
// answered from synthetic data. Set WORKBENCH_SHOTS to a directory to keep the screenshots.
const shots = process.env.WORKBENCH_SHOTS
if (shots) mkdirSync(shots, { recursive: true })
let baseUrl, server, browser
before(async () => {
  server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.httpServer.close(resolve))
})

export const at = id => `/spaces/space-home/projects/project-${id}`
export const standalone = '/spaces/space-home/apply/projects/project-phd/summary'
export const L = (locale, en, zh) => (locale === 'zh-CN' ? zh : en)

export async function open(locale, theme, width, options = {}) {
  const page = await browser.newPage({ viewport: { width, height: options.height ?? (width < 768 ? 844 : 900) }, serviceWorkers: 'block', isMobile: width < 768, hasTouch: width < 768 })
  page.setDefaultTimeout(12_000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(([l, t]) => { localStorage.setItem('rainver:locale', l); localStorage.setItem('rainver:theme', t) }, [locale, theme])
  const phd = phdWorkbench(locale, options)
  const state = await mockWorkbench(page, locale, { ...phd.options, ...options.mock })
  const go = async path => { await page.goto(baseUrl + path); await page.evaluate(() => document.fonts.ready) }
  const fits = async label => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${label}: no horizontal overflow`)
  const shoot = async name => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, animations: 'disabled' }) }
  const content = page.locator('[data-project-area-content]')
  return { page, phd, state, errors, go, fits, shoot, content, close: async () => { try { assert.deepEqual(errors, []) } finally { await page.close() } } }
}
