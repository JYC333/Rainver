import assert from 'node:assert/strict'
import { test } from 'node:test'
import { at, L, open } from './project-workbench.harness.mjs'
import { tabsFixture } from './project-tabs.fixture.mjs'

// The Project's six tabs, its phone frame and Materials, in the built app with synthetic data only.
const names = locale => locale === 'zh-CN' ? ['概览', '对话', '任务', '笔记', '资料', '自动化'] : ['Overview', 'Chat', 'Tasks', 'Notes', 'Materials', 'Automations']

for (const [locale, theme, width] of [['zh-CN', 'light', 320], ['zh-CN', 'dark', 390], ['en', 'light', 390], ['en', 'dark', 320], ['zh-CN', 'light', 900], ['en', 'dark', 1280], ['zh-CN', 'light', 1280]]) {
  test(`Six tabs, one row, in every Area (${locale}, ${theme}, ${width})`, async () => {
    const { page, state, go, fits, shoot, close } = await open(locale, theme, width, { mock: { extra: tabsFixture(locale).extra } })
    try {
      await go(at('busy'))
      const tabs = page.locator('[data-project-tabs]'), links = tabs.getByRole('link')
      await links.first().waitFor()
      assert.deepEqual((await links.allTextContents()).map(text => text.replace(/\d+$/, '')), names(locale))
      const boxes = await Promise.all((await links.all()).map(link => link.boundingBox()))
      assert.equal(new Set(boxes.map(box => Math.round(box.y))).size, 1, 'one row')
      if (width < 768) {
        assert.ok(boxes.every(box => box.height >= 43.5 && box.width >= 43.5), `touch targets ${JSON.stringify(boxes)}`)
        if (locale === 'zh-CN') assert.ok(boxes.at(-1).x + boxes.at(-1).width <= width + 1, 'six Chinese tabs fit without scrolling')
        assert.equal(await page.getByTestId('mobile-tab-bar').count() ? await page.getByTestId('mobile-tab-bar').isVisible() : false, false, 'no second bar inside a Project')
      }
      for (const [index, area] of ['', 'conversations', 'board', 'notes', 'sources', 'automations'].entries()) {
        await go(`${at('busy')}${area && `/${area}`}`)
        const current = tabs.locator('[aria-current="page"]')
        await current.waitFor()
        assert.match(await current.textContent(), new RegExp(names(locale)[index]))
        const box = await current.boundingBox()
        assert.ok(box.x >= -1 && box.x + box.width <= width + 1, `${area}: the current tab is in view`)
        await page.waitForTimeout(350)
        await fits(area || 'overview')
        assert.equal(await page.locator('[data-project-area-content]').getByText('Not in this fixture').count(), 0, `${area}: every read has an answer`)
        if (area === 'conversations') await page.getByRole('button', { name: L(locale, /Private chat/i, /私聊 \d/) }).waitFor()
        if (area === 'notes') await page.getByText(L(locale, 'Interview notes', '访谈记录')).filter({ visible: true }).first().waitFor()
        if (width < 768 && area === 'conversations') await tappable(page, area, [L(locale, /^Imported conversations$/, /^导入的对话$/), L(locale, /^Private chat/, /^私聊/)])
        if (width < 768 && area === 'notes') await tappable(page, area, [L(locale, /^New note$/, /^新建笔记$/), L(locale, /^New folder$/, /^新建文件夹$/), L(locale, /^Search notes$/, /^搜索笔记$/)])
        await shoot(`tabs-${area || 'overview'}-${locale}-${theme}-${width}`)
      }
      if (width < 768) {
        await go('/spaces/space-home/projects')
        await page.locator('nav').filter({ has: page.getByRole('link', { name: L(locale, 'Projects', '项目') }) }).last().waitFor()
        await page.waitForTimeout(300)
        await shoot(`projects-list-${locale}-${theme}-${width}`)
      }
      if (process.env.WORKBENCH_UNKNOWN) console.log([...state.unknown].join('\n'))
    } finally { await close() }
  })
}

for (const [locale, theme, width] of [['zh-CN', 'light', 1280], ['en', 'dark', 1280], ['zh-CN', 'dark', 390], ['en', 'light', 320]]) {
  test(`Materials: one sidebar, one search, places told apart (${locale}, ${theme}, ${width})`, async () => {
    const { page, state, go, fits, shoot, close } = await open(locale, theme, width, { mock: { extra: tabsFixture(locale).extra } })
    const phone = width < 768
    try {
      await go(`${at('busy')}/sources`)
      const sidebar = page.getByTestId('materials-sidebar')
      await sidebar.waitFor()
      if (phone) {
        const rows = sidebar.getByRole('navigation').getByRole('link', { name: /handbook/ })
        await rows.nth(1).filter({ hasText: 'Studio laptop · Git · /home/avery/code/handbook' }).waitFor()
        await shoot(`materials-list-${locale}-${theme}-${width}`)
        await rows.nth(1).click()
      } else {
        await sidebar.getByRole('button', { name: L(locale, 'Location', '位置') }).or(sidebar.getByRole('button', { name: L(locale, 'Reading materials', '阅读材料') })).first().click()
        await page.getByRole('option', { name: 'handbook' }).nth(1).filter({ hasText: 'Studio laptop · Git · /home/avery/code/handbook' }).waitFor()
        await shoot(`materials-switch-${locale}-${theme}-${width}`)
        await page.getByRole('option', { name: 'handbook' }).nth(1).click()
      }
      await page.waitForURL(/files\?folder=folder-web/)
      const files = page.getByTestId('files-sidebar')
      await files.getByRole('button', { name: /README\.md/ }).waitFor()
      await files.getByText('/home/avery/code/handbook').waitFor()
      await fits('files')
      await shoot(`files-list-${locale}-${theme}-${width}`)
      await files.getByRole('button', { name: /README\.md/ }).click()
      await page.getByText('Start with the first week.').waitFor()
      await shoot(`files-open-${locale}-${theme}-${width}`)
      await fits('file')
      if (phone) {
        assert.equal(await files.isVisible(), false)
        await page.getByRole('button', { name: L(locale, 'Back to the file list', '返回文件列表') }).click()
        await files.waitFor()
        // The device's own Back goes the same one step.
        await files.getByRole('button', { name: /CHANGELOG\.md/ }).click()
        await files.waitFor({ state: 'hidden' })
        await page.goBack()
        await files.waitFor()
        assert.match(page.url(), /files\?folder=folder-web$/)
      }
      const search = files.getByRole('searchbox')
      await search.fill('onboarding')
      await search.press('Enter')
      await page.waitForURL(/tab=search/)
      await page.getByText('docs/onboarding.md').nth(1).waitFor()
      await page.getByText(L(locale, /Office desktop is offline/, /Office desktop 离线/)).waitFor()
      const reading = page.getByRole('region', { name: L(locale, 'Reading materials', '阅读材料') })
      await reading.getByRole('link', { name: L(locale, /What new colleagues ask/, /新同事第一周/) }).waitFor()
      const twins = reading.getByRole('link', { name: L(locale, /Writing an onboarding guide/, /怎样写入职指南/) })
      const [original, update] = await twins.allInnerTexts()
      assert.equal(await twins.count(), 2)
      assert.doesNotMatch(original, L(locale, /Topic update/, /主题变化/))
      assert.match(update, L(locale, /Topic update[\s\S]*Onboarding practice[\s\S]*second-edition/, /主题变化[\s\S]*入职实践[\s\S]*second-edition/))
      assert.match(await twins.nth(1).getAttribute('href'), /change=v2/)
      await summaryOnly(reading, locale)
      // Below them the person's own annotations and Notes with the words, of this Project.
      const asked = page.waitForRequest(request => request.url().includes('/reader/searchable-texts'))
      await page.getByRole('link', { name: L(locale, 'Notes on onboarding', '入职笔记') }).waitFor()
      await page.getByRole('link', { name: L(locale, /somebody has time/, /有人答疑/) }).waitFor()
      await page.getByRole('button', { name: L(locale, 'Extract text so it can be searched', '提取文字以便搜索') }).click()
      assert.equal(new URL((await asked).url()).searchParams.get('project_id'), 'project-busy')
      await page.getByText(L(locale, 'Field report 1', '实地报告 1')).first().waitFor()
      await fits('search')
      await shoot(`materials-search-${locale}-${theme}-${width}`)
      await page.getByRole('link', { name: /onboarding\.md/ }).nth(1).click()
      await page.waitForURL(/folder=folder-web&path=docs%2Fonboarding\.md/)
      await page.getByText('Start with the first week.').waitFor()
      assert.deepEqual(state.writes, [], 'browsing and searching change nothing')
    } finally { await close() }
  })
}

test('Browsing another Folder never sets where a new conversation will run', async () => {
  const { page, state, go, close } = await open('en', 'light', 1440, { mock: { extra: tabsFixture('en').extra } })
  try {
    await go(`${at('busy')}/files?folder=folder-web`)
    await page.getByTestId('files-sidebar').getByRole('button', { name: /README\.md/ }).waitFor()
    await page.getByTestId('files-sidebar').getByRole('button', { name: 'handbook', exact: true }).first().click()
    await page.getByRole('option', { name: 'api-server' }).click()
    await page.getByTestId('files-sidebar').getByText('/srv/work/api-server').waitFor()
    assert.deepEqual(state.writes, [])
  } finally { await close() }
})

/** Every floating button of the page, as drawn now. */
/** A material held at its summary shows it whole and says so, and no part of the row is a link. */
async function summaryOnly(region, locale) {
  const row = region.getByRole('listitem').filter({ hasText: L(locale, 'Survey of onboarding in twelve small teams', '十二个小团队的入职调查') })
  await row.getByText(L(locale, 'Summary access only', '仅可访问摘要')).waitFor()
  await row.getByText(L(locale, /a named contact halves the questions/, /提问能减少一半/)).waitFor()
  assert.equal(await row.getByRole('link').count(), 0)
}

const floating = page => page.locator('[data-floating-launcher], [data-project-chat-trigger]').evaluateAll(all => all.filter(el => el.checkVisibility()).map(el => { const { x, y, right, bottom } = el.getBoundingClientRect(); return { x, y, right, bottom } }))
async function clearOf(page, locator, label) {
  const box = await locator.boundingBox(), launchers = await floating(page)
  assert.ok(box && launchers.length >= 2, `${label}: shown, with the launchers there`)
  for (const other of launchers) assert.ok(box.x >= other.right || other.x >= box.x + box.width || box.y >= other.bottom || other.y >= box.y + box.height, `${label} is under a floating button: ${JSON.stringify({ box, other })}`)
}

/** What a finger must hit: every named control of the page's content is a 44px target. */
async function tappable(page, label, names) {
  const small = await page.locator('[data-project-area-content]').locator('button, [role=tab]').evaluateAll(all => all.filter(el => el.checkVisibility()).map(el => { const { width, height } = el.getBoundingClientRect(); return { name: (el.getAttribute('aria-label') || el.textContent).trim(), width, height } }))
  for (const name of names) {
    const found = small.filter(item => name.test(item.name))
    assert.ok(found.length, `${label}: ${name} is shown`)
    for (const item of found) assert.ok(item.width >= 43.5 && item.height >= 43.5, `${label}: too small to tap ${JSON.stringify(item)}`)
  }
}

for (const [locale, theme, width] of [['zh-CN', 'dark', 390], ['en', 'light', 320], ['zh-CN', 'light', 320], ['en', 'dark', 390]]) {
  test(`A phone's file status and last lines stay clear of the floating buttons, reading and editing (${locale}, ${theme}, ${width})`, async () => {
    const { page, go, fits, shoot, close } = await open(locale, theme, width, { mock: { extra: tabsFixture(locale).extra } })
    try {
      await go(`${at('busy')}/files?folder=folder-web`)
      await page.getByTestId('files-sidebar').getByRole('button', { name: /README\.md/ }).click()
      const status = page.getByTestId('file-status'), text = page.locator('.cm-content')
      await status.waitFor()
      await clearOf(page, status, 'status')
      await fits('file')
      // The end of the file scrolls clear of them too.
      await page.locator('.cm-scroller').evaluate(el => { el.scrollTop = el.scrollHeight })
      await page.waitForTimeout(150)
      await clearOf(page, page.locator('.cm-line').filter({ hasText: 'One more line.' }).last(), 'last line')
      await shoot(`file-end-${locale}-${theme}-${width}`)
      await page.locator('.cm-scroller').evaluate(el => { el.scrollTop = 0 })
      await text.click({ position: { x: 60, y: 10 } })
      await page.keyboard.type('Edited ')
      await page.getByTestId('files-content').getByText(L(locale, /Unsaved|Saving|Draft/i, /未保存|正在保存|草稿/)).first().waitFor()
      await clearOf(page, status, 'status while editing')
      await clearOf(page, page.getByRole('button', { name: L(locale, 'Save to Folder', '保存到文件夹') }), 'save')
      await tappable(page, 'file', [L(locale, /^Save to Folder$/, /^保存到文件夹$/), L(locale, /^History$/, /^历史$/), L(locale, /^Close tab$/, /^关闭标签/), L(locale, /^Citing notes$/, /^引用此内容的笔记$/), /^README\.md$/])
      await fits('editing')
      await shoot(`file-editing-${locale}-${theme}-${width}`)
    } finally { await close() }
  })
}

test('On a phone a Folder chosen by hand stays chosen: open, Back, Back, Forward and reload', async () => {
  const { page, state, go, close } = await open('en', 'light', 390, { mock: { extra: tabsFixture('en').extra } })
  try {
    await go(`${at('busy')}/sources`)
    await page.getByTestId('materials-sidebar').getByRole('link', { name: /api-server/ }).click()
    await page.waitForURL(/files\?folder=folder-api$/)
    const files = page.getByTestId('files-sidebar'), content = page.getByTestId('files-content')
    await files.getByRole('button', { name: /README\.md/ }).waitFor()
    await files.getByRole('button', { name: 'api-server', exact: true }).first().click()
    await page.getByRole('option', { name: 'handbook' }).nth(1).click()
    await files.getByText('/home/avery/code/handbook').waitFor()
    await page.waitForURL(/folder=folder-web$/)
    await files.getByRole('button', { name: /README\.md/ }).click()
    await content.getByText('Start with the first week.').waitFor()
    assert.match(page.url(), /folder=folder-web/); assert.match(page.url(), /path=README\.md/)
    await page.waitForTimeout(500)
    assert.equal(await content.getByText('Start with the first week.').isVisible(), true, 'the old link does not empty the editor')
    await page.reload()
    await content.getByText('Start with the first week.').waitFor()
    await page.goBack()
    await files.getByText('/home/avery/code/handbook').waitFor()
    assert.match(page.url(), /files\?folder=folder-web$/)
    await page.goForward()
    await content.getByText('Start with the first week.').waitFor()
    await page.getByRole('button', { name: 'Back to the file list' }).click()
    await files.waitFor()
    await page.goBack()
    await page.getByTestId('materials-sidebar').waitFor()
    assert.deepEqual(state.writes, [])
  } finally { await close() }
})

test('On a phone, an edit that cannot be kept stays behind the list, and a reload opens the list', async () => {
  const { page, go, shoot, close } = await open('zh-CN', 'light', 390, { mock: { extra: tabsFixture('zh-CN', { draftsFail: true }).extra } })
  try {
    await go(`${at('busy')}/files?folder=folder-web`)
    const files = page.getByTestId('files-sidebar')
    await files.getByRole('button', { name: /README\.md/ }).click()
    await page.locator('.cm-content[contenteditable=true]').click({ position: { x: 60, y: 10 } })
    await page.keyboard.type('Edited ')
    await page.getByRole('button', { name: '返回文件列表' }).click()
    await files.getByRole('button', { name: /CHANGELOG\.md/ }).click()
    await page.locator('[data-sonner-toast]').first().waitFor()
    await page.waitForTimeout(300)
    assert.equal(await files.isVisible(), true)
    assert.match(page.url(), /files\?folder=folder-web$/)
    await shoot('files-draft-kept-list-zh-CN-light-390')
    // Opened again, the edit is still there.
    await files.getByRole('button', { name: /README\.md/ }).click()
    await page.locator('.cm-content').getByText(/Edited/).waitFor()
    await page.getByRole('button', { name: '返回文件列表' }).click()
    page.on('dialog', dialog => void dialog.accept())
    await page.reload()
    await files.getByRole('button', { name: /README\.md/ }).waitFor()
    await page.waitForTimeout(400)
    assert.equal(await files.isVisible(), true)
    assert.equal(await page.locator('.cm-content').count(), 0, 'no file was opened by the reload')
  } finally { await close() }
})

test('A conversation started after browsing another Folder is initialized without it', async () => {
  const { state: done, extra } = tabsFixture('en')
  const { page, go, close } = await open('en', 'light', 1440, { mock: { extra } })
  try {
    await go(`${at('busy')}/files?folder=folder-web`)
    const files = page.getByTestId('files-sidebar')
    await files.getByRole('button', { name: 'handbook', exact: true }).first().click()
    await page.getByRole('option', { name: 'api-server' }).click()
    await files.getByText('/srv/work/api-server').waitFor()
    await page.locator('[data-project-tabs]').getByRole('link', { name: /Overview/ }).click()
    await page.getByRole('button', { name: 'New chat' }).click()
    await page.waitForURL(/rooms\?room=room-project-busy&new=1/)
    await page.getByRole('button', { name: /^Conversation settings · / }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('tab', { name: 'Runtime environment' }).click()
    await dialog.getByRole('button', { name: 'Configure conversation' }).click()
    await page.waitForURL(/conversation=conversation-new-1/)
    await dialog.getByRole('tab', { name: 'Runtime environment' }).click()
    // Nothing is chosen for them: neither the Folder they looked at nor any other.
    const primary = dialog.getByRole('button', { name: 'Working folder' })
    await primary.waitFor()
    assert.doesNotMatch(await primary.innerText(), /api-server|handbook/)
    assert.equal(await dialog.getByRole('button', { name: 'Confirm execution context' }).isEnabled(), false)
    await primary.click()
    await page.getByRole('option', { name: 'Managed workspace', exact: true }).click()
    await dialog.getByRole('button', { name: 'Confirm execution context' }).click()
    await page.waitForTimeout(300)
    assert.equal(done.calls.filter(call => call.path === '/actions/room.conversation.create').length, 1)
    assert.ok(done.initialized, 'it was really initialized')
    assert.deepEqual(done.initialized.selection, { execution_host_id: 'host-1', primary: { kind: 'managed' } })
    assert.doesNotMatch(JSON.stringify(done.calls), /folder-api|folder-web/)
  } finally { await close() }
})

for (const [locale, theme, width] of [['zh-CN', 'dark', 390], ['en', 'light', 1280]]) {
  test(`The overview starts a conversation, a note and a task once each, and runs none of them (${locale}, ${theme}, ${width})`, async () => {
    const { state: done, extra } = tabsFixture(locale)
    const { page, go, shoot, close } = await open(locale, theme, width, { mock: { extra } })
    const count = path => done.calls.filter(call => call.path === path).length
    const again = async () => { await page.reload(); await page.waitForTimeout(700); await page.goBack(); await page.waitForTimeout(400); await page.goForward(); await page.waitForTimeout(700) }
    try {
      await go(at('busy'))
      const start = page.getByRole('group', { name: L(locale, 'Start something', '快速开始') })
      await start.getByRole('link', { name: L(locale, 'Write note', '记笔记') }).click()
      await page.waitForURL(/notes\/note-3/)
      await page.getByLabel(L(locale, 'Note title', '笔记标题')).waitFor()
      await shoot(`overview-note-${locale}-${theme}-${width}`)
      await again()
      assert.equal(count('/actions/knowledge.note.create'), 1)
      assert.equal(done.calls.find(call => call.path === '/actions/knowledge.note.create').body.collection_id, 'notebook')

      await go(at('busy'))
      await start.getByRole('link', { name: L(locale, 'Add task', '添加任务') }).click()
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('textbox').first().fill(L(locale, 'Check the glossary', '检查术语表'))
      await shoot(`overview-task-${locale}-${theme}-${width}`)
      await dialog.getByRole('button', { name: L(locale, 'Create task', '创建任务') }).click()
      await dialog.waitFor({ state: 'hidden' })
      await again()
      assert.equal(await dialog.count(), 0, 'the form does not open by itself again')
      assert.equal(done.tasks.length, 1)
      assert.equal(done.tasks[0].project_id, 'project-busy'); assert.equal(done.tasks[0].board_column.column_key, 'ready'); assert.equal(done.tasks[0].assigned_agent_id, null)

      await go(at('busy'))
      await start.getByRole('button', { name: L(locale, 'New chat', '新建对话') }).click()
      await page.waitForURL(/rooms\?room=room-project-busy&new=1/)
      await page.waitForTimeout(700)
      await shoot(`overview-chat-${locale}-${theme}-${width}`)
      assert.ok(count('/actions/room.conversation.create') <= 1)
      const made = done.calls.map(call => call.path).filter(path => !/ensure_project|presence|heartbeat|attention/.test(path))
      assert.deepEqual(made.filter(path => /run|dispatch|fire|turn|execution|message/.test(path)), [], 'nothing was set to work')
    } finally { await close() }
  })
}

for (const [locale, theme, width] of [['zh-CN', 'light', 1280], ['en', 'dark', 390], ['zh-CN', 'dark', 320], ['en', 'light', 1280]]) {
  test(`Materials with no Folder leads to connecting one, and lists what was opened (${locale}, ${theme}, ${width})`, async () => {
    const { page, go, fits, shoot, close } = await open(locale, theme, width, { mock: { extra: tabsFixture(locale, { noFolders: true }).extra } })
    try {
      await go(`${at('busy')}/sources`)
      const sidebar = page.getByTestId('materials-sidebar'), connect = sidebar.getByRole('link', { name: L(locale, 'Connect a Folder', '连接文件夹') }).filter({ visible: true })
      await connect.waitFor()
      await shoot(`materials-no-folder-${locale}-${theme}-${width}`)
      await connect.click()
      await page.getByRole('dialog').waitFor()
      await page.goBack()
    } finally { await close() }
    const { page: again, go: visit, fits: fit, shoot: shot, close: end } = await open(locale, theme, width, { mock: { extra: tabsFixture(locale).extra } })
    try {
      await visit(`${at('busy')}/files?folder=folder-web&path=README.md`)
      await again.getByText('Start with the first week.').waitFor()
      await visit(`${at('busy')}/sources?tab=recent`)
      await again.getByRole('link', { name: L(locale, /Writing an onboarding guide/, /怎样写入职指南/) }).waitFor()
      await again.getByRole('link', { name: /README\.md.*handbook · Studio laptop/ }).waitFor()
      await summaryOnly(again.getByRole('region', { name: L(locale, 'Reading materials', '阅读材料') }), locale)
      await fit('recent')
      await shot(`materials-recent-${locale}-${theme}-${width}`)
      // The chosen place says which of two Folders named alike it is.
      await visit(`${at('busy')}/sources?tab=search&q=onboarding&in=folder-web`)
      await again.getByTestId('search-place').filter({ hasText: 'Studio laptop · Git · /home/avery/code/handbook' }).waitFor()
      await again.getByRole('button', { name: L(locale, 'Search in', '搜索范围') }).click()
      assert.equal(await again.getByRole('option', { name: /handbook/ }).count(), 2)
      await fit('scope')
      await shot(`materials-scope-${locale}-${theme}-${width}`)
    } finally { await end() }
  })
}

for (const [locale, theme, width] of [['zh-CN', 'dark', 390], ['en', 'light', 1280]]) {
  test(`A Project's automations: what the empty list means, and only this Project's rows (${locale}, ${theme}, ${width})`, async () => {
    const { page, go, fits, shoot, close } = await open(locale, theme, width, { mock: { extra: tabsFixture(locale).extra } })
    try {
      await go(`${at('busy')}/automations`)
      await page.getByText(L(locale, 'Weekly link check', '每周检查失效链接')).waitFor()
      await page.getByText(L(locale, /Its Agent tasks and Workflows are listed separately below/, /Agent 任务和工作流在下方单独列出/)).waitFor()
      assert.equal(await page.getByText(L(locale, 'Balcony watering plan', '阳台浇水计划')).count(), 0)
      if (width < 768) await tappable(page, 'automations', [L(locale, /^Run now$/, /^立即运行$/), L(locale, /^Pause$/, /^暂停$/), L(locale, /^Archive$/, /^归档$/)])
      await fits('automations')
      await shoot(`automations-${locale}-${theme}-${width}`)
    } finally { await close() }
  })
}
