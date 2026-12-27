import type { RetrievalObjectType } from '@rainver/protocol';

export type ReleaseRef={object_type:RetrievalObjectType;object_id:string;publication_id?:string;source_draft_version?:number};

export function projectSummaryPublication(value:Record<string,unknown>) {
 const {object_id,publication_id,source_draft_version}=value;
 if(typeof object_id!=='string'||!object_id.trim()||object_id.includes(':')
   ||typeof publication_id!=='string'||!publication_id.trim()||publication_id.includes(':')
   ||typeof source_draft_version!=='number'||!Number.isSafeInteger(source_draft_version)||source_draft_version<1
   ||source_draft_version>2147483647)return null;
 return {publication_id,source_draft_version};
}

export function releaseRefKey(ref:ReleaseRef):string {
 return JSON.stringify([ref.object_type,ref.object_id,ref.publication_id,ref.source_draft_version]);
}
