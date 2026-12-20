import { Navigate, Route, Routes } from 'react-router-dom'
import WorkLocatorPage from './WorkLocatorPage'

/**
 * Executions have no page of their own. The old list opens the work list, and
 * an old link to one execution opens the work it belongs to.
 */
export default function RunsModule() {
  return (
    <Routes>
      <Route index element={<Navigate to="/agent-work" replace />} />
      <Route path=":runId" element={<WorkLocatorPage />} />
    </Routes>
  )
}
