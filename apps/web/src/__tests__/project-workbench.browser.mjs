import assert from 'node:assert/strict'
import { test } from 'node:test'
import { at, L, open, standalone } from './project-workbench.harness.mjs'
import { TODO, UNREAD, WAITING } from './phd-workbench.fixture.mjs'

// The Project frame, the general overview and the PhD desk in the built app, with synthetic data
// only. The behaviour at its edges is in `project-workbench-edges.browser.mjs`.

test('Project menu: permission, keyboard, focus and settings links', async () => {
  const { page, state, go, close } = await open('en', 'light', 1280)
  try {
    await go(at('busy'))
    const trigger = page.getByTestId('project-menu')
    const items = () => page.getByRole('menuitem').allTextContents()
    const focusBack = async () => page.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'project-menu')
    await trigger.focus()
    await page.keyboard.press('Enter')
    await page.getByRole('menu').waitFor()
    // Shared resources (ADR 0039 §2) is every reader's: they see the Project's offers and offer their own.
    assert.deepEqual(await items(), ['Updates', 'Problems', 'Decisions', 'Members', 'Runtime settings', 'Notifications', 'Shared resources', 'Settings', 'Archive'])
    await page.keyboard.press('Escape')
    await page.getByRole('menu').waitFor({ state: 'detached' })
    await focusBack()
    for (const name of ['Settings', 'Notifications', 'Runtime settings', 'Members']) {
      await trigger.click()
      await page.getByRole('menuitem', { name, exact: true }).click()
      await page.getByRole('dialog').waitFor()
      await page.keyboard.press('Escape')
      await page.getByRole('dialog').waitFor({ state: 'detached' })
      await focusBack()
    }
    // The settings link opens the same dialog from any Area.
    await go(`${at('busy')}/board?settings=project`)
    await page.getByRole('dialog', { name: 'Project settings' }).waitFor()
    await go(at('reader'))
    await trigger.click()
    assert.deepEqual(await items(), ['Updates', 'Problems', 'Decisions', 'Runtime settings', 'Notifications', 'Shared resources'], 'a reader is offered nothing of the Project to change')
    assert.deepEqual(state.writes, [])
  } finally { await close() }
})

test('Project chat: open only where there is room, and the person’s choice is kept per Project', async () => {
  for (const [width, initially] of [[1440, true], [1100, false], [390, false]]) {
    const { page, state, go, fits, close } = await open('en', 'dark', width)
    try {
      await go(at('busy'))
      await page.getByRole('heading', { name: 'Needs your attention' }).waitFor()
      const chat = page.getByTestId('project-chat-sidecar'), opener = page.getByRole('button', { name: 'Open Project chat' })
      await (initially ? chat : opener).waitFor()
      assert.equal(await chat.count(), initially ? 1 : 0, `${width}px default`)
      await fits(`${width}px chat default`)
      if (width < 768) continue
      if (!initially) await opener.click()
      await chat.waitFor()
      // Neither side is squeezed out by the other.
      const main = await page.locator('[data-project-area-content]').boundingBox()
      assert.ok(main.width >= 420, `${width}px leaves ${main.width}px of content beside the open chat`)
      if (initially) await page.getByRole('button', { name: 'Close Project chat' }).click()
      await page.reload()
      await page.getByRole('heading', { name: 'Needs your attention' }).waitFor()
      await (initially ? opener : chat).waitFor()
      assert.equal(await chat.count(), initially ? 0 : 1, `${width}px choice kept`)
      // Another Project has made no such choice, and shows none of this one's conversations.
      await go(at('empty'))
      await (initially ? chat : opener).waitFor()
      if (initially) assert.equal(await chat.getByText('How to group the home navigation').count(), 0)
      await page.goBack()
      await (initially ? opener : chat).waitFor()
      assert.deepEqual(state.writes, [], 'opening, closing and switching sends nothing')
    } finally { await close() }
  }
})

test('Project navigation: six tabs, the pages without one from the overview and the menu, and the Board scrolls', async () => {
  const { page, go, fits, close, content } = await open('en', 'light', 1280)
  try {
    await go(at('busy'))
    const nav = page.locator('[data-project-tabs]')
    await nav.getByRole('link', { name: 'Automations' }).waitFor()
    assert.deepEqual((await nav.getByRole('link').allTextContents()).map(text => text.replace(/\d+$/, '')),
      ['Overview', 'Chat', 'Tasks', 'Notes', 'Materials', 'Automations'])
    assert.equal(await page.locator('[data-project-navigation]').count(), 1, 'no second Project navigation beside the page')
    for (const [name, path] of [['Updates', 'updates'], ['Problems', 'inquiry'], ['Decisions', 'decisions']]) {
      await content.getByRole('navigation', { name: 'More in this Project' }).getByRole('link', { name, exact: true }).click()
      await page.waitForURL(`**${at('busy')}/${path}`)
      assert.match(await nav.locator('[aria-current="page"]').textContent(), /^Overview/)
      await page.getByTestId('project-menu').click()
      await page.getByRole('menuitem', { name, exact: true }).waitFor()
      await page.keyboard.press('Escape')
      await page.goBack()
    }
    await nav.getByRole('link', { name: 'Tasks', exact: true }).press('Enter')
    await page.waitForURL(`**${at('busy')}/board`)
    await content.getByRole('heading', { level: 1, name: 'Board' }).waitFor()
    await content.getByText('Check the home navigation with design').waitFor()
    await fits('Board')
    const scroller = await content.evaluateHandle(root => [...root.querySelectorAll('*')].find(node => node.scrollWidth > node.clientWidth + 40 && /auto|scroll/.test(getComputedStyle(node).overflowX)))
    if (await scroller.evaluate(node => Boolean(node))) assert.ok(await scroller.evaluate(node => { node.scrollLeft = 200; return node.scrollLeft > 0 }), 'the Board scrolls inside its Area')
    await page.locator('[data-project-header-slot]').getByRole('link', { name: 'Back to projects', exact: true }).click()
    await page.waitForURL('**/spaces/space-home/projects')
    await page.goBack()
    await content.getByRole('heading', { level: 1, name: 'Board' }).waitFor()
  } finally { await close() }
})

for (const [locale, theme, width] of [['zh-CN', 'light', 1440], ['en', 'dark', 1440], ['en', 'light', 390], ['zh-CN', 'dark', 390]]) {
  test(`General overview: busy, empty and read-only (${locale}, ${theme}, ${width})`, async () => {
    const { page, state, go, fits, shoot, content, close } = await open(locale, theme, width)
    try {
      await go(at('busy'))
      const priorities = content.getByRole('region', { name: L(locale, 'Needs your attention', '需要处理') })
      await priorities.waitFor()
      // The overview's items show first. The list is whole once the Board was read too: it adds the Task due today.
      await priorities.getByTestId('due-today').waitFor()
      assert.equal(await priorities.locator('li[data-tone]').count(), 5)
      const hidden = priorities.getByRole('button', { expanded: false })
      const total = 5 + Number((await hidden.textContent()).match(/\d+/)[0])
      await shoot(`general-busy-${locale}-${theme}-${width}`)
      if (width < 768) for (const link of await priorities.locator('li[data-tone] > div > div:last-child a').all()) assert.ok((await link.boundingBox()).height >= 43.5, 'touch targets')
      await hidden.click()
      assert.equal(await priorities.locator('li[data-tone]').count(), total, 'the rest is there on request')
      // A row says its state in words; colour alone never does.
      for (const row of await priorities.locator('li[data-tone]').all()) assert.ok((await row.locator('p').first().innerText()).trim())
      const titles = (await content.locator('li .font-medium a, li .font-medium').allTextContents()).filter(text => text.length > 24)
      assert.equal(new Set(titles).size >= titles.length / 2, true)
      await fits('busy')
      await go(at('empty'))
      await content.getByTestId('overview-empty').waitFor()
      await content.getByTestId('overview-empty').getByRole('link').first().waitFor()
      await shoot(`general-empty-${locale}-${theme}-${width}`)
      await fits('empty')
      await go(at('reader'))
      await content.getByTestId('overview-empty').waitFor()
      assert.equal(await content.getByRole('link', { name: L(locale, 'Add the first task', '添加第一个任务') }).count(), 0)
      await shoot(`general-readonly-${locale}-${theme}-${width}`)
      await fits('read-only')
      assert.deepEqual(state.writes, [])
    } finally { await close() }
  })
}

for (const [locale, theme, width, path] of [
  ['zh-CN', 'light', 1440, at('phd')], ['en', 'dark', 1440, at('phd')], ['zh-CN', 'dark', 390, at('phd')],
  ['en', 'light', 1280, standalone], ['zh-CN', 'light', 390, standalone],
]) {
  const door = path === standalone ? 'apply' : 'project'
  test(`PhD desk with a crowded Project (${door}, ${locale}, ${theme}, ${width})`, async () => {
    const { page, go, fits, shoot, close } = await open(locale, theme, width)
    try {
      await go(path)
      const desk = page.getByRole('region', { name: L(locale, 'PhD overview', '博士申请概览'), exact: true })
      const tab = name => desk.getByRole('tab', { name })
      const names = { today: L(locale, 'Today', '今天'), all: L(locale, /^All to do/, /^全部待办/), waiting: L(locale, /^Waiting/, /^等待中/), unread: L(locale, /^Unread/, /^未读提醒/) }
      const priorities = desk.getByRole('region', { name: L(locale, 'Priorities', '优先处理') })
      const rows = priorities.locator('li[data-tone]')
      await rows.first().waitFor()
      await tab(names.unread).filter({ hasText: String(UNREAD) }).waitFor()
      assert.match(await tab(names.all).textContent(), new RegExp(`${TODO}$`))
      assert.match(await tab(names.waiting).textContent(), new RegExp(`${WAITING}$`))
      assert.equal(await page.locator('[data-shell-chrome]').count() > 0, door === 'project')
      // Today's deadline, the supplement and the interview lead; the long tail does not fill the page.
      assert.equal(await rows.count(), 5)
      await rows.nth(0).getByText(L(locale, 'Submit the application', '提交网申')).first().waitFor()
      await rows.nth(1).getByText(L(locale, /^Certified transcript/, /盖章的成绩单/)).first().waitFor()
      await rows.nth(2).getByText(L(locale, /^Online interview/, /线上面试/)).first().waitFor()
      const upcoming = desk.getByRole('region', { name: L(locale, 'Coming up', '近期日程'), exact: true })
      const above = await rows.locator('.font-medium a').allTextContents()
      for (const line of await upcoming.locator('li[data-tone] .font-medium').allTextContents()) assert.ok(!above.includes(line), `${line} is not listed twice`)
      await fits('today')
      await shoot(`phd-${door}-today-${locale}-${theme}-${width}`)
      if (width >= 1280) {
        const last = await rows.last().boundingBox()
        assert.ok(last.y + last.height <= 900, 'what matters most fits the first screen')
      } else for (const button of await rows.getByRole('button').all()) assert.ok((await button.boundingBox()).height >= 43.5, 'touch targets')

      await tab(names.waiting).click()
      await desk.getByRole('tab', { name: names.waiting, selected: true }).waitFor()
      const waiting = desk.getByRole('tabpanel').locator('li[data-tone]')
      await waiting.first().waitFor()
      assert.equal(await waiting.count(), 10)
      await fits('waiting')
      await shoot(`phd-${door}-waiting-${locale}-${theme}-${width}`)
      await desk.getByRole('tabpanel').getByRole('button', { expanded: false }).click()
      assert.equal(await waiting.count(), WAITING)
      await desk.getByRole('tabpanel').getByRole('button', { expanded: true }).click()
      assert.equal(await waiting.count(), 10)

      await tab(names.all).click()
      await desk.getByRole('tab', { name: names.all, selected: true }).waitFor()
      await desk.getByRole('tabpanel').locator('li[data-tone]').first().waitFor()
      await shoot(`phd-${door}-all-${locale}-${theme}-${width}`)
      await desk.getByRole('tabpanel').getByRole('button', { name: L(locale, /more$/, /^还有/) }).last().click()
      assert.equal(await desk.getByRole('tabpanel').locator('li[data-tone]').count(), TODO)
      // Back from an application returns to the list it was opened from.
      await desk.getByRole('tabpanel').locator('li[data-tone] a[href*="record="]').first().click()
      await page.waitForURL(/\/board\?record=/)
      await page.goBack()
      await desk.getByRole('tab', { name: names.all, selected: true }).waitFor()
      await fits('all')
      // Each switch is one step back, not two.
      await page.goBack()
      await desk.getByRole('tab', { name: names.waiting, selected: true }).waitFor()
    } finally { await close() }
  })
}

test('PhD desk: sent, confirmed, complete, later, attendance and read all work from both doors', async () => {
  const { page, phd, go, shoot, close } = await open('en', 'light', 1280)
  try {
    const desk = page.getByRole('region', { name: 'PhD overview', exact: true })
    const tab = name => desk.getByRole('tab', { name })
    const row = text => desk.getByRole('tabpanel').locator('li[data-tone]').filter({ hasText: text })
    const evidence = async text => { await page.getByLabel('Evidence of sending or receipt').fill(text); await page.getByRole('button', { name: 'Apply changes' }).click() }
    await go(at('phd'))
    const transcript = row('Certified transcript')
    await transcript.getByRole('button', { name: 'Snooze this item for 24 hours' }).click()
    await transcript.getByRole('button', { name: 'Resume this item' }).click()
    await transcript.getByRole('button', { name: 'Snooze this item for 24 hours' }).waitFor()
    await transcript.getByRole('button', { name: 'Record sent' }).click()
    await shoot('phd-evidence-en-light-1280')
    await evidence('Uploaded to the portal')
    await tab(/^All to do 56$/).waitFor()
    // The other door shows what was just recorded, and can finish it.
    await go(`${standalone}?list=waiting`)
    await tab(/^Waiting 95$/).waitFor()
    await row('Certified transcript').getByRole('button', { name: 'Confirm received' }).click()
    await evidence('Admissions confirmed')
    await tab(/^Waiting 94$/).waitFor()

    await tab('Today').click()
    const receipt = row('Submit the application').first()
    await receipt.getByRole('button', { name: 'Record portal receipt' }).click()
    await evidence('Receipt 2027-001')
    await tab(/^All to do 55$/).waitFor()
    await desk.getByRole('button', { name: /^Meetings to confirm/ }).click()
    await row('Video call with a prospective supervisor').getByRole('button', { name: 'Mark attended' }).click()
    await tab(/^All to do 54$/).waitFor()
    await row('Send both referees').getByRole('button', { name: 'Complete' }).click()
    await tab(/^All to do 53$/).waitFor()
    await tab(/^Unread reminders/).click()
    await desk.getByRole('button', { name: 'Mark read (2)' }).click()
    await tab(/^Unread reminders 1$/).waitFor()
    await go(at('phd'))
    await tab(/^Unread reminders 1$/).waitFor()
    await tab(/^All to do 53$/).waitFor()
    assert.deepEqual(phd.writes.map(write => write.operation), ['reminder.update', 'reminder.update', 'item.update', 'item.update',
      'application.record_submission', 'item.confirm_attendance', 'task.set_status', 'activity.archive', 'activity.archive'])
  } finally { await close() }
})

test('PhD desk for a reader: the same lists, nothing to record', async () => {
  for (const path of [at('phd'), standalone]) {
    const { page, phd, go, shoot, close } = await open('en', 'dark', 1280, { canWrite: false })
    try {
      await go(path)
      const desk = page.getByRole('region', { name: 'PhD overview', exact: true })
      await desk.locator('li[data-tone]').first().waitFor()
      for (const name of ['Record sent', 'Record portal receipt', 'Complete', 'Mark attended']) assert.equal(await desk.getByRole('button', { name }).count(), 0, name)
      await desk.getByRole('link', { name: /^Open application/ }).first().waitFor()
      if (path !== standalone) await shoot('phd-readonly-en-dark-1280')
      assert.deepEqual(phd.writes, [])
    } finally { await close() }
  }
})

test('Moving between Projects keeps each one’s own layout and content', async () => {
  const { page, go, content, close } = await open('zh-CN', 'light', 1440)
  try {
    await go(at('phd'))
    const identity = page.locator('aside[data-project-navigation]')
    await content.getByRole('tab', { name: /^全部待办/ }).waitFor()
    await page.locator('[data-project-header-slot]').getByRole('link', { name: '返回项目列表', exact: true }).click()
    await page.waitForURL('**/projects')
    await page.getByRole('link', { name: /团队知识库/ }).first().click()
    await content.getByRole('heading', { level: 1, name: '项目概览' }).waitFor()
    await content.getByTestId('overview-schedule').waitFor()
    assert.equal(await content.getByText('提交网申').count(), 0)
    assert.equal(await identity.getByRole('link', { name: '申请总表' }).count(), 0)
    await page.goBack()
    await page.goBack()
    await content.getByRole('tab', { name: /^全部待办/ }).waitFor()
    assert.equal(await content.getByText('让新同事第一周就能独立找到答案').count(), 0)
    await identity.getByRole('link', { name: '申请总表' }).waitFor()
  } finally { await close() }
})

for (const [theme, width, unread] of [['light', 1440, false], ['dark', 390, true]]) {
  test(`A save that ends after the Project was left and opened again brings nothing back (${theme}, ${width}, ${unread ? 'the other one still loading' : 'the other one read'})`, async () => {
    const path = '/projects/project-busy', saved = Promise.withResolvers(), loading = Promise.withResolvers()
    let answer
    const { page, state, go, fits, close } = await open('en', theme, width, { mock: { extra: async (asked, request) => {
      if (asked === '/actions/project.update') { await saved.promise; answer = { ...state.projects.busy, name: 'Named before leaving' }; return { status: 'succeeded', data: { id: 'project-busy', space_id: 'space-home' } } }
      // What the save itself reads afterwards, and what the Project is by then.
      if (asked === path && answer) { const own = answer; answer = undefined; state.projects.busy = { ...state.projects.busy, name: 'Named by a colleague' }; return own }
      if (unread && asked === '/projects/project-empty' && request.method() === 'GET') await loading.promise
    } } })
    try {
      const name = page.locator('[data-project-name]'), named = text => name.filter({ hasText: text }).waitFor()
      /** Straight from one Project to the other: the list between them is passed over, as in the browser's history menu. */
      const jump = by => page.evaluate(by => history.go(by), by)
      await go(at('busy')); await named('Team knowledge base')
      await page.locator('[data-project-header-slot]').getByRole('link', { name: 'Back to projects', exact: true }).click()
      await page.getByRole('link', { name: /Balcony makeover/ }).first().click()
      await page.waitForURL(`**${at('empty')}`)
      await jump(-2); await named('Team knowledge base')

      await page.getByTestId('project-menu').click(); await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Project settings' })
      await dialog.getByLabel(/^Name/).fill('Named before leaving')
      await dialog.getByRole('button', { name: 'Save changes' }).click()
      await dialog.getByRole('button', { name: 'Cancel' }).click(); await dialog.waitFor({ state: 'detached' })
      await jump(2)
      await (unread ? page.getByText('Loading Project…').waitFor() : named('Balcony makeover'))
      const metadataReads = () => state.reads.filter(read => read === path).length, before = metadataReads()
      await jump(-2); await named('Team knowledge base')
      // The name may still be what the first visit read: go on once this one has asked for the Project itself.
      const deadline = Date.now() + 12_000
      while (metadataReads() === before) {
        assert.ok(Date.now() < deadline, `the Project was not read again within 12 s of being opened again (GET ${path}: ${before} before, none since)`)
        await page.waitForTimeout(50)
      }
      await page.evaluate(() => {
        const shown = () => document.querySelector('[data-project-name]')?.textContent, names = window.shownNames = [shown()]
        new MutationObserver(() => { if (names.at(-1) !== shown()) names.push(shown()) }).observe(document.body, { subtree: true, childList: true, characterData: true })
      })
      saved.resolve()
      await named('Named by a colleague')
      assert.deepEqual(await page.evaluate(() => window.shownNames), ['Team knowledge base', 'Named by a colleague'], 'the late answer was never on the screen')
      assert.deepEqual(state.writes, ['POST /actions/project.update'])
      await fits('after the late save')
    } finally { loading.resolve(); await close() }
  })
}
