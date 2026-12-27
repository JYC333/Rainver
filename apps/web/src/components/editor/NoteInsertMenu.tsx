import { NOTE_QUERY_NODE } from '@rainver/protocol'
import { NoteBlockReferenceScope } from './NoteBlockReference'
import { NoteBlockReferenceDialog } from './InsertNoteBlockReference'
import { defaultNoteQuery } from './NoteQuery'
import type { Editor, JSONContent } from '@tiptap/core'
import { post } from '../../api/transport'
import { useContext, useRef, useState } from 'react'
import { CalendarDays, CheckSquare, ChevronDown, Sigma, Smile, Table2, Bookmark, Info, Image, Paperclip } from 'lucide-react'
import { NoteContentFields, needsContentFields, newNoteContent, richChoices, type RichChoice } from './NoteContentTools'
import { Selection } from '@tiptap/pm/state'
import { CodeXml, CornerDownLeft, FileSearch, Heading2, Lightbulb, List, ListOrdered, Minus, PanelsTopLeft, Quote, Search, Users } from 'lucide-react'
import { Button } from '../ui/button'
import { useAppTranslation } from '../../i18n'

const blockChoices = ['heading', 'bullet', 'ordered', 'quote', 'code', 'divider', 'query'] as const
const templates = {
  concept: ['what', 'why', 'how', 'how_much'],
  research: ['question', 'evidence', 'findings', 'next_steps'],
  meeting: ['agenda', 'discussion', 'decisions', 'actions'],
} as const
const icons = {
  heading: Heading2, bullet: List, ordered: ListOrdered, quote: Quote, code: CodeXml, divider: Minus,
  todo: CheckSquare, table: Table2, callout: Info, details: ChevronDown, formula: Sigma, inline_formula: Sigma,
  date: CalendarDays, emoji: Smile, bookmark: Bookmark,
  image: Image, attachment: Paperclip,
  query: Search, embed: PanelsTopLeft, concept: Lightbulb, research: FileSearch, meeting: Users,
}

export function noteSlashQuery(editor: Editor) {
  const { $from, empty } = editor.state.selection
  if (!empty || $from.depth !== 1 || $from.parent.type.name !== 'paragraph') return null
  const match = /^[\/／、]([^\/／、\s]*)$/u.exec($from.parent.textContent)
  if (!match || $from.parentOffset !== match[0].length) return null
  return { from: $from.before(), to: $from.after(), trigger: match[0][0], query: match[1] }
}

export function NoteInsertMenu({ editor, slash, onClose, onUpload }: {
  editor: Editor
  slash: ReturnType<typeof noteSlashQuery>
  onClose: () => void
  onUpload: (files: File[], image: boolean) => void
}) {
  const { t } = useAppTranslation()
  const [fields, setFields] = useState<RichChoice | null>(null)
  const [embedding, setEmbedding] = useState(false)
  const scope = useContext(NoteBlockReferenceScope)
  const picker = useRef<HTMLInputElement>(null)
  const image = useRef(false)
  const heading = (text?: string): JSONContent => ({
    type: 'heading', attrs: { level: 2 }, ...(text ? { content: [{ type: 'text', text }] } : {}),
  })
  const paragraph = { type: 'paragraph' }
  const blocks: Record<typeof blockChoices[number], JSONContent> = {
    heading: heading(),
    bullet: { type: 'bulletList', content: [{ type: 'listItem', content: [paragraph] }] },
    ordered: { type: 'orderedList', content: [{ type: 'listItem', content: [paragraph] }] },
    quote: { type: 'blockquote', content: [paragraph] },
    code: { type: 'codeBlock' },
    divider: { type: 'horizontalRule' },
    query: { type: NOTE_QUERY_NODE, attrs: defaultNoteQuery },
  }
  const choices = [
    ...blockChoices.map(key => ({ key, content: [blocks[key]] })),
    ...(['image', 'attachment'] as const).map(key => ({ key, content: [] as JSONContent[] })),
    ...(scope ? [{ key: 'embed' as const, content: [] as JSONContent[] }] : []),
    ...richChoices.map(key => ({ key, content: [] as JSONContent[] })),
    ...(Object.keys(templates) as (keyof typeof templates)[]).map(key => ({
      key,
      content: templates[key].flatMap(section => [heading(t(`knowledge_ui.note_input.section.${section}`)), paragraph]),
    })),
  ]
  const groups = [
    { id: 'basic', keys: ['heading', 'quote', 'code', 'divider', 'table'] },
    { id: 'lists', keys: ['bullet', 'ordered', 'todo'] },
    { id: 'media', keys: ['image', 'attachment', 'bookmark'] },
    { id: 'other', keys: ['callout', 'details', 'formula', 'inline_formula', 'date', 'emoji', 'query', 'embed', ...Object.keys(templates)] },
  ]
  const shortcuts: Record<string, string> = {
    heading: '## ', quote: '> ', code: '```', divider: '---', bullet: '- ', ordered: '1. ', todo: '[ ] ',
    formula: '$$x$$', inline_formula: '$x$', date: '@YYYY-MM-DD ',
  }
  const grouped = groups.map(group => ({ ...group, choices: group.keys.flatMap(key => {
    const choice = choices.find(candidate => candidate.key === key)
    if (!choice) return []
    const label = t(`knowledge_ui.note_input.${choice.key}`)
    return !slash || [key, label].some(value => value.toLowerCase().includes(slash.query.toLowerCase()))
      ? [{ ...choice, label }] : []
  }) })).filter(group => group.choices.length)

  function insert(content: JSONContent[]) {
    const { selection } = editor.state
    const current = slash && noteSlashQuery(editor)
    if (slash && (current?.from !== slash.from || current.trigger !== slash.trigger || current.query !== slash.query || current.to !== slash.to)) {
      onClose()
      return
    }
    if (content.every(node => node.type === 'text' || node.type === 'inlineMath' || node.type === 'noteDate')) {
      const range = current ? { from: current.from + 1, to: current.to - 1 } : { from: selection.from, to: selection.to }
      editor.chain().focus().insertContentAt(range, content).run()
      onClose()
      return
    }
    const { $to } = selection
    const emptyParagraph = selection.empty && $to.depth === 1 && $to.parent.type.name === 'paragraph' && !$to.parent.content.size
    const from = current?.from ?? (emptyParagraph ? $to.before() : $to.depth ? $to.after(1) : $to.pos)
    const to = current?.to ?? (emptyParagraph ? $to.after() : from)
    const needsTrailingParagraph = content[0]?.type === 'horizontalRule' || content[0]?.type === NOTE_QUERY_NODE
    const nodes = needsTrailingParagraph ? [...content, paragraph] : content
    editor.chain().focus().insertContentAt({ from, to }, nodes, { updateSelection: false })
      .command(({ tr }) => {
        // Search from the first editable block, or from the first template field.
        const start = tr.doc.nodeAt(from)
        const position = from + (nodes.length > 2 || needsTrailingParagraph ? start?.nodeSize ?? 0 : 0)
        tr.setSelection(Selection.near(tr.doc.resolve(position), 1))
        return true
      }).scrollIntoView().run()
    onClose()
    if (content[0]?.type === 'noteBookmark' && scope?.isCurrent() && scope.online !== false && navigator.onLine) {
      const node = editor.state.doc.nodeAt(from)
      const anchor = node?.attrs.blockId
      const href = content[0].attrs?.href
      if (!anchor) return
      void post<{ title: string | null; description: string | null }>('/knowledge/notes/bookmark-preview', { href }, { spaceId: scope.spaceId })
        .then(preview => {
          if (!scope.isCurrent() || editor.isDestroyed || !editor.isEditable) return
          const { tr, doc } = editor.state
          doc.descendants((candidate, pos) => {
            if (candidate.type.name !== 'noteBookmark' || candidate.attrs.blockId !== anchor || candidate.attrs.href !== href) return
            tr.setNodeAttribute(pos, 'title', preview.title).setNodeAttribute(pos, 'description', preview.description)
          })
          if (tr.docChanged) editor.view.dispatch(tr)
        }).catch(() => undefined)
    }
  }

  if (embedding) return <NoteBlockReferenceDialog editor={editor} open setOpen={open => { if (!open) onClose() }} prepare={() => {
    const current = slash && noteSlashQuery(editor)
    if (current) editor.commands.deleteRange({ from: current.from + 1, to: current.to - 1 })
  }} />
  if (fields) return <NoteContentFields choice={fields} onCancel={() => setFields(null)}
    onInsert={value => insert(newNoteContent(fields, value))} />

  return <ul aria-label={t('knowledge_ui.note_input.insert')} data-note-insert-options
    className="reading-touch m-0 w-full list-none p-0">
    <li hidden><input ref={picker} type="file" multiple onChange={event => {
      const files = Array.from(event.target.files ?? [])
      if (!files.length) return
      const current = slash && noteSlashQuery(editor)
      if (current?.from === slash?.from && current?.to === slash?.to && current) {
        editor.commands.deleteRange({ from: current.from + 1, to: current.to - 1 })
      }
      onUpload(files, image.current)
      onClose()
    }} /></li>
    {grouped.map(({ id, choices }, groupIndex) => <li key={id} className={groupIndex ? 'mt-1 border-t border-border pt-1' : undefined}>
      <p className="px-3 py-1 text-xs text-muted-foreground">{t(`knowledge_ui.note_input.insert_group_${id}`)}</p>
      <ul className="m-0 list-none p-0">{choices.map(({ key, label, content }, index) => {
        const Icon = icons[key]
        return <li key={key}>
        <Button type="button" variant="ghost" data-default={slash && groupIndex === 0 && index === 0 ? '' : undefined}
          className="w-full justify-start gap-3 px-3 text-left font-normal text-popover-foreground focus-visible:bg-accent focus-visible:outline-none"
          onMouseDown={event => event.preventDefault()} onClick={() => {
            const rich = richChoices.find(choice => choice === key)
            if (key === 'image' || key === 'attachment') {
              image.current = key === 'image'
              if (picker.current) {
                picker.current.accept = image.current ? 'image/*' : ''
                picker.current.value = ''
                picker.current.click()
              }
            } else if (key === 'embed') setEmbedding(true)
            else if (!rich) insert(content)
            else if (needsContentFields(rich)) setFields(rich)
            else insert(newNoteContent(rich))
          }}>
          <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{label}</span>
          {shortcuts[key] && <kbd aria-hidden className="ml-auto shrink-0 font-mono text-xs text-muted-foreground">{shortcuts[key]}</kbd>}
          {slash && !shortcuts[key] && <CornerDownLeft aria-hidden className="ml-auto size-3.5 shrink-0 text-muted-foreground" />}
        </Button>
      </li>
      })}</ul>
    </li>)}
    {!grouped.length && <li className="px-3 py-2 text-sm text-muted-foreground">{t('knowledge_ui.note_input.empty')}</li>}
  </ul>
}
