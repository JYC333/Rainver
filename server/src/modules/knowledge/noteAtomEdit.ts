import { isDeepStrictEqual } from "node:util";
import { noteChildren, type NoteNode } from "@rainver/reader-document";
import { objectValue } from "../routeUtils/common.js";
import { richNoteAttrs } from "./noteRichContent.js";

const editable: Readonly<Record<string, readonly string[]>> = {
  image: ["alt"],
  noteAttachment: ["name"],
  inlineMath: ["latex"],
  blockMath: ["latex"],
  noteDate: ["date"],
  noteBookmark: ["title", "description"],
};

type Result<T extends NoteNode> =
  | { kind: "none" | "conflict" | "unchanged" }
  | { kind: "updated"; block: T; path: number[]; field: string };

/** The existing paragraph operation may replace one exact, authored value in
 * a rich node. File and Task pointers and bookmark destinations stay opaque. */
export function editNoteAtom<T extends NoteNode>(base: T, current: T, before: string, after: string): Result<T> {
  const matches: { path: number[]; field: string }[] = [];
  function visit(node: NoteNode, path: number[]) {
    const fields = Object.hasOwn(editable, String(node.type)) ? editable[String(node.type)] : [];
    const attrs = objectValue(node.attrs);
    for (const field of fields ?? []) if (attrs[field] === before) matches.push({ path, field });
    noteChildren(node).forEach((child, index) => visit(child, [...path, index]));
  }
  visit(base, []);
  if (!matches.length) return { kind: "none" };
  if (matches.length !== 1) return { kind: "conflict" };
  const { path, field } = matches[0]!;
  function replace(node: NoteNode, depth: number): NoteNode | undefined {
    if (depth === path.length) {
      const attrs = { ...objectValue(node.attrs), [field]: after };
      return richNoteAttrs[String(node.type)]?.safeParse(attrs).success ? { ...node, attrs } : undefined;
    }
    const content = noteChildren(node);
    const index = path[depth]!;
    const updated = replace(content[index]!, depth + 1);
    if (!updated) return;
    content[index] = updated;
    return { ...node, content };
  }
  const changed = replace(base, 0);
  if (!changed) return { kind: "conflict" };
  if (isDeepStrictEqual(changed, current)) return { kind: "unchanged" };
  return isDeepStrictEqual(base, current)
    ? { kind: "updated", block: changed as T, field, path }
    : { kind: "conflict" };
}
