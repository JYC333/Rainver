import { useCallback, useEffect, useState } from 'react'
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

export default function ActivityDetailPage() {
  const { activityId = '' } = useParams()
  const { t } = useAppTranslation()
  const { activeSpaceId, activeSpaceName } = useSpace()
  const [row, setRow] = useState<ActivityInboxRecord | null>(null)
  const [loading, setLoading] = useState(true)
  const [consolidating, setConsolidating] = useState(false)
  const [generatedProposals, setGeneratedProposals] = useState<Awaited<ReturnType<typeof activityApi.consolidate>> | null>(null)
  const [relocating, setRelocating] = useState(false)

  const load = useCallback(async () => {
    if (!activityId) return
    if (!activeSpaceId) {
      setRow(null)
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      setRow(await activityApi.get(activityId, { spaceId: activeSpaceId }))
    } catch (e) {
      if (!isNotFoundError(e)) toast.error(errMsg(e))
      setRow(null)
    } finally {
      setLoading(false)
    }
  }, [activityId, activeSpaceId])

  useEffect(() => { void load() }, [load])

  async function doConsolidate() {
    if (!activityId) return
    setConsolidating(true)
    setGeneratedProposals(null)
    try {
      const proposals = await activityApi.consolidate(activityId)
      setGeneratedProposals(proposals)
      if (proposals.length > 0) {
        toast.success(t('activity_ui.detail.generated', { count: proposals.length }))
        // Refresh the record so its status updates to proposals_generated
        const updated = await activityApi.get(activityId, { spaceId: activeSpaceId ?? undefined }).catch(() => null)
        if (updated) setRow(updated)
      } else {
        toast.info(t('activity_ui.detail.none_generated_toast'))
      }
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setConsolidating(false)
    }
  }

  const operationalAlert = row?.source_type === 'operational_alert' && row.target_path !== undefined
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

      {!loading && row && (
        <>
        <Card className="p-5 space-y-4">
          <div className="flex flex-wrap justify-between gap-2">
            <h1 className="text-lg font-semibold tracking-tight">{row.title ?? row.source_type}</h1>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted-foreground">{formatDateTime(row.created_at)}</span>
              <ContentAccessControl resourceType="activity" resourceId={row.id} ownerUserId={row.owner_user_id ?? row.user_id} />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">{t('activity_ui.detail.viewing', { space: activeSpaceName ?? activeSpaceId ?? t('activity_ui.detail.no_space_selected') })}</p>
          <div className="flex flex-wrap gap-1.5 items-center">
            <Badge variant="secondary">{t(`activity_ui.source_type.${row.source_type}`, { defaultValue: row.source_type })}</Badge>
            <Badge variant="outline">{t(`activity_ui.status.${row.status}`, { defaultValue: row.status })}</Badge>
            {row.source_run_id && (
              <Link to={`/runs/${row.source_run_id}`} className="text-xs text-accent-foreground hover:underline">
                {t('activity_ui.detail.open_run')}
              </Link>
            )}
          </div>
          <p className="text-sm whitespace-pre-wrap">{row.content}</p>
          {operationalAlert && row.target_path && (
            <Button size="sm" variant="outline" asChild>
              <Link to={row.target_path}>{t('activity_ui.queue.open_destination')}</Link>
            </Button>
          )}
          {!operationalAlert && row.metadata_json && Object.keys(row.metadata_json).length > 0 && (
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
                onRelocated={load}
              />
            </div>
          )}
          {!operationalAlert && (row.status === 'raw' || row.status === 'processed') && (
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
