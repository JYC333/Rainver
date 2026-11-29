import { useAppTranslation } from '../../i18n'
import { useEffect, useState } from 'react'
import { listSystemResourceOptions, listSystemResources, type SystemResourceOptions } from '../../api/systemResources'
import { useSpace } from '../../contexts/SpaceContext'
import { errMsg } from '../../lib/utils'

type ResourceKind = 'skills' | 'data_packs'
export type ResourceSelection = Record<ResourceKind, string[]>

export function readResourceSelection(policy: Record<string, unknown> | undefined): ResourceSelection {
  const resource = policy?.system_resources as Partial<ResourceSelection> | undefined
  const read = (key: ResourceKind) => Array.isArray(resource?.[key]) ? resource[key].filter(id => typeof id === 'string') : []
  return { skills: read('skills'), data_packs: read('data_packs') }
}

export function AutonomousResources({ agentId, roleId, value, onChange }: {
  agentId?: string
  roleId?: string
  value: ResourceSelection
  onChange: (value: ResourceSelection) => void
}) {
  const { t } = useAppTranslation()
  const { activeSpaceId: spaceId } = useSpace()
  const [result, setResult] = useState<SystemResourceOptions | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    setResult(null)
    setError('')
    if (!spaceId) return
    const controller = new AbortController()
    const options = { spaceId, signal: controller.signal }
    const load = agentId
      ? listSystemResources(options, 'choices').then(resources => ({
          skills: resources.skills.filter(item => item.general || item.applicable_agent_ids.includes(agentId)),
          data_packs: resources.data_packs.filter(item => item.general || item.applicable_agent_ids.includes(agentId)),
        }))
      : listSystemResourceOptions(options, roleId)
    load.then(resources => { if (!controller.signal.aborted) setResult(resources) })
      .catch(reason => { if (!controller.signal.aborted) setError(errMsg(reason)) })
    return () => controller.abort()
  }, [spaceId, agentId, roleId])

  function group(kind: ResourceKind, label: string, limit: number) {
    const options = new Map<string, string>(value[kind].map(id => [id, id]))
    for (const resource of result?.[kind] ?? []) {
      options.set(resource.id, resource.title)
    }
    return <fieldset className="space-y-1">
      <legend className="text-sm font-medium">{label}</legend>
      {options.size === 0 && result && <p className="text-sm text-muted-foreground">{t('autonomous_resources.empty')}</p>}
      {[...options].map(([id, name]) => {
        const selected = value[kind].includes(id)
        return <label key={id} className="flex items-start gap-2 text-sm">
          <input type="checkbox" checked={selected} disabled={!selected && value[kind].length >= limit}
            onChange={() => onChange({ ...value, [kind]: selected ? value[kind].filter(entry => entry !== id) : [...value[kind], id] })} />
          {name}
        </label>
      })}
    </fieldset>
  }

  return <div className="space-y-3">
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!result && !error && <p role="status" className="text-sm text-muted-foreground">{t('autonomous_resources.loading')}</p>}
    {group('skills', t('autonomous_resources.skills'), 4)}
    {group('data_packs', t('autonomous_resources.packs'), 8)}
  </div>
}
