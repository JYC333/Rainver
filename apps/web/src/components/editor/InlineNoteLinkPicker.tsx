import { useEffect, useState } from 'react'
import type { Editor } from '@tiptap/core'
import { useAppTranslation } from '../../i18n'
import { Button } from '../ui/button'
import type { InlineBlockLoad, InlineNoteBlock, InlineNoteLink, InlineNoteLinkSearch } from './types'

export function inlineNoteLinkQuery(editor: Editor) {
  if (editor.view.composing || !editor.state.selection.empty) return null
  const { $from } = editor.state.selection
  if (!$from.parent.isTextblock || $from.parent.type.spec.code) return null
  const before = $from.parent.textBetween(0, $from.parentOffset, '\n', '\uFFFC')
  const mention = before.lastIndexOf('@')
  const block = before.lastIndexOf('((')
  const start = Math.max(
    mention > 0 && !/[\s(（]/u.test(before[mention - 1]) ? -1 : mention,
    block > 0 && /\w/u.test(before[block - 1]) ? -1 : block,
    before.lastIndexOf('[['),
  )
  if (start < 0) return null
  const trigger = before[start] === '@' ? '@' : before.slice(start, start + 2)
  const query = before.slice(start + trigger.length)
  if (query.length > 80 || /[\r\n\uFFFC]/u.test(query)
    || (trigger === '[[' && query.includes(']]')) || (trigger === '((' && query.includes('))'))) return null
  const from = $from.pos - query.length - trigger.length
  if (editor.state.doc.rangeHasMark(from, $from.pos, editor.schema.marks.link)) return null
  return { trigger, query, from, to: $from.pos }
}

interface PickerProps {
  query: string
  blocksOnly: boolean
  search: InlineNoteLinkSearch
  loadBlocks: InlineBlockLoad
  onSelect: (note: InlineNoteLink, block?: InlineNoteBlock) => void
  onChooseSource: () => void
  onDismiss: () => void
}

export function InlineNoteLinkPicker({ query, blocksOnly, search, loadBlocks, onSelect, onChooseSource, onDismiss }: PickerProps) {
  const { t } = useAppTranslation()
  const [source, setSource] = useState<InlineNoteLink | null>(null)
  const [items, setItems] = useState<(InlineNoteLink | InlineNoteBlock)[] | null>(null)
  const [cycle, setCycle] = useState(0)
  const [pinned, setPinned] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const reload = () => setCycle(value => value + 1)
    const timer = setInterval(reload, 15_000)
    window.addEventListener('focus', reload)
    return () => { clearInterval(timer); window.removeEventListener('focus', reload) }
  }, [])
  useEffect(() => {
    const request = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const results = source ? await loadBlocks(source.id, request.signal, source.spaceId) : await search(query, blocksOnly, request.signal)
        if (!request.signal.aborted) {
          setItems(results)
          setFailed(false)
        }
      } catch {
        if (!request.signal.aborted) { setItems(null); setFailed(true) }
      }
    }, source ? 0 : 200)
    return () => {
      request.abort()
      clearTimeout(timer)
    }
  }, [query, blocksOnly, search, source, loadBlocks, cycle])

  const status = failed ? 'failed' : !items ? 'searching'
    : source ? (items.length ? 'choose_block' : 'no_blocks')
      : items.length ? (blocksOnly ? 'choose_source' : 'choose') : 'empty'
  return (
    <div className="min-w-0 basis-full space-y-1 border-t border-border bg-background pt-2">
      <div className="flex items-center justify-between gap-2">
        <span role="status" className="min-w-0 text-xs text-muted-foreground">
          {t(`knowledge_ui.inline_link.${status}`, { title: items?.length ? source?.label : undefined })}
          {source && <> · {t('knowledge_ui.inline_link.edit_source_search')}</>}
        </span>
        {(source?.spaceId || items?.some(item => 'spaceId' in item && item.spaceId)) &&
          <Button size="sm" variant="outline" aria-pressed={pinned} onMouseDown={event => event.preventDefault()}
            onClick={() => setPinned(!pinned)}>{t(pinned ? 'knowledge_ui.workbench.pinnedVersion' : 'knowledge_ui.workbench.liveVersion')}</Button>}
        <Button size="sm" variant="ghost" onClick={onDismiss}>{t('knowledge_ui.inline_link.close')}</Button>
      </div>
      {items?.length ? (
        <ul data-inline-note-results className="max-h-40 overflow-y-auto">
          {items.map(item => (
            <li className="flex min-w-0 items-center" key={'sourceBlockId' in item ? item.sourceBlockId : item.id}>
              <Button
                size="sm"
                variant="ghost"
                className="min-h-9 min-w-0 flex-1 justify-start focus-visible:bg-accent focus-visible:text-accent-foreground"
                onMouseDown={event => event.preventDefault()}
                onClick={() => {
                  if ('sourceBlockId' in item) {
                    if (source) onSelect(source.spaceId ? { ...source, pinned } : source, item)
                  } else if (blocksOnly) {
                    setItems(null)
                    setSource(item)
                    onChooseSource()
                  } else onSelect(item.spaceId ? { ...item, pinned } : item)
                }}
              >
                <span className="truncate">{item.label}</span>
              </Button>
              {!blocksOnly && !('sourceBlockId' in item) && <Button size="sm" variant="ghost"
                onMouseDown={event => event.preventDefault()} onClick={() => { setItems(null); setSource(item); onChooseSource() }}>
                {t('knowledge_ui.note_input.choose_blocks')}
              </Button>}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
