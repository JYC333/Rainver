import { Routes, Route } from 'react-router-dom'
import ArtifactsPage from './ArtifactsPage'
import ArtifactDetailPage from './ArtifactDetailPage'
import UploadReaderPage from './UploadReaderPage'

export default function ArtifactsModule() {
  return (
    <Routes>
      <Route index element={<ArtifactsPage />} />
      <Route path="uploads/:uploadId" element={<UploadReaderPage />} />
      <Route path=":artifactId" element={<ArtifactDetailPage />} />
    </Routes>
  )
}
