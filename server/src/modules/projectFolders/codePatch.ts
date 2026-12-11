import { resolveFolderSnapshotRetention } from "./snapshotRetention.js";
import {CodePatchDecisionRefusal} from './codePatchDecisionErrors.js';
import {sha256Json} from '../evolution/hash.js';
import {codePatchDecisionAudit,codePatchEffectReceipt} from './codePatchEffectContext.js';
import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import {
  PgSnapshotStore,
  type SnapshotFile,
} from "./snapshotStore.js";
import type { RunMaterializationItemSummary } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { loadActionRegistry } from "../policy/actionRegistry.js";
import { enforce } from "../policy/service.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import type { RunRecord } from "../runs/repository.js";
import type {
  ProposalApplyContext,
  ProposalApplyResult,
  ProposalApplierRegistry,
} from "../proposals/applierRegistry.js";
import { assertWriteStaysInsideRoot, FolderWriteError, runLocationGit, validatePath } from "@rainver/folder-read";
import { resolveActiveServerHostLocation, locationAbsoluteRoot } from "./workspaceLocations.js";
import { PgProjectFolderRepository } from "./repository.js";
import { insertProposalRow } from "../proposals/reviewPackets.js";
import { proposalActivityAudience } from "../proposals/decisionActivity.js";

import { withCodePatchTarget } from "./codePatchTarget.js";

const MAX_PATCH_FILE_BYTES = 2 * 1024 * 1024;

/** Internal rollback effects may remove an originally absent file or restore binary bytes.
 * Public patch parsing remains replace-file/UTF-8 only. */
export interface CodePatchEffectOperation {type:'replace_file'|'remove_file';path:string;content:string;encoding?:'base64';preimage_sha256:string|null;preimage_exists:boolean}
function effectContent(op:CodePatchEffectOperation):Buffer|null{return op.type==='remove_file'?null:Buffer.from(op.content,op.encoding==='base64'?'base64':'utf8');}
export interface CodePatchOperation {
  type: "replace_file";
  path: string;
  content: string;
  preimage_sha256: string | null;
  preimage_exists: boolean;
}

interface SkippedChange {
  path: string;
  reason: string;
  status?: string;
}

interface CodePatchPayload {
  patch: {
    operations: CodePatchOperation[];
  };
  source_run_id: string;
  worktree_collected: boolean;
  file_count: number;
  skipped: SkippedChange[];
  incomplete_patch: boolean;
  skipped_changes: SkippedChange[];
  skipped_count: number;
  base_commit_sha: string | null;
  validation: {
    status: "passed" | "failed";
    verifier_type: "code_patch";
    verifier_version: "verification_engine.v1";
    check_types: string[];
    structural_issue_count: number;
  };
}

interface CodePatchCollectionResult {
  item: RunMaterializationItemSummary;
  errors: string[];
}

export class PgCodePatchCollector {
  constructor(
    private readonly config: ServerConfig,
    private readonly db: Queryable,
  ) {}

  static fromConfig(config: ServerConfig): PgCodePatchCollector {
    if (!config.databaseUrl) {
      throw new HttpError(502, "Code patch collector requires SERVER_DATABASE_URL");
    }
    return new PgCodePatchCollector(config, getDbPool(config.databaseUrl));
  }

  collect(input: {
    run: RunRecord;
    worktreePath: string | null;
    baseCommitSha: string | null;
    proposalStatus?: "pending" | "staged";
  }): Promise<CodePatchCollectionResult | null> {
    return collectAndCreateCodePatchProposal({
      config: this.config,
      db: this.db,
      run: input.run,
      worktreePath: input.worktreePath,
      baseCommitSha: input.baseCommitSha,
      proposalStatus: input.proposalStatus,
    });
  }
}

export function registerProjectFolderProposalAppliers(registry: ProposalApplierRegistry): void {
  registry.register("code_patch", applyCodePatchProposal);
}

async function collectAndCreateCodePatchProposal(input: {
  config: ServerConfig;
  db: Queryable;
  run: RunRecord;
  worktreePath: string | null;
  baseCommitSha: string | null;
  proposalStatus?: "pending" | "staged";
}): Promise<CodePatchCollectionResult | null> {
  if (!input.run.project_folder_id || !input.worktreePath) return null;
  const collected = await collectWorktreeChanges(input.worktreePath, input.baseCommitSha);
  if (collected.operations.length === 0) {
    return {
      item: {
        kind: "code_patch",
        status: collected.skipped.length > 0 ? "warning" : "skipped",
        error_code: collected.skipped.length > 0 ? "code_patch_collection_error" : "no_code_patch_changes",
        error_message: collected.skipped.length > 0
          ? "Project Folder changes were skipped because no safe text file replacements could be collected."
          : "No Project Folder changes were detected.",
        metadata_json: {
          operation: "code_patch.collect",
          file_count: 0,
          skipped_count: collected.skipped.length,
          incomplete_patch: collected.skipped.length > 0,
        },
      },
      errors: collected.skipped.length > 0 ? ["code_patch:code_patch_collection_error:all changes skipped"] : [],
    };
  }

  const policy = await enforce(input.config, await loadActionRegistry(), {
    action: "proposal.create",
    actor_type: "run",
    actor_id: input.run.id,
    space_id: input.run.space_id,
    resource_type: "proposal",
    resource_space_id: input.run.space_id,
    run_id: input.run.id,
    context: {
      proposal_type: "code_patch",
      project_folder_id: input.run.project_folder_id,
      file_count: collected.operations.length,
      skipped_count: collected.skipped.length,
    },
    metadata_json: {
      proposal_type: "code_patch",
      project_folder_id: input.run.project_folder_id,
      file_count: collected.operations.length,
      skipped_count: collected.skipped.length,
    },
    force_record: true,
  });
  if (policy.status !== "allow") {
    if(policy.status!=="error")throw new CodePatchDecisionRefusal(403, "project_folder.write_patch denied by policy");
    return {
      item: {
        kind: "code_patch",
        status: policy.status === "error" ? "failed" : "skipped",
        error_code: policy.error_code ?? "proposal_create_failed",
        error_message: policy.message ?? "code_patch proposal creation denied by policy.",
        metadata_json: {
          operation: "code_patch.collect",
          file_count: collected.operations.length,
          skipped_count: collected.skipped.length,
        },
      },
      errors: [`code_patch:${policy.error_code ?? policy.status}:${policy.message ?? ""}`],
    };
  }

  const now = new Date().toISOString();
  const payload: CodePatchPayload = {
    patch: { operations: collected.operations },
    source_run_id: input.run.id,
    worktree_collected: true,
    file_count: collected.operations.length,
    skipped: collected.skipped,
    incomplete_patch: collected.skipped.length > 0,
    skipped_changes: collected.skipped,
    skipped_count: collected.skipped.length,
    base_commit_sha: input.baseCommitSha,
    validation: {
      status: collected.skipped.length > 0 ? "failed" : "passed",
      verifier_type: "code_patch",
      verifier_version: "verification_engine.v1",
      check_types: ["file_changed", "no_forbidden_change"],
      structural_issue_count: collected.skipped.length,
    },
  };
  const proposalRow = await insertProposalRow(input.db, {
    spaceId: input.run.space_id,
    createdByRunId: input.run.id,
    createdByUserId: input.run.instructed_by_user_id ?? null,
    proposalType: "code_patch",
    title: "Review Project Folder code patch",
    summary: `Run ${input.run.id} changed ${collected.operations.length} Project Folder file(s).`,
    payload,
    rationale: "Project Folder code changes collected from run worktree.",
    riskLevel: collected.skipped.length > 0 ? "high" : "medium",
    projectFolderId: input.run.project_folder_id,
    visibility: "space_shared",
    createdAt: now,
    status: input.proposalStatus ?? "pending",
  });
  const proposalId = proposalRow.id;
  await linkTaskProposal(input.db, input.run.space_id, input.run.id, proposalId, now);

  const item: RunMaterializationItemSummary = {
    kind: "code_patch",
    status: collected.skipped.length > 0 ? "warning" : "succeeded",
    proposal_id: proposalId,
    error_code: collected.skipped.length > 0 ? "code_patch_collection_error" : null,
    error_message: collected.skipped.length > 0
      ? "Some Project Folder changes were skipped while collecting the code patch."
      : null,
    metadata_json: {
      operation: "code_patch.collect",
      proposal_created: true,
      file_count: collected.operations.length,
      skipped_count: collected.skipped.length,
      incomplete_patch: collected.skipped.length > 0,
    },
  };
  return {
    item,
    errors: collected.skipped.length > 0
      ? ["code_patch:code_patch_collection_error:some changes skipped"]
      : [],
  };
}

export async function collectWorktreeChanges(
  worktreePath: string,
  baseCommitSha: string | null,
): Promise<{ operations: CodePatchOperation[]; skipped: SkippedChange[] }> {
  const nameStatus = await runLocationGit(["diff", "--name-status", "HEAD"], worktreePath, 30_000);
  if (nameStatus.code !== 0) {
    return {
      operations: [],
      skipped: [gitFailureSkipped("git_diff_failed", nameStatus.code, nameStatus.stderr)],
    };
  }
  const status = await runLocationGit(["status", "--porcelain"], worktreePath, 30_000);
  if (status.code !== 0) {
    return {
      operations: [],
      skipped: [gitFailureSkipped("git_status_failed", status.code, status.stderr)],
    };
  }
  const candidates = new Map<string, string>();
  const skipped: SkippedChange[] = [];
  for (const line of nameStatus.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split(/\t+/);
    const code = parts[0] ?? "";
    const path = parts[parts.length - 1] ?? "";
    if (!path) continue;
    if (code.startsWith("D")) skipped.push({ path, status: code, reason: "deleted" });
    else if (code.startsWith("R")) skipped.push({ path, status: code, reason: "renamed" });
    else candidates.set(path, code);
  }
  for (const line of status.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const code = line.slice(0, 2);
    const path = line.slice(3).trim();
    if (!path) continue;
    if (code === "??") candidates.set(path, "??");
  }

  const operations: CodePatchOperation[] = [];
  for (const [path, code] of candidates) {
    if (path.includes("\0") || isAbsolute(path) || path.split(/[\\/]+/).includes("..")) {
      skipped.push({ path, status: code, reason: "unsafe_path" });
      continue;
    }
    const abs = resolve(worktreePath, path);
    const info = await stat(abs).catch(() => null);
    if (!info?.isFile()) {
      skipped.push({ path, status: code, reason: "not_file" });
      continue;
    }
    if (info.size > MAX_PATCH_FILE_BYTES) {
      skipped.push({ path, status: code, reason: "too_large" });
      continue;
    }
    const buffer = await readFile(abs).catch(() => null);
    if (!buffer) {
      skipped.push({ path, status: code, reason: "unreadable" });
      continue;
    }
    if (buffer.includes(0)) {
      skipped.push({ path, status: code, reason: "binary" });
      continue;
    }
    const content = buffer.toString("utf8");
    if (!Buffer.from(content, "utf8").equals(buffer)) {
      skipped.push({ path, status: code, reason: "not_utf8" });
      continue;
    }
    operations.push({
      type: "replace_file",
      path,
      content,
      preimage_sha256: null,
      preimage_exists: false,
    });
  }
  if (operations.length) {
    const ok = await readPatchPreimages(worktreePath, baseCommitSha ?? "HEAD", operations);
    if (!ok) return { operations: [], skipped: [...skipped, { path: ".", status: "error", reason: "git_preimage_failed" }] };
  }
  return { operations, skipped };
}

/** Hash each original blob as git streams it. Large preimages can span many
 * chunks, and a missing file has only its response header. */
async function readPatchPreimages(worktree: string, base: string, operations: CodePatchOperation[]) {
  const objects = operations.map(op => `${base}:${op.path}`);
  let index = 0;
  let header = "";
  let remaining = 0;
  let hash: ReturnType<typeof createHash> | null = null;
  const result = await runLocationGit(["cat-file", "--batch=%(objecttype) %(objectsize)"], worktree, 30_000, {
    input: objects.join("\n") + "\n",
    onStdout(chunk) {
      let pos = 0;
      while (pos < chunk.length) {
        if (index >= operations.length) return false;
        if (hash) {
          const size = Math.min(remaining, chunk.length - pos);
          hash.update(chunk.subarray(pos, pos + size));
          pos += size;
          remaining -= size;
          if (pos === chunk.length) break;
          if (chunk[pos++] !== 10 || remaining !== 0) return false;
          operations[index]!.preimage_exists = true;
          operations[index++]!.preimage_sha256 = hash.digest("hex");
          hash = null;
        } else {
          const newline = chunk.indexOf(10, pos);
          // latin1 preserves individual bytes when a UTF-8 path spans chunks.
          header += chunk.toString("latin1", pos, newline < 0 ? chunk.length : newline);
          if (newline < 0) break;
          pos = newline + 1;
          const line = Buffer.from(header, "latin1").toString("utf8");
          header = "";
          if (line === objects[index] + " missing") { index++; continue; }
          const match = /^blob (\d+)$/.exec(line);
          if (!match) return false;
          remaining = Number(match[1]);
          if (!Number.isSafeInteger(remaining)) return false;
          hash = createHash("sha256");
        }
      }
      return true;
    },
  });
  return result.code === 0 && !result.stopped && index === operations.length && !header && !hash;
}

async function applyCodePatchProposal(context: ProposalApplyContext): Promise<ProposalApplyResult> {
  const {proposal,payload,root,folder,folderId}=await prepareCodePatchPlan(context);
  const receipt=codePatchEffectReceipt(proposal.id);
  if(receipt && (receipt.payloadHash!==sha256Json(payload)||receipt.root!==root||receipt.protectedFolder!==folder.protected))throw new HttpError(409,'Code patch effect receipt does not match current proposal/target');
  if(!receipt)throw new HttpError(503,'Code patch requires a durable effect receipt');
  let applied: Array<{ path: string; sha256: string }> = [];
  let proposalPayloadPatch: Record<string, unknown>;
  try {
    applied=receipt.applied;
    const now = new Date().toISOString();
    proposalPayloadPatch = {
      ...payload,
      applied_paths: applied.map((file) => file.path),
      applied_files: applied,
      applied_at: receipt.completedAt,
    };
    const audience = proposalActivityAudience(proposal, context.userId);
    await context.db.query(
      `INSERT INTO activity_records (
         id, space_id, source_run_id, user_id, project_folder_id, activity_type,
         title, content, payload_json, occurred_at, created_at, status, updated_at,
         source_kind, source_trust, visibility, owner_user_id
       ) VALUES (
         $1, $2, $3, $4, $5, 'proposal.code_patch.applied',
         $6, $7, $8::jsonb, $9, $9, 'processed', $9,
         'project_folder_event', 'internal_system', $10, $11
       )`,
      [
        randomUUID(),
        proposal.space_id,
        proposal.created_by_run_id ?? null,
        context.userId,
        proposal.project_folder_id,
        proposal.title ?? "Code patch applied",
        `Applied code patch proposal ${proposal.id}.`,
        JSON.stringify({
          proposal_id: proposal.id,
          updated_paths: applied.map((file) => file.path),
          file_count: applied.length,
        }),
        now,
        audience.visibility,
        audience.ownerUserId,
      ],
    );
    // Persist pre-apply snapshot so the user can roll back after accept
    await new PgSnapshotStore(context.db).create({
      proposalId: proposal.id,
      spaceId: proposal.space_id,
      projectFolderId: folderId,
      files: receipt.before,
      ...await resolveFolderSnapshotRetention(context.db, proposal.space_id, folder),
    });
  } catch (error) {
    throw error;
  }
  return {
    result_type: "code_patch_apply",
    result: {
      updated_paths: applied.map((file) => file.path),
      code_patch_files: applied,
    },
    proposalPayloadPatch,
  };
}

/** DB-only target/policy preparation, shared with the durable bundle worker. */
export async function prepareCodePatchPlan(context:ProposalApplyContext,phase='apply'){
  const proposal = context.proposal;
  if (!proposal.project_folder_id) throw new HttpError(422, "code_patch proposal requires project_folder_id");
  const folder = await new PgProjectFolderRepository(context.db, context.config)
    .getFolder(proposal.space_id, proposal.project_folder_id, true);
  if (!folder) throw new HttpError(404, "Project Folder not found");
  const location = await resolveActiveServerHostLocation(context.db, proposal.space_id, proposal.project_folder_id);
  const root = locationAbsoluteRoot(location, context.config.workspaceRoot);
  const payload = recordValue(proposal.payload_json);
  const patch = recordValue(payload.patch);
  const operations = arrayValue(patch.operations).map(parseOperation);
  if (operations.length === 0) throw new HttpError(422, "code_patch payload requires operations");

  const policy = await enforce(codePatchEffectReceipt(proposal.id)?{...context.config,auditTransaction:context.db}:context.config, await loadActionRegistry(), {
    action: "project_folder.write_patch",
    actor_type: "user",
    actor_id: context.userId,
    space_id: proposal.space_id,
    resource_type: "project_folder",
    resource_id: proposal.project_folder_id,
    resource_space_id: proposal.space_id,
    proposal_id: proposal.id,
    context: {
      proposal_type: "code_patch",
      proposal_apply_allowed: true,
      project_folder_id: proposal.project_folder_id,
      file_count: operations.length,
    },
    metadata_json: {
      proposal_type: "code_patch",
      proposal_id: proposal.id,
      decision_phase:codePatchEffectReceipt(proposal.id)?'bundle_commit':phase,
      ...codePatchDecisionAudit(),
      project_folder_id: proposal.project_folder_id,
      file_count: operations.length,
    },
    force_record: true,
  });
  if (policy.status !== "allow") {
    if(policy.status!=="error")throw new CodePatchDecisionRefusal(403, "project_folder.write_patch denied by policy");
    throw new HttpError(
      policy.status === "error" ? 500 : 403,
      policy.message ?? "project_folder.write_patch denied by policy",
    );
  }

  return {proposal,payload,operations,root,folder,folderId:proposal.project_folder_id};
}

export class CodePatchFileTransaction {
  private readonly preimages: Array<{ path: string; existed: boolean; content: Buffer | null }> = [];

  constructor(
    private readonly root: string,
    private readonly protectedFolder: boolean,
  ) {}

  capturedPreimages(): SnapshotFile[] {
    return this.preimages.map((p) => ({
      path: p.path,
      existed: p.existed,
      content: p.existed && p.content !== null ? p.content.toString("utf8") : null,
    }));
  }

  async apply(operations: CodePatchOperation[]): Promise<Array<{ path: string; sha256: string }>> {
    const updated: Array<{ path: string; sha256: string }> = [];
    for (const operation of operations) {
      const target = this.validateOperation(operation);
      await assertCodePatchTargetInsideRoot(this.root, target, operation.path);
      await withCodePatchTarget(this.root, operation.path, true, async (file) => {
        const existing = await file.read();
        if (operation.preimage_exists && existing === null) {
          throw new HttpError(409, `stale_code_patch: ${operation.path} no longer exists`);
        }
        if (!operation.preimage_exists && existing !== null) {
          throw new HttpError(409, `stale_code_patch: ${operation.path} already exists`);
        }
        if (operation.preimage_exists && sha256(existing ?? Buffer.alloc(0)) !== operation.preimage_sha256) {
          throw new HttpError(409, `stale_code_patch: ${operation.path} preimage mismatch`);
        }
        this.preimages.push({
          path: operation.path,
          existed: existing !== null,
          content: existing,
        });
        await file.write(operation.content);
      });
      updated.push({ path: operation.path, sha256: sha256(Buffer.from(operation.content, "utf8")) });
    }
    return updated;
  }

  /** Read/capture before any content write; caller persists this intent first.
   * Repeated paths retain the existing sequential replace-file semantics. */
  async prepare(operations:CodePatchEffectOperation[]):Promise<SnapshotFile[]>{
    const before:SnapshotFile[]=[],planned=new Map<string,Buffer|null>();
    for(const op of operations){
      const target=this.validateOperation({...op,type:'replace_file'});await assertCodePatchTargetInsideRoot(this.root,target,op.path);
      if(!planned.has(op.path))await withCodePatchTarget(this.root,op.path,true,async file=>{planned.set(op.path,await file.read());});
      const content=planned.get(op.path)!;
      if((content!==null)!==op.preimage_exists || (content!==null && sha256(content)!==op.preimage_sha256))throw new HttpError(409,`stale_code_patch: ${op.path} preimage mismatch`);
      before.push({path:op.path,existed:content!==null,content:content?.toString('base64')??null,encoding:'base64'});
      planned.set(op.path,effectContent(op));
    }
    return before;
  }

  private preparedPaths(operations:CodePatchEffectOperation[],before:SnapshotFile[]){
    const paths=new Map<string,{original:SnapshotFile;steps:CodePatchEffectOperation[]}>();
    for(const [index,op] of operations.entries()){
      const original=before[index];if(!original||original.path!==op.path)throw new HttpError(409,'Invalid code patch intent');
      this.validateOperation({...op,type:'replace_file'});
      const group=paths.get(op.path);if(group)group.steps.push(op);else paths.set(op.path,{original,steps:[op]});
    }
    return paths;
  }

  /** Retry after a lost receipt resumes at a known content boundary. */
  async applyPrepared(operations:CodePatchEffectOperation[],before:SnapshotFile[]){
    for(const [path,group] of this.preparedPaths(operations,before)){
      await assertCodePatchTargetInsideRoot(this.root,this.targetPath(path),path);
      await withCodePatchTarget(this.root,path,true,async file=>{
        const content=await file.read(),original=group.original;
        let stage=content===null&&!original.existed || content!==null&&original.existed&&content.equals(Buffer.from(original.content??'',original.encoding==='base64'?'base64':'utf8'))?0:-1;
        for(const [index,op] of group.steps.entries())if(content===null&&effectContent(op)===null||content!==null&&effectContent(op)!==null&&sha256(content)===sha256(effectContent(op)!))stage=index+1;
        if(stage<0)throw new HttpError(409,`stale_code_patch: ${path} changed during effect`);
        for(const op of group.steps.slice(stage)){const desired=effectContent(op);if(desired===null)await file.remove();else await file.write(desired);}
      });
    }
    return operations.filter(op=>op.type!=='remove_file').map(op=>({path:op.path,sha256:sha256(effectContent(op)!)}));
  }

  /** Compensate only known writes; concurrent unrelated content is retained. */
  async compensatePrepared(operations:CodePatchEffectOperation[],before:SnapshotFile[]){
    for(const [path,group] of [...this.preparedPaths(operations,before)].reverse()){
      await assertCodePatchTargetInsideRoot(this.root,this.targetPath(path),path);
      await withCodePatchTarget(this.root,path,true,async file=>{
        const content=await file.read(),original=group.original;
        if((content===null&&!original.existed)||(content!==null&&original.existed&&content.equals(Buffer.from(original.content??'',original.encoding==='base64'?'base64':'utf8'))))return;
        if(!group.steps.some(op=>content===null&&effectContent(op)===null||content!==null&&effectContent(op)!==null&&sha256(content)===sha256(effectContent(op)!)))throw new HttpError(409,`code_patch_compensation_conflict: ${path}`);
        if(original.existed && original.content!==null)await file.write(Buffer.from(original.content,original.encoding==='base64'?'base64':'utf8'));else await file.remove();
      });
    }
  }

  /**
   * Write a pre-apply snapshot back over the Folder, recording what each file
   * held first so `rollback()` can put the applied content back if a later
   * write or the database commit fails.
   */
  async restore(files: SnapshotFile[]): Promise<string[]> {
    const restored: string[] = [];
    for (const file of files) {
      const target = this.targetPath(file.path);
      await assertCodePatchTargetInsideRoot(this.root, target, file.path);
      await withCodePatchTarget(this.root, file.path, true, async (targetFile) => {
        const existing = await targetFile.read();
        this.preimages.push({ path: file.path, existed: existing !== null, content: existing });
        if (file.existed && file.content !== null) await targetFile.write(Buffer.from(file.content,file.encoding==='base64'?'base64':'utf8'));
        else await targetFile.remove();
      });
      restored.push(file.path);
    }
    return restored;
  }

  async rollback(): Promise<void> {
    for (const preimage of [...this.preimages].reverse()) {
      await withCodePatchTarget(this.root, preimage.path, true, async (file) => {
        if (preimage.existed && preimage.content !== null) {
          await file.read(); // Preserve the existing file's mode and reject a swapped leaf link.
          await file.write(preimage.content);
        }
        else await file.remove();
      });
    }
  }

  private validateOperation(operation: CodePatchOperation): string {
    if (operation.type !== "replace_file") {
      throw new HttpError(422, `Unsupported code_patch operation ${JSON.stringify(operation.type)}`);
    }
    if (isAbsolute(operation.path) || operation.path.split(/[\\/]+/).includes("..")) {
      throw new HttpError(422, `Unsafe code_patch path ${JSON.stringify(operation.path)}`);
    }
    if (operation.preimage_exists && !operation.preimage_sha256) {
      throw new HttpError(422, `preimage_sha256 is required for ${operation.path}`);
    }
    if (!operation.preimage_exists && operation.preimage_sha256 !== null) {
      throw new HttpError(422, `preimage_sha256 must be null for new file ${operation.path}`);
    }
    return this.targetPath(operation.path);
  }

  private targetPath(path: string): string {
    return validatePath({
      path: resolve(this.root, path),
      allowedRoot: this.root,
      mode: "write",
      protectedFolder: this.protectedFolder,
      forTrustedCodePatchApply: true,
    });
  }
}

/** A symbolic link inside the checkout must not carry an approved patch out of it. */
export async function assertCodePatchTargetInsideRoot(root: string, target: string, path: string): Promise<void> {
  try {
    await assertWriteStaysInsideRoot(root, target);
  } catch (error) {
    if (error instanceof FolderWriteError) {
      throw new HttpError(422, `Unsafe code_patch path ${JSON.stringify(path)}: ${error.message}`);
    }
    throw error;
  }
}

export const __codePatchTestHooks = {
  CodePatchFileTransaction,
};

function gitFailureSkipped(reason: string, code: number, stderr: string): SkippedChange {
  const detail = stderr.trim().slice(0, 400);
  return {
    path: ".",
    status: String(code),
    reason: detail ? `${reason}: ${detail}` : reason,
  };
}

async function linkTaskProposal(
  db: Queryable,
  spaceId: string,
  runId: string,
  proposalId: string,
  now: string,
): Promise<void> {
  const task = await db.query<{ task_id: string }>(
    `SELECT task_id FROM task_runs WHERE space_id = $1 AND run_id = $2 LIMIT 1`,
    [spaceId, runId],
  );
  const taskId = task.rows[0]?.task_id;
  if (!taskId) return;
  await db.query(
    `INSERT INTO task_proposals (id, space_id, task_id, proposal_id, role, created_at)
     VALUES ($1, $2, $3, $4, 'code_patch', $5)
     ON CONFLICT (task_id, proposal_id) DO NOTHING`,
    [randomUUID(), spaceId, taskId, proposalId, now],
  );
}

function parseOperation(value: unknown): CodePatchOperation {
  const op = recordValue(value);
  const type = op.type === "replace_file" ? "replace_file" : null;
  const path = typeof op.path === "string" ? op.path : null;
  const content = typeof op.content === "string" ? op.content : null;
  const preimageExists = typeof op.preimage_exists === "boolean" ? op.preimage_exists : null;
  const preimageSha = op.preimage_sha256 === null || typeof op.preimage_sha256 === "string"
    ? op.preimage_sha256
    : undefined;
  if (!type || !path || content === null || preimageExists === null || preimageSha === undefined) {
    throw new HttpError(422, "Invalid code_patch operation");
  }
  return {
    type,
    path,
    content,
    preimage_exists: preimageExists,
    preimage_sha256: preimageSha,
  };
}

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function recordValue(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
