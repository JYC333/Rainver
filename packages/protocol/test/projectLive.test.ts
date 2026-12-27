import {expect,it} from 'vitest';
import {ProjectUpdateFrameSchema} from '../src/index.js';
it('names only the Project, and the conversations of it that moved, in a live update',()=>{
 const project={space_id:'space-1',project_id:'project-1'},changed={type:'changed',...project,project:false,conversations:['session-1']};
 for(const frame of [{type:'ready',...project},{type:'denied',...project},changed])expect(ProjectUpdateFrameSchema.parse(frame)).toEqual(frame);
 for(const frame of [{type:'unknown',...project},{type:'ready'},{type:'changed',...project},{...changed,conversations:[3]}])expect(ProjectUpdateFrameSchema.safeParse(frame).success).toBe(false);
 // Content has no place in a frame: a reader never sees it.
 expect(ProjectUpdateFrameSchema.parse({...changed,content:'private',count:3})).toEqual(changed);
});
