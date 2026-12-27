import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { NoteDate, NotePropertyDefinition, NoteTag, type NoteType, type StoredNoteProperty } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { noteArchivePath, readNoteMember, type NoteImportFiles } from "../archives/noteZip.js";
import { addOriginalUse, discardOriginal, MAX_OPEN_INGESTS, placeOriginals, recheckOriginalQuota, storeOriginal, type StoredOriginal, pendingStorageBytes } from "../files/index.js";
import { HttpError, objectValue, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { assertNoteCollectionProjectWriter, withNoteWrites } from "./noteWriter.js";
import { bindFolderHome } from "./noteFolderHomes.js";
import { NoteObjectError } from "./noteObjectErrors.js";
import { PgKnowledgeRepository } from "./repository.js";
import { normalizeNoteTag } from "./noteBodyIndex.js";
import { findNoteType, listNoteTypes, validNotePropertyValue } from "./noteTypes.js";
import { manualTags } from "./noteMetadata.js";
import { validateBody } from "./noteBodyValidation.js";
import { importMarkdownBody, markdownFrontMatter } from "./noteMarkdownFormat.js";

const markdown = /\.(?:md|markdown)$/i;
const raster = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);
type Folder = string | null;
type Entry = { path: string; title: string; digest: string; assets: Set<string>; warnings: Set<string> };
type Skip = { path: string; reason: string };
type Receipt = { path: string; digest: string; note_id: string; readable: boolean };

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
/** A path as its receipt keeps it: one longer than the column is told by its hash. */
const receiptPath = (path: string) => path.length <= 512 ? path : path.slice(0, 440) + ":" + sha(path);
const noteUrl = (space: string, id: string) => "/spaces/" + encodeURIComponent(space) + "/knowledge/notes/" + encodeURIComponent(id);

function attachmentNode(attrs: { fileId: string; noteId: string; spaceId: string },
  name: string, size: number, label: string, image: boolean) {
  return image ? { type: "image", attrs: { ...attrs, alt: label.slice(0, 4000) } } :
    { type: "noteAttachment", attrs: { ...attrs, name, size } };
}

function relativeFile(from: string, href: string) {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(href)) return null;
  try {
    return noteArchivePath(posix.join(posix.dirname(from), decodeURIComponent(href.split(/[?#]/, 1)[0]!)));
  } catch { return null; }
}

async function checkTarget(db: Queryable, who: SpaceUserIdentity, folder: Folder, lock = false) {
  const active = await db.query(`SELECT 1 FROM space_memberships m JOIN users u ON u.id=m.user_id
    WHERE m.space_id=$1 AND m.user_id=$2 AND m.status='active' AND u.status='active'
    ${lock ? "FOR SHARE OF m,u" : ""}`, [who.spaceId, who.userId]);
  if (!active.rows.length) throw new HttpError(404, "Import destination unavailable");
  if (!folder) return null;
  const found = (await new PgKnowledgeRepository(db).listNoteCollections(who)).find(row => row.id === folder && !row.is_hidden);
  if (!found) throw new HttpError(404, "Import destination unavailable");
  return assertNoteCollectionProjectWriter(db, who.spaceId, folder, { userId: who.userId });
}

async function receipts(db: Queryable, who: SpaceUserIdentity, folder: Folder, paths: string[]) {
  return (await db.query<Receipt>(`SELECT r.path,r.digest,r.note_id,
      (n.status IN ('active','archived') AND o.deleted_at IS NULL AND o.owner_user_id=$2) AS readable
    FROM note_markdown_imports r JOIN notes n ON n.space_id=r.space_id AND n.object_id=r.note_id
    JOIN space_objects o ON o.space_id=n.space_id AND o.id=n.object_id
    WHERE r.space_id=$1 AND r.user_id=$2 AND r.destination=$3 AND r.path=ANY($4::varchar[])`,
  [who.spaceId, who.userId, folder ?? "", paths.map(receiptPath)])).rows;
}

function disposition(row: Entry, previous: Receipt[]) {
  return previous.some(item => item.readable && item.path === receiptPath(row.path) && item.digest === row.digest) ? "duplicate" :
    previous.some(item => item.readable && item.path === receiptPath(row.path)) ? "changed" : "new";
}

function archiveTargets(files: Map<string, unknown>) {
  const names = new Map<string, string[]>();
  for (const path of files.keys()) {
    const key = posix.basename(path).toLowerCase();
    const matches = names.get(key) ?? [];
    matches.push(path);
    names.set(key, matches);
  }
  return (from: string, href: string) => {
    if (!href.startsWith("[[")) return relativeFile(from, href);
    const label = href.slice(2, -2).split("|")[0]!.trim();
    const direct = relativeFile(from, label.split("/").map(encodeURIComponent).join("/"));
    if (direct && files.has(direct)) return direct;
    const matches = names.get(label.toLowerCase());
    return matches?.length === 1 ? matches[0]! : null;
  };
}

function readMarkdown(bytes: Buffer) {
  return markdownFrontMatter(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

export async function inspectNoteMarkdown(db: Queryable, config: ServerConfig, who: SpaceUserIdentity, folder: Folder, source: NoteImportFiles) {
  await checkTarget(db, who, folder);
  const { files } = source;
  const rawNotes = [...files].filter(([path]) => markdown.test(path));
  if (!rawNotes.length && !source.skipped.length) throw new HttpError(422, "Choose Markdown files or a ZIP containing Markdown notes");
  const rows: Entry[] = [], skipped: Skip[] = [...source.skipped];
  const assetsByDigest = new Map<string, { digest: string; size: number }>();
  const unreadable = new Set<string>();
  const resolveAsset = archiveTargets(files);
  for (const [path, member] of rawNotes) {
    try {
      const bytes = await readNoteMember(member);
      const { metadata, body } = readMarkdown(bytes);
      const label = typeof metadata.title === "string" || typeof metadata.title === "number" ? String(metadata.title).trim() : "";
      const title = (label || posix.basename(path).replace(markdown, "")).slice(0, 512);
      const assets = new Set<string>(), warnings = new Set<string>();
      const doc = importMarkdownBody(body, () => null, (href, label, image) => {
        const target = resolveAsset(path, href);
        const asset = target && !markdown.test(target) && files.get(target);
        if (target && asset) {
          assets.add(target);
          // Preview validates the same block placement as import, before the
          // file inspector determines whether an embed is a raster image.
          const placeholder = "00000000-0000-4000-8000-000000000000";
          return attachmentNode({ fileId: placeholder, noteId: placeholder, spaceId: who.spaceId },
            posix.basename(target), asset.size, label, image);
        }
        if (href.startsWith("[[")) warnings.add("Unresolved or ambiguous wiki attachment: " + href.slice(0, 200));
        return null;
      }, 0, warnings);
      validateBody(doc);
      metadataWarnings(metadata, warnings);
      for (const asset of assets) {
        if (!unreadable.has(asset) && !assetsByDigest.has(asset)) {
          try {
            const attachment = files.get(asset)!;
            const hash = createHash("sha256");
            let size = 0;
            for await (const chunk of await attachment.open()) {
              size += chunk.length;
              if (size > attachment.size) throw new Error("Invalid attachment size");
              hash.update(chunk);
            }
            if (size !== attachment.size) throw new Error("Invalid attachment size");
            assetsByDigest.set(asset, { digest: hash.digest("hex"), size });
          } catch {
            unreadable.add(asset);
            skipped.push({ path: asset, reason: "Attachment could not be read" });
          }
        }
        if (unreadable.has(asset)) throw new HttpError(422, asset + ": Attachment could not be read");
      }
      const distinct = new Set([...assets].map(asset => assetsByDigest.get(asset)!.digest));
      if (distinct.size > MAX_OPEN_INGESTS) {
        throw new HttpError(422, `A note may contain at most ${MAX_OPEN_INGESTS} distinct attachments. Split this note before importing.`);
      }
      const digest = sha(JSON.stringify([sha(bytes), [...assets].sort().map(asset => [asset, assetsByDigest.get(asset)!.digest])]));
      rows.push({ path, title, assets, digest, warnings });
    } catch (error) {
      skipped.push({ path, reason: error instanceof HttpError ? error.message : "Invalid UTF-8 or Markdown document" });
    }
  }
  const previous = await receipts(db, who, folder, rows.map(row => row.path));
  const referenced = new Set(rows.flatMap(row => [...row.assets]));
  for (const path of files.keys()) if (!markdown.test(path) && !referenced.has(path) && !unreadable.has(path)) {
    skipped.push({ path, reason: "Unused attachment" });
  }
  const counts = rows.map(row => ({ path: row.path, title: row.title, attachments: row.assets.size, status: disposition(row, previous),
    warnings: [...row.warnings] }));
  const selectedAssets = new Set(rows.filter((_, index) => counts[index]!.status !== "duplicate").flatMap(row => [...row.assets]));
  const quota = await pendingStorageBytes(db, config, who.userId, [...selectedAssets].map(path => assetsByDigest.get(path)!));
  const personal = (await db.query("SELECT 1 FROM spaces WHERE id=$1 AND type='personal'", [who.spaceId])).rows.length > 0;
  return { rows, previous, assetsByDigest, preview: { notes: counts, skipped,
    shared_folders: !personal && rows.some(row => row.path.includes("/")),
    quota,
    new_notes: counts.filter(row => row.status === "new").length,
    changed_notes: counts.filter(row => row.status === "changed").length,
    attachments: selectedAssets.size } };
}

function metadataTags(metadata: Record<string, unknown>) {
  return Array.isArray(metadata.tags) ? metadata.tags : typeof metadata.tags === "string" ? metadata.tags.split(/[,\s]+/) : [];
}

function importedTag(value: unknown) {
  if (typeof value !== "string") return null;
  const tag = normalizeNoteTag(value.trim().replace(/^#/, ""));
  return NoteTag.safeParse(tag).success && !/^\p{N}+$/u.test(tag) ? tag : null;
}

function metadataProperties(metadata: Record<string, unknown>) {
  return Object.entries({
    ...Object.fromEntries(Object.entries(metadata).filter(([field]) => !["tags", "type", "title", "properties"].includes(field))),
    ...objectValue(metadata.properties),
  });
}

function metadataWarnings(metadata: Record<string, unknown>, warnings: Set<string>) {
  if (metadataTags(metadata).length > 100 || metadataTags(metadata).some(value => !importedTag(value))) {
    warnings.add("Unmatched tags are preserved as text");
  }
  if (metadataProperties(metadata).length > 64) warnings.add("Properties beyond the first 64 are preserved as text");
}

export type NoteMarkdownBatch = Awaited<ReturnType<typeof inspectNoteMarkdown>>;
export type NoteMarkdownResult = { path: string; status: "imported" | "skipped" | "failed"; note_id?: string; reason?: string; warnings?: string[] };

function classify(metadata: Record<string, unknown>, types: NoteType[], noteReference: (value: string) => string | undefined) {
  const label = typeof metadata.type === "string" ? metadata.type : "";
  const type = types.find(item => [item.id, item.builtin, item.name, item.name_zh].some(value => value?.toLowerCase() === label.toLowerCase()));
  const rawTags = metadataTags(metadata);
  const tags = [...new Set(rawTags.map(importedTag).filter(tag => tag !== null))].slice(0, 100);
  const values: Record<string, StoredNoteProperty> = {};
  const properties = metadataProperties(metadata);
  if (label && !type && !properties.some(([name]) => name === "Type")) properties.unshift(["Type", label]);
  const unmatched = rawTags.filter(value => {
    const tag = importedTag(value);
    return !tag || !tags.includes(tag);
  });
  const surplus = [...(unmatched.length ? [["Tags", unmatched]] : []), ...properties.slice(64)];
  const props = properties.slice(0, 64);
  for (const [name, raw] of props) {
    const matched = type?.properties.find(def => [def.id, def.label, def.label_zh].includes(name));
    const exported = objectValue(raw);
    const value = Object.hasOwn(exported, "value") ? exported.value : raw;
    const translateOption = (input: unknown) => matched?.options?.find(option => [option.id, option.label, option.label_zh].includes(String(input)))?.id ?? input;
    const mapped = matched?.kind === "note" && typeof value === "string" ? noteReference(value) :
      matched?.kind === "select" ? translateOption(value) :
      matched?.kind === "multi_select" && Array.isArray(value) ? value.map(translateOption) : value;
    if (matched && validNotePropertyValue(matched, mapped)) {
      values[matched.id] = { definition: matched, value: mapped as StoredNoteProperty["value"], revision: 1, local: false };
      continue;
    }
    const local = NotePropertyDefinition.safeParse({ ...objectValue(exported.definition), id: randomUUID(), label: name.slice(0, 120), show: "always",
      kind: objectValue(exported.definition).kind ?? (typeof value === "number" ? "number" : typeof value === "boolean" ? "checkbox" :
        NoteDate.safeParse(value).success ? "date" : "text") });
    if (local.success && local.data.kind !== "note" && validNotePropertyValue(local.data, value)) {
      values[local.data.id] = { definition: local.data, value: value as StoredNoteProperty["value"], revision: 1, local: true };
    } else {
      const id = randomUUID();
      values[id] = { definition: { id, label: name.trim().slice(0, 120) || "Property", show: "always", kind: "text" },
        local: true, revision: 1, value: (typeof value === "string" ? value : JSON.stringify(value) ?? "").slice(0, 4000) };
    }
  }
  return { type, tags, values, surplus };
}

async function folderForPath(db: Queryable, who: SpaceUserIdentity, parent: Folder, path: string) {
  const made: string[] = [];
  for (const part of path.split("/").slice(0, -1)) {
    const name = part.trim();
    if (!name) throw new HttpError(422, "An archive folder name is empty");
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`note-collection-order:${who.spaceId}:${parent ?? "root"}`]);
    const found: { id: string } | undefined = (await db.query<{ id: string }>(`SELECT id FROM note_collections
      WHERE space_id=$1 AND parent_id IS NOT DISTINCT FROM $2 AND name=$3 AND NOT is_hidden AND NOT is_system
        AND project_id IS NULL ORDER BY id LIMIT 1 FOR KEY SHARE`, [who.spaceId, parent, name])).rows[0];
    parent = found?.id ?? String((await new PgKnowledgeRepository(db).createNoteCollection(who, { name, parent_id: parent })).id);
    if (!found) made.push(parent);
  }
  return { id: parent, made };
}

/** `Folder/Folder.md` is the home of the folder, as the export writes it. */
function isFolderHome(path: string) {
  const parts = path.split("/");
  return parts.length > 1 && parts.at(-1)!.replace(markdown, "").trim().toLowerCase() === parts.at(-2)!.trim().toLowerCase();
}

/** The imported home takes its place unless the folder already has one: then it stays a note of the folder. */
async function bindImportedHome(db: Queryable, spaceId: string, folder: string, noteId: string) {
  try { await bindFolderHome(db, spaceId, folder, noteId); return true; }
  catch (error) { if (error instanceof NoteObjectError) return false; throw error; }
}

export async function applyNoteMarkdown(db: Queryable, config: ServerConfig, who: SpaceUserIdentity, folder: Folder,
  source: NoteImportFiles, batch: NoteMarkdownBatch, importChanged: boolean, onResult: (result: NoteMarkdownResult) => void) {
  const types = (await listNoteTypes(db, who)).items.filter(type => type.active);
  for (const item of batch.preview.skipped) onResult({ ...item, status: "skipped" });
  const resolveAsset = archiveTargets(source.files);
  const byPath = new Map<string, Receipt[]>();
  for (const receipt of await receipts(db, who, folder, batch.rows.map(row => row.path))) {
    const list = byPath.get(receipt.path) ?? [];
    list.push(receipt);
    byPath.set(receipt.path, list);
  }
  const byTitle = new Map<string, Set<string>>();
  for (const row of batch.rows) {
    for (const key of [row.title, posix.basename(row.path).replace(markdown, "")].map(title => title.toLowerCase())) {
      const paths = byTitle.get(key) ?? new Set<string>();
      paths.add(row.path);
      byTitle.set(key, paths);
    }
  }
  const linkTargets = new Map<string, string>();
  const madeFolders = new Set<string>();
  const ownSpace = Boolean((await db.query("SELECT 1 FROM spaces WHERE id=$1 AND type='personal'", [who.spaceId])).rows.length);
  for (const entry of batch.rows) {
    const existing = byPath.get(receiptPath(entry.path))?.find(row => row.digest === entry.digest);
    if (existing?.readable) {
      linkTargets.set(entry.path, existing.note_id);
    } else if (disposition(entry, byPath.get(receiptPath(entry.path)) ?? []) === "new" || importChanged) {
      // Stable across interrupted/retried imports, including forward references.
      const identity = [who.userId, who.spaceId, folder, entry.path, entry.digest];
      if (existing) identity.push(existing.note_id);
      const hash = sha(JSON.stringify(identity));
      linkTargets.set(entry.path, `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`);
    }
  }
  for (const entry of batch.rows) {
    const state = disposition(entry, byPath.get(receiptPath(entry.path)) ?? []);
    if (state === "duplicate" || (state === "changed" && !importChanged)) {
      onResult({ path: entry.path, status: "skipped", reason: state === "duplicate" ? "Already imported" : "Changed since import" });
      continue;
    }
    const staged = new Map<string, { id: string; name: string; stored: StoredOriginal; size: number }>();
    try {
      const { metadata, body } = readMarkdown(await readNoteMember(source.files.get(entry.path)!));
      const warnings = new Set(entry.warnings);
      const storedByDigest = new Map<string, StoredOriginal>();
      for (const path of entry.assets) {
        const member = source.files.get(path)!, name = posix.basename(path);
        try {
          const digest = batch.assetsByDigest.get(path)!.digest;
          // Admission can fail before the writer reads any bytes.
          const bytes = async function* () { yield* await member.open(); };
          const stored = storedByDigest.get(digest) ?? await storeOriginal(config, db, { spaceId: who.spaceId, chargedUserId: who.userId,
            kind: "upload", fileName: name, byteSize: member.size, bytes: bytes(), expectedDigest: digest });
          storedByDigest.set(digest, stored);
          staged.set(path, { id: randomUUID(), name, stored, size: member.size });
        } catch (error) {
          throw new HttpError(422, path + ": " + (error instanceof HttpError ? error.message : "Attachment could not be stored"));
        }
      }
      const noteId = linkTargets.get(entry.path)!;
      const targetId = (href: string) => {
        const target = relativeFile(entry.path, href);
        return target ? linkTargets.get(target) : undefined;
      };
      const doc = importMarkdownBody(body, href => {
        if (href.startsWith("[[")) {
          const label = href.slice(2, -2).split("|")[0]!.trim().toLowerCase();
          const matches = byTitle.get(label);
          const target = matches?.size === 1 && linkTargets.get([...matches][0]!);
          return target ? noteUrl(who.spaceId, target) : null;
        }
        const id = targetId(href);
        return id ? noteUrl(who.spaceId, id) : null;
      }, (href, label, image) => {
        const path = resolveAsset(entry.path, href), asset = path && staged.get(path);
        if (!asset) return null;
        const attrs = { fileId: asset.id, noteId, spaceId: who.spaceId };
        return attachmentNode(attrs, asset.name, asset.size, label, image && raster.has(asset.stored.mediaType));
      }, 0, warnings);
      let made: string[] = [];
      const outcome = await withNoteWrites(db, async scope => {
        const tx = scope.db;
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`markdown-import:${who.spaceId}:${who.userId}:${folder ?? ""}:${entry.path}`]);
        const projectId = await checkTarget(tx, who, folder, true);
        const current = disposition(entry, await receipts(tx, who, folder, [entry.path]));
        if (current === "duplicate" || current === "changed" && !importChanged) return current;
        const target = await folderForPath(tx, who, folder, entry.path), collectionId = target.id;
        made = target.made;
        const { type, tags, values, surplus } = classify(metadata, types, targetId);
        for (const [key, value] of surplus) {
          (doc.content as unknown[]).push({ type: "paragraph", content: [{ type: "text", text: `${key}: ${JSON.stringify(value)}` }] });
        }
        const liveType = type && await findNoteType(tx, who.spaceId, type.id, "FOR SHARE");
        const resolved = liveType?.active && liveType.revision === type?.revision ? liveType : undefined;
        if (!resolved) for (const value of Object.values(values)) value.local = true;
        if (Buffer.byteLength(JSON.stringify(values)) > 128_000) throw new HttpError(422, "Note properties exceed 128 KiB");
        await scope.create({ spaceId: who.spaceId, actor: { userId: who.userId }, offlineId: noteId, title: entry.title,
          visibility: "private", collectionId, primaryProjectId: projectId, noteTypeId: resolved?.id, propertyValues: values, doc, contentFormat: "prosemirror_json",
          installAttachments: async (tx, id) => {
            const assets = [...staged.values()];
            await recheckOriginalQuota(tx, config, who.userId, assets.map(asset => asset.stored));
            const placed = await placeOriginals(tx, assets.map(asset => ({ original: asset.stored, spaceId: who.spaceId,
              fileName: asset.name, endpointId: asset.id, file: null, holder: { userId: who.userId },
              chargedUserId: who.userId, createdByUserId: who.userId, originKind: "upload" })));
            for (const [index, asset] of assets.entries()) await addOriginalUse(tx, who.spaceId, placed[index]!,
              { kind: "note_attachment", id: asset.id, noteId: id, referencedAt: new Date().toISOString() }, who.userId);
          },
        });
        if (collectionId && isFolderHome(entry.path)) {
          // An imported Note is private. As the home of a folder that others already use it would keep them from having one.
          if (!ownSpace && !made.includes(collectionId) && !madeFolders.has(collectionId)) {
            warnings.add("The folder was there before the import, so its home note was added as an ordinary note");
          } else if (!await bindImportedHome(tx, who.spaceId, collectionId, noteId)) {
            warnings.add("The folder already has a home note, so this one was added beside it");
          }
        }
        if (tags.length) await manualTags(tx, who.spaceId, noteId, tags);
        await tx.query(`DELETE FROM note_markdown_imports r USING notes n, space_objects o
          WHERE r.space_id=$1 AND r.user_id=$2 AND r.destination=$3 AND r.path=$4 AND r.digest=$5
            AND n.space_id=r.space_id AND n.object_id=r.note_id AND o.space_id=n.space_id AND o.id=n.object_id
            AND (n.status='deleted' OR o.deleted_at IS NOT NULL)`, [who.spaceId, who.userId, folder ?? "", receiptPath(entry.path), entry.digest]);
        await tx.query(`INSERT INTO note_markdown_imports (note_id,space_id,user_id,destination,path,digest)
          VALUES ($1,$2,$3,$4,$5,$6)`, [noteId, who.spaceId, who.userId, folder ?? "", receiptPath(entry.path), entry.digest]);
        return "imported" as const;
      });
      for (const id of made) madeFolders.add(id);
      onResult(outcome === "imported" ? { path: entry.path, status: "imported", note_id: noteId, warnings: [...warnings] } :
        { path: entry.path, status: "skipped", reason: outcome === "duplicate" ? "Already imported" : "Changed since import" });
    } catch (error) {
      onResult({ path: entry.path, status: "failed", reason: error instanceof HttpError ? error.message : "Note could not be imported" });
    } finally {
      for (const ingest of new Set([...staged.values()].map(asset => asset.stored.ingestId))) await discardOriginal(db, ingest).catch(() => undefined);
    }
  }
}
