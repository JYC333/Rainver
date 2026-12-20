import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Eye, History, ShieldCheck } from 'lucide-react'
import { toast } from 'sonner'
import { personalMemoryGrantsApi } from '../../api/client'
import { errMsg } from '../../lib/utils'
import type {
  PersonalMemoryGrantAuditResponse,
  PersonalMemoryGrantPreviewResponse,
  PersonalMemoryGrantResponse,
  PersonalMemoryGrantSafeMemoryFilter,
  Run,
  SpaceWithMembership,
} from '../../types/api'
import { Badge, StatusBadge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import {
  ConfirmDialog,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog'
import { Input } from '../../components/ui/input'
import { Label } from '../../components/ui/label'
import { Skeleton } from '../../components/ui/skeleton'
import { useAppTranslation } from '../../i18n'
import { formatDateTime } from '../../i18n/format'

function fmt(dt: string | null | undefined) {
  return dt ? formatDateTime(dt) : '—'
}

function clampInt(value: string, fallback: number, min: number, max: number) {
  const parsed = Number(value)
  if (!value.trim() || !Number.isFinite(parsed)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(parsed)))
}

function buildSafeMemoryFilter(maxItems: number): PersonalMemoryGrantSafeMemoryFilter {
  return { max_items: Math.max(1, Math.min(50, Math.trunc(maxItems))) }
}

function metadataFlag(meta: Record<string, unknown> | null | undefined, key: string): 'yes' | 'no' {
  return meta?.[key] === true ? 'yes' : 'no'
}

function latestGrantForRun(grants: PersonalMemoryGrantResponse[], runId: string) {
  let latest: PersonalMemoryGrantResponse | null = null
  let latestTime = -Infinity
  for (const grant of grants) {
    if (grant.target_run_id !== runId) continue
    const createdAt = Date.parse(grant.created_at)
    if (!latest || createdAt > latestTime) {
      latest = grant
      latestTime = createdAt
    }
  }
  return latest
}

interface PersonalContextPanelProps {
  run: Run
  currentUserId: string
  personalSpaceId: string | null
  spaces: SpaceWithMembership[]
  /** Ended work can no longer use a new grant; an existing one stays visible. */
  ended?: boolean
}

export function PersonalContextPanel({ run, currentUserId, personalSpaceId, spaces, ended = false }: PersonalContextPanelProps) {
  const { t } = useAppTranslation()
  const k = (key: string, values?: Record<string, unknown>) => t(`work_ui.personal.${key}`, values)
  const [grants, setGrants] = useState<PersonalMemoryGrantResponse[]>([])
  const [loading, setLoading] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const [creating, setCreating] = useState(false)
  const [revoking, setRevoking] = useState(false)
  const [preview, setPreview] = useState<PersonalMemoryGrantPreviewResponse | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [auditOpen, setAuditOpen] = useState(false)
  const [auditLoading, setAuditLoading] = useState(false)
  const [audit, setAudit] = useState<PersonalMemoryGrantAuditResponse | null>(null)
  const [revokeOpen, setRevokeOpen] = useState(false)
  const [maxItems, setMaxItems] = useState('20')
  const [expiresSeconds, setExpiresSeconds] = useState('3600')

  const executionSpace = spaces.find(s => s.id === run.space_id) ?? null
  const targetSpaceName = executionSpace?.name ?? '—'
  const isPersonalRun = Boolean(personalSpaceId && run.space_id === personalSpaceId) || executionSpace?.type === 'personal'
  const isInstructingUser = Boolean(run.instructed_by_user_id && run.instructed_by_user_id === currentUserId)
  const grant = useMemo(() => latestGrantForRun(grants, run.id), [grants, run.id])
  const canRevoke = Boolean(grant && grant.granting_user_id === currentUserId && ['active', 'consuming'].includes(grant.status))

  const loadGrants = useCallback(async () => {
    if (!run.id || !run.space_id) return
    setLoading(true)
    try {
      const list = await personalMemoryGrantsApi.listPersonalMemoryGrants({ target_space_id: run.space_id })
      setGrants(list.filter(g => g.target_run_id === run.id))
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setLoading(false)
    }
  }, [run.id, run.space_id])

  useEffect(() => {
    void loadGrants()
  }, [loadGrants])

  const previewRequest = useRef(0)

  async function previewGrant() {
    const request = ++previewRequest.current
    setPreviewing(true)
    setPreview(null)
    setPreviewError(null)
    try {
      const safeMaxItems = clampInt(maxItems, 20, 1, 50)
      const safeExpires = clampInt(expiresSeconds, 3600, 60, 86400)
      setMaxItems(String(safeMaxItems))
      setExpiresSeconds(String(safeExpires))
      const result = await personalMemoryGrantsApi.previewPersonalMemoryGrant({
        target_space_id: run.space_id,
        target_run_id: run.id,
        access_mode: 'summary_only',
        read_expires_in_seconds: safeExpires,
        memory_filter: buildSafeMemoryFilter(safeMaxItems),
      })
      if (request === previewRequest.current) setPreview(result)
    } catch (e) {
      if (request === previewRequest.current) setPreviewError(errMsg(e))
    } finally {
      setPreviewing(false)
    }
  }

  /** A preview answers one set of parameters; editing them withdraws it, so Allow never acts on parameters nobody previewed. */
  function changeParameter(set: (value: string) => void, value: string) {
    ++previewRequest.current
    set(value)
    setPreview(null)
    setPreviewError(null)
  }

  async function createGrant() {
    if (!preview?.eligible) return
    setCreating(true)
    try {
      const safeMaxItems = clampInt(maxItems, 20, 1, 50)
      const safeExpires = clampInt(expiresSeconds, 3600, 60, 86400)
      await personalMemoryGrantsApi.createPersonalMemoryGrant({
        target_space_id: run.space_id,
        target_run_id: run.id,
        access_mode: 'summary_only',
        read_expires_in_seconds: safeExpires,
        memory_filter: buildSafeMemoryFilter(safeMaxItems),
      })
      toast.success(k('allowed'))
      setPreview(null)
      await loadGrants()
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setCreating(false)
    }
  }

  async function revokeGrant() {
    if (!grant) return
    setRevoking(true)
    try {
      await personalMemoryGrantsApi.revokePersonalMemoryGrant(grant.id)
      toast.success(k('revoke_done'))
      await loadGrants()
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setRevoking(false)
    }
  }

  async function openAudit() {
    if (!grant) return
    setAuditOpen(true)
    setAuditLoading(true)
    try {
      setAudit(await personalMemoryGrantsApi.getPersonalMemoryGrantAudit(grant.id))
    } catch (e) {
      toast.error(errMsg(e))
      setAudit(null)
    } finally {
      setAuditLoading(false)
    }
  }

  if (isPersonalRun || (ended && !grant)) return null
  const fact = (label: string, value: string) => <p><span className="text-muted-foreground">{k(label)}</span><br /><span>{value}</span></p>
  const access = (mode: string) => mode === 'summary_only' ? k('access_summary') : mode
  return (
    <Card className="p-4 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold flex items-center gap-2">
            <ShieldCheck className="size-4 text-accent-foreground" />
            {k('title')}
          </h2>
          <p className="text-xs text-muted-foreground mt-1">{k('description')}</p>
        </div>
        {grant && <StatusBadge status={grant.status} />}
      </div>

      {loading ? (
        <Skeleton className="h-24 w-full" />
      ) : grant ? (
        <div className="space-y-3">
          <div className="grid gap-2 text-sm sm:grid-cols-2">
            {fact('access', access(grant.access_mode))}
            {fact('expires', fmt(grant.read_expires_at))}
            {fact('space', targetSpaceName)}
            {fact('created', fmt(grant.created_at))}
            {grant.revoked_at && fact('revoked', fmt(grant.revoked_at))}
            {grant.used_at && fact('used', fmt(grant.used_at))}
          </div>
          <div className="flex flex-wrap gap-2">
            {canRevoke && (
              <Button type="button" size="sm" variant="destructive" disabled={revoking} onClick={() => setRevokeOpen(true)}>{k('revoke')}</Button>
            )}
            <Button type="button" size="sm" variant="outline" onClick={openAudit}>
              <History className="size-3.5" />
              {k('audit')}
            </Button>
          </div>
        </div>
      ) : !isInstructingUser ? (
        <p className="text-sm text-muted-foreground">{k('owner_only')}</p>
      ) : (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">{k('explain')}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Label className="text-xs">{k('max_items')}</Label>
              <Input type="number" min={1} max={50} value={maxItems} aria-label={k('max_items')} onChange={e => changeParameter(setMaxItems, e.target.value)} />
            </div>
            <div>
              <Label className="text-xs">{k('expiry_seconds')}</Label>
              <Input type="number" min={60} max={86400} value={expiresSeconds} aria-label={k('expiry_seconds')} onChange={e => changeParameter(setExpiresSeconds, e.target.value)} />
            </div>
          </div>
          <Button type="button" variant="secondary" disabled={previewing} onClick={previewGrant}>
            <Eye className="size-4" />
            {k(previewing ? 'previewing' : 'preview')}
          </Button>
          {previewError && (
            <div className="rounded-md border border-destructive/25 bg-destructive/5 p-3 text-sm text-destructive">{previewError}</div>
          )}
          {preview && (
            <div className="rounded-md border border-border bg-muted/20 p-3 space-y-3">
              <p className="text-xs text-muted-foreground">{k('preview_note')}</p>
              <div className="flex flex-wrap gap-1.5 items-center">
                <Badge variant={preview.eligible ? 'success' : 'destructive'}>{k(preview.eligible ? 'eligible' : 'ineligible')}</Badge>
                <Badge variant="secondary">{access(preview.access_mode)}</Badge>
              </div>
              <div className="grid gap-2 text-sm sm:grid-cols-2">
                {fact('space', targetSpaceName)}
                {fact('expires', fmt(preview.proposed_read_expires_at))}
                {fact('max_items', String(preview.max_items ?? maxItems))}
                {preview.excluded_sensitivity_levels.length > 0 && fact('excluded', preview.excluded_sensitivity_levels.join(', '))}
              </div>
              {preview.warnings.length > 0 && (
                <div className="text-xs text-warning space-y-1">
                  {preview.warnings.map(w => <p key={w}>{w}</p>)}
                </div>
              )}
              <div className="rounded-md border border-warning/25 bg-warning/5 p-3 text-xs text-muted-foreground">{k('warning')}</div>
              <Button type="button" disabled={!preview.eligible || creating} onClick={createGrant}>{k(creating ? 'allowing' : 'allow')}</Button>
            </div>
          )}
        </div>
      )}

      <ConfirmDialog
        open={revokeOpen}
        onOpenChange={setRevokeOpen}
        title={k('revoke')}
        description={k('revoke_hint')}
        confirmLabel={k('revoke')}
        onConfirm={revokeGrant}
      />

      <Dialog open={auditOpen} onOpenChange={setAuditOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{k('audit_title')}</DialogTitle>
            <DialogDescription>{k('audit_hint')}</DialogDescription>
          </DialogHeader>
          {auditLoading ? (
            <Skeleton className="h-32 w-full" />
          ) : !audit ? (
            <p className="text-sm text-muted-foreground">{k('audit_failed')}</p>
          ) : (
            <div className="max-h-[420px] overflow-y-auto space-y-3 pr-1">
              {audit.events.length === 0 ? (
                <p className="text-sm text-muted-foreground">{k('audit_empty')}</p>
              ) : audit.events.map(event => (
                <div key={event.id} className="rounded-md border border-border p-3 space-y-1 text-xs">
                  <p className="font-medium">{k('audit_event')} · {fmt(event.created_at)}</p>
                  <p className="text-muted-foreground">{k('raw_included', { value: k(metadataFlag(event.metadata_json, 'raw_private_memory_included')) })}</p>
                  <p className="text-muted-foreground">{k('summary_saved', { value: k(metadataFlag(event.metadata_json, 'personal_summary_persisted')) })}</p>
                </div>
              ))}
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setAuditOpen(false)}>{k('close')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  )
}
