import {
  FILE_SHARE_PROPOSAL, FileShareProposalPayloadSchema, type FileShareProposalPayload, type FileTarget, type OperationActor,
} from "@rainver/protocol";
import type { ProposalApplierRegistry, ProposalApplyContext, ProposalApplyResult } from "../proposals/applierRegistry.js";
import { insertProposalRow } from "../proposals/reviewPackets.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { hidden, OperationRefusal } from "../systemActions/operations/errors.js";
import { addFile, authorizeAdd, newestVersion, storedContent } from "./additions.js";
import { assertInConversation, type FileTurn } from "./agents.js";
import { assertTargetWritable } from "./ingests.js";
import { findFiles, type AccessLock, type FileInUse } from "./locks.js";
import { assertTypeAllowed, mayManage, notYours, useNotFound, usesReadAlone } from "./placement.js";
import { describeUses, isSharedWith } from "./reads.js";
import { FileOperationError, naming, refusalName } from "./refusals.js";
import type { FileActor } from "./useSites.js";

/*
 * An Agent asks the person who instructs it to share one of their files with
 * the conversation's Project. The Proposal is that person's alone, as every
 * owner-only type (`OWNER_ONLY_PROPOSAL_TYPES`): they decide it directly on the
 * card, and accepting adds the file as `file.add` does for them.
 */

const EXPIRES_MS = 7 * 86_400_000;
const sharedWith = (projectId: string): FileTarget & { project_id: string } => ({ kind: "reading", project_id: projectId, visibility: "space_shared" });

/** Refuses unless this person, alone, reads the newest version in full and manages a place that shows it. */
async function assertMayShare(db: Queryable, actor: FileActor, file: FileInUse): Promise<void> {
  const readable = await usesReadAlone(db, actor, file);
  if (!readable.length) throw useNotFound();
  for (const ref of readable) if (await mayManage(db, actor, ref)) return;
  throw notYours();
}

export async function proposeShare(
  tx: Queryable, actor: OperationActor, turn: FileTurn, input: { file_id: string; project_id: string }, invocation: { key: string | null; mayPrepare: boolean },
): Promise<{ proposal_id: string; state: "pending"; explanation: string }> {
  // Before anything about the file: the answer, and the card, name it.
  if (!turn.alone) {
    throw new HttpError(409, "A card that names a private file is drafted only in a conversation that nobody else reads. Tell the person to share it in the app, or to ask in a private conversation of the Project.",
      { code: "file_share_private_conversation" });
  }
  assertInConversation(turn, input.project_id);
  const person = turn.actor, versionId = await newestVersion(tx, person.spaceId, input.file_id);
  const [file] = await findFiles(tx, person.spaceId, { versions: [versionId] });
  if (!file || file.projectId !== turn.projectId) throw useNotFound();
  await assertMayShare(tx, person, file);
  await assertTargetWritable(tx, person, sharedWith(input.project_id));
  if (await isSharedWith(tx, person, file, input.project_id)) {
    throw new HttpError(409, "This file is shared with the Project already; file.add puts it in the Project's Reading.", { code: "file_share_not_needed" });
  }
  // Content that cannot go there, or is gone, gets no card.
  const stored = await storedContent(tx, versionId, invocation.mayPrepare);
  assertTypeAllowed(stored.mediaType);
  const [shown] = (await describeUses(tx, { ...person, includeOversight: false }, [file])).get(file.id)!;
  if (!shown) throw useNotFound();
  const project = (await tx.query<{ name: string }>("SELECT name FROM projects WHERE id = $1 AND space_id = $2", [input.project_id, person.spaceId])).rows[0]!;
  const payload: FileShareProposalPayload = {
    proposal_type: FILE_SHARE_PROPOSAL, action_id: "file.share.propose", file_id: file.id, version_id: versionId, project_id: input.project_id,
    project_name: project.name.slice(0, 300), title: shown.title.slice(0, 2000), file_name: stored.fileName.slice(0, 1024),
  };
  const proposal = await insertProposalRow(tx, {
    spaceId: person.spaceId, proposalType: FILE_SHARE_PROPOSAL, title: `Share a file with ${payload.project_name}`.slice(0, 500),
    summary: "Accepting adds one of your files to the Project's Reading, where everybody who reads the Project can open it. Versions you add to it later can appear there too.",
    rationale: "Drafted from the person's own request in a conversation of the Project that only they read; only they see and decide it.",
    payload, createdByUserId: null, createdByAgentId: actor.agent_id, createdByRunId: actor.run_id, ownerUserId: person.userId,
    visibility: "private", riskLevel: "medium", projectId: null, actionIdempotencyKey: invocation.key, expiresAt: new Date(Date.now() + EXPIRES_MS).toISOString(),
  });
  return {
    proposal_id: proposal.id, state: "pending",
    explanation: "Nothing is shared yet. Under your reply only the person sees a card that names the file; it is shared once they accept it there. Tell them to look at it; do not say it is done.",
  };
}

/** A receipt of a draft is shown again only while it is this person's. */
export async function assertDraftedFor(db: Queryable, turn: FileTurn, proposalId: string): Promise<void> {
  const own = (await db.query("SELECT 1 FROM proposals WHERE id = $1 AND space_id = $2 AND proposal_type = $3 AND owner_user_id = $4",
    [proposalId, turn.actor.spaceId, FILE_SHARE_PROPOSAL, turn.actor.userId])).rows.length;
  if (!own || !turn.alone) throw hidden();
}

/** What stands in the way of an accepted card, named for its owner. Nothing was shared and the card stays as it was. */
function refusal(error: unknown): unknown {
  if (!(error instanceof HttpError)) return error;
  if ([403, 404].includes(error.statusCode)) {
    return new OperationRefusal(409, "files", "You can no longer share this file with the Project, so nothing was shared.", { code: "file_share_right_lost" });
  }
  const code = refusalName(error);
  // Something moved while the locks were taken: accepting again may well work, so the answer says so and is not kept.
  if (code === "operation_conflict") return new FileOperationError(error);
  // What passes, such as a full disk, keeps its status (`naming`); anything else stands until the person changes something.
  return code && error.statusCode < 500 ? new OperationRefusal(409, "files", error.message, { code }) : error;
}

async function share({ db, config, proposal, userId, ownerCardDecision }: ProposalApplyContext, lockAccess: AccessLock): Promise<ProposalApplyResult> {
  const payload = FileShareProposalPayloadSchema.parse(proposal.payload_json);
  if (!ownerCardDecision || proposal.owner_user_id !== userId || proposal.visibility !== "private") throw hidden();
  const actor = { spaceId: proposal.space_id, userId }, target = sharedWith(payload.project_id), input = { file_id: payload.file_id, target };
  try {
    await authorizeAdd(db, actor, input, lockAccess);
    const versionId = await newestVersion(db, actor.spaceId, payload.file_id), [file] = await findFiles(db, actor.spaceId, { versions: [versionId] });
    if (!file || file.projectId !== payload.project_id) throw useNotFound();
    await assertMayShare(db, actor, file);
    if (versionId !== payload.version_id) {
      return { result_type: "file_share", finalStatus: "superseded", result: { applied: false, reason: "newer_version", project_id: payload.project_id } };
    }
    const receipt = await addFile(db, config, actor, input, false);
    return { result_type: "file_share", result: { applied: true, project_id: payload.project_id, file_id: receipt.file_id, open_path: receipt.open_path } };
  } catch (error) {
    throw refusal(error);
  }
}

/** `lockAccess` is `lockSourceRetrievalRelease`, passed in by whoever composes the appliers. */
export function registerFileShareApplier(registry: ProposalApplierRegistry, lockAccess: AccessLock): void {
  registry.register(FILE_SHARE_PROPOSAL, (context) => naming(share(context, lockAccess)));
}
