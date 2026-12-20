import { useEffect, useState } from 'react'
import { FileText } from 'lucide-react'
import { runsApi } from '../../api/client'
import type { Artifact } from '../../types/api'
import { useAppTranslation } from '../../i18n'
import { ConversationLink, useConversationScope } from '../conversation/ConversationScope'

/** The saved files and reports a piece of work left, each opened on its own Artifact page. */
export function WorkOutputs({ runId, refresh, onPresence }: {
  runId: string; refresh?: string; onPresence?: (present: boolean) => void
}) {
  const scope = useConversationScope()
  const { t } = useAppTranslation()
  const [items, setItems] = useState<Artifact[]>([])
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    void runsApi.artifacts(runId, { limit: '100' }, scope).then(page => {
      if (!active || scope.signal?.aborted) return
      setItems(page.items); setFailed(false); onPresence?.(page.items.length > 0)
    }).catch(() => { if (active && !scope.signal?.aborted) { setFailed(true); onPresence?.(true) } })
    return () => { active = false }
  }, [runId, refresh, scope, onPresence])
  if (failed) return <p role="alert" className="text-xs text-destructive">{t('work_ui.outputs_failed')}</p>
  if (!items.length) return null
  return <section aria-label={t('work_ui.outputs')} className="space-y-1">
    <p className="text-sm font-medium">{t('work_ui.outputs')}</p>
    <ul className="m-0 list-none space-y-1 p-0">
      {items.map(item => <li key={item.id}>
        <ConversationLink to={`/artifacts/${encodeURIComponent(item.id)}`} className="flex min-w-0 items-center gap-1.5 rounded-sm text-sm text-accent-foreground hover:underline">
          <FileText className="size-3.5 shrink-0" aria-hidden="true" /><span className="min-w-0 truncate">{item.title}</span>
        </ConversationLink>
      </li>)}
    </ul>
  </section>
}
