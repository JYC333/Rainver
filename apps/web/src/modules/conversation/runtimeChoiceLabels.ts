import type { ConversationBackendOption } from '@rainver/protocol'
import i18n from '../../i18n'
import { baseInstallation, installationAccountId } from '@rainver/protocol'
import { installationText } from '../../lib/installationText'

const runtimeNames: Record<string, string> = {
  claude_code: 'Claude Code',
  codex_cli: 'Codex CLI',
  gemini_cli: 'Gemini CLI',
  opencode: 'OpenCode',
}

export function runtimeToolName(key: string, displayName?: string | null) {
  return displayName || runtimeNames[key] || i18n.t('conversation_ui.runtime_choice.tool')
}

export function runtimeInstallationLabel(installation?: string | null, accountLabel?: string | null): string | null {
  if (installationAccountId(installation)) {
    const base = baseInstallation(installation!)
    return [runtimeInstallationLabel(base), installationText(installation, accountLabel).slice(base.length + 3)].join(' · ')
  }
  if (installation === 'own') return i18n.t('conversation_ui.runtime_choice.existing_installation')
  if (installation === 'managed') return i18n.t('conversation_ui.runtime_choice.managed_installation')
  if (installation?.startsWith('managed:')) {
    return i18n.t('conversation_ui.runtime_choice.managed_version', { version: installation.slice('managed:'.length) })
  }
  return null
}

export function runtimeProfileName(name: string | undefined, key: string) {
  if (name?.toLowerCase() === 'default') return null
  // Existing automatic names include two internal identifiers. Preserve custom names.
  if (name?.startsWith(`${key} · `) && / · (?:Location (?:[a-f0-9]{8}|unknown)|managed) · [a-f0-9]{8}$/i.test(name)) return null
  return name || null
}

export function distinguishRuntimeLabels(labels: string[]) {
  const seen = new Map<string, number>()
  return labels.map(label => {
    if (labels.indexOf(label) === labels.lastIndexOf(label)) return label
    const number = (seen.get(label) ?? 0) + 1
    seen.set(label, number)
    return `${label} · ${i18n.t('conversation_ui.preflight.profile_number', { number })}`
  })
}

export function runtimeChoiceOptions(options: ConversationBackendOption[], { showAgentDefault = true } = {}) {
  const labels = distinguishRuntimeLabels(options.map(option => [
    showAgentDefault && option.is_default ? i18n.t('conversation_ui.runtime_choice.agent_default') : null,
    runtimeProfileName(option.name, option.runtime_key),
    runtimeToolName(option.runtime_key, option.runtime_name),
    option.host_name ? i18n.t('conversation_ui.runtime_choice.host', { name: option.host_name }) : null,
    option.workspace_name,
    runtimeInstallationLabel(option.runtime_installation, option.account_label),
    option.model_name,
  ].filter(Boolean).filter((label, index, parts) => parts.indexOf(label) === index).join(' · ')))
  return options.map((option, index) => ({
    value: option.runtime_profile_id,
    label: labels[index]!,
    disabled: option.usable === false,
  }))
}
