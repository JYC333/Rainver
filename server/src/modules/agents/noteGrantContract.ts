export type NoteGrant = { mode: 'off' | 'read' | 'write'; folder_id: string | null; revision: number }

export const personalNoteAgent = `a.agent_kind='standard' AND a.visibility='private' AND a.access_project_id IS NULL AND a.project_id IS NULL AND a.owner_user_id IS NOT NULL AND (a.source_role_id IS NULL OR position('.' in a.source_role_id)=0) AND EXISTS (SELECT 1 FROM spaces s WHERE s.id=a.space_id AND s.type='personal' AND s.created_by_user_id=a.owner_user_id)`
