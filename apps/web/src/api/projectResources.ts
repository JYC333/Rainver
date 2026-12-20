import { ProjectResourceGrantListOutputSchema, type OperationInput, type ProjectResourceGrantList } from '@rainver/protocol'
import { callOperation, completedCommandData, queryOperation } from './operations'

type Scope = { signal?: AbortSignal }

/**
 * Project resource grants (ADR 0039 §2): what members offered this Project, the signed-in person's own requests and the
 * requests to them, and (for their own resources) what they could offer. Saving and revoking are the resource owner's;
 * the server checks every one again.
 */
export const projectResourcesApi = {
  list: async (projectId: string, options: { includeOptions?: boolean } & Scope = {}): Promise<ProjectResourceGrantList> => {
    const outcome = await queryOperation('project.resource_grant.list', { project_id: projectId, include_options: options.includeOptions === true, include_ended: true }, { signal: options.signal })
    if (!('status' in outcome) || outcome.status !== 'succeeded') throw new Error('Could not load the shared resources')
    return ProjectResourceGrantListOutputSchema.parse(outcome.data)
  },
  save: async (input: OperationInput<'project.resource_grant.save'>, key: string) =>
    completedCommandData(await callOperation('project.resource_grant.save', input, key)),
  revoke: async (projectId: string, grantId: string, key: string) =>
    completedCommandData(await callOperation('project.resource_grant.revoke', { project_id: projectId, grant_id: grantId }, key)),
}
