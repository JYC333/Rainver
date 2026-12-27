import type { WorkDocsStateDto } from '@rainver/protocol'

export function makeState(over: Partial<WorkDocsStateDto> = {}): WorkDocsStateDto {
  return {
    settings: {
      project_id: 'p1', enabled: true, structure_version: 'wd-structure-1', method_release: 'wd-method-1.0.0', current_method_release: 'wd-method-1.0.0',
      upstream: { name: 'WhyAI better-notes', body_version: '1.0.1', catalog_tag: '1.0.0' }, history_boundary_at: '2026-12-01T00:00:00.000Z',
      folder_id: 'f1', consolidation_provider_id: null, consolidation_model: null, provider_configured: true, provider_source: 'project', provider_problem: null,
      executor: { kind: 'api' }, executor_agent: null, executor_problem: null, recovery: null, groups: [], revision: 3,
      initialized: true, structure_upgrade_available: false,
    },
    can_write: true,
    current: null,
    progress: { tasks: { in_progress: 0, waiting_for_review: 0, blocked: 0, items: [] }, unmerged: { count: 0, items: [] }, merged: [] },
    documents: [{ note_id: 'n0', title: '00. 顶层：项目索引与阅读协议', slot_code: '00', group_number: null, status: 'active', version: 2, updated_at: '2026-12-02T00:00:00.000Z', collection_id: null, superseded: false }],
    directories: [],
    held: { note_ids: [], restorable: [], mail: false, others_read_project: false },
    withheld_documents: 0,
    confidential_marks: [],
    missing_required: [],
    entries: [],
    jobs: [],
    backfills: [],
    ...over,
  }
}
