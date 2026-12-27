import { hasNoteTaskLink, noteAtomText } from '@rainver/reader-document'
import { Node, type Editor } from '@tiptap/core'
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { useContext, useEffect, useRef, useState } from 'react'
import { projectsApi } from '../../api/projects'
import { completedCommandData } from '../../api/operations'
import { tasksApi } from '../../api/tasks'
import { ApiRequestError } from '../../api/transport'
import { useAppTranslation } from '../../i18n'
import type { Task } from '../../types/api'
import { NoteBlockReferenceScope } from './NoteBlockReference'
import { sessionEpoch } from '../../lib/sessionResidue'
import { subscribeNotePreviewForeground } from './notePreviewForeground'

const taskKey = /^[a-z0-9_-]{1,36}$/i

/** One request per visible account, Space and object, even in duplicate node views. */
function sharedReads<T>() {
  const entries = new Map<string, { request: Promise<T>; expires: number }>()
  return {
    get(key: string, load: () => Promise<T>) {
      const now = Date.now()
      for (const [entryKey, entry] of entries) if (entry.expires <= now) entries.delete(entryKey)
      const existing = entries.get(key)
      if (existing) return existing.request
      const request = load()
      const entry = { request, expires: Infinity }
      entries.set(key, entry)
      void request.then(() => { entry.expires = Date.now() + 12_000 }, () => {
        if (entries.get(key) === entry) entries.delete(key)
      })
      return request
    },
    invalidate(key: string) { entries.delete(key) },
  }
}

const taskReads = sharedReads<Task>()
const projectReads = sharedReads<Awaited<ReturnType<typeof projectsApi.get>>>()
const readKey = (space: string, id: string) => JSON.stringify([sessionEpoch(), space, id])

function LinkedTask({ node, editor }: NodeViewProps) {
  const { t } = useAppTranslation()
  const { taskId, spaceId } = node.attrs
  const scope = useContext(NoteBlockReferenceScope)
  const isCurrent = scope?.isCurrent
  const [task, setTask] = useState<Task | null>()
  const [projectWritable, setProjectWritable] = useState(false)
  const [busy, setBusy] = useState(false)
  const [denied, setDenied] = useState(false)
  const [failed, setFailed] = useState(false)
  const refresh = useRef<() => void>(() => undefined)
  const valid = taskKey.test(taskId) && taskKey.test(spaceId)
  useEffect(() => {
    setTask(undefined)
    setDenied(false)
    setProjectWritable(false)
    setFailed(false)
    if (!valid) return
    let disposed = false
    let generation = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = () => {
      clearTimeout(timer)
      const reading = ++generation
      const current = () => !disposed && reading === generation && (!isCurrent || isCurrent())
      if (!current() || !navigator.onLine || document.visibilityState === 'hidden') {
        setTask(null)
        return
      }
      void taskReads.get(readKey(spaceId, taskId), () => tasksApi.get(taskId, { spaceId }))
        .then(async value => {
          if (!current()) return
          const full = value.access_level === 'full' && !value.deleted_at
          setTask(full ? value : null)
          if (!full) return
          if (!value.project_id) { setProjectWritable(true); return }
          const projectId = value.project_id
          const project = await projectReads.get(readKey(spaceId, projectId), () => projectsApi.get(projectId, { spaceId })).catch(() => null)
          if (current()) setProjectWritable(project?.status === 'active' && project.current_user_can_write === true)
        })
        .catch(() => { if (current()) setTask(null) })
      timer = setTimeout(read, 15000)
    }
    refresh.current = read
    read()
    const stop = subscribeNotePreviewForeground(read)
    window.addEventListener('online', read)
    window.addEventListener('offline', read)
    document.addEventListener('visibilitychange', read)
    return () => {
      disposed = true
      refresh.current = () => undefined
      clearTimeout(timer)
      stop()
      window.removeEventListener('online', read)
      window.removeEventListener('offline', read)
      document.removeEventListener('visibilitychange', read)
    }
  }, [taskId, spaceId, valid, isCurrent])

  async function complete() {
    if (!editor.isEditable || !task || busy || denied || !projectWritable || !navigator.onLine) return
    setBusy(true)
    setFailed(false)
    try {
      completedCommandData(await tasksApi.setStatus(task.id, { status: 'done' }, crypto.randomUUID(), { spaceId }))
      taskReads.invalidate(readKey(spaceId, taskId))
      refresh.current()
    } catch (error) {
      if (error instanceof ApiRequestError && [403, 404].includes(error.status)) setDenied(true)
      else setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  const label = t(!valid || task === null ? 'knowledge_ui.note_input.task_unavailable' : 'knowledge_ui.note_input.task_loading')
  return <NodeViewWrapper as="span" data-note-linked-task="" contentEditable={false}>
    <label className="inline-flex min-h-8 items-center gap-2">
      <input type="checkbox" className="accent-primary" checked={task?.status === 'done'}
        disabled={!editor.isEditable || !task || denied || !projectWritable || busy || task.status === 'done' || task.status === 'cancelled' || !navigator.onLine}
        onChange={() => void complete()} />
      <span>{task?.title ?? label}</span>
    </label>
    {task && (denied || !projectWritable) && <small role="status" className="ms-2 text-muted-foreground">{t('knowledge_ui.note_input.task_denied')}</small>}
    {failed && <small role="status" className="ms-2 text-destructive">{t('knowledge_ui.note_input.task_failed')}</small>}
  </NodeViewWrapper>
}

export const NoteTaskLink = Node.create({
  name: 'noteTaskLink',
  atom: true,
  inline: true,
  group: 'inline',
  addAttributes() {
    return {
      taskId: { default: null, rendered: false, parseHTML: el => el.dataset.noteTaskId ?? null },
      spaceId: { default: null, rendered: false, parseHTML: el => el.dataset.noteTaskSpace ?? null },
    }
  },
  parseHTML() { return [{ tag: 'span[data-note-task-id][data-note-task-space]' }] },
  renderHTML({ node }) {
    const { taskId, spaceId } = node.attrs
    return ['span', { 'data-note-task-id': taskId, 'data-note-task-space': spaceId }, 'Task ' + taskId]
  },
  renderText({ node }) { return 'Task ' + node.attrs.taskId },
  addNodeView() { return ReactNodeViewRenderer(LinkedTask, { as: 'span' }) },
})

export function selectedNoteTask(editor: Editor) {
  const { $from } = editor.state.selection
  for (let depth = $from.depth; depth >= 1; depth -= 1) {
    const node = $from.node(depth)
    if (node.type.name !== 'taskItem') continue
    const paragraph = node.firstChild
    if (!paragraph || hasNoteTaskLink(node.toJSON())) return
    return { id: node.attrs.blockId as string | null, title: noteTaskText(paragraph),
      dueOn: node.attrs.dueOn as string | null, checked: node.attrs.checked === true }
  }
}

export function noteTaskText(paragraph: import('@tiptap/pm/model').Node) {
  const parts: string[] = []
  paragraph.forEach(node => {
    const text = node.type.name === 'hardBreak' ? '\n'
      : node.type.name === 'inlineMath' ? '$' + node.attrs.latex + '$'
      : node.text ?? noteAtomText(node.toJSON()) ?? (node.attrs.noteId ? '/spaces/' + node.attrs.spaceId + '/knowledge/notes/' + node.attrs.noteId : '')
    const href = node.marks.find(mark => mark.type.name === 'link')?.attrs.href
    parts.push(href && href !== text ? text + ' (' + href + ')' : text)
  })
  return parts.join('').trim()
}
