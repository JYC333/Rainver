import type { Queryable } from "../routeUtils/common.js";
import { markdownToPm } from "../knowledge/noteDocument.js";
import { pm } from "./method/betterNotesMethod.js";

type Block = Record<string, unknown>;

/**
 * The Task addresses recognised in Markdown, by what an address is made of and
 * not by what may follow it: `/spaces/<id>`, `/projects/<id>` (both optional,
 * in that order), `/tasks/<id>`, then an optional `/`, query and fragment. An
 * id is ASCII letters, digits, `_`, `-` and whole `%XX` escapes; a query or
 * fragment is what RFC 3986 allows there, except parentheses, so the only bare
 * `#` is the one that starts the fragment.
 */
const ID_PART = String.raw`(?:[\w-]|%[\dA-Fa-f]{2})+`;
const QUERY_PART = String.raw`(?:[\w.~!$&'*+,;=:@\/?-]|%[\dA-Fa-f]{2})*`;
const TASK_ADDRESS = String.raw`(?:\/spaces\/${ID_PART})?(?:\/projects\/${ID_PART})?\/tasks\/${ID_PART}\/?(?:\?${QUERY_PART})?(?:#${QUERY_PART})?`;

/**
 * A Markdown link whose whole address is a Task's; `taskIdOf` decides what it
 * names. Anything else between the brackets (a bad escape, prose, no closing
 * bracket) cannot be told apart from the text around it, so it stays as typed.
 */
const TASK_LINK = new RegExp(String.raw`\[([^[\]\n]+)\]\((${TASK_ADDRESS})\)`, "gu");

const TASK_HREF = /^(?:\/spaces\/([^/?#\s]+))?(?:\/projects\/([^/?#\s]+))?\/tasks\/([^/?#\s]+)\/?(?:[?#]\S*)?$/u;
/** What a stored Task id can look like. Anything else never reaches a query (a NUL would fail the whole statement). */
const TASK_ID = /^[\w-]{1,36}$/u;

/** One decoded part of an address, or null when it is not validly encoded: anyone may have typed it into a document. */
export function decodeAddressPart(part: string): string | null {
  try { return decodeURIComponent(part); } catch { return null; }
}

/**
 * The Task of this Project an address names, or null. The only reading of a Task
 * address, for rich text and Markdown alike: every Space or Project it states must
 * be this one, so another Project's address never becomes a local link.
 */
export function taskIdOf(href: string, spaceId: string, projectId: string): string | null {
  const match = TASK_HREF.exec(href);
  if (!match || (match[1] && decodeAddressPart(match[1]) !== spaceId) || (match[2] && decodeAddressPart(match[2]) !== projectId)) return null;
  const id = decodeAddressPart(match[3]!);
  return id && TASK_ID.test(id) ? id : null;
}
/** Statuses after which a Task no longer needs carrying into a newer text that leaves it out. */
const ENDED: ReadonlySet<string> = new Set(["done", "cancelled"]);

export interface TaskCitation { id: string; label: string }

async function liveTasks(db: Queryable, spaceId: string, projectId: string, ids: readonly string[]): Promise<Map<string, { title: string; status: string }>> {
  if (!ids.length) return new Map();
  return new Map((await db.query<{ id: string; title: string; status: string }>(
    `SELECT id, title, status FROM tasks WHERE space_id=$1 AND project_id=$2 AND id=ANY($3::varchar[]) AND deleted_at IS NULL`, [spaceId, projectId, [...ids]],
  )).rows.map(row => [row.id, row]));
}

/** The Task of this Project a text node links to, if any. */
function linkedTaskId(node: Block, spaceId: string, projectId: string): string | null {
  const link = Array.isArray(node.marks) ? (node.marks as Block[]).find(mark => mark.type === "link") : undefined;
  return taskIdOf(String((link?.attrs as { href?: unknown } | undefined)?.href ?? ""), spaceId, projectId);
}

/** The Tasks of this Project a Markdown text links to. */
function markdownTaskIds(markdown: string, spaceId: string, projectId: string): Set<string> {
  return new Set([...markdown.matchAll(TASK_LINK)].map(match => taskIdOf(match[2]!, spaceId, projectId)).filter(id => id !== null));
}

/** Rewrites each run of text linking one Task; every other node is kept as it is. */
function mapTaskLinks(nodes: readonly Block[], spaceId: string, projectId: string, replace: (citation: TaskCitation, nodes: Block[]) => Block[]): Block[] {
  const out: Block[] = [];
  for (let at = 0; at < nodes.length; at++) {
    const node = nodes[at]!;
    const id = typeof node.text === "string" ? linkedTaskId(node, spaceId, projectId) : null;
    if (!id) {
      out.push(Array.isArray(node.content) ? { ...node, content: mapTaskLinks(node.content as Block[], spaceId, projectId, replace) } : node);
      continue;
    }
    const group = [node];
    while (nodes[at + 1] && typeof nodes[at + 1]!.text === "string" && linkedTaskId(nodes[at + 1]!, spaceId, projectId) === id) group.push(nodes[++at]!);
    // A bracket in a label would break the link when the text is written back.
    const label = group.map(item => String(item.text)).join("").replace(/\[/gu, "（").replace(/\]/gu, "）").trim();
    out.push(...replace({ id, label }, group));
  }
  return out;
}

/** The Tasks these blocks link to, once each, in reading order. */
export function taskCitations(blocks: readonly Block[], spaceId: string, projectId: string): TaskCitation[] {
  const found = new Map<string, TaskCitation>();
  mapTaskLinks(blocks, spaceId, projectId, (citation, nodes) => { if (citation.label && !found.has(citation.id)) found.set(citation.id, citation); return nodes; });
  return [...found.values()];
}

/**
 * How a document's blocks read to the organiser: each link to a live Task of
 * this Project as `[words](/tasks/<id>)`, so a rewrite can keep it. A link to a
 * deleted or foreign Task reads as its words only.
 */
export async function taskLinkRenderer(db: Queryable, spaceId: string, projectId: string, docs: ReadonlyArray<Record<string, unknown>>): Promise<(block: Block) => Block> {
  const cited = docs.flatMap(doc => taskCitations(Array.isArray(doc.content) ? doc.content as Block[] : [], spaceId, projectId));
  const live = await liveTasks(db, spaceId, projectId, [...new Set(cited.map(item => item.id))]);
  return block => mapTaskLinks([block], spaceId, projectId, (citation, nodes) =>
    live.has(citation.id) && citation.label ? [{ type: "text", text: `[${citation.label}](/tasks/${citation.id})` }] : nodes)[0]!;
}

const LINK_START = String.raw`\[[^[\]\n]*\]\(`;
/** What a link's brackets hold when they close: balanced, on one line, without the start of another link. */
const CLOSED = String.raw`(?:(?!${LINK_START})[^()\n]|\([^()\n]*\))*\)`;
/**
 * The part of an unclosed address that may still be address: its ASCII
 * characters (brackets too, as in an IPv6 host, unless they start a link) and,
 * when a letter or digit of another script follows directly, all up to the next
 * space or link, since a web address may hold such words.
 */
const OPEN_ADDRESS = String.raw`(?:(?!${LINK_START})[!-~])*(?:(?=[\p{L}\p{N}])(?:(?!${LINK_START})\S)*)?`;
/** The same for a Task address, whose ids never hold such words: what follows them is prose. */
const OPEN_TASK_ADDRESS = String.raw`(?:\/spaces\/[\w%-]*)?(?:\/projects\/[\w%-]*)?\/tasks\/[\w%-]*(?:\/?[?#]${OPEN_ADDRESS})?`;

/**
 * Text a Task's name is never looked for in: code, links, and what is or may be
 * the address of an unclosed link. A name found only there is left to a person,
 * so no link's address is rewritten.
 */
const PROTECTED = new RegExp([
  "```[\\s\\S]*?```", "`[^`\\n]*`",
  `${LINK_START}(?:${CLOSED}|${OPEN_TASK_ADDRESS}|${OPEN_ADDRESS})`,
].join("|"), "gu");
const WORD = /[\p{Script=Latin}\p{N}_]/u;

/** Links the first plain mention of `name`, or null when the text does not mention it. */
function linkMention(markdown: string, name: string, id: string): string | null {
  if ([...name].length < 2 || /[[\]\n]/u.test(name)) return null;
  const spans = [...markdown.matchAll(PROTECTED)].map(match => [match.index, match.index + match[0].length] as const);
  for (let at = markdown.indexOf(name); at >= 0; at = markdown.indexOf(name, at + 1)) {
    const end = at + name.length;
    if (spans.some(([from, to]) => at < to && end > from)) continue;
    // A Latin name is matched as whole words: "API" is not in "APIs".
    if ((WORD.test(name[0]!) && WORD.test(markdown[at - 1] ?? "")) || (WORD.test(name.at(-1)!) && WORD.test(markdown[end] ?? ""))) continue;
    return `${markdown.slice(0, at)}[${name}](/tasks/${id})${markdown.slice(end)}`;
  }
  return null;
}

/**
 * Keeps the Task links of a passage that is about to be replaced. A live Task
 * the new text still names gets its link back. One it leaves out is let go when
 * the organiser says so (`released`), or when the Task ended or is gone; any
 * other omission is returned as `lost`, for a person to decide: it is neither
 * dropped quietly nor forced into the new text.
 */
export async function carryTaskLinks(db: Queryable, input: {
  spaceId: string; projectId: string; replaced: readonly Block[]; markdown: string; released: readonly string[];
}): Promise<{ markdown: string; lost: TaskCitation[] }> {
  const linked = markdownTaskIds(input.markdown, input.spaceId, input.projectId);
  const missing = taskCitations(input.replaced, input.spaceId, input.projectId).filter(item => !linked.has(item.id) && !input.released.includes(item.id));
  const live = await liveTasks(db, input.spaceId, input.projectId, missing.map(item => item.id));
  let markdown = input.markdown;
  const lost: TaskCitation[] = [];
  // Longer names first, so a name inside another Task's name does not take its place.
  for (const item of [...missing].sort((a, b) => b.label.length - a.label.length)) {
    const task = live.get(item.id);
    if (!task) continue;
    const next = linkMention(markdown, item.label, item.id) ?? linkMention(markdown, task.title, item.id);
    if (next) markdown = next;
    else if (!ENDED.has(task.status)) lost.push(item);
  }
  return { markdown, lost };
}

/**
 * Work-document text as note blocks. A document names a Task by a link and
 * never holds its state, so each Task link is pointed at the live Task of this
 * Project. One that names no Task here (an invented id, another Project's
 * Task) keeps its words and loses the link; text that is not a whole Task
 * address stays as typed. Opening the link asks the Task's own read access; the
 * document gains nothing by holding it.
 */
export async function workDocBlocks(db: Queryable, spaceId: string, projectId: string, markdown: string): Promise<Block[]> {
  const blocks = markdownToPm(markdown).content as Block[];
  const known = await liveTasks(db, spaceId, projectId, [...markdownTaskIds(markdown, spaceId, projectId)]);
  const linked = (text: string): Block[] => {
    const nodes: Block[] = [];
    let plain = "", end = 0;
    const flush = () => { if (plain) nodes.push({ type: "text", text: plain }); plain = ""; };
    for (const match of text.matchAll(TASK_LINK)) {
      plain += text.slice(end, match.index);
      end = match.index + match[0].length;
      const id = taskIdOf(match[2]!, spaceId, projectId);
      if (!id || !known.has(id)) { plain += match[1]!; continue; }
      flush();
      nodes.push(pm.link(match[1]!, `/spaces/${encodeURIComponent(spaceId)}/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(id)}`));
    }
    plain += text.slice(end);
    flush();
    return nodes;
  };
  const visit = (node: Block): Block => Array.isArray(node.content)
    ? { ...node, content: (node.content as Block[]).flatMap(child => typeof child.text === "string" ? linked(child.text) : [visit(child)]) }
    : node;
  return blocks.map(visit);
}
