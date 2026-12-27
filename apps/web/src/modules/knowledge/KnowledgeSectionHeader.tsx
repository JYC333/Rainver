import { useAppTranslation } from '../../i18n'
import { useEffect } from 'react'
import { useLocation } from 'react-router-dom'
import {
  BookOpen, Check, ChevronDown, Compass, Layers, LayoutDashboard, Library, NotebookPen,
  type LucideIcon,
} from 'lucide-react'
import { useSpace } from '../../contexts/SpaceContext'
import { useSpaceNavigate } from '../../core/spaceNav'
import { useSpaceLabel } from '../../core/useSpaceLabel'
import { stripSpacePrefix } from '../../core/navigation'
import {
  DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
} from '../../components/ui/dropdown-menu'
import { cn } from '../../lib/utils'
import { rememberKnowledgeSection, type KnowledgeSection } from './utils'

interface SectionDef {
  id: KnowledgeSection
  /** Label inside the switcher dropdown. */
  label: string
  /** Short label shown in the breadcrumb (`Knowledge / <crumb> ▼`). */
  crumb: string
  icon: LucideIcon
  /** Logical (space-resolved) path. */
  to: string
  description: string
}

/**
 * The Knowledge sub-areas, in switcher order. `home` is the optional overview hub;
 * the rest are the working sections. This catalog is the single source of truth for
 * the breadcrumb switcher, the overview links, and the index redirect default.
 */
export const KNOWLEDGE_SECTIONS: SectionDef[] = [
  {
    id: 'home', label: 'Knowledge Home', crumb: 'Home', icon: LayoutDashboard,
    to: '/knowledge/home',
    description: 'Status hub across Notes, Wiki, Sources, and Cards.',
  },
  {
    id: 'notes', label: 'Notes', crumb: 'Notes', icon: NotebookPen,
    to: '/knowledge/notes',
    description: 'Working knowledge — evolving project, design, research, and thinking notes.',
  },
  {
    id: 'wiki', label: 'Wiki', crumb: 'Wiki', icon: BookOpen,
    to: '/knowledge/wiki',
    description: 'Canonical structured knowledge powered by KnowledgeItems.',
  },
  {
    id: 'sources', label: 'Sources', crumb: 'Sources', icon: Library,
    to: '/knowledge/sources',
    description: 'External materials, evidence, and references that can support Notes and Wiki items.',
  },
  {
    id: 'cards', label: 'Cards', crumb: 'Cards', icon: Layers,
    to: '/knowledge/cards',
    description: 'Review cards derived from Notes, Wiki items, and Sources.',
  },
  {
    id: 'domains', label: 'Domains', crumb: 'Domains', icon: Compass,
    to: '/knowledge/domains',
    description: 'One durable place per long-term focus: the projects, notes and knowledge that belong to it.',
  },
]

/** Names the section and leads to the others. A page with a layout of its own shows it `compact` and without the header. */
export function KnowledgeSectionMenu({ section, compact = false }: { section: KnowledgeSection; compact?: boolean }) {
  const navigate = useSpaceNavigate()
  const location = useLocation()
  const { t } = useAppTranslation()
  const def = KNOWLEDGE_SECTIONS.find(s => s.id === section) ?? KNOWLEDGE_SECTIONS[0]
  useEffect(() => { rememberKnowledgeSection(section) }, [section])
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <button
        type="button"
        aria-label={t('knowledge_ui.overview.switch')}
        className="group inline-flex items-center whitespace-nowrap gap-1.5 -ml-1 px-1 rounded-md hover:bg-accent/60 transition-colors"
      >
        {!compact && <>
          <span className="text-sm text-muted-foreground">{t('knowledge_ui.desk.knowledge')}</span>
          <span className="text-sm text-muted-foreground">/</span>
        </>}
        <span className={cn('font-semibold tracking-tight text-foreground', compact ? 'text-lg' : 'text-xl')}>{section === 'notes' ? t('knowledge_ui.desk.notes') : def.crumb}</span>
        <ChevronDown className="size-4 text-muted-foreground group-data-[state=open]:rotate-180 transition-transform" />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" className="min-w-[13rem]">
      <DropdownMenuLabel>{t('knowledge_ui.desk.knowledge')}</DropdownMenuLabel>
      {KNOWLEDGE_SECTIONS.map(s => {
        const active = s.id === section
        const ItemIcon = s.icon
        return (
          <DropdownMenuItem
            key={s.id}
            aria-current={active ? 'page' : undefined}
            onSelect={() => {
              // Avoid a redundant history push when already on this section
              // (location is space-prefixed; compare logical paths).
              if (s.to !== stripSpacePrefix(location.pathname)) navigate(s.to)
            }}
            className={cn(active && 'bg-accent/60')}
          >
            <ItemIcon className="size-4 text-muted-foreground" />
            <span className="flex-1">{t(`knowledge_ui.overview.${s.id}`)}</span>
            {active && <Check className="size-3.5 text-accent-foreground" />}
          </DropdownMenuItem>
        )
      })}
    </DropdownMenuContent>
  </DropdownMenu>
}

/**
 * Shared header for every Knowledge sub-area. Renders a lightweight
 * `Knowledge / <section> ▼` breadcrumb switcher (the only cross-section navigation —
 * there is no persistent Knowledge section sidebar or tab strip), the section
 * description, the active space, and optional section actions on the right.
 *
 * Mounting a section also records it as last-used so `/knowledge` reopens it
 * (the overview is excluded — see {@link rememberKnowledgeSection}).
 */
export default function KnowledgeSectionHeader({
  section,
  description,
  actions,
}: {
  section: KnowledgeSection
  /** Override the catalog description for this render. */
  description?: string
  actions?: React.ReactNode
}) {
  const { activeSpaceId, activeSpaceName } = useSpace()
  const spaceLabel = useSpaceLabel()
  useEffect(() => { rememberKnowledgeSection(section) }, [section])

  const { t } = useAppTranslation()
  const def = KNOWLEDGE_SECTIONS.find(s => s.id === section) ?? KNOWLEDGE_SECTIONS[0]
  const Icon = def.icon

  return (
    <div className={cn(
      'flex items-start gap-3 border-b border-border/60 pb-3',
      section === 'notes' && 'items-center gap-1.5 sm:gap-3',
    )}>
      <div
        className={cn("w-11 h-11 rounded-xl flex items-center justify-center shrink-0", section === "notes" && "hidden sm:flex")}
        style={{
          background: 'color-mix(in oklch, var(--primary) 12%, transparent)',
          border: '1px solid color-mix(in oklch, var(--primary) 35%, transparent)',
        }}
      >
        <Icon className="size-5 text-accent-foreground" />
      </div>
      <div className="min-w-0 flex-1">
        <KnowledgeSectionMenu section={section} />
        {(description ?? def.description) && <p className="text-sm text-muted-foreground">{description ?? def.description}</p>}
        {section !== 'notes' && <p className="text-xs text-muted-foreground">
          {t('space.viewing', { name: activeSpaceId ? spaceLabel(activeSpaceId) ?? activeSpaceName ?? t('space.unknown') : t('space.all') })}
        </p>}
      </div>
      {actions && <div className={cn('shrink-0', section === 'notes' && 'basis-full sm:basis-auto')}>{actions}</div>}
    </div>
  )
}
