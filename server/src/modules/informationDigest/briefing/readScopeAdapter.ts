import type { topicScope } from '../topics/scope.js';
import { goalOfKey } from '../topics/scopeKey.js';
import type { projectBriefingScope } from "./projectScope.js";
import { personalBriefingScope } from "./personalScope.js";
import type { BriefingScopeAdapter } from "./contract.js";
import type { BriefingRow } from "./repository.js";

/** The version and attempt a Run executes, from its immutable contract. */
export function adapterForRowWith(
  makeTopicScope: typeof topicScope,
  makeProjectScope: typeof projectBriefingScope,
  row: Pick<BriefingRow, "space_id" | "scope_type" | "project_id" | "owner_user_id"> & Partial<Pick<BriefingRow,"scope_key"|"context_json">>): BriefingScopeAdapter {
  const goalId=goalOfKey(row.scope_key??'');
  if(goalId&&row.project_id)return makeTopicScope(row.space_id,row.project_id,goalId,row.context_json?.find(c=>c.source.type==='goal_version')?.source.id);
  return row.scope_type === "project"
    ? makeProjectScope(row.space_id, row.project_id!)
    : personalBriefingScope(row.space_id, row.owner_user_id!);
}
