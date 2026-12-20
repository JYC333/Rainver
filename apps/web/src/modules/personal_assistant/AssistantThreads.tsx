import { useAssistantDock } from './AssistantDock'
import { usePrivateDirectory } from './PrivateDirectory'
import { useSpaceLabels } from '../agent_work/spaceLabels'
import { ProjectFilter } from '../agent_work/ProjectFilter'
import { useEffect, useState, type ComponentProps } from 'react'
import { createPortal } from 'react-dom'
import { Plus } from 'lucide-react'
import type { PersonalAssistantThread } from '@rainver/protocol'
import { personalAssistantApi } from '../../api/personalAssistant'
import { useSpace } from '../../contexts/SpaceContext'
import { Button } from '../../components/ui/button'
import { Select } from '../../components/ui/select'
import { useAppTranslation } from '../../i18n'
import { PersonalAssistant } from './PersonalAssistant'

type Props = ComponentProps<typeof PersonalAssistant>

export default function AssistantThreads(props: Props) {
  const { userId } = useSpace()
  return <AccountThreads key={userId} {...props} storageKey={`rainver:private-thread:${userId}`} />
}

function AccountThreads({ storageKey, ...props }: Props & { storageKey: string }) {
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabels()
  const { userId } = useSpace()
  const { requested } = useAssistantDock()
  const { data, failed, denied, refresh } = usePrivateDirectory(Boolean(props.host))
  const [visited, setVisited] = useState<string[]>([''])
  const [selected, setSelected] = useState('')
  const [listedHost, setListedHost] = useState<HTMLDivElement>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(false)
  const [editing, setEditing] = useState(false)
  const [request, setRequest] = useState<{ key: string; source?: string }>()
  const host = props.host
  const items = data ? [...(data.created ?? []), ...data.items] : []

  function choose(id: string) {
    setVisited(ids => ids.includes(id) ? ids : [...ids, id])
    setSelected(id)
    setEditing(false)
    try { localStorage.setItem(storageKey, id) } catch { /* optional */ }
  }

  useEffect(() => {
    if (!host) { setListedHost(undefined); return }
    if (listedHost === host || !data) return
    let saved = ''
    try { saved = localStorage.getItem(storageKey) ?? '' } catch { /* optional */ }
    const destination = requested.current
    requested.current = null
    if (destination?.userId === userId) saved = destination.sessionId
    choose(data.items.some(item => item.session_id === saved) ? saved : '')
    setListedHost(host)
  }, [host, listedHost, data, storageKey, requested, userId])

  async function create(source?: string) {
    const current = request ?? { key: crypto.randomUUID(), source }
    setPending(true)
    setRequest(current)
    setError(false)
    try {
      const item = await personalAssistantApi.createThread(current.key, current.source)
      setRequest(undefined)
      refresh(item)
      choose(item.session_id)
    } catch { setError(true) }
    finally { setPending(false) }
  }

  const active = host ? listedHost === host ? selected : undefined : ''
  const visible = active && !data ? undefined : active
  const thread = active ? data?.items.find(item => item.session_id === active) : data?.primary
  const awaitingPlacement = data?.created?.some(item => item.session_id === active)
  const project = thread?.project
  const placement = project ? [project.name, spaceLabel(project.space_id)].filter(Boolean).join(' · ')
    : awaitingPlacement ? t('personal_assistant.loading')
    : active && !thread ? t('personal_assistant.directory_unavailable')
    : t('personal_assistant.unlinked')
  const parent = items.find(item => item.session_id === thread?.source_id)
  const label = (row: PersonalAssistantThread) => t('personal_assistant.private_thread', { number: items.length - items.indexOf(row) })
  async function link(id: string | null) {
    if (!thread || pending) return
    setPending(true)
    setError(false)
    try {
      await personalAssistantApi.link(thread.session_id, id)
      setEditing(false)
      refresh()
    } catch { setError(true) }
    finally { setPending(false) }
  }

  return <>
    {host && createPortal(<div className="reading-touch flex max-h-[35%] shrink-0 flex-wrap items-center gap-2 overflow-y-auto px-3 pt-2">
      {!data ? <span role="status" className="text-sm">{t(failed ? 'personal_assistant.directory_unavailable' : 'personal_assistant.loading')}</span> : <>
        <Select size="sm" className="min-w-0 flex-1" value={active || 'primary'} disabled={pending}
          ariaLabel={t('personal_assistant.choose_thread')} onChange={id => choose(id === 'primary' ? '' : id)}
          options={[{ value: 'primary', label: [t('personal_assistant.primary_thread'), data.primary?.project?.name, data.primary?.busy && t('personal_assistant.working')].filter(Boolean).join(' · ') },
            ...items.map(item => ({ value: item.session_id, label: [label(item), item.project?.name, item.busy && t('personal_assistant.working')].filter(Boolean).join(' · ') }))]} />
        <Button size="sm" variant="outline" disabled={pending || !!request} onClick={() => void create()}>
          <Plus className="size-4" />{t('personal_assistant.new_thread')}
        </Button>
        <div className="flex w-full flex-wrap items-center gap-1 text-xs">
          <span className="min-w-0 break-words text-foreground">{placement}</span>
          {thread && <>
            <Button size="sm" variant="ghost" disabled={pending} onClick={() => setEditing(!editing)}>{t('personal_assistant.organize')}</Button>
            <Button size="sm" variant="ghost" disabled={pending || !!request} onClick={() => void create(thread.session_id)}>{t('personal_assistant.separate')}</Button>
            {thread.source_id && (parent || data.primary?.session_id === thread.source_id) &&
              <Button size="sm" variant="outline" disabled={pending} onClick={() => choose(parent?.session_id ?? '')}>
                {t('personal_assistant.source')} · {parent ? label(parent) : t('personal_assistant.primary_thread')}
              </Button>}
          </>}
        </div>
        {editing && thread && !pending && <div className="w-full space-y-1 text-xs">
          <p>{t('personal_assistant.private_help')}</p>
          <ProjectFilter placement value={project ? { id: project.id, spaceId: project.space_id, name: project.name, archived: false, access: 'read' } : null}
            onChange={choice => void link(choice?.id ?? null)} />
        </div>}
      </>}
      {(failed || error) && <Button size="sm" variant="ghost" disabled={pending} onClick={() => {
        if (request) void create()
        else { setError(false); refresh() }
      }}>{t('personal_assistant.threads_failed')}</Button>}
    </div>, host)}
    {!(host && denied) && visited.map(id => {
      if (id && data && !items.some(item => item.session_id === id)) return null
      return <PersonalAssistant key={id} {...props} sessionId={id || undefined}
        open={props.open && visible === id} inactive={id !== visible} />
    })}
  </>
}
