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

const WORD = /[\p{L}\p{M}\p{N}]/u;
/** Scripts that put no space between words: where a word ends there is not to be seen. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
/** Those of them that write single sounds, so that a word takes about twice as many letters. */
const SOUNDS = /[\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
/** Opening marks and what closes them, after NFKC. */
const QUOTES: Readonly<Record<string, string>> = { '"': '"', "'": "'", "`": "`", "“": "”", "‘": "’", "«": "»", "「": "」", "『": "』", "《": "》", "〈": "〉", "【": "】" };
/** Shorter texts occur in most messages by chance, so they count only where the person quoted them. */
const TITLE_WORD_CHARACTERS = 3;
/**
 * The same where an end of the text lies inside unspaced writing. A Chinese or Japanese word mostly has two characters, so
 * any three are a word with a piece of its neighbour. Four are two words, the shortest that people give as a title without quotes.
 */
const TITLE_RUN_CHARACTERS = 4;
/** What a link may be written with: the characters that the URL standard lets stand in one, and `%`, `#` and brackets, which have a meaning there. */
const IN_LINK = /[\w!#$%&'()*+,\-./:;=?@[\]~]/;
/** What no link has inside: spaces, quotes, and the marks of a script that are no full-width form of one of those above. */
const NEVER_IN_LINK = /[\s<>"`‘-‟…‥、。〃〈-】〔-〟･｡-･]/u;
/** Marks of a link that in full width, or as a quote, also part a sentence. */
const PARTS_SENTENCE = ",:;!?()'";

interface WrittenLink { from: number; to: number; /** Marks inside of it after which a sentence may go on instead. */ marks: number[] }

/**
 * The links of a message, in half and full-width letters, each as far as it may reach: a title is not looked for inside
 * one, so in doubt a link is longer. A mark that also parts a sentence belongs to the link while a character of links
 * follows, whichever it is, but not where digits begin a word ("：2026年"). A full-width slash goes on before any letter.
 */
function linksOf(message: string): WrittenLink[] {
  const plain = message.replace(/[！-～]/g, (each) => String.fromCharCode(each.charCodeAt(0) - 0xfee0));
  const wide = (at: number) => message[at] !== plain[at];
  const ends = (at: number): boolean => {
    const char = plain[at]!, next = plain[at + 1] ?? "";
    if (NEVER_IN_LINK.test(char) || wide(at) && !IN_LINK.test(char)) return true;
    if (!wide(at) && char !== "'") return false;
    if (char === "/") return !IN_LINK.test(next) && !WORD.test(next);
    return PARTS_SENTENCE.includes(char) && (!IN_LINK.test(next) || char !== "?" && /^\d+(?![\w])[\p{L}\p{M}]/u.test(plain.slice(at + 1)));
  };
  const links: WrittenLink[] = [];
  for (const { index: from, 0: scheme } of plain.matchAll(/https?:\/\//gi)) {
    if (from < (links.at(-1)?.to ?? 0)) continue;
    let to = from + scheme.length;
    const marks: number[] = [];
    for (; to < plain.length && !ends(to); to += 1) if (wide(to) && PARTS_SENTENCE.includes(plain[to]!)) marks.push(to);
    links.push({ from, to, marks });
  }
  return links;
}

/**
 * Whether the person wrote this title in their message (case- and spacing-insensitive): whole words of theirs, outside
 * any link, also one in full-width letters. Part of a word is no title of theirs, nor is a text that is too short unless
 * they put it in quotes.
 */
export function messageHasText(written: string, text: string): boolean {
  const fold = (value: string) => value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  // Other compatible forms of letters become plain ones here; the full-width ones only later, because a link is read by them.
  const message = written.replace(/[^！-～…‥]/gu, (each) => each.normalize("NFKC")), links = linksOf(message);
  const linkless = links.reduceRight((rest, { from, to }) => `${rest.slice(0, from)} ${rest.slice(to)}`, message);
  const wanted = fold(text), said = fold(linkless), letters = [...wanted], words = letters.filter((each) => WORD.test(each));
  if (!letters.length) return false;
  const long = words.length >= TITLE_WORD_CHARACTERS, run = words.reduce((sum, each) => sum + (SOUNDS.test(each) ? 0.5 : 1), 0) >= TITLE_RUN_CHARACTERS;
  /** Whether a word ends between the two; undefined where the script does not show it. */
  const apart = (left: string | undefined, right: string | undefined): boolean | undefined => {
    if (!left || !right || !WORD.test(left) || !WORD.test(right)) return true;
    const unspaced = [left, right].filter((each) => UNSPACED.test(each)).length;
    return unspaced === 2 ? undefined : unspaced === 1;
  };
  for (let at = said.indexOf(wanted); at >= 0; at = said.indexOf(wanted, at + 1)) {
    const before = [...said.slice(Math.max(0, at - 2), at)].at(-1), after = [...said.slice(at + wanted.length, at + wanted.length + 2)][0];
    if (before && after && QUOTES[before] === after) return true;
    const ends = [apart(before, letters[0]), apart(letters.at(-1), after)];
    if (!ends.includes(false) && (ends.includes(undefined) ? long && run : long)) return true;
  }
  // "https://x.test/a，Tide pools": what goes on past the end of the link was no part of it.
  return long && links.some(({ to, marks }) => marks.some((mark) => {
    if (wanted.length <= to - mark - 1) return false;
    const rest = fold(message.slice(mark + 1));
    return rest.startsWith(wanted) && apart(letters.at(-1), [...rest.slice(wanted.length, wanted.length + 2)][0]) === true;
  }));
}
