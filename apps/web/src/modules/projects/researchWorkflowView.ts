import type { ProjectResearchWorkflow } from '../../types/api'

export function researchWorkflowForDisplayFrom(
  workflows: ProjectResearchWorkflow[],
  selectedWorkflowId?: string | null,
): ProjectResearchWorkflow | null {
  if (selectedWorkflowId) {
    const selected = workflows.find(workflow => workflow.id === selectedWorkflowId)
    if (selected) return selected
  }
  let latest: ProjectResearchWorkflow | null = null
  for (const workflow of workflows) {
    if (workflow.status === 'active') return workflow
    if (workflow.status !== 'archived' && (!latest || workflow.updated_at.localeCompare(latest.updated_at) > 0)) {
      latest = workflow
    }
  }
  return latest
}
