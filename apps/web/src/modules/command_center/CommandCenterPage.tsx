import { Server } from 'lucide-react'
import { useSpace } from '../../contexts/SpaceContext'
import HostsPanel from './HostsPanel'
import { useAppTranslation } from '../../i18n'

/**
 * The available execution environments and what runs in them: pairing, each
 * Host's Agent Runtimes and logins, its ordinary CLI tools and connection. Work is
 * started from a Task or a Room. A turn is read where the conversation is
 * (`modules/conversation`). Do not add a dispatch composer or a second
 * conversation surface here.
 */
export default function CommandCenterPage() {
  const { t } = useAppTranslation()
  const { activeSpaceId, activeSpaceName, preferredSpaceId, spaces } = useSpace()
  const browsingSpaceId = activeSpaceId ?? preferredSpaceId
  const browsingSpaceName = activeSpaceName ?? spaces.find(s => s.id === browsingSpaceId)?.name ?? null

  return (
    <div className="p-4 sm:p-6 space-y-5">
      <div className="flex items-center gap-3 pb-4 border-b border-border/60">
        <div
          className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0"
          style={{
            background: 'color-mix(in oklch, var(--primary) 12%, transparent)',
            border: '1px solid color-mix(in oklch, var(--primary) 35%, transparent)',
          }}
        >
          <Server className="size-5 text-accent-foreground" />
        </div>
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Command Center</h1>
          <p className="text-sm text-muted-foreground">{t('command_center.subtitle')}</p>
          <p className="text-xs text-muted-foreground">Viewing: {browsingSpaceName ?? browsingSpaceId ?? 'No operational space selected'}</p>
        </div>
      </div>

      <HostsPanel />
    </div>
  )
}
