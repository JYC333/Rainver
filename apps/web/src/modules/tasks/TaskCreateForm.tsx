import { useMountedSession } from '../../hooks/useMountedSession'
import { useState, type FormEvent } from 'react'
import { ChevronRight, Sparkles } from 'lucide-react'
import { toast } from 'sonner'
import type { AgentOut, Board } from '../../types/api'
import { useAppTranslation } from '../../i18n'
import { cn, errMsg } from '../../lib/utils'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Label } from '../../components/ui/label'
import { Select } from '../../components/ui/select'
import { Textarea } from '../../components/ui/textarea'
import {
  DEFAULT_TASK_LIMITS,
  TASK_PRIORITY_OPTIONS,
  TASK_RISK_OPTIONS,
  TASK_TYPE_OPTIONS,
} from './taskFormOptions'

interface TaskCreateFormProps {
  boards: Board[]
  agents: AgentOut[]
  submitLabel: string
  busy?: boolean
  onSubmit: (body: Record<string, unknown>) => Promise<void>
  onCancel?: () => void
  /** A title is enough; the rest opens on request. */
  quick?: boolean
}

export default function TaskCreateForm({ boards, agents, submitLabel, busy = false, onSubmit, onCancel, quick = false }: TaskCreateFormProps) {
  const { t } = useAppTranslation()
  const [more, setMore] = useState(false)
  const inScope = useMountedSession()
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [taskType, setTaskType] = useState('general')
  const [priority, setPriority] = useState('normal')
  const [riskLevel, setRiskLevel] = useState('low')
  const [boardId, setBoardId] = useState('')
  const [agentId, setAgentId] = useState('')
  const [definitionOfDone, setDefinitionOfDone] = useState('')
  const [tags, setTags] = useState('')
  const [saving, setSaving] = useState(false)

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!title.trim()) {
      toast.error(t('board_ui.create.title_required'))
      return
    }
    setSaving(true)
    try {
      await onSubmit({
        title: title.trim(),
        description: description.trim() || null,
        task_type: taskType,
        priority,
        risk_level: riskLevel,
        board_id: boardId || null,
        assigned_agent_id: agentId || null,
        definition_of_done: definitionOfDone.trim() || null,
        tags: tags.split(',').map(tag => tag.trim()).filter(Boolean),
        // The server also applies these defaults for non-UI callers.
        ...DEFAULT_TASK_LIMITS,
      })
    } catch (error) {
      if (inScope()) toast.error(errMsg(error))
    } finally {
      if (inScope()) setSaving(false)
    }
  }

  const text = (key: string, options?: Record<string, unknown>) => t(`board_ui.create.${key}`, options)
  const optional = <span className="font-normal text-muted-foreground">{text('optional')}</span>
  const details = <>
      <div className="space-y-1.5">
        <Label htmlFor="task-create-description">{text('context')}</Label>
        <Textarea id="task-create-description" className="min-h-28" value={description} onChange={event => setDescription(event.target.value)} placeholder={text('context_hint')} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="task-create-done">{text('done')} {optional}</Label>
        <Textarea id="task-create-done" className="min-h-20" value={definitionOfDone} onChange={event => setDefinitionOfDone(event.target.value)} placeholder={text('done_hint')} />
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5"><Label>{text('type')}</Label><Select value={taskType} onChange={setTaskType} options={TASK_TYPE_OPTIONS} /></div>
        <div className="space-y-1.5"><Label>{text('priority')}</Label><Select value={priority} onChange={setPriority} options={TASK_PRIORITY_OPTIONS} /></div>
        <div className="space-y-1.5"><Label>{text('risk')}</Label><Select value={riskLevel} onChange={setRiskLevel} options={TASK_RISK_OPTIONS} /></div>
        {boards.length > 0 && (
          <div className="space-y-1.5"><Label>{text('board')}</Label><Select value={boardId} onChange={setBoardId} options={[{ value: '', label: text('no_board') }, ...boards.map(board => ({ value: board.id, label: board.name }))]} /></div>
        )}
        <div className="space-y-1.5 sm:col-span-2"><Label>{text('agent')} {optional}</Label><Select value={agentId} onChange={setAgentId} options={[{ value: '', label: text('agent_later') }, ...agents.map(agent => ({ value: agent.id, label: agent.name }))]} /></div>
      </div>

      <div className="space-y-1.5"><Label htmlFor="task-create-tags">{text('tags')} <span className="font-normal text-muted-foreground">{text('tags_optional')}</span></Label><Input id="task-create-tags" value={tags} onChange={event => setTags(event.target.value)} placeholder={text('tags_hint')} /></div>
      <p className="text-xs text-muted-foreground">{text('defaults', { runs: DEFAULT_TASK_LIMITS.max_runs, cost: DEFAULT_TASK_LIMITS.max_cost })}</p>
  </>

  return (
    <form className="space-y-5" onSubmit={submit}>
      {!quick && <div className="rounded-lg border border-primary/20 bg-primary/5 p-3 text-sm">
        <div className="flex items-start gap-2">
          <Sparkles className="mt-0.5 size-4 shrink-0 text-accent-foreground" />
          <p className="text-muted-foreground">{text('intro')}</p>
        </div>
      </div>}

      <div className="space-y-1.5">
        <Label htmlFor="task-create-title">{text('title')}</Label>
        <Input id="task-create-title" autoFocus value={title} onChange={event => setTitle(event.target.value)} placeholder={text('title_hint')} />
        {quick && <p className="text-xs text-muted-foreground">{text('records_only')}</p>}
      </div>
      {quick ? <>
        <button type="button" aria-expanded={more} onClick={() => setMore(value => !value)}
          className="flex min-h-8 items-center gap-1 text-sm text-muted-foreground hover:text-foreground max-md:min-h-[44px]">
          <ChevronRight className={cn('size-4', more && 'rotate-90')} aria-hidden />{text('more')}
        </button>
        {more && details}
      </> : details}

      <div className="flex justify-end gap-2 border-t border-border pt-4">{onCancel && <Button type="button" variant="ghost" onClick={onCancel} disabled={busy || saving}>{t('board_ui.cancel')}</Button>}<Button type="submit" disabled={busy || saving}>{(busy || saving) ? text('creating') : submitLabel}</Button></div>
    </form>
  )
}
