import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Loader2, LogIn, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { hostsApi } from '../../api/client'
import type { HostExecutionTarget, HostRuntimeDefinitionOption, HostRuntimeProvisioningStatus } from '../../types/api'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Select } from '../../components/ui/select'
import { Input } from '../../components/ui/input'
import HostDirectoryBrowser from './HostDirectoryBrowser'
import { errMsg } from '../../lib/utils'
import { SpaceLink } from '../../core/spaceNav'
import { useAppTranslation } from '../../i18n'
import { commandCenterHostPath } from './hostLinks'

export interface HostExecutionSelection {
  host_id: string
  workspace_location_id: string | null
  workspace_mode: 'location' | 'managed'
  runtime_key: string
  installation: string
}

/**
 * What Rainver's own provisioner is doing to the Server Runtime's pinned copy.
 *
 * An Agent surface says installing, failed/retry or
 * incompatible — never "login required" — while the copy is not yet usable.
 * Returns null once the installed copy is the pinned one and healthy.
 */
function serverProvisioningNote(
  installation: HostRuntimeProvisioningStatus['installation'],
): string | null {
  if (installation.state === 'failed') return 'Rainver could not provision the Server Runtime\u2019s OpenCode copy.'
  if (installation.state === 'queued' || installation.state === 'installing') {
    return `Rainver is installing the Server Runtime\u2019s OpenCode copy (${installation.desired_version}). Agents here can be saved now and will run once it reports ready.`
  }
  if (installation.active_version !== installation.desired_version) {
    return `The Server Runtime is running ${installation.active_version ?? 'an unreported version'} while Rainver pins ${installation.desired_version}.`
  }
  return null
}

/**
 * The one UI for choosing a Project Location and the exact runtime copy that
 * will execute an Agent. The server remains authoritative: this is a
 * discoverability and setup surface, not a capability grant.
 */
export default function HostExecutionTargetPicker({
  projectId,
  value,
  onChange,
  onRuntimeChange,
  disabled = false,
  managedOnly = false,
  optionalDefaultFolder = false,
  backendMode = 'runtime_native',
}: {
  projectId?: string | null
  value: HostExecutionSelection | null
  onChange: (value: HostExecutionSelection | null) => void
  onRuntimeChange?: (runtimeKey: string) => void
  disabled?: boolean
  /** Provider mode uses Rainver's proxy; native mode may also offer ACP models without a login. */
  backendMode?: 'runtime_native' | 'model_provider'
  /** Offer only managed workspaces when a caller explicitly needs a private, Location-independent directory. */
  managedOnly?: boolean
  optionalDefaultFolder?: boolean
}) {
  const { t } = useAppTranslation()
  const [targets, setTargets] = useState<HostExecutionTarget[]>([])
  const [adapterCatalog, setAdapterCatalog] = useState<HostRuntimeDefinitionOption[]>([])
  // The target list is read on mount with or without a Project, so the first
  // frame is already loading: nothing is "not available" or "not in your list" yet.
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [installing, setInstalling] = useState<string | null>(null)
  const [registerOpen, setRegisterOpen] = useState(false)
  const [registerPath, setRegisterPath] = useState<string | null>(null)
  const [registerName, setRegisterName] = useState('')
  const [registering, setRegistering] = useState(false)
  const [draftHostId, setDraftHostId] = useState(value?.host_id ?? '')
  const [draftLocationId, setDraftLocationId] = useState(value?.workspace_location_id ?? '')
  const [draftRuntimeKey, setDraftRuntimeKey] = useState(value?.runtime_key ?? '')
  const [draftMode, setDraftMode] = useState<'location' | 'managed'>(value?.workspace_mode ?? 'location')
  const [serverProvisioning, setServerProvisioning] = useState<HostRuntimeProvisioningStatus | null>(null)

  // This mount's lifetime. A parent remounts the picker (a new `key`) whenever
  // the value it edits is reseeded, so a request this mount started and that
  // answers after it was replaced belongs to a target nobody edits any more.
  // Its own unmount is the only reliable signal: a key or seed can recur
  // (Profile A → B → A), and the new mount is not the one that asked.
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  // Within one mount, the person's own choices. Every Host, workspace mode,
  // Location, runtime or installation choice starts a new generation, so an
  // Install that answers (or whose reread answers) after any of them selects
  // nothing: its Host, runtime and workspace are no longer what is chosen.
  // A count, not a comparison of values: switching away and back to the
  // original choice is still a newer choice than the one the Install saw.
  const selectionGeneration = useRef(0)

  const reload = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [targetResponse, adapterResponse] = await Promise.all([
        hostsApi.executionTargets(projectId || null),
        hostsApi.listRuntimeDefinitions(),
      ])
      setTargets(targetResponse.targets)
      setAdapterCatalog(adapterResponse.items)
    } catch (caught) {
      setError(errMsg(caught))
    } finally {
      setLoading(false)
    }
  }, [projectId])

  useEffect(() => { void reload() }, [reload])

  useEffect(() => {
    // Only a *bound* value re-seeds the drafts. A null value is what this
    // picker itself emits for an incomplete selection — the host the person
    // just chose has no installed copy yet — and clearing the drafts from it
    // discarded that choice, unmounting the "No copy installed"/Install block
    // and snapping the host select back to the Server Runtime.
    if (!value) return
    setDraftHostId(value.host_id)
    setDraftLocationId(value.workspace_location_id ?? '')
    setDraftRuntimeKey(value.runtime_key)
    setDraftMode(value.workspace_mode)
  }, [value?.host_id, value?.workspace_location_id, value?.workspace_mode, value?.runtime_key])

  const target = targets.find(item => item.host_id === (value?.host_id ?? draftHostId)) ?? null
  const hostId = value?.host_id ?? draftHostId
  const locationId = value?.workspace_location_id ?? draftLocationId
  const workspaceMode = value?.workspace_mode ?? draftMode
  const runtimeKey = value?.runtime_key ?? draftRuntimeKey
  const locations = managedOnly ? [] : target?.locations ?? []
  const adapters = useMemo(() => {
    const fromTarget = target?.runtimes ?? []
    const byType = new Map(fromTarget.map(adapter => [adapter.runtime_key, adapter]))
    for (const adapter of adapterCatalog) {
      if (adapter.remote_eligible === false || byType.has(adapter.runtime_key)) continue
      byType.set(adapter.runtime_key, {
        runtime_key: adapter.runtime_key,
        display_name: adapter.display_name,
        installations: [],
      })
    }
    if (runtimeKey && !byType.has(runtimeKey)) {
      byType.set(runtimeKey, {
        runtime_key: runtimeKey,
        display_name: `${runtimeKey} (not in runtime catalog)`,
        installations: [],
      })
    }
    return [...byType.values()]
  }, [adapterCatalog, runtimeKey, target])
  const selectedAdapter = adapters.find(item => item.runtime_key === runtimeKey) ?? null
  const installations = selectedAdapter?.installations ?? []
  const selectedInstallation = installations.find(item => item.id === value?.installation) ?? null
  // Lifecycle, not label: a Server Runtime target is `hosts.kind === 'server'`.
  const isServerTarget = target?.host_kind === 'server'
  const selectedInstallationUnreported = Boolean(
    isServerTarget && value?.host_id === hostId && value.installation && !selectedInstallation,
  )

  // Presentational and cheap: read once when the chosen target becomes a
  // Server Runtime, never polled. The Hosts page owns the refresh loop and the
  // retry; this only stops the composer from claiming a copy is ready.
  const serverProvisioningHostId = isServerTarget ? target?.host_id ?? null : null
  useEffect(() => {
    if (!serverProvisioningHostId) {
      setServerProvisioning(null)
      return undefined
    }
    let cancelled = false
    void (async () => {
      try {
        const status = await hostsApi.serverRuntimeProvisioning(serverProvisioningHostId)
        if (!cancelled) setServerProvisioning(status)
      } catch {
        if (!cancelled) setServerProvisioning(null)
      }
    })()
    return () => { cancelled = true }
  }, [serverProvisioningHostId])
  const provisioningNote = isServerTarget && serverProvisioning
    ? serverProvisioningNote(serverProvisioning.installation)
    : null

  function emitSelection(mode: 'location' | 'managed', nextLocationId: string | null, nextRuntimeKey: string, nextInstallationId: string) {
    if (!hostId || !nextRuntimeKey || !nextInstallationId || (mode === 'location' && !nextLocationId)) {
      onChange(null)
      return
    }
    onChange({
      host_id: hostId,
      workspace_location_id: mode === 'managed' ? null : nextLocationId,
      workspace_mode: mode,
      runtime_key: nextRuntimeKey,
      installation: nextInstallationId,
    })
  }

  function selectHost(nextHostId: string) {
    selectionGeneration.current += 1
    const nextTarget = targets.find(item => item.host_id === nextHostId)
    const nextLocation = managedOnly ? undefined
      : nextTarget?.locations.find(location => location.execution_ready) ?? nextTarget?.locations[0]
    const nextInstalledRuntime = nextTarget?.runtimes[0]
    const nextRuntimeKey = nextInstalledRuntime?.runtime_key
      ?? adapterCatalog.find(adapter => adapter.runtime_key === 'opencode')?.runtime_key
      ?? adapterCatalog[0]?.runtime_key
    const nextMode: 'location' | 'managed' = nextTarget?.managed_workspace_available && (optionalDefaultFolder || !nextLocation)
      ? 'managed'
      : 'location'
    setDraftHostId(nextHostId)
    setDraftLocationId(nextLocation?.id ?? '')
    setDraftRuntimeKey(nextRuntimeKey ?? '')
    setDraftMode(nextMode)
    if (nextRuntimeKey) onRuntimeChange?.(nextRuntimeKey)
    const nextInstallation = nextInstalledRuntime?.installations[0]
    if (!nextRuntimeKey || !nextInstallation) onChange(null)
    else onChange({
      host_id: nextHostId,
      workspace_location_id: nextMode === 'managed' ? null : nextLocation?.id ?? null,
      workspace_mode: nextMode,
      runtime_key: nextRuntimeKey,
      installation: nextInstallation.id,
    })
  }

  function selectMode(nextMode: 'location' | 'managed') {
    selectionGeneration.current += 1
    setDraftMode(nextMode)
    const nextLocationId = nextMode === 'managed' ? null : locations.find(location => location.execution_ready)?.id ?? locations[0]?.id ?? null
    setDraftLocationId(nextLocationId ?? '')
    if (selectedAdapter && installations[0]) emitSelection(nextMode, nextLocationId, runtimeKey, value?.installation ?? installations[0].id)
  }

  function selectLocation(nextLocationId: string) {
    selectionGeneration.current += 1
    setDraftLocationId(nextLocationId)
    if (selectedAdapter && installations[0]) emitSelection('location', nextLocationId, runtimeKey, value?.installation ?? installations[0].id)
  }

  function selectAdapter(nextRuntimeKey: string) {
    selectionGeneration.current += 1
    setDraftRuntimeKey(nextRuntimeKey)
    onRuntimeChange?.(nextRuntimeKey)
    const nextAdapter = adapters.find(item => item.runtime_key === nextRuntimeKey)
    const nextInstallation = nextAdapter?.installations[0]
    if (nextInstallation) emitSelection(workspaceMode, workspaceMode === 'managed' ? null : locationId, nextRuntimeKey, nextInstallation.id)
    else onChange(null)
  }

  function selectInstallation(nextInstallationId: string) {
    if (!hostId || !runtimeKey || !nextInstallationId) return
    selectionGeneration.current += 1
    emitSelection(workspaceMode, workspaceMode === 'managed' ? null : locationId, runtimeKey, nextInstallationId)
  }

  async function registerDirectory() {
    if (!hostId || !projectId || !registerPath || !registerName.trim()) return
    setRegistering(true)
    try {
      await hostsApi.registerWorkspace(hostId, { path: registerPath, project_id: projectId, name: registerName.trim() })
      toast.success('Directory registered on the host')
      if (!mounted.current) return
      setRegisterOpen(false)
      setRegisterName('')
      await reload()
    } catch (caught) {
      toast.error(errMsg(caught))
    } finally {
      setRegistering(false)
    }
  }

  async function install() {
    if (!hostId || !runtimeKey) return
    setInstalling(runtimeKey)
    const generation = selectionGeneration.current
    try {
      const result = await hostsApi.installRuntime(hostId, runtimeKey)
      if (!result.ok) throw new Error(result.error ?? 'Runtime installation failed')
      // Installed on the Host either way; only a live mount rereads, and it
      // selects the copy only while the person's choice is still the one this
      // Install was for. A replaced mount, or a newer choice in this one, would
      // otherwise have its Host, runtime, workspace and provider overwritten.
      if (mounted.current) {
        await reload()
        if (mounted.current && selectionGeneration.current === generation && result.installation) emitSelection(workspaceMode, workspaceMode === 'managed' ? null : locationId, runtimeKey, result.installation)
      }
      toast.success(`${selectedAdapter?.display_name ?? runtimeKey} installed`)
    } catch (caught) {
      toast.error(errMsg(caught))
    } finally {
      setInstalling(null)
    }
  }

  const serverTarget = targets.find(item => item.host_kind === 'server')
  const hostOptions = [
    // The Server Runtime is a real Host row, so it is offered only when the
    // server actually returned it. Until then it is shown disabled with the
    // reason rather than as a choice whose selection resolves to nothing.
    ...(serverTarget
      ? []
      // While the list loads nothing is known to be unavailable yet.
      : [{ value: 'server', label: loading ? 'Server Runtime' : 'Server Runtime · not available yet', disabled: true }]),
    // A saved Host this viewer cannot list (another person's paired machine) is
    // named generically: its id is not a label, and its status is not guessed.
    // Only a list that loaded can say it is not there; while it loads or after
    // it failed, the Host is just the saved one.
    ...(value?.host_id && !targets.some(item => item.host_id === value.host_id)
      ? [{ value: value.host_id, label: t(loading || error ? 'management_ui.host_target.saved_host' : 'management_ui.host_target.unlisted_host'), disabled: true }]
      : []),
    ...targets.map(item => ({ value: item.host_id, label: `${item.host_name} · ${item.host_online === false ? 'offline' : 'online'}` })),
  ]
  const selectedHostValue = hostId || serverTarget?.host_id || 'server'

  return (
    <div className="space-y-2 rounded-md border border-border bg-muted/20 p-3" data-testid="host-execution-target-picker">
      <div className="flex items-center justify-between gap-2">
        <div>
          <p className="text-xs font-medium">Where it runs</p>
          <p className="text-[11px] text-muted-foreground">
            {!projectId
              ? 'Choose a host for a Space-level managed workspace, or select a Project Location when a Project is available.'
              : !loading && targets.length === 0
                ? 'None of your online hosts has a directory registered for this Project. Run `rainver-host workspace add <path>` there, then reload.'
                : 'Server Runtime is provisioned by Rainver. A paired Host uses its owner-managed runtime installation.'}
          </p>
        </div>
        {loading && <Loader2 className="size-3.5 animate-spin text-muted-foreground" />}
      </div>
      <Select
        ariaLabel="Execution host"
        value={selectedHostValue}
        onChange={selectHost}
        options={hostOptions}
        disabled={disabled || loading}
      />
      {/* Effective trust is a property of the execution target, not of the
          runtime (ROUTING.md, "Effective trust"). A paired Host reaches
          `medium` only for the Run its own owner is responsible for, and
          nothing reaches `high`, so a Profile bound here can still save and
          then die `route_no_candidate` for another member or for a
          high/critical-risk Agent. */}
      {target?.host_kind === 'remote' && (
        <p className="text-[11px] text-muted-foreground">
          On a paired Host only its owner's own Runs route, up to medium risk; another member's Run and any high or critical risk Agent will not route here — use the Server Runtime for those.
        </p>
      )}
      {error && (
        <div className="flex items-center justify-between gap-2 text-xs text-destructive">
          <span className="min-w-0 break-words [overflow-wrap:anywhere]">{error}</span>
          <Button type="button" size="sm" variant="ghost" onClick={() => void reload()}><RefreshCw className="size-3.5" /></Button>
        </div>
      )}
      {target && (
        <>
          <Select
            ariaLabel={optionalDefaultFolder ? t('management_ui.host_target.default_folder') : 'Workspace mode'}
            value={workspaceMode}
            onChange={mode => selectMode(mode as 'location' | 'managed')}
            options={[
              ...(target.managed_workspace_available ? [{ value: 'managed', label: optionalDefaultFolder
                ? t('management_ui.host_target.no_default_folder')
                : 'Managed workspace on this host (no Project files)' }] : []),
              ...(locations.length > 0 ? [{ value: 'location', label: optionalDefaultFolder
                ? t('management_ui.host_target.choose_default_folder')
                : 'Project Location' }] : []),
            ]}
            disabled={disabled}
          />
          {workspaceMode === 'location' && <Select
            ariaLabel="Execution Location"
            value={locationId}
            onChange={selectLocation}
            options={locations.map(location => ({
              value: location.id,
              label: `${location.folder_name}${location.display_path ? ` · ${location.display_path}` : ''}${location.execution_ready ? '' : ' · not ready'}`,
              disabled: !location.execution_ready,
            }))}
            disabled={disabled || locations.length === 0}
          />}
          {projectId && !managedOnly && (
            <div className="space-y-2">
              <Button type="button" size="sm" variant="ghost" className="px-1 text-xs" disabled={disabled} onClick={() => setRegisterOpen(open => !open)}>
                {registerOpen ? 'Hide directory registration' : 'Register a directory on this host…'}
              </Button>
              {registerOpen && hostId && (
                <div className="space-y-2">
                  <HostDirectoryBrowser hostId={hostId} value={registerPath} onChange={setRegisterPath} disabled={disabled || registering} />
                  <div className="flex items-center gap-2">
                    <Input
                      aria-label="Folder name"
                      placeholder="Folder name"
                      value={registerName}
                      onChange={event => setRegisterName(event.target.value)}
                      className="h-8 text-xs"
                      disabled={disabled || registering}
                    />
                    <Button type="button" size="sm" disabled={disabled || registering || !registerPath || !registerName.trim()} onClick={() => void registerDirectory()}>
                      {registering ? 'Registering…' : 'Register'}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
          <Select
            ariaLabel="Runtime"
            value={runtimeKey}
            onChange={selectAdapter}
            options={adapters.map(adapter => ({ value: adapter.runtime_key, label: adapter.display_name }))}
            disabled={disabled || adapters.length === 0}
          />
          {selectedAdapter && (installations.length > 0 || selectedInstallationUnreported) ? (
            <Select
              ariaLabel="Runtime installation"
              // Only the bound selection is shown as chosen. With none bound —
              // an Install that answered after a newer choice lists its copy
              // without selecting it — the first copy is not the selection, and
              // showing it as one would let Save fail on a target that looks set.
              value={value?.installation ?? ''}
              onChange={selectInstallation}
              options={[
                ...(!value?.installation
                  ? [{ value: '', label: t('management_ui.host_target.choose_installation'), disabled: true }]
                  : []),
                ...(selectedInstallationUnreported && value?.installation
                  ? [{ value: value.installation, label: `${value.installation} · not currently reported`, disabled: true }]
                  : []),
                ...installations.map(installation => ({
                  value: installation.id,
                  label: `${installation.id}${installation.version ? ` · ${installation.version}` : ''}${backendMode === 'runtime_native' && installation.logged_in === false ? ' · account not signed in' : backendMode === 'runtime_native' && installation.logged_in === true ? ' · logged in' : ''}`,
                })),
              ]}
              disabled={disabled}
            />
          ) : (
            <div className="flex items-center justify-between gap-2 rounded border border-dashed border-border px-2 py-1.5 text-xs">
              {isServerTarget
                ? <span className="text-muted-foreground">Server Runtime installation is managed by Rainver.</span>
                : <>
                  <span className="text-muted-foreground">No copy of this runtime is installed on this host.</span>
                  <Button type="button" size="sm" variant="outline" disabled={disabled || Boolean(installing)} onClick={() => void install()}>
                    {installing ? <Loader2 className="size-3 animate-spin" /> : 'Install'}
                  </Button>
                </>}
            </div>
          )}
          {provisioningNote && serverProvisioning && (
            <div
              className="space-y-1 rounded border border-dashed border-border px-2 py-1.5 text-xs"
              data-testid="server-runtime-provisioning"
            >
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={serverProvisioning.installation.state === 'failed' ? 'destructive' : 'warning'}>
                  {serverProvisioning.installation.state}
                </Badge>
                <span className="text-muted-foreground">{provisioningNote}</span>
              </div>
              {serverProvisioning.installation.error && (
                <p className="text-destructive">{serverProvisioning.installation.error}</p>
              )}
              <SpaceLink to={commandCenterHostPath(serverProvisioning.host_id, 'runtime')} className="underline underline-offset-2">
                Open Command Center to retry provisioning
              </SpaceLink>
            </div>
          )}
          {backendMode === 'runtime_native' && value && selectedInstallation?.logged_in === false && (
            <div className="space-y-1 text-xs">
              <div className="flex items-center justify-between gap-2">
                <Badge variant="warning">Account not signed in</Badge>
                {/* Each runtime signs in its own way (a CLI login, or one of
                    its ACP methods); Command Center offers the ones this host
                    and installation actually support. */}
                <SpaceLink to={commandCenterHostPath(value.host_id, 'runtime')} className="inline-flex items-center gap-1 underline underline-offset-2">
                  <LogIn className="size-3.5" />{t('management_ui.host_target.sign_in')}
                </SpaceLink>
              </div>
              <p className="text-muted-foreground">{t('management_ui.host_target.acp_models_hint')}</p>
            </div>
          )}
        </>
      )}
      {!projectId && <p className="text-xs text-muted-foreground">{t('management_ui.host_target.managed_hint')}</p>}
    </div>
  )
}
