import type { PersonalAssistantThread } from '@rainver/protocol'
import { useEffect, useRef, useState } from 'react'
import { isAccountSwitch } from '../../api/transport'
import { isConversationAccessRefusal } from '../../lib/conversationPageCache'
import { useAssistantDock } from './AssistantDock'
import { useNavigate } from 'react-router-dom'
import { personalAssistantApi } from '../../api/personalAssistant'
import { useSpace } from '../../contexts/SpaceContext'
import { Button } from '../../components/ui/button'
import { useAppTranslation } from '../../i18n'
import { StatusIndicator } from '../conversation/ConversationStatus'
import { conversationFacts } from '../agent_work/conversationFacts'

type Directory = Awaited<ReturnType<typeof personalAssistantApi.threads>> & {
  created?: PersonalAssistantThread[]
}

export function usePrivateDirectory(enabled: boolean) {
  const [revision, setRevision] = useState(0)
  const current = useRef<AbortController | null>(null)
  const { userId } = useSpace()
  const [owner, setOwner] = useState<string>()
  const [denied, setDenied] = useState(false)
  const [data, setData] = useState<Directory>()
  const [failed, setFailed] = useState(false)

  function refresh(created?: PersonalAssistantThread) {
    // A poll started before creation cannot supersede the receipt. The next
    // read replaces the whole directory, including any provisional entry.
    current.current?.abort()
    if (created) setData(previous => {
      if (!previous || previous.items.some(item => item.session_id === created.session_id)) return previous
      // The receipt identifies the chat but cannot establish its current placement.
      return { ...previous, created: [created, ...(previous.created ?? [])] }
    })
    setRevision(n => n + 1)
  }

  useEffect(() => {
    if (!enabled) { setData(undefined); setFailed(false); return }
    const controller = new AbortController()
    current.current = controller
    let timer: ReturnType<typeof setTimeout>
    async function read() {
      try {
        const result = await personalAssistantApi.threads(controller.signal)
        if (controller.signal.aborted) return
        setOwner(userId)
        setDenied(false)
        setFailed(false)
        setData(result)
      } catch (error) {
        if (controller.signal.aborted) return
        setOwner(userId)
        setData(undefined)
        setFailed(true)
        if (isAccountSwitch(error) || isConversationAccessRefusal(error)) setDenied(true)
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(read, 5000)
      }
    }
    void read()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [enabled, revision, userId])
  return { refresh, data: owner === userId ? data : undefined, failed: owner === userId && failed, denied }
}

export function ProjectPrivateChats({ projectId }: { projectId: string }) {
  const { userId } = useSpace()
  const { t } = useAppTranslation()
  const navigate = useNavigate()
  const { requested } = useAssistantDock()
  const { data, failed, refresh } = usePrivateDirectory(true)
  if (failed) return <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border p-2 text-xs">
    <span role="status">{t('personal_assistant.directory_unavailable')}</span>
    <Button size="sm" variant="outline" onClick={() => refresh()}>{t('personal_assistant.room_retry')}</Button>
  </div>
  if (!data) return null
  const rows = [...data.items, data.primary].filter(row => row?.project?.id === projectId)
  if (!rows.length) return null
  return <div className="max-h-32 shrink-0 overflow-y-auto border-b border-border p-2">
    <p className="text-xs font-medium">{t('personal_assistant.title')} · {t('personal_assistant.only_you')}</p>
    {rows.map(row => row && <Button key={row.session_id} variant="ghost" size="sm" className="max-md:min-h-[44px]" onClick={() => {
      requested.current = { userId, sessionId: row.session_id }
      navigate('/agent-work')
    }}>{row.primary ? t('personal_assistant.primary_thread') : t('personal_assistant.private_thread', { number: data.items.length - data.items.indexOf(row) })}
      {/* Private threads are outside every shared projection; their own directory says only that one is busy. */}
      <StatusIndicator facts={conversationFacts(null, row.busy)} /></Button>)}
  </div>
}
