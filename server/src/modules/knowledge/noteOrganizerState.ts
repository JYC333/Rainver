import type { MyNotesProject } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";

export interface NoteOrganizerState {
  favorites?: Record<string, boolean>;
  folders?: Record<string, Record<string, { removed: boolean; position: number }>>;
  projects?: Record<string, Partial<Pick<MyNotesProject, "collapsed" | "hidden" | "pinned" | "shortcut">>>;
}

export async function noteOrganizerState(db: Queryable, userId: string, write = false): Promise<NoteOrganizerState> {
  if (write) await db.query("INSERT INTO note_organizers (user_id) VALUES ($1) ON CONFLICT DO NOTHING", [userId]);
  const result = await db.query<{ state: NoteOrganizerState }>(
    `SELECT state FROM note_organizers WHERE user_id = $1 ${write ? "FOR UPDATE" : ""}`, [userId],
  );
  return result.rows[0]?.state ?? {};
}

export async function noteOrganizerSpaces(db: Queryable, userId: string) {
  const { rows } = await db.query<{ id: string; name: string; personal: boolean }>(
    `SELECT s.id, s.name, s.type = 'personal' AND m.role = 'owner' AS personal
       FROM spaces s JOIN space_memberships m ON m.space_id = s.id
      WHERE m.user_id = $1 AND m.status = 'active'
      ORDER BY s.name, s.id`, [userId],
  );
  return rows;
}
