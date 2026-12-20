import { useEffect, useState } from 'react'
import { ArrowLeft } from 'lucide-react'
import { useParams, useSearchParams } from 'react-router-dom'
import { useAppTranslation } from '../../i18n'
import { SpaceLink } from '../../core/spaceNav'
import { Button } from '../../components/ui/button'
import MonitoringPanel from './sourcesArea/MonitoringPanel'
import ProjectSourcesPage from './ProjectSourcesPage'
import {Navigate} from 'react-router-dom'
import ProjectReadingPage from './reading/ProjectReadingPage'
import { ProjectGmailThreads } from './sourcesArea/gmail/ProjectGmailThreads'
import ProjectRawMaterialPage from './ProjectRawMaterialPage'

/** Existing Sources deep links remain valid; reading is a consumer of the unified projection. */
export default function SourcesAreaPage() {
  const { projectId = '' } = useParams()
  const [params, setParams] = useSearchParams()
  const { t } = useAppTranslation()
  const fromSettings = params.get('from') === 'settings'
  const requested = params.get('tab')
  const tab = requested === 'sources' ? 'settings' : requested
  const showingReading = !tab || ['materials', 'following', 'deep', 'overview', 'updates', 'information', 'library', 'all_sources'].includes(tab)
  const showingSettings = !showingReading && !['candidates', 'review', 'raw', 'digest'].includes(tab ?? '')
  const [visitedSettingsProject, setVisitedSettingsProject] = useState<string | null>(null)
  useEffect(() => {
    if (showingSettings) setVisitedSettingsProject(projectId)
  }, [projectId, showingSettings])

  const change = (next: string | null) => {
    const updated = new URLSearchParams(params)
    if (next) updated.set('tab', next); else updated.delete('tab')
    if (next === 'materials') updated.set('view', 'all')
    setParams(updated, { replace: true })
  }
  if(tab==='digest'){const next=new URLSearchParams(params);next.set('tab','overview');next.delete('archive');return <Navigate to={`?${next}`} replace/>}
  if (tab === 'raw') return <ProjectRawMaterialPage />
  return <>
    {/* Legacy reading links use the unified material query. */}
    {showingReading && <ProjectReadingPage />}
    {(!showingReading || visitedSettingsProject === projectId) && (
      <div className="space-y-6 p-4 md:p-6" hidden={showingReading}>
        <Button size="sm" variant="outline" asChild><SpaceLink to={fromSettings ? `/projects/${projectId}?settings=project` : `/projects/${projectId}/sources`}><ArrowLeft className="size-4" aria-hidden="true" />{t(fromSettings ? 'reading.backSettings' : 'reading.backProject')}</SpaceLink></Button>
        <>
          <h1 className="text-xl font-semibold tracking-tight">{t('reading.sources')}</h1>
          <nav className="flex flex-wrap gap-2"><Button size="sm" variant={tab === 'settings' ? 'secondary' : 'ghost'} aria-current={tab === 'settings' ? 'page' : undefined} onClick={() => change('settings')}>{t('monitoring.followingSettings')}</Button><Button size="sm" variant={tab === 'candidates' ? 'secondary' : 'ghost'} aria-current={tab === 'candidates' ? 'page' : undefined} onClick={() => change('candidates')}>{t('monitoring.allCandidates')}</Button><Button variant="ghost" asChild><SpaceLink to={`/proposals?project_id=${projectId}`}>{t('reading.review')}</SpaceLink></Button></nav>
          {tab === 'candidates' && <MonitoringPanel key={projectId} projectId={projectId} />}
          {tab === 'review' && <SpaceLink className="underline" to={`/proposals?project_id=${projectId}`}>{t('reading.review')}</SpaceLink>}
          {(showingSettings || visitedSettingsProject === projectId) && (
            <div className="space-y-5" hidden={!showingSettings}>
              <Button size="sm" variant="outline" asChild><SpaceLink to={`/projects/${projectId}/sources?tab=following`}>{t('projectReading.following')}</SpaceLink></Button>
              <details className="rounded-lg border border-border bg-card">
                <summary className="cursor-pointer p-4 font-medium">{t('monitoring.manageLinkedSources')}</summary>
                <ProjectSourcesPage view="manage" visible={showingSettings} />
              </details>
              {showingSettings && <ProjectGmailThreads projectId={projectId} />}
            </div>
          )}
        </>
      </div>
    )}
  </>
}
