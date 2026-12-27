import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { agentsApi } from '../../api/client'
import { readProviderModels } from '../providers/providerModels'
import type { AgentRuntimeProfileOut, Host } from '../../types/api'
import { installationAccountId } from '@rainver/protocol'
import { installationText } from '../../lib/installationText'
import { useAppTranslation } from '../../i18n'
import { Button } from '../../components/ui/button'
import RetryReadButton from './RetryReadButton'
import { Card, CardTitle } from '../../components/ui/card'
import { Input } from '../../components/ui/input'
import { Select } from '../../components/ui/select'
import type { LaneState, SaveProfile } from './agentDetailWrites'

type Catalog = { providerId: string; models: string[]; failed: boolean }

/**
 * Quick switch for the model of the Agent's actual default Runtime Profile.
 *
 * It writes only `model_name` on the Profile marked `is_default` (the server
 * keeps every omitted field), never a Profile merely previewed in Runtime
 * environment, and never a conversation's own session settings. A
 * runtime-native Profile has no Profile-level model: its runtime account picks
 * one, and each conversation can choose in its settings, so nothing is offered
 * to switch here.
 *
 * The write names what it was chosen against (still the default, the same
 * Provider whose catalog listed the model, the model it replaces); if any changed meanwhile the
 * server refuses it, and the card reloads so the person chooses again.
 * A viewer who cannot write sees the current model without a catalog read.
 *
 * A draft belongs to the Profile, backend mode, Provider and model it was typed
 * against (and to the right to write it); when any of them changes the draft
 * is dropped, so a name typed for one Provider is never sent with another
 * Provider's expectation. The write goes through the detail's Profile lane:
 * a committed write whose following read fails is reported as saved with a
 * stale view, never as a failed write.
 */
export default function AgentDefaultModelCard({ agentId, profiles, hosts = [], profilesFailed = false, editable, canCreate = true, pending = null, saveProfile, onRetry, onOpenRuntime }: {
  agentId: string
  profiles: AgentRuntimeProfileOut[]
  /** The Hosts this viewer can read, for the name of a chosen CLI account. */
  hosts?: Host[]
  /** The latest Profile read failed; `profiles` is the last confirmed list. */
  profilesFailed?: boolean
  editable: boolean
  /**
   * Whether a new Profile may be created (the Runtime environment's own rule:
   * not for a stopped Agent). With no Profile to edit there, its entry is not offered.
   */
  canCreate?: boolean
  /**
   * The detail's Profile write in flight or not read back: the switch stays
   * closed (the detail says so), and the model it wrote stays shown.
   */
  pending?: LaneState | null
  /** The detail's Profile write: it locks, reports and reads back. */
  saveProfile: SaveProfile
  onRetry: () => Promise<void>
  onOpenRuntime: () => void
}) {
  const { t } = useAppTranslation()
  const profile = profiles.find(candidate => candidate.is_default) ?? null
  const accountName = installationAccountId(profile?.runtime_installation)
    ? installationText(profile!.runtime_installation, hosts.find(host => host.id === profile!.execution_host_id)?.capabilities_json?.installations?.[profile!.runtime_key]?.find(copy => copy.id === profile!.runtime_installation)?.native_account?.label)
    : null
  const binding = profile?.provider_binding
  const providerMode = profile?.backend_mode === 'model_provider'
  const providerId = providerMode && binding?.state === 'bound' ? binding.provider_id : null
  const providerType = profile?.model?.provider_type ?? ''
  const current = providerId ? binding?.model ?? '' : ''
  const locked = pending !== null
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  // Losing the right to write is part of the basis too: a draft never survives it.
  const draftKey = JSON.stringify([profile?.id ?? null, profile?.backend_mode ?? null, providerId, current, editable])
  const [draftState, setDraftState] = useState({ key: draftKey, value: current })
  // A model this Profile's write sent but no read has shown yet stays shown,
  // across a tab switch too (the detail holds it, not this card).
  const pendingModel = pending && pending.target.profileId === profile?.id ? pending.target.model ?? null : null
  // Shown only for its own basis; and dropped (not merely hidden) once the basis
  // moves, so a draft typed for A never returns after A → B → A.
  const draft = pendingModel ?? (draftState.key === draftKey ? draftState.value : current)
  const setDraft = (value: string) => setDraftState({ key: draftKey, value })
  useEffect(() => {
    setDraftState(state => state.key === draftKey ? state : { key: draftKey, value: current })
  }, [draftKey, current])
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setCatalog(null)
    if (!providerId || !editable) return
    let live = true
    // A missing or failing catalog read becomes the free-text path, never a crash.
    Promise.resolve()
      .then(() => readProviderModels({ id: providerId, provider_type: providerType }))
      .then(models => { if (live) setCatalog({ providerId, models, failed: false }) })
      .catch(() => { if (live) setCatalog({ providerId, models: [], failed: true }) })
    return () => { live = false }
  }, [providerId, providerType, editable])

  async function apply(next: string) {
    const model = next.trim()
    if (!profile || !editable || locked || !model || model === current) return
    setSaving(true)
    try {
      const outcome = await saveProfile(
        beforeRead => agentsApi.updateRuntimeProfile(agentId, profile.id, {
          model_name: model,
          // The model it replaces is part of the basis: a change made meanwhile is a 409, not overwritten.
          expected: { is_default: true, backend_mode: 'model_provider', model_provider_id: providerId, model_name: binding?.model ?? null },
        }, undefined, beforeRead),
        {
          saved: t('my_agents_ui.detail.model_saved', { model }),
          unread: t('my_agents_ui.detail.model_saved_unread', { model }),
          // The default Profile or its Provider changed elsewhere: nothing was written.
          conflict: t('my_agents_ui.detail.model_conflict'),
          conflictUnread: t('my_agents_ui.detail.conflict_unread'),
        },
        { profileId: profile.id, model },
      )
      if (outcome === 'failed') setDraft(current)
    } finally {
      setSaving(false)
    }
  }

  const loaded = catalog?.providerId === providerId ? catalog : null
  const models = loaded?.models ?? []
  const options = (current && !models.includes(current) ? [current, ...models] : models)
    .map(model => ({ value: model, label: model }))

  return (
    <Card className="space-y-3">
      <CardTitle>{t('my_agents_ui.detail.model_title')}</CardTitle>
      {profilesFailed && !locked && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <span>{t(profile ? 'my_agents_ui.detail.model_profiles_stale' : 'my_agents_ui.detail.model_profiles_failed')}</span>
          <RetryReadButton onRetry={onRetry} />
        </div>
      )}
      {!profile ? (
        profilesFailed ? null : (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">{t('my_agents_ui.detail.model_no_default')}</p>
            {editable && (canCreate || profiles.length > 0)
              ? <Button size="sm" variant="outline" onClick={onOpenRuntime}>{t('my_agents_ui.detail.model_open_runtime')}</Button>
              : editable && <p role="note" className="text-sm text-muted-foreground">{t('my_agents_ui.detail.model_create_stopped')}</p>}
          </div>
        )
      ) : (
        <>
          <p className="text-xs text-muted-foreground break-words [overflow-wrap:anywhere]">
            {t('my_agents_ui.detail.model_profile', { name: profile.name, runtime: profile.runtime_key })}
            {providerId && profile.model?.provider_name ? ` · ${t('my_agents_ui.detail.model_provider', { name: profile.model.provider_name })}` : ''}
          </p>
          {!providerMode ? (
            <p className="text-sm text-muted-foreground">{accountName ? t('my_agents_ui.detail.model_native_account', { account: accountName }) : t('my_agents_ui.detail.model_native')}</p>
          ) : !providerId ? (
            editable ? (
              <div className="space-y-2">
                <p className="text-sm text-muted-foreground">{t('my_agents_ui.detail.model_unbound')}</p>
                <Button size="sm" variant="outline" onClick={onOpenRuntime}>{t('my_agents_ui.detail.model_open_runtime')}</Button>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">{t('my_agents_ui.detail.model_unbound_read_only')}</p>
            )
          ) : !editable ? (
            <p className="text-sm break-words [overflow-wrap:anywhere]">
              {current ? t('my_agents_ui.detail.model_current', { model: current }) : t('my_agents_ui.detail.model_unset')}
            </p>
          ) : !loaded ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />{t('my_agents_ui.detail.model_loading')}
            </p>
          ) : models.length > 0 ? (
            <div className="flex min-w-0 items-center gap-2">
              <Select
                ariaLabel={t('my_agents_ui.detail.model_label')}
                className="min-w-0 flex-1 font-mono"
                value={draft}
                options={options}
                disabled={!editable || saving || locked}
                onChange={value => { setDraft(value); void apply(value) }}
              />
              {saving && <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" />}
            </div>
          ) : (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">
                {t(loaded.failed ? 'my_agents_ui.detail.model_catalog_failed' : 'my_agents_ui.detail.model_no_catalog')}
              </p>
              <form
                className="flex min-w-0 flex-wrap items-center gap-2"
                onSubmit={event => { event.preventDefault(); void apply(draft) }}
              >
                <Input
                  aria-label={t('my_agents_ui.detail.model_label')}
                  className="min-w-0 flex-1 basis-48 font-mono"
                  value={draft}
                  disabled={!editable || saving || locked}
                  onChange={event => setDraft(event.target.value)}
                />
                <Button size="sm" type="submit" disabled={!editable || saving || locked || !draft.trim() || draft.trim() === current}>
                  {saving ? <Loader2 className="size-4 animate-spin" /> : t('my_agents_ui.detail.model_switch')}
                </Button>
              </form>
            </div>
          )}
          {providerId && (
            <p className="text-xs text-muted-foreground">
              {editable ? t('my_agents_ui.detail.model_scope_note') : t('my_agents_ui.detail.model_read_only')}
            </p>
          )}
        </>
      )}
    </Card>
  )
}
