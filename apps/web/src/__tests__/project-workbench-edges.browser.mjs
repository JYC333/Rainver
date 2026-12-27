import assert from 'node:assert/strict'
import { test } from 'node:test'
import { at, L, open, standalone } from './project-workbench.harness.mjs'
import { dayFrom } from './project-workbench.fixture.mjs'
import { WAITING } from './phd-workbench.fixture.mjs'

// What the Project overview and the PhD desk must hold to at their edges: what they leave out,
// long text in a narrow list, controls that float over the page, and what a person was in the
// middle of when a dialog closes, a request is refused or the window changes width.

const stamp = (offset, time) => new Date(`${dayFrom(offset)}T${time}:00`).toISOString()
/** Every review reads the Project's Notes; none of these Projects has one unless the test says so. */
const reviewNotes = items => path => path === '/knowledge/notes/query' ? { items, total: items.length, has_more: false } : undefined

/** Each element's box, checked against the finger-sized minimum. */
async function fingerSized(scope, label, selector = 'button, a[href], input:not([type=checkbox]):not([type=radio]), [role=combobox]') {
  const small = await scope.evaluate((root, query) => [...root.querySelectorAll(query)].filter(node => {
    const box = node.getBoundingClientRect(), style = getComputedStyle(node)
    // Text links inside a sentence, and things only a screen reader meets, are not targets of their own.
    return box.width > 1 && box.height > 1 && style.visibility !== 'hidden' && style.opacity !== '0' && !node.closest('[aria-hidden=true], [hidden], .sr-only, p')
      && (box.height < 43.5 || (node.matches('button') && box.width < 43.5))
  }).map(node => `${node.getAttribute('aria-label') ?? node.textContent.trim().slice(0, 40)} ${Math.round(node.getBoundingClientRect().width)}×${Math.round(node.getBoundingClientRect().height)}`), selector)
  assert.deepEqual(small, [], `${label}: every target is 44px`)
}
/** Scrolled into view by the person, the element is what a tap on its middle and edges would hit. */
async function uncovered(locator, label) {
  const hit = await locator.evaluate(node => {
    node.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'instant' })
    for (let parent = node.parentElement; parent; parent = parent.parentElement) if (parent.scrollHeight > parent.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(parent).overflowY)) parent.scrollTop = parent.scrollHeight
    document.scrollingElement.scrollTop = document.scrollingElement.scrollHeight
    const box = node.getBoundingClientRect()
    return [[.5, .5], [.02, .5], [.98, .5], [.5, .05], [.5, .95]].map(([x, y]) => {
      const top = document.elementFromPoint(box.left + box.width * x, box.top + box.height * y)
      return top && (node.contains(top) || top.contains(node)) ? null : `${Math.round(box.left)},${Math.round(box.top)} under ${top?.outerHTML.slice(0, 120)}`
    }).filter(Boolean)
  })
  assert.deepEqual(hit, [], `${label}: nothing floats over it at the end of the page`)
}

for (const [locale, theme, width] of [['zh-CN', 'light', 1440], ['en', 'dark', 390]]) {
  test(`The overview lists this Project's own dated work and no event of the Space (${locale}, ${width})`, async () => {
    const { page, state, go, shoot, content, close } = await open(locale, theme, width, { mock: { extra: reviewNotes([]) } })
    try {
      // The Space does have events, readable to this person, around the same days.
      const events = state.data['project-busy'].events.map(event => event.title)
      assert.equal(events.length, 2)
      const card = state.data['project-busy'].cards.find(item => item.id === 'task-agent')
      card.due_at = `${dayFrom(2)}T00:00:00.000Z`; card.due_date_only = true
      for (const project of ['busy', 'empty', 'reader']) {
        await go(at(project))
        await content.getByTestId(project === 'busy' ? 'overview-schedule' : 'overview-empty').waitFor()
        for (const title of events) assert.equal(await content.getByText(title).count(), 0, `${project}: ${title}`)
        assert.equal(await content.getByRole('link', { name: L(locale, 'Open calendar', '打开日历') }).count(), 1, `${project}: the way to the Calendar stays`)
      }
      assert.deepEqual(state.reads.filter(path => path.startsWith('/calendar')), [], 'the overview asks for no event at all')
      await go(at('busy'))
      const schedule = content.getByTestId('overview-schedule')
      await schedule.locator('li').first().waitFor()
      assert.equal(await schedule.locator('li').count(), 3, 'the Project’s dated Tasks')
      // The one an Agent is on says so where work in progress is, with its date, and only there.
      const running = content.getByTestId('pulse-in-progress').locator('li').filter({ hasText: card.title })
      assert.match(await running.innerText(), L(locale, /Running[\s\S]*Due/, /运行中[\s\S]*截止/))
      assert.equal(await content.getByText(card.title, { exact: true }).count(), 1)
      await schedule.scrollIntoViewIfNeeded()
      await shoot(`edges-own-schedule-${locale}-${theme}-${width}`)
      await content.getByRole('link', { name: L(locale, 'Open calendar', '打开日历') }).click()
      await page.waitForURL('**/calendar')
    } finally { await close() }
  })
}

test('The weekly review opens with nothing written, with notes only, and after the updates could not be read', async () => {
  const { page, state, go, shoot, content, close } = await open('zh-CN', 'dark', 390, { mock: { extra: reviewNotes([{ id: 'note-1', title: '阳台尺寸', excerpt: '长 3.2 米' }]) } })
  try {
    const trigger = content.getByRole('button', { name: '本周复盘' })
    // Completed today: the fixture's "yesterday" is last week on a Monday.
    state.data['project-busy'].cards.find(card => card.id === 'task-done').completed_at = stamp(0, '00:01')
    await go(at('empty'))
    await content.getByTestId('overview-empty').waitFor()
    await trigger.click()
    const dialog = page.getByRole('dialog', { name: '本周复盘' })
    await dialog.getByText('阳台尺寸').waitFor()
    await shoot('edges-review-notes-only-zh-CN-dark-390')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    state.failing.add('/projects/project-busy/updates')
    await go(at('busy'))
    await content.getByRole('alert').waitFor()
    await trigger.click()
    await dialog.getByRole('alert').waitFor()
    state.failing.clear()
    await dialog.getByRole('button', { name: '重试' }).click()
    await dialog.getByText('搬迁旧的入职材料', { exact: true }).waitFor()
  } finally { await close() }
})

for (const [locale, theme, width] of [['en', 'light', 1440], ['zh-CN', 'dark', 390]]) {
  test(`An empty Project leads with one action, its goal (${locale}, ${width})`, async () => {
    const { page, state, go, content, shoot, close } = await open(locale, theme, width)
    try {
      await go(at('empty'))
      await content.getByTestId('overview-empty').waitFor()
      const define = content.getByRole('button', { name: L(locale, 'Define the goal', '确定目标') })
      const filled = await content.evaluate(root => {
        const probe = document.createElement('span'); probe.style.background = 'var(--primary)'; root.append(probe)
        const colour = getComputedStyle(probe).backgroundColor; probe.remove()
        return [...root.querySelectorAll('a, button')].filter(node => getComputedStyle(node).backgroundColor === colour).map(node => node.textContent)
      })
      assert.deepEqual(filled, [await define.textContent()])
      assert.equal(await content.getByText(L(locale, 'Nothing is waiting on you.', '现在没有需要你处理的事。')).count(), 0)
      await define.click()
      await page.getByRole('dialog').waitFor()
      await page.waitForTimeout(300)
      if (width < 768) await fingerSized(page.getByRole('dialog'), 'goal editor')
      await shoot(`edges-goal-editor-${locale}-${theme}-${width}`)
      await page.keyboard.press('Escape')
      await page.getByRole('dialog').waitFor({ state: 'detached' })
      await page.waitForFunction(name => document.activeElement?.textContent === name, await define.textContent())
      assert.deepEqual(state.writes, [])
    } finally { await close() }
  })
}

for (const locale of ['en', 'zh-CN']) {
  test(`A dated row keeps its day, its time and its title apart at every width (${locale})`, async () => {
    // A linked start and due on different days, each close to midnight: the longest labels there are.
    const { page, phd, state, go, shoot, close } = await open(locale, 'light', 1440)
    const title = L(locale, 'Upload the complete writing sample with its signed declaration of authorship', '上传完整的写作样本以及签过名的原创性声明和各章节的修改说明')
    const late = { due_at: stamp(5, '23:00'), due_date_only: false, start_after: stamp(4, '23:45'), priority: 'normal', status: 'ready' }
    phd.options.data['project-phd'].cards.push({ ...phd.options.data['project-phd'].cards[0], ...late, id: 'task-late', title })
    state.data['project-busy'].cards.push({ ...state.data['project-busy'].cards[0], id: 'task-late', title, due_at: stamp(5, '23:00'), due_date_only: false, status: 'ready' })
    try {
      for (const path of [at('phd'), standalone, at('busy')]) {
        await page.setViewportSize({ width: 1440, height: 900 })
        await go(path)
        const rows = page.locator('li[data-tone="schedule"] > a.grid')
        await rows.filter({ hasText: title }).first().waitFor()
        for (const width of [1440, 1366, 1280, 1180, 1100, 1024, 900, 768, 640, 390, 320]) {
          await page.setViewportSize({ width, height: 900 })
          await page.waitForTimeout(60)
          const collisions = await rows.evaluateAll(links => links.flatMap(link => {
            const [when, what] = link.children, ink = node => { const range = document.createRange(); range.selectNodeContents(node); return [...range.getClientRects()].filter(box => box.width && box.height) }
            const texts = [...when.children].flatMap(node => ink(node)), titles = ink(what), bounds = link.getBoundingClientRect()
            const over = texts.some(a => titles.some(b => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1))
            const out = [...texts, ...titles].some(box => box.right > bounds.right + 1 || box.left < bounds.left - 1)
            return over || out ? [`${link.innerText.replaceAll('\n', ' ')} (${over ? 'overlap' : 'overflow'}; row ${Math.round(bounds.width)}px)`] : []
          }))
          assert.deepEqual(collisions, [], `${path} at ${width}px`)
          if ([1024, 390].includes(width) && path !== standalone) {
            await rows.filter({ hasText: title }).first().scrollIntoViewIfNeeded()
            await shoot(`edges-schedule-${path.endsWith('phd') ? 'phd' : 'general'}-${locale}-${width}`)
          }
        }
      }
    } finally { await close() }
  })

  test(`A waiting row keeps its text readable while paused and when a pause is refused (${locale})`, async () => {
    for (const width of [390, 320]) {
      const { page, go, fits, shoot, close } = await open(locale, width === 390 ? 'dark' : 'light', width)
      try {
        await go(`${at('phd')}?list=waiting`)
        const desk = page.getByRole('region', { name: L(locale, 'PhD overview', '博士申请概览'), exact: true })
        // Both kinds of waiting record, under the longest institution and programme names.
        for (const kind of [L(locale, 'References', '推荐信'), L(locale, 'Decision', '答复')]) {
          const row = desk.getByRole('tabpanel').locator('li[data-tone]').filter({ hasText: kind }).filter({ hasText: L(locale, 'Example University Joint School', '示例大学计算机科学') }).first()
          await row.waitFor()
          const reads = async label => {
            const { text, shown, tight } = await row.evaluate(node => {
              const [words, controls] = node.firstElementChild.children, box = words.getBoundingClientRect(), outer = node.getBoundingClientRect()
              return { text: box.width, shown: words.querySelector('.font-medium:not(p)').getBoundingClientRect().height,
                tight: [words, controls, ...controls.children].some(item => { const b = item.getBoundingClientRect(); return b.right > outer.right + 1 || b.left < outer.left - 1 }) }
            })
            assert.ok(text >= 150, `${kind} ${label} at ${width}px: ${Math.round(text)}px of text`)
            assert.ok(shown >= 15 && !tight, `${kind} ${label} at ${width}px stays inside its row`)
          }
          await reads('before')
          const later = row.getByRole('button', { name: L(locale, 'Snooze this item for 24 hours', '仅此事项稍后提醒（24 小时）') })
          await page.route('**/actions/plugin.phd_application.reminder.update', route => route.fulfill({ status: 503, json: { detail: 'Temporarily unavailable' } }))
          await later.click()
          await row.getByRole('alert').waitFor()
          await reads('refused')
          await row.scrollIntoViewIfNeeded()
          if (width === 390) await shoot(`edges-waiting-refused-${kind === L(locale, 'Decision', '答复') ? 'decision' : 'references'}-${locale}`)
          await page.unroute('**/actions/plugin.phd_application.reminder.update')
          await later.click()
          const resume = row.getByRole('button', { name: L(locale, 'Resume this item', '恢复此事项提醒') })
          await resume.waitFor()
          await reads('paused')
          await fits(`${kind} paused`)
          if (width === 390) await shoot(`edges-waiting-paused-${kind === L(locale, 'Decision', '答复') ? 'decision' : 'references'}-${locale}`)
          assert.ok((await resume.boundingBox()).height >= 43.5)
        }
      } finally { await close() }
    }
  })
}

for (const [locale, theme] of [['zh-CN', 'light'], ['en', 'dark']]) {
  test(`On a phone the last action of a list scrolls clear of what floats (${locale})`, async () => {
    const { page, go, shoot, content, close } = await open(locale, theme, 390)
    try {
      await go(at('busy'))
      await content.getByTestId('overview-schedule').waitFor()
      const opener = page.getByRole('button', { name: L(locale, 'Open Project chat', '打开项目对话') })
      for (const launcher of [opener, page.locator('[data-floating-launcher]').first(), page.locator('[data-floating-launcher]').last()]) {
        const box = await launcher.boundingBox()
        assert.ok(box.height >= 43.5 && box.width >= 43.5, 'what floats is finger-sized')
      }
      await uncovered(content.locator('a[href], button').last(), 'overview')
      await shoot(`edges-overview-end-${locale}-${theme}-390`)
      for (const list of ['all', 'waiting']) {
        await go(`${at('phd')}?list=${list}`)
        const panel = content.getByRole('tabpanel')
        await panel.locator('li[data-tone]').first().waitFor()
        for (const more of await panel.getByRole('button', { expanded: false }).all()) await more.click().catch(() => {})
        await uncovered(panel.locator('li[data-tone]').last().locator('button, a[href]').last(), `PhD ${list}`)
        await shoot(`edges-phd-${list}-end-${locale}-${theme}-390`)
      }
      // A Board lane scrolls on its own inside the Area.
      await go(`${at('phd')}/board`)
      await content.getByRole('heading', { level: 1 }).waitFor()
      const lane = content.locator('[data-launcher-clearance]').first()
      await lane.waitFor()
      assert.ok(await lane.evaluate(node => parseFloat(getComputedStyle(node).paddingBottom)) >= 100)
      for (const path of ['updates', 'decisions', 'board']) {
        await go(`${at('busy')}/${path}`)
        await content.locator('button:visible, a[href]:visible').first().waitFor()
        const controls = content.locator('button:visible, a[href]:visible')
        await page.waitForTimeout(400)
        // Of a Board, the last card of the first lane: the others are off to the right.
        await uncovered(path === 'board' ? content.locator('[data-launcher-clearance]').nth(1).locator('a[href], button').last() : controls.last(), path)
        await shoot(`edges-${path}-end-${locale}-${theme}-390`)
      }
    } finally { await close() }
  })
}

test('On a phone the chat, the goal and the navigation answer to a finger', async () => {
  for (const [locale, theme] of [['en', 'light'], ['zh-CN', 'dark']]) {
    const { page, go, shoot, content, fits, close } = await open(locale, theme, 390)
    try {
      await go(at('busy'))
      await content.getByRole('button', { name: L(locale, 'Show goal and details', '展开目标与说明') }).click()
      const goal = content.getByRole('region', { name: L(locale, 'Goal and current focus', '目标与当前重点') })
      await fingerSized(goal, `${locale} goal`)
      await shoot(`edges-goal-open-${locale}-390`)
      await fingerSized(page.locator('[data-project-navigation]'), `${locale} Project navigation`)
      await page.getByRole('button', { name: L(locale, 'Open Project chat', '打开项目对话') }).click()
      const chat = page.getByTestId('project-chat-sidecar')
      await chat.getByRole('textbox').first().waitFor()
      await page.waitForTimeout(300)
      await fits('chat')
      await fingerSized(chat, `${locale} chat`)
      await fingerSized(page.locator('header').first(), `${locale} chat header`)
      await shoot(`edges-chat-${locale}-390`)
      // Nothing of the Shell is left floating over the composer.
      const send = chat.getByRole('button', { name: L(locale, 'Send', '发送') })
      // A disabled button lets a tap through to what is behind it; only what is above it matters here.
      const top = await send.evaluate(node => { node.style.pointerEvents = 'auto'; const b = node.getBoundingClientRect(); return node.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)) })
      assert.equal(top, true, 'the send button is on top')
    } finally { await close() }
  }
})

for (const [locale, theme, width, path] of [['en', 'light', 1280, at('phd')], ['zh-CN', 'dark', 390, standalone]]) {
  test(`Recording evidence deep in a long list: in view, by keyboard, and back where it was (${locale}, ${width})`, async () => {
    const { page, phd, go, shoot, close } = await open(locale, theme, width)
    // Something that can be sent or confirmed, far down its list.
    const { records } = phd
    const deep = { en: 'Official score report sent by post', 'zh-CN': '邮寄的官方成绩单' }[locale]
    for (const n of [42, 43]) {
      const item = records.find(record => record.id === `app-${n}`).items[0]
      Object.assign(item, { kind: 'supplement', label: `${deep} ${n}`, state: 'action' })
    }
    const ask = L(locale, 'Evidence of sending or receipt', '发出或收齐的依据')
    const keep = L(locale, 'Keep editing', '继续编辑'), drop = L(locale, 'Discard draft', '放弃草稿')
    try {
      await go(`${path}?list=all`)
      const desk = page.getByRole('region', { name: L(locale, 'PhD overview', '博士申请概览'), exact: true })
      const panel = desk.getByRole('tabpanel')
      await panel.locator('li[data-tone]').first().waitFor()
      for (const more of await panel.getByRole('button', { name: L(locale, /more$/, /^还有/) }).all()) await more.click()
      const row = panel.locator('li[data-tone]').filter({ hasText: `${deep} 42` })
      const send = row.getByRole('button', { name: L(locale, 'Record sent', '记录已发送') })
      await send.scrollIntoViewIfNeeded()
      await send.focus()
      const scrolled = () => page.evaluate(() => [...document.querySelectorAll('*')].filter(node => node.scrollTop > 0 && node.clientHeight > 300).map(node => Math.round(node.scrollTop)))
      const held = () => page.evaluate(() => document.activeElement?.textContent)
      const before = await scrolled()
      assert.ok(before.some(top => top > 600), 'well down the page')
      const dialog = page.getByRole('dialog'), input = dialog.getByRole('textbox', { name: ask })

      // Opened by keyboard: in front of the person, with the cursor in it.
      await page.keyboard.press('Enter')
      await input.waitFor()
      const box = await input.boundingBox()
      assert.ok(box.y > 0 && box.y + box.height < page.viewportSize().height, 'the field is on screen')
      await page.waitForFunction(() => document.activeElement?.matches('[role=dialog] input'))
      await shoot(`edges-evidence-${locale}-${theme}-${width}`)
      // Nothing typed: Escape leaves at once, to the button it came from, with the list unmoved.
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'detached' })
      await page.waitForFunction(name => document.activeElement?.textContent === name, await send.textContent())
      assert.deepEqual(await scrolled(), before, 'the list did not move')

      // Something typed: Escape asks first, and a second one goes back to the words.
      await page.keyboard.press('Enter')
      await input.fill('Tracking 2027-42')
      await page.keyboard.press('Escape')
      await dialog.getByRole('button', { name: keep }).waitFor()
      assert.equal(await held(), keep)
      await shoot(`edges-evidence-unsaved-${locale}-${theme}-${width}`)
      await page.keyboard.press('Enter')
      await page.waitForFunction(() => document.activeElement?.matches('[role=dialog] input'))
      assert.equal(await input.inputValue(), 'Tracking 2027-42')

      // Somebody else changed the record meanwhile: the words stay and nothing is overwritten.
      const item = records.find(record => record.id === 'app-42').items[0]
      item.revision += 1
      await page.route('**/actions/plugin.phd_application.item.update', route => route.fulfill({ status: 409, json: { detail: { code: 'revision_conflict', message: 'Changed elsewhere' } } }))
      await dialog.getByRole('button', { name: L(locale, 'Apply changes', '确认记录') }).click()
      await dialog.getByRole('alert').filter({ hasText: L(locale, 'Copy your evidence', '请先复制依据') }).waitFor()
      assert.equal(await input.inputValue(), 'Tracking 2027-42')
      await page.waitForFunction(() => [...document.querySelectorAll('[role=dialog] button')].some(node => node.disabled))
      await page.unroute('**/actions/plugin.phd_application.item.update')
      await shoot(`edges-evidence-conflict-${locale}-${theme}-${width}`)
      await input.focus()
      await page.keyboard.press('Escape')
      await dialog.getByRole('button', { name: drop }).click()
      await dialog.waitFor({ state: 'detached' })
      assert.deepEqual(phd.writes, [], 'nothing was recorded')

      // Recorded: the row leaves the list, and the person goes on from the one that took its place.
      await send.waitFor()
      await page.waitForFunction(() => document.activeElement !== document.body)
      await send.click()
      await input.fill('Tracking 2027-42')
      await page.keyboard.press('Tab')
      await page.keyboard.press('Enter')
      await dialog.waitFor({ state: 'detached' })
      await row.waitFor({ state: 'detached' })
      await page.waitForFunction(() => document.activeElement?.closest('[role=tabpanel] li[data-tone]'))
      assert.ok((await scrolled()).some(top => Math.abs(top - Math.max(...before)) < 200), 'still well down the page')
      assert.deepEqual(phd.writes.map(write => [write.operation, write.body.transition, write.body.evidence]), [['item.update', 'sent', 'Tracking 2027-42']])
      await desk.getByRole('tab', { name: new RegExp(`${WAITING + 1}$`) }).waitFor()
    } finally { await close() }
  })
}

test('The /apply overview heads the page only once the Project may be shown, and says when it is archived', async () => {
  for (const [name, change, title] of [
    ['readable', () => {}, true],
    ['archived', phd => { phd.project.status = 'archived' }, true],
    ['unbound', phd => { phd.bound = false }, false],
    ['unreadable', (phd, state) => { state.gone = true }, false],
  ]) {
    const { page, phd, state, go, shoot, close } = await open('zh-CN', name === 'archived' ? 'dark' : 'light', 1280)
    try {
      change(phd, state)
      if (state.gone) await page.route('**/api/v1/projects/project-phd', route => route.fulfill({ status: 404, json: { detail: 'Not found' } }))
      // Any heading the page ever showed, however briefly.
      await page.addInitScript(() => {
        window.headings = new Set()
        new MutationObserver(() => { for (const node of document.querySelectorAll('h1')) window.headings.add(node.textContent) }).observe(document, { childList: true, subtree: true, characterData: true })
      })
      await go(standalone)
      if (title) await page.getByRole('region', { name: '博士申请概览', exact: true }).locator('li[data-tone]').first().waitFor()
      else await page.getByText('模块已禁用或您已无权访问。').waitFor()
      await shoot(`edges-apply-${name}`)
      const shown = await page.evaluate(() => [...window.headings].join(' '))
      assert.equal(/工作台/.test(shown), title, `${name}: ${shown}`)
      assert.equal(await page.getByText('已归档', { exact: true }).count(), name === 'archived' ? 1 : 0, name)
      if (!title) assert.equal(await page.getByText(phd.project.name).count(), 0)
    } finally { await close() }
  }
})

test('A meeting that starts one day and falls on the next is one priority with both dates', async () => {
  for (const [locale, width] of [['en', 1280], ['zh-CN', 390]]) {
    const { page, phd, go, shoot, close } = await open(locale, 'light', width)
    const name = L(locale, 'Two-day campus visit', '两天的校园访问')
    phd.records.push({ ...phd.records[2], id: 'app-visit', items: [{ ...phd.records[2].items[0], id: 'visit', kind: 'meeting', label: name, due_on: dayFrom(2), task_id: 'task-visit' }] })
    const cards = phd.options.data['project-phd'].cards
    cards.push({ ...cards[0], id: 'task-visit', title: name, start_after: stamp(1, '23:00'), due_at: `${dayFrom(2)}T00:00:00.000Z`, due_date_only: true, priority: 'normal' })
    const warnings = []
    page.on('console', message => { if (/same key/.test(message.text())) warnings.push(message.text()) })
    try {
      await go(at('phd'))
      const priorities = page.getByRole('region', { name: L(locale, 'Priorities', '优先处理') })
      const rows = priorities.locator('li[data-tone]').filter({ hasText: name })
      await rows.first().waitFor()
      assert.equal(await rows.count(), 1)
      assert.equal(await priorities.locator('li[data-tone]').count(), 5)
      assert.match(await rows.innerText(), L(locale, /Starts[\s\S]*11:00/, /开始[\s\S]*(23:00|11:00)/))
      assert.equal(await page.getByRole('region', { name: L(locale, 'Coming up', '近期日程'), exact: true }).getByText(name).count(), 0)
      assert.deepEqual(warnings, [])
      await rows.scrollIntoViewIfNeeded()
      await shoot(`edges-two-day-meeting-${locale}-${width}`)
    } finally { await close() }
  }
})

test('The Project chat follows the window until the person chooses, and never squeezes the page out', async () => {
  const { page, state, go, fits, shoot, content, close } = await open('en', 'light', 1440)
  try {
    const chat = page.getByTestId('project-chat-sidecar'), opener = page.getByRole('button', { name: 'Open Project chat' })
    const to = async width => { await page.setViewportSize({ width, height: 900 }); await page.waitForTimeout(80) }
    const kept = key => page.evaluate(name => Object.entries(localStorage).filter(([entry]) => entry.startsWith('project.sidecar.') && entry.endsWith(name)).map(([entry, value]) => `${entry}=${value}`), key)
    const composer = chat.getByRole('textbox').first()
    await go(at('busy'))
    await composer.fill('Half a thought about the menu')
    for (const width of [1279, 1100, 1024]) {
      await to(width)
      await opener.waitFor()
      assert.equal(await chat.count(), 0, `${width}px puts it away`)
      await fits(`${width}px`)
    }
    for (const width of [1280, 1440]) {
      await to(width)
      await chat.waitFor()
      assert.match(await composer.evaluate(node => node.value ?? node.textContent), /Half a thought about the menu/, `${width}px brings the words back`)
    }
    assert.deepEqual(await kept('.open'), [], 'a resize is not a choice')

    // Another Project, at a width where the chat waits: neither state nor words cross over.
    await to(1100)
    await go(at('reader'))
    await opener.waitFor()
    await to(1440)
    await chat.waitFor()
    assert.doesNotMatch(await chat.innerText(), /Half a thought/)
    await page.locator('[data-project-header-slot]').getByRole('link', { name: 'Back to projects', exact: true }).click()
    await page.getByRole('link', { name: /Team knowledge base/ }).first().click()
    await chat.waitFor()

    // Opened at a width where it would wait: that is a choice, and holds at every width.
    await to(1100)
    await opener.click()
    await chat.waitFor()
    assert.equal((await kept('.open')).length, 1)
    for (const width of [1024, 1440, 1100]) { await to(width); await chat.waitFor() }

    // As wide as the person likes, where there is room for the page beside it.
    await to(1600)
    const handle = page.getByRole('separator', { name: 'Resize Project chat' })
    const drag = async by => { const box = await handle.boundingBox(); await page.mouse.move(box.x + 2, box.y + 300); await page.mouse.down(); await page.mouse.move(box.x + 2 + by, box.y + 300, { steps: 6 }); await page.mouse.up() }
    await drag(-500)
    assert.equal(Math.round((await chat.boundingBox()).width), 640)
    for (const width of [1440, 1280, 1180, 1100, 1024]) {
      await to(width)
      const page_ = await content.boundingBox(), panel = await chat.boundingBox()
      assert.ok(page_.width >= 419 || panel.width <= 289, `${width}px: ${page_.width}px of page beside ${panel.width}px of chat`)
      await fits(`${width}px beside a wide chat`)
      await shoot(`edges-chat-wide-${width}`)
    }
    // Dragging against the limit moves nothing and forgets nothing.
    await drag(-300)
    assert.deepEqual(await kept('.width'), ['project.sidecar.width=640'])
    await page.reload()
    await chat.waitFor()
    assert.ok((await content.boundingBox()).width >= 419 || (await chat.boundingBox()).width <= 289)
    await to(1600)
    assert.equal(Math.round((await chat.boundingBox()).width), 640, 'itself again once there is room')
    // Closed here, it stays closed here at every width, and another Project is not asked.
    await page.getByRole('button', { name: 'Close Project chat' }).click()
    for (const width of [1100, 1440]) { await to(width); await opener.waitFor(); assert.equal(await chat.count(), 0) }
    await go(at('reader'))
    await chat.waitFor()
    assert.deepEqual(state.writes, [])
  } finally { await close() }
})
