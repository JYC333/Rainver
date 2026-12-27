import { sourceWorkPath } from '../agent_work/workLinks'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { useState, useEffect, useCallback, useRef } from 'react'
import { useSearchParams } from 'react-router-dom'
import { SpaceLink as Link } from '../../core/spaceNav'
import { BarChart3, FilePlus2, FileSearch, FolderKanban, Loader2, Package, SlidersHorizontal, X } from 'lucide-react'
import { toast } from 'sonner'
import type { AllSpacesSource } from '@rainver/protocol'
import { allSpacesApi, artifactsApi, knowledgeApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import { errMsg, isNotFoundError } from '../../lib/utils'
import type {
  Artifact,
  RetrievalCalibrationDecision,
  RetrievalCalibrationDecisionValue,
  RetrievalCalibrationMechanic,
  RetrievalObjectType,
  RetrievalSearchMode,
} from '../../types/api'
import { Card } from '../../components/ui/card'
import { Button } from '../../components/ui/button'
import { Badge } from '../../components/ui/badge'
import { Label } from '../../components/ui/label'
import { Select } from '../../components/ui/select'
import { Skeleton } from '../../components/ui/skeleton'
import { PreviewBadge } from '../../components/PreviewBadge'
import { ScopeBadge } from '../../components/ScopeBadge'
import { PartialSpacesNotice, TargetSpaceSelect } from '../../components/AllSpaces'
import { SpaceBadge } from '../../components/SpaceBadge'
import { ProjectFolderSelectors } from '../../components/ProjectFolderSelectors'
import { FileCover } from '../../components/file/FileCover'
import { isPdfArtifact } from '../../components/pdf/pdfArtifact'
import { TechnicalIdField } from '../../components/TechnicalIdField'

const MAX_CALIBRATION_DRAFTS = 10

function reportLimit(value: string, fallback: number, max: number): number {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.max(1, Math.min(max, Math.trunc(number))) : fallback
}

export default function ArtifactsPage() {
  // Keep displayed timestamps in sync with the application language.
  useAppTranslation()
  const { activeSpaceId, userId } = useSpace()
  return <ScopedArtifacts key={`${activeSpaceId}:${userId}`} />
}

function ScopedArtifacts() {
  const { t } = useAppTranslation()
  const { activeSpaceId, activeSpaceName } = useSpace()
  const [searchParams, setSearchParams] = useSearchParams()
  const projectFilter = searchParams.get('project_id') ?? ''
  const artifactTypeFilter = searchParams.get('artifact_type')?.trim() ?? ''
  const folderFilter = searchParams.get('project_folder_id') ?? ''

  const typeScope = JSON.stringify([projectFilter, folderFilter])
  const [knownTypes, setKnownTypes] = useState<{ scope: string; values: string[] }>({ scope: typeScope, values: [] })
  const [items, setItems] = useState<Artifact[]>([])
  const [sources, setSources] = useState<AllSpacesSource[]>()
  // The retrieval reports read and write in one Space; over all Spaces the person names it.
  const [chosenSpaceId, setChosenSpaceId] = useState<string | null>(null)
  const reportSpaceId = activeSpaceId ?? chosenSpaceId
  const [loading, setLoading] = useState(true)
  const [fType, setFType] = useState(artifactTypeFilter)
  const pageScope = JSON.stringify([typeScope, fType])
  const [page, setPage] = useState({ scope: pageScope, offset: 0 })
  const [total, setTotal] = useState(0)
  const offset = page.scope === pageScope ? page.offset : 0
  const pageSize = 100
  const goToPage = (offset: number) => setPage({ scope: pageScope, offset })
  const [windowDays, setWindowDays] = useState('30')
  const [diagnosticLimit, setDiagnosticLimit] = useState('200')
  const [createDiagnosticsPacket, setCreateDiagnosticsPacket] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [generatedArtifactId, setGeneratedArtifactId] = useState<string | null>(null)
  const [generatedProposalId, setGeneratedProposalId] = useState<string | null>(null)
  const [explainQuery, setExplainQuery] = useState('')
  const [explainObjectType, setExplainObjectType] = useState<RetrievalObjectType>('knowledge_item')
  const [explainObjectId, setExplainObjectId] = useState('')
  const [explainMaxResults, setExplainMaxResults] = useState('10')
  const [explainMode, setExplainMode] = useState<RetrievalSearchMode>('exact')
  const [explaining, setExplaining] = useState(false)
  const [explainArtifactId, setExplainArtifactId] = useState<string | null>(null)
  const [calibrationLabel, setCalibrationLabel] = useState('')
  const [calibrationSuite, setCalibrationSuite] = useState('retrieval_quality_feedback_loop')
  const [calibrationMechanic, setCalibrationMechanic] = useState<RetrievalCalibrationMechanic>('visible_edge_backlink')
  const [calibrationDecision, setCalibrationDecision] = useState<RetrievalCalibrationDecisionValue>('defer')
  const [calibrationProof, setCalibrationProof] = useState('')
  const [calibrationEvalDelta, setCalibrationEvalDelta] = useState('')
  const [calibrationEvidenceIds, setCalibrationEvidenceIds] = useState('')
  const [calibrationRationale, setCalibrationRationale] = useState('')
  const [calibrationGuardrails, setCalibrationGuardrails] = useState('')
  const [calibrating, setCalibrating] = useState(false)
  const [calibrationArtifactId, setCalibrationArtifactId] = useState<string | null>(null)
  const [calibrationDrafts, setCalibrationDrafts] = useState<RetrievalCalibrationDecision[]>([])
  // Generating a report reloads once for the old filter and once, through the
  // URL, for the new one; only the latest request's page may become the list.
  const listRequest = useRef(0)

  const load = useCallback(async () => {
    const request = ++listRequest.current
    setLoading(true)
    try {
      const query = {
        limit: pageSize,
        offset,
        artifact_type: fType.trim() || undefined,
        project_id: projectFilter || undefined,
        project_folder_id: folderFilter || undefined,
      }
      const p = activeSpaceId
        ? await artifactsApi.list(query, { spaceId: activeSpaceId })
        : await allSpacesApi.list<Artifact>('artifacts', query)
      const total = p.total ?? 0
      if (request !== listRequest.current) return
      setItems(p.items)
      setTotal(total)
      setSources('spaces' in p ? p.spaces : undefined)
      if (offset > 0 && offset >= total) {
        setPage({ scope: pageScope, offset: Math.floor(Math.max(0, total - 1) / pageSize) * pageSize })
      }
      setKnownTypes(previous => ({
        scope: typeScope,
        values: [...new Set([
          ...(previous.scope === typeScope ? previous.values : []),
          ...p.items.map(item => item.artifact_type),
        ])],
      }))
    } catch (e) {
      if (request !== listRequest.current) return
      toast.error(errMsg(e))
      setItems([])
      setTotal(0)
    } finally {
      if (request === listRequest.current) setLoading(false)
    }
  }, [fType, projectFilter, folderFilter, activeSpaceId, typeScope, offset, pageScope, pageSize])

  useEffect(() => {
    setPage(previous => previous.scope === pageScope ? previous : { scope: pageScope, offset: 0 })
  }, [pageScope])
  useEffect(() => { setFType(artifactTypeFilter) }, [artifactTypeFilter])
  useEffect(() => { load() }, [load])

  function setArtifactTypeFilter(value: string) {
    setFType(value)
    setSearchParams(params => {
      if (value) params.set('artifact_type', value)
      else params.delete('artifact_type')
      return params
    })
  }

  function artifactHref(id: string): string {
    return `/artifacts/${id}${folderFilter ? `?project_folder_id=${encodeURIComponent(folderFilter)}` : ''}`
  }

  const typeOptions = [...new Set([
    ...(knownTypes.scope === typeScope ? knownTypes.values : []),
    fType,
  ])].filter(Boolean).sort()

  async function dl({ id, space_id }: Artifact) {
    try {
      await artifactsApi.export(id, { project_folder_id: folderFilter || undefined }, { spaceId: space_id })
      toast.success('Download started')
    } catch (e) {
      if (isNotFoundError(e)) {
        toast.error('This artifact is no longer available to export.')
        setItems(current => current.filter(item => item.id !== id))
        await load()
      } else toast.error(errMsg(e))
    }
  }

  /** What was typed or made for one Space does not carry over to another. */
  function chooseReportSpace(spaceId: string) {
    setChosenSpaceId(spaceId || null)
    setGeneratedArtifactId(null)
    setGeneratedProposalId(null)
    setExplainArtifactId(null)
    setExplainObjectId('')
    setCalibrationArtifactId(null)
    setCalibrationEvidenceIds('')
    setCalibrationDrafts([])
  }

  async function generateDiagnostics() {
    if (!reportSpaceId) return
    setGenerating(true)
    setGeneratedArtifactId(null)
    setGeneratedProposalId(null)
    try {
      const result = await knowledgeApi.diagnosticsReport({
        window_days: reportLimit(windowDays, 30, 365),
        limit: reportLimit(diagnosticLimit, 200, 1000),
        create_packet: createDiagnosticsPacket,
      }, { spaceId: reportSpaceId })
      setGeneratedArtifactId(result.artifact_id)
      setGeneratedProposalId(result.proposal_id ?? null)
      setArtifactTypeFilter('retrieval_eval_report')
      toast.success(result.proposal_id
        ? `Diagnostics packet created (${result.diagnostic_codes.join(', ') || 'no diagnostics'})`
        : `Diagnostics report created (${result.diagnostic_codes.join(', ') || 'no diagnostics'})`)
      await load()
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setGenerating(false)
    }
  }

  async function generateExplainReport() {
    const query = explainQuery.trim()
    const objectId = explainObjectId.trim()
    if (!query || !objectId || !reportSpaceId) return
    setExplaining(true)
    setExplainArtifactId(null)
    try {
      const result = await knowledgeApi.explain({
        query,
        object_type: explainObjectType,
        object_id: objectId,
        object_types: [explainObjectType],
        mode: explainMode,
        max_results: reportLimit(explainMaxResults, 10, 50),
        persist_artifact: true,
      }, { spaceId: reportSpaceId })
      setExplainArtifactId(result.artifact_id ?? null)
      setArtifactTypeFilter('retrieval_explain_report')
      toast.success(result.target.returned ? 'Explain report created: target returned' : 'Explain report created: target missed')
      await load()
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setExplaining(false)
    }
  }

  function currentCalibrationDecision(): RetrievalCalibrationDecision | null {
    const proof = calibrationProof.trim()
    if (!proof) {
      toast.error('Access-safety proof is required')
      return null
    }
    let evalDelta: Record<string, number>
    try {
      evalDelta = parseMetricMap(calibrationEvalDelta)
    } catch (error) {
      toast.error(errMsg(error))
      return null
    }
    const evidenceArtifactIds = splitList(calibrationEvidenceIds)
    if (calibrationDecision === 'adopt' && evidenceArtifactIds.length === 0) {
      toast.error('Adopt decisions require evidence artifact ids')
      return null
    }
    if (calibrationDecision === 'adopt' && Object.keys(evalDelta).length === 0) {
      toast.error('Adopt decisions require eval delta')
      return null
    }
    return {
      mechanic: calibrationMechanic,
      decision: calibrationDecision,
      access_safety_proof: proof,
      eval_delta: evalDelta,
      evidence_artifact_ids: evidenceArtifactIds,
      rationale: calibrationRationale.trim() || undefined,
      guardrails: splitList(calibrationGuardrails),
    }
  }

  const calibrationDraftsFull = calibrationDrafts.length >= MAX_CALIBRATION_DRAFTS

  function addCalibrationDecision() {
    if (calibrationDraftsFull) return
    const decision = currentCalibrationDecision()
    if (!decision) return
    setCalibrationDrafts(current => [...current, decision])
    toast.success('Calibration decision added')
  }

  async function createCalibrationDecision() {
    const inline = calibrationDrafts.length === 0 ? currentCalibrationDecision() : null
    const decisions = calibrationDrafts.length > 0 ? calibrationDrafts : inline ? [inline] : []
    if (decisions.length === 0 || !reportSpaceId) return
    setCalibrating(true)
    setCalibrationArtifactId(null)
    try {
      const result = await knowledgeApi.calibrationDecision({
        report_label: calibrationLabel.trim() || undefined,
        suite: calibrationSuite.trim() || undefined,
        review_scope: 'private',
        decisions,
      }, { spaceId: reportSpaceId })
      setCalibrationArtifactId(result.artifact_id)
      setCalibrationDrafts([])
      setArtifactTypeFilter('retrieval_calibration_decision')
      toast.success(`Calibration decision saved (${result.decision_count})`)
      await load()
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setCalibrating(false)
    }
  }

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center gap-4 pb-4 border-b border-border">
        <div
          className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0"
          style={{
            background: 'color-mix(in oklch, var(--primary) 12%, transparent)',
            border: '1px solid color-mix(in oklch, var(--primary) 35%, transparent)',
          }}
        >
          <Package className="size-5 text-accent-foreground" />
        </div>
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Artifacts</h1>
          <p className="text-sm text-muted-foreground">Browse and export artifacts.</p>
          <p className="text-xs text-muted-foreground">{t('space.viewing', { name: activeSpaceId ? activeSpaceName ?? activeSpaceId : t('space.all') })}</p>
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
        <div className="min-w-[180px]">
          <Label className="text-xs">artifact_type</Label>
          <Select
            value={fType}
            options={[
              { value: '', label: 'All types' },
              ...typeOptions.map(t => ({ value: t, label: t })),
            ]}
            onChange={setArtifactTypeFilter}
          />
        </div>
        {/* A Project belongs to one Space, so its filter is offered inside one. */}
        {activeSpaceId && <div className="grid min-w-[360px] grid-cols-2 gap-2">
          <ProjectFolderSelectors
            spaceId={activeSpaceId}
            projectId={projectFilter}
            folderId={folderFilter}
            onProjectChange={value => setSearchParams(params => {
              if (value) params.set('project_id', value)
              else params.delete('project_id')
              return params
            })}
            onFolderChange={value => setSearchParams(params => {
              if (value) params.set('project_folder_id', value)
              else params.delete('project_folder_id')
              return params
            })}
            projectLabel="Project"
            folderLabel="Project Folder"
          />
        </div>}
        <Button variant="secondary" size="sm" onClick={load}>Refresh</Button>
      </div>

      {!activeSpaceId && <TargetSpaceSelect value={chosenSpaceId} onChange={chooseReportSpace}
        disabled={generating || explaining || calibrating} className="sm:max-w-xs" />}

      <Card className="p-4 space-y-3">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 rounded-md border border-border bg-muted/30 p-2">
              <BarChart3 className="size-4 text-accent-foreground" />
            </div>
            <div>
              <h2 className="text-sm font-medium">Retrieval diagnostics</h2>
              <p className="text-xs text-muted-foreground">
                Build an aggregate eval report from saved private Context Brief artifacts in this space.
              </p>
            </div>
          </div>
          <div className="grid gap-2 sm:grid-cols-[110px_110px_auto]">
            <div className="space-y-1">
              <Label className="text-xs">window_days</Label>
              <input
                value={windowDays}
                onChange={event => setWindowDays(event.target.value)}
                className="flex h-9 w-full rounded-md border border-border bg-input px-3 text-sm"
                inputMode="numeric"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">limit</Label>
              <input
                value={diagnosticLimit}
                onChange={event => setDiagnosticLimit(event.target.value)}
                className="flex h-9 w-full rounded-md border border-border bg-input px-3 text-sm"
                inputMode="numeric"
              />
            </div>
            <div className="space-y-2 self-end">
              <label className="flex h-9 items-center gap-2 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={createDiagnosticsPacket}
                  onChange={event => setCreateDiagnosticsPacket(event.target.checked)}
                  className="accent-primary"
                />
                create packet
              </label>
              <Button size="sm" onClick={generateDiagnostics} disabled={generating || !reportSpaceId}>
                {generating ? <Loader2 className="size-3.5 animate-spin" /> : <FilePlus2 className="size-3.5" />}
                Generate
              </Button>
            </div>
          </div>
        </div>
        {(generatedArtifactId || generatedProposalId) && (
          <div className="flex flex-wrap gap-3 text-xs">
            {generatedArtifactId && (
              <Link spaceId={reportSpaceId} to={artifactHref(generatedArtifactId)} className="text-accent-foreground hover:underline">
                Open generated diagnostics report
              </Link>
            )}
            {generatedProposalId && (
              <Link spaceId={reportSpaceId} to={`/proposals/${generatedProposalId}`} className="text-accent-foreground hover:underline">
                Open diagnostics packet
              </Link>
            )}
          </div>
        )}
      </Card>

      <Card className="p-4 space-y-3">
        <div className="flex flex-col gap-3 2xl:flex-row 2xl:items-end 2xl:justify-between">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 rounded-md border border-border bg-muted/30 p-2">
              <FileSearch className="size-4 text-accent-foreground" />
            </div>
            <div>
              <h2 className="text-sm font-medium">Retrieval explain</h2>
              <p className="text-xs text-muted-foreground">
                Diagnose a visible Knowledge retrieval target and save an owner-private explain artifact.
              </p>
            </div>
          </div>
          <div className="grid gap-2 md:grid-cols-[minmax(180px,1fr)_140px_minmax(220px,1fr)_90px_120px_auto] 2xl:min-w-[840px]">
            <div className="space-y-1">
              <Label className="text-xs">query</Label>
              <input
                value={explainQuery}
                onChange={event => setExplainQuery(event.target.value)}
                className="flex h-9 w-full rounded-md border border-border bg-input px-3 text-sm"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">object_type</Label>
              <Select
                value={explainObjectType}
                options={[
                  { value: 'knowledge_item', label: 'knowledge_item' },
                  { value: 'note', label: 'note' },
                  { value: 'source', label: 'source' },
                  { value: 'claim', label: 'claim' },
                ]}
                onChange={value => setExplainObjectType(value as RetrievalObjectType)}
              />
            </div>
            <TechnicalIdField label="Object ID" value={explainObjectId} onChange={setExplainObjectId} />
            <div className="space-y-1">
              <Label className="text-xs">max</Label>
              <input
                value={explainMaxResults}
                onChange={event => setExplainMaxResults(event.target.value)}
                className="flex h-9 w-full rounded-md border border-border bg-input px-3 text-sm"
                inputMode="numeric"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">mode</Label>
              <Select
                value={explainMode}
                options={[
                  { value: 'exact', label: 'exact' },
                  { value: 'lexical', label: 'lexical' },
                  { value: 'hybrid', label: 'hybrid' },
                  { value: 'hybrid_rerank', label: 'hybrid_rerank' },
                ]}
                onChange={value => setExplainMode(value as RetrievalSearchMode)}
              />
            </div>
            <Button
              size="sm"
              onClick={generateExplainReport}
              disabled={explaining || !reportSpaceId || !explainQuery.trim() || !explainObjectId.trim()}
              className="self-end"
            >
              {explaining ? <Loader2 className="size-3.5 animate-spin" /> : <FileSearch className="size-3.5" />}
              Explain
            </Button>
          </div>
        </div>
        {explainArtifactId && (
          <Link spaceId={reportSpaceId} to={artifactHref(explainArtifactId)} className="text-xs text-accent-foreground hover:underline">
            Open generated explain report
          </Link>
        )}
      </Card>

      <Card className="p-4 space-y-3">
        <div className="flex flex-col gap-3 2xl:flex-row 2xl:items-end 2xl:justify-between">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 rounded-md border border-border bg-muted/30 p-2">
              <SlidersHorizontal className="size-4 text-accent-foreground" />
            </div>
            <div>
              <h2 className="text-sm font-medium">Retrieval calibration</h2>
              <p className="text-xs text-muted-foreground">
                Record decisions before ranking changes ship. Adopt requires evidence artifact ids and eval delta; this does not change live ranking.
              </p>
            </div>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-[150px_150px_180px_110px_minmax(220px,1fr)_minmax(180px,1fr)_auto] 2xl:min-w-[1080px]">
            <div className="space-y-1">
              <Label className="text-xs">label</Label>
              <input
                value={calibrationLabel}
                onChange={event => setCalibrationLabel(event.target.value)}
                className="flex h-9 w-full rounded-md border border-border bg-input px-3 text-sm"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">suite</Label>
              <input
                value={calibrationSuite}
                onChange={event => setCalibrationSuite(event.target.value)}
                className="flex h-9 w-full rounded-md border border-border bg-input px-3 text-sm"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">mechanic</Label>
              <Select
                value={calibrationMechanic}
                options={[
                  { value: 'visible_edge_backlink', label: 'visible_edge_backlink' },
                  { value: 'candidate_owned_salience', label: 'candidate_owned_salience' },
                  { value: 'richer_dedup', label: 'richer_dedup' },
                  { value: 'autocut', label: 'autocut' },
                  { value: 'semantic_results_cache', label: 'semantic_results_cache' },
                ]}
                onChange={value => setCalibrationMechanic(value as RetrievalCalibrationMechanic)}
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">decision</Label>
              <Select
                value={calibrationDecision}
                options={[
                  { value: 'defer', label: 'defer' },
                  { value: 'adopt', label: 'adopt' },
                  { value: 'reject', label: 'reject' },
                ]}
                onChange={value => setCalibrationDecision(value as RetrievalCalibrationDecisionValue)}
              />
            </div>
            <div className="space-y-1 self-end">
              <TechnicalIdField label="Evidence artifact identifiers" value={calibrationEvidenceIds} onChange={setCalibrationEvidenceIds} placeholder="comma-separated internal artifact ids" />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">eval delta</Label>
              <input
                value={calibrationEvalDelta}
                onChange={event => setCalibrationEvalDelta(event.target.value)}
                placeholder="recall_10=0.03"
                className="flex h-9 w-full rounded-md border border-border bg-input px-3 text-sm"
              />
            </div>
            <div className="flex gap-2 self-end">
              <Button
                size="sm"
                variant="outline"
                onClick={addCalibrationDecision}
                disabled={calibrating || calibrationDraftsFull || !reportSpaceId || !calibrationProof.trim()}
              >
                <FilePlus2 className="size-3.5" />
                Add
              </Button>
              <Button
                size="sm"
                onClick={createCalibrationDecision}
                disabled={calibrating || !reportSpaceId || (!calibrationProof.trim() && calibrationDrafts.length === 0)}
              >
                {calibrating ? <Loader2 className="size-3.5 animate-spin" /> : <SlidersHorizontal className="size-3.5" />}
                Save {calibrationDrafts.length > 0 ? `(${calibrationDrafts.length})` : ''}
              </Button>
            </div>
          </div>
        </div>
        <div className="grid gap-2 md:grid-cols-3">
          <div className="space-y-1 md:col-span-2">
            <Label htmlFor="calibration-access-proof" className="text-xs">access_safety_proof</Label>
            <textarea
              id="calibration-access-proof"
              value={calibrationProof}
              onChange={event => setCalibrationProof(event.target.value)}
              className="min-h-20 w-full rounded-md border border-border bg-input px-3 py-2 text-sm"
            />
          </div>
          <div className="space-y-2">
            <div className="space-y-1">
              <Label className="text-xs">guardrails</Label>
              <input
                value={calibrationGuardrails}
                onChange={event => setCalibrationGuardrails(event.target.value)}
                placeholder="comma-separated"
                className="flex h-9 w-full rounded-md border border-border bg-input px-3 text-sm"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">rationale</Label>
              <input
                value={calibrationRationale}
                onChange={event => setCalibrationRationale(event.target.value)}
                className="flex h-9 w-full rounded-md border border-border bg-input px-3 text-sm"
              />
            </div>
          </div>
        </div>
        {calibrationArtifactId && (
          <Link spaceId={reportSpaceId} to={artifactHref(calibrationArtifactId)} className="text-xs text-accent-foreground hover:underline">
            Open calibration decision
          </Link>
        )}
        {calibrationDrafts.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {calibrationDrafts.map((draft, index) => (
              <Badge key={`${draft.mechanic}-${index}`} variant="secondary">
                {draft.mechanic}: {draft.decision}
              </Badge>
            ))}
            <Button variant="outline" size="sm" onClick={() => setCalibrationDrafts([])} disabled={calibrating}>
              <X className="size-3.5" />
              Clear
            </Button>
          </div>
        )}
      </Card>

      {!loading && <PartialSpacesNotice sources={sources} onRetry={() => void load()} />}
      {loading ? (
        <Card className="p-6"><Skeleton className="h-24 w-full" /></Card>
      ) : items.length === 0 ? (
        <Card className="p-10 text-center text-sm text-muted-foreground">
          No artifacts.
        </Card>
      ) : (
        <div className="space-y-3">
          {items.map(a => (
            <Card key={a.id} className="p-4 flex flex-wrap justify-between gap-3">
              {isPdfArtifact(a) && <FileCover address={a.has_cover ? artifactsApi.coverAddress(a.id, {}, a.space_id) : null} />}
              <div className="min-w-0 flex-1">
                <div className="font-medium text-sm truncate">
                  <Link spaceId={a.space_id} to={artifactHref(a.id)} className="text-accent-foreground hover:underline">
                    {a.title}
                  </Link>
                </div>
                <div className="flex flex-wrap gap-1.5 mt-1 items-center">
                  {!activeSpaceId && <SpaceBadge spaceId={a.space_id} />}
                  <Badge variant="secondary">{a.artifact_type}</Badge>
                  <ScopeBadge visibility={a.visibility} omitShared />
                  {a.project_folder_id && <Badge variant="outline">folder</Badge>}
                  {a.preview && <PreviewBadge />}
                  <span className="text-xs text-muted-foreground">{formatDateTime(a.created_at, { timeStyle: 'medium' })}</span>
                </div>
                {a.run_id && (
                  <Link spaceId={a.space_id} to={sourceWorkPath(a.run_id)} className="text-xs text-accent-foreground hover:underline mt-2 inline-block">
                    {t('work_ui.view_source')}
                  </Link>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="outline" disabled={!a.exportable} onClick={() => dl(a)}>Export</Button>
              </div>
            </Card>
          ))}
        </div>
      )}
      {!loading && (offset > 0 || total > pageSize) && (
        <nav aria-label="Artifact pages" className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-sm text-muted-foreground">{total} artifacts</span>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={offset === 0} onClick={() => goToPage(offset - pageSize)}>Previous page</Button>
            <Button size="sm" variant="outline" disabled={offset + pageSize >= total} onClick={() => goToPage(offset + pageSize)}>Next page</Button>
          </div>
        </nav>
      )}
    </div>
  )
}

function splitList(value: string): string[] {
  return value
    .split(/[,\n]/)
    .map(item => item.trim())
    .filter(Boolean)
}

function parseMetricMap(value: string): Record<string, number> {
  const trimmed = value.trim()
  if (!trimmed) return {}
  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    return numericRecord(parsed)
  }
  const out: Record<string, number> = {}
  for (const part of splitList(trimmed)) {
    const [rawKey, rawValue] = part.split('=')
    const key = rawKey?.trim()
    const number = Number(rawValue?.trim())
    if (!key || !Number.isFinite(number)) {
      throw new Error('eval delta must be JSON or comma-separated key=value pairs')
    }
    out[key] = number
  }
  return out
}

function numericRecord(value: Record<string, unknown>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [key, raw] of Object.entries(value)) {
    const number = typeof raw === 'number' ? raw : Number(raw)
    if (!Number.isFinite(number)) throw new Error('eval delta JSON values must be numbers')
    out[key] = number
  }
  return out
}
