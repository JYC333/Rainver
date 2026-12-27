import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { MessageSquarePlus } from 'lucide-react'
import { agentsApi } from '../../api/client'
import { Button } from '../../components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover'
import { useAppTranslation } from '../../i18n'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { readRange, type MyAgentsRange } from '../agents/myAgentsPaging'

export function DirectChatPicker() {
  const { t } = useAppTranslation()
  return <Popover>
    <PopoverTrigger asChild>
      <Button size="icon-sm" variant="ghost" aria-label={t('my_agents_ui.choose_chat')} title={t('my_agents_ui.choose_chat')}>
        <MessageSquarePlus className="size-4" />
      </Button>
    </PopoverTrigger>
    <PopoverContent className="reading-touch max-h-[55dvh] w-72 overflow-y-auto p-2" aria-label={t('my_agents_ui.choose_chat')}>
      <DirectTargets />
    </PopoverContent>
  </Popover>
}

function DirectTargets() {
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const [page, setPage] = useState<MyAgentsRange>()
  const [limit, setLimit] = useState(50)
  const [retry, setRetry] = useState(0)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setFailed(false)
    setPage(undefined)
    readRange((limit, offset) => agentsApi.listMine({ limit, offset }, { signal }), limit, () => signal.aborted)
      .then(result => {
        if (signal.aborted) return
        if (result) setPage(result)
        else setFailed(true)
      }).catch(() => { if (!signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [limit, retry])
  const targets = page?.items.filter(agent => agent.can_direct_chat)
  return <>
    <h3 className="px-2 py-1 text-sm font-medium">{t('my_agents_ui.choose_chat')}</h3>
    {failed ? <Button variant="ghost" onClick={() => setRetry(n => n + 1)}>{t('my_agents_ui.retry')}</Button>
      : !page ? <p role="status" className="p-2 text-sm">{t('my_agents_ui.loading')}</p>
      : <>
        {targets?.map(agent => <Button asChild key={agent.agent_id} variant="ghost" className="w-full justify-start">
          <Link to={`/spaces/${encodeURIComponent(agent.space_id)}/agents/${encodeURIComponent(agent.agent_id)}/chat`}>
            <span className="truncate">{agent.name}</span>
            <span className="truncate text-xs text-muted-foreground">{spaceLabel(agent.space_id) ?? agent.space_name}</span>
          </Link>
        </Button>)}
        {!targets?.length && <p className="p-2 text-sm text-muted-foreground">{t('my_agents_ui.empty_filtered')}</p>}
        {page.cursor < page.total && <Button variant="outline" size="sm" onClick={() => setLimit(limit + 50)}>
          {t('my_agents_ui.load_more')}
        </Button>}
      </>}
  </>
}
