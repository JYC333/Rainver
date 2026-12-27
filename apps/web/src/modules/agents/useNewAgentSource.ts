import { useCallback, useEffect, useRef, useState } from 'react'
import type { AgentInitialRuntime, RuntimeTrialTarget, SpaceAgentRuntimeDefaultTarget } from '@rainver/protocol'
import { agentsApi, hostsApi, providersApi, type ModelProviderOut } from '../../api/client'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'
import type { HostExecutionTarget, HostRuntimeDefinitionOption } from '../../types/api'
import type { HostExecutionSelection } from '../command_center/HostExecutionTargetPicker'
import type { NativeSourceCopy } from '../providers/nativeSource'
import type { ProviderSelection } from '../providers/ProviderSelector'

/** The runtime copy a person came from, as the Host page's link names it. */
export interface CarriedCopy { host_id: string; runtime_key: string; installation: string }

/** While the default's runtime is being installed, how often it is asked about again. */
const PREPARING_POLL_MS = 5000

interface OwnChoice {
  execution: HostExecutionSelection | null
  /** Kept beside `execution`, which is null while the chosen runtime has no installed copy. */
  runtimeKey: string
  /** Null: the copy's own account. An empty id: a service has to be chosen. */
  provider: ProviderSelection | null
}

/**
 * The model source of an Agent being created: the default of the Space it will
 * be placed in, or one chosen for it. It starts from what is already set up
 * and writes nothing; `resolve` says what a creation would send.
 */
export function useNewAgentSource({ spaceId, carried }: {
  /** The Space the Agent would be placed in: whose default, services and keys count. Null when there is none. */
  spaceId: string | null
  carried: CarriedCopy | null
}) {
  const { t } = useAppTranslation()
  const [mode, setMode] = useState<'default' | 'own'>('default')
  const [own, setOwn] = useState<OwnChoice | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [hosts, setHosts] = useState<{ targets: HostExecutionTarget[]; runtimes: HostRuntimeDefinitionOption[] } | null>(null)
  const [space, setSpace] = useState<{ spaceId: string; preset: SpaceAgentRuntimeDefaultTarget; services: ModelProviderOut[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [round, setRound] = useState(0)
  const [pickedCopy, setPickedCopy] = useState<NativeSourceCopy | null>(null)

  useEffect(() => {
    let live = true
    Promise.all([hostsApi.executionTargets(null), hostsApi.listRuntimeDefinitions()]).then(
      ([{ targets }, { items }]) => { if (live) setHosts({ targets, runtimes: items }) },
      caught => { if (live) setError(errMsg(caught)) },
    )
    return () => { live = false }
  }, [round])
  useEffect(() => {
    if (!spaceId) return
    let live = true
    setError(null)
    Promise.all([agentsApi.getSpaceRuntimeDefaultTarget({ spaceId }), providersApi.usable({ spaceId })]).then(
      ([preset, services]) => { if (live) setSpace({ spaceId, preset, services }) },
      caught => { if (live) setError(errMsg(caught)) },
    )
    return () => { live = false }
  }, [spaceId, round])
  const reload = useCallback(() => { setError(null); setRound(current => current + 1) }, [])

  // Another Space's answer says nothing about this one.
  const here = space?.spaceId === spaceId ? space : null
  const runtimeOf = (key: string) => hosts?.runtimes.find(candidate => candidate.runtime_key === key) ?? null
  const copyOf = (target: HostExecutionTarget | null | undefined, runtimeKey: string, installation?: string): NativeSourceCopy | null => {
    const runtime = target?.runtimes.find(candidate => candidate.runtime_key === runtimeKey)
    // Without a named copy, the one Rainver manages.
    const found = runtime?.installations.find(item => installation ? item.id === installation : item.id.startsWith('managed:') && !item.native_account)
    return target && runtime && found ? { hostName: target.host_name, hostKind: target.host_kind, runtimeKey, runtimeName: runtime.display_name, installation: found } : null
  }

  const preset = here?.preset ?? null
  const presetRuntime = preset?.runtime_key ?? ''
  const server = hosts?.targets.find(target => target.host_id === preset?.execution_host_id) ?? null
  // Exactly the copy the server would bind. During an upgrade the Host still reports an older one, which no new Agent gets.
  const presetCopy = preset?.runtime_installation ? copyOf(server, presetRuntime, preset.runtime_installation) : null
  const presetProvider: ProviderSelection | null = preset?.model_provider_id
    ? { provider_id: preset.model_provider_id, model: preset.model_name ?? '' } : null
  const broken = preset?.state === 'needs_repair'
  const hostName = server?.host_name ?? t('execution_target.server')
  const runtimeName = presetCopy?.runtimeName ?? runtimeOf(presetRuntime)?.display_name ?? presetRuntime
  /** Why the default cannot be used right now, or null when it can. */
  const presetProblem = preset === null ? (error ? t('new_agent.source_default_failed', { detail: error }) : t('new_agent.source_default_loading'))
    : broken ? t('new_agent.source_default_broken')
      : preset.state === 'ready' ? null : t(`new_agent.source_default_${preset.state === 'failed' ? 'install_failed' : preset.state}`, { host: hostName, runtime: runtimeName })

  /** Where a choice of one's own starts: the copy, and the default's service where that copy can use it. */
  const startAt = useCallback((target: HostExecutionTarget | null, copy: NativeSourceCopy | null): OwnChoice => {
    const runtimeKey = copy?.runtimeKey ?? presetRuntime
    const service = here?.services.some(item => item.id === presetProvider?.provider_id) ? presetProvider : null
    const signedIn = copy?.installation?.logged_in === true && copy.installation.login_unshareable !== true
    return {
      execution: target && copy?.installation ? { host_id: target.host_id, workspace_location_id: null, workspace_mode: 'managed', runtime_key: runtimeKey, installation: copy.installation.id } : null,
      runtimeKey,
      // An account the person just signed in on that copy is what they came to use.
      provider: (signedIn && copy.hostKind === 'remote') || runtimeOf(runtimeKey)?.supports_model_provider === false ? null : service,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [here, hosts])

  function choose(next: 'default' | 'own') {
    setMode(next)
    setNotice(null)
    // The person sees and names this copy, so one that a newer is about to replace is theirs to choose.
    if (next === 'own') setOwn(current => current ?? startAt(server, presetCopy ?? copyOf(server, presetRuntime)))
  }

  // Once, when both lists are known, and only onto a form nobody has set yet.
  const carriedDone = useRef(false)
  useEffect(() => {
    if (!carried || carriedDone.current || !hosts || !here) return
    carriedDone.current = true
    if (mode !== 'default') return
    const target = hosts.targets.find(item => item.host_id === carried.host_id) ?? null
    const copy = copyOf(target, carried.runtime_key, carried.installation)
    if (!target?.managed_workspace_available || !copy) { setNotice(t('new_agent.carried_missing')); return }
    setOwn(startAt(target, copy))
    setMode('own')
    setNotice(t('new_agent.carried', { host: copy.hostName }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [carried, here, hosts])

  // Placed in another Space now: a service it does not have is taken back, never carried over or replaced by an account.
  const shownSpace = useRef<string | null>(null)
  useEffect(() => {
    if (!here) return
    const changed = shownSpace.current !== null && shownSpace.current !== here.spaceId
    shownSpace.current = here.spaceId
    if (!changed || !own?.provider?.provider_id || here.services.some(item => item.id === own.provider?.provider_id)) return
    setOwn({ ...own, provider: { provider_id: '', model: '' } })
    if (mode === 'own') setNotice(t('new_agent.source_space_changed'))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [here])

  // What is missing is put right in another tab; coming back reads it again.
  const waiting = error !== null || (preset !== null && preset.state !== 'ready')
  useEffect(() => {
    if (!waiting) return
    window.addEventListener('focus', reload)
    return () => window.removeEventListener('focus', reload)
  }, [waiting, reload])
  // An installation ends by itself, so this is asked again by itself.
  const preparing = preset?.state === 'preparing'
  useEffect(() => {
    if (!preparing) return
    const timer = setInterval(reload, PREPARING_POLL_MS)
    return () => clearInterval(timer)
  }, [preparing, reload])

  const setProvider = useCallback((provider: ProviderSelection | null) => {
    setNotice(null)
    setOwn(current => current && { ...current, provider })
  }, [])
  function setRuntime(runtimeKey: string) {
    const runtime = runtimeOf(runtimeKey)
    const refuses = runtime?.supports_model_provider === false
    if (refuses && own?.provider) setNotice(t('model_source.switched_to_native', { runtime: runtime.display_name }))
    setOwn(current => current && { ...current, runtimeKey, execution: current.execution && { ...current.execution, runtime_key: runtimeKey }, provider: refuses ? null : current.provider })
  }
  function setExecution(execution: HostExecutionSelection | null) {
    if (execution && execution.runtime_key !== own?.runtimeKey) setRuntime(execution.runtime_key)
    setOwn(current => current && { ...current, execution })
  }

  const ownRuntime = own ? runtimeOf(own.runtimeKey) : null
  const ownCopy = own && pickedCopy?.runtimeKey === own.runtimeKey ? pickedCopy
    : own?.execution ? copyOf(hosts?.targets.find(target => target.host_id === own.execution?.host_id), own.runtimeKey, own.execution.installation) : null

  /**
   * What creating now would send, or what is still missing. The default is sent as the one shown here, so the
   * server refuses it once it is another or its runtime is not installed, instead of making an Agent that cannot run.
   */
  function resolve(): { source: { runtime: AgentInitialRuntime } | { expected_default_runtime: AgentInitialRuntime }; problem?: undefined } | { problem: string } {
    if (mode === 'default') {
      if (presetProblem !== null || !preset?.runtime_installation) return { problem: presetProblem ?? t('new_agent.source_default_loading') }
      const { state: _state, runtime_installation, ...target } = preset
      return { source: { expected_default_runtime: { ...target, runtime_installation } } }
    }
    if (!own?.execution) return { problem: t('new_agent.need_where') }
    // Until this Space's services are read, a service chosen for another one could still be standing.
    if (own.provider && (!own.provider.provider_id || !own.provider.model.trim() || (!here && !error))) return { problem: t('new_agent.need_service') }
    return { source: { runtime: {
      runtime_key: own.execution.runtime_key, execution_host_id: own.execution.host_id, runtime_installation: own.execution.installation,
      model_provider_id: own.provider?.provider_id ?? null, model_name: own.provider?.model.trim() ?? null,
    } } }
  }

  // What is tried is what would be created, whichever of the two it is.
  const resolved = resolve()
  const chosen = resolved.problem !== undefined ? null : 'runtime' in resolved.source ? resolved.source.runtime : resolved.source.expected_default_runtime
  const trial: RuntimeTrialTarget | null = spaceId && chosen ? {
    execution_host_id: chosen.execution_host_id, runtime_key: chosen.runtime_key, runtime_installation: chosen.runtime_installation,
    model_provider_id: chosen.model_provider_id, model: chosen.model_name,
  } : null

  return {
    mode, choose, notice, error, reload,
    preset: {
      loading: !hosts || !here, broken, preparing, problem: presetProblem, copy: presetCopy, hostName, runtimeName,
      service: presetProvider && { name: here?.services.find(item => item.id === presetProvider.provider_id)?.name ?? t('model_source.saved_service_missing'), model: presetProvider.model },
    },
    own, ownCopy, ownRuntime, setProvider, setRuntime, setExecution, setPickedCopy,
    resolve, trial,
  }
}

export type NewAgentSource = ReturnType<typeof useNewAgentSource>
