import type { FileTarget, OperationActor } from "@rainver/protocol";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { OperationUnkeptRefusal } from "../systemActions/operations/errors.js";
import { countSucceededRequests } from "../systemActions/operations/repository.js";
import { lockTurnFanOutForTransaction } from "../access/turnFanOut.js";
import type { ImportInput, ImportPlace } from "./imports.js";
import type { FileInUse } from "./locks.js";
import { mayManage, notYours, showsToProject, useNotFound, usesReadAlone } from "./placement.js";
import { getFile, isSharedWith, type ReadWithin } from "./reads.js";
import type { FileActor } from "./useSites.js";

/*
 * What an Agent may do with files. It acts as the person who instructs it, in
 * their own direct turn and only where that conversation is: on the person's
 * own Reading in their personal Assistant, on a Project's files in a
 * conversation of the Project. It shows nobody a file for the first time, not
 * even who joins the Project later: that takes the person's own decision, on the
 * card of `file.share.propose` or in the app.
 */

/** The conversation an Agent's turn is in, as far as files go. */
export interface FileTurn {
  actor: FileActor;
  /** The Project whose files the turn reaches; null for the person's own Reading. */
  projectId: string | null;
  /** Whether nobody else reads the conversation, now or later. Otherwise it may name only what is shared and every reader of the Project can open. */
  alone: boolean;
}

/** Runs, conversations and Source items belong to modules that use files, so the composition root passes this in. */
export interface AgentTurns {
  /** The turn, or a refusal: another conversation, nobody's own direct turn, or a Space whose content may not reach a model. */
  admit(db: Queryable, actor: OperationActor): Promise<FileTurn>;
  /** Refuses a write once the Run has read sensitive or other people's restricted material. `hold` keeps the Run as it is until the write commits. */
  assertCleanContext(db: Queryable, actor: OperationActor, hold: boolean): Promise<void>;
  /** Whether the person wrote exactly this link, or this text, in the message the turn answers. */
  wrote(db: Queryable, actor: OperationActor, what: { link: string } | { text: string }): Promise<boolean>;
  /** Who may see what lies at an address, because it is that of a Source item in the turn's place (`addressOfReadableItem`). */
  addressReaders(db: Queryable, turn: FileTurn, address: string): Promise<"person" | "project" | null>;
  /**
   * The last step of a write, before it commits: the Space's setting as it is now, which then holds until the commit.
   * Refuses for a moment while somebody is changing it; it never waits, so it adds nothing to the order of the locks.
   */
  confirm(tx: Queryable, actor: OperationActor): Promise<void>;
  /** Before an answer leaves for the model: asks for the Space's setting again, under lock, and records the files it names. `what` tells what a refusal kept back. */
  release(audit: Queryable, actor: OperationActor, operation: string, fileIds: readonly string[], what?: string): Promise<void>;
}

/** Files that one turn may add to a Project, or ask to share with it (ADR 0017). */
export const FILE_WRITES_PER_TURN = 5;
const WRITES = ["file.import", "file.add", "file.share.propose"];

const refuse = (status: 409 | 422, code: string, message: string) => new HttpError(status, message, { code });

/** The receipts of one turn's writes lie together, so that they can be counted. */
export const turnAuthority = (actor: OperationActor): string => `agent-files:${actor.run_id}`;

/** Held from before any other lock of a write until it ends, so that two writes of one turn never both find room for the last. */
export const lockTurnWrites = (tx: Queryable, actor: OperationActor): Promise<void> => lockTurnFanOutForTransaction(tx, actor.run_id!);

export async function assertWriteLeft(tx: Queryable, actor: OperationActor, turn: FileTurn): Promise<void> {
  if (turn.projectId === null || await countSucceededRequests(tx, actor, turnAuthority(actor), WRITES) < FILE_WRITES_PER_TURN) return;
  throw new OperationUnkeptRefusal(429, "files",
    `One turn adds at most ${FILE_WRITES_PER_TURN} files to a Project. Continue in the next turn, or tell the person what is left.`, "file_turn_limit");
}

/** Refuses any place but that of the conversation. */
export function assertInConversation(turn: FileTurn, projectId: string | null): void {
  if (projectId === turn.projectId) return;
  throw refuse(409, "file_conversation", turn.projectId === null
    ? "Here only the person's own Reading is reached. A Project's files are reached in a conversation of that Project."
    : "Here only the files of this conversation's Project are reached. The person's own Reading is reached in their personal Assistant conversation.");
}

/** What an import that the turn asks for is held to, now and when its job places the file. */
export const importBy = (turn: FileTurn): NonNullable<ImportPlace["agent"]> => ({ project_id: turn.projectId, alone: turn.alone });

/** What reads leave out for a turn. */
export const readsWithin = (turn: FileTurn): ReadWithin => ({ projectId: turn.projectId, shared: !turn.alone });

/** The file, or a refusal as unknown when `file.get` does not name it in this turn. */
export async function assertNamed(db: Queryable, turn: FileTurn, file: FileInUse | undefined): Promise<FileInUse> {
  if (!file) throw useNotFound();
  await getFile(db, turn.actor, file.id, readsWithin(turn));
  return file;
}

/** Refuses a file that `file.get` does not name in this turn, as unknown. For what other modules keep of a file. */
export async function assertFileInTurn(db: Queryable, turn: FileTurn, fileId: string): Promise<void> {
  await getFile(db, turn.actor, fileId, readsWithin(turn));
}

const needsConfirmation = () => refuse(409, "file_share_needs_confirmation",
  "People who read the Project, now or later, would see this for the first time, which only the person decides. Nothing was changed.");

/** Refuses an addition that shares a file which is not shared with the Project yet. Whether the person may add it at all is still to be asked. */
export async function assertWidensNothing(tx: Queryable, turn: FileTurn, file: FileInUse, target: FileTarget): Promise<void> {
  if (!showsToProject(target) || await isSharedWith(tx, turn.actor, file, target.project_id!)) return;
  const readable = await usesReadAlone(tx, turn.actor, file);
  if (!readable.length) throw useNotFound();
  for (const ref of readable) if (await mayManage(tx, turn.actor, ref)) throw needsConfirmation();
  throw notYours();
}

/** An Agent fetches only what the person pointed at, and names it only as they did. */
export async function assertPersonsImport(db: Queryable, actor: OperationActor, turn: FileTurn, input: ImportInput, turns: AgentTurns): Promise<void> {
  assertInConversation(turn, input.target.project_id);
  if (input.title && !await turns.wrote(db, actor, { text: input.title })) {
    throw refuse(422, "file_title_not_given", "Pass a title only when the person wrote it in their current message; otherwise leave it out.");
  }
  if (!("url" in input.from) || await turns.wrote(db, actor, { link: input.from.url })) return;
  const readers = await turns.addressReaders(db, turn, input.from.url);
  if (!readers || readers === "person" && !turn.alone) {
    throw refuse(422, "file_address_not_given", "Only an address the person wrote in their current message, or that of a Source item they can read here, can be fetched.");
  }
  if (readers === "person" && showsToProject(input.target)) throw needsConfirmation();
}
