import { useEffect, useMemo, useState, type ReactElement, type ReactNode } from 'react'
import { ExternalLink, Save, Share2, Shield } from 'lucide-react'
import { SpaceLink as Link } from '../core/spaceNav'
import { spacePath } from '../core/navigation'
import { useAppTranslation } from '../i18n'
import { useSpaceLabel } from '../core/useSpaceLabel'
import { toast } from 'sonner'
import type { PublicationResourceType } from '@rainver/protocol'
import { contentAccessApi, publicationsApi, spacesApi } from '../api/client'
import { useSpace } from '../contexts/SpaceContext'
import { errMsg } from '../lib/utils'
import type {
  ContentAccessLevel,
  ContentAccessLogEntry,
  ContentAccessPolicy,
  ContentDemotionDisclosure,
  ContentVisibility,
  SpaceMember,
} from '../types/api'
import { Badge } from './ui/badge'
import { Button } from './ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from './ui/dialog'
import { Label } from './ui/label'
import { Skeleton } from './ui/skeleton'
import { formatDateTime } from '../i18n/format'

interface ContentAccessControlProps {
  resourceType: string
  resourceId: string
  ownerUserId: string | null
  /**
   * Called with the saved policy. A Memory access change writes a new version,
   * so its `resource_id` is the new head's id.
   */
  onUpdated?: (policy: ContentAccessPolicy) => void
  /** The resource's Space where the page is not inside it; the Space of the page otherwise. */
  spaceId?: string
  /** Shown to a reader who may not manage its access. */
  fallback?: ReactNode
  /** The control that opens it, in place of the ordinary button. */
  trigger?: ReactElement
}

const ACCESS_OPTIONS: ContentAccessLevel[] = ['full', 'summary']

const PUBLICATION_RESOURCE_TYPES = new Set<string>(['artifact', 'memory', 'space_object', 'task'])

function publicationResourceType(value: string): PublicationResourceType | null {
  return PUBLICATION_RESOURCE_TYPES.has(value) ? value as PublicationResourceType : null
}

export function ContentAccessControl({
  resourceType,
  resourceId,
  ownerUserId,
  onUpdated,
  spaceId,
  fallback = null,
  trigger,
}: ContentAccessControlProps) {
  const { t } = useAppTranslation()
  const spaceLabel = useSpaceLabel()
  const { activeSpaceId: pageSpaceId, spaces = [], userId = '' } = useSpace()
  const activeSpaceId = spaceId ?? pageSpaceId
  const scope = useMemo(() => activeSpaceId ? { spaceId: activeSpaceId } : undefined, [activeSpaceId])
  const [open, setOpen] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [policy, setPolicy] = useState<ContentAccessPolicy | null>(null)
  const [members, setMembers] = useState<SpaceMember[]>([])
  const [visibility, setVisibility] = useState<ContentVisibility>('private')
  const [projectId, setProjectId] = useState<string | null>(null)
  const [accessLevel, setAccessLevel] = useState<ContentAccessLevel>('full')
  const [selectedUsers, setSelectedUsers] = useState<Set<string>>(new Set())
  const [grantLevels, setGrantLevels] = useState<Record<string, ContentAccessLevel>>({})
  const [targetSpaces, setTargetSpaces] = useState<Set<string>>(new Set())
  const [demotionDisclosure, setDemotionDisclosure] = useState<ContentDemotionDisclosure | null>(null)
  const [accessLogs, setAccessLogs] = useState<ContentAccessLogEntry[] | null>(null)

  const activeSpace = spaces.find(space => space.id === activeSpaceId)
  const role = activeSpace?.role
  const oversightMode = activeSpace?.oversight_mode ?? 'none'
  // Only its owner decides who reads a Memory entry; a Space owner or admin
  // manages everything else here.
  const canManage = ownerUserId === userId
    || (resourceType !== 'memory' && (role === 'owner' || role === 'admin'))
  const publishableType = publicationResourceType(resourceType)
  const canPublish = ownerUserId === userId && publishableType !== null
  const availableTargets = useMemo(
    () => spaces.filter(space => space.id !== activeSpaceId),
    [spaces, activeSpaceId],
  )

  useEffect(() => {
    if (!open || !activeSpaceId || !canManage) return
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    // What was on screen last time — possibly an edit that was never saved,
    // possibly another resource's policy — is not this resource's current
    // policy. Nothing is editable or saveable until this load has answered.
    setPolicy(null)
    Promise.all([
      contentAccessApi.get(resourceType, resourceId, scope),
      spacesApi.members(activeSpaceId, scope),
    ]).then(([nextPolicy, nextMembers]) => {
      if (cancelled) return
      setPolicy(nextPolicy)
      setMembers(nextMembers)
      setVisibility(nextPolicy.visibility)
      setProjectId(nextPolicy.project_id)
      setAccessLevel(nextPolicy.access_level)
      setSelectedUsers(new Set(nextPolicy.grants.map(grant => grant.user_id)))
      setGrantLevels(Object.fromEntries(nextPolicy.grants.map(grant => [grant.user_id, grant.access_level])))
      setDemotionDisclosure(null)
      setAccessLogs(null)
    }).catch(error => {
      if (!cancelled) setLoadError(errMsg(error))
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [open, activeSpaceId, scope, canManage, resourceType, resourceId, loadAttempt])

  if (!canManage || !activeSpaceId) return fallback

  function toggleUser(memberId: string) {
    setSelectedUsers(current => {
      const next = new Set(current)
      if (next.has(memberId)) next.delete(memberId)
      else next.add(memberId)
      return next
    })
    setGrantLevels(current => ({ ...current, [memberId]: current[memberId] ?? 'full' }))
  }

  function toggleTarget(targetId: string) {
    setTargetSpaces(current => {
      const next = new Set(current)
      if (next.has(targetId)) next.delete(targetId)
      else next.add(targetId)
      return next
    })
  }

  async function savePolicy() {
    setSaving(true)
    try {
      const demoting = policy ? narrowsVisibility(policy.visibility, visibility) : false
      if (demoting && demotionDisclosure?.target_visibility !== visibility) {
        const disclosure = await contentAccessApi.discloseDemotion(
          resourceType,
          resourceId,
          visibility as Exclude<ContentVisibility, 'space_shared'>,
          undefined,
          scope,
        )
        setDemotionDisclosure(disclosure)
        toast.info(t('access_ui.review_exposure'))
        return
      }
      const updated = await contentAccessApi.update(resourceType, resourceId, {
        visibility,
        access_level: accessLevel,
        project_id: projectId,
        grants: visibility === 'selected_users' || visibility === 'space_shared'
          ? [...selectedUsers].map(memberId => ({
            user_id: memberId,
            access_level: grantLevels[memberId] ?? 'full',
          }))
          : [],
        ...(demoting && demotionDisclosure
          ? { demotion_confirmation_id: demotionDisclosure.confirmation_id }
          : {}),
      }, undefined, scope)
      setPolicy(updated)
      setDemotionDisclosure(null)
      toast.success(t('access_ui.updated'))
      onUpdated?.(updated)
    } catch (error) {
      toast.error(errMsg(error))
    } finally {
      setSaving(false)
    }
  }

  async function loadAccessLogs() {
    try {
      const page = await contentAccessApi.accessLogs(resourceType, resourceId, scope)
      setAccessLogs(page.items)
    } catch (error) {
      toast.error(errMsg(error))
    }
  }

  async function publish() {
    if (targetSpaces.size === 0 || !publishableType) return
    setPublishing(true)
    try {
      await publicationsApi.create({
        resource_type: publishableType,
        resource_id: resourceId,
        target_space_ids: [...targetSpaces],
      }, undefined, scope)
      setTargetSpaces(new Set())
      toast.success(t('access_ui.published'))
    } catch (error) {
      toast.error(errMsg(error))
    } finally {
      setPublishing(false)
    }
  }

  const grantableMembers = members.filter(member => member.user_id !== policy?.owner_user_id)
  const invalidPolicy = visibility === 'selected_users' && selectedUsers.size === 0
  const hasProjectScope = Boolean(policy?.project_id)

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        {trigger ?? <Button size="sm" variant="outline">
          <Shield className="size-3.5" /> {t('access_ui.open')}
        </Button>}
      </DialogTrigger>
      <DialogContent aria-describedby={undefined} className="max-w-2xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t('access_ui.title')}</DialogTitle>
        </DialogHeader>

        {!loading && loadError !== null ? (
          <div className="space-y-2">
            <p role="alert">{t('access_ui.load_failed')} {loadError}</p>
            <Button size="sm" variant="outline" onClick={() => setLoadAttempt(attempt => attempt + 1)}>{t('access_ui.try_again')}</Button>
          </div>
        ) : loading || !policy ? (
          <div className="space-y-3">
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : (
          <div className="space-y-6">
            <section className="space-y-3">
              <Label>{t('access_ui.sharing')}</Label>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3" role="group" aria-label={t('access_ui.sharing_scope')}>
                <Button type="button" variant={visibility === 'private' ? 'secondary' : 'outline'} onClick={() => setVisibility('private')}>
                  {t('access_ui.only_me')}
                </Button>
                <Button type="button" disabled={!hasProjectScope} variant={visibility === 'space_shared' && projectId !== null ? 'secondary' : 'outline'} onClick={() => { setVisibility('space_shared'); setProjectId(policy?.project_id ?? null) }}>
                  {t('access_ui.in_project')}
                </Button>
                <Button type="button" variant={visibility === 'space_shared' && projectId === null ? 'secondary' : 'outline'} onClick={() => { setVisibility('space_shared'); setProjectId(null) }}>
                  {t('access_ui.whole_space')}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                {t('access_ui.scope_hint')}
              </p>
              {oversightMode !== 'none' && visibility !== 'space_shared' && (
                <p className="text-xs text-muted-foreground">
                  {t('access_ui.oversight', { mode: oversightMode })}
                </p>
              )}
            </section>

            <section className="space-y-2">
              <Label>{t('access_ui.explicit_share')}</Label>
              <Button type="button" variant={visibility === 'selected_users' ? 'secondary' : 'outline'} onClick={() => setVisibility('selected_users')}>
                {t('access_ui.selected_people')}
              </Button>
            </section>

            {ownerUserId === userId && (
              <section className="space-y-3 border-t border-border pt-5">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <Label>{t('access_ui.history')}</Label>
                    <p className="mt-1 text-xs text-muted-foreground">{t('access_ui.history_hint')}</p>
                  </div>
                  <Button type="button" size="sm" variant="outline" onClick={() => void loadAccessLogs()}>{t('access_ui.load')}</Button>
                </div>
                {accessLogs && (
                  <div className="space-y-2 rounded-md border border-border p-3">
                    {accessLogs.length === 0 && <p className="text-sm text-muted-foreground">{t('access_ui.no_reads')}</p>}
                    {accessLogs.map(log => (
                      <div key={log.id} className="flex flex-wrap justify-between gap-2 text-sm">
                        <span>{log.viewer_display_name} · {log.access_type}</span>
                        <span className="text-xs text-muted-foreground">{formatDateTime(log.accessed_at)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {demotionDisclosure && demotionDisclosure.target_visibility === visibility && (
              <section className="space-y-3 rounded-md border border-warning/40 bg-warning/5 p-4">
                <div>
                  <Label>{t('access_ui.exposed')}</Label>
                  <p className="mt-1 text-xs text-muted-foreground">{t('access_ui.exposed_hint')}</p>
                </div>
                <ExposureList title={t('access_ui.readers')} empty={t('access_ui.no_reads')} items={demotionDisclosure.exposure.readers.map(reader => ({
                  key: reader.user_id,
                  label: t('access_ui.reader_count', { name: reader.display_name, count: reader.access_count }),
                  link: spacePath(activeSpaceId, reader.link),
                }))} />
                <ExposureList title={t('access_ui.consumers')} empty={t('access_ui.consumers_empty')} items={demotionDisclosure.exposure.consuming_runs.map(run => ({
                  key: run.run_id,
                  label: run.title,
                  link: spacePath(activeSpaceId, run.link),
                }))} />
                <ExposureList title={t('access_ui.derived')} empty={t('access_ui.derived_empty')} items={demotionDisclosure.exposure.shared_derived_outputs.map(output => ({
                  key: `${output.resource_type}:${output.id}`,
                  label: `${output.title} (${output.visibility})`,
                  link: spacePath(activeSpaceId, output.link),
                }))} />
              </section>
            )}

            <section className="space-y-3">
              <Label>{t('access_ui.disclosure')}</Label>
              <div className="inline-grid grid-cols-2 gap-2" role="group" aria-label={t('access_ui.disclosure_level')}>
                {ACCESS_OPTIONS.map(option => (
                  <Button
                    key={option}
                    type="button"
                    variant={accessLevel === option ? 'secondary' : 'outline'}
                    onClick={() => setAccessLevel(option)}
                  >
                    {t(`access_ui.${option}`)}
                  </Button>
                ))}
              </div>
            </section>

            <section className="space-y-2">
              <Label>{t('access_ui.scope')}</Label>
              <div className="flex flex-wrap gap-2">
                <Badge variant="outline">{t('access_ui.space')}</Badge>
                {policy.project_folder_id && <Badge variant="outline">{t('access_ui.project_folder')}</Badge>}
                {policy.project_id && <Badge variant="outline">{t('access_ui.project')}</Badge>}
              </div>
            </section>

            {(visibility === 'selected_users' || (visibility === 'space_shared' && accessLevel === 'summary')) && (
              <section className="space-y-2">
                <Label>{t('access_ui.members')}</Label>
                {visibility === 'space_shared' && (
                  <p className="text-xs text-muted-foreground">
                    {t('access_ui.upgrade_hint')}
                  </p>
                )}
                <div className="max-h-56 divide-y divide-border overflow-y-auto border border-border rounded-md">
                  {grantableMembers.map(member => {
                    const selected = selectedUsers.has(member.user_id)
                    return (
                      <div key={member.user_id} className="flex flex-wrap items-center gap-3 px-3 py-2">
                        <label className="flex min-w-0 flex-1 items-center gap-2 text-sm">
                          <input
                            type="checkbox"
                            checked={selected}
                            onChange={() => toggleUser(member.user_id)}
                            className="size-4"
                          />
                          <span className="truncate">{member.display_name || member.email}</span>
                        </label>
                        {selected && (
                          <div className="flex gap-1" role="group" aria-label={t('access_ui.member_level', { name: member.display_name })}>
                            {ACCESS_OPTIONS.map(option => (
                              <Button
                                key={option}
                                type="button"
                                size="sm"
                                variant={(grantLevels[member.user_id] ?? 'full') === option ? 'secondary' : 'ghost'}
                                onClick={() => setGrantLevels(current => ({ ...current, [member.user_id]: option }))}
                              >
                                {t(`access_ui.${option}`)}
                              </Button>
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  })}
                  {grantableMembers.length === 0 && (
                    <p className="px-3 py-4 text-sm text-muted-foreground">{t('access_ui.no_members')}</p>
                  )}
                </div>
              </section>
            )}

            {canPublish && (
              <section className="space-y-3 border-t border-border pt-5">
                <Label>{t('access_ui.publish_to')}</Label>
                <div className="grid gap-2 sm:grid-cols-2">
                  {availableTargets.map(space => (
                    <label key={space.id} className="flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm">
                      <input
                        type="checkbox"
                        checked={targetSpaces.has(space.id)}
                        onChange={() => toggleTarget(space.id)}
                        className="size-4"
                      />
                      <span className="truncate">{spaceLabel(space.id) ?? space.name}</span>
                    </label>
                  ))}
                  {availableTargets.length === 0 && (
                    <p className="text-sm text-muted-foreground">{t('access_ui.no_spaces')}</p>
                  )}
                </div>
                <Button type="button" variant="outline" disabled={publishing || targetSpaces.size === 0} onClick={publish}>
                  <Share2 className="size-4" />{t(publishing ? 'access_ui.publishing' : 'access_ui.publish')}
                </Button>
              </section>
            )}
          </div>
        )}

        <DialogFooter>
          <Button variant="ghost" onClick={() => setOpen(false)}>{t('access_ui.close')}</Button>
          <Button disabled={loading || !policy || saving || invalidPolicy} onClick={savePolicy}>
            <Save className="size-4" />{t(saving ? 'access_ui.saving' : demotionDisclosure?.target_visibility === visibility ? 'access_ui.confirm' : 'access_ui.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ExposureList({ title, empty, items }: {
  title: string
  empty: string
  items: Array<{ key: string; label: string; link: string }>
}) {
  return (
    <div className="space-y-1">
      <p className="text-xs font-medium">{title}</p>
      {items.length === 0 ? <p className="text-xs text-muted-foreground">{empty}</p> : items.map(item => (
        <Link key={item.key} to={item.link} className="flex items-center gap-1 text-xs text-accent-foreground hover:underline">
          {item.label}<ExternalLink className="size-3" />
        </Link>
      ))}
    </div>
  )
}

function narrowsVisibility(current: ContentVisibility, requested: ContentVisibility) {
  const rank: Record<ContentVisibility, number> = { private: 0, selected_users: 1, space_shared: 2 }
  return rank[requested] < rank[current]
}
