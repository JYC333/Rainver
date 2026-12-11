import { useState, useEffect, useCallback, useRef } from 'react'
import { useSearchParams } from 'react-router-dom'
import { SpaceLink as Link } from '../../core/spaceNav'
import { Play, FolderKanban, X } from 'lucide-react'
import { toast } from 'sonner'
import { ApiRequestError, agentsApi, runsApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import { errMsg } from '../../lib/utils'
import type { AgentOut, Run } from '../../types/api'
import { Card } from '../../components/ui/card'
import { Button } from '../../components/ui/button'
import { Badge, StatusBadge } from '../../components/ui/badge'
import { Label } from '../../components/ui/label'
import { Select } from '../../components/ui/select'
import { Skeleton } from '../../components/ui/skeleton'
import { PreviewBadge } from '../../components/PreviewBadge'
import { ScopeBadge } from '../../components/ScopeBadge'
import { ProjectFolderSelectors } from '../../components/ProjectFolderSelectors'
import { ProviderTaskBadge, runActorLabel } from './runActor'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'

function RunRow({ r, agentName, onRefresh }: { r: Run; agentName: string | null; onRefresh: (id: string, status: Run['status']) => void }) {
  return (
    <Card className="p-4 flex flex-wrap items-start justify-between gap-3">
      <div className="space-y-2 min-w-0 flex-1">
        <div className="flex flex-wrap gap-1.5 items-center">
          <StatusBadge status={r.status} />
          <Badge variant="secondary">{r.mode}</Badge>
          {r.run_type && <Badge variant="outline">{r.run_type}</Badge>}
          <ProviderTaskBadge run={r} />
          {r.mode === 'dry_run' && <PreviewBadge />}
          <ScopeBadge visibility={r.visibility} omitShared />
        </div>
        {(r.instruction || r.prompt) && <p className="text-sm font-medium">{r.instruction ?? r.prompt}</p>}
        <p className="text-xs text-muted-foreground">
          {runActorLabel(r, agentName)} · created {formatDateTime(r.created_at)}
          {r.started_at && ` · started ${formatDateTime(r.started_at)}`}
          {r.ended_at && ` · ended ${formatDateTime(r.ended_at)}`}
        </p>
        {r.status === 'failed' && r.error_message && (
          <p className="text-xs text-destructive border border-destructive/20 rounded p-2 bg-destructive/5">
            {r.error_message}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-2 shrink-0">
        <Button size="sm" variant="outline" asChild>
          <Link to={`/runs/${r.id}`}>Open</Link>
        </Button>
        {(r.status === 'queued' || r.status === 'running') && (
          <StopRunButton runId={r.id} onDone={onRefresh} />
        )}
      </div>
    </Card>
  )
}

function StopRunButton({ runId, onDone }: { runId: string; onDone: (id: string, status: Run['status']) => void }) {
  const [busy, setBusy] = useState(false)
  async function stop() {
    setBusy(true)
    try {
      const receipt = await runsApi.requestStop(runId)
      toast.success('Stop requested')
      onDone(runId, receipt.status as Run['status'])
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Button size="sm" variant="destructive" onClick={stop} disabled={busy}>
      {busy ? '…' : 'Stop'}
    </Button>
  )
}

export default function RunsPage() {
  const { t } = useAppTranslation()
  const { activeSpaceId, activeSpaceName, preferredSpaceId, spaces, userId } = useSpace()
  const [searchParams, setSearchParams] = useSearchParams()
  const projectFilter = searchParams.get('project_id') ?? ''
  const browsingSpaceId = activeSpaceId ?? preferredSpaceId
  const browsingSpaceName = activeSpaceName ?? spaces.find(s => s.id === browsingSpaceId)?.name ?? null

  const [runPage, setRunPage] = useState<{ scope: string; rows: Run[] } | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [agents, setAgents] = useState<AgentOut[]>([])
  const [loading, setLoading] = useState(true)
  const [refresh, setRefresh] = useState(0)
  const [fStatus, setFStatus] = useState('')
  const [fMode, setFMode] = useState('')
  const fAgent = searchParams.get('agent_id') ?? ''
  const [fWs, setFWs] = useState('')
  const listScope = JSON.stringify([browsingSpaceId, userId, fStatus, fMode, fAgent, fWs, projectFilter])
  const runs = runPage?.scope === listScope ? runPage.rows : []
  function refreshAfterStop(id: string, status: Run['status']) {
    setRunPage(current => current && ({
      ...current,
      rows: current.rows.map(run => run.id === id ? { ...run, status } : run),
    }))
    setRefresh(value => value + 1)
  }

  // Filters change faster than the list answers; only the latest request's
  // rows are shown, as loadSubs already does for its own reads.
  const listRequest = useRef(0)
  const load = useCallback(async () => {
    const request = ++listRequest.current
    setLoadError(null)
    if (!browsingSpaceId) {
      setRunPage(null)
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const data = await runsApi.list({
        limit: 100,
        status: fStatus || undefined,
        mode: fMode || undefined,
        agent_id: fAgent || undefined,
        project_folder_id: fWs || undefined,
        project_id: projectFilter || undefined,
      })
      if (request !== listRequest.current) return
      setRunPage({ scope: listScope, rows: data })
    } catch (e) {
      if (request !== listRequest.current) return
      if (e instanceof ApiRequestError && [401, 403, 404].includes(e.status)) setRunPage(null)
      setLoadError(errMsg(e))
    } finally {
      if (request === listRequest.current) setLoading(false)
    }
  }, [fStatus, fMode, fAgent, fWs, projectFilter, browsingSpaceId, listScope])

  useEffect(() => { void load() }, [load, refresh])
  useEffect(() => {
    if (!browsingSpaceId) return
    agentsApi.list({ limit: '200', status: 'active' }).then(setAgents).catch(error => toast.error(errMsg(error)))
  }, [browsingSpaceId])

  // A work-history link can select an Agent the active list omits (stopped,
  // past the first page, or a Project's Assistant). Name it through the same
  // single-Agent read its detail page uses, in this Space; nothing is shown
  // that read would refuse.
  const [selectedAgent, setSelectedAgent] = useState<{ spaceId: string; id: string; agent: AgentOut | null } | null>(null)
  const listedSelected = fAgent ? agents.find(agent => agent.id === fAgent) ?? null : null
  useEffect(() => {
    if (!browsingSpaceId || !fAgent || listedSelected) return
    if (selectedAgent?.spaceId === browsingSpaceId && selectedAgent.id === fAgent) return
    let live = true
    Promise.resolve()
      .then(() => agentsApi.get(fAgent))
      .then(agent => { if (live) setSelectedAgent({ spaceId: browsingSpaceId, id: fAgent, agent }) })
      .catch(() => { if (live) setSelectedAgent({ spaceId: browsingSpaceId, id: fAgent, agent: null }) })
    return () => { live = false }
  }, [browsingSpaceId, fAgent, listedSelected, selectedAgent])
  const resolvedSelected = selectedAgent?.spaceId === browsingSpaceId && selectedAgent.id === fAgent ? selectedAgent : null
  const agentOptions = [{ value: '', label: 'Any Agent' }, ...agents.map(agent => ({ value: agent.id, label: agent.name }))]
  if (fAgent && !listedSelected) {
    agentOptions.push({
      value: fAgent,
      label: resolvedSelected?.agent?.name ?? (resolvedSelected ? 'Selected Agent (unavailable)' : 'Loading Agent…'),
    })
  }
  const agentName = (agentId: string | null | undefined) =>
    agents.find(agent => agent.id === agentId)?.name
      ?? (agentId && agentId === resolvedSelected?.id ? resolvedSelected.agent?.name ?? null : null)

  return (
    <div className="p-4 md:p-6 space-y-6">
      <div className="flex items-center gap-4 pb-4 border-b border-border">
        <div
          className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0"
          style={{
            background: 'color-mix(in oklch, var(--primary) 12%, transparent)',
            border: '1px solid color-mix(in oklch, var(--primary) 35%, transparent)',
          }}
        >
          <Play className="size-5 text-accent-foreground" />
        </div>
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Runs</h1>
          <p className="text-sm text-muted-foreground">Canonical runs: queue, status, and links to activity and artifacts.</p>
          <p className="text-xs text-muted-foreground">Viewing: {browsingSpaceName ?? browsingSpaceId ?? 'No operational space selected'}</p>
          {projectFilter && (
            <span className="inline-flex items-center gap-1 mt-0.5 px-2 py-0.5 rounded-full bg-accent/40 text-xs text-accent-foreground">
              <FolderKanban className="size-3" />
              Filtered by project
              <button onClick={() => setSearchParams(p => { p.delete('project_id'); return p })} className="ml-0.5 hover:text-foreground" aria-label="Clear project filter">
                <X className="size-3" />
              </button>
            </span>
          )}
        </div>
      </div>

      <div className="flex flex-wrap gap-3 items-end">
        <div className="min-w-[120px]">
          <Label className="text-xs">Status</Label>
          <Select
            value={fStatus}
            options={[
              { value: '', label: 'Any' },
              { value: 'queued', label: 'queued' },
              { value: 'running', label: 'running' },
              { value: 'succeeded', label: 'succeeded' },
              { value: 'failed', label: 'failed' },
              { value: 'cancelled', label: 'cancelled' },
              { value: 'degraded', label: 'degraded' },
              { value: 'waiting_for_review', label: 'waiting_for_review' },
            ]}
            onChange={setFStatus}
          />
        </div>
        <div className="min-w-[120px]">
          <Label className="text-xs">Mode</Label>
          <Select
            value={fMode}
            options={[
              { value: '', label: 'Any' },
              { value: 'live', label: 'live' },
              { value: 'dry_run', label: 'dry_run' },
            ]}
            onChange={setFMode}
          />
        </div>
        {/* A long selected Agent name truncates inside the viewport instead of widening the row. */}
        <div className="min-w-[140px] max-w-full">
          <Label className="text-xs">Agent</Label>
          <Select
            className="max-w-full"
            value={fAgent}
            options={agentOptions}
            onChange={value => setSearchParams(params => {
              if (value) params.set('agent_id', value)
              else params.delete('agent_id')
              return params
            })}
          />
        </div>
        <div className="grid w-full grid-cols-1 gap-2 sm:w-auto sm:min-w-[360px] sm:grid-cols-2">
          <ProjectFolderSelectors
            projectId={projectFilter}
            folderId={fWs}
            onProjectChange={value => setSearchParams(params => {
              if (value) params.set('project_id', value)
              else params.delete('project_id')
              return params
            })}
            onFolderChange={setFWs}
            projectLabel="Project"
            folderLabel="Project Folder"
          />
        </div>
        <Button variant="secondary" size="sm" onClick={load}>Refresh</Button>
      </div>

      {!loading && loadError !== null && (
        <div role="alert" className="space-y-2 text-sm text-destructive">
          <p>{loadError}</p>
          <Button size="sm" variant="outline" onClick={() => setRefresh(value => value + 1)}>{t('pagination.retry')}</Button>
        </div>
      )}
      {loading ? (
        <Card className="p-6 space-y-3">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </Card>
      ) : runs.length === 0 ? loadError === null && (
        <Card className="p-10 text-center text-sm text-muted-foreground">
          {browsingSpaceId ? 'No runs in this operational space.' : 'Select an operational space to browse runs.'}
        </Card>
      ) : (
        <div className="space-y-3">
          {runs.map(r => <RunRow key={r.id} r={r} agentName={agentName(r.agent_id) ?? null} onRefresh={refreshAfterStop} />)}
        </div>
      )}
    </div>
  )
}
