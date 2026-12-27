import { Link, Navigate, useSearchParams } from 'react-router-dom'
import { ChevronRight } from 'lucide-react'
import { SpaceTypeIcon } from '../components/SpaceBadge'
import { Card } from '../components/ui/card'
import { useSpace } from '../contexts/SpaceContext'
import { useAppTranslation } from '../i18n'
import { safeAppPath } from '../lib/safeHttpUrl'
import { MODULE_REGISTRY } from '../modules/registry'
import { useModulesBySpace } from '../modules/plugins/useEffectivePlugins'
import { ACCOUNT_LINKS, AGENT_LINKS, INFORMATION_LINKS, spacePath } from './navigation'
import { offeredIn } from './navigationScope'
import { useContextOpsSpaces } from './useContextOpsSpaces'
import { useSpaceLabel } from './useSpaceLabel'

/**
 * Asks which Space to open something in that exists in one Space alone, when it
 * was reached from a page over all of them. Only Spaces that offer it are listed.
 */
export default function ChooseSpacePage() {
  const { t } = useAppTranslation()
  const { spaces, spacesLoading } = useSpace()
  const [params] = useSearchParams()
  const label = useSpaceLabel()
  const modules = useModulesBySpace(spaces.map(space => space.id))
  const to = safeAppPath(params.get('to') ?? '')
  const isContextOps = to?.split(/[?#]/, 1)[0] === '/context-ops'
  const contextOps = useContextOpsSpaces(spaces, isContextOps)
  if (!to || spacePath('x', to) === to) return <Navigate to="/home" replace />
  const path = to.split(/[?#]/, 1)[0]
  const entry = [...ACCOUNT_LINKS, ...AGENT_LINKS, ...INFORMATION_LINKS].find(item => item.to === path)
  const module = MODULE_REGISTRY.find(item => item.path === path)
  const name = path === '/agents/new' ? t('my_agents_ui.new_agent')
    : path === '/agents/roles' ? t('scene.roles')
    : entry ? t(`nav.${entry.id.replace(/-/g, '_')}`, { defaultValue: entry.label })
    : module ? t(`modules.${module.id}`, { defaultValue: module.label }) : ''
  const offering = (isContextOps ? contextOps : spaces).filter(space => (!entry || offeredIn(entry, space)) &&
    (module?.source !== 'official_plugin' || modules.get(space.id)?.some(item => item.id === module.id && item.enabled)))
  return (
    <div className="mx-auto w-full max-w-2xl space-y-4 p-4 md:p-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{name ? t('space.choose_for', { name }) : t('space.select')}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{t('space.choose_explanation')}</p>
      </div>
      {offering.length ? <Card className="divide-y divide-border p-0">
        {offering.map(space => (
          <Link key={space.id} to={spacePath(space.id, to)} className="flex min-h-[56px] items-center gap-3 px-4 py-3 hover:bg-accent focus-visible:bg-accent">
            <SpaceTypeIcon type={space.type} className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 break-words">
              <span className="block text-sm font-medium">{label(space.id)}</span>
              <span className="block text-xs text-muted-foreground">{t(`space.${space.type}`)} · {t(`space.role_${space.role}`, { defaultValue: space.role })}</span>
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
          </Link>
        ))}
      </Card> : <p role={spacesLoading ? 'status' : undefined} className="text-sm text-muted-foreground">{t(spacesLoading ? 'space.filter_loading' : 'space.choose_none')}</p>}
    </div>
  )
}
