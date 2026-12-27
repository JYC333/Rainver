import type { HostExecutionTargetInstallation } from '@rainver/protocol'

/** The runtime copy a native source would spend, as its Host reports it. */
export interface NativeSourceCopy {
  hostName: string
  hostKind: 'server' | 'remote'
  runtimeKey: string
  runtimeName: string
  installation: HostExecutionTargetInstallation | null
}

type Translate = (key: string, values?: Record<string, unknown>) => string

/**
 * What "this Host's own account" means for one copy, in the same words on the
 * Agent, Space default and Host pages. A copy whose accounts cannot reach an
 * isolated Agent session is described by what such a session does get: the
 * models it lists without signing in.
 */
export function nativeSourceText(t: Translate, copy: NativeSourceCopy | null): { label: string; hint: string; tone: 'ok' | 'limited' | 'signed_out' } {
  if (!copy?.installation) {
    return { label: t('model_source.native_label'), hint: t('model_source.native_hint_unknown'), tone: 'limited' }
  }
  const { installation } = copy
  const values = { host: copy.hostName, runtime: copy.runtimeName, count: installation.native_model_count ?? 0 }
  if (installation.native_account) {
    const { label, disabled, identity_mismatch, identity_unconfirmed } = installation.native_account
    const state = disabled ? 'disabled' : identity_mismatch ? 'mismatch' : identity_unconfirmed ? 'unconfirmed' : installation.logged_in ? 'signed_in' : installation.logged_in === false ? 'signed_out' : null
    const usable = state === 'signed_in' || state === null
    return {
      label: t(`native_accounts.source_${state ?? 'signed_in'}`, { ...values, name: label }),
      hint: t(usable ? 'native_accounts.source_hint' : state === 'signed_out' ? 'model_source.native_signed_out_hint' : 'native_accounts.source_blocked_hint', values),
      tone: usable ? 'ok' : 'signed_out',
    }
  }
  if (installation.login_unshareable) {
    return {
      label: t('model_source.native_free_label', values),
      hint: installation.native_model_count === 0 ? t('model_source.native_free_none', values)
        : installation.native_model_count == null ? t('model_source.native_free_hint', values) : t('model_source.native_free_count', values),
      tone: 'limited',
    }
  }
  if (installation.logged_in === true) {
    return { label: t('model_source.native_signed_in', values), hint: t(copy.hostKind === 'server' ? 'model_source.native_usage_server' : 'model_source.native_usage_remote', values), tone: 'ok' }
  }
  if (installation.logged_in === false) {
    return { label: t('model_source.native_signed_out', values), hint: t('model_source.native_signed_out_hint', values), tone: 'signed_out' }
  }
  return { label: t('model_source.native_label_on', values), hint: t('model_source.native_hint_unknown'), tone: 'limited' }
}
