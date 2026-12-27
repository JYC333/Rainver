import type { OperationInput, WorkDocAgentOptionsDto, WorkDocsStateDto } from '@rainver/protocol'
import { sessionEpoch } from '../lib/sessionResidue'
import { commandReceipt } from './operations'
import { _spaceId, accountFetch, accountHeaders, BASE, get, streamRefusal, type RequestOptions } from './transport'

const path = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/work-docs`

/**
 * Project work documents (`projectWorkDocs/`): the state a Project reader sees,
 * and the writer commands. Every command is keyed by the caller's event; the
 * server rechecks Project access, audience and revision each time.
 */
export const workDocsApi = {
  state: (projectId: string, options: RequestOptions = {}) => get<WorkDocsStateDto>(path(projectId), options),
  /** The Project's Agents a writer may choose to organise it, and whether each can for them now. */
  agents: (projectId: string, options: RequestOptions = {}) => get<WorkDocAgentOptionsDto>(`${path(projectId)}/agents`, options),
  updateSettings: (input: OperationInput<'project.work_docs.settings.update'>, key: string) =>
    commandReceipt('project.work_docs.settings.update', input, key),
  ensureStructure: (projectId: string, key: string) =>
    commandReceipt('project.work_docs.structure.ensure', { project_id: projectId }, key),
  consolidate: (projectId: string, key: string) =>
    commandReceipt('project.work_docs.consolidate', { project_id: projectId }, key),
  backfill: (input: OperationInput<'project.work_docs.backfill.request'>, key: string) =>
    commandReceipt('project.work_docs.backfill.request', input, key),
  /** Stops the person's own backfill at the place it reached (`WorkDocsStateDto.backfills`), or goes on from there. */
  cancelBackfill: (projectId: string, backfillId: string, key: string) =>
    commandReceipt('project.work_docs.backfill.cancel', { project_id: projectId, backfill_id: backfillId }, key),
  resumeBackfill: (projectId: string, backfillId: string, key: string) =>
    commandReceipt('project.work_docs.backfill.resume', { project_id: projectId, backfill_id: backfillId }, key),
  share: (input: OperationInput<'project.work_docs.entry.share'>, key: string) =>
    commandReceipt('project.work_docs.entry.share', input, key),
  resolve: (input: OperationInput<'project.work_docs.entry.resolve'>, key: string) =>
    commandReceipt('project.work_docs.entry.resolve', input, key),
  deprecate: (projectId: string, noteId: string, key: string) =>
    commandReceipt('project.work_docs.document.deprecate', { project_id: projectId, note_id: noteId }, key),
  /** The viewer lets everyone who reads the Project read documents held to them; without `note_ids`, all of them. */
  releaseDocuments: (projectId: string, noteIds: string[], key: string) =>
    commandReceipt('project.work_docs.document.release', { project_id: projectId, note_ids: noteIds, confirm: true }, key),
  liftConfidential: (projectId: string, markId: string, key: string) =>
    commandReceipt('project.work_docs.confidential.lift', { project_id: projectId, mark_id: markId }, key),
  /** The Markdown export (zip), only of documents the person reads in full. */
  exportZip: async (projectId: string, options: RequestOptions = {}): Promise<Blob> => {
    const headers: Record<string, string> = { 'X-Rainver-Space-Id': options.spaceId ?? _spaceId, ...accountHeaders() }
    const startedIn = sessionEpoch()
    const response = await accountFetch(`${BASE}${path(projectId)}/export`, { headers, signal: options.signal })
    if (!response.ok) throw await streamRefusal(response, 'Could not export the work documents', startedIn, options.signal)
    return response.blob()
  },
}
