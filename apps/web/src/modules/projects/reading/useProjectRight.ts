import { projectsApi } from '../../../api/client'
import { useReadingResource } from './useReadingResource'

/** Somewhere in a Project to add material. The name is null while it could not be read. */
export interface AddableProject { spaceId: string; id: string; name: string | null }

/** Whether the person may change a Project, asked once for a page, which passes the answer to whatever on it needs it. */
export function useProjectRight(spaceId: string, projectId: string | undefined): { canWrite: boolean; addTo: AddableProject | null } {
  const { data, error } = useReadingResource(projectId ? `${spaceId}:${projectId}:write` : null, signal => projectsApi.get(projectId!, { spaceId, signal }))
  const canWrite = data?.current_user_can_write === true
  // Without an answer the entry stays: the server decides about each file anyway.
  const unanswered = !!error && !data && ![401, 403, 404].includes((error as { status?: number }).status ?? 0)
  return { canWrite, addTo: projectId && (canWrite || unanswered) ? { spaceId, id: projectId, name: data?.name ?? null } : null }
}
