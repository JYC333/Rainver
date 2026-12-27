import { useMemo, useState } from 'react'
import { useSpace } from '../../contexts/SpaceContext'
import { useAppTranslation } from '../../i18n'
import { Button } from '../../components/ui/button'
import { SearchableSelect, type SearchableSelectOption } from '../../components/ui/searchable-select'
import { useProjectChoices, type ProjectChoice } from './projectChoices'
import { useSpaceLabel } from '../../core/useSpaceLabel'

/**
 * The Project filter: search and choose a Project by name. The choice is
 * applied as the exact Project id the attention list already filters on.
 * With a Space filter it lists that Space's Projects; without one, the
 * Projects of every Space the person belongs to. Each option names its
 * source Space (with the same distinct label as the Space filter, so
 * same-named Spaces differ too) and the viewer's access, so Projects with the
 * same name stay distinguishable.
 */
export function ProjectFilter({ spaceId, value, onChange, placement }: {
  placement?: boolean
  spaceId?: string
  value: ProjectChoice | null
  onChange: (choice: ProjectChoice | null) => void
}) {
  const { t, locale } = useAppTranslation()
  const { spaces } = useSpace()
  const [open, setOpen] = useState(false)
  const scope = useMemo(() => spaceId ? [spaceId] : spaces.map(space => space.id), [spaceId, spaces])
  const { bySpace, retry } = useProjectChoices(scope, open)
  const spaceLabel = useSpaceLabel()
  const spaceName = (id: string) => spaceLabel(id) ?? t('agent_work.source_space')
  const describe = (choice: ProjectChoice) => [spaceName(choice.spaceId), t(`agent_work.project_access.${choice.access}`), choice.archived && t('agent_work.project_archived')]
    .filter(Boolean).join(' · ')
  // Active before archived, then by name in the reader's locale (numbers in order); Space keeps same names apart.
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' })
  const projects = scope.flatMap(id => bySpace[id]?.projects ?? [])
    .filter(p => !placement || (!p.archived && p.access !== 'listed'))
    .sort((a, b) => Number(a.archived) - Number(b.archived) || collator.compare(a.name, b.name) || collator.compare(spaceName(a.spaceId), spaceName(b.spaceId)))
  const byId = new Map(projects.map(project => [project.id, project]))
  const options: SearchableSelectOption[] = [
    { value: '', label: t(placement ? 'personal_assistant.unlinked' : 'agent_work.all_projects') },
    ...projects.map(project => ({ value: project.id, label: project.name, description: describe(project), keywords: project.id })),
  ]
  const loading = scope.some(id => bySpace[id]?.status === 'loading')
  const problems = scope.flatMap(id => {
    const status = bySpace[id]?.status
    return status && status !== 'loading' && status !== 'ready' ? [{ id, status }] : []
  })
  const status = (loading || problems.length > 0) && <>
    {loading && <p role="status">{t('agent_work.project_loading')}</p>}
    {problems.map(({ id, status }) => <p key={id} role="alert" className="flex flex-wrap items-center gap-2">
      <span>{t(`agent_work.project_space_${status}`, { space: spaceName(id) })}</span>
      {status !== 'denied' && <Button size="sm" variant="outline" className="h-6 px-2 text-xs" onClick={() => retry(id)}>{t('agent_work.retry')}</Button>}
    </p>)}
  </>
  return <SearchableSelect ariaLabel={t('agent_work.project_filter')} value={value?.id ?? ''}
    selectedLabel={value ? `${value.name} · ${spaceName(value.spaceId)}` : undefined}
    placeholder={t(placement ? 'personal_assistant.unlinked' : 'agent_work.all_projects')} searchPlaceholder={t('agent_work.project_search')} emptyMessage={t(loading ? 'agent_work.project_loading' : 'agent_work.project_none')}
    clearLabel={t('agent_work.project_clear')} status={status} options={options} onOpenChange={setOpen}
    onChange={id => onChange(id ? byId.get(id) ?? null : null)} />
}
