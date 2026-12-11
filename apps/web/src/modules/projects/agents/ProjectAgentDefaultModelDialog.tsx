import { useEffect, useState } from 'react'
import type { ProjectAgent, ProjectAgentConversationDefault, ProjectAgentConversationDefaultResponse } from '@rainver/protocol'
import { projectsApi } from '../../../api/client'
import { Button } from '../../../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../../components/ui/dialog'
import { Select } from '../../../components/ui/select'
import { useAppTranslation } from '../../../i18n'
import { errMsg } from '../../../lib/utils'
import { runtimeChoiceOptions } from '../../conversation/runtimeChoiceLabels'

export function ProjectAgentDefaultModelDialog({ projectId, agent, onClose }: {
  projectId: string
  agent: ProjectAgent
  onClose: () => void
}) {
  const { t } = useAppTranslation()
  const [catalog, setCatalog] = useState<ProjectAgentConversationDefaultResponse | null>(null)
  const [value, setValue] = useState<ProjectAgentConversationDefault | null>(null)
  const [usingLastChoice, setUsingLastChoice] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    projectsApi.agentDefaultModel(projectId, agent.agent_id, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return
      setCatalog(result)
      const saved = result.conversation_default
      const suggested = result.last_used_selection
      const hasSavedModel = saved?.session_config.some(choice => choice.value !== 'default')
      const useSuggestion = suggested && !hasSavedModel
        && (!saved || suggested.runtime_profile_id === saved.runtime_profile_id)
      setValue(useSuggestion ? suggested : saved)
      setUsingLastChoice(Boolean(useSuggestion))
    }).catch(reason => {
      if (!controller.signal.aborted) setError(errMsg(reason))
    })
    return () => controller.abort()
  }, [projectId, agent.agent_id])

  const options = catalog?.options ?? []
  const runtimeId = value?.runtime_profile_id ?? ''
  const runtime = options.find(option => option.runtime_profile_id === runtimeId)
  const modelOption = runtime?.session_config_options?.find(option => option.category === 'model' && option.type === 'select')
  const model = modelOption?.type === 'select' ? modelOption : undefined
  const modelChoices = model?.options.filter(choice => choice.value !== 'default') ?? []
  const selection = value?.session_config.find(choice => choice.value !== 'default')
  const unavailable = Boolean(value && (!runtime || runtime.usable === false))
  const hasSelectedModel = Boolean(selection && selection.id === model?.id
    && modelChoices.some(choice => choice.value === selection.value))
  const configuredModel = model ? null : runtime?.model_name
  const canSave = Boolean(value && !unavailable && (hasSelectedModel || (!selection && configuredModel)))

  async function save() {
    if (!value || !canSave) return
    setSaving(true)
    setError(null)
    try {
      await projectsApi.saveAgentDefaultModel(projectId, agent.agent_id, {
        ...value, session_config: hasSelectedModel && selection ? [selection] : [],
      })
      onClose()
    } catch (reason) {
      setError(errMsg(reason))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !saving) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('collab_ui.agents.default_model_title', { name: agent.name })}</DialogTitle>
          <DialogDescription>{t('collab_ui.agents.default_model_hint')}</DialogDescription>
        </DialogHeader>
        {catalog ? (
          <div className="space-y-3">
            <Select
              ariaLabel={t('collab_ui.agents.default_model_runtime')}
              value={runtimeId}
              disabled={saving}
              onChange={id => {
                setUsingLastChoice(false)
                setValue({ runtime_profile_id: id, session_config: [] })
              }}
              options={[
                { value: '', label: t('collab_ui.agents.default_model_choose_runtime'), disabled: true },
                ...(value && !runtime ? [{ value: runtimeId, label: t('conversation_ui.preflight.runtime_unavailable'), disabled: true }] : []),
                ...runtimeChoiceOptions(options, { showAgentDefault: false }),
              ]}
            />
            {model && modelChoices.length > 0 && (
              <Select
                ariaLabel={model.name}
                value={hasSelectedModel ? selection!.value : ''}
                disabled={saving || unavailable}
                onChange={next => {
                  setUsingLastChoice(false)
                  setValue({
                    runtime_profile_id: runtimeId,
                    session_config: [{ id: model.id, type: 'select', category: 'model', value: next }],
                  })
                }}
                options={[
                  { value: '', label: t('collab_ui.agents.default_model_choose_model'), disabled: true },
                  ...modelChoices.map(choice => ({ value: choice.value, label: choice.name ?? choice.value })),
                ]}
              />
            )}
            {usingLastChoice && hasSelectedModel && <p className="text-sm text-muted-foreground">{t('collab_ui.agents.default_model_last_used')}</p>}
            {unavailable && <p className="text-sm text-muted-foreground">{t('conversation_ui.preflight.runtime_unavailable')}</p>}
            {!unavailable && selection && !hasSelectedModel && <p className="text-sm text-muted-foreground">{t('collab_ui.agents.default_model_unavailable')}</p>}
            {!unavailable && runtime && modelChoices.length === 0 && (
              <p className="text-sm text-muted-foreground">
                {configuredModel
                  ? t('collab_ui.agents.default_model_configured_model', { model: configuredModel })
                  : t('collab_ui.agents.default_model_no_models')}
              </p>
            )}
          </div>
        ) : !error && <p role="status" className="text-sm text-muted-foreground">{t('conversation_ui.preflight.loading')}</p>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="outline" disabled={saving} onClick={onClose}>{t('collab_ui.common.cancel')}</Button>
          <Button disabled={!catalog || saving || !canSave} onClick={() => void save()}>
            {t('collab_ui.agents.default_model_save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
