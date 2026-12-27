import { removeAgentNoteDerivatives } from "./notePrivacyCleanup.js";
import { randomUUID } from "node:crypto";
import { NoteDate, type NoteType } from "@rainver/protocol";
import { seedNoteTypes } from "../../db/noteTypeSeeds.js";
import { isSpaceOwnerOrAdmin } from "../access/roles.js";
import { lockSpaceRole, SpaceCommandError } from "../spaces/roleLock.js";
import { HttpError, withQueryableTransaction, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { checkPayload, validateBody } from "./noteBodyValidation.js";

export async function listNoteTypes(db: Queryable, identity: SpaceUserIdentity) {
  const { rows } = await db.query<{ role: string }>(`SELECT role FROM space_memberships
    WHERE space_id=$1 AND user_id=$2 AND status='active'`, [identity.spaceId, identity.userId]);
  if (!rows[0]) throw new HttpError(404, "Space not found");
  await seedNoteTypes(db, identity.spaceId);
  const types = await db.query<NoteType>("SELECT * FROM note_types WHERE space_id=$1 ORDER BY name,id", [identity.spaceId]);
  return { items: types.rows, can_manage: isSpaceOwnerOrAdmin(rows[0].role) };
}

export async function findNoteType(db: Queryable, spaceId: string, id: string | null, lock = "") {
  if (!id) return null;
  return (await db.query<NoteType>(`SELECT * FROM note_types WHERE space_id=$1 AND id=$2 ${lock}`, [spaceId, id])).rows[0] ?? null;
}

export type TypeInput = Omit<NoteType, "id" | "space_id" | "builtin" | "revision"> & {
  expected_revision?: number;
  confirm_private?: boolean;
};

export async function saveNoteType(db: Queryable, identity: SpaceUserIdentity, id: string | null, input: TypeInput) {
  if (Buffer.byteLength(JSON.stringify(input)) > 384_000) throw new HttpError(422, "Note type is too large");
  const templates = input.templates.map(template => {
    checkPayload(template.body);
    if (template.body.type !== "doc") throw new HttpError(422, "Invalid template body");
    // A reusable template carries its own text, never a live embed or a Note-owned file.
    const body = validateBody(template.body);
    function containsBoundBlock(value: unknown): boolean {
      if (!value || typeof value !== "object") return false;
      const node = value as Record<string, unknown>;
      return ["noteBlockReference", "notePointer", "readingExcerpt", "image", "noteAttachment", "noteTaskLink"].includes(String(node.type)) ||
        (Array.isArray(node.content) && node.content.some(containsBoundBlock));
    }
    if (containsBoundBlock(body)) throw new HttpError(422, "Template contains a reference bound to another document");
    for (const [propertyId, value] of Object.entries(template.values)) {
      const definition = input.properties.find(property => property.id === propertyId);
      if (!definition || definition.kind === "note" || !validNotePropertyValue(definition, value)) {
        throw new HttpError(422, "Invalid template property value");
      }
    }
    return { ...template, body };
  });
  return withQueryableTransaction(db, async tx => {
    try {
      if (!isSpaceOwnerOrAdmin(await lockSpaceRole(tx, identity.spaceId, identity.userId))) {
        throw new HttpError(403, "Space administrators manage Note types");
      }
    } catch (error) {
      if (error instanceof SpaceCommandError) throw new HttpError(error.statusCode, error.message);
      throw error;
    }
    const current = await findNoteType(tx, identity.spaceId, id, "FOR UPDATE");
    if (id && !current) throw new HttpError(404, "Note type not found");
    if (current && current.revision !== input.expected_revision) throw new HttpError(409, "The type changed. Reload and try again.");
    if (current && current.agent_private !== input.agent_private) {
      if (!input.confirm_private) throw new HttpError(409, "Confirm how this changes Agent access to existing Notes");
      if (!input.agent_private && (await tx.query("SELECT 1 FROM notes WHERE space_id=$1 AND note_type_id=$2 LIMIT 1", [identity.spaceId, id])).rows.length) {
        throw new HttpError(409, "Notes still use this private type, including archived notes and notes in Trash. Owners must restore any notes in Trash and confirm moving their notes to another type.");
      }
    }
    const args = [id ?? randomUUID(), identity.spaceId, input.name, input.name_zh ?? null, input.display_mode,
      input.agent_private, input.active, JSON.stringify(input.properties), JSON.stringify(templates)];
    const row = current
      ? await tx.query<NoteType>(`UPDATE note_types SET name=$3,name_zh=$4,display_mode=$5,agent_private=$6,active=$7,
           properties=$8::jsonb,templates=$9::jsonb,revision=revision+1 WHERE id=$1 AND space_id=$2 RETURNING *`, args)
      : await tx.query<NoteType>(`INSERT INTO note_types(id,space_id,name,name_zh,display_mode,agent_private,active,properties,templates)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb) RETURNING *`, args);
    if (current && !current.agent_private && input.agent_private) {
      await removeAgentNoteDerivatives(tx, identity.spaceId, { typeId: current.id });
    }
    return row.rows[0]!;
  });
}

export function validNotePropertyValue(def: NoteType["properties"][number], value: unknown): boolean {
  if (value === null) return true;
  switch (def.kind) {
    case "text": return typeof value === "string" && value.length <= 4000;
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "checkbox": return typeof value === "boolean";
    case "date": return NoteDate.safeParse(value).success;
    case "note": return typeof value === "string" && value.length >= 1 && value.length <= 36;
    case "url":
      if (typeof value !== "string" || value.length > 2048 || value.trim() !== value) return false;
      try { return ["http:", "https:"].includes(new URL(value).protocol); }
      catch { return false; }
    case "select": return def.options?.some(option => option.id === value) ?? false;
    case "multi_select": return Array.isArray(value) && value.length <= 40 &&
      value.length === new Set(value).size && value.every(id => def.options?.some(option => option.id === id));
  }
}
