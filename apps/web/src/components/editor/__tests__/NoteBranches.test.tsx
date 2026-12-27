import { act, fireEvent, render, screen } from '@testing-library/react'
import type { Editor } from '@tiptap/core'
import { createRef } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { expect, it, vi } from 'vitest'
import { RichTextEditor } from '../RichTextEditor'
import type { RichTextEditorHandle } from '../types'

type Block = { type: string; attrs?: { blockId?: string }; content?: Block[]; text?: string }
const words = (text?: string): Block => ({ type: 'paragraph', ...(text && { content: [{ type: 'text', text }] }) })
const quote = { type: 'readingExcerpt', attrs: { blockId: 'quote', excerptId: 'one' } }
const tell = (block: Block): string => block.type === 'readingExcerpt' ? 'QUOTE' : block.text ?? (block.content ?? []).map(tell).join(' + ')

function show(blocks: Block[], { reading = false, copy }: { reading?: boolean; copy?: () => void } = {}) {
  const handle = createRef<RichTextEditorHandle>()
  const { container } = render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
    <RichTextEditor ref={handle} initialContent={{ type: 'doc', content: blocks } as never} variant="page" noteTools={{ scope: 'note', reading }} onCopyBlockLink={copy} />
  </MemoryRouter>)
  const saved = () => (handle.current!.getSnapshot().content_json as { content: Block[] }).content
  const editor = () => (container.querySelector('.ProseMirror') as unknown as { editor: Editor }).editor
  return { saved, order: () => saved().map(tell), editor }
}
const point = async () => fireEvent.pointerMove(await screen.findByText('A passage from a document is not shown here.'))
const menu = async () => { await point(); fireEvent.click(screen.getByRole('button', { name: 'Note actions' })) }
const entry = (name: string) => screen.getByRole('button', { name })

it('moves a quote step by step to either end of what is written', async () => {
  const { saved, order } = show([quote, words('One'), words('Two'), words()])
  await menu()
  expect(entry('Move up')).toBeDisabled()
  fireEvent.click(entry('Move down'))
  expect(order()).toEqual(['One', 'QUOTE', 'Two', ''])
  fireEvent.click(entry('Move down'))
  expect(order()).toEqual(['One', 'Two', 'QUOTE', ''])
  expect(entry('Move down')).toBeDisabled()
  fireEvent.click(entry('Move up'))
  expect(order()).toEqual(['One', 'QUOTE', 'Two', ''])
  expect(saved()[1]!.attrs).toEqual(quote.attrs)
})

it('removes a quote, and Undo brings it back', async () => {
  const { order, editor } = show([words('One'), quote, words('Two')])
  await menu()
  fireEvent.click(entry('Remove from note'))
  expect(order()).toEqual(['One', 'Two'])
  expect(screen.queryByRole('button', { name: 'Note actions' })).toBeNull()
  act(() => { editor().commands.undo() })
  expect(order()).toEqual(['One', 'QUOTE', 'Two'])
})

it('keeps a quote below the words of its list item, and removes it from there', async () => {
  const { order } = show([{ type: 'bulletList', content: [{ type: 'listItem', content: [words('Point'), quote] }] }, words('After')])
  await menu()
  expect(entry('Move up')).toBeDisabled()
  expect(entry('Move down')).toBeDisabled()
  fireEvent.click(entry('Remove from note'))
  expect(order()).toEqual(['Point', 'After'])
})

it('offers only the link while the Note is read', async () => {
  const copy = vi.fn()
  show([quote, words('One')], { reading: true, copy })
  await menu()
  expect(screen.queryByRole('button', { name: /Move|Remove/ })).toBeNull()
  fireEvent.click(screen.getAllByRole('button', { name: 'Copy block link' }).at(-1)!)
  expect(copy).toHaveBeenCalledWith('quote')
})

it('shows no handle beside a quote with nothing to offer', async () => {
  show([quote, words('One')], { reading: true })
  await point()
  expect(screen.queryByRole('button', { name: 'Note actions' })).toBeNull()
})

it('moves a list item between adjacent lists, preserving its address and descendants', async () => {
  const copy = vi.fn()
  const item = (blockId: string, label: string): Block => ({ type: 'listItem', attrs: { blockId }, content: [words(label)] })
  const branch = item('branch', 'Branch')
  branch.content!.push({ type: 'bulletList', content: [item('child', 'Child')] })
  const { saved, editor } = show([
    { type: 'bulletList', attrs: { blockId: 'bullet' }, content: [item('first', 'First'), branch] },
    { type: 'orderedList', attrs: { blockId: 'ordered' }, content: [item('other', 'Other')] },
  ], { copy })
  fireEvent.pointerMove(await screen.findByText('Branch'))
  fireEvent.click(entry('Note actions'))
  fireEvent.click(screen.getAllByRole('button', { name: 'Copy block link' }).at(-1)!)
  expect(copy).toHaveBeenCalledWith('branch')
  fireEvent.pointerMove(screen.getByText('Branch'))
  fireEvent.click(entry('Note actions'))
  fireEvent.click(entry('Move down'))
  expect(saved()[0]?.content?.map(block => block.attrs?.blockId)).toEqual(['first'])
  const [moved, other] = saved()[1]!.content!
  expect(moved?.attrs?.blockId).toBe('branch')
  expect(moved?.content?.[1]?.content?.[0]?.attrs?.blockId).toBe('child')
  expect(other?.attrs?.blockId).toBe('other')
  act(() => { editor().commands.undo() })
  expect(saved()[0]?.content?.map(block => block.attrs?.blockId)).toEqual(['first', 'branch'])
})
