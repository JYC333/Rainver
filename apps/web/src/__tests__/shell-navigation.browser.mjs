import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

const shots = process.env.NAVIGATION_SHOTS ?? '/tmp/rainver-navigation-shots'
const personal = { id: 'personal', name: 'Personal Studio', type: 'personal', role: 'owner' }
const team = { id: 'team', name: 'Research Team', type: 'team', role: 'member' }
const page0 = { items: [], limit: 100, offset: 0, total: 0 }
const attentionPage = { items: [], next_cursor: null, counts: { needs_you: 0, recently_finished: 0, working: 0, waiting: 0, idle: 0 }, as_of: '2026-12-21T09:00:00Z' }
const version = { type: 'attention.snapshot', seq: 1, version: 'fixture', unread_count: 0, notices: [], page: attentionPage }

let server, browser, base
before(async () => {
  await mkdir(shots, { recursive: true })
  server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
  base = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.httpServer.close(resolve))
})

async function setup(page, memberships = () => [personal, team]) {
  const calls = []
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(7500)
  await page.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== base) return route.abort()
    if (!url.pathname.startsWith('/api/v1/')) return route.fallback()
    const path = url.pathname.slice('/api/v1'.length)
    const space = (await request.allHeaders())['x-rainver-space-id']
    calls.push({ path, space, search: url.searchParams, method: request.method() })
    const ok = json => route.fulfill({ json })
    if (request.method() !== 'GET') return route.fulfill({ status: 405, json: { detail: 'Read-only navigation fixture' } })
    if (path === '/me') return ok({ id: 'alex', display_name: 'Alex', email: 'alex@example.test', default_space_id: personal.id, is_instance_admin: true })
    if (path === '/me/spaces') return ok(memberships())
    if (path === '/auth/browser-accounts') return ok({ accounts: [], limit: 4 })
    if (path === '/me/summary') return ok({ pending_proposals_count: 0, assigned_tasks_count: 0, recent_runs: [], recent_participation: [], spaces: [], accessible_spaces_count: 2 })
    if (path === '/me/agent-attention/snapshot') return ok(version)
    if (path === '/me/agent-attention/stream') return route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify(version)}\n\n` })
    if (path === '/me/agent-attention') return ok(attentionPage)
    if (path === '/me/plugins/effective') return ok({ spaces: memberships().map(({ id }) => ({ space_id: id, plugins: {
      diary: { enabled: true, visible: false },
      finance_ledger: { enabled: id === personal.id, visible: true },
    } })) })
    if (path === '/proposals') return ok({ ...page0, total: space === personal.id ? 3 : 0 })
    // Over every Space: read as the person, never as one browsed Space.
    if (path.startsWith('/me/lists/') || path === '/me/reading') {
      assert.equal(space, undefined)
      const rows = path === '/me/lists/proposals' ? 3 : 0
      return ok({ ...page0, total: rows, has_more: false, spaces: memberships().map(({ id }) => ({ space_id: id, status: 'ok', total: id === personal.id ? rows : 0 })) })
    }
    if (path === '/projects') {
      assert.ok([personal.id, team.id].includes(space))
      return ok({ ...page0, total: 1, items: [{
        id: `project-${space}`, space_id: space, name: space === personal.id ? 'Paper map' : 'Shared experiment',
        status: 'active', current_user_can_read: true, updated_at: '2026-12-21T09:00:00Z',
      }] })
    }
    if (path === '/me/tasks' || path.endsWith('/reading') || path.startsWith('/library/')) return ok(page0)
    if (path === '/me/timeline' || path === '/me/pending' || path === '/agents' || path === '/activity' ||
      path.endsWith('/automations') || path === '/providers' || path === '/evolution/assets') return ok([])
    if (path === '/queries/monitoring.status.mine') return ok({ status: 'succeeded', data: {
      ok: true, checked_at: attentionPage.as_of, audience: 'private', items: [], next_cursor: null, counts: {},
      withheld: [], truncated: [], unavailable: [], next_step: '',
    } })
    if (path === '/sources/goals') return ok({ goals: [] })
    if (path.endsWith('/information-briefings/personal')) return ok({
      can_generate: false, daily_enabled: false, latest: null, latest_briefing: null, history: [],
    })
    if (path === '/calendar/events') return ok({ events: [], items: [], next_offset: null })
    if (path.endsWith('/information-center/follows')) return ok({ follows: [], unavailable_spaces: [] })
    if (path.endsWith('/information-center/items')) return ok({ items: [], unavailable_spaces: [], next_cursor: null, truncated: false })
    return route.fulfill({ status: 404, json: { detail: 'Endpoint outside navigation fixture' } })
  })
  return { calls, errors }
}

const labels = {
  en: {
    tabs: ['Home', 'Conversations', 'Inbox', 'Projects', 'Tasks', 'Calendar', 'Automations', 'Information', 'Reading', 'Knowledge'],
    desktop: 'Global navigation', phone: 'Primary', more: 'More', agents: 'Agents', account: 'Account menu for Alex',
    expand: 'Expand rail', collapse: 'Collapse rail', scope: 'Switch space', all: 'All spaces',
    customize: 'Customize shortcuts', slot: 'Shortcut 1', down: 'Move shortcut 1 down', save: 'Save',
    settings: 'Settings', spaceSettings: 'Space Settings', instance: 'Instance Settings', shared: 'Shared', connectors: 'Connectors',
    diary: 'Diary', finance: 'Finance', inboxHeading: 'Activity Inbox', review: 'Review', reading: 'Reading', readingHeading: 'My reading', command: 'Command Center', evolution: 'Evolution',
    createProject: 'New project', infoTitle: 'Information Center', navigation: 'Information navigation',
    themeToLight: 'Switch to light theme', themeToDark: 'Switch to dark theme',
    chats: 'Chats', source: 'Source settings', features: 'Enabled features', selectSpace: 'Select space',
    calendarHint: 'Calendar is available in your Personal Space and Family Spaces',
    calendarUnavailable: 'Calendar is unavailable in this Space.',
  },
  'zh-CN': {
    tabs: ['首页', '对话', '收件箱', '项目', '任务', '日历', '自动化', '信息中心', '阅读', '知识库'],
    desktop: '全局导航', phone: '主导航', more: '更多', agents: '智能体', account: 'Alex 的账号菜单',
    expand: '展开导航栏', collapse: '收起导航栏', scope: '切换空间', all: '所有空间',
    customize: '自定义常用项', slot: '常用项 1', down: '下移常用项 1', save: '保存',
    settings: '设置', spaceSettings: '空间设置', instance: '实例设置', shared: '共享', connectors: '连接器',
    diary: '日记', finance: '财务', inboxHeading: '活动收件箱', review: '待审', reading: '阅读', readingHeading: '我的阅读', command: '指挥中心', evolution: '演进',
    createProject: '新建项目', infoTitle: '信息中心', navigation: '信息中心导航',
    themeToLight: '切换到浅色主题', themeToDark: '切换到深色主题',
    chats: '对话', source: '信息源设置', features: '已启用功能', selectSpace: '选择空间',
    calendarHint: '日历适用于自己的个人空间和家庭空间',
    calendarUnavailable: '此空间无法使用日历。',
  },
}

async function screenshot(page, name) {
  await page.evaluate(() => document.fonts.ready)
  await page.screenshot({ path: `${shots}/${name}.png`, animations: 'disabled' })
}

async function fits(page, locator) {
  const rect = await locator.boundingBox()
  const { width, height } = page.viewportSize()
  assert.ok(rect && rect.x >= -1 && rect.y >= -1 && rect.x + rect.width <= width + 1 && rect.y + rect.height <= height + 1, JSON.stringify(rect))
}

test('Home keeps the desktop icons still while the rail and workspace resize together', async () => {
  const page = await browser.newPage({ viewport: { width: 900, height: 850 }, reducedMotion: 'no-preference', serviceWorkers: 'block' })
  try {
    await setup(page)
    await page.addInitScript(() => localStorage.setItem('rainver:locale', 'en'))
    await page.goto(`${base}/home`)
    await page.getByRole('button', { name: labels.en.account }).waitFor()
    await page.getByText('Needs attention', { exact: true }).waitFor()
    const rail = page.getByRole('navigation', { name: labels.en.desktop })
    for (const expanding of [true, false]) {
      // Scrub the real CSS transition, independent of machine speed or frame rate.
      const frames = await rail.evaluate(async nav => {
        const measure = () => ({
          width: nav.getBoundingClientRect().width,
          workspace: document.querySelector('.shell-workspace').getBoundingClientRect().left,
          icons: [...nav.querySelectorAll('button[aria-label], a[aria-label]')].map(row => {
            const box = row.firstElementChild.getBoundingClientRect()
            return [box.x + box.width / 2, box.y + box.height / 2]
          }),
        })
        const start = measure()
        nav.querySelector('button[aria-expanded]').click()
        await Promise.resolve()
        const animation = nav.getAnimations().find(a => a.transitionProperty === 'width')
        if (!animation) throw new Error('Rail width changed without a transition')
        animation.pause()
        const samples = [0.15, 0.4, 0.7].map(fraction => {
          animation.currentTime = animation.effect.getTiming().duration * fraction
          return measure()
        })
        animation.finish()
        return [start, ...samples, measure()]
      })
      assert.ok(frames[0].icons.length >= labels.en.tabs.length + 3)
      for (const [i, frame] of frames.entries()) {
        assert.deepEqual(frame.icons, frames[0].icons)
        assert.equal(frame.workspace, frame.width)
        if (i) assert.ok(expanding ? frame.width > frames[i - 1].width : frame.width < frames[i - 1].width)
      }
      await screenshot(page, expanding ? 'home-expanded-900' : 'home-collapsed-900')
    }
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await rail.getByRole('button', { name: labels.en.expand }).click()
    assert.equal(await rail.evaluate(nav => nav.getAnimations().some(a => a.transitionProperty === 'width')), false)
  } finally {
    await page.close()
  }
})

for (const [locale, t] of Object.entries(labels)) {
  for (const theme of ['light', 'dark']) {
    test(`Shell destinations and scope (${locale}, ${theme})`, async () => {
      const mobile = locale === 'zh-CN' ? 320 : 390
      const page = await browser.newPage({ viewport: { width: 1280, height: 850 }, reducedMotion: 'reduce', serviceWorkers: 'block' })
      const { calls, errors } = await setup(page)
      const tag = `${locale}-${theme}`
      await page.addInitScript(([lang, scheme]) => {
        localStorage.setItem('rainver:locale', lang)
        if (!localStorage.getItem('rainver:theme')) localStorage.setItem('rainver:theme', scheme)
      }, [locale, theme])
      const home = `${base}/home`
      const desktop = page.getByRole('navigation', { name: t.desktop, exact: true })
      const phone = page.getByRole('navigation', { name: t.phone, exact: true })
      const account = page.getByRole('button', { name: t.account, exact: true })
      const scope = page.getByRole('button', { name: t.scope, exact: true })
      const menu = page.getByRole('menu')
      const item = name => menu.getByRole('menuitem', { name, exact: typeof name === 'string' })
      const link = (container, name) => container.getByRole('link', { name, exact: true })
      const choose = async name => { await scope.click(); await item(name).click() }
      const assertLocation = path => page.waitForURL(base + path)
      const longSpaceName = /Research Team/
      try {
        await page.goto(home)
        await scope.waitFor()
        assert.equal(await scope.innerText(), t.all)
        await page.getByRole('button', { name: t.expand, exact: true }).click()
        assert.deepEqual(await desktop.locator('a[aria-label]').evaluateAll(links => links.map(a => a.getAttribute('aria-label'))), t.tabs)
        await screenshot(page, `desktop-${tag}`)
        await page.getByRole('button', { name: t.collapse, exact: true }).click()
        assert.equal(await link(desktop, t.tabs[0]).getAttribute('aria-current'), 'page')
        await screenshot(page, `rail-${tag}`)

        await desktop.getByRole('button', { name: t.agents, exact: true }).press('Enter')
        // Each Space has its own: over all of them the entry asks which.
        for (const [name, to] of [[t.command, '/command-center'], [t.evolution, '/evolution']]) {
          assert.equal(await menu.getByRole('menuitem', { name }).getAttribute('href'), `/choose-space?${new URLSearchParams({ to })}`)
        }
        await fits(page, menu)
        await screenshot(page, `agents-${tag}`)
        await page.keyboard.press('Escape')
        await account.click()
        for (const name of [t.settings, new RegExp(`^${t.spaceSettings}`), t.instance, t.shared, t.connectors, t.diary, t.finance]) await item(name).waitFor()
        await fits(page, menu)
        await screenshot(page, `account-${tag}`)
        await item(t.settings).click()
        await assertLocation('/settings')
        await page.locator('main h1,main h2').first().waitFor()

        await page.goto(home)
        await link(desktop, t.tabs[3]).click()
        await assertLocation('/projects')
        await page.getByText('Paper map', { exact: true }).waitFor()
        await page.getByText('Shared experiment', { exact: true }).waitFor()
        await page.getByRole('button', { name: t.createProject, exact: true }).waitFor()
        await choose(longSpaceName)
        await assertLocation('/spaces/team/projects')
        await page.getByRole('button', { name: t.createProject, exact: true }).waitFor()
        assert.equal(await page.getByText('Paper map', { exact: true }).count(), 0)
        assert.equal(await desktop.locator('[aria-label="' + t.tabs[5] + '"]').getAttribute('aria-disabled'), 'true')
        await screenshot(page, `projects-${tag}`)
        await account.click()
        assert.equal(await item(t.spaceSettings).count(), 0)
        assert.equal(await item(t.finance).count(), 0)
        await item(t.diary).waitFor()
        await page.keyboard.press('Escape')

        const scopedWorkRead = page.waitForResponse(response => {
          const url = new URL(response.url())
          return url.pathname === '/api/v1/me/agent-attention' && url.searchParams.get('space_id') === 'team'
        })
        await link(desktop, t.tabs[1]).click()
        await assertLocation('/agent-work?space=team')
        await scopedWorkRead
        await choose(t.all)
        await assertLocation('/agent-work')
        await page.waitForFunction(() => document.querySelector('main')?.textContent?.length > 5)
        assert.ok(calls.some(call => call.path === '/me/agent-attention' && call.search.get('space_id') === 'team' && !call.space))
        await page.goBack()
        await assertLocation('/agent-work?space=team')
        await link(desktop, t.tabs[7]).click()
        await assertLocation('/information?space=team')
        await page.locator('main').getByRole('heading', { name: t.infoTitle, exact: true }).waitFor()
        const infoNav = page.getByRole('complementary', { name: t.navigation, exact: true })
        await screenshot(page, `information-${tag}`)
        await link(infoNav, t.source).click()
        await assertLocation('/spaces/team/sources')
        await link(infoNav, t.source).waitFor()
        assert.equal(await link(desktop, t.tabs[7]).getAttribute('aria-current'), 'page')
        assert.equal(await link(infoNav, t.reading).count(), 0)
        await link(desktop, t.reading).click()
        await assertLocation('/spaces/team/library/reading')
        assert.equal(await link(desktop, t.reading).getAttribute('aria-current'), 'page')
        assert.equal(await link(desktop, t.tabs[7]).getAttribute('aria-current'), null)
        await page.locator('main').getByRole('heading', { name: t.readingHeading, exact: true }).waitFor()
        await screenshot(page, `reading-${tag}`)

        await page.setViewportSize({ width: mobile, height: 700 })
        await page.goto(home)
        await link(phone, t.tabs[3]).waitFor()
        const primaryNames = () => phone.getByRole('link').evaluateAll(links => links.map(a => a.getAttribute('aria-label')))
        assert.deepEqual(await primaryNames(), [t.tabs[0], t.chats, ...t.tabs.slice(2, 4)])
        await fits(page, phone)
        await screenshot(page, `phone-${tag}`)
        await scope.click()
        await fits(page, menu)
        await screenshot(page, `spaces-${tag}`)
        await page.keyboard.press('Escape')
        await account.click()
        await item(t.settings).waitFor()
        await fits(page, menu)
        await screenshot(page, `phone-account-${tag}`)
        await page.keyboard.press('Escape')
        const more = phone.getByRole('button', { name: t.more, exact: true })
        const dialog = page.getByRole('dialog')
        await more.click()
        await fits(page, dialog)
        await screenshot(page, `more-${tag}`)
        await dialog.getByRole('button', { name: t.customize, exact: true }).click()
        await dialog.getByRole('button', { name: t.slot, exact: true }).click()
        await screenshot(page, `choices-${tag}`)
        await dialog.getByRole('option', { name: t.tabs[6], exact: true }).click()
        await dialog.getByRole('button', { name: t.down, exact: true }).click()
        await screenshot(page, `customize-${tag}`)
        await dialog.getByRole('button', { name: t.save, exact: true }).click()
        await dialog.getByRole('button', { name: t.customize, exact: true }).waitFor()
        await page.keyboard.press('Escape')
        await dialog.waitFor({ state: 'hidden' })
        const custom = [t.chats, t.tabs[6], t.tabs[2], t.tabs[3]]
        assert.deepEqual(await primaryNames(), custom)
        await page.reload()
        await link(phone, t.tabs[6]).waitFor()
        assert.deepEqual(await primaryNames(), custom)

        await link(phone, t.tabs[6]).click()
        await assertLocation('/automations')
        await page.locator('main').getByRole('heading', { name: t.tabs[6], exact: true }).waitFor()
        assert.equal(await scope.innerText(), t.all)
        assert.equal(await page.locator('header h1').first().innerText(), t.tabs[6])
        await screenshot(page, `automations-${tag}`)
        await link(phone, t.tabs[2]).click()
        await assertLocation('/activity')
        await page.locator('main').getByRole('heading', { name: t.inboxHeading, exact: true }).waitFor()
        await screenshot(page, `inbox-${tag}`)
        await page.getByRole('link', { name: t.review, exact: true }).click()
        await assertLocation('/proposals')
        await page.locator('main').getByRole('heading', { name: 'Proposals', exact: true }).waitFor()
        assert.equal(await link(phone, t.tabs[2]).getAttribute('aria-current'), 'page')
        await screenshot(page, `review-${tag}`)
        await page.getByTitle(theme === 'dark' ? t.themeToLight : t.themeToDark).click()
        assert.equal(await page.locator('html').evaluate(el => el.classList.contains('theme-light')), theme === 'dark')
        assert.deepEqual(errors, [])
        assert.ok(calls.every(call => call.method === 'GET'))
      } finally {
        await page.screenshot({ path: `${shots}/last-${tag}.png` }).catch(() => {})
        await page.close()
      }
    })

    test(`Reviewed navigation states (${locale}, ${theme})`, async () => {
      const page = await browser.newPage({ viewport: { width: 1280, height: 850 }, reducedMotion: 'reduce', serviceWorkers: 'block' })
      let memberships = [personal, team]
      const { calls, errors } = await setup(page, () => memberships)
      const tag = `${locale}-${theme}`
      await page.addInitScript(([lang, scheme]) => {
        localStorage.setItem('rainver:locale', lang)
        localStorage.setItem('rainver:theme', scheme)
      }, [locale, theme])
      const desktop = page.getByRole('navigation', { name: t.desktop, exact: true })
      const phone = page.getByRole('navigation', { name: t.phone, exact: true })
      const scope = page.getByRole('button', { name: t.scope, exact: true })
      const account = page.getByRole('button', { name: t.account, exact: true })
      const more = phone.getByRole('button', { name: t.more, exact: true })
      const menu = page.getByRole('menu')
      const main = page.getByRole('main')
      const link = (container, name) => container.getByRole('link', { name, exact: true })
      const choose = async name => {
        await scope.click()
        await menu.getByRole('menuitem', { name, exact: typeof name === 'string' }).click()
      }
      try {
        await page.goto(`${base}/spaces/team/calendar/`)
        const disabledCalendar = desktop.getByRole('button', { name: t.tabs[5], exact: true })
        await disabledCalendar.hover()
        const tooltip = page.getByRole('tooltip', { name: t.calendarHint })
        await tooltip.waitFor()
        assert.equal(await disabledCalendar.getAttribute('aria-disabled'), 'true')
        assert.equal(await disabledCalendar.getAttribute('aria-current'), null)
        await main.getByText(t.calendarUnavailable, { exact: true }).waitFor()
        await screenshot(page, `review-calendar-${tag}`)
        await page.keyboard.press('Escape')
        // Finish dismissing the hover tooltip before testing keyboard entry.
        await page.mouse.move(0, 0)
        await tooltip.waitFor({ state: 'hidden' })
        await link(desktop, t.tabs[4]).focus()
        await page.keyboard.press('Tab')
        assert.ok(await disabledCalendar.evaluate(node => node === document.activeElement))
        await tooltip.waitFor()
        await page.keyboard.press('Enter')
        assert.equal(new URL(page.url()).pathname, '/spaces/team/calendar/')
        assert.ok(calls.every(call => call.path !== '/calendar/events'))
        await choose(/Personal Studio/)
        await page.waitForURL(`${base}/spaces/personal/calendar`)
        assert.equal(await link(desktop, t.tabs[5]).getAttribute('aria-current'), 'page')

        await page.goto(`${base}/information?space=team`)
        const infoNav = page.getByRole('complementary', { name: t.navigation })
        await link(infoNav, t.source).waitFor()
        memberships = [personal]
        calls.length = 0
        await page.reload()
        await main.getByRole('alert').waitFor()
        assert.equal(await scope.innerText(), t.selectSpace)
        assert.equal(new URL(page.url()).search, '?space=team')
        assert.equal(await link(infoNav, t.source).count(), 0)
        assert.equal(await infoNav.getByText(t.source, { exact: true }).getAttribute('aria-disabled'), 'true')
        assert.equal(await link(desktop, t.tabs[1]).count(), 0)
        assert.ok(calls.every(call => call.path !== '/proposals' && call.path !== '/me/lists/proposals' && !call.path.includes('/information-center/')))
        await screenshot(page, `review-lost-space-${tag}`)
        await account.click()
        await menu.getByRole('group', { name: t.features }).getByRole('menuitem', { name: t.diary }).waitFor()
        assert.equal(await menu.getByRole('menuitem', { name: t.finance }).count(), 0)
        assert.ok(calls.filter(call => call.path === '/me/plugins/effective').every(call => call.space === undefined))
        await page.keyboard.press('Escape')

        await page.setViewportSize({ width: 390, height: 740 })
        await page.getByText(t.source, { exact: true }).filter({ visible: true }).waitFor()
        assert.equal(await page.getByText(t.source, { exact: true }).filter({ visible: true }).getAttribute('aria-disabled'), 'true')
        await screenshot(page, `review-phone-lost-space-${tag}`)
        await choose(/Personal Studio/)
        await page.waitForURL(`${base}/information?space=personal`)
        await main.getByRole('heading', { name: t.infoTitle, exact: true }).waitFor()
        await more.click()
        const dialog = page.getByRole('dialog')
        assert.equal(await link(dialog, t.source).getAttribute('href'), '/spaces/personal/sources')
        await screenshot(page, `review-more-${tag}`)
        await page.keyboard.press('Escape')

        await page.goto(`${base}/agent-work?space=bad`)
        await main.getByRole('alert').waitFor()
        assert.equal(await link(phone, t.chats).count(), 0)
        assert.equal(await more.getAttribute('aria-current'), null)
        await choose(t.all)
        await page.waitForURL(`${base}/agent-work`)
        assert.equal(await link(phone, t.chats).innerText(), t.chats)
        assert.equal(await link(phone, t.chats).getAttribute('aria-current'), 'page')
        await choose(/Personal Studio/)
        await page.waitForURL(`${base}/agent-work?space=personal`)
        await account.click()
        const finance = menu.getByRole('group', { name: personal.name }).getByRole('menuitem', { name: t.finance })
        const diary = menu.getByRole('group', { name: t.features }).getByRole('menuitem', { name: t.diary })
        await finance.waitFor()
        await diary.waitFor()
        await fits(page, menu)
        await screenshot(page, `review-account-${tag}`)
        for (const item of [finance, diary, menu.getByRole('menuitem', { name: t.shared }), menu.getByRole('menuitem', { name: t.settings, exact: true })]) {
          if (!await menu.isVisible()) await account.click()
          const href = await item.getAttribute('href')
          await item.click()
          await page.waitForURL(base + href)
          assert.equal(await more.getAttribute('aria-current'), null)
          assert.equal(await account.getAttribute('aria-current'), 'true')
        }

        await page.goto(`${base}/spaces/personal/automations/`)
        await main.getByRole('heading', { name: t.tabs[6], exact: true }).waitFor()
        assert.equal(await page.locator('header h1').first().innerText(), t.tabs[6])
        assert.equal(await more.getAttribute('aria-current'), 'true')
        assert.equal(await page.getByRole('link', { name: locale === 'en' ? 'Chat history' : '聊天记录' }).count(), 0)
        await screenshot(page, `review-automations-${tag}`)
        await page.setViewportSize({ width: 900, height: 740 })
        await link(desktop, t.tabs[6]).waitFor()
        assert.equal(await link(desktop, t.tabs[6]).getAttribute('aria-current'), 'page')
        assert.equal(await page.getByRole('link', { name: locale === 'en' ? 'Chat history' : '聊天记录' }).count(), 0)
        assert.deepEqual(errors, [])
      } finally {
        await page.screenshot({ path: `${shots}/review-last-${tag}.png` }).catch(() => {})
        await page.close()
      }
    })
  }
}
