import { useEffect, useLayoutEffect, useRef } from 'react'
import type { Editor } from '@tiptap/core'

// Only offsets live here. The map dies with the scoped editor.
type Place = { top: number; id?: string; inset: number; caret?: number; local?: number; size: number }
export type NotePositions = Map<string, Place>

export function useNotePosition(editor: Editor | null, places?: NotePositions, scope?: string, target?: string) {
  const explicit = useRef(target)
  explicit.current = target
  useLayoutEffect(() => {
    if (!scope || !editor || !places) return
    const pane = editor.view.dom.closest<HTMLElement>('[data-note-scroll-pane]')
    if (!pane) return
    return () => {
      if (editor.isDestroyed || !pane.clientHeight) return
      const { doc, selection: { $head } } = editor.state
      const block = $head.depth ? editor.view.nodeDOM($head.before(1)) : null
      const rect = block instanceof HTMLElement ? block.getBoundingClientRect() : undefined
      const bounds = pane.getBoundingClientRect()
      const visible = rect && rect.bottom > bounds.top && rect.top < bounds.bottom
      const caret = visible && $head.parent.inlineContent ? $head.pos : undefined
      places.delete(scope)
      if (places.size >= 50) places.delete(places.keys().next().value!)
      places.set(scope, {
        top: pane.scrollTop, size: doc.content.size,
        id: visible ? $head.node(1).attrs.blockId : undefined, inset: visible ? rect.top - bounds.top : 0,
        caret, local: caret !== undefined ? caret - $head.before(1) : undefined,
      })
    }
  }, [editor, places, scope])

  // Runs after the adapter installs the incoming document. A deep link wins.
  useEffect(() => {
    if (!editor || !scope || !places || explicit.current) return
    const pane = editor.view.dom.closest<HTMLElement>('[data-note-scroll-pane]')
    if (!pane) return
    const saved = places.get(scope)
    let top = saved?.top ?? 0
    let caret = saved?.size === editor.state.doc.content.size && !saved.id ? saved.caret : undefined
    if (saved?.id) editor.state.doc.forEach((node, pos) => {
      if (node.attrs.blockId !== saved.id) return
      const el = editor.view.nodeDOM(pos)
      if (el instanceof HTMLElement) top = pane.scrollTop + el.getBoundingClientRect().top - pane.getBoundingClientRect().top - saved.inset
      if (saved.local && saved.local < node.nodeSize) caret = pos + saved.local
    })
    if (caret !== undefined && editor.state.doc.resolve(caret).parent.inlineContent) {
      editor.commands.setTextSelection(caret)
      const active = document.activeElement
      if (editor.isEditable && (active === document.body || active?.matches('[role="tab"]'))) editor.view.focus()
    }
    pane.scrollTop = top
  }, [editor, places, scope])
}
