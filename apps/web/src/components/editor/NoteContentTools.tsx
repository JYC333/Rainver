import type { Editor, JSONContent } from '@tiptap/core'
import { useContext, useState, type ContextType } from 'react'
import { useAppTranslation } from '../../i18n'
import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog'
import { DatePicker } from '../ui/date-picker'
import { Input } from '../ui/input'
import { Select } from '../ui/select'
import { safeHttpUrl } from '../../lib/safeHttpUrl'
import { NoteBlockReferenceScope } from './NoteBlockReference'
import { NoteImageTools } from './NoteMedia'
import { NoteTaskLink, noteTaskText, selectedNoteTask } from './NoteTaskLink'
import { completedCommandData } from '../../api/operations'
import { cutText } from '@rainver/reader-document'
import { tasksApi } from '../../api/tasks'
import { ApiRequestError, currentAccountHandle } from '../../api/transport'
import { sessionEpoch } from '../../lib/sessionResidue'
import { calloutTones } from './noteContentExtensions'

export const richChoices = ['todo', 'table', 'callout', 'details', 'formula', 'inline_formula', 'date', 'emoji', 'bookmark'] as const
export type RichChoice = typeof richChoices[number]
const choicesWithFields = new Set<RichChoice>(['callout', 'formula', 'inline_formula', 'date', 'emoji', 'bookmark'])
const emojis = ['👍', '✅', '❗', '💡', '📌', '📅', '📚', '📝', '🔖', '⭐', '🎉', '❤️', '🙂', '🤔', '🚀', '⚠️']
const p = { type: 'paragraph' }

export function needsContentFields(choice: RichChoice) {
  return choicesWithFields.has(choice)
}

export function newNoteContent(choice: RichChoice, value = ''): JSONContent[] {
  switch (choice) {
    case 'todo': return [{ type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: false }, content: [p] }] }]
    case 'table': return [{ type: 'table', content: ['tableHeader', 'tableCell', 'tableCell'].map(type =>
      ({ type: 'tableRow', content: Array.from({ length: 3 }, () => ({ type, content: [p] })) })) }]
    case 'callout': return [{ type: 'noteCallout', attrs: { tone: value || 'info' }, content: [p] }]
    case 'details': return [{ type: 'details', attrs: { open: true }, content: [
      { type: 'detailsSummary' }, { type: 'detailsContent', content: [p] },
    ] }]
    case 'formula': return [{ type: 'blockMath', attrs: { latex: value } }, p]
    case 'inline_formula': return [{ type: 'inlineMath', attrs: { latex: value } }]
    case 'date': return [{ type: 'noteDate', attrs: { date: value } }]
    case 'emoji': return [{ type: 'text', text: value }]
    case 'bookmark': return [{ type: 'noteBookmark', attrs: { href: value } }, p]
  }
}

export function NoteContentFields({ choice, initialValue, onCancel, onInsert }: {
  choice: RichChoice; initialValue?: string; onCancel: () => void; onInsert: (value: string) => void
}) {
  const { t } = useAppTranslation()
  const [value, setValue] = useState(initialValue ?? (choice === 'callout' ? 'info' : ''))
  const label = t(`knowledge_ui.note_input.${choice}`)
  const valid = choice === 'bookmark' ? Boolean(safeHttpUrl(value)) : Boolean(value.trim())
  return <Dialog open onOpenChange={open => { if (!open) onCancel() }}>
    <DialogContent>
      <DialogHeader><DialogTitle>{label}</DialogTitle></DialogHeader>
      <form className="grid gap-3" onSubmit={event => { event.preventDefault(); if (valid) onInsert(value.trim()) }}>
        {choice === 'callout'
          ? <Select ariaLabel={label} value={value} onChange={setValue}
              options={calloutTones.map(option => ({ value: option, label: t(`knowledge_ui.note_input.tone_${option}`) }))} />
          : choice === 'emoji'
            ? <div className="grid grid-cols-4 gap-2">
              {emojis.map(emoji => <Button key={emoji} type="button" variant="ghost" onClick={() => onInsert(emoji)}>{emoji}</Button>)}
            </div>
            : choice === 'date' ? <DatePicker ariaLabel={label} value={value} onChange={setValue} />
            : <Input aria-label={label} type={choice === 'bookmark' ? 'url' : 'text'}
                maxLength={choice === 'bookmark' ? 2048 : 4000} value={value} onChange={event => setValue(event.target.value)} />}
        {choice !== 'emoji' && <DialogFooter>
          <Button type="submit" disabled={!valid}>{t(initialValue === undefined ? 'knowledge_ui.note_input.insert' : 'knowledge_ui.note_input.save_formula')}</Button>
        </DialogFooter>}
      </form>
    </DialogContent>
  </Dialog>
}

type Conversion = {
  key: string
  request: Parameters<typeof tasksApi.create>[0]
  task?: Pick<Awaited<ReturnType<typeof tasksApi.create>>, 'task_id' | 'space_id'>
  done?: boolean
  busy: boolean
}

export type NoteTaskConversions = Map<string, Conversion>

type ReferenceScope = ContextType<typeof NoteBlockReferenceScope>

function readConversion(key: string): Conversion | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? 'null') as Conversion | null
    if (saved && typeof saved.key === 'string' && typeof saved.request?.title === 'string') return { ...saved, busy: false }
  } catch { /* The editor can still retain the attempt in memory. */ }
}

function storeConversion(key: string, attempt?: Conversion) {
  try {
    if (attempt) sessionStorage.setItem(key, JSON.stringify(attempt))
    else sessionStorage.removeItem(key)
  } catch { /* The editor can still retain the attempt in memory. */ }
}

export function NoteContentToolbar({ editor, conversions, currentScope }: {
  editor: Editor; conversions: NoteTaskConversions; currentScope: () => ReferenceScope
}) {
  const { t } = useAppTranslation()
  const scope = useContext(NoteBlockReferenceScope)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<{ identity: string; message: 'task_failed' | 'task_completion_failed' | 'task_text_too_long' }>()
  const [confirm, setConfirm] = useState<string>()
  const selected = selectedNoteTask(editor)
  const destination = scope?.projectId ? scope.spaceId : scope?.personalSpaceId
  const identity = 'rainver:note-task:' + JSON.stringify([currentAccountHandle(), scope?.spaceId, scope?.hostNoteId, selected?.id, destination, scope?.projectId ?? null])
  const savedAttempt = selected?.id && destination ? conversions.get(identity) ?? readConversion(identity) : undefined
  const label = (key: string) => t(`knowledge_ui.note_input.${key}`)
  // A modal that loses its target must require a fresh audience confirmation.
  if (confirm !== undefined && confirm !== identity) setConfirm(undefined)
  if (editor.isActive('image')) return <NoteImageTools editor={editor} />
  if (editor.isActive('table')) {
    const actions = {
      row_add: () => editor.chain().focus().addRowAfter().run(),
      row_remove: () => editor.chain().focus().deleteRow().run(),
      column_add: () => editor.chain().focus().addColumnAfter().run(),
      column_remove: () => editor.chain().focus().deleteColumn().run(),
      header: () => editor.chain().focus().toggleHeaderRow().run(),
      merge: () => editor.chain().focus().mergeOrSplit().run(),
      table_remove: () => editor.chain().focus().deleteTable().run(),
    }
    return <div role="group" aria-label={label('table')} className="reading-touch flex shrink-0 flex-nowrap gap-1">
      {Object.entries(actions).map(([key, action]) => <Button key={key} size="sm" variant="ghost" onMouseDown={event => event.preventDefault()} onClick={action}>{label(key)}</Button>)}
    </div>
  }
  async function convert() {
    if (!scope?.isCurrent() || !scope.hostNoteId || !selected?.id || !destination || !navigator.onLine) return
    const { id, title, dueOn, checked } = selected
    const epoch = sessionEpoch()
    let attempt = conversions.get(identity) ?? savedAttempt
    if (attempt?.busy) return
    setConfirm(undefined)
    if (!attempt) {
      if (!title || title.length > 20_000) { setFailure({ identity, message: 'task_text_too_long' }); return }
      attempt = {
        key: crypto.randomUUID(), busy: false,
        request: { title: cutText(title, 512), ...(title.length > 512 ? { description: title } : {}),
          ...(scope.projectId ? { project_id: scope.projectId } : {}), ...(dueOn ? { due_at: dueOn } : {}) },
      }
    }
    conversions.set(identity, attempt)
    attempt.busy = true
    storeConversion(identity, attempt)
    setBusy(true)
    setFailure(undefined)
    let markingDone = false
    try {
      // Until receipt, retry the exact request. Once created, only apply the
      // remaining effects, even if the to-do's text or date changed.
      if (!attempt.task) {
        const { task_id, space_id } = await tasksApi.create(attempt.request, { spaceId: destination }, 'note-task-create-' + attempt.key)
        if (epoch !== sessionEpoch()) return
        attempt.task = { task_id, space_id }
        storeConversion(identity, attempt)
      }
      const task = attempt.task
      if (checked && !attempt.done) {
        markingDone = true
        completedCommandData(await tasksApi.setStatus(task.task_id, { status: 'done' }, 'note-task-done-' + attempt.key, { spaceId: task.space_id }))
        if (epoch !== sessionEpoch()) return
        attempt.done = true
        storeConversion(identity, attempt)
        markingDone = false
      }
      if (!scope.isCurrent() || editor.isDestroyed || !editor.isEditable ||
          currentScope()?.projectId !== scope.projectId || currentScope()?.hostNoteId !== scope.hostNoteId) return
      const { tr, schema, doc } = editor.state
      doc.descendants((node, pos) => {
        const first = node.firstChild
        if (node.type.name !== 'taskItem' || node.attrs.blockId !== id || !first || noteTaskText(first) !== title ||
            node.attrs.dueOn !== dueOn || node.attrs.checked !== checked) return
        const link = schema.nodes[NoteTaskLink.name].create({ taskId: task.task_id, spaceId: task.space_id })
        tr.setNodeAttribute(pos, 'checked', false).setNodeAttribute(pos, 'dueOn', null)
          .replaceWith(pos + 2, pos + first.nodeSize, link)
        return false
      })
      if (!tr.docChanged) throw new Error('The to-do changed while creating the task')
      editor.view.dispatch(tr)
      editor.view.focus()
      conversions.delete(identity)
      storeConversion(identity)
    } catch (error) {
      // A known input rejection created nothing. A correction gets a new
      // operation, while transport failures still replay the original.
      if (epoch !== sessionEpoch()) return
      if (!attempt.task && error instanceof ApiRequestError && error.status === 422) {
        conversions.delete(identity)
        storeConversion(identity)
      }
      setFailure({ identity, message: markingDone ? 'task_completion_failed' : 'task_failed' })
    } finally {
      attempt.busy = false
      setBusy(false)
    }
  }

  if (selected) {
    const offline = scope?.online === false || !navigator.onLine
    const action = label(savedAttempt?.task ? 'resume_task' : 'convert_task')
    return <div className="reading-touch flex shrink-0 flex-nowrap items-center gap-2 text-sm text-muted-foreground">
      <DatePicker ariaLabel={label('due_on')} placeholder={label('due_on')} portal value={selected.dueOn ?? ''}
        onChange={date => editor.commands.updateAttributes('taskItem', { dueOn: date || null })} />
      {selected.dueOn && <Button size="sm" variant="ghost" onClick={() => editor.commands.updateAttributes('taskItem', { dueOn: null })}>
        {label('clear_date')}
      </Button>}
      {scope && <Button size="sm" variant="ghost" disabled={busy || offline || (!selected.title && !savedAttempt) || !selected.id}
        onClick={() => setConfirm(identity)}>{action}</Button>}
      {confirm === identity && <Dialog open onOpenChange={open => { if (!open) setConfirm(undefined) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{action}</DialogTitle>
            <DialogDescription>{label(savedAttempt?.task ? 'task_resume_audience'
              : scope?.projectId ? 'task_project_audience' : 'task_personal_audience')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirm(undefined)}>{t('knowledge_ui.entry_dialog.cancel')}</Button>
            <Button onClick={() => void convert()} disabled={!destination}>{action}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>}
      {offline && <small>{label('task_offline')}</small>}
      {failure?.identity === identity && <small role="status" className="text-destructive">{label(failure.message)}</small>}
    </div>
  }
  return null
}
