import { useCallback, useEffect, useState } from 'react'
import type { BrowserConnectorState, BrowserSettings, BrowserManagement } from '@rainver/protocol'
import { browserConnectorApi } from '../../api/notifications'
import { Button } from '../../components/ui/button'
import { Card } from '../../components/ui/card'
import { Input } from '../../components/ui/input'
import { Select, type SelectOption } from '../../components/ui/select'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { usePeriodicRefresh } from '../../hooks/usePeriodicRefresh'
import { useAppTranslation } from '../../i18n'
import { errMsg } from '../../lib/utils'

const defaults = {
  retain: false,
  launch_browser: false,
  summary: false,
  edit: false,
  capture: false,
  navigate: false,
  unknown_effects: false,
  forms: false,
  share_counts: false,
  scheduled: false,
  delegated: false,
}
// One Project grant covers one site in the owner's own turns.
const projectModes = {
  projectView: { ...defaults, capture: true, navigate: true },
  projectClick: { ...defaults, capture: true, navigate: true, unknown_effects: true },
  projectFull: { ...defaults, capture: true, navigate: true, unknown_effects: true, edit: true, forms: true },
}
const sharingFlags = ['summary', 'share_counts', 'scheduled', 'delegated']
type Channel = BrowserSettings['browser']
const names = {
  chrome: 'Chrome',
  msedge: 'Edge',
  'wsl-chrome': 'Chrome · Windows (WSL)',
  'wsl-msedge': 'Edge · Windows (WSL)',
}

export function BrowserConnectorCard() {
  const { t } = useAppTranslation()
  const label = (key: string) => t('notifications.browser.' + key)
  const spaceLabel = useSpaceLabel()
  // Every Space has its own Agents, often under the same names.
  const agentLabel = (a: BrowserConnectorState['agents'][number]) =>
    a.space_id ? a.name + ' · ' + (spaceLabel(a.space_id) ?? t('space.unknown')) : a.name
  const [state, setState] = useState<BrowserConnectorState>()
  const [host, setHost] = useState('')
  const [agent, setAgent] = useState('')
  const [scope, setScope] = useState('')
  const [channels, setChannels] = useState<Channel[]>()
  const [channel, setChannel] = useState<Channel>()
  const [origin, setOrigin] = useState('')
  const [startPath, setStartPath] = useState('')
  const [tabMode, setTabMode] = useState('independent')
  const [sites, setSites] = useState<NonNullable<BrowserSettings['sites']>>([])
  const [labels, setLabels] = useState('')
  const [automation, setAutomation] = useState('')
  const [minutes, setMinutes] = useState('')
  const [connection, setConnection] = useState('')
  const [mode, setMode] = useState('read')
  const [flags, setFlags] = useState(defaults)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const refresh = useCallback(async (signal: AbortSignal) => {
    try {
      const response = await browserConnectorApi.state(signal)
      if (!signal.aborted) setState(response)
    } catch (e) {
      if (!signal.aborted) setError(errMsg(e))
    }
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    void refresh(controller.signal)
    return () => controller.abort()
  }, [refresh])
  usePeriodicRefresh(refresh, 10000, !busy)

  const statusText = (r: { status: string; active?: number; paused?: number }) =>
    r.status === 'connected'
      ? label('connected') +
        ' · ' +
        label('running') +
        ' ' +
        r.active +
        ' · ' +
        label('paused') +
        ' ' +
        r.paused
      : label(r.status)
  useEffect(() => {
    setConnection('')
    if (!host || !channel) return
    let cancelled = false
    const poll = async () => {
      try {
        const result = await browserConnectorApi.manage({
          action: 'monitor',
          host_id: host,
          browser: channel,
        })
        if (!cancelled) setConnection(statusText(result))
      } catch {
        if (!cancelled) setConnection(label('unavailable'))
      }
    }
    if (!busy) void poll()
    const timer = setInterval(() => {
      if (!busy && !document.hidden) void poll()
    }, 15000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [host, channel, busy, t])

  async function manage(input: BrowserManagement) {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = await browserConnectorApi.manage(input)
      if (input.action === 'detect') {
        setChannels(result.browsers ?? [])
        setChannel(result.browsers?.[0])
      }
      if ('browser' in input) {
        setConnection(statusText(result))
        if (input.action === 'connect' && result.status !== 'connected') setError(statusText(result))
      }
      if (result.status === 'resume_refused' || result.status === 'control_unconfirmed') setError(statusText(result))
      if (result.status === 'authorization_resumed') setNotice(statusText(result))
      if (input.action === 'grant') {
        setStartPath('')
        setTabMode('independent')
        setScope('')
        setLabels('')
        setMinutes('')
        setSites([])
        setFlags(defaults)
        setMode('read')
        setAutomation('')
      }
      await refresh(new AbortController().signal)
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  const select = (key: string, value: string, onChange: (s: string) => void, options: SelectOption[]) => (
    <div className="min-w-0 space-y-1">
      <span className="text-sm font-medium">{label(key)}</span>
      <Select
        overlay
        className="w-full"
        ariaLabel={label(key)}
        disabled={busy}
        value={value}
        onChange={onChange}
        options={value ? options : [{ value: '', label: label(key), disabled: true }, ...options]}
      />
    </div>
  )
  const runs = state?.runs.filter((r) => r.agent_id === agent) ?? []
  const existing = tabMode === 'existing'
  const inProject = scope.startsWith('project-')
  const agentSpace = state?.agents.find((a) => a.id === agent)?.space_id
  const projects = state?.projects?.filter((p) => p.space_id === agentSpace) ?? []
  const privateTab = runs.some((r) => r.id === scope && r.private_tab) ||
    state?.tasks?.some((task) => 'task-' + task.id === scope && task.private_tab)
  const online = state?.hosts.some((h) => h.id === host && h.online)
  return (
    <Card className="space-y-4 p-4">
      <div className="space-y-1">
        <h2 className="text-lg font-semibold">{label('title')}</h2>
        <p className="text-sm text-muted-foreground">{label('description')}</p>
        <Button asChild size="sm" variant="ghost">
          <a
            href="https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm"
            target="_blank"
            rel="noreferrer"
          >
            {label('install')} ↗
          </a>
        </Button>
      </div>
      {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
      {error && (
        <p role="alert" className="break-words text-sm text-destructive">
          {error}
        </p>
      )}
      {state &&
        (state.hosts.length ? (
          <>
            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-0 flex-1">
                {select(
                  'host',
                  host,
                  (v) => {
                    setSites([])
                    setHost(v)
                    setChannels(undefined)
                    setChannel(undefined)
                  },
                  state.hosts.map((h) => ({
                    value: h.id,
                    label: h.name + (h.online ? '' : ' · ' + label('offline')),
                    disabled: !h.online,
                  })),
                )}
              </div>
              <Button
                variant="outline"
                disabled={!online || busy}
                onClick={() => manage({ action: 'detect', host_id: host })}
              >
                {label('detect')}
              </Button>
            </div>
            {channels && !channels.length && <p role="status">{label('empty')}</p>}
            {channel && channels && (
              <>
                <div className="grid gap-3 sm:grid-cols-2">
                  {select(
                    'device',
                    channel,
                    (v) => setChannel(v as Channel),
                    channels.map((c) => ({ value: c, label: names[c] })),
                  )}
                  <div className="flex flex-wrap items-end gap-2 sm:col-span-2">
                    {(['connect', 'disconnect'] as const).map((action) => (
                      <Button
                        key={action}
                        variant="outline"
                        disabled={busy || !online}
                        onClick={() => manage({ action, host_id: host, browser: channel })}
                      >
                        {label(action)}
                      </Button>
                    ))}
                    <span role="status" className="text-sm">
                      {connection}
                    </span>
                  </div>
                  {select(
                    'agent',
                    agent,
                    (v) => {
                      setAgent(v)
                      setScope('')
                      if (inProject) {
                        setMode('read')
                        setFlags(defaults)
                      }
                      setTabMode('independent')
                      setAutomation('')
                      setMinutes('')
                    },
                    state.agents.map((a) => ({ value: a.id, label: agentLabel(a) })),
                  )}
                  {select('scope', scope, (value) => {
                    if (value.startsWith('project-') !== inProject) {
                      setMode(inProject ? 'read' : 'projectView')
                      setFlags(inProject ? defaults : projectModes.projectView)
                      setSites([])
                      setLabels('')
                      setAutomation('')
                      setMinutes('')
                    }
                    setScope(value)
                    // In a Project, start from the tab the person opened and signed in to.
                    setTabMode(value.startsWith('project-') ? 'existing' : 'independent')
                    if (value.startsWith('project-')) setStartPath('')
                  }, [
                    ...projects.map((p) => ({ value: 'project-' + p.id, label: label('project') + ' · ' + p.name })),
                    ...(state.tasks ?? []).map((task) => ({
                      value: 'task-' + task.id,
                      label: label(task.private_tab ? 'privateTask' : 'task') + ' · ' + task.title,
                    })),
                    ...runs.map((r) => ({
                      value: r.id,
                      label: label('run') + ' · ' + new Date(r.created_at).toLocaleString(),
                    })),
                    { value: '*', label: label('standing') },
                  ])}
                  {select(
                    'mode',
                    mode,
                    (v) => {
                      setMode(v)
                      setLabels('')
                      setFlags(v in projectModes ? projectModes[v as keyof typeof projectModes]
                        : inProject ? flags : { ...defaults, edit: v === 'edit' })
                    },
                    (inProject ? [...Object.keys(projectModes), 'custom'] : ['read', 'edit', 'custom']).map((v) => ({ value: v, label: label(v) })),
                  )}
                </div>
                {inProject && <p className="text-sm text-muted-foreground">{label('projectHelp')}</p>}
                <label className="block space-y-1 text-sm">
                  {label('site')}
                  <Input
                    placeholder="https://example.com"
                    value={origin}
                    onChange={(e) => setOrigin(e.target.value)}
                  />
                </label>
                {select('tabMode', tabMode, (v) => {
                  setTabMode(v)
                  if (v === 'existing') {
                    setSites([])
                    setStartPath('')
                    setFlags({ ...flags, launch_browser: false, summary: false, share_counts: false, scheduled: false, delegated: false })
                  }
                }, [
                  { value: 'independent', label: label('independent') },
                  { value: 'existing', label: label('existing'), disabled: !privateTab && !inProject },
                ])}
                {existing ? (
                  <p className="text-sm text-muted-foreground">{label(inProject ? 'projectTabHelp' : 'existingHelp')}</p>
                ) : (
                  <label className="block space-y-1 text-sm">
                    {label('startPath')}
                    <Input placeholder="/" value={startPath} onChange={(e) => setStartPath(e.target.value)} />
                  </label>
                )}
                {!existing && scope.startsWith('task-') && !flags.share_counts && (
                  <p className="text-sm text-muted-foreground">{label('taskSharing')}</p>
                )}
                {sites.map((site, i) => (
                  <div key={i} className="grid items-end gap-2 sm:grid-cols-[1fr_1fr_auto]">
                    <Input
                      aria-label={label('site') + ' ' + (i + 2)}
                      value={site.origin}
                      onChange={(e) =>
                        setSites(sites.map((x, j) => (i === j ? { ...x, origin: e.target.value } : x)))
                      }
                    />
                    {select(
                      'device',
                      site.browser,
                      (v) => setSites(sites.map((x, j) => (i === j ? { ...x, browser: v as Channel } : x))),
                      channels.map((c) => ({ value: c, label: names[c] })),
                    )}
                    <Button variant="outline" onClick={() => setSites(sites.filter((_, j) => i !== j))}>
                      {label('remove')}
                    </Button>
                  </div>
                ))}
                {!existing && !inProject && sites.length < 7 && (
                  <Button
                    variant="ghost"
                    onClick={() => setSites([...sites, { origin: '', browser: channel }])}
                  >
                    {label('add')}
                  </Button>
                )}
                {mode === 'custom' &&
                  (Object.keys(flags) as (keyof typeof flags)[]).filter(key =>
                    !(existing && key === 'launch_browser') && !((existing || inProject) && sharingFlags.includes(key))
                  ).map((key) => (
                    <label key={key} className="flex items-start gap-2 pr-9 text-sm sm:pr-0">
                      <input
                        type="checkbox"
                        checked={flags[key]}
                        onChange={(e) => setFlags({ ...flags, [key]: e.target.checked })}
                      />
                      {label(key)}
                    </label>
                  ))}
                {flags.forms && (!flags.navigate || !flags.unknown_effects) && (
                  <p role="status" className="text-sm text-muted-foreground">{label('formsHelp')}</p>
                )}
                {flags.summary && (
                  <label className="block text-sm">
                    {label('labels')}
                    <Input value={labels} onChange={(e) => setLabels(e.target.value)} />
                  </label>
                )}
                {flags.scheduled &&
                  scope === '*' &&
                  select(
                    'schedule',
                    automation,
                    (v) => {
                      setAutomation(v)
                      setMinutes('')
                    },
                    [
                      { value: '*', label: label('allSchedules') },
                      ...(state.automations ?? [])
                        .filter((a) => a.agent_id === agent)
                        .map((a) => ({ value: a.id, label: a.name })),
                    ],
                  )}
                {flags.scheduled && scope === '*' && automation && automation !== '*' && (
                  <label className="block text-sm">
                    {label('minutes')}
                    <Input
                      type="number"
                      min={1}
                      max={1440}
                      value={minutes}
                      onChange={(e) => setMinutes(e.target.value)}
                    />
                  </label>
                )}
                <Button
                  disabled={
                    busy ||
                    (flags.scheduled && scope === '*' && !automation) ||
                    !online ||
                    !agent ||
                    !origin ||
                    (existing && !privateTab && !inProject) ||
                    (flags.forms && (!flags.navigate || !flags.unknown_effects)) ||
                    ((flags.summary || flags.scheduled || flags.delegated || (!existing && scope.startsWith('task-'))) &&
                      !flags.share_counts) ||
                    !(scope === '*' || scope.startsWith('task-') || projects.some((p) => 'project-' + p.id === scope) || runs.some((r) => r.id === scope))
                  }
                  onClick={() =>
                    manage({
                      action: 'grant',
                      host_id: host,
                      agent_id: agent,
                      run_id: scope === '*' || scope.startsWith('task-') || inProject ? null : scope,
                      task_id: scope.startsWith('task-') ? scope.slice(5) : undefined,
                      project_id: inProject ? scope.slice(8) : undefined,
                      settings: {
                        ...flags,
                        existing_tab: existing || undefined,
                        start_path: startPath.trim() || undefined,
                        sites: sites.map((x) => ({ ...x, origin: x.origin.trim().replace(/\/$/, '') })),
                        automation_id:
                          flags.scheduled && scope === '*' && automation !== '*' ? automation : undefined,
                        catch_up_minutes:
                          flags.scheduled && scope === '*' && minutes ? Number(minutes) : undefined,
                        shared_controls: flags.summary
                          ? labels
                              .split(/[,，]/)
                              .map((v) => v.trim())
                              .filter(Boolean)
                          : undefined,
                        origin: origin.trim().replace(/\/$/, ''),
                        browser: channel,
                      },
                    })
                  }
                >
                  {label('grant')}
                </Button>
              </>
            )}
          </>
        ) : (
          <p className="text-sm text-muted-foreground">{label('noHost')}</p>
        ))}
      {state?.grants.map((g) => (
        <div key={g.id} className="space-y-2 border-t pt-3 text-sm">
          <p className="break-all font-medium">
            {state.agents.filter((a) => a.id === g.agent_id).map(agentLabel)[0] ?? label('unavailable')} ·{' '}
            {g.settings.origin}{g.settings.start_path ?? ''}
          </p>
          <p>
            {state.hosts.find((h) => h.id === g.host_id)?.name} · {names[g.settings.browser]} ·{' '}
            {label(g.paused ? 'paused' : 'active')} ·{' '}
            {label(g.task_key === '*' ? 'standing' : g.settings.project_scope ? 'project' : g.settings.task_scope ? 'task' : 'run')}
            {g.settings.existing_tab && ' · ' + label('existing')}
          </p>
          {g.settings.sites?.map((site, i) => (
            <p className="break-all" key={i}>
              {i + 2} · {site.origin} · {names[site.browser]}
            </p>
          ))}
          {g.settings.task_scope && <p>{state.tasks?.find((task) => task.id === g.task_key)?.title}</p>}
          {g.settings.project_scope && (
            <p className="break-words">{state.projects?.find((p) => p.id === g.task_key)?.name ?? label('unavailable')}</p>
          )}
          {g.settings.automation_id && (
            <p>
              {state.automations?.find((a) => a.id === g.settings.automation_id)?.name}
              {g.settings.catch_up_minutes && ' · ' + g.settings.catch_up_minutes + ' min'}
            </p>
          )}
          <p className="break-words">{g.settings.shared_controls?.join(' · ')}</p>
          <p>
            {[
              label(g.settings.edit || g.settings.unknown_effects ? 'inspect' : 'read'),
              ...Object.keys(defaults)
                .filter((k) => g.settings[k as keyof typeof defaults])
                .map(label),
            ].join(' · ')}
          </p>
          <div className="flex flex-wrap gap-2">
            {(
              [
                ...(g.paused
                  ? ['resume' as const]
                  : ['pause' as const, 'takeover' as const, 'resume' as const]),
                'revoke',
              ] as const
            ).map((action) => (
              <Button
                key={action}
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => manage({ action, id: g.id })}
              >
                {label(action)}
              </Button>
            ))}
          </div>
        </div>
      ))}
    </Card>
  )
}
