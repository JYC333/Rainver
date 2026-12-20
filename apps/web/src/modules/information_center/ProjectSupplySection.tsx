import { useCallback, useEffect, useState } from 'react'
import type { InformationProjectSupplyList } from '@rainver/protocol'
import { informationCenterApi } from '../../api/informationCenter'
import { useAppTranslation } from '../../i18n'
import { Card } from '../../components/ui/card'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { SpaceLink } from '../../core/spaceNav'

/** A traceable list: every line keeps the item's own address and why it is here. Nothing else is copied. */
export function traceableNoteText(heading: string, items: { title: string | null; url: string | null; line: string }[]): string {
  return [heading, ...items.map(item => `- ${item.url ? `[${(item.title ?? item.url).replace(/[[\]]/g, '')}](${item.url})` : item.title ?? '—'} — ${item.line}`)].join('\n')
}

/**
 * Whether members' authorized follows supply this Project (information-center module guide, "Project supply"): each
 * supply's giver, rule and live state, re-checked by the server on every load. The supplied items themselves are part
 * of the one Project material list (Materials, `origin=supply`), where they are read, filtered and saved to the
 * Project note; this section never lists them a second time. Renders nothing when no supply exists.
 */
export function ProjectSupplySection({ space, project, showMaterialsLink = true }: { space: string; project: string; showMaterialsLink?: boolean }) {
  const { t } = useAppTranslation()
  const [data, setData] = useState<InformationProjectSupplyList | null>(null)
  const [failed, setFailed] = useState(false)
  const load = useCallback(async () => {
    setFailed(false)
    try { setData(await informationCenterApi.projectSupply(space, project)) } catch { setData(null); setFailed(true) }
  }, [space, project])
  useEffect(() => { void load() }, [load])
  if (failed) return null
  if (!data || !data.supplies.length) return null
  return (
    <Card className="space-y-3 p-5">
      <section aria-labelledby="project-supply-title" className="space-y-3">
        <div className="space-y-1">
          <h2 id="project-supply-title" className="font-semibold">{t('information_center.project_supply.title')}</h2>
          <p className="text-sm text-muted-foreground">{t('information_center.project_supply.body')}</p>
        </div>
        <ul className="flex flex-wrap gap-2">
          {data.supplies.map(supply => (
            <li key={supply.grant_id}>
              <Badge variant={supply.state === 'supplying' ? 'outline' : 'muted'}>
                {t(`information_center.project_supply.state.${supply.state}`, { by: supply.supplied_by ?? '—', count: supply.supplied_count })}
                {' · '}{t(supply.selection === 'all' ? 'information_center.project_supply.rule_all' : 'information_center.project_supply.rule_important')}
              </Badge>
            </li>
          ))}
        </ul>
        {!data.items.length && <p className="text-sm text-muted-foreground">{t('information_center.project_supply.empty')}</p>}
        {showMaterialsLink && data.items.length > 0 && (
          <Button variant="outline" size="sm" asChild>
            <SpaceLink to={`/projects/${project}/sources?${new URLSearchParams({ tab: 'materials', view: 'all', origin: 'supply' })}`}>
              {t('information_center.project_supply.open_materials')}
            </SpaceLink>
          </Button>
        )}
      </section>
    </Card>
  )
}
