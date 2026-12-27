import { hostOffersGuidedLogin, supportsGuidedLogin } from '@rainver/protocol'
import { useState } from 'react'
import { Button } from '../../components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '../../components/ui/dialog'
import { useAppTranslation } from '../../i18n'
import type { Host, HostRuntimeDefinitionOption, RuntimeAuthMethod, RuntimeInstallation } from '../../types/api'

export type HostAgentLoginTarget =
  | { kind: 'configured' }
  | { kind: 'acp'; method: RuntimeAuthMethod }
  | { kind: 'cli' }
  | { kind: 'logout' }

/** Google sign-in as Antigravity's ACP offers it. It needs a browser on the Host's own screen, so the guided one takes its place. */
const REPLACED_BY_GUIDED = 'oauth-personal'

/** Log in, reconnect and log out for one copy or one of its added accounts. */
export default function RuntimeLoginActions({ host, adapter, entry, name, onLogin }: {
  host: Host
  adapter: HostRuntimeDefinitionOption
  entry: RuntimeInstallation
  /** What the controls call it: a copy's id, or an account's name. */
  name: string
  onLogin: (installation: string, target: HostAgentLoginTarget) => void
}) {
  const { t } = useAppTranslation()
  const [choosing, setChoosing] = useState(false)
  // One Log in when Rainver's managed CLI login exists. The Agent-Auth
  // handshake runs unattended afterwards: the daemon's probe and every
  // Run session authenticate with it. Do not offer that handshake as
  // a second button.
  const authMethods = entry.options?.cli_login_available ? [] : entry.options?.auth_methods ?? []
  const guided = authMethods.length > 0 && hostOffersGuidedLogin(host.capabilities_json, adapter.runtime_key)
  const listed = guided ? authMethods.filter(method => method.id !== REPLACED_BY_GUIDED) : authMethods
  // A CLI that holds several accounts (OpenCode) reports them by
  // provider id and kind. Its login *adds* one and its logout *removes*
  // one, so the words say that; a single-account CLI's login replaces
  // the account, which "Log in again" already says.
  const multiAccount = entry.accounts !== undefined
  // Only where a logout path exists: the server accepts one through a
  // CLI login or a logout command, both of which leave `authMethods`
  // empty, or where the Host says it can run the copy's own. Any other copy
  // signed in by its advertised Agent Auth has nothing to log out of here.
  // A copy that stores accounts with its own sessions cannot say
  // whether it holds one, so removing one stays possible. So can an account
  // whose login is somebody else's or cannot be identified: it reads as signed out until it is replaced.
  const unshareable = entry.login_unshareable === true
  const canLogout = (entry.logged_in === true || unshareable || entry.native_account?.identity_mismatch === true || entry.native_account?.identity_unconfirmed === true || (multiAccount && entry.accounts!.length > 0)) && (authMethods.length === 0 || entry.logout_available === true)
  // The Host asks no login method of an account it will not use. Without a fixed login command
  // there is then nothing to open: logging out brings the methods back, a shared keyring does not.
  const account = entry.native_account
  const cannotLogin = account !== undefined && (host.capabilities_json?.native_accounts?.not_isolated?.includes(adapter.runtime_key) === true
    || (entry.logout_available === true && (account.identity_mismatch === true || account.identity_unconfirmed === true)))
  const offline = host.status !== 'online'
  const where = `${name} of ${adapter.display_name} on ${host.name}`
  const again = t(entry.logged_in ? 'native_accounts.log_in_again' : 'native_accounts.log_in')
  const methodLabel = (method: RuntimeAuthMethod) => {
    // Offered beside Rainver's own sign-in, the terminal is Rainver's too; any other method keeps the CLI's name for it.
    const label = guided && method.type === 'terminal' ? t('login_ui.terminal') : method.name
    return entry.logged_in ? t('login_ui.method_again', { method: label }) : label
  }
  return <>
    {!cannotLogin && authMethods.length === 0 && !entry.options?.cli_login_available && entry.logged_in !== null && (
      <Button size="sm" variant={multiAccount ? 'outline' : entry.logged_in ? 'ghost' : 'outline'} disabled={offline}
        aria-label={`${multiAccount ? 'Add account to' : 'Log in'} ${where}`}
        onClick={() => onLogin(entry.id, { kind: 'configured' })}>
        {multiAccount ? t('native_accounts.add_cli_account') : again}
      </Button>
    )}
    {!cannotLogin && authMethods.length > 0 && (
      <>
        <Button size="sm" variant={entry.logged_in ? 'ghost' : 'outline'} disabled={offline}
          aria-label={`Log in ${where}`}
          onClick={() => {
            if (!guided && authMethods.length === 1) onLogin(entry.id, { kind: 'acp', method: authMethods[0] })
            else setChoosing(true)
          }}>
          {again}
        </Button>
        <Dialog open={choosing} onOpenChange={setChoosing}>
          <DialogContent className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md overflow-y-auto">
            <DialogHeader>
              <DialogTitle>{t('guided_login.title', { runtime: adapter.display_name })}</DialogTitle>
              <DialogDescription>{t('login_ui.choose_description', { name, host: host.name })}</DialogDescription>
            </DialogHeader>
            <div className="mt-4 space-y-2">
              {guided && (
                <Button className="h-auto min-h-11 w-full flex-col items-start whitespace-normal py-3 text-left" disabled={offline}
                  aria-label={`${t('login_ui.google')} · ${where}`}
                  onClick={() => { setChoosing(false); onLogin(entry.id, { kind: 'configured' }) }}>
                  <span>{t('login_ui.google')}</span>
                  <span className="text-xs font-normal opacity-80">{t('login_ui.google_help')}</span>
                </Button>
              )}
              {!guided && supportsGuidedLogin(adapter.runtime_key) && <p className="text-xs text-muted-foreground">{t('guided_login.host_update_hint', { host: host.name })}</p>}
              {listed.map(method => (
                <Button key={method.id} variant="outline" className="h-auto min-h-11 w-full flex-col items-start whitespace-normal py-3 text-left" disabled={offline}
                  aria-label={`${methodLabel(method)} for ${where}`}
                  onClick={() => { setChoosing(false); onLogin(entry.id, { kind: 'acp', method }) }}>
                  <span>{methodLabel(method)}</span>
                  {method.description && <span className="text-xs font-normal text-muted-foreground">{method.description}</span>}
                </Button>
              ))}
            </div>
          </DialogContent>
        </Dialog>
      </>
    )}
    {entry.options?.cli_login_available && (
      <Button size="sm" variant={entry.logged_in ? 'ghost' : 'outline'} disabled={offline}
        aria-label={`${entry.logged_in ? 'Log in again' : 'Log in'} ${where}`}
        onClick={() => onLogin(entry.id, { kind: 'cli' })}>
        {again}
      </Button>
    )}
    {canLogout && (
      <Button size="sm" variant="ghost" disabled={offline}
        aria-label={`${multiAccount || unshareable ? 'Remove account from' : 'Log out'} ${where}`}
        onClick={() => onLogin(entry.id, { kind: 'logout' })}>
        {t(multiAccount || unshareable ? 'native_accounts.remove_cli_account' : 'native_accounts.log_out')}
      </Button>
    )}
  </>
}
