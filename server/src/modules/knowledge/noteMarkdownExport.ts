import { noteLinkTarget } from "../access/noteLinkTarget.js";
import { allowedNoteHref } from "./noteBodyValidation.js";
import { posix } from "node:path";
import { Readable } from "node:stream";
import type { MyNotesQuery, NoteView } from "@rainver/protocol";
import { noteChildren } from "@rainver/reader-document";
import type { ServerConfig } from "../../config.js";
import { noteArchiveLimits as limits, streamNoteZip, type NoteZipMember } from "../archives/noteZip.js";
import { authorizeFileUse, openAuthorized } from "../files/index.js";
import { HttpError, objectValue, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { readableFolderHomes } from "./noteFolderHomes.js";
import { PgKnowledgeRepository } from "./repository.js";
import { readNoteMetadata } from "./noteMetadata.js";
import { findNoteType } from "./noteTypes.js";
import { readNoteView } from "./noteViewReads.js";
import { exportMarkdownDocument } from "./noteMarkdownFormat.js";

type Key = { space_id: string; id: string };
export type NoteMarkdownSelection = { notes: Key[] } | { folder: Key } | { view: NoteView; space_id?: string };
type SelectedNote = Key & { path: string };
type Node = Record<string, unknown>;
const idPattern = /^[a-z0-9_-]{1,36}$/i;
const refKey = (space: string, note: string) => space + "/" + note;
const segment = (value: string) => value.normalize("NFC").replace(/\p{C}|[/\\:"<>|*]/gu, "_").trim().replace(/^\.+|[. ]+$/g, "").slice(0, 80) || "Note";
function attachmentName(name: string) {
  const extension = posix.extname(name);
  return segment(extension ? name.slice(0, -extension.length) : name) +
    (extension ? "." + segment(extension.slice(1)) : "");
}
const titlePath = (title: string, id: string) => segment(title) + " - " + id.slice(0, 12) + ".md";
const localPath = (from: string, target: string) => posix.relative(posix.dirname(from), target).split("/").map(encodeURIComponent).join("/");

const tooMany = () => new HttpError(422, "Export up to 2000 notes per download. Narrow the selection and try again.");

/** What a folder path may come to, so that the files in it stay within what common systems unpack. */
const longestFolder = 365, deepestFolder = 100;

async function folderNotes(db: Queryable, userId: string, folder: Key, moved: string[]) {
  const repo = new PgKnowledgeRepository(db);
  const organizer = await repo.myNotesOrganizer(userId);
  if (!organizer.spaces.some(space => space.id === folder.space_id)) throw new HttpError(404, "Folder unavailable");
  const personal = organizer.personal_space_id === folder.space_id && organizer.folders.some(item => item.id === folder.id && !item.project_id);
  const folders = personal ? organizer.folders : (await repo.listNoteCollections({ spaceId: folder.space_id, userId })).filter(row => !row.is_hidden);

  const root = folders.find(row => row.id === folder.id);
  if (!root) throw new HttpError(404, "Folder unavailable");
  const top = segment(String(root.name));
  const names = new Map<string, string>([[folder.id, top]]);
  const full = new Map<string, string>([[folder.id, String(root.name)]]);
  const pending = [folder.id];
  for (const id of pending) {
    for (const child of folders) if (child.parent_id === id && !names.has(String(child.id))) {
      const prefix = names.get(id)!;
      const siblings = folders.filter(row => row.parent_id === id && segment(String(row.name)) === segment(String(child.name)));
      const label = segment(String(child.name)) + (siblings.length > 1 ? "-" + String(child.id).slice(0, 12) : "");
      let path = prefix + "/" + label;
      full.set(String(child.id), full.get(id)! + "/" + String(child.name));
      if (path.split("/").length > deepestFolder || path.length > longestFolder) {
        // Too long to unpack everywhere: the folder, with all in it, starts again under the top one.
        path = top + "/" + segment(String(child.name)) + "-" + String(child.id).slice(0, 12);
        moved.push(full.get(String(child.id))! + " -> " + path);
      }
      names.set(String(child.id), path); pending.push(String(child.id));
    }
  }
  const notes: SelectedNote[] = [];
  const seen = new Set<string>();
  const homes = await readableFolderHomes(db, { spaceId: folder.space_id, userId });
  // Under its folder's own name, by which an import knows it again.
  for (const [id, path] of names) {
    const home = homes.get(id);
    if (!home) continue;
    if (notes.length >= limits.notes) throw tooMany();
    seen.add(refKey(folder.space_id, home));
    notes.push({ space_id: folder.space_id, id: home, path: path + "/" + posix.basename(path) + ".md" });
  }
  for (const [id, path] of names) {
    const filter: MyNotesQuery = personal ? { personal_folder: id } : { folder: id, source: folder.space_id };
    for (;;) {
      const page = await repo.myNotes(userId, filter);
      for (const row of page.items) {
        const key = refKey(row.space_id, row.id);
        if (seen.has(key)) continue;
        seen.add(key);
        if (row.can_read_content !== true) continue;
        if (notes.length >= limits.notes) throw tooMany();
        notes.push({ space_id: row.space_id, id: row.id, path: path + "/" + titlePath(row.title, row.id) });
      }
      const last = page.items.at(-1);
      if (!page.has_more || !last) break;
      filter.after_id = last.id;
      filter.before = last.updated_at;
      if (personal && last.position != null) filter.after_rank = last.position;
    }
  }
  return notes;
}

async function selectedNotes(db: Queryable, userId: string, selection: NoteMarkdownSelection, moved: string[]) {
  if ("folder" in selection) return folderNotes(db, userId, selection.folder, moved);
  if ("view" in selection) {
    const page = await readNoteView(db, userId, selection.space_id ?? null, selection.view, 0, limits.notes + 1);
    if (page.items.length > limits.notes) throw tooMany();
    return page.items.map(row => ({ space_id: row.space_id, id: row.id, path: titlePath(row.title, row.id) }));
  }
  const repo = new PgKnowledgeRepository(db), found: SelectedNote[] = [];
  for (const note of new Map(selection.notes.map(row => [refKey(row.space_id, row.id), row])).values()) {
    const row = await repo.getNote({ spaceId: note.space_id, userId }, note.id, { logRead: false, editor: "personal", withoutBody: true });
    if (row?.can_read_content !== true || row.status === "deleted") continue;
    found.push({ ...note, path: titlePath(String(row.title), note.id) });
  }
  return found;
}

type OpenFile = Awaited<ReturnType<typeof openAuthorized>>;
type Media = { path: string; file: OpenFile };
type PreparedNote = { text: string; attachments: Media[]; warnings: string[] };
async function prepareNote(db: Queryable, config: ServerConfig, person: string, note: SelectedNote, paths: Map<string, string>): Promise<PreparedNote | null> {
  const identity: SpaceUserIdentity = { userId: person, spaceId: note.space_id };
  const repo = new PgKnowledgeRepository(db);
  const row = await repo.getNote(identity, note.id, { editor: "personal", textAsFallback: true });
  if (row?.can_read_content !== true || row.status === "deleted") return null;
  const doc = objectValue(row.content_json);
  const metadata = await readNoteMetadata(db, identity, note.id, false);
  const type = await findNoteType(db, note.space_id, metadata.type_id);
  const refs = new Map<string, Key>(), assets = new Map<string, Node>();
  const warnings = new Set<string>();
  function collect(node: Node) {
    const attrs = objectValue(node.attrs);
    if (node.type === "image" || node.type === "noteAttachment") {
      assets.set(refKey(String(attrs.spaceId), String(attrs.fileId)), attrs);
    }
    if (node.type === "notePointer" || node.type === "noteBlockReference") {
      const space_id = String(attrs.spaceId ?? note.space_id), id = String(attrs.noteId ?? "");
      refs.set(refKey(space_id, id), { space_id, id });
    }
    for (const mark of Array.isArray(node.marks) ? node.marks : []) {
      if (mark.type !== "link") continue;
      const target = noteLinkTarget(String(mark.attrs?.href ?? ""), note, config.frontendUrl);
      if (target) refs.set(refKey(target.space_id, target.id), target);
    }
    noteChildren(node).forEach(collect);
  }
  collect(doc);
  const allowed = new Set<string>();
  for (const [key, target] of refs) {
    const linked = await repo.getNote({ userId: person, spaceId: target.space_id }, target.id,
      { editor: "personal", withoutBody: true, logRead: false });
    if (linked?.can_read_content === true && linked.status !== "deleted") allowed.add(key);
  }
  const attachments = new Map<string, Media>();
  for (const [key, attrs] of assets) {
    const space = String(attrs.spaceId), id = String(attrs.fileId);
    if (!idPattern.test(space) || !idPattern.test(id)) continue;
    const file = await authorizeFileUse(db, { spaceId: space, userId: person, includeOversight: false }, { kind: "note_attachment", id });
    if (!file) continue;
    try {
      const opened = await openAuthorized(config, db, file.authorized);
      const path = posix.join(posix.dirname(note.path), "attachments", id.slice(0, 12), attachmentName(opened.fileName));
      attachments.set(key, { path, file: opened });
    } catch { warnings.add("unavailable attachment"); }
  }
  const relatedTitles = new Map<string, string>();
  for (const item of Object.values(metadata.values)) if (item.definition.kind === "note" && typeof item.value === "string") {
    const linked = await repo.getNote(identity, item.value, { editor: "personal", withoutBody: true, logRead: false });
    if (linked?.can_read_content === true && linked.status !== "deleted") relatedTitles.set(item.value, String(linked.title));
  }
  const properties: Record<string, unknown> = Object.create(null);
  for (const item of Object.values(metadata.values)) {
    if (item.target_unavailable) { warnings.add("unavailable related note"); continue; }
    const def = type?.properties.find(def => def.id === item.definition.id && def.kind === item.definition.kind) ?? item.definition;
    let value: unknown = item.value;
    if (def.kind === "note" && typeof item.value === "string") {
      const title = relatedTitles.get(item.value);
      if (!title) { warnings.add("unavailable related note"); continue; }
      const target = paths.get(refKey(note.space_id, item.value));
      value = target ? localPath(note.path, target) : title;
    }
    const name = Object.hasOwn(properties, def.label) ? def.label + " (" + def.id + ")" : def.label;
    properties[name] = { value, definition: def };
  }
  const text = exportMarkdownDocument({ title: row.title, ...(type && { type: type.name }),
    tags: metadata.tags.map(tag => tag.tag), properties }, doc.type === "doc" ? doc :
    { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: String(row.plain_text ?? "") }] }] }, {
    warnings,
    link(href) {
      const target = noteLinkTarget(href, note, config.frontendUrl);
      if (target) {
        const key = refKey(target.space_id, target.id);
        if (!allowed.has(key)) { warnings.add("unavailable related note"); return null; }
        const path = paths.get(key);
        return path ? localPath(note.path, path) : `/spaces/${target.space_id}/knowledge/notes/${target.id}`;
      }
      return allowedNoteHref(href) ? href : null;
    },
    media: attrs => {
      const asset = attachments.get(refKey(String(attrs.spaceId), String(attrs.fileId)));
      return asset ? localPath(note.path, asset.path) : null;
    },
  });
  return { text, attachments: [...attachments.values()], warnings: [...warnings] };
}

export async function exportNoteMarkdown(db: Queryable, config: ServerConfig, userId: string, selection: NoteMarkdownSelection) {
  const moved: string[] = [];
  const notes = await selectedNotes(db, userId, selection, moved);
  if (!notes.length) throw new HttpError(404, "No readable notes to export");
  const paths = new Map(notes.map(row => [refKey(row.space_id, row.id), row.path]));
  const direct = "notes" in selection && selection.notes.length === 1 && notes.length === 1;
  const first = direct ? await prepareNote(db, config, userId, notes[0]!, paths) : null;
  if (direct && !first) throw new HttpError(404, "Note unavailable");
  if (first && Buffer.byteLength(first.text) > limits.markdownBytes) throw new HttpError(422, "The note exceeds the 512 KiB Markdown limit");
  if (first && !first.attachments.length) {
    return { name: posix.basename(notes[0]!.path), contentType: "text/markdown; charset=utf-8", data: first.text, warnings: first.warnings };
  }
  if (first && first.attachments.reduce((bytes, item) => bytes + item.file.byteSize, 0) > 24 * 1024 * 1024) {
    throw new HttpError(422, "The note's attachments exceed 24 MiB");
  }
  async function* entries(): AsyncGenerator<NoteZipMember> {
    let size = 0, count = 0;
    const report: string[] = moved.length ? ["These folders were too deep or too long to unpack everywhere, so they start again under the top folder:",
      ...moved.map(line => "  " + line)] : [];
    const emitted = new Set<string>();
    for (const note of notes) {
      const row = (direct ? first : await prepareNote(db, config, userId, note, paths));
      if (!row) { report.push("A selected note became unavailable."); continue; }
      const bodyBytes = Buffer.byteLength(row.text);
      if (bodyBytes > limits.markdownBytes) { report.push(note.path + ": Markdown exceeds 512 KiB."); continue; }
      const media = row.attachments.filter(item => !emitted.has(item.path));
      const bytes = bodyBytes + media.reduce((sum, item) => sum + item.file.byteSize, 0);
      if (size + bytes > limits.archiveBytes - 256 * 1024 || count + 1 + media.length >= limits.entries) {
        report.push(note.path + ": ZIP size or entry limit reached."); continue;
      }
      size += bytes; count += 1 + media.length;
      if (row.warnings.length) report.push(note.path + ": " + row.warnings.join(", "));
      yield { path: note.path, bytes: [Buffer.from(row.text)] };
      for (const item of media) {
        emitted.add(item.path);
        const stream = item.file.byteSize ? await item.file.read(0, item.file.byteSize - 1) : [];
        yield { path: item.path, bytes: stream };
      }
    }
    if (report.length) yield { path: "rainver-export-report.txt", bytes: [Buffer.from(report.join("\n") + "\n")] };
  }
  return { name: "rainver-notes.zip", contentType: "application/zip", data: Readable.from(streamNoteZip(entries())) };
}
