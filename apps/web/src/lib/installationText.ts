import { baseInstallation, installationAccountId } from '@rainver/protocol'
import i18n from '../i18n'

/** How a page names one CLI copy: its id, and for an added account the name its owner gave it. */
export function installationText(installation: string | null | undefined, accountLabel?: string | null): string {
  if (!installation) return ''
  const account = installationAccountId(installation)
  if (!account) return installation
  return `${baseInstallation(installation)} · ${accountLabel || i18n.t('native_accounts.unnamed', { id: account.slice(0, 4) })}`
}
