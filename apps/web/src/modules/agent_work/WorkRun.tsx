import { useCallback, useEffect, useState } from 'react'
import { StatusBadge } from '../../components/ui/badge'
import { runsApi } from '../../api/client'
import type { Run, RunTurn } from '../../types/api'
import { ConversationTurn } from '../conversation/ConversationTurn'
import { ConversationRunControls } from '../conversation/ConversationRunControls'
import { useConversationScope } from '../conversation/ConversationScope'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { useSpace } from '../../contexts/SpaceContext'
import { RunPluginDataPanel } from '../runs/RunPluginDataPanel'
import { WorkOptions } from '../runs/WorkOptions'
import { WorkOutputs } from '../runs/WorkOutputs'
import { failureKind } from './useAgentWorkList'
import { formatWorkDuration } from './formatWorkDuration'

/** The current result of a work without a reply conversation: its Turn, existing controls and outputs. */
export function WorkRun({ runId, revision, onDisplayed, onChanged }: {
  runId: string; revision: object; onDisplayed: (id: string, authorizationIds?: string[]) => void; onChanged: () => void
}) {
  const scope = useConversationScope()
  const { t } = useAppTranslation()
  const { userId } = useSpace()
  const [data, setData] = useState<{ run: Run; turn: RunTurn } | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let active = true
    void Promise.all([runsApi.get(runId, scope), runsApi.turn(runId, scope)]).then(([run, turn]) => {
      if (active && !scope.signal?.aborted) { setData({ run, turn }); setError(null) }
    }).catch(cause => { if (active && !scope.signal?.aborted) setError(failureKind(cause)) })
    return () => { active = false }
  }, [runId, revision, scope])
  useEffect(() => { if (data) onDisplayed(runId) }, [data, onDisplayed, runId])
  const authorizationDisplayed = useCallback((ids: string[]) => onDisplayed(runId, ids), [onDisplayed, runId])
  if (error) return <p role="alert" className="border-t border-border px-3 py-2 text-xs text-destructive">{t(`agent_work.${error}`)}</p>
  if (!data) return <p role="status" className="border-t border-border px-3 py-2 text-xs text-muted-foreground">{t('agent_work.loading')}</p>
  const duration = data.run.started_at ? (Date.parse(data.run.ended_at ?? data.run.updated_at) - Date.parse(data.run.started_at)) / 1000 : null
  return <section className="space-y-3 rounded-md border border-border bg-muted/20 p-3">
    <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"><StatusBadge status={data.run.status} label={t(`agent_work.status.${data.run.status}`)} /><span>{formatDateTime(data.run.started_at)}{duration !== null && <> · {t('agent_work.duration', { value: formatWorkDuration(Math.max(0, duration)) })}</>}</span></p>
    <ConversationTurn turn={data.turn} />
    <ConversationRunControls runId={runId} run={data.run} projectId={data.run.project_id} onChanged={onChanged} onAuthorizationDisplayed={authorizationDisplayed} />
    <WorkOutputs runId={runId} refresh={data.run.status} />
    <RunPluginDataPanel run={data.run} currentUserId={userId} />
    <WorkOptions run={data.run} />
  </section>
}
