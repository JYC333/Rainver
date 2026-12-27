import { lazy, Suspense } from 'react'
import { Routes, Route } from 'react-router-dom'
import { PageFallback } from '../../components/shell/PageFallback'
import { lazyPage } from '../../core/lazyPage'

const AccessPage=lazy(()=>import('./SourceAccessPage'))
const SourcesPage = lazyPage('sources/SourceChannelsPage.tsx', () => import('./SourceChannelsPage'))
const SourceDetailPage = lazy(() => import('./SourceChannelDetailPage'))

export default function SourcesModule() {
  return (
    <Routes>
      <Route path="access" element={<Suspense fallback={<PageFallback />}><AccessPage /></Suspense>} />
      <Route index element={<Suspense fallback={<PageFallback />}><SourcesPage /></Suspense>} />
      <Route path=":sourceId" element={<Suspense fallback={<PageFallback />}><SourceDetailPage /></Suspense>} />
    </Routes>
  )
}
