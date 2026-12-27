import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { focusAreasApi } from '../../api/client'
import { Select } from '../../components/ui/select'
import { useSpace } from '../../contexts/SpaceContext'
import { spacePath } from '../../core/spacePath'
import { SpaceLink } from '../../core/spaceNav'
import { errMsg } from '../../lib/utils'
import { useAppTranslation } from '../../i18n'
import type { FocusArea } from '../../types/api'

/** Classification is navigation only; the owning endpoint checks every write. */
export function FocusAreaField({
  sourceSpaceId,
  targetKind,
  targetId,
  focusAreaId,
  canEdit,
  compact = false,
  hideLabel = false,
  onChanged,
}: {
  sourceSpaceId?: string
  targetKind: 'object' | 'project'
  targetId: string
  focusAreaId: string | null | undefined
  compact?: boolean
  hideLabel?: boolean
  canEdit: boolean
  onChanged: (focusAreaId: string | null) => void
}) {
  const { t } = useAppTranslation()
  const space = useSpace()
  const activeSpaceId = sourceSpaceId ?? space.activeSpaceId
  const [areas, setAreas] = useState<FocusArea[]>([])
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let cancelled = false
    setAreas([])
    setFailed(false)
    if (!activeSpaceId) {
      setLoading(false)
      return () => { cancelled = true }
    }
    setLoading(true)
    // An archived Domain may still classify this item. Show its name, but
    // never offer it as a new destination (the server refuses that write).
    const request = sourceSpaceId ? focusAreasApi.list(true, { spaceId: sourceSpaceId }) : focusAreasApi.list(true)
    request.then((next) => {
      if (!cancelled) setAreas(next)
    }).catch(() => {
      if (!cancelled) setFailed(true)
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [activeSpaceId, sourceSpaceId])

  const value = focusAreaId ?? ''
  const options = [
    { value: '', label: t('focus_area.none') },
    ...areas.map((area) => ({
      value: area.id,
      label: area.archived_at ? t('focus_area.archived', { name: area.name }) : area.name,
      disabled: area.archived_at !== null,
    })),
  ]
  if (value && !areas.some((area) => area.id === value)) {
    options.push({ value, label: t('focus_area.unavailable'), disabled: true })
  }

  async function change(next: string) {
    if (next === value || !canEdit) return
    setSaving(true)
    try {
      if (targetKind === 'project') await focusAreasApi.setForProject(targetId, next || null)
      else if (sourceSpaceId) await focusAreasApi.setForObject(targetId, next || null, undefined, { spaceId: sourceSpaceId })
      else await focusAreasApi.setForObject(targetId, next || null)
      onChanged(next || null)
    } catch (error) {
      toast.error(errMsg(error))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
      {!hideLabel && <span>{t('focus_area.label')}</span>}
      {compact && !canEdit ? (
        <span>{options.find(option => option.value === value)?.label}</span>
      ) : (
        <Select
          ariaLabel={t('focus_area.label')}
          size="sm"
          variant={hideLabel ? 'ghost' : 'default'}
          className={compact ? 'w-32 max-w-full' : 'w-44 max-w-full'}
          options={options}
          value={value}
          onChange={(next) => { void change(next) }}
          disabled={!canEdit || loading || failed || saving || (!value && areas.every((area) => area.archived_at !== null))}
        />
      )}
      {canEdit && !loading && !failed && areas.every((area) => area.archived_at !== null) && (
        <SpaceLink to={spacePath(activeSpaceId, "/knowledge/domains")} className="inline-flex items-center text-accent-foreground hover:underline">{t('focus_area.create')}</SpaceLink>
      )}
      {failed && <span>{t('focus_area.load_failed')}</span>}
    </div>
  )
}
