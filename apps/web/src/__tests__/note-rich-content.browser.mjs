import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

let server, browser, origin
before(async () => {
  server = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0 } })
  origin = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.httpServer.close(resolve))
})

const space = 'rich-notes'
const date = '2026-12-26T12:00:00Z'
const url = `/spaces/${space}/knowledge/notes/kickoff`
const paragraph = text => ({ type: 'paragraph', ...(text ? { content: [{ type: 'text', text }] } : {}) })
const pageOf = items => ({ items, total: items.length, offset: 0, limit: 100 })

const viewports = [
  ['light', 'en', 1280], ['dark', 'zh-CN', 390], ['dark', 'en', 1280], ['light', 'zh-CN', 390],
  ['light', 'en', 900], ['dark', 'zh-CN', 320],
]
for (const [theme, locale, width] of viewports) {
  test(`Rich Notes in ${theme}, ${locale}, ${width}px`, async () => {
    const context = await browser.newContext({ viewport: { width, height: 960 }, serviceWorkers: 'block' })
    const output = process.env.NOTE_SCREENSHOTS ?? process.env.RAINVER_OUTPUT_DIR
    await context.addInitScript(({ locale, theme }) => {
      localStorage.setItem('rainver:locale', locale)
      localStorage.setItem('rainver:theme', theme)
      // The formatting bar carries the tools this checks. Without it they are in menus.
      localStorage.setItem('rainver:note-toolbar', 'shown')
    }, { locale, theme })
    const page = await context.newPage()
    page.setDefaultTimeout(6000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    const note = {
      id: 'kickoff', space_id: space, title: locale === 'en' ? 'Workshop notes' : '工作坊笔记',
      can_read_content: true, current_user_can_edit: true, status: 'active', version: 1,
      content_schema_version: 1, content_format: 'prosemirror_json', display_mode: null,
      created_at: date, updated_at: date, primary_project_id: null,
      placements: [{ collection_id: 'inbox', sort_order: 0 }],
      content_json: { type: 'doc', content: [
        paragraph(locale === 'en' ? 'Compare the project assumptions before the review.' : '评审前先核对项目的前提。'),
        paragraph(),
      ] },
    }
    const inbox = { id: 'inbox', space_id: space, name: 'Inbox', system_role: 'inbox', is_system: true, sort_order: 0 }
    const uploads = []
    let linkedStatus = 'inbox'
    let taskKey
    const taskRequests = []
    let completing = 0
    await page.route('**/api/v1/**', async route => {
      const path = new URL(route.request().url()).pathname.replace('/api/v1', '')
      const posted = () => route.request().postDataJSON()
      let json
      if (path === '/me') json = { id: 'owner', display_name: 'Owner', default_space_id: space, instance_role: 'admin' }
      else if (path === '/me/spaces') json = [{ id: space, name: 'Personal', type: 'personal', role: 'owner' }]
      else if (path === '/me/plugins/effective') json = { spaces: [] }
      else if (path === '/notes/collections') json = [inbox]
      else if (path === '/me/notes/organizer') json = { personal_space_id: space, spaces: [{ id: space, name: 'Personal' }], folders: [], projects: [], inbox }
      else if (path === '/me/notes') json = { has_more: false, items: [{ ...note, can_edit: true, space_name: 'Personal' }] }
      else if (path === '/knowledge/notes') json = pageOf([note])
      else if (path === '/knowledge/notes/kickoff') json = { ...note }
      else if (path === '/actions/knowledge.note.update') {
        const changes = posted().changes
        if (changes.content_json) note.version += 1
        Object.assign(note, changes)
        json = { status: 'succeeded', data: { id: note.id, space_id: space, version: note.version, project_ids: [], stored_as_submitted: true } }
      }
      else if (path === '/knowledge/notes/kickoff/revisions') json = [{
        id: 'older', version: 1, source: 'user_edit', created_at: date, normalized_text: 'Saved workshop agenda',
        content_json: { type: 'doc', content: [paragraph('Saved workshop agenda'),
          { type: 'noteBookmark', attrs: { href: 'https://example.test/old', title: 'Earlier agenda' } }] },
      }]
      else if (path === '/knowledge/notes/bookmark-preview') json = { title: 'Workshop reference', description: 'An external reference for the workshop' }
      else if (path === '/knowledge/notes/kickoff/attachments') {
        const { id, name, data } = posted()
        uploads.push(name)
        if (uploads.length === 1) return route.fulfill({ status: 503, json: { detail: 'Please retry' } })
        json = { id, name, size: Buffer.from(data, 'base64').length, image: false }
      }
      else if (path === '/tasks' && route.request().method() === 'POST') {
        taskRequests.push(route.request().headers()['idempotency-key'])
        taskKey = 'review-task'
        json = { status: 'succeeded', data: { task_id: taskKey, space_id: space, project_id: null, title: posted().title, status: linkedStatus, column_id: null } }
      }
      else if (path === '/tasks/review-task') json = { id: taskKey, space_id: space, task_id: taskKey, title: 'Read the evidence', status: linkedStatus, access_level: 'full' }
      else if (path === '/actions/task.set_status') {
        taskRequests.push(route.request().headers()['idempotency-key'])
        if (completing++ === 0) return route.fulfill({ status: 503, json: { detail: 'Temporary status failure' } })
        linkedStatus = posted().status
        json = { status: 'succeeded', data: { task_id: taskKey, status: linkedStatus } }
      }
      else if (/^\/knowledge\/notes\/kickoff\/(links|backlinks|shares|block-backlinks)$/.test(path) || path === '/focus-areas') json = []
      else if (path === '/projects' || path === '/rooms/pending-approvals') json = pageOf([])
      else if (path === '/me/notes/graph') json = { graph: { nodes: [], edges: [] }, incoming: [], outgoing: [] }
      else if (path === '/me/agent-attention/snapshot') json = { type: 'attention.snapshot', seq: 1, version: 'notes', unread_count: 0, page: { items: [], total: 0, limit: 100, offset: 0 }, notices: [] }
      else return route.fulfill({ status: 404, json: { detail: 'Unavailable in fixture' } })
      return route.fulfill({ status: 200, json })
    })
    const label = (english, chinese) => locale === 'en' ? english : chinese
    try {
      await page.goto(origin + url)
      const editor = page.locator('.rich-text-editor .tiptap')
      await editor.locator(':scope > p').last().click()
      const openInsert = () => page.getByRole('button', { name: label('Insert', '插入'), exact: true }).first().click()
      const insert = (english, chinese) => page.locator('[data-note-insert-options]').getByRole('button', { name: label(english, chinese), exact: true }).click()
      const capture = async name => {
        if (!output || ![390, 1280].includes(width)) return
        await mkdir(output, { recursive: true })
        await page.screenshot({ path: join(output, `note-${name}-${theme}-${width}.png`) })
      }
      await openInsert()
      await page.locator('[data-note-insert-options]').waitFor()
      await capture('insert')
      await insert('Table', '表格')
      await editor.locator('th').first().click()
      await page.keyboard.insertText('Owner')
      const toolbar = width < 768 ? page.locator('[data-note-tools]') : page.locator('[data-caret-menu]')
      const checkTableToolbar = async () => {
        const controls = await toolbar.getByRole('group', { name: label('Table', '表格'), exact: true }).boundingBox()
        const table = await editor.locator('table').first().boundingBox()
        const overlaps = controls.y < table.y + table.height && controls.y + controls.height > table.y
        assert.equal(overlaps, false)
      }
      await checkTableToolbar()
      if (theme === 'light' && width === 1280) {
        await page.keyboard.press('Home')
        await page.keyboard.press('Shift+End')
        const bold = toolbar.getByRole('button', { name: 'Bold', exact: true })
        await bold.waitFor()
        await editor.evaluate(el => el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })))
        await bold.waitFor({ state: 'hidden' })
        await editor.evaluate(el => el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })))
        await page.waitForTimeout(50)
        await page.keyboard.press('Home')
        await page.keyboard.press('Shift+End')
        await bold.click()
        await editor.locator('th').first().locator('strong').filter({ hasText: 'Owner' }).waitFor()
        await page.keyboard.press('End')
      }
      await page.getByRole('button', { name: label('Add row', '添加行'), exact: true }).click()
      assert.equal(await editor.locator('tr').count(), 4)
      await capture('table')
      await openInsert()
      await insert('To-do', '待办')
      const item = editor.locator('li[data-type=taskItem]').first()
      await item.locator('p').click()
      await page.keyboard.insertText('Read the evidence')
      await item.getByRole('checkbox').check()
      assert.equal(await item.getByRole('checkbox').isChecked(), true)
      await capture('todo')
      await openInsert()
      await insert('Callout', '提示块')
      await page.getByRole('dialog').getByRole('button', { name: label('Insert', '插入'), exact: true }).click()
      await editor.locator('[data-note-callout] p').click()
      await page.keyboard.insertText(label('Confirm the author list before sharing.', '分享前确认作者名单。'))
      await capture('callout')
      const setting = page.getByLabel(label('Display mode', '显示方式'), { exact: true })
      await setting.click()
      await page.getByRole('option', { name: label('Outline', '大纲'), exact: true }).click()
      await page.locator('[data-note-display=outline]').waitFor()
      await capture('outline')
      if ((theme === 'light' && width === 1280) || (theme === 'dark' && width === 390)) {
        const table = editor.locator('.tableWrapper').first()
        const action = page.locator('[data-branch-handle] button').first()
        await table.locator('th').first().hover()
        await action.click()
        await page.getByRole('button', { name: label('Fold branch', '折叠分支'), exact: true }).click()
        await table.locator('table').waitFor({ state: 'hidden' })
        assert.ok(await table.evaluate(el => el.classList.contains('note-folded-block')))
        await capture('folded-table')
        // The tools of the to-do below may float over the left of the folded table.
        const { width: tableWidth } = await table.boundingBox()
        await table.hover({ position: { x: tableWidth - 8, y: 6 } })
        await action.click()
        await page.getByRole('button', { name: label('Expand', '展开'), exact: true }).click()
        await table.locator('table').waitFor()
      }
      assert.equal(note.display_mode, 'outline')
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
      // Verify one desktop workflow end to end, including the stored pointers
      // and an interrupted upload. The other viewports cover the same controls.
      if (theme === 'light' && width === 1280) {
        await item.locator('p').click()
        const convert = async (resume = false) => {
          const name = resume ? 'Finish linking the task' : 'Convert to Rainver task'
          await page.getByRole('button', { name, exact: true }).click()
          const confirm = page.getByRole('dialog')
          await confirm.getByText(resume ? 'Continue with the Rainver task already created for this to-do.'
            : 'The task will be created in your Personal Space.').waitFor()
          await confirm.getByRole('button', { name, exact: true }).click()
        }
        await convert()
        await page.getByText('Task created. Retry to mark it done and link it here.').waitFor()
        assert.equal(await item.getByRole('checkbox').isChecked(), true)
        await item.locator('p').press('End')
        await page.keyboard.insertText(' and add context')
        await page.keyboard.press('Control+s')
        await page.waitForFunction(() => !Object.keys(sessionStorage).some(key => key.startsWith('rainver:note-draft:') && !key.endsWith(':changes')))
        await page.reload()
        await item.getByText('Read the evidence and add context', { exact: true }).click()
        await convert(true)
        const linked = item.locator('[data-note-linked-task]')
        await linked.getByText('Read the evidence', { exact: true }).waitFor()
        await page.waitForFunction(() => document.querySelector('[data-note-linked-task] input')?.checked)
        assert.equal(linkedStatus, 'done')
        assert.equal(taskRequests.length, 3)
        assert.ok(taskRequests[0] && taskRequests[1], 'Both task operations have request keys')
        assert.notEqual(taskRequests[0], taskRequests[1])
        assert.equal(taskRequests[2], taskRequests[1])
        const format = page.getByRole('button', { name: 'Format', exact: true })
        await format.click()
        await page.locator('[data-note-tools]').getByRole('button', { name: 'Undo', exact: true }).click()
        await item.getByText('Read the evidence and add context', { exact: true }).waitFor()
        await format.click()
        await convert()
        await linked.getByText('Read the evidence', { exact: true }).waitFor()
        assert.equal(taskRequests.length, 5)
        assert.notEqual(taskRequests[3], taskRequests[0])
        assert.notEqual(taskRequests[4], taskRequests[1])
        await openInsert()
        await insert('Web bookmark', '网页书签')
        await page.getByRole('dialog').getByRole('textbox', { name: 'Web bookmark' }).fill('https://example.test/workshop')
        await page.getByRole('dialog').getByRole('button', { name: 'Insert', exact: true }).click()
        await editor.getByRole('link', { name: 'Workshop reference' }).waitFor()
        await openInsert()
        const waiting = page.waitForEvent('filechooser')
        await insert('Attachment', '附件')
        await (await waiting).setFiles({ name: 'agenda.txt', mimeType: 'text/plain', buffer: Buffer.from('Synthetic workshop agenda') })
        await page.getByText('Upload failed', { exact: true }).waitFor()
        await page.locator('[aria-label="Attachments"]').getByRole('button', { name: 'Retry', exact: true }).click()
        await editor.getByRole('link', { name: 'agenda.txt' }).waitFor()
        assert.deepEqual(uploads, ['agenda.txt', 'agenda.txt'])
        await page.waitForFunction(() => document.querySelector('.tiptap a[download="agenda.txt"]'))
      }
      if ((width === 1280 && theme === 'light') || (width === 390 && theme === 'dark')) {
        const markdown = label('Collapsible section', '折叠块')
        await openInsert()
        await insert('Collapsible section', '折叠块')
        const details = editor.locator('[data-type=details]').first()
        const toggle = details.locator(':scope > button')
        await details.locator('summary').click()
        await page.keyboard.insertText(markdown)
        await page.keyboard.press('Control+s')
        await page.waitForFunction(() => document.querySelector('.tiptap [data-type=details]')?.classList.contains('is-open'))
        const anchorOf = () => editor.evaluate(el => el.editor.getJSON().content.find(node => node.type === 'details')?.attrs?.blockId)
        const anchor = await anchorOf()
        assert.ok(anchor, 'Disclosure has a persistent address')
        assert.equal(await details.locator('summary').evaluate(el => getComputedStyle(el).display), 'block')
        const icon = toggle.locator('svg.lucide-chevron-right')
        assert.equal(await icon.evaluate(el => getComputedStyle(el).rotate), '90deg')
        await capture('disclosure-open')
        await toggle.click()
        await details.locator('[data-type=detailsContent]').waitFor({ state: 'hidden' })
        assert.equal(await icon.evaluate(el => getComputedStyle(el).rotate), 'none')
        await capture('disclosure')
        await toggle.click()
        await details.locator('[data-type=detailsContent]').waitFor()
        assert.equal(await anchorOf(), anchor)

        const freshLine = () => editor.evaluate(el => {
          const e = el.editor
          e.commands.insertContentAt(e.state.doc.content.size, { type: 'paragraph' })
          e.commands.setTextSelection(e.state.doc.content.size - 1)
          e.view.focus()
        })
        await freshLine()
        await page.keyboard.type('$x$')
        const math = editor.locator('[data-type=inline-math]').last()
        await math.waitFor()
        await math.click()
        const formulaDialog = page.getByRole('dialog')
        await formulaDialog.getByRole('textbox').fill('x^2')
        await formulaDialog.getByRole('button', { name: label('Save formula', '保存公式') }).click()
        await editor.locator('[data-type=inline-math][data-latex="x^2"]').waitFor()
        await capture('formula')
        await freshLine()
        await page.keyboard.type('$$y$$')
        await editor.locator('[data-type=block-math][data-latex="y"]').waitFor()
        await freshLine()
        await page.keyboard.type('- [ ] ')
        await page.keyboard.insertText('Typed to-do')
        await editor.locator('li[data-type=taskItem]').getByText('Typed to-do').waitFor()
        await page.keyboard.press('End')
        await page.keyboard.type(' @2026-02-30 ')
        await editor.getByText('Typed to-do @2026-02-30', { exact: false }).waitFor()
        assert.equal(await editor.locator('time[datetime="2026-02-30"]').count(), 0)

        await page.keyboard.press('End')
        await page.keyboard.press('Enter')
        const beforeUpload = uploads.length
        await editor.evaluate(el => {
          const data = new DataTransfer()
          data.setData('text/html', '<table><tr><td><strong>Pasted cell</strong></td><td>B</td></tr></table><img src="https://example.test/chart.png">')
          data.items.add(new File(['image'], 'sheet-preview.png', { type: 'image/png' }))
          el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
        })
        const pasted = editor.getByRole('cell', { name: 'Pasted cell' })
        await pasted.locator('strong').waitFor()
        assert.equal(uploads.length, beforeUpload)
        assert.equal(await editor.locator('img[src*="example.test"]').count(), 0)
        await capture('paste')

        const table = editor.locator('.tableWrapper').first()
        await table.locator('th').first().click()
        await table.locator('tr').nth(1).locator('td').last().click({ modifiers: ['Shift'] })
        await table.locator('.selectedCell').first().waitFor()
        await page.getByRole('button', { name: label('Merge or split cells', '合并或拆分单元格'), exact: true }).click()
        await table.locator('th[colspan="3"][rowspan="2"]').waitFor()
        assert.equal(await table.locator('tr').nth(1).locator('td,th').count(), 0)
        await capture('merged')

        await page.locator('[data-note-bar]').getByRole('button', { name: label('Note actions', '笔记操作'), exact: true }).click()
        await page.getByRole('menuitem', { name: label('History', '历史'), exact: true }).click()
        await page.getByRole('button', { name: label('View version', '查看版本'), exact: true }).click()
        const history = page.getByText('Saved workshop agenda', { exact: true })
        await history.waitFor()
        assert.equal(await history.evaluate(el => Boolean(el.closest('button'))), false)
        await page.getByRole('link', { name: 'Earlier agenda' }).waitFor()
        await capture('history')
        await page.locator('[data-note-bar]').getByRole('button', { name: label('Side panel', '侧栏'), exact: true }).click()
        await freshLine()
        await editor.evaluate(el => {
          const data = new DataTransfer()
          data.setData('text/html', `<p><a class="${'x'.repeat(257)}" title="${'t'.repeat(1025)}" href="https://example.test/line&#10;break">Keep these words</a>
            <span data-type="inline-math" data-latex="${'x'.repeat(4001)}"></span></p>
            <table><tr><td rowspan="0" colspan="101" colwidth="nonnumeric">Keep the cell</td></tr></table>`)
          el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
        })
        await editor.getByText('Keep these words', { exact: true }).waitFor()
        const pastedAttrs = await editor.evaluate(el => {
          const nodes = []
          el.editor.state.doc.descendants(node => {
            if (node.text === 'Keep these words') nodes.push(node.marks.find(mark => mark.type.name === 'link')?.attrs)
            if (node.type.name === 'tableCell' && node.textContent === 'Keep the cell') nodes.push(node.attrs)
          })
          return { nodes, longFormulaAsText: el.editor.state.doc.textContent.includes('$' + 'x'.repeat(4001) + '$') }
        })
        const [linkAttrs, cellAttrs] = pastedAttrs.nodes
        assert.equal(linkAttrs.href, 'https://example.test/linebreak')
        assert.ok(linkAttrs.class.length <= 256 && linkAttrs.title.length <= 1024)
        assert.ok(cellAttrs.colspan > 0 && cellAttrs.colspan <= 100 && cellAttrs.rowspan === 1 && cellAttrs.colwidth === null)
        assert.equal(pastedAttrs.longFormulaAsText, true)
        await page.getByText(label('Formulas over 4,000 characters were pasted as text.', '超过 4000 字符的公式已保留为文本。'), { exact: false }).waitFor()
        await capture('normalized-paste')
      }
      if (width <= 390) {
        await editor.locator('th').first().click()
        for (let i = 0; i < 4; i += 1) await page.getByRole('button', { name: label('Add column', '添加列'), exact: true }).click()
        const wrapper = editor.locator('.tableWrapper').first()
        assert.ok(await wrapper.evaluate(el => { el.scrollLeft = el.scrollWidth; return el.scrollLeft > 0 }), 'A wide table scrolls within the Note')
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
      }
      assert.deepEqual(errors, [])
    } finally {
      await context.close()
    }
  })
}
