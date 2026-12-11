import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { preview } from 'vite'

let server, browser, baseUrl
before(async () => {
  server = await preview({ configFile: false, build: { outDir: process.env.NOTES_BUILD_DIR ?? "dist" }, preview: { host: '127.0.0.1', port: 0 } })
  baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
})
after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.httpServer.close(resolve))
})

const space = 'notes-space'
const project = { id: 'notes-project', title: 'Notes project', name: 'Notes project', space_id: space, status: 'active', mode: 'general' }
const now = '2026-11-28T12:00:00Z'
const room = {
  id: 'notes-room', space_id: space, project_id: project.id, title: 'Notes room',
  status: 'active', is_mainline: true, created_at: now, updated_at: now,
}
const doc = text => ({
  type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 'first' }, content: [{ type: 'text', text }] }],
})
const collection = (id, name) => ({
  id, name, space_id: space, parent_id: null, sort_order: 0, is_hidden: false,
  is_system: id === 'inbox', system_role: id === 'inbox' ? 'inbox' : 'normal', created_at: now, updated_at: now,
})
const folders = [collection('inbox', 'Inbox'), collection('project-root', 'Project notebook')]
const note = (id, title, text, folder) => ({
  id, title, space_id: space, can_read_content: true, status: 'active', version: 1, primary_project_id: null,
  project_role: null, role_project_id: null, content_format: 'prosemirror_json',
  content_schema_version: 1, content_json: doc(text), plain_text: text, excerpt: text,
  placements: [{ collection_id: folder, sort_order: 0 }], created_at: now, updated_at: now,
})
const paged = items => ({ items, total: items.length, offset: 0, limit: 200 })

for (const surface of ['global', 'project']) {
  for (const width of [1440, 390]) {
    test(`Notes search, draft recovery and conflict resolution (${surface}, ${width}px)`, { timeout: 90_000 }, async () => {
      const context = await browser.newContext({
        viewport: { width, height: 960 }, hasTouch: width < 768, serviceWorkers: 'block', permissions: ['clipboard-read', 'clipboard-write'],
      })
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      const errors = []
      page.on('pageerror', error => errors.push(error.stack ?? error.message))
      const folder = surface === 'project' ? 'project-root' : 'inbox'
      let current = note('note-1', 'Original note', 'Original body', folder)
      let offline = false
      let failRead = false
      let loseReceipt = false
      let readBarrier
      let holdRestore
      let restoreStarted = false
      const receipts = new Map()
      const updateRequests = []
      const conflict = { error: { code: 'operation_conflict', message: 'Version conflict' } }
      let account = 'owner'
      const expectedVersions = []
      const searches = []
      const destination = note('note-2', 'Research destination', 'Second body', folder)
      destination.can_read_content = true
      destination.content_json.content.push({ type: 'paragraph', attrs: { blockId: 'methods' },
        content: [{ type: 'text', text: '研究 方法与结果' }] })
      destination.plain_text += '\n研究 方法与结果'
      const outside = note('note-3', 'Research outside project', 'Outside body', 'inbox')
      const prefix = `/spaces/${space}/${surface === 'global' ? 'knowledge' : `projects/${project.id}`}/notes`
      function remoteEdit(version, body) {
        current = { ...current, version, title: `Remote title ${version}`, content_json: doc(body), plain_text: body }
      }

      await page.route('**/api/v1/**', async route => {
        const url = new URL(route.request().url())
        const path = url.pathname.replace('/api/v1', '')
        let data
        if (path === '/me') data = { id: account, name: account, default_space_id: space, instance_role: 'admin', is_instance_admin: true }
        else if (path === '/me/spaces') data = [
          { id: space, name: 'Notes space', type: 'personal', role: 'owner' },
          { id: 'other-space', name: 'Other space', type: 'team', role: 'owner' },
        ]
        else if (path === '/plugins/effective') data = { plugins: {} }
        else if (path === '/projects') data = paged([project])
        else if (path === `/projects/${project.id}`) data = project
        else if (path === `/projects/${project.id}/overview`) data = { project, brief: null, attention: [] }
        else if (path === `/projects/${project.id}/mainline-room`) {
          data = { room, viewer_can_write: false, other_member_names: [], agent_count: 0, agent_members: [] }
        } else if (path === `/rooms/${room.id}/conversations`) data = paged([])
        else if (path === '/notes/collections') data = folders
        else if (path === '/actions/knowledge.collection.ensure_project') {
          data = { status: 'succeeded', data: { id: 'project-root', space_id: space } }
        } else if (path === '/knowledge/notes') {
          const query = url.searchParams.get('q')
          const scoped = url.searchParams.get('collection_ids')?.split(',')
            ?? [url.searchParams.get('collection_id')].filter(Boolean)
          if (query) searches.push(scoped)
          data = paged([current, destination, outside].filter(item =>
            (!query || item.title.includes(query) || item.plain_text.includes(query)) &&
            (!scoped.length || scoped.includes(item.placements[0].collection_id))))
        } else if (path === '/knowledge/notes/note-1') {
          if (readBarrier) await readBarrier
          if (failRead) return route.fulfill({ status: 503, json: { detail: 'Read unavailable' } })
          data = route.request().headers()['x-rainver-space-id'] === space
            ? current : { ...current, space_id: 'other-space', title: 'Other space note' }
        } else if (path === '/knowledge/notes/note-1/relation-graph') {
          const nodes = Array.from({ length: 13 }, (_, i) => ({
            id: `relation-${i}`, kind: 'note', label: i === 0 ? destination.title : i === 1 ? outside.title : `Citing note ${i}`,
            metadata: { path: `/knowledge/notes/${i === 1 ? outside.id : destination.id}#note-block-first` },
          }))
          data = {
            nodes: [{ id: current.id, label: current.title, kind: 'note', size: 40, metadata: { forceLabel: true } }, ...nodes],
            edges: nodes.map(node => ({ id: `edge-${node.id}`, source: node.id, target: current.id, kind: 'references' })),
            view: { mode: 'local', rootId: current.id, depth: 1, generatedAt: now },
          }
        } else if (path === '/knowledge/notes/note-1/block-backlinks') {
          data = [destination, outside].map(item => ({
            note_id: item.id, title: item.title, block_id: 'first', excerpt: item.plain_text,
          }))
        } else if (path === '/knowledge/notes/note-1/revisions') {
          data = [{ id: 'original', version: 1, source: 'user_edit', created_at: now, content_json: doc('Original body') }]
        } else if (path === '/actions/knowledge.note.rollback') {
          restoreStarted = true
          await holdRestore
          const { expect_version } = route.request().postDataJSON()
          if (expect_version !== current.version) return route.fulfill({ status: 409, json: conflict })
          current = { ...current, title: 'Original note', content_json: doc('Original body'), plain_text: 'Original body', version: current.version + 1 }
          data = { status: 'succeeded', data: { id: current.id, space_id: space, version: current.version } }
        }
        else if (path === '/knowledge/notes/note-2/block-reference') {
          assert.equal(route.request().headers()['x-rainver-space-id'], space)
          assert.equal(url.searchParams.get('block_id'), 'methods')
          data = { version: 1, content_json: { type: 'doc', content: [destination.content_json.content[1]] } }
        } else if (path === '/knowledge/notes/note-2') data = destination
        else if (path === '/actions/knowledge.note.update') {
          if (offline) return route.fulfill({ status: 503, json: { detail: 'Offline in fixture' } })
          const { changes } = route.request().postDataJSON()
          const headers = route.request().headers()
          const key = headers['idempotency-key']
          updateRequests.push({ key, changes, space: headers['x-rainver-space-id'] })
          if (receipts.has(key)) return route.fulfill({ json: receipts.get(key) })
          expectedVersions.push(changes.expect_version)
          if (changes.expect_version !== current.version) {
            return route.fulfill({ status: 409, json: conflict })
          }
          current = { ...current, ...changes, version: current.version + 1 }
          data = { status: 'succeeded', data: { id: current.id, space_id: space, version: current.version } }
          receipts.set(key, data)
          if (loseReceipt) return route.abort()

        } else if (/^\/knowledge\/notes\/note-[12]\/(links|backlinks|shares)$/.test(path)
          || ['/focus-areas', '/providers/usable'].includes(path)) data = []
        else if (path === '/rooms/pending-approvals') data = paged([])
        else if (path === '/me/agent-attention/snapshot') {
          data = { type: 'attention.snapshot', seq: 1, version: 'note', unread_count: 0, page: paged([]), notices: [] }
        } else if (path === '/me/agent-attention/stream') return route.fulfill({ status: 503, body: '' })
        else return route.fulfill({ status: 404, json: { detail: 'Unavailable in fixture' } })
        return route.fulfill({ json: data })
      })

      const title = page.getByRole('textbox', { name: 'Note title', exact: true })
      const editor = page.locator('.rich-text-editor-surface')
      const search = page.getByRole('textbox', { name: 'Search notes', exact: true })
      const results = page.getByRole('region', { name: 'Note search results' })
      const review = page.getByRole('button', { name: 'View latest version' })
      const merge = page.getByRole('button', { name: 'Save merged draft' })
      const retrySave = page.getByRole('button', { name: 'Retry', exact: true })
      const noteUrl = id => `${baseUrl}${prefix}/${id}`
      const destinationPath = `${prefix}/note-2#note-block-first`
      const outsidePath = `/spaces/${space}/knowledge/notes/note-3#note-block-first`
      try {
        await page.goto(`${baseUrl}${prefix.slice(0, -'/notes'.length)}`)
        if (surface === 'project') {
          const nav = page.locator('[data-project-navigation]')
          if (width < 1024) await nav.locator('button[aria-controls="project-navigation-items"]').click()
          const entry = nav.getByRole('link', { name: 'Notes', exact: true })
          await entry.waitFor()
          if (process.env.NOTES_SCREENSHOTS) {
            await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-parent-${width}.png` })
          }
          await entry.click()
        }
        await page.waitForURL(`${baseUrl}${prefix}`)
        await page.getByRole('button', { name: /^Original note\b/ }).first().click()
        await page.waitForURL(noteUrl('note-1'))
        await title.waitFor()
        await page.getByRole('button', { name: /^Backlinks/ }).click()
        const backlink = page.getByRole('link', { name: destination.title, exact: true })
        await backlink.waitFor()
        assert.equal(await backlink.getAttribute('href'), destinationPath)
        assert.equal(await page.getByRole('link', { name: outside.title, exact: true }).getAttribute('href'), outsidePath)
        await backlink.click()
        await page.waitForURL(`**${destinationPath}`)
        await editor.locator('p.outline-ring').filter({ hasText: 'Second body' }).waitFor()
        await page.goBack()
        await page.waitForURL(noteUrl('note-1'))
        await page.getByRole('button', { name: 'Relations', exact: true }).click()
        const relationCanvas = page.getByTestId('graph-canvas').locator('canvas').first()
        await relationCanvas.waitFor()
        assert.ok((await relationCanvas.boundingBox()).width > 180)
        const relation = page.getByRole('link', { name: 'Research destination', exact: true })
        await relation.waitFor()
        assert.equal(await page.getByRole('link', { name: 'Citing note 12', exact: true }).count(), 0)
        await page.getByRole('button', { name: 'Show more relations' }).click()
        await page.getByRole('link', { name: 'Citing note 12', exact: true }).waitFor()
        await page.getByRole('button', { name: 'Show fewer relations' }).click()
        assert.equal(await page.getByRole('link', { name: 'Citing note 12', exact: true }).count(), 0)
        if (process.env.NOTES_GRAPH_SHOTS) {
          await page.screenshot({ path: `${process.env.NOTES_GRAPH_SHOTS}/notes-graph-${surface}-${width}.png` })
        }
        assert.equal(await relation.getAttribute('href'), destinationPath)
        assert.equal(await page.getByRole('link', { name: outside.title, exact: true }).getAttribute('href'), outsidePath)
        await page.keyboard.press('Escape')
        await relation.waitFor({ state: 'hidden' })
        await page.getByRole('button', { name: 'Relations', exact: true }).click()
        await relation.press('Enter')
        await page.waitForURL(`**${destinationPath}`)
        const highlighted = editor.locator('p.outline-ring').filter({ hasText: 'Second body' })
        await highlighted.waitFor()
        await page.getByRole('button', { name: 'Read', exact: true }).click()
        await highlighted.waitFor()
        await page.reload()
        await highlighted.waitFor()
        await page.goto(noteUrl('note-1'))
        await title.waitFor()
        if (width < 768) await page.getByRole('button', { name: 'Search notes', exact: true }).click()
        await search.fill('Research')
        const match = results.getByRole('button', { name: /Research destination/ })
        await match.waitFor()
        assert.equal(await title.isVisible(), width >= 768)
        if (width >= 768) assert.ok((await title.boundingBox()).width >= 240)
        assert.equal(await results.getByText(outside.title).count(), surface === 'global' ? 1 : 0)
        if (surface === 'project') assert.deepEqual(searches.at(-1), ['project-root'])
        if (process.env.NOTES_SCREENSHOTS) {
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-search-${width}.png` })
        }
        await match.click()
        await page.waitForURL('**/note-2')
        await title.waitFor()
        if (width < 768) assert.equal(await results.isVisible(), false)

        await page.goto(noteUrl('note-1'))
        await title.waitFor()
        offline = true
        await title.fill('My draft')
        await editor.fill('Draft body')
        await page.reload()
        const recovered = page.getByText('Draft recovered', { exact: true })
        await recovered.waitFor()
        assert.equal(await title.inputValue(), 'My draft')
        assert.equal(await editor.innerText(), 'Draft body')
        await page.goto(noteUrl('note-2'))
        await title.waitFor()
        assert.equal(await title.inputValue(), destination.title)
        account = 'another-account'
        await page.goto(noteUrl('note-1'))
        await title.waitFor()
        assert.equal(await title.inputValue(), 'Original note')
        account = 'owner'
        await page.goto(noteUrl('note-1'))
        await recovered.waitFor()

        offline = false
        remoteEdit(2, 'Remote body two')
        await page.getByRole('button', { name: 'Save draft', exact: true }).click()
        await review.click()
        await page.getByText('Remote body two', { exact: true }).waitFor()
        assert.equal(await editor.innerText(), 'Draft body')
        await page.getByRole('button', { name: 'Copy draft text' }).click()
        await page.getByText('Copied to clipboard.', { exact: true }).waitFor()
        assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'My draft\n\nDraft body')
        if (process.env.NOTES_SCREENSHOTS) {
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-conflict-${width}.png` })
        }

        remoteEdit(3, 'Remote body three')
        await editor.fill('Draft body and remote two')
        await merge.click()
        await review.click()
        await page.getByText('Remote body three', { exact: true }).waitFor()
        await editor.fill('Draft body and remote three')
        await merge.click()
        await page.getByText('Saved', { exact: true }).waitFor()
        assert.deepEqual(expectedVersions, [1, 2, 3])
        await page.reload()
        await title.waitFor()
        assert.equal(await title.inputValue(), 'My draft')
        assert.equal(await editor.innerText(), 'Draft body and remote three')
        assert.equal(await recovered.count(), 0)
        // Keep the restore request open past the autosave deadline.
        await page.getByRole('button', { name: 'History', exact: true }).click()
        const restore = page.getByRole('button', { name: 'Restore', exact: true })
        await restore.waitFor()
        let releaseRestore
        holdRestore = new Promise(resolve => { releaseRestore = resolve })
        await title.fill('Discard this edit')
        page.once('dialog', dialog => dialog.accept())
        await restore.click()
        await title.evaluate(async input => {
          if (!input.disabled) throw new Error('Editor unlocked during restore')
          await new Promise(resolve => setTimeout(resolve, 900))
        })
        assert.equal(restoreStarted, true)
        assert.deepEqual(expectedVersions, [1, 2, 3])
        releaseRestore()
        await page.getByText('Restored version 1 as version 5').waitFor()
        assert.equal(await title.inputValue(), 'Original note')

        // A standalone restore 409 refreshes the clean editor without a conflict draft.
        remoteEdit(6, 'Remote before restore')
        await restore.click()
        await page.getByText('Version conflict', { exact: true }).waitFor()
        await page.waitForFunction(() => document.querySelector('[aria-label="Note title"]').value === 'Remote title 6')
        assert.equal(await review.count(), 0)
        await restore.waitFor()
        await page.getByRole('button', { name: 'Close History panel', exact: true }).click()

        // Exercise both an acknowledged write with a failed GET and a lost
        // write response. Reload must identify the committed snapshot.
        failRead = width >= 768
        loseReceipt = width < 768
        const attemptsBefore = updateRequests.length
        await title.fill('Already committed')
        await retrySave.waitFor()
        assert.equal(current.version, 7)
        failRead = loseReceipt = false
        if (surface === 'project' && width >= 768) {
          if (process.env.NOTES_SCREENSHOTS) {
            await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/project-save-retry-${width}.png` })
          }
          await retrySave.click()
          await page.getByText('Saved', { exact: true }).waitFor()
        } else if (surface === 'project') {
          await page.goto(noteUrl('note-2'))
          await title.waitFor()
          await page.goto(noteUrl('note-1'))
        } else {
          await page.reload()
        }
        await title.waitFor()
        assert.equal(await title.inputValue(), 'Already committed')
        assert.equal(await review.count(), 0)
        assert.equal(await recovered.count(), 0)
        const attempts = updateRequests.slice(attemptsBefore)
        assert.equal(attempts.length, width >= 768 ? 1 : 2)
        if (attempts.length === 2) assert.deepEqual(attempts[1], attempts[0])
        assert.ok(attempts.every(request => request.space === space))
        assert.equal(current.version, 7)

        if (surface === 'global' && width === 1440) {
          // Keep a newer local edit through an own commit, failed read-back,
          // and remote revision. Reload must recognize the actual conflict.
          let releaseRead
          readBarrier = new Promise(resolve => { releaseRead = resolve })
          await title.fill('First submission')
          await page.waitForFunction(() => {
            const key = Object.keys(sessionStorage).find(key => key.startsWith('rainver:note-draft:') && !key.endsWith(':changes'))
            return key && JSON.parse(sessionStorage.getItem(key)).pending?.committedVersion === 8
          })
          await title.fill('Edit still pending')
          remoteEdit(9, 'Concurrent body')
          failRead = true
          releaseRead()
          readBarrier = undefined
          await retrySave.waitFor()
          failRead = false
          await page.reload()
          await review.waitFor()
          assert.equal(await title.inputValue(), 'Edit still pending')
          assert.equal(current.version, 9)
          assert.equal(current.plain_text, 'Concurrent body')

          // Switch Space within the SPA while a debounce is pending. Even a
          // note with the same ID in the destination must not receive a write.
          await page.goto(noteUrl('note-2'))
          await title.waitFor()
          await title.fill('Keep in original space')
          const requestsBeforeSwitch = updateRequests.length
          const switchTo = path => page.evaluate(path => {
            history.pushState(null, '', path)
            dispatchEvent(new PopStateEvent('popstate'))
          }, path)
          await switchTo('/spaces/other-space/knowledge/notes/note-1')
          await page.waitForFunction(() => document.querySelector('[aria-label="Note title"]')?.value === 'Other space note')
          await switchTo(`${prefix}/note-2`)
          await recovered.waitFor()
          assert.equal(await title.inputValue(), 'Keep in original space')
          assert.equal(updateRequests.length, requestsBeforeSwitch)
        }
        await page.evaluate(() => {
          for (const key of Object.keys(sessionStorage)) {
            if (key.startsWith('rainver:note-draft:')) sessionStorage.removeItem(key)
          }
        })
        await page.goto(noteUrl('note-1'))
        await editor.waitFor()
        const insert = page.getByRole('button', { name: 'Insert', exact: true })
        const read = page.getByRole('button', { name: 'Read', exact: true })
        const outline = page.getByRole('button', { name: 'Contents', exact: true })
        if (process.env.NOTES_SCREENSHOTS) {
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-input-${width}.png` })
        }

        const concept = page.getByRole('button', { name: 'Concept · 2W2H' })
        const imeKey = key => editor.evaluate((element, key) => element.dispatchEvent(new KeyboardEvent('keydown', {
          key, keyCode: 229, isComposing: true, bubbles: true, cancelable: true,
        })), key)
        const choices = page.locator('[data-inline-note-results]')
        const sourceChoice = choices.getByRole('button', { name: destination.title })
        for (const trigger of ['@', '[[', '((']) {
          await editor.fill(trigger + 'Research destination')
          await sourceChoice.waitFor()
          await editor.press('Enter')
          await choices.waitFor({ state: 'hidden' })
          assert.equal(await editor.locator(':scope > p').count(), 2)
          assert.equal(await editor.locator('p').first().textContent(), trigger + 'Research destination')
        }
        await editor.fill('参见[[Research destination')
        await sourceChoice.waitFor()
        if (width < 768) await sourceChoice.tap()
        else {
          await page.keyboard.press('ArrowDown')
          assert.ok(await sourceChoice.evaluate(button => document.activeElement === button))
          await page.keyboard.press('Enter')
        }
        await editor.locator(`a[href="/spaces/${space}/knowledge/notes/${destination.id}"]`).waitFor()
        await editor.press('End')
        await page.keyboard.insertText(' ((研究 方法')
        await sourceChoice.waitFor()
        await editor.dispatchEvent('compositionstart')
        await choices.waitFor({ state: 'hidden' })
        assert.equal(await imeKey('Enter'), true)
        await editor.dispatchEvent('compositionend')
        await sourceChoice.waitFor()
        await editor.press('Escape')
        await choices.waitFor({ state: 'hidden' })
        assert.ok((await editor.innerText()).includes('((研究 方法'))
        await editor.press('Backspace')
        await page.keyboard.insertText('法')
        await sourceChoice.waitFor()
        if (width < 768) await sourceChoice.tap()
        else {
          await page.keyboard.press('ArrowDown')
          assert.ok(await sourceChoice.evaluate(button => document.activeElement === button))
          await page.keyboard.press('Enter')
        }
        const selectedBlock = choices.getByRole('button', { name: '研究 方法与结果' })
        await selectedBlock.waitFor()
        await page.getByRole('status').filter({ hasText: 'Edit the query to search notes again' }).waitFor()
        await page.keyboard.press('Backspace')
        await sourceChoice.waitFor()
        assert.equal(await selectedBlock.count(), 0)
        await sourceChoice.click()
        await selectedBlock.waitFor()
        const box = await selectedBlock.boundingBox()
        assert.ok(box && box.x >= 0 && box.x + box.width <= width)
        if (process.env.NOTES_SCREENSHOTS) {
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-paragraphs-${width}.png` })
        }
        if (width < 768) await selectedBlock.tap()
        else {
          await page.keyboard.press('ArrowDown')
          await page.keyboard.press('ArrowDown')
          assert.ok(await selectedBlock.evaluate(button => document.activeElement === button))
          await page.keyboard.press('Enter')
        }
        await editor.locator('[data-note-block-preview]').getByText('研究 方法与结果').waitFor()
        await page.getByText('Saved', { exact: true }).waitFor()
        const pointer = current.content_json.content.find(node => node.type === 'noteBlockReference')
        assert.deepEqual(pointer.attrs, { blockId: pointer.attrs.blockId, noteId: destination.id, sourceBlockId: 'methods', version: null })
        assert.ok(!JSON.stringify(current.content_json).includes('研究 方法'))
        assert.ok(JSON.stringify(current.content_json).includes('Research destination'))
        await read.click()
        const pointerDownload = page.waitForEvent('download')
        await page.getByRole('button', { name: 'Export saved HTML' }).click()
        const pointerHtml = await readFile(await (await pointerDownload).path(), 'utf8')
        assert.match(pointerHtml, /Referenced block · view in Rainver/)
        assert.doesNotMatch(pointerHtml, /研究 方法与结果|data-rainver-note-block/)
        await page.getByRole('button', { name: 'Edit', exact: true }).click()
        const hostUrl = page.url()
        const pagesBeforeNavigation = context.pages().length
        const markDocument = () => page.evaluate(() => {
          window.noteNavigationMarker = Math.random()
          return window.noteNavigationMarker
        })
        const navigationMarker = await markDocument()
        const noteLink = editor.getByRole('link', { name: destination.title, exact: true })
        if (width < 768) await noteLink.tap()
        else await noteLink.click()
        await page.waitForURL(`**${prefix}/${destination.id}`)
        await editor.getByText('Second body', { exact: true }).waitFor()
        assert.equal(await title.inputValue(), destination.title)
        assert.equal(context.pages().length, pagesBeforeNavigation, 'The inline note link stays in the current tab')
        assert.equal(await page.evaluate(() => window.noteNavigationMarker), navigationMarker)
        await page.goto(hostUrl)
        const blockNavigationMarker = await markDocument()
        const openSource = editor.locator('[data-note-block-preview] a[href$="#note-block-methods"]')
        await openSource.click()
        await page.waitForURL(`**${prefix}/${destination.id}#note-block-methods`)
        await editor.locator('p.outline-ring').filter({ hasText: '研究 方法与结果' }).waitFor()
        assert.equal(context.pages().length, pagesBeforeNavigation, 'The block source link stays in the current tab')
        assert.equal(await page.evaluate(() => window.noteNavigationMarker), blockNavigationMarker)
        await page.goto(hostUrl)
        await noteLink.waitFor()
        await editor.evaluate(element => element.editor.commands.clearContent())

        for (const trigger of ['/', '／', '、']) {
          await editor.fill('')
          await page.keyboard.insertText(trigger)
          await concept.waitFor()
          await editor.dispatchEvent('compositionstart', { data: '' })
          await concept.waitFor({ state: 'hidden' })
          for (const key of ['Enter', 'Escape']) {
            assert.equal(await imeKey(key), true, `IME ${key} remains available for ${trigger}`)
          }
          assert.equal(await editor.locator('h2').count(), 0)
          await editor.dispatchEvent('compositionend', { data: '' })
          await concept.waitFor()
          await editor.press('Escape')
          await concept.waitFor({ state: 'hidden' })
          assert.equal((await editor.innerText()).trimEnd(), trigger)
        }
        await editor.fill('已有文字、')
        assert.equal(await concept.count(), 0)
        await editor.fill('/research')
        await page.getByRole('button', { name: 'Research template' }).waitFor()
        await page.keyboard.press('ArrowDown')
        await page.keyboard.press('Enter')
        await editor.getByRole('heading', { name: 'Research question' }).waitFor()
        if (width < 768) await insert.tap(); else await insert.click()
        await page.getByRole('button', { name: 'Meeting template' }).waitFor()
        if (process.env.NOTES_SCREENSHOTS) {
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-insert-${width}.png` })
        }
        await page.getByRole('button', { name: 'Meeting template' }).click()
        await editor.getByRole('heading', { name: 'Decisions' }).waitFor()

        const paste = formats => editor.evaluate((element, formats) => {
          const clipboardData = new DataTransfer()
          for (const [type, text] of Object.entries(formats)) clipboardData.setData(type, text)
          element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
        }, formats)
        const markdown = '## Pasted heading\n\n**Important**\n\n- First item'
        await page.evaluate(text => navigator.clipboard.writeText(text), markdown)
        await editor.press('Control+Shift+V')
        await editor.getByText('## Pasted heading', { exact: true }).waitFor()
        assert.equal(await editor.getByText('**Important**', { exact: true }).count(), 1)
        assert.equal(await editor.locator('strong').count(), 0)
        await editor.press('Control+V')
        await editor.getByRole('heading', { name: 'Pasted heading' }).waitFor()
        assert.equal(await editor.locator('strong').innerText(), 'Important')

        const sourceUrl = 'https://example.org/source'
        const webExcerpt = (url, html) => `Version:1.0\r\nSourceURL:${url}\r\n<html><body><!--StartFragment-->${html}<!--EndFragment--></body></html>`
        const source = editor.getByRole('link', { name: sourceUrl })
        await paste({ 'text/html': `<meta property="og:url" content="${sourceUrl}"><blockquote cite="${sourceUrl}"><p>Unattributed excerpt</p></blockquote>` })
        await editor.getByText('Unattributed excerpt').waitFor()
        await paste({ 'text/html': webExcerpt('javascript:alert(1)', '<p>Invalid source excerpt</p>') })
        await editor.getByText('Invalid source excerpt').waitFor()
        assert.equal(await source.count(), 0)

        const ordinaryUrl = 'https://example.org/ordinary'
        await paste({ 'text/plain': ordinaryUrl, 'text/uri-list': ordinaryUrl, 'text/html': `<a href="${ordinaryUrl}">${ordinaryUrl}</a>` })
        assert.equal(await editor.getByRole('link', { name: ordinaryUrl }).count(), 1)
        await paste({ 'text/html': webExcerpt(sourceUrl, '<a href="https://example.org/target">Copied link</a>') })
        assert.equal(await editor.getByRole('link', { name: 'Copied link' }).count(), 1)
        assert.equal(await source.count(), 0)
        await paste({ 'text/plain': '```\nDrop target\n```' })
        const code = editor.locator('pre code').filter({ hasText: 'Drop target' })
        await code.scrollIntoViewIfNeeded()
        const droppedIntoCode = await code.evaluate(element => {
          const editor = element.closest('.tiptap').editor
          const dataTransfer = new DataTransfer()
          dataTransfer.setData('text/plain', ' drop content')
          const { x, y, height } = element.getBoundingClientRect()
          const coords = { left: x + 4, top: y + height / 2 }
          const target = editor.view.posAtCoords(coords)
          if (!target || !editor.state.doc.resolve(target.pos).parent.type.spec.code) return false
          element.dispatchEvent(new DragEvent('drop', {
            dataTransfer, clientX: coords.left, clientY: coords.top, bubbles: true, cancelable: true,
          }))
          return true
        })
        assert.equal(droppedIntoCode, true)
        await editor.locator('pre').filter({ hasText: 'drop content' }).waitFor()
        // Drive the cursor directly so the synthetic drop cannot keep it in
        // the code block when the follow-up paste event is dispatched.
        const outsideCode = await editor.evaluate(element => {
          element.editor.commands.setTextSelection(1)
          return !element.editor.state.selection.$from.parent.type.spec.code
        })
        assert.equal(outsideCode, true)
        await paste({ 'text/html': webExcerpt(sourceUrl, '<p>Web excerpt</p>') })
        assert.equal(await source.getAttribute('href'), sourceUrl)
        assert.doesNotMatch(await editor.innerText(), /Version:1\.0|SourceURL:/)

        const filler = Array.from({ length: 90 }, (_, index) => `Paragraph ${index + 1} for outline navigation.`)
        await paste({ 'text/plain': [...filler, '## Distant heading', ...filler.slice(0, 20)].join('\n\n') })
        const distant = editor.getByRole('heading', { name: 'Distant heading', exact: true })
        await distant.waitFor()
        const pane = page.locator('[data-note-scroll-pane]')
        const contents = page.getByRole('navigation', { name: 'Contents' })
        const back = page.getByRole('button', { name: 'Back to previous position' })
        async function jumpFromScrolledPosition(heading) {
          await pane.evaluate(element => { element.scrollTop = 350 })
          await outline.click()
          const previousTop = await pane.evaluate(element => {
            if (element.scrollHeight - element.clientHeight <= 700 || element.scrollTop <= 0) {
              throw new Error('Outline fixture must have a scrollable pane and a nonzero starting position')
            }
            return element.scrollTop
          })
          await contents.getByRole('button', { name: heading, exact: true }).click()
          const jumpedTop = await pane.evaluate(element => element.scrollTop)
          assert.ok(jumpedTop > previousTop + 500, `Outline must scroll from ${previousTop} to the distant heading, got ${jumpedTop}`)
          return previousTop
        }
        const editingTop = await jumpFromScrolledPosition('Distant heading')
        assert.ok(await distant.evaluate(element => document.activeElement === element.closest('[contenteditable]')
          && element.contains(getSelection().anchorNode) && getSelection().isCollapsed && getSelection().anchorOffset === 0))
        await page.keyboard.insertText('Edited ')
        const editedHeading = editor.getByRole('heading', { name: 'Edited Distant heading', exact: true })
        await editedHeading.waitFor()
        await back.click()
        assert.equal(await pane.evaluate(element => element.scrollTop), editingTop)

        await read.click()
        assert.equal(await editor.getAttribute('contenteditable'), 'false')
        assert.equal(await insert.count(), 0)
        await page.getByText('Saved', { exact: true }).waitFor()
        const exportButton = page.getByRole('button', { name: 'Export saved HTML' })
        const downloadEvent = page.waitForEvent('download')
        await exportButton.click()
        const download = await downloadEvent
        assert.ok(download.suggestedFilename().endsWith('.html'))
        const manuscript = await context.newPage()
        await manuscript.setContent(await readFile(await download.path(), 'utf8'))
        assert.equal(await manuscript.locator('h1').first().textContent(), current.title)
        await manuscript.getByRole('heading', { name: 'Edited Distant heading', exact: true }).waitFor()
        assert.equal(await manuscript.getByRole('link', { name: sourceUrl }).getAttribute('href'), sourceUrl)
        assert.equal(await manuscript.locator('button, input, script, [contenteditable]').count(), 0)
        if (process.env.NOTES_SCREENSHOTS) {
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-export-entry-${width}.png` })
          await manuscript.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-manuscript-${width}.png` })
        }
        await manuscript.close()
        current.can_read_content = false
        const unexpected = []
        const recordDownload = item => unexpected.push(item)
        page.on('download', recordDownload)
        await exportButton.click()
        await page.getByText('Could not export the saved note.').waitFor()
        assert.deepEqual(unexpected, [])
        page.off('download', recordDownload)
        current.can_read_content = true
        await editedHeading.evaluate(element => {
          const range = document.createRange()
          range.selectNodeContents(element)
          const selection = window.getSelection()
          selection.removeAllRanges()
          selection.addRange(range)
        })
        const promote = page.getByRole('button', { name: 'Promote to knowledge', includeHidden: true })
        await promote.waitFor()
        await page.getByRole('button', { name: 'Compile notes', exact: true }).click()
        const compilation = page.getByRole('dialog', { name: 'Compile notes' })
        const manuscriptTitle = compilation.getByLabel('Manuscript title')
        await manuscriptTitle.evaluate(input => { input.focus(); input.select() })
        await promote.waitFor({ state: 'detached' })
        await manuscriptTitle.fill('Research notebook')
        await compilation.getByRole('button', { name: destination.title, exact: true }).click()
        await compilation.getByRole('button', { name: current.title, exact: true }).click()
        const compile = compilation.getByRole('button', { name: 'Export HTML (2 chapters)', exact: true })
        assert.deepEqual(await compilation.getByRole('button', { pressed: true }).locator('span:last-child').allTextContents(), [destination.title, current.title])
        current.can_read_content = false
        page.on('download', recordDownload)
        await compile.click()
        await compilation.getByRole('alert').filter({ hasText: current.title }).waitFor()
        assert.deepEqual(unexpected, [])
        page.off('download', recordDownload)
        current.can_read_content = true
        if (process.env.NOTES_SCREENSHOTS) {
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-compile-retry-${width}.png` })
        }
        const volumeDownload = page.waitForEvent('download')
        await compile.click()
        const volume = await volumeDownload
        assert.equal(volume.suggestedFilename(), 'Research notebook.html')
        const book = await context.newPage()
        await book.setContent(await readFile(await volume.path(), 'utf8'))
        assert.deepEqual(await book.locator('nav a').allTextContents(), [destination.title, current.title])
        assert.deepEqual(await book.locator('section > h2:first-child').allTextContents(), [destination.title, current.title])
        assert.match(await book.locator('section').first().innerText(), /Second body/)
        assert.doesNotMatch(await book.locator('body').innerText(), /Outside body/)
        if (process.env.NOTES_SCREENSHOTS) {
          await book.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-volume-${width}.png` })
        }
        await book.getByRole('link', { name: current.title, exact: true }).click()
        assert.equal(await book.evaluate(() => location.hash), '#chapter-2')
        assert.ok((await book.pdf({ format: 'A4' })).subarray(0, 5).equals(Buffer.from('%PDF-')))
        await book.close()
        const readingTop = await jumpFromScrolledPosition('Edited Distant heading')
        assert.ok(await editedHeading.evaluate(element => document.activeElement === element))
        if (process.env.NOTES_SCREENSHOTS) {
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-reading-${width}.png` })
        }
        await back.click()
        assert.equal(await pane.evaluate(element => element.scrollTop), readingTop)
        await page.getByRole('button', { name: 'Edit', exact: true }).click()
        assert.equal(await editor.getAttribute('contenteditable'), 'true')
        assert.equal(await source.count(), 1)
        await page.getByText('Saved', { exact: true }).waitFor()
        assert.match(JSON.stringify(current.content_json), /https:\/\/example\.org\/source/)
        if (process.env.NOTES_SCREENSHOTS) {
          await page.evaluate(() => {
            localStorage.setItem('rainver:locale', 'zh-CN')
            localStorage.setItem('rainver:theme', 'light')
          })
          await page.reload()
          await page.getByRole('button', { name: '插入', exact: true }).click()
          await page.getByRole('button', { name: '会议模板', exact: true }).waitFor()
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-insert-zh-${width}.png` })
          await page.getByRole('button', { name: '阅读', exact: true }).click()
          await page.getByRole('button', { name: '导出已保存的 HTML' }).waitFor()
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-export-zh-${width}.png` })
          await page.getByRole('button', { name: '合订笔记', exact: true }).click()
          const dialog = page.getByRole('dialog', { name: '合订笔记' })
          for (const name of [destination.title, current.title]) await dialog.getByRole('button', { name, exact: true }).click()
          await page.screenshot({ path: `${process.env.NOTES_SCREENSHOTS}/${surface}-compile-zh-${width}.png` })
        }
        assert.deepEqual(errors, [])
      } catch (error) {
        console.error(error, page.url(), (await page.locator('body').innerText()).slice(-2200))
        throw error
      } finally {
        await context.close()
      }
    })
  }
}

for (const width of [1440, 390]) {
  test(`Notes block references (${width}px)`, { timeout: 60_000 }, async () => {
    const context = await browser.newContext({
      viewport: { width, height: 960 }, hasTouch: width < 768,
      serviceWorkers: 'block', permissions: ['clipboard-read', 'clipboard-write'],
    })
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    const source = note('embed-source', 'Source note', 'Current source block', 'inbox')
    let destination = note('embed-destination', 'Destination note', 'Destination body', 'inbox')
    let otherDestination = note(destination.id, 'Other Space note', 'Other Space body', 'inbox')
    const prefix = `/spaces/${space}/knowledge/notes`
    const savedDocs = []
    const reads = []
    let account = 'owner'
    let withdrawn = false
    let liveText = 'Current source block'
    let holdLiveRead
    let unavailable = false
    await page.route('**/api/v1/**', async route => {
      const url = new URL(route.request().url())
      const path = url.pathname.replace('/api/v1', '')
      let data
      switch (path) {
        case '/me':
          data = { id: account, name: account, default_space_id: space, instance_role: 'admin', is_instance_admin: true }
          break
        case '/me/spaces':
          data = [
            { id: space, name: 'Notes space', type: 'personal', role: 'owner' },
            { id: 'other-space', name: 'Other space', type: 'team', role: 'owner' },
          ]
          break
        case '/plugins/effective':
          data = { plugins: {} }
          break
        case '/notes/collections':
          data = folders
          break
        case '/knowledge/notes':
          data = paged([source, destination])
          break
        case '/knowledge/notes/embed-source':
          data = { ...source, content_json: doc(liveText), plain_text: liveText }
          break
        case '/knowledge/notes/embed-destination':
          data = route.request().headers()['x-rainver-space-id'] === space
            ? destination : otherDestination
          break
        case '/knowledge/notes/embed-source/block-reference': {
          const version = url.searchParams.get('version')
          const headers = route.request().headers()
          const etag = `"${version ?? liveText}"`
          reads.push([headers['x-rainver-space-id'], url.searchParams.get('block_id'), version, headers['if-none-match']])
          if (!version && holdLiveRead) await holdLiveRead
          if (unavailable) return route.fulfill({ status: 503, json: { detail: 'Read unavailable' } })
          if (withdrawn || account !== 'owner') return route.fulfill({ status: 404, json: { detail: 'Note block unavailable' } })
          if (headers['if-none-match'] === etag) return route.fulfill({ status: 304, headers: { etag } })
          return route.fulfill({ headers: { etag }, json: {
            version: Number(version ?? 2), content_json: doc(version ? 'Historical source block' : liveText),
          } })
        }
        case '/actions/knowledge.note.update': {
          const { changes } = route.request().postDataJSON()
          if (route.request().headers()['x-rainver-space-id'] !== space) {
            otherDestination = { ...otherDestination, ...changes, version: otherDestination.version + 1 }
            data = { status: 'succeeded', data: { id: otherDestination.id, space_id: 'other-space', version: otherDestination.version } }
            break
          }
          savedDocs.push(changes.content_json)
          destination = { ...destination, ...changes, version: destination.version + 1 }
          data = { status: 'succeeded', data: { id: destination.id, space_id: space, version: destination.version } }
          break
        }
        case '/knowledge/notes/embed-source/links':
        case '/knowledge/notes/embed-destination/links':
        case '/knowledge/notes/embed-source/backlinks':
        case '/knowledge/notes/embed-destination/backlinks':
        case '/knowledge/notes/embed-source/shares':
        case '/knowledge/notes/embed-destination/shares':
        case '/focus-areas':
        case '/providers/usable':
          data = []
          break
        case '/projects':
        case '/rooms/pending-approvals':
          data = paged([])
          break
        case '/me/agent-attention/snapshot':
          data = { type: 'attention.snapshot', seq: 1, version: 'note', unread_count: 0, page: paged([]), notices: [] }
          break
        case '/me/agent-attention/stream':
          return route.fulfill({ status: 503, body: '' })
        default:
          return route.fulfill({ status: 404, json: { detail: 'Unavailable in fixture' } })
      }
      return route.fulfill({ json: data })
    })

    const insert = page.getByRole('button', { name: 'Embed note block', exact: true })
    const previews = page.locator('[data-note-block-preview]')
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText())
    const open = id => page.goto(`${baseUrl}${prefix}/${id}`)
    const editor = () => page.locator('.rich-text-editor-surface')
    const versionError = 'Enter a whole version number from 1 to 2147483647.'
    async function embed(link, version, invalid = false) {
      await insert.click()
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('textbox', { name: 'Block link' }).fill(link)
      if (version) await dialog.getByRole('textbox', { name: 'Override version (optional)' }).fill(version)
      await dialog.getByRole('button', { name: 'Embed note block' }).click()
      if (invalid) {
        await dialog.getByRole('alert').getByText(versionError).waitFor()
        assert.equal(await dialog.getByRole('textbox', { name: 'Override version (optional)' }).getAttribute('aria-invalid'), 'true')
        await page.keyboard.press('Escape')
      }
      await dialog.waitFor({ state: 'hidden' })
    }

    try {
      await page.clock.install()
      await open(source.id)
      await editor().getByText('Current source block', { exact: true }).click()
      await page.getByRole('button', { name: 'Copy block link', exact: true }).click()
      const liveLink = await clipboard()
      assert.equal(new URL(liveLink).hash, '#note-block-first')
      await page.getByRole('button', { name: 'Copy block version link' }).click()
      const pinnedLink = await clipboard()
      assert.equal(new URL(pinnedLink).hash, '#note-version-1-block-first')

      await open(destination.id)
      await editor().getByText('Destination body', { exact: true }).click()
      for (const version of ['0', '1.5', '2147483648', 'not a version']) await embed(liveLink, version, true)
      await embed(liveLink)
      await previews.getByText('Current source block', { exact: true }).waitFor()
      if (width < 768) await embed(liveLink, '1')
      else await embed(pinnedLink)
      await previews.getByText('Historical source block', { exact: true }).waitFor()
      await page.waitForFunction(() => document.querySelectorAll('[data-note-block-preview]').length === 2)
      await page.getByRole('button', { name: 'Read', exact: true }).click()
      await previews.getByText('Historical source block', { exact: true }).waitFor()
      await page.getByText('Saved', { exact: true }).waitFor()
      await page.reload()
      await previews.getByText('Current source block', { exact: true }).waitFor()
      await previews.getByText('Historical source block', { exact: true }).waitFor()
      const embeds = savedDocs.at(-1).content.filter(node => node.type === 'noteBlockReference')
      assert.deepEqual(embeds.map(node => node.attrs.version).sort(), [1, null])
      assert.equal(new Set(embeds.map(node => node.attrs.blockId)).size, 2)
      for (const embed of embeds) {
        assert.deepEqual(Object.keys(embed.attrs).sort(), ['blockId', 'noteId', 'sourceBlockId', 'version'])
        assert.equal(embed.attrs.sourceBlockId, 'first')
        assert.equal(embed.attrs.noteId, source.id)
        assert.equal(embed.content, undefined)
      }

      await editor().press('Control+a')
      await editor().press('Control+c')
      const copiedHtml = await page.evaluate(async () => {
        const [item] = await navigator.clipboard.read()
        return (await item.getType('text/html')).text()
      })
      assert.match(copiedHtml, /data-rainver-note-block/)
      assert.ok(copiedHtml.includes(pinnedLink) && copiedHtml.includes(liveLink))
      assert.doesNotMatch(copiedHtml, /Current source block|Historical source block/)
      assert.doesNotMatch(await clipboard(), /Current source block|Historical source block/)

      await editor().press('Control+x')
      await previews.first().waitFor({ state: 'detached' })
      await editor().press('Control+v')
      await previews.getByText('Current source block', { exact: true }).waitFor()
      await previews.getByText('Historical source block', { exact: true }).waitFor()
      await page.getByText('Saved', { exact: true }).waitFor()
      const pasted = savedDocs.at(-1).content.filter(node => node.type === 'noteBlockReference')
      assert.deepEqual(pasted.map(({ attrs: { noteId, sourceBlockId, version } }) => ({ noteId, sourceBlockId, version })),
        embeds.map(({ attrs: { noteId, sourceBlockId, version } }) => ({ noteId, sourceBlockId, version })))
      assert.doesNotMatch(JSON.stringify(savedDocs.at(-1)), /Current source block|Historical source block/)

      let releaseLiveRead
      holdLiveRead = new Promise(resolve => { releaseLiveRead = resolve })
      const conditional = page.waitForRequest(request => request.url().includes('block-reference?block_id=first')
        && !request.url().includes('version=') && request.headers()['if-none-match'])
      try {
        await page.clock.fastForward(15_100)
        await conditional
        assert.equal(await previews.getByText('Current source block', { exact: true }).count(), 1)
        assert.equal(await previews.getByText('Loading block…').count(), 0)
      } finally {
        holdLiveRead = undefined
        releaseLiveRead()
      }

      const shotDir = process.env.NOTES_REFERENCE_SHOTS
      if (shotDir) await page.screenshot({ path: `${shotDir}/notes-embeds-${width}.png` })
      await previews.filter({ hasText: 'Historical source block' }).getByRole('link', { name: 'Open source' }).click()
      await page.waitForURL(`**/${source.id}#note-version-1-block-first`)
      await previews.getByText('Historical source block', { exact: true }).waitFor()
      if (shotDir) await page.screenshot({ path: `${shotDir}/notes-pinned-source-${width}.png` })

      await open(`${source.id}#note-version-2147483648-block-first`)
      await page.getByRole('alert').getByText(versionError).waitFor()
      assert.equal(await previews.count(), 0)
      await open(destination.id)
      await previews.getByText('Current source block', { exact: true }).waitFor()
      liveText = 'Updated live block'
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await previews.getByText('Updated live block', { exact: true }).waitFor()
      await previews.getByText('Historical source block', { exact: true }).waitFor()
      await previews.filter({ hasText: 'Updated live block' }).getByRole('link', { name: 'Open source' }).click()
      await page.waitForURL(`**/${source.id}#note-block-first`)
      await editor().locator('.outline-ring').getByText('Updated live block', { exact: true }).waitFor()
      await open(destination.id)
      await previews.getByText('Updated live block', { exact: true }).waitFor()
      withdrawn = true
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await previews.getByText('Block unavailable', { exact: true }).nth(1).waitFor()
      assert.equal(await previews.getByRole('link', { name: 'Open source' }).count(), 0)
      withdrawn = false
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await previews.getByText('Updated live block', { exact: true }).waitFor()
      unavailable = true
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await previews.getByText('Block unavailable', { exact: true }).nth(1).waitFor()
      unavailable = false

      await page.evaluate(id => {
        history.pushState(null, '', `/spaces/other-space/knowledge/notes/${id}`)
        dispatchEvent(new PopStateEvent('popstate'))
      }, destination.id)
      await editor().getByText('Other Space body', { exact: true }).waitFor()
      assert.equal(await previews.count(), 0)
      const beforeCrossSpace = reads.length
      await editor().getByText('Other Space body', { exact: true }).click()
      await editor().press('Control+v')
      await editor().getByText('Destination body', { exact: true }).waitFor()
      assert.equal(await previews.count(), 0)
      assert.equal(reads.length, beforeCrossSpace)

      account = 'reader'
      await open(destination.id)
      await previews.getByText('Block unavailable', { exact: true }).nth(1).waitFor()
      assert.equal(await previews.getByRole('link', { name: 'Open source' }).count(), 0)
      assert.ok(reads.every(([scope, block]) => scope === space && block === 'first'))
      assert.deepEqual(errors, [])
    } finally {
      await context.close()
    }
  })
}
