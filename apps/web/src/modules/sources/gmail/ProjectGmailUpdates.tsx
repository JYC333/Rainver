import { gmailConnectorLink } from './navigation'
import { useCallback, useEffect, useState } from 'react'
import { GMAIL_APPLICATION_CATCH_UP_LIMITS, type GmailDigest, type GmailProjectApplicationAutomation, type GmailProjectEndedApplicationAutomation, type ProjectResourceGrant } from '@rainver/protocol'
import { gmailApi } from '../../../api/gmail'
import { projectResourcesApi } from '../../../api/projectResources'
import { ProjectGmailRuleCreate, ProjectGmailRuleEdit } from './ProjectGmailRuleForms'
import { SafeExternalLink } from '../../../components/SafeExternalLink'
import { StatusBadge } from '../../../components/ui/badge'
import { Button } from '../../../components/ui/button'
import { Card, CardTitle } from '../../../components/ui/card'
import { ConfirmDialog } from '../../../components/ui/dialog'
import { SpaceLink as Link } from '../../../core/spaceNav'
import { useAppTranslation } from '../../../i18n'
import { formatDateTime } from '../../../i18n/format'
import { useProjectLiveRefresh } from '../../../hooks/useProjectLiveRefresh'
import { GmailApplicationCatchUpLine, GmailMailboxMonitoring, GmailSharedMonitoringLine, useGmailStatusRefresh } from './GmailMonitoringStatus'
import { useGmailScope } from './useGmailScope'
import { gmailDigestFailureLabel, gmailDigestHasSiblings } from './gmailDigestStatus'

const seg = encodeURIComponent

export function ProjectGmailUpdates({ projectId, spaceId, scopeKey, overviewHref }: {
  projectId: string; spaceId: string; scopeKey: string; overviewHref?: string
}) {
  const { t } = useAppTranslation()
  const { run, keyFor, settle, exclusive } = useGmailScope(scopeKey)
  const [items, setItems] = useState<GmailDigest[]>([])
  // ADR 0034 §8: the Project's shared automations as every reader sees them, the caller's own included (`mine`).
  const [shared, setShared] = useState<GmailProjectApplicationAutomation[]>([])
  // Shared automations whose Gmail permission ended, so readers see "ended" and whether its owner must act, not nothing.
  const [ended, setEnded] = useState<GmailProjectEndedApplicationAutomation[]>([])
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [pauseFailed, setPauseFailed] = useState(false)
  const [changeFailed, setChangeFailed] = useState(false)
  // ADR 0040: the rule an editor is about to stop for good, and the last manual check's answer.
  const [stopping, setStopping] = useState<string | null>(null)
  const [checked, setChecked] = useState<{ digestId: string; state: 'requested' | 'running' | 'waiting'; push: boolean } | null>(null)
  // ADR 0040: the Gmail offers to this Project the caller may set rules up on — exactly the server's `can_use` (an editor's own
  // offer included; a reader's never) — and the rule being edited.
  const [offers, setOffers] = useState<ProjectResourceGrant[]>([])
  const [editing, setEditing] = useState<string | null>(null)
  const load = useCallback(async () => {
    const [result, project, grants] = await Promise.all([
      run(signal => gmailApi.digests({ spaceId, signal, reviewProjectId: overviewHref ? undefined : projectId }), 'digests'),
      run(signal => gmailApi.projectApplicationUpdates(projectId, { spaceId, signal }), 'project-digests'),
      overviewHref ? Promise.resolve(null) : run(signal => projectResourcesApi.list(projectId, { signal }), 'project-offers'),
    ])
    if (!result || !project) return
    // A Project rule on the caller's own mailbox is the Project's: it is listed with the Project's rules, not as theirs.
    setItems(result.ok ? result.value.filter(d => d.kind === 'application' && d.project_id === projectId && d.project_name !== null && d.ownership !== 'project') : [])
    setOffers(grants?.ok && grants.value.can_write ? grants.value.grants.filter(g => g.resource_kind === 'gmail_mailbox' && g.status === 'active' && g.can_use) : [])
    setShared(project.ok ? project.value.automations : [])
    setEnded(project.ok ? project.value.ended : [])
    setFailed(!result.ok || !project.ok)
  }, [projectId, run, spaceId, overviewHref])
  useEffect(() => { void load() }, [load])
  useProjectLiveRefresh(projectId, load)
  useGmailStatusRefresh(() => void load(), !overviewHref)

  const pause = (digest: GmailDigest) => exclusive('pause', async () => {
    const intent = `pause:${digest.id}`
    setBusy(true)
    setPauseFailed(false)
    const result = await run(signal => gmailApi.setDigestStatus(digest.id, 'paused', keyFor(intent), { spaceId, signal }))
    if (!result) return
    setBusy(false)
    if (result.ok) {
      settle(intent)
      setItems(current => current.map(item => item.id === digest.id ? { ...item, status: result.value.status } : item))
    } else setPauseFailed(true)
    await load()
  })

  // A Project editor pauses a shared automation, or resumes one paused by hand under its existing Gmail permission.
  const change = (digestId: string, status: 'active' | 'paused' | 'stopped') => exclusive(`project:${digestId}`, async () => {
    const intent = `project:${status}:${digestId}`
    setBusy(true)
    setChangeFailed(false)
    const result = await run(signal => gmailApi.setProjectApplicationUpdateStatus(projectId, digestId, status, keyFor(intent), { spaceId, signal }))
    if (!result) return
    setBusy(false)
    if (result.ok) settle(intent)
    else setChangeFailed(true)
    await load()
  })
  // One check of a Project rule now, leaving its schedule as it is (it says so when Gmail push is not configured).
  const checkNow = (digestId: string) => exclusive(`check:${digestId}`, async () => {
    const intent = `check:${digestId}`
    setBusy(true)
    setChangeFailed(false)
    const result = await run(signal => gmailApi.checkProjectApplicationUpdateNow(projectId, digestId, keyFor(intent), { spaceId, signal }))
    if (!result) return
    setBusy(false)
    if (result.ok) {
      settle(intent)
      setChecked({ digestId, state: result.value.state, push: result.value.push_configured })
    } else setChangeFailed(true)
    await load()
  })
  // Every Project rule, the caller's own mailbox's included; another member's personal rule that posts here.
  const others = shared.filter(item => item.ownership === 'project' || !item.mine)
  // A Project rule's record stays for everyone, its mailbox's owner too (also after the mailbox was forgotten).
  const othersEnded = ended.filter(item => !item.mine || item.ownership === 'project')
  const resumable = (digest: GmailDigest) => shared.some(item => item.mine && item.digest_id === digest.id && item.can_resume)

  if (overviewHref) {
    const interrupted = items.some(item => item.last_error_code === 'gmail_reauth_required' ||
      (item.status !== 'ended' && (item.status === 'paused' || item.attention || item.last_error_code || item.mail_recovery || item.last_delivery?.status === 'failed' ||
        item.monitoring?.mode === 'delayed' || item.monitoring?.mode === 'stopped'))) ||
      others.some(item => item.status === 'paused' || item.last_error_code || item.monitoring.mode === 'delayed' || item.last_run?.status === 'failed') ||
      othersEnded.length > 0
    const review = items.some(item => item.review_available)
    if (!failed && !interrupted && !review) return null
    return <div className="flex flex-wrap items-center gap-x-3 rounded-md border border-border bg-muted px-3 py-2 text-sm">
      <span role="status">{t(failed ? 'gmail_ui.digests.application_load_failed'
        : interrupted ? 'plugin_phd_application.overview_mail_interrupted' : 'plugin_phd_application.overview_mail_review')}</span>
      <Button asChild size="sm" variant="ghost" className="max-md:min-h-[44px]">
        <Link to={overviewHref}>{t('plugin_phd_application.overview_mail_open')}</Link>
      </Button>
      {failed && <Button size="sm" variant="ghost" className="max-md:min-h-[44px]" onClick={() => void load()}>
        {t('plugin_phd_application.retry')}
      </Button>}
    </div>
  }

  if (!items.length && !others.length && !othersEnded.length && !offers.length && !failed && !pauseFailed && !changeFailed) return null
  return <Card id="gmail-application-updates" className="mb-0 space-y-3 p-4">
    <CardTitle>{t('gmail_ui.digests.application')}</CardTitle>
    {failed && <p role="status" className="text-sm text-muted-foreground">{t('gmail_ui.digests.application_load_failed')}</p>}
    {pauseFailed && <p role="alert" className="text-sm text-destructive">{t('gmail_ui.digests.application_pause_failed')}</p>}
    {changeFailed && <p role="alert" className="text-sm text-destructive">{t('gmail_ui.digests.project.change_failed')}</p>}
    <ul className="space-y-3">
      {items.map(digest => {
        const failureLabel = gmailDigestFailureLabel(digest)
        // Ended by a lost authorization: until a new card, it needs one even once the mailbox is connected again.
        const newCard = digest.attention === 'new_card'
        const reconnect = digest.last_error_code === 'gmail_reauth_required' && !newCard && digest.status !== 'ended'
        return <li key={digest.id} className="space-y-1 text-sm">
          <StatusBadge status={reconnect || digest.attention ? 'attention' : digest.status === 'active' ? 'active' : 'inactive'}
            label={t(reconnect ? 'gmail_ui.connections.status.reauth_required' : digest.attention ? `gmail_ui.attention.state.${digest.attention}` : `gmail_ui.digests.status.${digest.status}`)} />
          {gmailDigestHasSiblings(digest, items) && <p className="text-muted-foreground">{t('gmail_ui.digests.set_up_at', { date: formatDateTime(digest.created_at) })}</p>}
          {newCard && <p role="status">{t('gmail_ui.digests.project.new_card_own')}</p>}
          {digest.runtime && <p className="text-muted-foreground">{t('gmail_ui.digests.runtime', { agent: digest.runtime.agent_name, model: digest.runtime.model_label })}</p>}
          {digest.mail_items && !reconnect && <p className="text-muted-foreground">{t('gmail_ui.digests.mail_items', digest.mail_items)}</p>}
          {digest.mail_recovery && <p role="status" className="text-muted-foreground">{t(`gmail_ui.digests.mail_recovery_${digest.mail_recovery}`)}</p>}
          {digest.status === 'active' && !digest.retry_at && <p className="text-muted-foreground">{t(digest.last_delivery?.status === 'running' ? 'gmail_ui.digests.project.last_run_running'
            : digest.attention === 'stuck' ? 'gmail_ui.attention.next.stuck' : digest.mail_items?.pending ? 'gmail_ui.digests.application_waiting' : 'gmail_ui.digests.application_idle')}</p>}
          {digest.status === 'active' && digest.monitoring && <div className="rounded-md border border-border p-3"><GmailMailboxMonitoring status={digest.monitoring} /></div>}
          {digest.catch_up && digest.status !== 'ended' && <GmailApplicationCatchUpLine catchUp={digest.catch_up} paused={digest.status === 'paused'}
            limit={GMAIL_APPLICATION_CATCH_UP_LIMITS.messagesPerCheck} days={GMAIL_APPLICATION_CATCH_UP_LIMITS.maxDays} />}
          {digest.retry_at && <p className="text-muted-foreground">{t('gmail_ui.digests.retry_at', { date: formatDateTime(digest.retry_at) })}</p>}
          {digest.status === 'paused' && (digest.last_error_code === 'gmail_digest_reconfirm_required'
            ? <p role="status">{t('gmail_ui.digests.reconfirm_required')}</p>
            : <p>{t(resumable(digest) ? 'gmail_ui.digests.project.resume_scope_shared' : 'gmail_ui.digests.resume_scope_application')}</p>)}
          {digest.status === 'active' && <p className="text-muted-foreground">{t('gmail_ui.digests.coverage_application', { date: formatDateTime(digest.covered_until) })}</p>}
          {digest.last_delivery?.status === 'failed' && <p className="text-muted-foreground">{t('gmail_ui.digests.failed_window', {
            start: formatDateTime(digest.last_delivery.window_start), end: formatDateTime(digest.last_delivery.window_end),
          })}</p>}
          {digest.last_delivered_at && <p className="text-muted-foreground">{t('gmail_ui.digests.application_last_round', { date: formatDateTime(digest.last_delivered_at) })}</p>}
          {failureLabel && <p role="status" className="text-muted-foreground">{t(`gmail_ui.digests.${failureLabel}`)}</p>}
          {!digest.last_delivered_at && digest.status === 'active' && <p className="text-muted-foreground">{t('gmail_ui.digests.application_no_delivery')}</p>}
          <div className="flex flex-wrap gap-2 pt-1">
            {(reconnect || newCard) && <Button asChild size="sm" variant={newCard ? 'outline' : 'default'} className="max-md:min-h-[44px]">
              <Link to={gmailConnectorLink(spaceId)}>{t('gmail_ui.digests.open_gmail_access')}</Link>
            </Button>}
            <Button asChild size="sm" variant={reconnect ? 'ghost' : 'outline'}>
              <Link to={`/projects/${seg(projectId)}/agents/${seg(digest.agent_id)}/chat?session=${seg(digest.session_id)}`}>
                {t('gmail_ui.private_read.open')}
              </Link>
            </Button>
            {digest.status === 'active' && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void pause(digest)}>
              {t('gmail_ui.digests.pause')}
            </Button>}
            {digest.status === 'paused' && resumable(digest) && <Button size="sm" variant="outline" disabled={busy} onClick={() => void change(digest.id, 'active')}>
              {t('gmail_ui.digests.resume')}
            </Button>}
          </div>
          {!!digest.review_items?.length && <div className="space-y-2 border-t border-border pt-2">
            <p className="font-medium">{t('gmail_ui.digests.review_title')}</p>
            <ul className="space-y-1">
              {digest.review_items.map(item => <li key={item.message_id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <p className="text-muted-foreground">{formatDateTime(item.received_at)} · <span className="text-foreground">{t(`gmail_ui.digests.review_reason.${item.reason ?? 'unclear_fact'}`)}</span></p>
                <Button asChild size="sm" variant="outline" className="max-md:min-h-[44px]"><SafeExternalLink href={item.gmail_url}>
                  {t('gmail_ui.digests.review_open_gmail')}
                </SafeExternalLink></Button>
              </li>)}
            </ul>
            {(digest.mail_items?.review ?? 0) > digest.review_items.length && <p className="text-xs text-muted-foreground">
              {t('gmail_ui.digests.review_limit', { shown: digest.review_items.length, total: digest.mail_items?.review })}
            </p>}
          </div>}
        </li>
      })}
    </ul>
    {!!(others.length || othersEnded.length) && <div className={items.length ? 'space-y-3 border-t border-border pt-3' : 'space-y-3'}>
      <p className="font-medium text-sm">{t('gmail_ui.digests.project.title')}</p>
      <ul className="space-y-3">
        {othersEnded.map(item => <li key={item.digest_id} className="space-y-1 text-sm">
          {/* Only a lost Google authorization owes its owner a step; one stopped with the permission owes nothing. */}
          <StatusBadge status={item.action === 'stopped' ? 'inactive' : 'attention'} label={t('gmail_ui.digests.status.ended')} />
          <p className="text-muted-foreground">{item.owner_name
            ? t('gmail_ui.digests.project.owner', { owner: item.owner_name }) : t('gmail_ui.digests.project.owner_unknown')}</p>
          {item.ownership === 'project'
            ? <p role="status">{t(`gmail_ui.digests.project.ended_${item.reason === 'gmail_mailbox_forgotten' ? 'project_forgotten' : 'project_stopped'}`)}</p>
            : <>
              <p role="status">{t(`gmail_ui.digests.project.ended_${item.action}`)}</p>
              <p className="text-xs text-muted-foreground">{t('gmail_ui.digests.project.ended_note')}</p>
            </>}
        </li>)}
        {others.map(item => <li key={item.digest_id} className="space-y-1 text-sm">
          {/* A Project rule waiting on a lost dependency reads nothing: it says so instead of "Active" (ADR 0040 §4). */}
          <StatusBadge status={item.waiting_on ? 'attention' : item.status === 'active' ? 'active' : 'inactive'}
            label={t(item.waiting_on ? 'gmail_ui.digests.project.waiting_badge' : `gmail_ui.digests.status.${item.status}`)} />
          {/* One member's several mailboxes on the same Agent are told apart by the server's stable marker, never the address. */}
          <p className="text-muted-foreground">{[item.owner_name
            ? t('gmail_ui.digests.project.owner', { owner: item.owner_name }) : t('gmail_ui.digests.project.owner_unknown'),
          item.mailbox_tag ? t('gmail_ui.digests.rules.mailbox_tag', { tag: item.mailbox_tag }) : null].filter(Boolean).join(' · ')}</p>
          {item.agent_name && <p className="text-muted-foreground">{t('gmail_ui.digests.runtime', { agent: item.agent_name, model: item.model_label })}</p>}
          {item.last_run && <p className="text-muted-foreground">{t(`gmail_ui.digests.project.last_run_${item.last_run.status}`, { date: formatDateTime(item.last_run.finished_at ?? item.covered_until) })}</p>}
          {!item.last_run && item.status === 'active' && <p className="text-muted-foreground">{t('gmail_ui.digests.application_no_delivery')}</p>}
          {!item.waiting_on && <GmailSharedMonitoringLine monitoring={item.monitoring} />}
          {item.status === 'active' && item.last_error_code && <p role="status" className="text-muted-foreground">{t('gmail_ui.digests.project.issue')}</p>}
          {item.retry_at && <p className="text-muted-foreground">{t('gmail_ui.digests.retry_at', { date: formatDateTime(item.retry_at) })}</p>}
          {item.ownership === 'project' && <p className="text-xs text-muted-foreground">{t('gmail_ui.digests.project.project_rule')}</p>}
          {item.waiting_on && <p role="status">{t(item.waiting_on === 'gmail_connection_unavailable'
            ? 'gmail_ui.digests.project.waiting_connection' : 'gmail_ui.digests.project.waiting_authorization')}</p>}
          {item.status === 'paused' && !item.waiting_on && <p>{t(item.ownership === 'project' ? 'gmail_ui.digests.project.paused_project_rule'
            : item.last_error_code ? 'gmail_ui.digests.project.paused_owner' : 'gmail_ui.digests.project.paused_by_hand')}</p>}
          {checked?.digestId === item.digest_id && <p role="status" className="text-muted-foreground">
            {t(`gmail_ui.digests.project.check_${checked.state}`)}{checked.push ? '' : ` ${t('gmail_ui.digests.project.check_no_push')}`}
          </p>}
          {!item.can_pause && !item.can_resume && !item.can_stop && (item.status === 'active' || !item.last_error_code) &&
            <p className="text-xs text-muted-foreground">{t(item.ownership === 'project' ? 'gmail_ui.digests.project.read_only_project_rule' : 'gmail_ui.digests.project.read_only')}</p>}
          <p className="text-xs text-muted-foreground">{t(item.ownership === 'project' ? 'gmail_ui.digests.project.owner_controls_project_rule' : 'gmail_ui.digests.project.owner_controls')}</p>
          {(item.can_pause || item.can_resume || item.can_stop || item.can_check_now || item.can_change_schedule) && <div className="flex flex-wrap gap-2 pt-1">
            {item.can_change_schedule && item.ownership === 'project' && editing !== item.digest_id && <Button size="sm" variant="outline" className="max-md:min-h-[44px]" disabled={busy}
              onClick={() => setEditing(item.digest_id)}>
              {t('gmail_ui.digests.rules.edit')}
            </Button>}
            {item.can_pause && <Button size="sm" variant="ghost" className="max-md:min-h-[44px]" disabled={busy} onClick={() => void change(item.digest_id, 'paused')}>
              {t('gmail_ui.digests.pause')}
            </Button>}
            {item.can_resume && <Button size="sm" variant="outline" className="max-md:min-h-[44px]" disabled={busy} onClick={() => void change(item.digest_id, 'active')}>
              {t('gmail_ui.digests.resume')}
            </Button>}
            {item.can_check_now && item.status === 'active' && !item.waiting_on && <Button size="sm" variant="ghost" className="max-md:min-h-[44px]" disabled={busy}
              onClick={() => void checkNow(item.digest_id)}>
              {t('gmail_ui.digests.project.check_now')}
            </Button>}
            {item.can_stop && <Button size="sm" variant="ghost" className="max-md:min-h-[44px] text-destructive" disabled={busy} onClick={() => setStopping(item.digest_id)}>
              {t('gmail_ui.digests.project.stop')}
            </Button>}
          </div>}
          {editing === item.digest_id && <ProjectGmailRuleEdit projectId={projectId} spaceId={spaceId} item={item} keyFor={keyFor} settle={settle}
            onDone={() => void load()} onClose={() => setEditing(null)} />}
        </li>)}
      </ul>
    </div>}
    <ProjectGmailRuleCreate projectId={projectId} spaceId={spaceId} offers={offers} keyFor={keyFor} settle={settle} onDone={() => void load()} />
    <ConfirmDialog
      open={stopping !== null}
      onOpenChange={open => { if (!open) setStopping(null) }}
      title={t('gmail_ui.digests.project.stop_title')}
      description={t('gmail_ui.digests.project.stop_body')}
      confirmLabel={t('gmail_ui.digests.project.stop')}
      onConfirm={() => { if (stopping) void change(stopping, 'stopped') }}
    />
  </Card>
}
