import { render, waitFor } from '@testing-library/react'
import { NOTE_POINTER_NODE } from '@rainver/protocol'
import { createRef } from 'react'
import { describe, expect, it } from 'vitest'
import { TiptapEditorAdapter } from '../TiptapEditorAdapter'
import type { RichTextDocument, RichTextEditorHandle } from '../types'

const text = (value: string) => ({ type: 'text', text: value })
const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content })
const item = (value: string) => ({ type: 'listItem', content: [paragraph(text(value))] })
const stored: RichTextDocument = { type: 'doc', content: [
  { type: 'heading', attrs: { level: 2 }, content: [text('标题')] },
  paragraph(text('first line'), { type: 'hardBreak' }, text('second line')),
  { type: 'bulletList', content: [item('one'), item('two')] },
  paragraph(text('see '), { type: NOTE_POINTER_NODE, attrs: { spaceId: 's', noteId: 'n' } }, text(' again')),
] }

async function open(content: RichTextDocument) {
  const ref = createRef<RichTextEditorHandle>()
  render(<TiptapEditorAdapter ref={ref} initialContent={content} variant="notes" />)
  await waitFor(() => expect(ref.current?.getPlainText()).not.toBe(''))
  return ref.current!
}

describe('the text of a stored document', () => {
  it('reads as it does once opened, and leaves the open document alone', async () => {
    const mine = await open({ type: 'doc', content: [paragraph(text('my draft'))] })
    const preview = mine.getPlainText(stored)
    expect(preview).toBe((await open(stored)).getPlainText())
    expect(preview).toContain('first line\nsecond line')
    expect(preview).toMatch(/one\n+two/)
    expect(mine.getPlainText()).toBe('my draft')
  })

  it('keeps the words around a node this editor does not know', async () => {
    const mine = await open({ type: 'doc', content: [paragraph(text('my draft'))] })
    expect(mine.getPlainText({ type: 'doc', content: [
      paragraph(text('before')), { type: 'fromALaterVersion', content: [text('inside')] }, paragraph(text('after')),
    ] })).toBe('before\n\ninside\n\nafter')
  })
})
