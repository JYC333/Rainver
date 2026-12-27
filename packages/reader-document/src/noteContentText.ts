import type { NoteNode } from "./noteAnchors.js";

/** Authored labels and expressions that ProseMirror stores as node attributes. */
export function noteAtomText(node: NoteNode): string | undefined {
  const attrs = node.attrs as NoteNode | undefined;
  const read = (key: string) => typeof attrs?.[key] === "string" ? attrs[key] as string : "";
  switch (node.type) {
    case "noteDate": return read("date");
    case "inlineMath":
    case "blockMath": return read("latex");
    case "image": return read("alt") || read("title");
    case "noteAttachment": return read("name");
    case "noteBookmark": return [read("title"), read("description"), read("href")].filter(Boolean).join(" — ");
    case "noteTaskLink": return read("taskId") ? `Task ${read("taskId")}` : "";
    default: return undefined;
  }
}
