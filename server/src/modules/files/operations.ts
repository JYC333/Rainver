import type { FileReceipt, FileTarget, OperationActor, RegisteredSystemActionDefinition } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { personalReceiptSpace } from "../access/personalSpace.js";
import { isInstanceAdminIn } from "../routeUtils/access.js";
import { dbPool, HttpError, type Queryable } from "../routeUtils/common.js";
import { hidden, markedRefusal } from "../systemActions/operations/errors.js";
import type { OperationRegistration, ResolvedOperation } from "../systemActions/operations/types.js";
import { addFile, authorizeAdd, newestVersion, prepareContent, type AddInput } from "./additions.js";
import {
  assertInConversation, assertNamed, assertPersonsImport, assertWidensNothing, assertWriteLeft, importBy, lockTurnWrites, readsWithin, turnAuthority, type AgentTurns, type FileTurn,
} from "./agents.js";
import { authorizeReceipt, commitUpload, type CommitInput } from "./commit.js";
import { authorizeCopy, beginCopy, type CopyInput } from "./copies.js";
import { authorizeImport, authorizePlacement, beginImport, type ImportInput, type ImportSources } from "./imports.js";
import { assertTargetWritable, beginUpload, cancelUpload, findUpload } from "./ingests.js";
import { findFiles, type AccessLock } from "./locks.js";
import { getFile, listFiles, uploadMatches, type ListInput, type ReadWithin } from "./reads.js";
import { naming } from "./refusals.js";
import { authorizePurge, purgeTrash, type PurgeInput } from "./purge.js";
import { authorizeRemoval, authorizeRestore, removeUse, restoreFile, type RemovalInput } from "./removal.js";
import { assertDraftedFor, proposeShare } from "./shareProposals.js";
import { personStorage, setStorageQuota, storageAccounts } from "./usage.js";
import type { FileActor } from "./useSites.js";

const classifyError = (error: unknown) => error instanceof HttpError ? markedRefusal(error, "files") : undefined;

function person(actor: OperationActor): FileActor {
  if (actor.principal.kind !== "user") throw hidden();
  return { spaceId: actor.space_id, userId: actor.principal.id };
}

const isAgent = (actor: OperationActor): boolean => actor.principal.kind === "agent";

/** The person whose files these are: who asks, or whom the asking Agent acts for (`AgentTurns.admit`). */
const onBehalf = (actor: OperationActor): FileActor => {
  if (!actor.on_behalf_of_user_id) throw hidden();
  return { spaceId: actor.space_id, userId: actor.on_behalf_of_user_id };
};

const within = (turn: FileTurn | null): ReadWithin | undefined => turn ? readsWithin(turn) : undefined;

async function adminOnly(db: Queryable, config: ServerConfig, actor: OperationActor): Promise<void> {
  if (!await isInstanceAdminIn(db, config, person(actor).userId)) throw hidden();
}

const scope = (actor: OperationActor, resourceId: string, targets: unknown): ResolvedOperation => ({
  authority: isAgent(actor) ? turnAuthority(actor) : `file-upload:${actor.space_id}:${actor.principal.id}:${resourceId}`,
  targets, resourceType: "file_upload", resourceId,
});

const fileScope = (actor: OperationActor, resourceId: string, targets: unknown): ResolvedOperation => ({
  authority: isAgent(actor) ? turnAuthority(actor) : `file:${actor.space_id}:${actor.principal.id}:${resourceId}`,
  targets, resourceType: "file", resourceId,
});

/**
 * `lockAccess` is `lockSourceRetrievalRelease`; it, the import sources and `turns` come from the composition root: the modules
 * that own them use files, not the reverse.
 */
export function fileRegistrations(
  definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>,
  config: ServerConfig,
  lockAccess: AccessLock,
  importSources: ImportSources,
  turns: AgentTurns,
): OperationRegistration[] {
  /** Null for a person; for an Agent its turn, or a refusal. */
  const turnOf = (db: Queryable, actor: OperationActor) => isAgent(actor) ? turns.admit(db, actor) : Promise.resolve(null);
  /** A turn that may write. What the conversation has read comes before anything the call names, and is asked again with the Run held. */
  const writing = async (db: Queryable, actor: OperationActor): Promise<FileTurn | null> => {
    const turn = await turnOf(db, actor);
    if (turn) await turns.assertCleanContext(db, actor, false);
    return turn;
  };
  /**
   * The turn of a write that is made now, not of a receipt that is shown again. What the Run has read by now, held until the
   * commit, comes before whether the turn has a write left. The Run comes after the person, whom the core has pinned.
   */
  const making = async (db: Queryable, actor: OperationActor): Promise<FileTurn | null> => {
    const turn = await turnOf(db, actor);
    if (turn) {
      await turns.assertCleanContext(db, actor, true);
      await assertWriteLeft(db, actor, turn);
    }
    return turn;
  };
  /** The last step of a command: what an Agent wrote is committed only under the Space's setting as it is then. */
  const confirming = async <T>(db: Queryable, actor: OperationActor, work: Promise<T>): Promise<T> => {
    const done = await naming(work);
    if (isAgent(actor)) await turns.confirm(db, actor);
    return done;
  };
  const lockBeforeActor: OperationRegistration["lockBeforeActor"] = (db, _raw, actor) => lockTurnWrites(db, actor);
  const releaseGate = (operation: string, ids: (data: unknown) => string[]): OperationRegistration["releaseGate"] => async (audit, { data, actor }) => {
    if (isAgent(actor)) await turns.release(audit, actor, operation, ids(data));
  };
  /** A receipt shown again leaves for the model too. The write itself had the setting held until it committed (`confirm`). */
  const replayGate = (operation: string): OperationRegistration["releaseGate"] => async (audit, { actor, replayed }) => {
    if (replayed && isAgent(actor)) await turns.release(audit, actor, operation, [], "the answer of this earlier call is not shown again");
  };
  return [
    {
      definition: definitions.get("file.upload.begin")!,
      classifyError,
      async resolve(_db, _raw, actor) {
        return scope(actor, "new", {});
      },
      async authorize(db, raw, actor) {
        await assertTargetWritable(db, person(actor), (raw as { target: FileTarget }).target);
      },
      async execute(db, raw, actor) {
        const input = raw as { file_name: string; byte_size: number; target: FileTarget };
        return naming(beginUpload(db, config, person(actor), { fileName: input.file_name, byteSize: input.byte_size, target: input.target }));
      },
    },
    {
      definition: definitions.get("file.upload.commit")!,
      classifyError,
      // Its Projects are locked before the person, as everywhere (`lockForWrite`).
      domainAuthorizationFirst: true,
      async resolve(_db, raw, actor) {
        const { upload_id } = raw as CommitInput;
        return scope(actor, upload_id, { upload_id });
      },
      async authorize(db, raw, actor) {
        await naming(authorizePlacement(db, person(actor), raw as CommitInput, lockAccess, importSources));
      },
      async authorizeResult(db, raw, actor) {
        await authorizeReceipt(db, person(actor), raw as FileReceipt);
      },
      async execute(db, raw, actor) {
        return naming(commitUpload(db, person(actor), raw as CommitInput));
      },
    },
    {
      definition: definitions.get("file.upload.cancel")!,
      classifyError,
      async resolve(_db, raw, actor) {
        const { upload_id } = raw as { upload_id: string };
        return scope(actor, upload_id, { upload_id });
      },
      async authorize(db, raw, actor) {
        if (!await findUpload(db, person(actor), (raw as { upload_id: string }).upload_id)) throw hidden();
      },
      async execute(db, raw, actor) {
        return cancelUpload(db, person(actor), (raw as { upload_id: string }).upload_id);
      },
    },
    {
      definition: definitions.get("file.upload.matches")!,
      readKind: "metadata",
      classifyError,
      async resolve(_db, _raw, actor) {
        return scope(actor, "matches", {});
      },
      async authorize(db, raw, actor) {
        await assertTargetWritable(db, person(actor), (raw as { target: FileTarget }).target);
      },
      async execute(db, raw, actor) {
        return uploadMatches(db, person(actor), raw as { upload_ids: string[]; target: FileTarget });
      },
    },
    {
      definition: definitions.get("file.import")!,
      classifyError,
      // A receipt is shown again without asking what a new import would be asked.
      domainAuthorizationFirst: true,
      async resolve(_db, raw, actor) {
        const { from } = raw as ImportInput;
        return scope(actor, "import", "artifact_id" in from ? { artifact_id: from.artifact_id } : {});
      },
      lockBeforeActor,
      async authorize(db, raw, actor) {
        const input = raw as ImportInput, turn = await writing(db, actor);
        if (turn) await assertPersonsImport(db, actor, turn, input, turns);
        await naming(authorizeImport(db, onBehalf(actor), input, importSources, turn ? importBy(turn) : undefined));
      },
      async authorizeResult(db, raw, actor) {
        await turnOf(db, actor);
        if (!await findUpload(db, onBehalf(actor), (raw as { upload_id: string }).upload_id)) throw hidden();
      },
      async execute(db, raw, actor) {
        const turn = await making(db, actor);
        return confirming(db, actor, beginImport(db, config, onBehalf(actor), raw as ImportInput, importSources, turn ? importBy(turn) : undefined));
      },
      releaseGate: replayGate("file.import"),
    },
    {
      definition: definitions.get("file.list")!,
      readKind: "metadata",
      classifyError,
      async resolve(_db, raw, actor) {
        const { scope: of } = raw as ListInput;
        return fileScope(actor, of === "mine" ? "mine" : of.project_id, {});
      },
      // The list itself asks for each file; a Project the person cannot read is not found.
      async authorize(db, raw, actor) {
        const { scope: of } = raw as ListInput, turn = await turnOf(db, actor);
        if (turn) assertInConversation(turn, of === "mine" ? null : of.project_id);
      },
      async execute(db, raw, actor) {
        return listFiles(db, config, onBehalf(actor), raw as ListInput, within(await turnOf(db, actor)));
      },
      releaseGate: releaseGate("file.list", (data) => (data as { files: { file_id: string }[] }).files.map((file) => file.file_id)),
    },
    {
      definition: definitions.get("file.get")!,
      readKind: "metadata",
      classifyError,
      async resolve(_db, raw, actor) {
        return fileScope(actor, (raw as { file_id: string }).file_id, {});
      },
      async authorize(db, _raw, actor) {
        await turnOf(db, actor);
      },
      async execute(db, raw, actor) {
        return getFile(db, onBehalf(actor), (raw as { file_id: string }).file_id, within(await turnOf(db, actor)));
      },
      releaseGate: releaseGate("file.get", (data) => [(data as { file_id: string }).file_id]),
    },
    {
      definition: definitions.get("file.add")!,
      classifyError,
      domainAuthorizationFirst: true,
      async resolve(_db, raw, actor) {
        const { file_id } = raw as AddInput;
        return fileScope(actor, file_id, { file_id });
      },
      lockBeforeActor,
      async authorize(db, raw, actor) {
        const input = raw as AddInput, by = onBehalf(actor), turn = await writing(db, actor);
        if (turn) assertInConversation(turn, input.target.project_id);
        await naming(authorizeAdd(db, by, input, lockAccess));
        if (!turn) return;
        // The Run comes after the Project and the file, as the core pins it.
        await turns.assertCleanContext(db, actor, true);
        const [file] = await findFiles(db, by.spaceId, { versions: [await newestVersion(db, by.spaceId, input.file_id)] });
        await naming(assertWidensNothing(db, turn, await assertNamed(db, turn, file), input.target));
      },
      async authorizeResult(db, raw, actor) {
        await turnOf(db, actor);
        await authorizeReceipt(db, onBehalf(actor), raw as FileReceipt);
      },
      async execute(db, raw, actor, invocation) {
        await making(db, actor);
        return confirming(db, actor, addFile(db, config, onBehalf(actor), raw as AddInput, invocation?.mayPrepare === true));
      },
      async prepare(raw, actor) {
        await naming(prepareContent(config, actor.space_id, (raw as AddInput).file_id));
      },
      releaseGate: replayGate("file.add"),
    },
    {
      definition: definitions.get("file.share.propose")!,
      classifyError,
      domainAuthorizationFirst: true,
      async resolve(_db, raw, actor) {
        const { file_id, project_id } = raw as { file_id: string; project_id: string };
        return fileScope(actor, file_id, { file_id, project_id });
      },
      lockBeforeActor,
      async authorize(db, _raw, actor) {
        if (!await writing(db, actor)) throw hidden();
      },
      async authorizeResult(db, raw, actor) {
        await assertDraftedFor(db, await turns.admit(db, actor), (raw as { proposal_id: string }).proposal_id);
      },
      async execute(db, raw, actor, invocation) {
        const turn = await making(db, actor);
        if (!turn) throw hidden();
        return confirming(db, actor, proposeShare(db, actor, turn, raw as { file_id: string; project_id: string }, {
          key: invocation?.idempotencyKey ?? null, mayPrepare: invocation?.mayPrepare === true,
        }));
      },
      async prepare(raw, actor) {
        await naming(prepareContent(config, actor.space_id, (raw as { file_id: string }).file_id));
      },
      releaseGate: replayGate("file.share.propose"),
    },
    {
      definition: definitions.get("file.copy_to_space")!,
      classifyError,
      admission: { kind: "person" },
      domainAuthorizationFirst: true,
      async resolve(_db, raw, actor) {
        const { file_id, target_space_id } = raw as CopyInput;
        return { authority: `file-copy:${actor.principal.id}:${file_id}`, targets: { file_id, target_space_id }, resourceType: "file", resourceId: file_id };
      },
      async authorize(db, raw, actor) {
        await authorizeCopy(db, person(actor).userId, raw as CopyInput);
      },
      async authorizeResult(db, raw, actor) {
        const { upload_id, target_space_id } = raw as { upload_id: string; target_space_id: string };
        if (!await findUpload(db, { spaceId: target_space_id, userId: person(actor).userId }, upload_id)) throw hidden();
      },
      async execute(db, raw, actor, invocation) {
        return naming(beginCopy(db, config, person(actor).userId, raw as CopyInput, invocation?.mayPrepare === true));
      },
      async prepare(raw, actor) {
        const { userId } = person(actor);
        await naming(prepareContent(config, await personalReceiptSpace(dbPool(config), userId), (raw as CopyInput).file_id));
      },
    },
    {
      definition: definitions.get("file.use.remove")!,
      classifyError,
      domainAuthorizationFirst: true,
      async resolve(_db, raw, actor) {
        const input = raw as RemovalInput;
        return "use" in input ? fileScope(actor, `${input.use.kind}:${input.use.id}`, { use: input.use }) : fileScope(actor, input.file_id, input);
      },
      async authorize(db, raw, actor) {
        await naming(authorizeRemoval(db, person(actor), raw as RemovalInput, lockAccess));
      },
      async execute(db, raw, actor) {
        return removeUse(db, person(actor), raw as RemovalInput);
      },
    },
    {
      definition: definitions.get("file.restore")!,
      classifyError,
      domainAuthorizationFirst: true,
      async resolve(_db, raw, actor) {
        const { file_id } = raw as { file_id: string };
        return fileScope(actor, file_id, { file_id });
      },
      async authorize(db, raw, actor) {
        await naming(authorizeRestore(db, person(actor), (raw as { file_id: string }).file_id, lockAccess));
      },
      async execute(db, raw, actor) {
        return restoreFile(db, person(actor), (raw as { file_id: string }).file_id);
      },
    },
    {
      definition: definitions.get("file.purge")!,
      classifyError,
      domainAuthorizationFirst: true,
      async resolve(_db, raw, actor) {
        const input = raw as PurgeInput;
        return fileScope(actor, "file_id" in input ? input.file_id : "recycle-bin", input);
      },
      async authorize(db, raw, actor) {
        await naming(authorizePurge(db, person(actor), raw as PurgeInput, lockAccess));
      },
      async execute(db, raw, actor) {
        return purgeTrash(db, person(actor), raw as PurgeInput);
      },
    },
    {
      // The person's own, across Spaces: it ignores the browsed one (`usage.ts`).
      definition: definitions.get("file.storage.usage")!,
      readKind: "metadata",
      classifyError,
      async resolve(_db, _raw, actor) {
        return { authority: `file-storage:${actor.principal.id}`, targets: {}, resourceType: "file_storage_account", resourceId: actor.principal.id };
      },
      async authorize(_db, _raw, actor) {
        person(actor);
      },
      async execute(db, raw, actor) {
        return personStorage(db, config, person(actor).userId, raw as { view: "files" | "recycle_bin"; cursor?: string });
      },
    },
    {
      definition: definitions.get("file.storage.accounts")!,
      readKind: "metadata",
      classifyError,
      async resolve() {
        return { authority: "instance:file_storage", targets: {}, resourceType: "file_storage_account", resourceId: null };
      },
      authorize: (db, _raw, actor) => adminOnly(db, config, actor),
      async execute(db, raw) {
        return storageAccounts(db, config, raw as { q?: string; cursor?: string });
      },
    },
    {
      definition: definitions.get("file.storage.quota.set")!,
      classifyError,
      async resolve(_db, raw) {
        const { user_id } = raw as { user_id: string };
        return { authority: `instance:file_storage:${user_id}`, targets: { user_id }, resourceType: "file_storage_account", resourceId: user_id };
      },
      authorize: (db, _raw, actor) => adminOnly(db, config, actor),
      authorizeResult: (db, _raw, actor) => adminOnly(db, config, actor),
      async execute(db, raw, actor) {
        return setStorageQuota(db, config, person(actor).userId, raw as { user_id: string; quota_bytes: number | null });
      },
    },
  ];
}
