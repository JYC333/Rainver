import { isNoteListItem, noteAnchorId } from "@rainver/reader-document";
import {
  NOTE_BLOCK_REFERENCE_NODE, NOTE_POINTER_NODE, NOTE_QUERY_NODE, NoteBlockReferenceSchema, NotePointerSchema,
  type MyNoteCitation, type MyNoteGraph, type MyNoteRow, type NotePointer,
} from "@rainver/protocol";
import { NOTE_HAS_REFERENCES_SQL } from "../../db/schema/noteCitationTokens.js";
import { objectValue, type Queryable } from "../routeUtils/common.js";
import { noteCitationCandidates } from "./noteCitationCandidates.js";

function legacyPointer(raw: unknown, host: string, frontend?: string): NotePointer | null {
  if (typeof raw !== "string") return null;
  const origin = frontend ? URL.parse(frontend)?.origin : undefined;
  if (!raw.startsWith("/") && !origin) return null;
  const url = URL.parse(raw, origin ?? "https://notes.invalid");
  if (!url || url.origin !== (origin ?? "https://notes.invalid")) return null;
  const path = /^\/(?:spaces\/([^/]+)\/)?(?:knowledge|projects\/[^/]+)\/notes\/([^/]+)\/?$/.exec(url.pathname);
  if (!path) return null;
  const pinned = /^#note-version-(\d+)$/.exec(url.hash);
  const hash = /^#note-(?:version-(\d+)-)?block-(.+)$/.exec(url.hash);
  try {
    const parsed = NotePointerSchema.safeParse({
      spaceId: path[1] ? decodeURIComponent(path[1]) : host, noteId: decodeURIComponent(path[2]!),
      sourceBlockId: hash ? decodeURIComponent(hash[2]!) : null, version: hash?.[1] ? Number(hash[1]) : pinned ? Number(pinned[1]) : null,
    });
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export function notePointers(block: unknown, host: string, frontend?: string) {
  const pointers: { pointer: NotePointer; block?: string }[] = [];
  function visit(value: unknown, current: string | undefined, previousHref?: unknown) {
    const node = objectValue(value);
    const anchor = (isNoteListItem(node.type) ? noteAnchorId(node) : null) ?? current;
    function add(pointer: NotePointer | null) {
      if (pointer) pointers.push({ pointer, block: anchor });
    }
    if (node.type === NOTE_QUERY_NODE) return;
    if (node.type === NOTE_POINTER_NODE) {
      const parsed = NotePointerSchema.safeParse(node.attrs);
      if (parsed.success) add(parsed.data);
      return;
    }
    if (node.type === NOTE_BLOCK_REFERENCE_NODE) {
      const parsed = NoteBlockReferenceSchema.safeParse(node.attrs);
      if (parsed.success) add({ ...parsed.data, spaceId: host });
      return;
    }
    if (Array.isArray(node.marks)) for (const mark of node.marks) {
      if (mark?.type === "link" && mark.attrs?.href !== previousHref) add(legacyPointer(mark.attrs?.href, host, frontend));
    }
    let previous: unknown;
    if (Array.isArray(node.content)) for (const child of node.content) {
      visit(child, anchor, previous);
      previous = child?.type === "text" && Array.isArray(child.marks)
        ? child.marks.find((mark: { type?: string }) => mark?.type === "link")?.attrs?.href : undefined;
    }
  }
  visit(block, noteAnchorId(objectValue(block)) ?? undefined);
  return pointers.values();
}

function citation(row: MyNoteRow, block?: string | null, version?: number | null): MyNoteCitation {
  const hash = version ? "#note-version-" + version + (block ? "-block-" + encodeURIComponent(block) : "")
    : block ? "#note-block-" + encodeURIComponent(block) : "";
  return { id: row.id, title: row.title, space: row.space_name,
    path: "/spaces/" + encodeURIComponent(row.space_id) + "/knowledge/notes/" + encodeURIComponent(row.id) + hash };
}

/** The Notes that may cite `root`, and with the ones it cites, what a reader must look up. `legacyPointer` decodes what the
 * candidates only hint at. Never expose candidates or traverse unapproved bodies. */
export async function citationCandidates(db: Queryable, root: MyNoteRow, spaces: string[], frontend?: string) {
  // `MyNoteGraphQuery` admits as root only what the index can hold.
  const incoming = new Set((await noteCitationCandidates(db, spaces, root.id))!);
  const targets = new Set<string>();
  await visitBodies(db, [root], frontend, (_, pointer) => targets.add(pointer.noteId));
  return { incoming, ids: [...new Set([...incoming, ...targets])] };
}

type Visit = (from: MyNoteRow, pointer: NotePointer, block?: string, explicit?: boolean) => void;

async function visitBodies(db: Queryable, rows: MyNoteRow[], frontend: string | undefined, connect: Visit, explicit = false) {
  const notes = new Map(rows.map(row => [row.id, row]));
  const spaces = new Map<string, string[]>();
  for (const row of rows) {
    if (!spaces.has(row.space_id)) spaces.set(row.space_id, []);
    spaces.get(row.space_id)!.push(row.id);
  }
  for (const [space, ids] of spaces) {
    if (explicit) {
      const links = await db.query<{ source: string; target: string }>(
        `SELECT from_object_id AS source, to_object_id AS target FROM note_links
         WHERE space_id=$1 AND status='active' AND from_object_id=ANY($2::varchar[]) AND to_object_id=ANY($2::varchar[])`, [space, ids]);
      for (const link of links.rows) connect(notes.get(link.source)!, {
        spaceId: space, noteId: link.target, sourceBlockId: null, version: null,
      }, undefined, true);
    }
    // Which of them have any is read from the index alone; only those bodies are opened.
    const citing = await db.query<{ id: string }>(
      `SELECT object_id AS id FROM notes WHERE space_id=$1 AND object_id=ANY($2::varchar[]) AND ${NOTE_HAS_REFERENCES_SQL}`, [space, ids]);
    for (let start = 0; start < citing.rows.length; start += 100) {
      const docs = await db.query<{ id: string; blocks: unknown }>(
        `SELECT object_id AS id, content_json->'content' AS blocks FROM notes WHERE object_id=ANY($1::varchar[])`,
        [citing.rows.slice(start, start + 100).map(({ id }) => id)]);
      for (const { id, blocks } of docs.rows) if (Array.isArray(blocks)) for (const block of blocks) {
        for (const { pointer, block: source } of notePointers(block, space, frontend)) {
          connect(notes.get(id)!, pointer, source);
        }
      }
    }
  }
}

/** Both ends must be in the same authorized, filtered snapshot. No persisted cross-Space edges. */
export async function myNoteGraph(db: Queryable, rows: MyNoteRow[], root: string | undefined, depth: number, frontend?: string, candidates?: Set<string>): Promise<MyNoteGraph | Pick<MyNoteGraph, "incoming" | "outgoing">> {
  const notes = new Map(rows.map(row => [row.id, row]));
  const incoming = new Map<string, MyNoteCitation>();
  const outgoing: MyNoteCitation[] = [];
  const edges = new Map<string, MyNoteGraph["graph"]["edges"][number]>();
  function connect(from: MyNoteRow, pointer: NotePointer, block?: string, explicit = false) {
    const to = notes.get(pointer.noteId);
    if (!to || to.space_id !== pointer.spaceId || to.id === from.id) return;
    const id = JSON.stringify([from.id, to.id]);
    edges.set(id, { id, source: from.id, target: to.id, kind: "references" });
    // Explicit links have their own editable rows in the editor.
    if (explicit) return;
    const source = citation(from, block);
    const target = citation(to, pointer.sourceBlockId, pointer.version);
    if (root === to.id) incoming.set(source.path, source);
    if (root === from.id) outgoing.push(target);
  }
  await visitBodies(db, candidates ? rows.filter(row => row.id === root || candidates.has(row.id)) : rows,
    frontend, connect, !candidates);
  if (candidates) return { incoming: [...incoming.values()], outgoing };
  const reached = new Set(root ? notes.has(root) ? [root] : [] : notes.keys());
  if (root) for (let hop = 0; hop < depth; hop++) {
    const previous = new Set(reached);
    for (const { source, target } of edges.values()) {
      if (previous.has(source)) reached.add(target);
      if (previous.has(target)) reached.add(source);
    }
  }
  const limit = 500;
  const visible = new Set([...reached].slice(0, limit));
  const selected = [...edges.values()].filter(edge => visible.has(edge.source) && visible.has(edge.target));
  return {
    incoming: [...incoming.values()], outgoing,
    graph: {
      nodes: [...visible].map(id => {
        const row = notes.get(id)!;
        return { id, label: row.title, subtitle: row.space_name, kind: "note", metadata: { path: citation(row).path, forceLabel: id === root || visible.size <= 2 } };
      }),
      edges: selected.slice(0, limit * 3),
      view: { mode: root ? "local" : "global", ...(root && visible.has(root) ? { rootId: root, depth } : {}),
        generatedAt: new Date().toISOString(), limit, truncated: reached.size > limit || selected.length > limit * 3 },
      layout: { mode: root ? "concentric" : "force" },
    },
  };
}
