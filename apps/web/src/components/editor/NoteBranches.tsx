import { GapCursor } from '@tiptap/pm/gapcursor'
import { isNoteListItem } from '@rainver/reader-document'
import { Extension, type Editor } from '@tiptap/core'
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { useEffect, useLayoutEffect, useRef, useState, type DragEvent as ReactDragEvent } from 'react'
import { ChevronRight, GripVertical } from 'lucide-react'
import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'
import { Button } from '../ui/button'
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '../ui/popover'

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
            const node = tr.doc.nodeAt(mapped.pos)
            if (!mapped.deleted && node && (isNoteListItem(node.type.name) || tr.doc.resolve(mapped.pos).depth === 0)) return mapped.pos
          }
          const { from, to } = tr.selection
          const folded: number[] = []
          for (const old of next.folded) {
            const pos = remap(old)
            if (pos === undefined) continue
            const item = tr.doc.nodeAt(pos)!
            const inside = from > pos && from < pos + item.nodeSize
            if (!isNoteListItem(item.type.name) ? !inside : to <= pos + 1 + (item.firstChild?.nodeSize ?? 0) || from >= pos + item.nodeSize) folded.push(pos)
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
            out.push(Decoration.node(pos, pos + item.nodeSize, { class: isNoteListItem(item.type.name) ? 'note-folded' : 'note-folded-block' }))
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

/** A document's quote, a block of another Note or a query. None of its words are the Note's, so it is moved and removed as a whole. */
const EMBEDDED = 'div.react-renderer'

export function BranchTools({ editor, scope, target, copy, outline }: {
  editor: Editor; scope: string; target?: string; copy?: (id: string, pinned?: boolean) => void; outline?: boolean
}) {
  const { t } = useAppTranslation()
  const [row, setRow] = useState<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  const [steps, setSteps] = useState<readonly number[]>([])
  const [coords, setCoords] = useState({ top: 0, left: 0 })
  const grip = useRef<HTMLButtonElement>(null), opened = useRef<Pick<Element, 'getBoundingClientRect'>>(null)
  useEffect(() => {
    editor.view.dispatch(editor.state.tr.setMeta(key, initial))
    setRow(null)
    setOpen(false)
  }, [editor, scope, target])
  useEffect(() => {
    const dom = editor.view.dom
    const host = dom.closest<HTMLElement>('.rich-text-page')
    if (!host) return
    const pane = dom.closest<HTMLElement>('[data-note-scroll-pane]') ?? host
    function track(event: PointerEvent) {
      if (open || editor.view.dragging || !host || !(event.target instanceof Element)) return
      if (event.target.closest('[data-branch-handle]')) return
      if (row && event.type === 'pointermove') {
        const rect = row.getBoundingClientRect()
        if (event.clientY >= rect.top && event.clientY <= rect.top + 28 && event.clientX >= rect.left - 42 && event.clientX < rect.left) return
      }
      // The outermost: a block of another Note may show some of these itself.
      let embedded: HTMLElement | null = null
      for (let at = event.target.closest<HTMLElement>(EMBEDDED); at && dom.contains(at); at = at.parentElement!.closest<HTMLElement>(EMBEDDED)) embedded = at
      if (embedded) return setRow(embedded)
      const item = event.target.closest<HTMLElement>('li') ?? event.target.closest<HTMLElement>(outline ? '.tiptap > *' : '.tiptap > :is(p,h1,h2,h3,blockquote,pre)')
      setRow(item && dom.contains(item) && !item.closest('[contenteditable=false]') ? item : null)
    }
    function clear() { if (!open && !editor.view.dragging) setRow(null) }
    // A finger leaves the page after every tap. The handle stays for its next one.
    function leave(event: PointerEvent) { if (event.pointerType !== 'touch') clear() }
    // The handle is dragged along the gutter, which is not the editor's: that means the place beside it. Below the text
    // means before the empty paragraph a Note ends with.
    function beside(event: DragEvent) {
      if (!editor.view.dragging || !event.isTrusted || (event.target !== dom && dom.contains(event.target as globalThis.Node))) return
      event.preventDefault()
      event.stopPropagation()
      const { left, right, top } = dom.getBoundingClientRect(), { type, dataTransfer, ctrlKey, altKey, clientX, clientY } = event
      const { bottom } = (editor.state.doc.lastChild!.content.size ? dom : dom.lastElementChild!).getBoundingClientRect()
      dom.dispatchEvent(new DragEvent(type, { dataTransfer, ctrlKey, altKey, cancelable: true,
        clientX: Math.min(Math.max(clientX, left + 1), right - 1), clientY: Math.min(Math.max(clientY, top + 1), bottom - 1) }))
    }
    host.addEventListener('pointermove', track)
    host.addEventListener('pointerdown', track)
    host.addEventListener('pointerleave', leave)
    pane.addEventListener('dragover', beside, true)
    pane.addEventListener('drop', beside, true)
    editor.on('update', clear)
    return () => {
      host.removeEventListener('pointermove', track)
      host.removeEventListener('pointerdown', track)
      host.removeEventListener('pointerleave', leave)
      pane.removeEventListener('dragover', beside, true)
      pane.removeEventListener('drop', beside, true)
      editor.off('update', clear)
    }
  }, [editor, open, row, outline])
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
  }, [row, editor.state.doc])
  const state = key.getState(editor.state) ?? initial
  const embedded = Boolean(row?.matches(EMBEDDED))
  const listItem = Boolean(row?.matches('li'))
  const outlineBlock = Boolean(outline && row?.parentElement === editor.view.dom)
  const canFold = outlineBlock && !row?.matches('hr, figure[data-note-image], [data-type=block-math], [data-note-bookmark], [data-note-attachment], .react-renderer')
  const movable = (embedded || listItem) && editor.isEditable
  /** The position before the block of the row; an embedded one has no start inside. Only for what a person does: a render can
      fall into the middle of an update of the editor, when its document is ahead of the page. */
  const before = () => {
    if (!listItem) {
      let position: number | undefined
      editor.state.doc.forEach((_node, pos) => { if (editor.view.nodeDOM(pos) === row) position = pos })
      return position ?? editor.view.posAtDOM(row!, 0) - (embedded ? 0 : 1)
    }
    let position: number | undefined
    editor.state.doc.descendants((node, pos) => {
      if (position === undefined && isNoteListItem(node.type.name) && editor.view.nodeDOM(pos) === row) position = pos
    })
    return position ?? editor.view.posAtDOM(row!, 0) - 1
  }
  /** A touch move can pass a sibling or continue across adjacent lists that accept the same item type. */
  function next(pos: number, step: number) {
    const $pos = editor.state.doc.resolve(pos), { parent } = $pos, index = $pos.index()
    const node = parent.maybeChild(index)
    if (!node) return
    const other = parent.maybeChild(index + step), place = step < 0 ? index - 1 : index + 2
    const end = place === parent.childCount && other?.type.name === 'paragraph' && !other.content.size
    if (other && !end && parent.canReplaceWith(place, place, node.type)) {
      return { from: pos, to: pos + node.nodeSize, target: step < 0 ? pos - other.nodeSize : pos + node.nodeSize + other.nodeSize }
    }
    if (other || !isNoteListItem(node.type.name) || !$pos.depth) return
    const outerDepth = $pos.depth - 1
    const outer = $pos.node(outerDepth), listIndex = $pos.index(outerDepth)
    const listStart = $pos.before()
    const adjacent = outer.maybeChild(listIndex + step)
    if (!adjacent || !['bulletList', 'orderedList', 'taskList'].includes(adjacent.type.name)) return
    const at = step < 0 ? adjacent.childCount : 0
    if (!adjacent.canReplaceWith(at, at, node.type)) return
    const entireList = parent.childCount === 1
    if (entireList && !outer.canReplace(listIndex, listIndex + 1)) return
    const adjacentStart = step < 0 ? listStart - adjacent.nodeSize : listStart + parent.nodeSize
    return {
      from: entireList ? listStart : pos,
      to: entireList ? listStart + parent.nodeSize : pos + node.nodeSize,
      target: adjacentStart + 1 + (step < 0 ? adjacent.content.size : 0),
    }
  }
  /** Selects the block, which frames it, and looks where it can go. */
  function hold(pos: number, tr = editor.state.tr) {
    editor.view.dispatch(tr.setSelection(NodeSelection.create(tr.doc, pos)))
    setSteps([-1, 1].filter(step => next(pos, step) !== undefined))
  }
  function toggle(open: boolean) {
    if (open) {
      // The menu stays where it opens and the block moves alone, so that the next step is under the same finger.
      const rect = grip.current!.getBoundingClientRect()
      opened.current = { getBoundingClientRect: () => rect }
      if (movable && embedded) hold(before())
      else if (movable) setSteps([-1, 1].filter(step => next(before(), step) !== undefined))
    }
    setOpen(open)
  }
  function move(step: number) {
    if (!row?.isConnected) return
    const pos = before(), move = next(pos, step)
    if (!move) return
    const { tr } = editor.state, node = tr.doc.nodeAt(pos)!
    tr.delete(move.from, move.to)
    const target = tr.mapping.map(move.target)
    hold(target, tr.insert(target, node).scrollIntoView())
    const moved = editor.view.nodeDOM(target)
    setRow(moved instanceof HTMLElement ? moved : null)
  }
  function remove() {
    if (!row?.isConnected) return
    const { tr } = editor.state, pos = before()
    setOpen(false)
    setRow(null)
    editor.view.dispatch(tr.deleteRange(pos, pos + tr.doc.nodeAt(pos)!.nodeSize))
    editor.view.focus()
  }
  // The editor's own dragging, from outside of it: it draws the line, takes the drop and moves the block, or copies it with Ctrl.
  function drag({ dataTransfer }: ReactDragEvent) {
    const { view } = editor
    hold(before())
    const { dom, text, slice } = view.serializeForClipboard(view.state.selection.content())
    dataTransfer.setData('text/html', dom.innerHTML)
    dataTransfer.setData('text/plain', text)
    dataTransfer.effectAllowed = 'copyMove'
    dataTransfer.setDragImage(row!, 0, 0)
    view.dragging = { slice, move: true }
  }
  function change(action: 'fold' | 'zoom' | 'copy' | 'copy_pinned') {
    if (!row?.isConnected) return
    const pos = before()
    const item = editor.state.doc.nodeAt(pos)
    setOpen(false)
    if (action === 'copy' || action === 'copy_pinned') {
      const start = editor.state.doc.resolve(pos)
      const id = (listItem ? item : start.depth ? start.node(1) : item)?.attrs.blockId
      if (id) { if (action === 'copy') copy?.(id); else copy?.(id, true) }
      return
    }
    if (!item || (!isNoteListItem(item.type.name) && !outlineBlock)) return
    const folded = state.folded.filter(n => n !== pos)
    if (action === 'fold' && folded.length === state.folded.length) folded.push(pos)
    const tr = editor.state.tr
    if (outlineBlock && item.type.name === 'table') {
      // Table editing replaces NodeSelection with CellSelection. Set a caret
      // outside the table so that normalizing it cannot reopen the branch.
      const after = tr.doc.resolve(pos + item.nodeSize)
      tr.setSelection(Selection.findFrom(after, 1, true) ??
        Selection.findFrom(tr.doc.resolve(pos), -1, true) ?? new GapCursor(after))
    } else {
      tr.setSelection(outlineBlock ? NodeSelection.create(tr.doc, pos) : TextSelection.create(tr.doc, pos + 2))
    }
    editor.view.dispatch(tr.setMeta(key, { folded, zoom: action === 'zoom' ? pos : state.zoom }))
    setRow(null)
    if (editor.isEditable) editor.view.focus()
  }
  const folded = row?.matches('.note-folded, .note-folded-block')
  return <>
    {state.zoom !== undefined && <Button size="sm" variant="secondary" className="sticky top-12 z-10 self-start"
      onClick={() => editor.view.dispatch(editor.state.tr.setMeta(key, initial))}>{t('knowledge_ui.desk.reset')}</Button>}
    {row?.isConnected && (movable || copy || canFold || listItem) && <div data-branch-handle="" className="absolute z-10 flex -translate-x-full pr-[6px]" style={coords}>
      <Popover open={open} onOpenChange={toggle}>
        <PopoverAnchor virtualRef={opened} />
        <PopoverTrigger asChild>
          <Button ref={grip} size="icon" variant="ghost" className={cn('h-7 w-5 bg-background text-muted-foreground', movable && 'cursor-grab')}
            draggable={movable} onDragStart={drag} onDragEnd={() => { editor.view.dom.dispatchEvent(new Event('dragend')); setRow(null) }}
            aria-label={t('knowledge_ui.desk.actions')}>{folded ? <ChevronRight /> : <GripVertical />}</Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="reading-touch flex w-fit flex-col items-start" onCloseAutoFocus={e => e.preventDefault()}>
          {(canFold || row.querySelector(':scope > ul,:scope > ol, :scope > div > ul, :scope > div > ol')) && <Button size="sm" variant="ghost" onClick={() => change('fold')}>
            {t(folded ? 'knowledge_ui.desk.expand' : 'knowledge_ui.desk.fold')}</Button>}
          {row.matches('li') && <Button size="sm" variant="ghost" onClick={() => change('zoom')}>{t('knowledge_ui.desk.focus')}</Button>}
          {movable && ([['move_up', -1], ['move_down', 1]] as const).map(([label, step]) => <Button key={label} size="sm" variant="ghost"
            disabled={!steps.includes(step)} onClick={() => move(step)}>{t(`knowledge_ui.desk.${label}`)}</Button>)}
          {copy && <Button size="sm" variant="ghost" onClick={() => change('copy')}>{t('knowledge_ui.block_link.copy')}</Button>}
          {copy && <Button size="sm" variant="ghost" onClick={() => change('copy_pinned')}>{t('knowledge_ui.block_reference.copy_pinned')}</Button>}
          {movable && <Button size="sm" variant="ghost" onClick={remove}>{t('knowledge_ui.desk.remove')}</Button>}
        </PopoverContent>
      </Popover>
    </div>}
  </>
}
