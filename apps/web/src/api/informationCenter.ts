import type {
  InformationLibraryBackfillPreview, InformationLibraryEntryDetail, InformationLibraryList, InformationLibraryQuery,
  InformationLibrarySearchList, InformationLibrarySearchQuery, InformationFollowsQuery,
  InformationFollowList, InformationItemList, InformationItemsQuery, InformationProjectSupplyList,
  InformationSimilarList, InformationSourceList, InformationSourceQuery, InformationTopicRelation, OperationInput, OperationOutput,
  InformationRecommendationPreferences, InformationAlertOverview,
} from '@rainver/protocol'
import { operationAt } from './operations'
import { get } from './transport'

/**
 * Personal Information Center (`/me/information-center/*`). Person-scoped: the browsed Space is never sent; every
 * Space is read on the server through its own membership and read gates. Commands are keyed and human-only.
 */
const personal = { includeSpaceContext: false } as const

export const informationCenterApi = {
  /** Every follow the person reads; a Project view sends `space_id` + `project_id`, applied on the server. */
  follows: (signal?: AbortSignal, query: Partial<InformationFollowsQuery> = {}) => {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) if (value) params.set(key, String(value))
    const search = params.toString()
    return get<InformationFollowList>(`/me/information-center/follows${search ? `?${search}` : ''}`, { ...personal, signal })
  },
  items: (query: Partial<InformationItemsQuery> = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== '') params.set(key, String(value))
    return get<InformationItemList>(`/me/information-center/items?${params}`, { ...personal, signal })
  },
  /** All Sources the person reads, used or not (`/me/information-center/sources`). A Project view or a detail sends its
   * scope, which the server applies before paging; `cursor` is the previous page's `next_cursor`. */
  sources: (query: Partial<InformationSourceQuery> = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== '') params.set(key, String(value))
    const search = params.toString()
    return get<InformationSourceList>(`/me/information-center/sources${search ? `?${search}` : ''}`, { ...personal, signal })
  },
  /** A follow's own Source choice, in the follow's Space; names the change the page showed so a later one is never overwritten. */
  setSourcePreference: (spaceId: string, goalId: string, input: Omit<OperationInput<'source.goal.source_preference.set'>, 'goal_id'>, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'source.goal.source_preference.set'>>('POST', `/sources/goals/${encodeURIComponent(goalId)}/source-preferences`, input, key, { spaceId }),
  undoSourceChange: (spaceId: string, goalId: string, changeId: string, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'source.goal.source_preference.undo'>>('POST', `/sources/goals/${encodeURIComponent(goalId)}/source-changes/${encodeURIComponent(changeId)}/undo`, {}, key, { spaceId }),
  /** The person's own recommendation preferences: evidence, learned and set weights, marked results (owner-only). */
  /** With a Project `scope`, only that Project's topics, their Sources and results marked through them are returned. */
  recommendationPreferences: (signal?: AbortSignal, scope?: { spaceId: string; projectId: string }) => {
    const search = scope ? `?${new URLSearchParams({ space_id: scope.spaceId, project_id: scope.projectId })}` : ''
    return get<InformationRecommendationPreferences>(`/me/information-center/recommendations/preferences${search}`, { ...personal, signal })
  },
  /** "Not interested" / "More like this" on one result (`signal: null` clears it). Reorders Recommended only. */
  recommendationFeedback: (input: OperationInput<'information.recommendation.feedback'>, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'information.recommendation.feedback'>>('POST', '/me/information-center/recommendations/feedback', input, key, personal),
  /** Results the Recommended list really showed on screen: the only basis for treating a result as ignored. */
  recommendationShown: (keys: string[], key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'information.recommendation.shown'>>('POST', '/me/information-center/recommendations/shown', { keys }, key, personal),
  setRecommendationPreference: (input: OperationInput<'information.recommendation.preference.set'>, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'information.recommendation.preference.set'>>('POST', '/me/information-center/recommendations/preferences', input, key, personal),
  resetRecommendationPreferences: (key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'information.recommendation.reset'>>('POST', '/me/information-center/recommendations/reset', { confirm: true }, key, personal),
  /** The person's own alert rules, settings and recent alerts (`/me/information-center/alerts`), re-checked on read. */
  alerts: (signal?: AbortSignal) => get<InformationAlertOverview>('/me/information-center/alerts', { ...personal, signal }),
  createAlertRule: (input: OperationInput<'information.alert.rule.create'>, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'information.alert.rule.create'>>('POST', '/me/information-center/alerts/rules', input, key, personal),
  updateAlertRule: (ruleId: string, input: Omit<OperationInput<'information.alert.rule.update'>, 'rule_id'>, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'information.alert.rule.update'>>('POST', `/me/information-center/alerts/rules/${encodeURIComponent(ruleId)}`, input, key, personal),
  cancelAlertRule: (ruleId: string, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'information.alert.rule.cancel'>>('POST', `/me/information-center/alerts/rules/${encodeURIComponent(ruleId)}/cancel`, {}, key, personal),
  setAlertSettings: (input: OperationInput<'information.alert.settings.set'>, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'information.alert.settings.set'>>('POST', '/me/information-center/alerts/settings', input, key, personal),
  similar: (q: string) => get<InformationSimilarList>(`/me/information-center/similar?${new URLSearchParams({ q })}`, personal),
  relations: () => get<{ relations: InformationTopicRelation[] }>('/me/information-center/relations', personal),
  createRelation: (input: OperationInput<'information.topic_relation.create'>, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'information.topic_relation.create'>>('POST', '/me/information-center/relations', input, key, personal),
  revokeRelation: (relationId: string, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'information.topic_relation.revoke'>>('POST', `/me/information-center/relations/${encodeURIComponent(relationId)}/revoke`, {}, key, personal),
  createSupply: (input: OperationInput<'information.supply.create'>, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'information.supply.create'>>('POST', '/me/information-center/supplies', input, key, personal),
  revokeSupply: (grantId: string, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'information.supply.revoke'>>('POST', `/me/information-center/supplies/${encodeURIComponent(grantId)}/revoke`, {}, key, personal),
  /** The person's own Information Library: retained copies, readable only by them (`/me/information-library`). */
  library: (query: Partial<InformationLibraryQuery> = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== '') params.set(key, String(value))
    return get<InformationLibraryList>(`/me/information-library?${params}`, { ...personal, signal })
  },
  /** The library's default search: retained copies merged with live Project and personal material (server-scoped). */
  librarySearch: (query: Partial<InformationLibrarySearchQuery>, signal?: AbortSignal) => {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== '') params.set(key, String(value))
    return get<InformationLibrarySearchList>(`/me/information-library/search?${params}`, { ...personal, signal })
  },
  /** `space_id` + `project_id`: read through that Project only (its origins and Reader link; refused once it is not read). */
  libraryEntry: (entryId: string, options: { version?: string; compare?: string; space_id?: string; project_id?: string } = {}) => {
    const params = new URLSearchParams()
    for (const key of ['version', 'compare', 'space_id', 'project_id'] as const) if (options[key]) params.set(key, options[key]!)
    return get<InformationLibraryEntryDetail>(`/me/information-library/entries/${encodeURIComponent(entryId)}?${params}`, personal)
  },
  /** `spaceId` exports one Space (what an over-limit refusal offers); omitted, every exportable Space. */
  libraryExport: (spaceId?: string) => get<unknown>(`/me/information-library/export${spaceId ? `?space_id=${encodeURIComponent(spaceId)}` : ''}`, personal),
  /** The window a backfill run from `cursor` would act on (omitted: from the beginning). */
  libraryBackfillPreview: (cursor?: string | null) =>
    get<InformationLibraryBackfillPreview>(`/me/information-library/backfill${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, personal),
  libraryBackfill: (cursor?: string | null, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'information.library.backfill'>>('POST', '/me/information-library/backfill', cursor ? { cursor } : {}, key, personal),
  libraryKeep: (input: OperationInput<'information.library.keep'>, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'information.library.keep'>>('POST', '/me/information-library/keep', input, key, personal),
  libraryRemove: (entryIds: string[], key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'information.library.remove'>>('POST', '/me/information-library/remove', { entry_ids: entryIds, confirm: true }, key, personal),
  /** Blocks the whole merged result the person confirmed (`scopeEntryIds`: the entry and its same-text entries). */
  libraryBlock: (entryId: string, scopeEntryIds: string[], key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'information.library.block'>>('POST', `/me/information-library/entries/${encodeURIComponent(entryId)}/block`, { scope_entry_ids: scopeEntryIds }, key, personal),
  libraryUnblock: (entryId: string, key: string = crypto.randomUUID()) =>
    operationAt<OperationOutput<'information.library.unblock'>>('POST', `/me/information-library/entries/${encodeURIComponent(entryId)}/unblock`, {}, key, personal),
  /** What members' supplies give one Project now (its Space's read). */
  projectSupply: (spaceId: string, projectId: string) =>
    get<InformationProjectSupplyList>(`/projects/${encodeURIComponent(projectId)}/information-supply`, { spaceId }),
}
