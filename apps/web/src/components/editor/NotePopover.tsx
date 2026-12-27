import { useLayoutEffect, useRef, type ReactNode } from 'react'
import type { Editor } from '@tiptap/core'

// Stay in the editor's focus/keyboard subtree. Position against the scrolling
// pane rather than the viewport so panel resizing and sticky tools are respected.
export function NotePopover({ editor, children, above = false, wide = false, table = false }: {
  editor: Editor; children: ReactNode; above?: boolean; wide?: boolean; table?: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const menu = ref.current
    const parent = menu?.offsetParent
    const pane = menu?.closest('[data-note-scroll-pane]')
    if (!pane || !menu || !parent) return
    function place() {
      if (!pane || !menu || !parent || editor.isDestroyed) return
      const selection = editor.state.selection
      const target = table && editor.view.domAtPos(selection.from).node
      const tableElement = target && (target instanceof Element ? target : target.parentElement)?.closest('table')
      let anchor = tableElement ? tableElement.getBoundingClientRect() : editor.view.coordsAtPos(selection.head)
      const frame = parent.getBoundingClientRect()
      const bounds = pane.getBoundingClientRect()
      const bar = parent.querySelector('[data-note-tools]')?.getBoundingClientRect()
      const below = window.matchMedia('(max-width: 767px)').matches
      const top = bar && !below ? Math.max(bounds.top, bar.bottom) : bounds.top
      const bottom = bar && below ? Math.min(bounds.bottom, bar.top) : bounds.bottom
      if (!above && (anchor.top < top || anchor.bottom > bottom)) {
        const y = below ? bottom : top
        anchor = { top: y, bottom: y, left: frame.left, right: frame.left }
      }
      const up = anchor.top - top - 8
      const down = bottom - anchor.bottom - 8
      menu.style.maxHeight = Math.max(up, down, 64) + 'px'
      const flip = above ? up >= menu.offsetHeight || up > down : down < menu.offsetHeight && up > down
      const y = flip ? anchor.top - 8 - menu.offsetHeight : anchor.bottom + 8
      menu.style.visibility = (tableElement ? y < top || y + menu.offsetHeight > bottom : up < -24 || down < -24) ? 'hidden' : ''
      menu.style.top = (tableElement ? y : Math.max(top, y)) - frame.top + 'px'
      menu.style.left = Math.max(0, Math.min(frame.width - menu.offsetWidth, anchor.left - frame.left)) + 'px'
    }
    const observer = new ResizeObserver(place)
    observer.observe(menu)
    observer.observe(pane)
    pane.addEventListener('scroll', place)
    editor.on('transaction', place)
    place()
    return () => {
      observer.disconnect()
      pane.removeEventListener('scroll', place)
      editor.off('transaction', place)
    }
  }, [editor, above, table])
  return <div ref={ref} data-caret-menu="" className={`absolute z-30 flex ${wide ? 'w-max' : 'w-80'} max-w-full flex-wrap items-center gap-1 overflow-auto rounded-lg border border-border bg-popover p-2 text-popover-foreground shadow-lg`}>
    {children}
  </div>
}
