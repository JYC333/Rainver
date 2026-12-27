import { authorizeJobEffect } from '../jobs/effectAuthority.js';
import { runKnowledgeReport } from '../knowledge/reportWork.js';
import { runMemoryReport } from '../memory/reportWork.js';
import { withQueryableTransaction, type Queryable, type SpaceUserIdentity } from '../routeUtils/common.js';
import { authorizeContextReport } from './contextReports.js';

export async function runContextReport(db:Queryable,i:SpaceUserIdentity,op:string,raw:unknown){
 // Consolidation owns a short transaction per activity. Its established
 // per-item proposal/provenance path is not wrapped in a second outer commit.
 if(op==='memory.consolidation.run'){
  await withQueryableTransaction(db,tx=>authorizeContextReport(tx,i,op,raw));
  return runMemoryReport(db,i,op,raw);
 }
 return withQueryableTransaction(db,async tx=>{
  await authorizeContextReport(tx,i,op,raw);
  await authorizeJobEffect(tx);
  return op.startsWith('knowledge.')?runKnowledgeReport(tx,i,op,raw):runMemoryReport(tx,i,op,raw);
 });
}
