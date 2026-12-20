import { Extension, type Editor } from '@tiptap/core'
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { useEffect, useLayoutEffect, useState } from 'react'
import { ChevronRight, GripVertical } from 'lucide-react'
import { useAppTranslation } from '../../i18n'
import { Button } from '../ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'

type Branches = { folded: number[]; zoom?: number }
const initial: Branches = { folded: [] }
const key = new PluginKey<Branches>('noteBranches')

// Decorations never become saved content. Reveal hidden items when a keyboard
// selection enters them. Remap the parent positions through ordinary edits.
export const NoteBranches = Extension.create({
  name: 'noteBranches',
  addProseMirrorPlugins() {
    return [new Plugin<Branches>({
      key,
      state: {
        init: () => initial,
        apply(tr, previous) {
          const next: Branches = tr.getMeta(key) ?? previous
          if (!next.folded.length && next.zoom === undefined) return initial
          const remap = (pos: number) => {
            const mapped = tr.mapping.mapResult(pos)
            if (!mapped.deleted && tr.doc.nodeAt(mapped.pos)?.type.name === 'listItem') return mapped.pos
          }
          const { from, to } = tr.selection
          const folded: number[] = []
          for (const old of next.folded) {
            const pos = remap(old)
            if (pos === undefined) continue
            const item = tr.doc.nodeAt(pos)!
            if (to <= pos + 1 + item.firstChild!.nodeSize || from >= pos + item.nodeSize) folded.push(pos)
          }
          const zoom = next.zoom !== undefined ? remap(next.zoom) : undefined
          return { folded, zoom: zoom !== undefined && from > zoom && to < zoom + tr.doc.nodeAt(zoom)!.nodeSize ? zoom : undefined }
        },
      },
      props: {
        decorations(state) {
          const { folded, zoom } = key.getState(state) ?? initial
          if (!folded.length && zoom === undefined) return null
          const out: Decoration[] = []
          for (const pos of folded) {
            const item = state.doc.nodeAt(pos)!
            out.push(Decoration.node(pos, pos + item.nodeSize, { class: 'note-folded' }))
          }
          if (zoom !== undefined) {
            const parent = state.doc.resolve(zoom)
            for (let depth = 0; depth <= parent.depth; depth++) {
              parent.node(depth).forEach((child, offset, index) => {
                if (index === parent.index(depth)) return
                const pos = parent.start(depth) + offset
                out.push(Decoration.node(pos, pos + child.nodeSize, { class: 'note-branch-hidden' }))
              })
            }
          }
          return DecorationSet.create(state.doc, out)
        },
      },
    })]
  },
})

export function BranchTools({ editor, scope, target, copy }: {
  editor: Editor; scope: string; target?: string; copy?: (id: string) => void
}) {
  const { t } = useAppTranslation()
  const [row, setRow] = useState<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  const [coords, setCoords] = useState({ top: 0, left: 0 })
  useEffect(() => {
    editor.view.dispatch(editor.state.tr.setMeta(key, initial))
    setRow(null)
    setOpen(false)
  }, [editor, scope, target])
  useEffect(() => {
    const dom = editor.view.dom
    const host = dom.closest<HTMLElement>('.rich-text-page')
    if (!host) return
    function track(event: PointerEvent) {
      if (open || !host || !(event.target instanceof Element)) return
      if (event.target.closest('[data-branch-handle]')) return
      if (row && event.type === 'pointermove') {
        const rect = row.getBoundingClientRect()
        if (event.clientY >= rect.top && event.clientY <= rect.top + 28 && event.clientX >= rect.left - 42 && event.clientX < rect.left) return
      }
      const item = event.target.closest<HTMLElement>('li') ?? event.target.closest<HTMLElement>('.tiptap > :is(p,h1,h2,h3,blockquote,pre)')
      setRow(item && dom.contains(item) && !item.closest('[contenteditable=false]') ? item : null)
    }
    function clear() { if (!open) setRow(null) }
    host.addEventListener('pointermove', track)
    host.addEventListener('pointerdown', track)
    host.addEventListener('pointerleave', clear)
    editor.on('update', clear)
    return () => {
      host.removeEventListener('pointermove', track)
      host.removeEventListener('pointerdown', track)
      host.removeEventListener('pointerleave', clear)
      editor.off('update', clear)
    }
  }, [editor, open, row])
  useLayoutEffect(() => {
    if (!row) return
    const host = row.closest('.rich-text-page')
    if (!host) return
    const place = () => {
      const rect = row.getBoundingClientRect()
      const frame = host.getBoundingClientRect()
      // Anchor the right edge in the gutter. Keep list markers clear as well.
      setCoords({ top: rect.top - frame.top, left: rect.left - frame.left - (row.matches('li') ? 16 : 0) })
    }
    const observer = new ResizeObserver(place)
    observer.observe(host)
    place()
    return () => observer.disconnect()
  }, [row])
  const state = key.getState(editor.state) ?? initial
  function change(action: 'fold' | 'zoom' | 'copy') {
    if (!row?.isConnected) return
    const pos = editor.view.posAtDOM(row, 0) - 1
    const item = editor.state.doc.nodeAt(pos)
    setOpen(false)
    if (action === 'copy') {
      const start = editor.state.doc.resolve(pos)
      const id = (start.depth ? start.node(1) : item)?.attrs.blockId
      if (id) copy?.(id)
      return
    }
    if (item?.type.name !== 'listItem') return
    const folded = state.folded.filter(n => n !== pos)
    if (action === 'fold' && folded.length === state.folded.length) folded.push(pos)
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos + 2))
      .setMeta(key, { folded, zoom: action === 'zoom' ? pos : state.zoom }))
    setRow(null)
    if (editor.isEditable) editor.view.focus()
  }
  const folded = row?.classList.contains('note-folded')
  return <>
    {state.zoom !== undefined && <Button size="sm" variant="secondary" className="sticky top-12 z-10 self-start"
      onClick={() => editor.view.dispatch(editor.state.tr.setMeta(key, initial))}>{t('knowledge_ui.desk.reset')}</Button>}
    {row?.isConnected && <div data-branch-handle="" className="absolute z-10 flex -translate-x-full pr-[6px]" style={coords}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button size="icon" variant="ghost" className="h-7 w-5 bg-background text-muted-foreground"
            aria-label={t('knowledge_ui.desk.actions')}>{folded ? <ChevronRight /> : <GripVertical />}</Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="flex w-fit flex-col items-start" onCloseAutoFocus={e => e.preventDefault()}>
          {row.querySelector(':scope > ul,:scope > ol') && <Button size="sm" variant="ghost" onClick={() => change('fold')}>
            {t(folded ? 'knowledge_ui.desk.expand' : 'knowledge_ui.desk.fold')}</Button>}
          {row.matches('li') && <Button size="sm" variant="ghost" onClick={() => change('zoom')}>{t('knowledge_ui.desk.focus')}</Button>}
          {copy && <Button size="sm" variant="ghost" onClick={() => change('copy')}>{t('knowledge_ui.block_link.copy')}</Button>}
        </PopoverContent>
      </Popover>
    </div>}
  </>
}
