/**
 * Creating an Agent from a Project's Agents page or a Room's members returns
 * to that page with the new Agent named (`created_agent`). Creation already
 * linked a standard Agent to the Project, so the Agents page offers writers an
 * add only when its loaded list lacks it; a Room still adds it to its roster
 * only on its own explicit confirmation. Only a Project Agents or Rooms path
 * in the current Space is accepted; anything else is ignored and the form
 * falls back to the Agent's own page.
 */
const RETURN_PATH = /^\/projects\/[A-Za-z0-9_-]{1,64}\/(agents|rooms)(\?[A-Za-z0-9=&_%.-]*)?$/

export const CREATED_AGENT_PARAM = 'created_agent'

export function agentCreationReturnPath(value: string | null | undefined): string | null {
  if (!value || !RETURN_PATH.test(value)) return null
  return value
}

/**
 * The way back for an Agent of `projectId`: only to that Project's own pages.
 * A form opened from one Project and then pointed at another, or at none, has
 * made nothing the first one is waiting for.
 */
export function agentCreationReturnTo(value: string | null | undefined, projectId: string): string | null {
  const path = agentCreationReturnPath(value)
  return path && projectId && path.startsWith(`/projects/${projectId}/`) ? path : null
}

export function withCreatedAgent(path: string, agentId: string): string {
  const [base, query = ''] = path.split('?', 2) as [string, string?]
  const params = new URLSearchParams(query)
  params.set(CREATED_AGENT_PARAM, agentId)
  return `${base}?${params.toString()}`
}

/** `/agents/new` carrying the Project placement and the way back. */
export function newAgentHref(projectId: string, returnTo: string): string {
  return `/agents/new?${new URLSearchParams({ project: projectId, return_to: returnTo }).toString()}`
}
