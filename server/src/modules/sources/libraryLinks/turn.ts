/**
 * Whose turn a library link tool answers, decided from the stored Run alone.
 *
 * Only the signed-in person's Web personal Assistant (`isPersonalAssistantWebRun`: their private, Project-less
 * Assistant conversation in their personal Assistant Space, not a WeChat reply) in that person's own `manual` turn,
 * with no delegated, scheduled or continuation ancestor. A Room, a Project or direct Agent conversation, a
 * delegated, scheduled or system Run and a WeChat reply get nothing, so neither another participant nor page text
 * reaches these tools. A write additionally needs a direct instruction (`assertDirectInstructionActor`) whose
 * current input is that person's own `user` message, whose text is returned so the save admits only a link the
 * person wrote there.
 */
import type { OperationActor } from "@rainver/protocol";
import { isPersonalAssistantWebRun } from "../../agents/personalAssistant.js";
import type { Queryable } from "../../routeUtils/common.js";
import type { RunRecord } from "../../runs/repository.js";
import { currentRuntimeContextInputRef } from "../../runs/orchestrationService.js";
import { loadAuthorizedCurrentContextMessage } from "../../runtimeContext/productionAcquisition.js";
import { assertDirectInstructionActor } from "../../systemActions/operations/actor.js";
import { hidden } from "../../systemActions/operations/errors.js";

export interface LibraryLinkTurn { person: string; message: string }

/** The person whose own personal Assistant turn this Run is, or null for any other Run. */
export async function libraryLinkReader(db: Queryable, run: RunRecord): Promise<string | null> {
  if (run.trigger_origin !== "manual" || run.delegation_id || run.instructed_by_agent_id) return null;
  if (!await isPersonalAssistantWebRun(db, run)) return null;
  const person = run.instructed_by_user_id!;
  const checks = (await db.query<{ member: boolean; inherited: boolean }>(`WITH RECURSIVE lineage AS (
      SELECT id,parent_run_id,trigger_origin,delegation_id,instructed_by_agent_id,0 AS depth FROM runs WHERE space_id=$1 AND id=$2
      UNION ALL
      SELECT p.id,p.parent_run_id,p.trigger_origin,p.delegation_id,p.instructed_by_agent_id,l.depth+1
        FROM runs p JOIN lineage l ON p.id=l.parent_run_id WHERE p.space_id=$1 AND l.depth<32
    ) SELECT EXISTS(SELECT 1 FROM space_memberships WHERE space_id=$1 AND user_id=$3 AND status='active') AS member,
        EXISTS(SELECT 1 FROM lineage WHERE trigger_origin<>'manual' OR delegation_id IS NOT NULL OR instructed_by_agent_id IS NOT NULL) AS inherited`,
  [run.space_id, run.id, person])).rows[0];
  return checks?.member && !checks.inherited ? person : null;
}

/** The write's admission: the personal Assistant's direct instruction whose current message is the person's own. */
export async function assertLibraryLinkWriter(db: Queryable, actor: OperationActor): Promise<LibraryLinkTurn> {
  if (actor.principal.kind !== "agent" || !actor.run_id || !actor.on_behalf_of_user_id) throw hidden();
  await assertDirectInstructionActor(db, actor);
  const run = (await db.query<RunRecord>("SELECT * FROM runs WHERE id=$1 AND space_id=$2", [actor.run_id, actor.space_id])).rows[0];
  if (!run?.session_id || await libraryLinkReader(db, run) !== actor.on_behalf_of_user_id) throw hidden();
  const current = currentRuntimeContextInputRef(run);
  if (current?.type !== "message") throw hidden();
  const message = await loadAuthorizedCurrentContextMessage(db, {
    spaceId: actor.space_id, userId: actor.on_behalf_of_user_id, sessionId: run.session_id, runId: run.id, messageId: current.id,
  });
  if (message?.role !== "user") throw hidden();
  return { person: actor.on_behalf_of_user_id, message: message.content };
}

/**
 * A written link: an http(s) address up to whitespace (the ideographic space too), a quote or angle bracket, or
 * full-width / CJK punctuation, so "保存https://example.org/a，跟项目有关" yields `https://example.org/a` and nothing after
 * the comma. Such characters are never part of an address as typed (a real one would be percent-encoded).
 */
const LINKS = /https?:\/\/[^\s<>"'`‘-‟…　-〿！-／：-＠［-｀｛-･]+/gi;
const SENTENCE_END = ".,;:!?";
const CLOSERS: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{", ">": "<" };
const count = (text: string, char: string) => text.split(char).length - 1;

/**
 * The one link a written match stands for: sentence punctuation after it dropped, and a closing bracket only while it
 * has no opening partner inside the link, so `(see https://x.test/wiki/A_(b))` is `https://x.test/wiki/A_(b)`.
 */
function writtenLink(match: string): string {
  let link = match;
  for (;;) {
    const last = link.at(-1) ?? "";
    if (last && SENTENCE_END.includes(last)) link = link.slice(0, -1);
    else if (CLOSERS[last] && count(link, last) > count(link, CLOSERS[last]!)) link = link.slice(0, -1);
    else return link;
  }
}

/** The address as the URL parser writes it, query and fragment kept: only spelling (case of the host, a bare `/`) differs. */
function href(value: string): string | null {
  try { return new URL(value).href; } catch { return null; }
}

/**
 * Whether the person's message contains exactly this link: the same written link, or the same address spelled
 * differently. A shortened link (a path, query or fragment dropped) or another target is never the person's link.
 */
export function messageHasLink(message: string, url: string): boolean {
  const given = url.trim(), wanted = href(given);
  for (const match of message.matchAll(LINKS)) {
    const candidate = writtenLink(match[0]);
    if (candidate === given || (wanted !== null && href(candidate) === wanted)) return true;
  }
  return false;
}

/** Whether the person wrote this title in their message (case- and spacing-insensitive). */
export function messageHasText(message: string, text: string): boolean {
  const fold = (value: string) => value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  const wanted = fold(text);
  return wanted.length > 0 && fold(message).includes(wanted);
}
