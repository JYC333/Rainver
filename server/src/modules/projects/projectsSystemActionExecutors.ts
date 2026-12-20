import { ProjectMonitoringService } from "./monitoring/service.js";
import { MonitoringTargetChoice } from "./monitoring/monitorings.js";
import type { SystemActionId } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import type { SystemActionExecutor } from "../systemActions/gateway.js";
import type { RunRecord } from "../runs/repository.js";
import { runVisibility } from "../runs/runInputEnvelope.js";
import { ProjectSourceProposalService } from "./projectSourceProposalService.js";
import { ProjectDefinitionProposalService } from "./projectDefinitionProposalService.js";

/**
 * `project.source.propose_bind` and `project.propose_definition` (see
 * `.agent/architecture/SYSTEM_ACTIONS.md`). Both draft a reviewable Proposal;
 * durable mutation happens only through the owning applier after
 * acceptance.
 */
export function registerProjectsSystemActionExecutors(
  executors: Map<SystemActionId, SystemActionExecutor>,
  config: ServerConfig,
  run: RunRecord,
): void {
  const db = getDbPool(config.databaseUrl!);
  const identity = { spaceId: run.space_id, userId: run.instructed_by_user_id! };

  executors.set('project.monitoring.propose',async(input)=>{
    if(!run.project_id)throw new Error('Project-scoped run required');
    let result;
    try{result=await new ProjectMonitoringService(db,config).propose(identity,run.project_id,input,{agentId:run.agent_id,runId:run.id,visibility:runVisibility(run.visibility),proposalKind:"scope"});}
    // Several monitorings and none named (or an unknown id): nothing drafted, the candidates go back to ask the person.
    catch(error){if(error instanceof MonitoringTargetChoice)return {modelResult:error.choice,summary:{tool_name:'project.monitoring.propose',ok:false,error:error.choice.error}};throw error;}
    return {modelResult:{ok:true,...result},summary:{tool_name:'project.monitoring.propose',ok:true}};
  });
  executors.set('project.monitoring.propose_details',async(input)=>{
    if(!run.project_id)throw new Error('Project-scoped run required');
    let result;
    try{result=await new ProjectMonitoringService(db,config).propose(identity,run.project_id,input,{agentId:run.agent_id,runId:run.id,visibility:runVisibility(run.visibility),proposalKind:'details'});}
    // Several monitorings and none named (or an unknown id): nothing drafted, the candidates go back to ask the person.
    catch(error){if(error instanceof MonitoringTargetChoice)return {modelResult:error.choice,summary:{tool_name:'project.monitoring.propose_details',ok:false,error:error.choice.error}};throw error;}
    return {modelResult:{ok:true,...result},summary:{tool_name:'project.monitoring.propose_details',ok:true}};
  });
  executors.set('project.monitoring.read',async()=>{
    if(!run.project_id)throw new Error('Project-scoped run required');
    const state=await new ProjectMonitoringService(db,config).agentStatus(identity,run.project_id);
    return {modelResult:state,summary:{tool_name:'project.monitoring.read',ok:true}};
  });

  executors.set("project.source.propose_bind" as SystemActionId, async (input, context) => {
    if (!run.project_id) throw new Error("project.source.propose_bind requires a project-scoped run");
    const result = await new ProjectSourceProposalService(db, config).proposeBind(identity, run.project_id, input as Record<string, unknown>, {
      agentId: run.agent_id,
      runId: run.id,
      idempotencyKey: context.idempotency_key,
    });
    return {
      modelResult: { ok: true, proposal: result.proposal },
      summary: { tool_name: "project.source.propose_bind", ok: true, proposal_id: (result.proposal as { id?: string }).id, auto_applied: result.auto_applied },
    };
  });

  executors.set("project.propose_definition" as SystemActionId, async (input, context) => {
    if (!run.project_id) throw new Error("project.propose_definition requires a project-scoped run");
    const result = await new ProjectDefinitionProposalService(db).proposeDefinition(
      identity,
      run.project_id,
      input as Record<string, unknown>,
      {
        agentId: run.agent_id,
        runId: run.id,
        idempotencyKey: context.idempotency_key,
        visibility: runVisibility(run.visibility),
      },
    );
    // A receipt, not the stored proposal: the Run learns which proposal holds
    // its definition and where it stands, never a payload another proposer
    // or an import wrote.
    const proposal = result.proposal as { id?: string; status?: string };
    return {
      modelResult: { ok: true, proposal: { id: proposal.id, status: proposal.status, proposal_type: "project_brief_publish", project_id: run.project_id } },
      summary: { tool_name: "project.propose_definition", ok: true, proposal_id: proposal.id },
    };
  });
}
