import {WorkspaceVerificationAction} from '../runs/WorkspaceVerificationAction'
import {WorkspaceIntegrationNoticeSchema} from '@rainver/protocol'
import type {RoomMessage} from '../../types/api'
import {useAppTranslation} from '../../i18n'
import {Button} from '../../components/ui/button'
import {ConversationLink} from './ConversationScope'

export function isWorkspaceIntegrationNotice(message:RoomMessage){
 return message.role==='system'&&message.metadata_json?.room_display==='system_notice'&&message.metadata_json.execution_event==='workspace_integration'
}

export function WorkspaceIntegrationNotice({message}:{message:RoomMessage}){
 const {t}=useAppTranslation();
 const metadata=message.metadata_json;
 const parsed=WorkspaceIntegrationNoticeSchema.safeParse(metadata?.room_display==='system_notice'?metadata.execution_details:undefined);
 const details=parsed.success?parsed.data:null;
 const target=details?.target_ref.replace(/^refs\/heads\//,'')??'';
 const next=details?.verification_status==='unconfigured'?'configure':details?.verification_status==='failed'?'fix_checks'
  :details?.outcome==='repair_started'?'wait':details?.reason==='integration_requires_semantic_decision'?'resolve':'inspect';
 return <div className="min-w-0 space-y-2 text-sm text-foreground" data-testid={`integration-notice-${message.id}`}>
  <p className="font-medium">{t(`conversation_ui.integration.outcome_${details?.outcome??'unavailable'}`,{target})}</p>
  {details?<>
   {details.repair_status==='succeeded'&&<p>{t('conversation_ui.integration.repair_done')}</p>}
   {details.repair_status==='failed'&&<p>{t('conversation_ui.integration.repair_failed')}</p>}
   {details.candidate_ready&&details.outcome!=='integrated'&&<p>{t('conversation_ui.integration.candidate_ready')}</p>}
   {details.outcome!=='no_changes'&&<p>{t(`conversation_ui.integration.verification_${details.verification_status==='passed'&&details.verification_level==='basic'?'passed_basic':details.verification_status}`,{passed:details.checks_passed,failed:details.checks_failed})}</p>}
   {details.reason&&details.verification_status!=='unconfigured'&&<p>{t(`workspace_ui.execution.reason.${details.reason}`,{defaultValue:t('conversation_ui.integration.unknown_reason')})}</p>}
   {details.preserved&&details.outcome!=='repair_started'&&<p className="text-muted-foreground">{t('conversation_ui.integration.preserved')}</p>}
   {!['integrated','no_changes'].includes(details.outcome)&&<p>{t(`conversation_ui.integration.next_${next}`)}</p>}
  </>:<p>{t('conversation_ui.integration.result_unavailable')}</p>}
  <div className="flex flex-wrap gap-2">
   {details?.integration_id&&(details.verification_status==='unconfigured'||['verification_failed','conflict'].includes(details.outcome))&&<WorkspaceVerificationAction integrationId={details.integration_id}/>}
   {details?.run_id&&<Button asChild size="sm" variant="outline"><ConversationLink to={`/runs/${details.run_id}`}>{t('workspace_ui.execution.details')}</ConversationLink></Button>}
  </div>
 </div>
}
