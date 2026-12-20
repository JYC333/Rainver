import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { describe, expect, it, vi } from 'vitest'
import { createRef } from 'react'
import { inlineBlockChoices } from '../inlineBlockChoices'
import { inlineNoteLinkQuery } from '../InlineNoteLinkPicker'
import { TiptapEditorAdapter } from '../TiptapEditorAdapter'
import type { RichTextEditorHandle } from '../types'

describe('inline note links', () => {
  it.each([
    ['Read @论文', '论文'],
    ['Read @Research methods', 'Research methods'],
    ['（@论文', '论文'],
    ['person@example.org', null],
    ['参见[[研究 方法', '研究 方法'],
    ['f((x', null],
    ['参见[[a@b', 'a@b'],
    ['参见[[a@b]]', null],
    ['前文((实验 记录', '实验 记录'],
    ['((已结束))', null],
  ])('detects the reference query in %s', (text, query) => {
    const editor = new Editor({ extensions: [StarterKit], content: `<p>${text}</p>` })
    try {
      editor.commands.setTextSelection(text.length + 1)
      expect(inlineNoteLinkQuery(editor)?.query ?? null).toBe(query)
    } finally {
      editor.destroy()
    }
  })

  it.each([
    ['', ''],
    ['before ', ' after'],
    ['', ' suffix'],
  ])('inserts a live paragraph reference between neighbors and undoes it (%s, %s)', async (prefix, suffix) => {
    const paragraph = (blockId: string, text: string) => ({
      type: 'paragraph', attrs: { blockId }, content: text ? [{ type: 'text', text }] : [],
    })
    const search = vi.fn().mockResolvedValue([{ id: 'source', label: 'Source', href: '/source' }])
    const loadBlocks = vi.fn().mockResolvedValue([{ sourceBlockId: 'block', label: 'Saved paragraph' }])
    const { container } = render(<TiptapEditorAdapter
      initialContent={{ type: 'doc', content: [
        paragraph('first', 'first'), paragraph('middle', prefix + suffix), paragraph('last', 'last'),
      ] }}
      inlineNoteLinks={{ scope: 'space', search, loadBlocks }}
    />)
    const editor = container.querySelector<HTMLElement & { editor: Editor }>('.tiptap')!.editor
    const cursor = editor.state.doc.firstChild!.nodeSize + 1 + prefix.length
    await act(async () => { editor.chain().setTextSelection(cursor).insertContent('((query').run() })
    const original = editor.getJSON()
    await userEvent.click(await screen.findByRole('button', { name: /^Source$/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Saved paragraph' }))
    const blocks = editor.state.doc.content.content.map(node => node.isAtom ? node.type.name : node.textContent)
    expect(blocks).toEqual(['first', ...(prefix || suffix ? [prefix + suffix] : []), 'noteBlockReference', 'last'])
    await act(async () => { editor.commands.undo() })
    expect(editor.getJSON()).toEqual(original)
  })

  it('offers only nonempty, uniquely addressable source blocks without nested references', () => {
    const paragraph = (blockId: string | null, text: string) => ({
      type: 'paragraph', attrs: { blockId }, content: [{ type: 'text', text }],
    })
    expect(inlineBlockChoices({ type: 'doc', content: [
      paragraph(null, 'legacy'), paragraph('duplicate', 'first'), paragraph('duplicate', 'second'),
      paragraph('empty', ' '), paragraph('saved', '保存的段落'),
      { type: 'blockquote', attrs: { blockId: 'nested' }, content: [
        paragraph(null, 'quoted'), { type: 'noteBlockReference' },
      ] },
    ] })).toEqual([{ sourceBlockId: 'saved', label: '保存的段落' }])
  })

  it('discards a late paragraph read after the host scope changes', async () => {
    let finish!: (blocks: { label: string; sourceBlockId: string }[]) => void
    const loadBlocks = vi.fn(() => new Promise<{ label: string; sourceBlockId: string }[]>(resolve => { finish = resolve }))
    const search = vi.fn().mockResolvedValue([{ id: 'source', label: 'Source note', href: '/source' }])
    const host = (scope: string) => <TiptapEditorAdapter
      initialContent={{ type: 'doc', content: [{ type: 'paragraph' }] }}
      inlineNoteLinks={{ scope, search, loadBlocks }}
    />
    const view = render(host('space-a/host'))
    const body = view.container.querySelector<HTMLElement & { editor: Editor }>('.tiptap')!
    await act(async () => { body.editor.commands.insertContent('((source') })
    await userEvent.click(await screen.findByRole('button', { name: 'Source note' }))
    await waitFor(() => expect(loadBlocks).toHaveBeenCalledOnce())
    view.rerender(host('space-b/host'))
    await act(async () => { finish([{ sourceBlockId: 'old', label: 'Old Space paragraph' }]) })
    expect(screen.queryByText('Old Space paragraph')).toBeNull()
    expect(body.textContent).toBe('((source')
  })

  it.each([['@Research methods', 'Research methods'], ['[[a@b', 'a@b']])(
    'replaces only %s with a saved rich text link', async (typed, query) => {
      const ref = createRef<RichTextEditorHandle>()
      const href = '/spaces/personal/knowledge/notes/other'
      const search = vi.fn().mockResolvedValue([{ id: 'other', label: 'Research note', href }])
      const { container } = render(
        <TiptapEditorAdapter
          ref={ref}
          initialContent={{ type: 'doc', content: [{ type: 'paragraph' }] }}
          inlineNoteLinks={{ scope: 'source', search, loadBlocks: vi.fn() }}
        />,
      )
      const body = container.querySelector<HTMLElement>('.tiptap')!
      await userEvent.click(body)
      // Use the real Tiptap transaction path. jsdom does not implement native editing.
      await act(async () => {
        const editor = (body as HTMLElement & { editor: Editor }).editor
        editor.chain().insertContent('Read ' + typed + 'later').setTextSelection(6 + typed.length).run()
      })
      await userEvent.click(await screen.findByRole('button', { name: 'Research note' }))
      expect(search).toHaveBeenCalledWith(query, false, expect.any(AbortSignal))
      expect(body.querySelector('a')?.getAttribute('href')).toBe(href)
      expect(ref.current?.getSnapshot().content_json).toMatchObject({
        content: [{ content: [
          { type: 'text', text: 'Read ' },
          { type: 'text', text: 'Research note', marks: [{ type: 'link', attrs: { href } }] },
          { type: 'text', text: ' later' },
        ] }],
      })
    },
  )
})

it('inserts a versioned pointer without persisting the source label or any nested preview', async () => {
  const ref = createRef<RichTextEditorHandle>()
  const search = vi.fn().mockResolvedValue([{ id: 'target', label: 'Secret journal', spaceId: 'team', version: 4 }])
  const { container } = render(<TiptapEditorAdapter ref={ref}
    initialContent={{ type: 'doc', content: [{ type: 'paragraph' }] }}
    inlineNoteLinks={{ scope: 'personal', search, loadBlocks: vi.fn() }} />)
  const body = container.querySelector<HTMLElement>('.tiptap')!
  await userEvent.click(body)
  await act(async () => {
    const editor = (body as HTMLElement & { editor: Editor }).editor
    editor.chain().insertContent('Before [[journal').run()
  })
  await userEvent.click(await screen.findByRole('button', { name: 'Live' }))
  await userEvent.click(screen.getByRole('button', { name: 'Secret journal' }))
  const doc = ref.current!.getSnapshot().content_json
  expect(doc).toMatchObject({ content: [{ content: [{ text: 'Before ' }, {
    type: 'notePointer', attrs: { spaceId: 'team', noteId: 'target', sourceBlockId: null, version: 4 },
  }] }] })
  expect(JSON.stringify(doc)).not.toContain('Secret journal')
  expect(inlineBlockChoices(doc)).toEqual([])
})
