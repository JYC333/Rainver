import { sourceWorkPath } from '../agent_work/workLinks'
import { useCallback, useEffect, useState, useRef, useSyncExternalStore } from 'react'
import { useMountedSession } from '../../hooks/useMountedSession'
import { registerInMemoryResidue, sessionEpoch } from '../../lib/sessionResidue'
import { useParams } from 'react-router-dom'
import { SpaceLink as Link } from '../../core/spaceNav'
import { ArrowLeft } from 'lucide-react'
import { toast } from 'sonner'
import { activityApi } from '../../api/client'
import { useSpace } from '../../contexts/SpaceContext'
import { errMsg, isNotFoundError } from '../../lib/utils'
import type { ActivityInboxRecord } from '../../types/api'
import { Card } from '../../components/ui/card'
import { Button } from '../../components/ui/button'
import { Badge } from '../../components/ui/badge'
import { CaptureRelocationDialog } from '../../components/CaptureRelocationDialog'
import { Skeleton } from '../../components/ui/skeleton'
import { EmptyState } from '../../components/ui/empty-state'
import { ContentAccessControl } from '../../components/ContentAccessControl'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'
import { proposalTitle } from '../memory/proposalTitle'
import { ActivityRecordBadges } from './ActivityRecordBadges'
import { activityDestination, activityText, hasOperationalAlertTarget, isActivityPointer, readActivityPointers } from './activityPointers'

export default function ActivityDetailPage() {
  const { activityId = '' } = useParams()
  const { activeSpaceId, userId } = useSpace()
  const epoch = useSyncExternalStore(registerInMemoryResidue, sessionEpoch)
  return <ActivityDetail key={JSON.stringify([epoch, userId, activeSpaceId, activityId])} activityId={activityId} />
}

function ActivityDetail({ activityId }: { activityId: string }) {
  const inScope = useMountedSession()
  const readVersion = useRef(0)
  const { t } = useAppTranslation()
  const { activeSpaceId, activeSpaceName } = useSpace()
  const [row, setRow] = useState<ActivityInboxRecord | null>(null)
  const [loading, setLoading] = useState(true)
  const [consolidating, setConsolidating] = useState(false)
  const [generatedProposals, setGeneratedProposals] = useState<Awaited<ReturnType<typeof activityApi.consolidate>> | null>(null)
  const [relocating, setRelocating] = useState(false)

  const load = useCallback(async (afterConsolidate = false) => {
    if (!inScope()) return
    const version = ++readVersion.current
    const current = () => inScope() && version === readVersion.current
    if (!activityId || !activeSpaceId) {
      setRow(null)
      setLoading(false)
      return
    }
    if (!afterConsolidate) setLoading(true)
    try {
      const record = await activityApi.get(activityId, { spaceId: activeSpaceId })
      if (current()) setRow(record)
    } catch (e) {
      if (!current() || afterConsolidate) return
      if (!isNotFoundError(e)) toast.error(errMsg(e))
      setRow(null)
    } finally {
      if (current()) setLoading(false)
    }
  }, [activityId, activeSpaceId, inScope])

  useEffect(() => { void load() }, [load])

  async function doConsolidate() {
    if (!activityId || !inScope()) return
    setConsolidating(true)
    setGeneratedProposals(null)
    try {
      const proposals = await activityApi.consolidate(activityId)
      if (!inScope()) return
      setGeneratedProposals(proposals)
      if (proposals.length > 0) {
        toast.success(t('activity_ui.detail.generated', { count: proposals.length }))
        // Refresh the record so its status updates to proposals_generated
        await load(true)
      } else {
        toast.info(t('activity_ui.detail.none_generated_toast'))
      }
    } catch (e) {
      if (inScope()) toast.error(errMsg(e))
    } finally {
      if (inScope()) setConsolidating(false)
    }
  }

  const pointers = row ? readActivityPointers(row) : null
  const operationalAlert = row && hasOperationalAlertTarget(row)
  const readOnlyPointer = row && (isActivityPointer(row) || operationalAlert)
  const destination = row && pointers && readOnlyPointer ? activityDestination(row, pointers) : null
  return (
    <div className="p-6 space-y-6 max-w-3xl">
      <Button variant="ghost" size="sm" asChild>
        <Link to="/activity"><ArrowLeft className="size-4 mr-1" />{t('activity_ui.detail.back_to_inbox')}</Link>
      </Button>

      {loading && <Skeleton className="h-40 w-full" />}

      {!loading && !row && (
        <EmptyState
          title={activeSpaceId ? t('activity_ui.detail.not_found_title') : t('activity_ui.detail.no_space_title')}
          description={activeSpaceId
            ? t('activity_ui.detail.not_found_description')
            : t('activity_ui.detail.no_space_description')}
          action={
            <Button variant="ghost" asChild>
              <Link to="/activity">{t('activity_ui.detail.back_link')}</Link>
            </Button>
          }
        />
      )}

      {!loading && row && pointers && (
        <>
        <Card className="p-5 space-y-4">
          <div className="flex flex-wrap justify-between gap-2">
            <h1 className="text-lg font-semibold tracking-tight">{activityText(row, t).title ?? row.source_type}</h1>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted-foreground">{formatDateTime(row.created_at)}</span>
              <ContentAccessControl resourceType="activity" resourceId={row.id} ownerUserId={row.owner_user_id ?? row.user_id} />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">{t('activity_ui.detail.viewing', { space: activeSpaceName ?? activeSpaceId ?? t('activity_ui.detail.no_space_selected') })}</p>
          <div className="flex flex-wrap gap-1.5 items-center">
            <ActivityRecordBadges record={row} pointers={pointers} />
            {row.source_run_id && (
              <Link to={sourceWorkPath(row.source_run_id)} className="text-xs text-accent-foreground hover:underline">
                {t('work_ui.view_source')}
              </Link>
            )}
          </div>
          <p className="text-sm whitespace-pre-wrap">{activityText(row, t).content}</p>
          {destination && (
            <Button size="sm" variant="outline" asChild>
              <Link to={destination.path}>{t(destination.label)}</Link>
            </Button>
          )}
          {!operationalAlert && !destination && row.metadata_json && Object.keys(row.metadata_json).length > 0 && (
            <pre className="text-xs bg-muted/50 rounded-md p-3 overflow-auto max-h-64">
              {JSON.stringify(row.metadata_json, null, 2)}
            </pre>
          )}
          {/* Only a capture that was projected into a note has an anchor to
              relocate by; anything else has nothing to extract. */}
          {Boolean((row.metadata_json as { marginalia?: { block_id?: string } } | null)?.marginalia?.block_id) && (
            <div className="pt-2 border-t border-border">
              <Button size="sm" variant="outline" onClick={() => setRelocating(true)}>
                {t('activity_ui.detail.relocate')}
              </Button>
              <p className="text-xs text-muted-foreground mt-1">
                {t('activity_ui.detail.relocate_hint')}
              </p>
              <CaptureRelocationDialog
                activityId={row.id}
                projectId={row.project_id ?? null}
                open={relocating}
                onOpenChange={setRelocating}
                onRelocated={() => load()}
              />
            </div>
          )}
          {!readOnlyPointer && (row.status === 'raw' || row.status === 'processed') && (
            <div className="pt-2 border-t border-border">
              <Button
                size="sm"
                variant="secondary"
                disabled={consolidating}
                onClick={doConsolidate}
              >
                {consolidating ? t('activity_ui.detail.generating') : t('activity_ui.detail.generate_proposals')}
              </Button>
              <p className="text-xs text-muted-foreground mt-1">
                {t('activity_ui.detail.generate_hint')}
              </p>
            </div>
          )}
        </Card>

        {generatedProposals !== null && (
          generatedProposals.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {t('activity_ui.detail.none_generated')}
            </p>
          ) : (
            <div className="space-y-2">
              <p className="text-sm font-medium">{t('activity_ui.detail.generated_heading')}</p>
              {generatedProposals.map(p => (
                <div key={p.id} className="flex items-center gap-2 text-sm">
                  <Badge variant="secondary" className="shrink-0">{p.proposal_type}</Badge>
                  <Link to={`/proposals/${p.id}`} className="text-accent-foreground hover:underline truncate">
                    {proposalTitle(p.proposed_title, p.title_parts)}
                  </Link>
                </div>
              ))}
              <Link
                to="/proposals?status=pending"
                className="text-xs text-accent-foreground hover:underline block mt-1"
              >
                {t('activity_ui.detail.view_pending')}
              </Link>
            </div>
          )
        )}
        </>
      )}
    </div>
  )
}
