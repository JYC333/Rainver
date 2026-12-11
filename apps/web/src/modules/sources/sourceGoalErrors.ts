/** Present an actionable category without exposing internal diagnostics. */
export function sourceGoalErrorKind(error:unknown){
 const e=error as {status?:number;code?:string;message?:string}|null
 const categories:Record<string,string>={
  source_native_mode_unsupported:'nativeUnsupportedMode',source_native_safety_unavailable:'nativeUnsupported',source_native_runtime_unsupported:'nativeUnsupported',source_credential_decision_required:'apiDecision',source_search_path_confirmation_required:'apiPathDecision',
  source_repair_calibration_unavailable:'calibrationUnavailable',source_authority_revoked:'authorityRevoked',
  source_goal_use_credential_channel:'errorCredentials',use_credential_channel:'errorCredentials',
  source_goal_execution_setup_required:'errorSetup',source_goal_run_in_progress:'errorBusy',
  source_goal_preview_in_progress:'errorPreviewBusy',source_goal_stopped:'errorStopped',source_goal_exploration_budget_exhausted:'errorBudget',
  source_goal_access_required:'errorAccess',source_goal_message_superseded:'errorConflict',
  // Rereading or retrying cannot change it: only a new topic (a new conversation) recovers.
  source_goal_isolated_conversation_required:'errorIsolatedConversation',
  source_goal_source_inactive:'errorSourceInactive',
  source_goal_transfer_changed:'errorConflict',source_goal_owns_schedule:'errorConflict',
  source_quota_exhausted:'errorLimited',source_cooldown:'errorLimited',
  // Core command refusals carry the domain code (a budget limit or an administrator policy, original status in metadata).
  source_goal_budget_exhausted:'errorBudget',source_credential_policy_disabled:'errorAccess',
 }
 const structured=e?.code&&categories[e.code];if(structured)return structured
 // Compatibility with older detail-only responses. Stable codes take precedence.
 const code=e?.message??e?.code??''
 if(/source_goal_source_inactive/.test(code))return 'errorSourceInactive'
 if(/use_credential_channel/.test(code))return 'errorCredentials'
 if(/setup|[Pp]rofile/.test(code))return 'errorSetup'
 if(/run_in_progress|[Rr]un.*progress/.test(code))return 'errorBusy'
 if(/stopped|[Gg]oal stopped/.test(code)||e?.status===404)return 'errorStopped'
 if(/quota|cooldown/.test(code))return 'errorLimited'
 if(/budget|Budget/.test(code)||e?.status===429)return 'errorBudget'
 if(e?.status===403)return 'errorAccess'
 if(e?.status===409)return 'errorConflict'
 return 'errorHint'
}

/**
 * The newest still-pending submitted message of a topic read, and the lasting refusal the read reports on it
 * (`source_goal_dispatch_error`, computed by the server for that read and never stored) when it is one resubmitting
 * cannot change. While a read shows the pending message, that read decides: it shows the recovery and no resume while
 * it reports the refusal, and supersedes an earlier returned refusal once it no longer does.
 */
export function pendingDispatchState(messages: readonly {role:string;run_id?:string|null;metadata_json?:Record<string,unknown>|null}[]|null|undefined): {pending:boolean;refusal:string|null}{
 for(let i=(messages?.length??0)-1;i>=0;i--){
  const message=messages![i]
  if(message.role!=='user')continue
  const metadata=message.metadata_json
  if(message.run_id||metadata?.source_goal_dispatch_pending!==true||!metadata.source_goal_message_key)continue
  const code=typeof metadata.source_goal_dispatch_error==='string'?metadata.source_goal_dispatch_error:undefined
  return {pending:true,refusal:code&&sourceGoalErrorKind({code})==='errorIsolatedConversation'?code:null}
 }
 return {pending:false,refusal:null}
}

/**
 * Whether a fresh read supersedes an isolated-launch refusal the server returned, so it is withdrawn rather than shown:
 * the read shows the refused message (`messageKey`, when the refusal answered a submission) already bound to a Run —
 * another tab resumed it — or shows the newest pending message without reporting the refusal. Otherwise the refusal
 * stands, including for a new message the server rolled back (the read cannot show it).
 */
export function refusalSuperseded(error: unknown, messages: Parameters<typeof pendingDispatchState>[0], messageKey: string|null): boolean{
 if(error==null||sourceGoalErrorKind(error)!=='errorIsolatedConversation')return false
 const dispatch=pendingDispatchState(messages)
 if(dispatch.pending&&!dispatch.refusal)return true
 return !!messageKey&&!!messages?.some(message=>message.role==='user'&&!!message.run_id&&message.metadata_json?.source_goal_message_key===messageKey)
}
