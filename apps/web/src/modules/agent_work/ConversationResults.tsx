import { useMemo, useState } from 'react'
import { ListChecks } from 'lucide-react'
import { agentAttentionApi } from '../../api/client'
import { Button } from '../../components/ui/button'
import { useSpace } from '../../contexts/SpaceContext'
import { useAppTranslation } from '../../i18n'
import { ConversationScope } from '../conversation/ConversationScope'
import { RESULTS_PAGE, ResultsDrawer, type ResultsSource } from './ResultsDrawer'

/**
 * The same outputs-and-options drawer as Conversations, in the page a
 * conversation lives on. It reads and acts in the conversation's own Space,
 * under the conversation's read gate, and only once it is opened.
 */
export function ConversationResults({ spaceId, sessionId, title, iconOnly = false, className }: {
  spaceId: string; sessionId: string; title: string; iconOnly?: boolean; className?: string
}) {
  const { t } = useAppTranslation()
  const { userId, spaces } = useSpace()
  const [open, setOpen] = useState(false)
  const source = useMemo<ResultsSource>(() => ({
    key: `${spaceId}:${sessionId}`,
    load: (cursor, signal) => agentAttentionApi.conversation({ space_id: spaceId, session_id: sessionId }, { cursor, limit: RESULTS_PAGE }, { signal }),
  }), [spaceId, sessionId])
  return <ConversationScope spaceId={spaceId} actionUserId={userId} actionRole={spaces.find(space => space.id === spaceId)?.role ?? 'member'}>
    <Button size="sm" variant={iconOnly ? 'ghost' : 'outline'} className={className} onClick={() => setOpen(true)}
      aria-label={t('work_ui.outputs_options')} title={iconOnly ? t('work_ui.outputs_options') : undefined}>
      <ListChecks className={iconOnly ? 'size-5' : 'size-3.5'} />{!iconOnly && t('work_ui.outputs_options')}
    </Button>
    <ResultsDrawer open={open} onOpenChange={setOpen} title={title} source={source} />
  </ConversationScope>
}
