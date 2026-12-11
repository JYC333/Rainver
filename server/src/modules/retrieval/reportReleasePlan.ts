import {isOperationTransaction} from '../../db/operationTransaction.js';
import {transactionBoundaryKey} from '../../db/tx.js';
import type {Queryable} from '../routeUtils/common.js';

type ReportReleasePlan={refs:Set<string>;incompleteSummaryIds:ReadonlySet<string>};
const plans=new WeakMap<object,ReportReleasePlan>();
// An operation port has its own lifetime. An ordinary PoolClient is reusable.
const planKey=(db:Queryable)=>isOperationTransaction(db)?db:transactionBoundaryKey(db);

/** This transaction's discovery ledger grants no access; owner gates still run. */
export function getReportReleasePlan(db:Queryable):ReportReleasePlan|undefined{
 const key=planKey(db);
 return key?plans.get(key):undefined;
}

export function sealReportReleasePlan(db:Queryable,plan:ReportReleasePlan):void{
 const key=planKey(db);
 if(!key)throw new Error('A report release plan requires a managed transaction');
 plans.set(key,plan);
}

/** Called only after the canonical writer's INSERT succeeds, including within
 * a host savepoint. Reused existing rows never enter through this path. */
export function noteReportOutput(db:Queryable,type:'artifact'|'proposal',id:string){
 getReportReleasePlan(db)?.refs.add(type+':'+id);
}
