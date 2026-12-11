import { useEffect, useId, useState } from 'react'
import { Settings, Users, Mail, Send, Globe2, ShieldAlert, Puzzle, History, Search, ScrollText, Eye, BellRing } from 'lucide-react'
import { toast } from 'sonner'
import { SpaceLink as Link } from '../../core/spaceNav'
import { useAuth } from '../../contexts/AuthContext'
import { useSpace } from '../../contexts/SpaceContext'
import { spaceEgressApi, spacesApi } from '../../api/client'
import { Card, CardTitle } from '../../components/ui/card'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Badge } from '../../components/ui/badge'
import { UserAvatar } from '../../components/UserAvatar'
import { cn, errMsg } from '../../lib/utils'
import { CustomSourceSpacePolicyPanel } from './CustomSourceSpacePolicyPanel'
import { ObjectSchemaPanel } from './ObjectSchemaPanel'
import { promptLibraryPath } from '../prompts/paths'
import type { MemberRole, SpaceMember, SpaceOversightMode } from '../../types/api'
import { OneTimeLink } from '../../components/OneTimeLink'
import { useAppTranslation } from '../../i18n'

const INVITE_ROLES: MemberRole[] = ['admin', 'member', 'viewer']

const OVERSIGHT_MODE_LABELS: Record<SpaceOversightMode, { label: string; description: string }> = {
  none: { label: 'None', description: "Owners/admins see only what any member would — no extra visibility." },
  summary: { label: 'Summary', description: "Owners/admins can see a summary of other members' private content." },
  content: { label: 'Content', description: "Owners/admins can see the full content of other members' private content." },
  full: { label: 'Full', description: "Owners/admins can see everything, including highly restricted memory." },
}

function canManageSpace(role: MemberRole | undefined): boolean {
  return role === 'owner' || role === 'admin'
}

export default function SpaceSettingsPage() {
  const { t } = useAppTranslation()
  const headingId = useId()
  const { currentUser } = useAuth()
  const { activeSpaceId, activeSpaceName, spaces, reloadSpaces } = useSpace()
  const activeSpace = spaces.find(s => s.id === activeSpaceId)
  const manageable = canManageSpace(activeSpace?.role)
  const waitingForSpace = Boolean(activeSpaceId && !activeSpace && spaces.length === 0)

  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteLink, setInviteLink] = useState<{ email: string; link: string } | null>(null)
  const [inviteRole, setInviteRole] = useState<MemberRole>('member')
  const [inviting, setInviting] = useState(false)
  const currentUserId = currentUser?.id
  const [memberResult, setMemberResult] = useState<{
    spaceId: string
    userId: string
    members: SpaceMember[]
    error: string | null
  } | null>(null)
  const [membersRetry, setMembersRetry] = useState(0)
  const canLoadMembers = Boolean(currentUserId && activeSpaceId && manageable)
  const currentMembers = canLoadMembers && memberResult?.spaceId === activeSpaceId
    && memberResult?.userId === currentUserId ? memberResult : null
  const members = currentMembers?.members ?? []
  const membersError = currentMembers?.error ?? null
  const loadingMembers = canLoadMembers && !currentMembers
  const [snapshotDefaultDays, setSnapshotDefaultDays] = useState('')
  const [snapshotDefaultCount, setSnapshotDefaultCount] = useState('')
  const [savingSnapshotDefaults, setSavingSnapshotDefaults] = useState(false)
  // Saving sends both defaults, so an unread Space must not be saved: empty
  // fields would write null over whatever it holds.
  const [snapshotDefaultsLoaded, setSnapshotDefaultsLoaded] = useState(false)
  const [savingEgressNotifications, setSavingEgressNotifications] = useState(false)

  useEffect(() => {
    setMemberResult(null)
    if (!currentUserId || !activeSpaceId || !manageable) return
    let current = true
    const scope = { spaceId: activeSpaceId, userId: currentUserId }
    void spacesApi.members(activeSpaceId)
      .then(members => { if (current) setMemberResult({ ...scope, members, error: null }) })
      .catch(error => { if (current) setMemberResult({ ...scope, members: [], error: errMsg(error) }) })
    return () => { current = false }
  }, [activeSpaceId, currentUserId, manageable, membersRetry])

  useEffect(() => {
    if (!activeSpaceId || !manageable) return
    let cancelled = false
    setSnapshotDefaultsLoaded(false)
    setSnapshotDefaultDays('')
    setSnapshotDefaultCount('')
    spacesApi.getSnapshotDefaults(activeSpaceId)
      .then(d => {
        if (cancelled) return
        setSnapshotDefaultDays(d.snapshot_retention_days_default !== null ? String(d.snapshot_retention_days_default) : '')
        setSnapshotDefaultCount(d.snapshot_max_count_default !== null ? String(d.snapshot_max_count_default) : '')
        setSnapshotDefaultsLoaded(true)
      })
      .catch(err => { if (!cancelled) toast.error(errMsg(err)) })
    return () => { cancelled = true }
  }, [activeSpaceId, manageable])

  async function handleSaveSnapshotDefaults() {
    if (!activeSpaceId) return
    const days = snapshotDefaultDays.trim() ? Number(snapshotDefaultDays) : null
    const count = snapshotDefaultCount.trim() ? Number(snapshotDefaultCount) : null
    if (days !== null && (!Number.isSafeInteger(days) || days < 1)) { toast.error('Retention days must be a positive integer'); return }
    if (count !== null && (!Number.isSafeInteger(count) || count < 1)) { toast.error('Max count must be a positive integer'); return }
    setSavingSnapshotDefaults(true)
    try {
      await spacesApi.updateSnapshotDefaults(activeSpaceId, {
        snapshot_retention_days_default: days,
        snapshot_max_count_default: count,
      })
      toast.success('Space default snapshot settings saved')
    } catch (err) {
      toast.error(errMsg(err))
    } finally {
      setSavingSnapshotDefaults(false)
    }
  }

  async function handleInvite(e: React.FormEvent) {
    e.preventDefault()
    if (!inviteEmail.trim() || !activeSpaceId) return
    setInviting(true)
    try {
      const inv = await spacesApi.invite(activeSpaceId, { email: inviteEmail.trim(), role: inviteRole })
      toast.success(t('management_ui.space_invite.invite_created', { email: inv.invited_email }))
      setInviteLink({ email: inv.invited_email, link: `${window.location.origin}/invitations/claim#token=${encodeURIComponent(inv.token)}` })
      setInviteEmail('')
    } catch (err) {
      toast.error(errMsg(err))
    } finally {
      setInviting(false)
    }
  }

  async function handleToggleEgressNotifications() {
    if (!activeSpaceId || !activeSpace) return
    setSavingEgressNotifications(true)
    try {
      const enabled = !activeSpace.egress_notifications_enabled
      await spaceEgressApi.updateNotifications(activeSpaceId, enabled)
      await reloadSpaces()
      toast.success(`Cross-Space egress notifications ${enabled ? 'enabled' : 'disabled'}`)
    } catch (err) {
      toast.error(errMsg(err))
    } finally {
      setSavingEgressNotifications(false)
    }
  }

  const title = activeSpaceName ?? activeSpace?.name ?? 'Space'

  return (
    <div className="p-6 space-y-6 max-w-4xl" id={headingId}>
      <div className="flex items-center gap-4 pb-4 border-b border-border">
        <div
          className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0"
          style={{
            background: 'color-mix(in oklch, var(--primary) 12%, transparent)',
            border: '1px solid color-mix(in oklch, var(--primary) 35%, transparent)',
          }}
        >
          <Settings className="size-5 text-accent-foreground" />
        </div>
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight">Space Settings</h1>
          <p className="text-sm text-muted-foreground truncate">
            Manage space-level configuration for {title}.
          </p>
        </div>
      </div>

      {waitingForSpace ? (
        <Card>
          <CardTitle>Loading space</CardTitle>
          <p className="text-sm text-muted-foreground">Loading space permissions…</p>
        </Card>
      ) : !activeSpaceId ? (
        <Card>
          <CardTitle>Select a space</CardTitle>
          <p className="text-sm text-muted-foreground">
            Space settings are available from a concrete space route.
          </p>
        </Card>
      ) : !manageable ? (
        <Card>
          <CardTitle className="flex items-center gap-2">
            <ShieldAlert className="size-3.5" /> Space admin required
          </CardTitle>
          <p className="text-sm text-muted-foreground">
            Only this space's owner or admins can view and change space settings.
          </p>
        </Card>
      ) : (
        <>
          <Card>
            <CardTitle className="flex items-center gap-2">
              <Eye className="size-3.5" /> Oversight
            </CardTitle>
            <p className="text-sm text-muted-foreground mb-3">
              {OVERSIGHT_MODE_LABELS[activeSpace?.oversight_mode ?? 'none'].description}
              {' '}Set once at Space creation and cannot be changed afterwards.
            </p>
            <Badge variant="outline">{OVERSIGHT_MODE_LABELS[activeSpace?.oversight_mode ?? 'none'].label}</Badge>
          </Card>

          <Card>
            <CardTitle className="flex items-center gap-2">
              <BellRing className="size-3.5" /> Cross-Space egress notifications
            </CardTitle>
            <p className="text-sm text-muted-foreground mb-3">
              Notify current members, using source pointers only, when this Space's content leaves it:
              a member explicitly stores a conclusion that combines this Space with another, or a member's
              personal Assistant gives its model or a WeChat reply what that member reads here, such as
              Notes, Tasks or a Household calendar. The content itself is never included. Changes apply
              to later releases and are broadcast to every current member.
            </p>
            <div className="flex items-center gap-3">
              <Badge variant={activeSpace?.egress_notifications_enabled ? 'success' : 'outline'}>
                {activeSpace?.egress_notifications_enabled ? 'Enabled' : 'Disabled'}
              </Badge>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={savingEgressNotifications}
                onClick={handleToggleEgressNotifications}
              >
                {savingEgressNotifications
                  ? 'Saving…'
                  : activeSpace?.egress_notifications_enabled
                    ? 'Disable notifications'
                    : 'Enable notifications'}
              </Button>
            </div>
          </Card>


          <CustomSourceSpacePolicyPanel />

          <ObjectSchemaPanel />

          <Card>
            <CardTitle className="flex items-center gap-2">
              <Puzzle className="size-3.5" /> Optional Modules
            </CardTitle>
            <p className="text-sm text-muted-foreground mb-3">
              Enable or disable official optional modules for this space.
            </p>
            <Button asChild variant="outline" size="sm">
              <Link to="/plugins">Manage Modules</Link>
            </Button>
          </Card>

          <Card>
            <CardTitle className="flex items-center gap-2">
              <Globe2 className="size-3.5" /> Network Profiles
            </CardTitle>
            <p className="text-sm text-muted-foreground mb-3">
              Configure direct and proxy routing profiles used by this space.
            </p>
            <Button asChild variant="outline" size="sm">
              <Link to="/network-profiles">Open Network Profiles</Link>
            </Button>
          </Card>

          <Card>
            <CardTitle className="flex items-center gap-2">
              <History className="size-3.5" /> Snapshot Rollback Defaults
            </CardTitle>
            <p className="text-sm text-muted-foreground mb-3">
              Default retention for code-patch rollback snapshots. Project Folders without an explicit
              override use these defaults; per-Folder overrides live in each Folder's own settings.
            </p>
            <div className="flex items-end gap-3">
              <div className="flex flex-col gap-1">
                <label className="text-[10px] text-muted-foreground font-medium uppercase tracking-wide">
                  Retention (days)
                </label>
                <Input
                  type="number"
                  min={1}
                  placeholder="7"
                  value={snapshotDefaultDays}
                  onChange={e => setSnapshotDefaultDays(e.target.value)}
                  className="h-8 w-28 text-sm"
                />
              </div>
              <div className="flex flex-col gap-1">
                <label className="text-[10px] text-muted-foreground font-medium uppercase tracking-wide">
                  Max snapshots
                </label>
                <Input
                  type="number"
                  min={1}
                  placeholder="20"
                  value={snapshotDefaultCount}
                  onChange={e => setSnapshotDefaultCount(e.target.value)}
                  className="h-8 w-28 text-sm"
                />
              </div>
              <Button
                size="sm"
                variant="outline"
                className="h-8"
                disabled={savingSnapshotDefaults || !snapshotDefaultsLoaded}
                onClick={handleSaveSnapshotDefaults}
              >
                {savingSnapshotDefaults ? 'Saving…' : 'Save defaults'}
              </Button>
            </div>
          </Card>

          <Card>
            <CardTitle className="flex items-center gap-2">
              <Search className="size-3.5" /> Retrieval Search
            </CardTitle>
            <p className="text-sm text-muted-foreground mb-3">
              View and configure search mode, prompt registry links, rerank, cache, trace, and result defaults for this space.
            </p>
            <Button asChild variant="outline" size="sm">
              <Link to="/retrieval-settings">Open Retrieval Settings</Link>
            </Button>
          </Card>

          <Card>
            <CardTitle className="flex items-center gap-2">
              <ScrollText className="size-3.5" /> Prompt Library
            </CardTitle>
            <p className="text-sm text-muted-foreground mb-3">
              Inspect runtime prompt assets, preview immutable versions, record evaluations, and manage staging or production deployments.
            </p>
            <Button asChild variant="outline" size="sm">
              <Link to={promptLibraryPath()}>Open Prompt Library</Link>
            </Button>
          </Card>

          <Card>
            <CardTitle className="flex items-center gap-2">
              <Users className="size-3.5" /> Members · {title}
            </CardTitle>

            {loadingMembers ? (
              <p className="text-sm text-muted-foreground">Loading…</p>
            ) : membersError !== null ? (
              <div className="space-y-2 text-sm">
                <p role="alert">Could not load members. {membersError}</p>
                <Button size="sm" variant="outline" onClick={() => setMembersRetry(attempt => attempt + 1)}>Try again</Button>
              </div>
            ) : members.length === 0 ? (
              <p className="text-sm text-muted-foreground">No members found.</p>
            ) : (
              <div className="divide-y divide-border">
                {members.map(m => (
                  <div key={m.user_id} className="flex items-center gap-3 py-2.5">
                    <div className="size-7 shrink-0 overflow-hidden rounded-full border border-border">
                      <UserAvatar
                        avatarUrl={m.avatar_url}
                        displayName={m.display_name}
                        email={m.email}
                      />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="text-[13px] font-medium text-foreground truncate">{m.display_name}</div>
                      <div className="text-[11px] text-muted-foreground truncate">{m.email}</div>
                    </div>
                    <Badge variant="muted" className="text-[10px] px-1.5 py-0 shrink-0">{m.role}</Badge>
                  </div>
                ))}
              </div>
            )}
          </Card>

          <Card>
            <CardTitle className="flex items-center gap-2">
              <Mail className="size-3.5" /> Invite member
            </CardTitle>
            <form onSubmit={handleInvite} className="space-y-3">
              <div className="space-y-2">
                <Input
                  type="email"
                  value={inviteEmail}
                  onChange={e => setInviteEmail(e.target.value)}
                  placeholder="colleague@example.com"
                />
                <div className="flex gap-1.5">
                  {INVITE_ROLES.map(role => (
                    <button
                      key={role}
                      type="button"
                      onClick={() => setInviteRole(role)}
                      className={cn(
                        'flex-1 h-8 rounded-md border text-[12px] font-medium capitalize transition-colors',
                        inviteRole === role
                          ? 'border-primary/50 bg-primary/8 text-foreground'
                          : 'border-border text-muted-foreground hover:text-foreground hover:bg-accent',
                      )}
                    >
                      {role}
                    </button>
                  ))}
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                {t('management_ui.space_invite.invite_hint')}
              </p>
              {inviteLink && (
                <OneTimeLink
                  link={inviteLink.link}
                  label={t('management_ui.space_invite.invite_link_label', { email: inviteLink.email })}
                  onDismiss={() => setInviteLink(null)}
                />
              )}
              <Button type="submit" size="sm" disabled={!inviteEmail.trim() || inviting}>
                <Send className="size-3.5 mr-1.5" />
                {inviting ? t('management_ui.space_invite.sending') : t('management_ui.space_invite.generate')}
              </Button>
            </form>
          </Card>
        </>
      )}
    </div>
  )
}
