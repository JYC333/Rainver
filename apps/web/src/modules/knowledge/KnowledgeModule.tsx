import NotesWorkbench from "./NotesWorkbench"
import { Navigate, Routes, Route } from 'react-router-dom'
import { useSpace } from '../../contexts/SpaceContext'
import { spacePath } from '../../core/navigation'
import { readLastKnowledgeSection } from './utils'
import KnowledgeOverviewPage from './KnowledgeOverviewPage'
import KnowledgePage from './KnowledgePage'
import KnowledgeDetailPage from './KnowledgeDetailPage'
import SourcesPage from './SourcesPage'
import KnowledgeCardsPanel from './KnowledgeCardsPanel'
import FocusAreaList, { FocusAreaDetail } from '../focusAreas/FocusAreasPage'

/**
 * `/knowledge` is a thin entry point, not a section: it redirects to the
 * last-used Knowledge section (Notes on a fresh client). It never lands on the
 * overview — `home` is an intentional destination reached via the breadcrumb
 * switcher or a direct link.
 */
function KnowledgeIndexRedirect() {
  const { activeSpaceId, preferredSpaceId } = useSpace()
  const section = readLastKnowledgeSection()
  return <Navigate to={spacePath(activeSpaceId ?? preferredSpaceId, `/knowledge/${section}`)} replace />
}

/**
 * Knowledge module shell. Notes (working knowledge) and Wiki (canonical knowledge) are peer
 * sub-areas alongside Sources and Cards. Cross-section navigation is the
 * breadcrumb switcher in each page header (KnowledgeSectionHeader) — there is no
 * Knowledge scene sidebar or tab strip. Each section owns its own layout; the
 * Notes section claims `notes/*` so the open note changes the URL without
 * remounting the page, keeping its tree + tabs alive across note switches.
 */
export default function KnowledgeModule() {
  return (
    <Routes>
      <Route index element={<KnowledgeIndexRedirect />} />
      <Route path="home" element={<KnowledgeOverviewPage />} />
      <Route path="notes/*" element={<NotesWorkbench />} />
      <Route path="wiki" element={<KnowledgePage />} />
      <Route path="wiki/:itemId" element={<KnowledgeDetailPage />} />
      <Route path="sources" element={<SourcesPage />} />
      <Route path="cards" element={<KnowledgeCardsPanel />} />
      <Route path="domains" element={<FocusAreaList />} />
      <Route path="domains/:focusAreaId" element={<FocusAreaDetail />} />
    </Routes>
  )
}
