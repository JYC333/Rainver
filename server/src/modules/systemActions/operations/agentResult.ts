import type { OperationResponse } from '@rainver/protocol';
import type {SystemActionDispatchResult} from '../toolResult.js';
export class OperationToolResponse {
  constructor(readonly httpStatus: number, readonly body: Record<string, unknown>, readonly summary:Record<string,unknown>={}) {}
}
/** Domain output stays transport-neutral until this adapter. */
export function formatOperationForAgent(result:OperationResponse,tool:string):SystemActionDispatchResult {
  const failed='error' in result.body;
  // A missing approval mapping is a policy boundary, not a transient transport fault.
  let body='error' in result.body && result.body.error.code==='operation_approval_mapping_unavailable'
    && (['task.create','task.update','board.configure','task.move_to_column','task.set_status','task.delete','task.complete','research.start_acquisition','research.adopt_result'].includes(tool))
    ? {...result.body,error:{...result.body.error,retryable:false,
      message:'This Run source requires human initiation or approval for this change. The approval path has not been migrated. Do not retry automatically or change the Run origin; ask a person to initiate the change.'}}
    : result.body;
  if ('error' in body && body.error.code === 'operation_invalid_input' && tool === 'project.resource_grant.list') {
    body = {...body, error: {...body.error,
      message: 'Invalid Project resource query. In a Project turn retry project.resource_grant.list once with {} for the current Project. Until it succeeds, grants and pending approvals are unknown. Do not infer a disconnected mailbox or draft a personal reminder.'}};
  }
  if('error' in body && body.error.code==='operation_invalid_input'
    && body.error.metadata.code==='completion_requirements_unmet'
    && ['task.complete','task.set_status','task.move_to_column','board.configure'].includes(tool)){
    body={...body,error:{...body.error,
      message:'Task completion requirements are not met. required_outputs are Artifact type labels, not a report or a workspace edit. Leave the required file in the output directory and declare it with artifact.submit, or use task.request_review for a person to decide. The safe missing and unacknowledged lists identify the unmet requirements.'}};
  }
  if('error' in body && body.error.code==='operation_conflict' && body.error.domain==='workspaces' && Object.keys(body.error.metadata).length===0){
    body={...body,error:{...body.error,message:'The visible workspace state does not allow this request. Read workspace.change.get for current revision, progress and action applicability. Wait for pending work; preserve files and do not automatically replay a write.',metadata:{recovery_action:'workspace.change.get'}}};
  }
  if ('error' in body && tool === 'plugin.phd_application.application.record_submission'
    && body.error.code === 'operation_conflict' && body.error.message === 'status_decided') {
    body = {...body, error: {...body.error,
      message: 'The application has moved beyond submission. Read its current status and preserve it when reporting the receipt.',
      metadata: {...body.error.metadata, code: 'status_decided'},
    }};
  }
  if ('error' in body && tool.startsWith('plugin.phd_application.item.') && body.error.code === 'operation_conflict') {
    const reason = body.error.metadata.reason;
    if (reason === 'item_task_date_person_required' || reason === 'item_person_required') {
      const message = reason === 'item_task_date_person_required'
        ? 'Ask a Project writer to change the linked Task from the application detail or the Task page.'
        : 'Ask a Project writer to make this change in the application detail.';
      body = {...body, error: {...body.error, retryable: false, message}};
    }
  }
  if('error' in body && body.error.code==='operation_not_granted'){
    body={...body,error:{...body.error,message:'This action is not available to this Run. Read rainver list; do not guess another action or replay a write.'}};
  }
  if('error' in body && body.error.code==='operation_policy_denied'){
    body={...body,error:{...body.error,message:`${body.error.message} The object exists and the person can access it. Do not retry unchanged or look for another id; tell the person which action was refused so they can do it themselves or adjust the policy.`}};
  }
  if('error' in body && body.error.code==='operation_consent_required'){
    body={...body,error:{...body.error,retryable:false,message:"This data needs its owner's consent for this Run. Call authorization.request with this policy_decision_record_id and a one-line reason, then stop; do not retry until it is approved."}};
  }
  if('error' in body && body.error.code==='operation_not_found'){
    const message=tool==='task.set_status'
      ? 'Task unavailable for a status change. Use task.list in this Project to check the current Task. If it is listed, check that the person making the request can edit it on the Project Board. Do not guess an ID or replay the write.'
      : 'Object unavailable. Check only the current Run action list and objects returned by authorized reads. Do not guess names or ids, replay writes, or promise an unverified repair.';
    body={...body,error:{...body.error,message}};
  }
  return {
    modelResult:{ok:!failed,tool,...body,http_status:result.http_status,replayed:result.replayed,policy_decision_record_id:result.policy_decision_record_id},
    summary:{tool_name:tool,ok:!failed,http_status:result.http_status,replayed:result.replayed,policy_decision_record_id:result.policy_decision_record_id,...('error' in body?{error_code:body.error.code,error_message:body.error.message}:{status:body.status})},
  };
}
export function operationToolResponse(result: OperationResponse, tool: string): OperationToolResponse {
  const formatted=formatOperationForAgent(result,tool);
  return new OperationToolResponse(result.http_status,formatted.modelResult as Record<string,unknown>,formatted.summary);
}
