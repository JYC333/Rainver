export function isolatedWorkspaceContract(contract:unknown):boolean {
 return !!contract&&typeof contract==='object'&&(contract as {execution_workspace_version?:unknown}).execution_workspace_version===1;
}
