import type { Artifact } from '../../types/api'

/** Whether the server can open this Artifact in the PDF viewer (its `originalFormat`): a stored file that is a PDF. */
export function isPdfArtifact(artifact: Pick<Artifact, 'mime_type' | 'has_file' | 'storage_path'>): boolean {
  if (!artifact.has_file) return false
  // Only a Run's own output, which is never a stored file with a type, is told by its name.
  return artifact.mime_type === 'application/pdf'
    || ((artifact.mime_type ?? 'application/octet-stream') === 'application/octet-stream' && /\.pdf$/i.test(artifact.storage_path ?? ''))
}
