import { NOTE_QUERY_NODE } from '@rainver/protocol'
import { defaultNoteQuery } from './NoteQuery'
import type { Editor, JSONContent } from '@tiptap/core'
import { Selection } from '@tiptap/pm/state'
import { Button } from '../ui/button'
import { useAppTranslation } from '../../i18n'

const blockChoices = ['heading', 'bullet', 'ordered', 'quote', 'code', 'divider', 'query'] as const
const templates = {
  concept: ['what', 'why', 'how', 'how_much'],
  research: ['question', 'evidence', 'findings', 'next_steps'],
  meeting: ['agenda', 'discussion', 'decisions', 'actions'],
} as const

export function noteSlashQuery(editor: Editor) {
  const { $from, empty } = editor.state.selection
  if (!empty || $from.depth !== 1 || $from.parent.type.name !== 'paragraph') return null
  const match = /^[\/／、]([^\/／、\s]*)$/u.exec($from.parent.textContent)
  if (!match || $from.parentOffset !== match[0].length) return null
  return { from: $from.before(), to: $from.after(), trigger: match[0][0], query: match[1] }
}

export function NoteInsertMenu({ editor, slash, onClose }: {
  editor: Editor
  slash: ReturnType<typeof noteSlashQuery>
  onClose: () => void
}) {
  const { t } = useAppTranslation()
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
    ...Object.entries(templates).map(([key, sections]) => ({
      key,
      content: sections.flatMap(section => [heading(t(`knowledge_ui.note_input.section.${section}`)), paragraph]),
    })),
  ].map(choice => ({ ...choice, label: t(`knowledge_ui.note_input.${choice.key}`) }))
    .filter(({ key, label }) => !slash || [key, label].some(value => value.toLowerCase().includes(slash.query.toLowerCase())))

  function insert(content: JSONContent[]) {
    const { selection } = editor.state
    const current = slash && noteSlashQuery(editor)
    if (slash && (current?.from !== slash.from || current.trigger !== slash.trigger || current.query !== slash.query || current.to !== slash.to)) {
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
  }

  return <div aria-label={t('knowledge_ui.note_input.insert')} role="group" data-note-insert-options
    className="flex max-h-52 w-full flex-wrap gap-1 overflow-auto border-t border-border pt-2">
    {choices.map(({ key, label, content }) => <Button key={key} type="button" variant="outline" size="sm"
      className="min-h-9" onMouseDown={event => event.preventDefault()} onClick={() => insert(content)}>{label}</Button>)}
    {!choices.length && <p className="px-2 py-1 text-sm text-muted-foreground">{t('knowledge_ui.note_input.empty')}</p>}
  </div>
}
