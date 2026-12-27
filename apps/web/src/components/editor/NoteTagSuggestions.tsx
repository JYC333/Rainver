import { useEffect, useState } from 'react'
import type { Editor } from '@tiptap/core'
import { Button } from '../ui/button'
import { useAppTranslation } from '../../i18n'

export function noteTagQuery(editor: Editor) {
  const { $from, empty } = editor.state.selection
  if (!empty || !$from.parent.isTextblock || editor.isActive('code') || editor.isActive('codeBlock') || editor.isActive('link')) return null
  const before = $from.parent.textBetween(0, $from.parentOffset, '', '\ufffc')
  const match = /(?:^|[^\p{Script=Latin}\p{N}_/#])#([\p{L}\p{N}_/-]{0,100})$/u.exec(before)
  if (!match) return null
  return { from: $from.pos - match[1]!.length - 1, to: $from.pos, query: match[1]! }
}
export type TagSearch = (query: string, signal: AbortSignal) => Promise<string[]>
export function NoteTagSuggestions({ editor, query, search, close }: {
  editor: Editor; query: NonNullable<ReturnType<typeof noteTagQuery>>; search: TagSearch; close: () => void
}) {
  const [items, setItems] = useState<string[]>([])
  const { t } = useAppTranslation()
  useEffect(() => {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void search(query.query, controller.signal).then(matches => {
        if (!controller.signal.aborted) setItems(matches.slice(0, 8))
      }, () => {})
    }, 120)
    return () => { clearTimeout(timer); controller.abort() }
  }, [query.query, search])
  return items.length ? <div data-note-tag-suggestions role="group" aria-label={t('knowledge_ui.metadata.tags')}
    className="flex max-w-64 flex-wrap gap-1 rounded-lg border border-border bg-popover p-1 shadow">
    {items.map(tag => <Button size="sm" key={tag} variant="ghost" onMouseDown={event => event.preventDefault()} onClick={() => {
      const current = noteTagQuery(editor)
      if (!current || current.from !== query.from || current.query !== query.query) return
      editor.chain().focus().insertContentAt({ from: current.from, to: current.to }, { type: 'text', text: '#' + tag + ' ' }).run()
      close()
    }}>#{tag}</Button>)}
  </div> : null
}
