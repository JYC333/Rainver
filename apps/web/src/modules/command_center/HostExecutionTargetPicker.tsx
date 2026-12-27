import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Loader2, LogIn, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { installationAccountId } from '@rainver/protocol'
import { hostsApi } from '../../api/client'
import type { HostExecutionTarget, HostRuntimeDefinitionOption, HostRuntimeProvisioningStatus } from '../../types/api'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Select } from '../../components/ui/select'
import { Input } from '../../components/ui/input'
import HostDirectoryBrowser from './HostDirectoryBrowser'
import { errMsg } from '../../lib/utils'
import { installationText } from '../../lib/installationText'
import { SpaceLink } from '../../core/spaceNav'
import { useAppTranslation } from '../../i18n'
import { commandCenterHostPath, commandCenterRuntimePath } from './hostLinks'
import { installationVersion } from './runtimeVersions'
import { useIsInstanceAdmin } from '../../contexts/AuthContext'
import type { NativeSourceCopy } from '../providers/nativeSource'

export interface HostExecutionSelection {
  host_id: string
  workspace_location_id: string | null
  workspace_mode: 'location' | 'managed'
  runtime_key: string
  installation: string
}

/** Where a choice starts: a copy with its own login. An added account is only ever chosen by the person. */
const firstCopy = <T extends { native_account?: unknown }>(installations: T[] | undefined): T | undefined => installations?.find(item => !item.native_account)

/**
 * What Rainver's own provisioner is doing to the Server Runtime's pinned copy.
 *
 * An Agent surface says installing, failed/retry or
 * incompatible — never "login required" — while the copy is not yet usable.
 * Returns null once the installed copy is the pinned one and healthy.
 */
function serverProvisioningNote(
  t: (key: string, values?: Record<string, unknown>) => string,
  installation: HostRuntimeProvisioningStatus['installation'],
): string | null {
  if (installation.state === 'failed') return t('execution_target.provision_failed')
  if (installation.state === 'queued' || installation.state === 'installing') {
    return t('execution_target.provisioning', { version: installation.desired_version })
  }
  if (installation.active_version !== installation.desired_version) {
    return t('execution_target.provision_mismatch', { active: installation.active_version ?? t('execution_target.unreported'), desired: installation.desired_version })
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
  onCopyChange,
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
  /** The chosen runtime copy as its Host reports it, so the model source beside this picker describes the same one. */
  onCopyChange?: (copy: NativeSourceCopy | null) => void
}) {
  const { t } = useAppTranslation()
  const isInstanceAdmin = useIsInstanceAdmin()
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
  const [provisioningRound, setProvisioningRound] = useState(0)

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

  // Every read of the target list is numbered when it is sent. An answer is
  // shown only while it is newer than what is shown, whichever of the mount, a
  // return to this tab, Install or Register asked for it.
  const targetReads = useRef({ sent: 0, shown: 0, reload: 0 })
  const showTargets = useCallback((read: number, next: HostExecutionTarget[]) => {
    if (read <= targetReads.current.shown) return
    targetReads.current.shown = read
    setTargets(next)
  }, [])

  const reload = useCallback(async () => {
    const read = ++targetReads.current.sent
    targetReads.current.reload = read
    setLoading(true)
    setError(null)
    try {
      const [targetResponse, adapterResponse] = await Promise.all([
        hostsApi.executionTargets(projectId || null),
        hostsApi.listRuntimeDefinitions(),
      ])
      showTargets(read, targetResponse.targets)
      setAdapterCatalog(adapterResponse.items)
    } catch (caught) {
      if (targetReads.current.reload === read && targetReads.current.shown < read) setError(errMsg(caught))
    } finally {
      // A later reload is still loading, and ends this itself.
      if (targetReads.current.reload === read) setLoading(false)
    }
  }, [projectId, showTargets])

  useEffect(() => {
    void reload()
    // Reads sent for one Project say nothing about the next one's.
    return () => { targetReads.current.shown = targetReads.current.sent }
  }, [reload])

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
        display_name: t('execution_target.not_in_catalog', { runtime: runtimeKey }),
        installations: [],
      })
    }
    return [...byType.values()]
  }, [adapterCatalog, runtimeKey, t, target])
  const selectedAdapter = adapters.find(item => item.runtime_key === runtimeKey) ?? null
  // A Provider-bound Agent spends no account, so an added one is offered only where it is already chosen.
  const installations = (selectedAdapter?.installations ?? []).filter(item => backendMode === 'runtime_native' || !item.native_account || item.id === value?.installation)
  const selectedInstallation = installations.find(item => item.id === value?.installation) ?? null
  const copy = useMemo<NativeSourceCopy | null>(() => target && selectedInstallation && selectedAdapter ? {
    hostName: target.host_name, hostKind: target.host_kind, runtimeKey: selectedAdapter.runtime_key, runtimeName: selectedAdapter.display_name, installation: selectedInstallation,
  } : null, [selectedAdapter, selectedInstallation, target])
  useEffect(() => { onCopyChange?.(copy) }, [copy, onCopyChange])
  // Lifecycle, not label: a Server Runtime target is `hosts.kind === 'server'`.
  const isServerTarget = target?.host_kind === 'server'
  const selectedInstallationUnreported = Boolean(
    // A removed account stays named as the choice it is: nothing stands in for it.
    (isServerTarget || installationAccountId(value?.installation)) && value?.host_id === hostId && value.installation && !selectedInstallation,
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
  }, [serverProvisioningHostId, provisioningRound])
  const provisioningNote = isServerTarget && serverProvisioning
    ? serverProvisioningNote(t, serverProvisioning.installation)
    : null
  const accountProblem = backendMode === 'runtime_native' && selectedInstallation?.native_account
    ? selectedInstallation.native_account.disabled ? 'disabled' : selectedInstallation.native_account.identity_mismatch ? 'mismatch' : selectedInstallation.native_account.identity_unconfirmed ? 'unconfirmed' : null : null
  const signedOut = backendMode === 'runtime_native' && value !== null && !accountProblem && selectedInstallation?.logged_in === false

  // Both notes lead to another tab, so what is being filled in here stays.
  // Coming back reads the facts again and selects nothing.
  const awaitingFix = provisioningNote !== null || signedOut || accountProblem !== null
  // A layout effect: it stops listening in the commit that takes the note away,
  // not in a later task, where one more return would still ask again.
  useLayoutEffect(() => {
    if (!awaitingFix) return undefined
    const reread = () => {
      const read = ++targetReads.current.sent
      setProvisioningRound(round => round + 1)
      hostsApi.executionTargets(projectId || null)
        .then(response => showTargets(read, response.targets), () => { /* what is shown stays; the next return tries again */ })
    }
    window.addEventListener('focus', reread)
    return () => window.removeEventListener('focus', reread)
  }, [awaitingFix, projectId, showTargets])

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
    const nextInstallation = firstCopy(nextInstalledRuntime?.installations)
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
    if (selectedAdapter && installations[0]) emitSelection(nextMode, nextLocationId, runtimeKey, value?.installation ?? (firstCopy(installations) ?? installations[0]).id)
  }

  function selectLocation(nextLocationId: string) {
    selectionGeneration.current += 1
    setDraftLocationId(nextLocationId)
    if (selectedAdapter && installations[0]) emitSelection('location', nextLocationId, runtimeKey, value?.installation ?? (firstCopy(installations) ?? installations[0]).id)
  }

  function selectAdapter(nextRuntimeKey: string) {
    selectionGeneration.current += 1
    setDraftRuntimeKey(nextRuntimeKey)
    onRuntimeChange?.(nextRuntimeKey)
    const nextAdapter = adapters.find(item => item.runtime_key === nextRuntimeKey)
    const nextInstallation = firstCopy(nextAdapter?.installations)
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
      toast.success(t('execution_target.registered'))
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
      if (!result.ok) throw new Error(result.error ?? t('execution_target.install_failed'))
      // Installed on the Host either way; only a live mount rereads, and it
      // selects the copy only while the person's choice is still the one this
      // Install was for. A replaced mount, or a newer choice in this one, would
      // otherwise have its Host, runtime, workspace and provider overwritten.
      if (mounted.current) {
        await reload()
        if (mounted.current && selectionGeneration.current === generation && result.installation) emitSelection(workspaceMode, workspaceMode === 'managed' ? null : locationId, runtimeKey, result.installation)
      }
      toast.success(t('execution_target.installed', { runtime: selectedAdapter?.display_name ?? runtimeKey }))
    } catch (caught) {
      toast.error(errMsg(caught))
    } finally {
      setInstalling(null)
    }
  }

  function copyAccountNote(installation: NonNullable<NativeSourceCopy['installation']>): string | null {
    if (installation.native_account?.disabled) return t('native_accounts.disabled')
    if (installation.native_account?.identity_mismatch) return t('native_accounts.mismatch')
    if (installation.native_account?.identity_unconfirmed) return t('native_accounts.unconfirmed')
    if (installation.login_unshareable) return t('model_source.copy_unshareable')
    if (installation.logged_in === null || installation.logged_in === undefined) return null
    return t(installation.logged_in ? 'model_source.copy_signed_in' : 'model_source.copy_signed_out')
  }

  const serverTarget = targets.find(item => item.host_kind === 'server')
  const hostOptions = [
    // The Server Runtime is a real Host row, so it is offered only when the
    // server actually returned it. Until then it is shown disabled with the
    // reason rather than as a choice whose selection resolves to nothing.
    ...(serverTarget
      ? []
      // While the list loads nothing is known to be unavailable yet.
      : [{ value: 'server', label: t(loading ? 'execution_target.server' : 'execution_target.server_unavailable'), disabled: true }]),
    // A saved Host this viewer cannot list (another person's paired machine) is
    // named generically: its id is not a label, and its status is not guessed.
    // Only a list that loaded can say it is not there; while it loads or after
    // it failed, the Host is just the saved one.
    ...(value?.host_id && !targets.some(item => item.host_id === value.host_id)
      ? [{ value: value.host_id, label: t(loading || error ? 'management_ui.host_target.saved_host' : 'management_ui.host_target.unlisted_host'), disabled: true }]
      : []),
    ...targets.map(item => ({ value: item.host_id, label: `${item.host_name} · ${t(item.host_online === false ? 'execution_target.offline' : 'execution_target.online')}` })),
  ]
  const selectedHostValue = hostId || serverTarget?.host_id || 'server'

  return (
    <div className="space-y-2 rounded-md border border-border bg-muted/20 p-3" data-testid="host-execution-target-picker">
      <div className="flex items-center justify-between gap-2">
        <div>
          <p className="text-xs font-medium">{t('execution_target.title')}</p>
          <p className="text-[11px] text-muted-foreground">
            {!projectId
              ? t('execution_target.hint_space')
              : !loading && targets.length === 0
                ? t('execution_target.hint_no_location')
                : t('execution_target.hint_hosts')}
          </p>
        </div>
        {loading && <Loader2 className="size-3.5 animate-spin text-muted-foreground" />}
      </div>
      <Select
        ariaLabel={t('execution_target.host')}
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
          {t('execution_target.paired_trust')}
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
            ariaLabel={optionalDefaultFolder ? t('management_ui.host_target.default_folder') : t('execution_target.workspace_mode')}
            value={workspaceMode}
            onChange={mode => selectMode(mode as 'location' | 'managed')}
            options={[
              ...(target.managed_workspace_available ? [{ value: 'managed', label: optionalDefaultFolder
                ? t('management_ui.host_target.no_default_folder')
                : t('execution_target.managed') }] : []),
              ...(locations.length > 0 ? [{ value: 'location', label: optionalDefaultFolder
                ? t('management_ui.host_target.choose_default_folder')
                : t('execution_target.location') }] : []),
            ]}
            disabled={disabled}
          />
          {workspaceMode === 'location' && <Select
            ariaLabel={t('execution_target.location_label')}
            value={locationId}
            onChange={selectLocation}
            options={locations.map(location => ({
              value: location.id,
              label: `${location.folder_name}${location.display_path ? ` · ${location.display_path}` : ''}${location.execution_ready ? '' : ` · ${t('execution_target.not_ready')}`}`,
              disabled: !location.execution_ready,
            }))}
            disabled={disabled || locations.length === 0}
          />}
          {projectId && !managedOnly && (
            <div className="space-y-2">
              <Button type="button" size="sm" variant="ghost" className="px-1 text-xs" disabled={disabled} onClick={() => setRegisterOpen(open => !open)}>
                {registerOpen ? t('execution_target.register_hide') : t('execution_target.register_show')}
              </Button>
              {registerOpen && hostId && (
                <div className="space-y-2">
                  <HostDirectoryBrowser hostId={hostId} value={registerPath} onChange={setRegisterPath} disabled={disabled || registering} />
                  <div className="flex items-center gap-2">
                    <Input
                      aria-label={t('execution_target.folder_name')}
                      placeholder={t('execution_target.folder_name')}
                      value={registerName}
                      onChange={event => setRegisterName(event.target.value)}
                      className="h-8 text-xs"
                      disabled={disabled || registering}
                    />
                    <Button type="button" size="sm" disabled={disabled || registering || !registerPath || !registerName.trim()} onClick={() => void registerDirectory()}>
                      {registering ? t('execution_target.registering') : t('execution_target.register')}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
          <Select
            ariaLabel={t('execution_target.runtime')}
            value={runtimeKey}
            onChange={selectAdapter}
            options={adapters.map(adapter => ({ value: adapter.runtime_key, label: adapter.display_name }))}
            disabled={disabled || adapters.length === 0}
          />
          {selectedAdapter && (installations.length > 0 || selectedInstallationUnreported) ? (
            <Select
              ariaLabel={t('execution_target.installation')}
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
                  ? [{ value: value.installation, label: `${installationText(value.installation)} · ${t('execution_target.not_reported')}`, disabled: true }]
                  : []),
                ...installations.map(installation => ({
                  value: installation.id,
                  // Kept selectable while it is the choice, so the page can say why it does not work.
                  disabled: backendMode === 'runtime_native' && installation.id !== value?.installation && Boolean(installation.native_account?.disabled || installation.native_account?.identity_mismatch || installation.native_account?.identity_unconfirmed),
                  label: [installationText(installation.id, installation.native_account?.label), installationVersion(installation, adapterCatalog.find(item => item.runtime_key === runtimeKey)), ...(backendMode === 'runtime_native' ? [copyAccountNote(installation)] : [])].filter(Boolean).join(' · '),
                })),
              ]}
              disabled={disabled}
            />
          ) : (
            <div className="flex items-center justify-between gap-2 rounded border border-dashed border-border px-2 py-1.5 text-xs">
              {isServerTarget
                ? <span className="text-muted-foreground">{t('execution_target.server_managed')}</span>
                : <>
                  <span className="text-muted-foreground">{t('execution_target.none_installed')}</span>
                  <Button type="button" size="sm" variant="outline" disabled={disabled || Boolean(installing)} onClick={() => void install()}>
                    {installing ? <Loader2 className="size-3 animate-spin" /> : t('execution_target.install')}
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
                  {t(`execution_target.state_${serverProvisioning.installation.state}`, { defaultValue: serverProvisioning.installation.state })}
                </Badge>
                <span className="text-muted-foreground">{provisioningNote}</span>
              </div>
              {serverProvisioning.installation.error && (
                <p className="text-destructive">{serverProvisioning.installation.error}</p>
              )}
              {isInstanceAdmin ? <SpaceLink to={commandCenterHostPath(serverProvisioning.host_id, 'runtime')} target="_blank" rel="noreferrer" className="underline underline-offset-2"
                aria-label={`${t('execution_target.retry_provisioning')} (${t('runtime_trial.new_tab')})`}>
                {t('execution_target.retry_provisioning')}
              </SpaceLink> : <p className="text-muted-foreground">{t('execution_target.ask_admin')}</p>}
            </div>
          )}
          {accountProblem && value && (
            <div className="space-y-1 text-xs" role="status">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Badge variant="warning">{t('native_accounts.blocked')}</Badge>
                {isServerTarget && !isInstanceAdmin ? <span className="text-muted-foreground">{t('model_source.sign_in_admin')}</span>
                  : <SpaceLink to={commandCenterRuntimePath({ host_id: value.host_id, runtime_key: value.runtime_key, installation: value.installation })} target="_blank" rel="noreferrer" className="underline underline-offset-2"
                    aria-label={`${t('native_accounts.manage')} (${t('runtime_trial.new_tab')})`}>{t('native_accounts.manage')}</SpaceLink>}
              </div>
              <p className="text-muted-foreground">{t(`native_accounts.${accountProblem}_help`)}</p>
            </div>
          )}
          {signedOut && value && (
            <div className="space-y-1 text-xs">
              <div className="flex items-center justify-between gap-2">
                <Badge variant="warning">{t('execution_target.signed_out')}</Badge>
                {/* Each runtime signs in its own way (a CLI login, or one of
                    its ACP methods); Command Center offers the ones this host
                    and installation actually support. */}
                {isServerTarget && !isInstanceAdmin ? <span className="text-muted-foreground">{t('model_source.sign_in_admin')}</span> : <SpaceLink to={commandCenterHostPath(value.host_id, 'runtime')} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline underline-offset-2"
                  aria-label={`${t('management_ui.host_target.sign_in')} (${t('runtime_trial.new_tab')})`}>
                  <LogIn className="size-3.5" />{t('management_ui.host_target.sign_in')}
                </SpaceLink>}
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
