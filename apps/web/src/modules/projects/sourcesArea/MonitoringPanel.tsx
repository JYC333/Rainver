import { useEffect, useRef, useState } from 'react'
import type { ProjectMonitoringState } from '@rainver/protocol'
import { projectMonitoringApi } from '../../../api/client'
import { useAppTranslation } from '../../../i18n'
import { Button } from '../../../components/ui/button'
import { sessionEpoch } from '../../../lib/sessionResidue'
import { MonitoringReadingView } from './MonitoringReadingView'

export default function MonitoringPanel({ projectId }: { projectId: string }) {
  const { t } = useAppTranslation()
  const [state, setState] = useState<ProjectMonitoringState | null>(null)
  // A Project may keep several monitorings (ADR 0039 §3); null reads its oldest one.
  const [monitoringId, setMonitoringId] = useState<string | null>(null)
  const selected = useRef<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [paging, setPaging] = useState(false)
  const [pageFailed, setPageFailed] = useState(false)
  const generation = useRef(0)
  const pendingPage = useRef<number | null>(null)

  useEffect(() => {
    const version = ++generation.current
    const epoch = sessionEpoch()
    const isCurrent = () => version === generation.current && epoch === sessionEpoch()
    selected.current = monitoringId
    void projectMonitoringApi.state(projectId, 0, monitoringId).then(
      // Later refreshes keep reading the monitoring shown, never whichever is oldest then.
      next => { if (isCurrent()) { selected.current = next.monitoring_id ?? monitoringId; setState(next) } },
      () => { if (isCurrent()) setFailed(true) },
    )
    return () => { generation.current += 1 }
  }, [projectId, monitoringId])

  async function action(write?: () => Promise<unknown>) {
    const version = ++generation.current
    const epoch = sessionEpoch()
    const isCurrent = () => version === generation.current && epoch === sessionEpoch()
    pendingPage.current = null
    setPaging(false)
    setPageFailed(false)
    setBusy(true)
    setFailed(false)
    try {
      await write?.()
      if (!isCurrent()) return
      const next = await projectMonitoringApi.state(projectId, 0, selected.current)
      if (isCurrent()) setState(next)
    } catch {
      if (isCurrent()) setFailed(true)
    } finally {
      if (isCurrent()) setBusy(false)
    }
  }

  async function more() {
    const offset = state?.candidates_next_offset
    if (offset == null || busy || pendingPage.current !== null) return
    const version = generation.current
    const epoch = sessionEpoch()
    const isCurrent = () => version === generation.current && epoch === sessionEpoch()
    pendingPage.current = version
    setPaging(true)
    setPageFailed(false)
    try {
      const next = await projectMonitoringApi.state(projectId, offset, selected.current)
      if (!isCurrent()) return
      setState(current => current && {
        ...current,
        candidates: [...current.candidates, ...next.candidates],
        candidates_next_offset: next.candidates_next_offset,
      })
    } catch {
      if (isCurrent()) setPageFailed(true)
    } finally {
      if (isCurrent()) {
        pendingPage.current = null
        setPaging(false)
      }
    }
  }

  if (failed) return <div role="alert">{t('sourceGoals.errorHint')}<Button onClick={() => void action()}>{t('sourceGoals.retry')}</Button></div>
  if (!state) return <p role="status">{t('sourceGoals.loading')}</p>
  return <MonitoringReadingView state={state} busy={busy} action={action} more={more} paging={paging} pageFailed={pageFailed}
    select={id => { if (id !== state.monitoring_id) { setState(null); setMonitoringId(id) } }} />
}
