import { NoteTag } from "@rainver/protocol";
import { noteAnchorId, noteAnchors, noteChildren, withLegacyNoteItemIds } from "@rainver/reader-document";
import type { Queryable } from "../routeUtils/common.js";
import { normalizePmText } from "./noteDocument.js";

type Node = Record<string, unknown>;
const token = /#([\p{L}\p{N}_-]+(?:\/[\p{L}\p{N}_-]+)*)(?![\p{L}\p{N}_/-])/gu;
const excluded = /(?:https?:\/\/|www\.)[^\s<>()，。；：！？、]+|`[^`\n]*`/giu;
const colour = /^(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
export const normalizeNoteTag = (tag: string) => tag.normalize("NFC").toLowerCase();
export const isBodyNoteTag = (tag: string) => NoteTag.safeParse(tag).success && !colour.test(tag) && !/^\p{N}+$/u.test(tag);

export function visitNoteTags(doc: Node, replace?: (tag: string) => string): Set<string> {
  const tags = new Set<string>();
  function scan(nodes: Node[]) {
    const positions: { start: number; end: number; node: Node }[] = [];
    let text = "";
    for (const node of nodes) {
      const value = node.text as string;
      positions.push({ start: text.length, end: text.length + value.length, node });
      text += value;
    }
    const masked = text.replace(excluded, value => "/".repeat(value.length));
    for (const match of [...masked.matchAll(token)].reverse()) {
      // A filename extension only needs a bounded look-behind at the tag.
      const before = masked.slice(Math.max(0, match.index - 12), match.index);
      if (/[^\s<>()#]\.(?:html?|md|markdown|txt|pdf)$/i.test(before)) continue;
      if (/[\p{Script=Latin}\p{N}_/#]$/u.test(before)) continue;
      const raw = match[1]!;
      const tag = normalizeNoteTag(raw);
      if (!isBodyNoteTag(tag)) continue;
      tags.add(tag);
      const value = replace?.(tag);
      if (!value || value === tag) continue;
      const start = match.index + 1;
      const end = start + raw.length;
      for (const part of positions) {
        if (part.start >= end || part.end <= start) continue;
        const original = part.node.text as string;
        part.node.text = original.slice(0, Math.max(0, start - part.start)) +
          (part.start <= start ? value : "") + original.slice(end - part.start);
      }
    }
  }
  function visit(node: Node) {
    if (node.type === "codeBlock") return;
    const children = noteChildren(node);
    let run: Node[] = [];
    for (const child of children) {
      if (typeof child.text === "string" && !(
        Array.isArray(child.marks) && child.marks.some(mark => mark?.type === "code" || mark?.type === "link")
      )) {
        run.push(child);
        continue;
      }
      scan(run);
      run = [];
      visit(child);
    }
    scan(run);
    if (replace && children.some(child => child.type === "text" && child.text === "")) {
      node.content = children.filter(child => child.type !== "text" || child.text !== "");
    }
  }
  visit(doc);
  return tags;
}

function attrs(node: Node | undefined): Node {
  return (node?.attrs as Node | undefined) ?? {};
}

export function setNoteTodo(doc: Node, blockId: string, checked: boolean, expected?: boolean): boolean {
  for (const node of noteAnchors(doc)) {
    if (node.type !== "taskItem" || noteAnchorId(node) !== blockId) continue;
    if (noteChildren(noteChildren(node)[0] ?? {})[0]?.type === "noteTaskLink") return false;
    const current = attrs(node).checked === true;
    if (expected !== undefined && expected !== current && checked !== current) return false;
    node.attrs = { ...attrs(node), checked };
    return true;
  }
  return false;
}

export async function indexNoteBody(db: Queryable, space: string, note: string, version: number, doc: Node) {
  const tags = [...visitNoteTags(doc)];
  // Clear a disappeared body origin while preserving an independently added tag.
  await db.query("DELETE FROM note_tags WHERE space_id=$1 AND note_id=$2 AND NOT manual AND NOT(tag=ANY($3::varchar[]))", [space, note, tags]);
  await db.query("UPDATE note_tags SET from_body=false WHERE space_id=$1 AND note_id=$2 AND manual AND from_body AND NOT(tag=ANY($3::varchar[]))", [space, note, tags]);
  if (tags.length) await db.query(`INSERT INTO note_tags(space_id,note_id,tag,from_body)
    SELECT $1,$2,tag,true FROM unnest($3::varchar[]) AS tag
    ON CONFLICT (space_id,note_id,tag) DO UPDATE SET from_body=true`, [space, note, tags]);

  const todos = [];
  for (const node of noteAnchors(withLegacyNoteItemIds(doc))) {
    const blockId = noteAnchorId(node);
    if (node.type !== "taskItem" || !blockId || blockId.length > 256) continue;
    const paragraph = noteChildren(node)[0] ?? {};
    const first = noteChildren(paragraph)[0];
    const link = first?.type === "noteTaskLink" ? attrs(first) : {};
    const due = attrs(node).dueOn;
    todos.push({
      block_id: blockId,
      label: normalizePmText({ type: "doc", content: [paragraph] }).slice(0, 4096),
      checked: attrs(node).checked === true,
      due_on: typeof due === "string" && /^\d{4}-\d{2}-\d{2}$/.test(due) ? due : null,
      task_id: typeof link.taskId === "string" ? link.taskId.slice(0, 36) : null,
      task_space_id: typeof link.spaceId === "string" ? link.spaceId.slice(0, 36) : null,
    });
  }
  await db.query("DELETE FROM note_todos WHERE space_id=$1 AND note_id=$2", [space, note]);
  if (todos.length) await db.query(`INSERT INTO note_todos(space_id,note_id,block_id,label,checked,due_on,task_id,task_space_id)
    SELECT DISTINCT ON (block_id) $1,$2,block_id,label,checked,due_on,task_id,task_space_id
    FROM jsonb_to_recordset($3::jsonb) AS t(block_id varchar,label text,checked boolean,due_on varchar,task_id varchar,task_space_id varchar)`,
  [space, note, JSON.stringify(todos)]);
  await db.query("UPDATE notes SET indexed_version=$3 WHERE space_id=$1 AND object_id=$2", [space, note, version]);
}
