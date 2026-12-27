import {z} from 'zod';
import {IdSchema} from './common.js';
/** How many Projects one stream watches: the visible tabs of one browser share it. */
export const PROJECT_WATCH_LIMIT=32;
/** One watched Project, as `GET /api/v1/me/project-updates/stream?watch=` names it. */
export const projectWatch=(spaceId:string,projectId:string)=>`${spaceId}:${projectId}`;
const scope={space_id:IdSchema,project_id:IdSchema};
/**
 * A content-free invalidation; normal readers still enforce every content
 * gate. There is no per-keystroke payload or revision log.
 *
 * - `ready`: changes of this Project are heard from now on. The first frame of
 *   each watched Project, so a read that follows it misses nothing.
 * - `changed`: `project` — the Project's own facts, or who may read one of its
 *   conversations, moved; `conversations` — Room conversations the viewer reads
 *   whose messages, queue, discussion or title moved.
 * - `denied`: the viewer does not read this Project (any more). It is not
 *   watched further; the others go on.
 */
export const ProjectUpdateFrameSchema=z.discriminatedUnion('type',[
 z.object({type:z.literal('ready'),...scope}),
 z.object({type:z.literal('changed'),...scope,project:z.boolean(),conversations:z.array(IdSchema)}),
 z.object({type:z.literal('denied'),...scope}),
]);
export type ProjectUpdateFrame=z.infer<typeof ProjectUpdateFrameSchema>;
