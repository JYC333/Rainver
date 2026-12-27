/** Existing report/output and producing execution provenance, never the artifact's copied title/type. */
export function researchArtifactOriginSql(artifact:string,operation:string):string{
 return `(${operation}.space_id=${artifact}.space_id AND (
 EXISTS(SELECT 1 FROM project_research_reports artifact_report WHERE artifact_report.space_id=${artifact}.space_id AND artifact_report.project_id=${operation}.project_id AND artifact_report.operation_id=${operation}.id AND ${artifact}.id IN (artifact_report.archive_artifact_id,artifact_report.evidence_matrix_artifact_id,artifact_report.integrity_artifact_id))
 OR (${artifact}.run_id IS NOT NULL AND (${operation}.progress_json->>'synthesis_run_id'=${artifact}.run_id OR EXISTS(SELECT 1 FROM workflow_execution_node_runs artifact_node_run JOIN workflow_execution_nodes artifact_node ON artifact_node.id=artifact_node_run.node_id AND artifact_node.space_id=artifact_node_run.space_id JOIN workflow_executions artifact_execution ON artifact_execution.id=artifact_node.execution_id AND artifact_execution.space_id=artifact_node.space_id WHERE artifact_node_run.run_id=${artifact}.run_id AND artifact_node_run.space_id=${artifact}.space_id AND artifact_execution.research_operation_id=${operation}.id)))
 OR (COALESCE(${operation}.progress_json->'artifact_ids','[]'::jsonb) ? ${artifact}.id)))`;
}
/** Whether a research call produced the Artifact: only then has the gate below anything to ask. */
export function hasResearchOriginSql(artifact:string):string{
 return `EXISTS(SELECT 1 FROM access_research_origins(${artifact}.id,${artifact}.space_id,${artifact}.run_id))`;
}
