import { useEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { LogOut, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { useAuth } from '../../contexts/AuthContext'
import { railHref } from '../../core/navigationScope'
import { accountLinks, railItemActive, type RailItem } from '../../core/navigation'
import { useAppTranslation } from '../../i18n'
import { spaceLabel } from '../../core/useSpaceLabel'
import { cn } from '../../lib/utils'
import { UserAvatar } from '../UserAvatar'
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/dropdown-menu'
import { AddAccountDialog, BrowserAccountSection, useBrowserAccounts } from './BrowserAccounts'
import { NavigationMenuLinks, type NavigationProps } from './NavigationMenuLinks'

export function AccountMenu({ desktop = false, features, ...scope }: NavigationProps & {
  desktop?: boolean
  features: RailItem[]
}) {
  const { currentUser, logout, accountAddReturned, acknowledgeAccountAdd } = useAuth()
  const { t } = useAppTranslation()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const items = accountLinks(Boolean(currentUser?.is_instance_admin))
  const spaceItems = [...items, ...features].filter(item => item.scope === 'space' && railHref(item, scope))
  const groupName = scope.allSpaces ? t('project_list.all_spaces') : scope.space && spaceLabel(scope.space, scope.spaces, type => t(`space.${type}`))
  const personalFeatures = features.filter(item => item.scope === 'home')
  const active = [...items, ...features].some(item => railItemActive(item, pathname))
  const [params, setParams] = useSearchParams()
  const [open, setOpen] = useState(false)
  const [adding, setAdding] = useState(false)
  // The menu returns focus to its trigger on close; not when it opened the dialog.
  const openingDialog = useRef(false)
  const accounts = useBrowserAccounts(open)

  // Back from Google without a new account: say why, once, and drop the reason from the address.
  useEffect(() => {
    if (!accountAddReturned) return
    acknowledgeAccountAdd()
    const reason = params.get('error')
    if (reason === null) return
    // After this commit: the shell's Toaster, mounted beside this menu, subscribes in its own effect.
    const message = reason === 'account_limit' ? t('shell.account_limit') : t('shell.add_account_failed')
    setTimeout(() => toast.error(message), 0)
    const next = new URLSearchParams(params)
    next.delete('error')
    next.delete('error_description')
    setParams(next, { replace: true })
  }, [accountAddReturned, acknowledgeAccountAdd, params, setParams, t])

  if (!currentUser) {
    return (
      <button
        onClick={() => navigate('/login')}
        className="flex items-center gap-1.5 h-8 px-2.5 rounded-md bg-muted text-[12px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
      >
        {t('shell.sign_in')}
      </button>
    )
  }

  // Sign-out ends every account of this browser; it is plain "Sign out" only when that is one.
  const signOutLabel = accounts.status === 'ready' && accounts.accounts.length <= 1 ? t('shell.sign_out') : t('shell.sign_out_all')
  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className={cn('min-w-0 shrink-0 items-center rounded-md transition-colors hover:bg-accent',
              desktop ? 'rail-row h-9' : 'flex size-9 justify-center',
              active && 'bg-accent text-accent-foreground',
            )}
            aria-current={active ? 'true' : undefined}
            title={currentUser.display_name}
            aria-label={t('shell.account_menu', { name: currentUser.display_name })}
          >
            <span className="flex size-7 shrink-0 justify-self-center items-center justify-center overflow-hidden rounded-full border border-border">
              <UserAvatar avatarUrl={currentUser.avatar_url} displayName={currentUser.display_name} email={currentUser.email} />
            </span>
            {desktop && <span className="rail-label text-left text-sm font-medium">{t('shell.account_settings')}</span>}
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side={desktop ? 'right' : 'bottom'}
          align="end"
          className="max-h-[var(--radix-dropdown-menu-content-available-height)] w-60 max-w-[calc(100vw-1rem)] overflow-y-auto"
          onCloseAutoFocus={event => { if (openingDialog.current) { event.preventDefault(); openingDialog.current = false } }}
        >
          <div className="px-3 py-2 border-b border-border">
            <div className="text-[13px] font-medium text-foreground truncate">{currentUser.display_name}</div>
            <div className="text-[11px] text-muted-foreground truncate">{currentUser.email}</div>
          </div>
          <NavigationMenuLinks items={items.filter(item => item.scope === 'home')} {...scope} />
          <DropdownMenuItem asChild className="max-md:min-h-[44px]">
            <Link to="/settings#spaces"><Plus className="size-4" />{t('space.create')}</Link>
          </DropdownMenuItem>
          {spaceItems.length > 0 && <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup aria-label={groupName}>
              <DropdownMenuLabel className="truncate normal-case tracking-normal" title={groupName}>{groupName}</DropdownMenuLabel>
              <NavigationMenuLinks items={spaceItems} {...scope} />
            </DropdownMenuGroup>
          </>}
          {personalFeatures.length > 0 && <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup aria-label={t('shell.enabled_features')}>
              <DropdownMenuLabel>{t('shell.enabled_features')}</DropdownMenuLabel>
              <NavigationMenuLinks items={personalFeatures} {...scope} />
            </DropdownMenuGroup>
          </>}
          <DropdownMenuSeparator />
          <BrowserAccountSection state={accounts} onAdd={() => { openingDialog.current = true; setAdding(true) }} />
          <DropdownMenuItem
            onSelect={() => { void logout() }}
            className="w-full rounded-none gap-2 px-3 py-2 text-[13px] text-muted-foreground hover:text-foreground"
          >
            <LogOut size={13} />
            {signOutLabel}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {adding && <AddAccountDialog onOpenChange={setAdding} />}
    </>
  )
}
