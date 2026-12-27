import type {WorkspaceMergeProgress} from '@rainver/protocol';
import {objectValue} from '../routeUtils/common.js';
import {RECEIPT,RECEIPT_MAX_AGE_MS,type VerificationReceipt} from './workspaceAutomaticMerge.js';

/**
 * What a person sees of a merge they clicked: which step it is in, since when,
 * what it waits for and why it started over (hosts.md, "Progress of a merge").
 * The record only describes; no admission, reuse or publication reads it.
 */
const RECORD='merge_steps';
type Step=WorkspaceMergeProgress['steps'][number]['step'];
type Waiting=NonNullable<WorkspaceMergeProgress['waiting']>;
type Recovery=NonNullable<WorkspaceMergeProgress['recovery']>;
type AgentReason=NonNullable<WorkspaceMergeProgress['agent_reason']>;
interface StoredMergeSteps {
 clicked_at:string;steps:{step:Step;at:string}[];
 /** Kinds of the declared commands in order; how many passed is read from the engine's own receipt. */
 checks?:string[];check?:{position:number;since:string};waiting?:Waiting;recovery?:Recovery;agent_reason?:AgentReason;
}
const stored=(detail:Record<string,unknown>|null|undefined)=>{const r=detail?.[RECORD] as StoredMergeSteps|undefined;return r&&typeof r.clicked_at==='string'&&Array.isArray(r.steps)?r:null;};
const now=()=>new Date().toISOString();

/** A new click. */
export const mergeStepsOfClick=(carrier:'system'|'agent')=>({[RECORD]:{clicked_at:now(),steps:[{step:carrier==='agent'?'agent':'queued',at:now()}]} satisfies StoredMergeSteps});

/** The same click goes on with a new round: its steps begin again, the reason and the time of the click stay. */
export function nextMergeRound(detail:Record<string,unknown>,round:{carrier?:'system'|'agent';recovery?:Omit<Recovery,'at'>;agent_reason?:AgentReason}={}):Record<string,unknown>{
 const record=stored(detail);
 if(!record)return {};
 const recovery=round.recovery?{...round.recovery,at:now()}:record.recovery;
 return {[RECORD]:{clicked_at:record.clicked_at,steps:[{step:round.carrier==='agent'?'agent':'queued',at:now()}],...(recovery?{recovery}:{}),...(round.agent_reason?{agent_reason:round.agent_reason}:{})} satisfies StoredMergeSteps};
}
export const keptMergeSteps=(detail:Record<string,unknown>|null|undefined)=>stored(detail)?{[RECORD]:detail![RECORD]}:{};

/** The step the Job is about to do. Asked again for the same step, its time goes on. Null when nobody clicked. */
export function atMergeStep(detail:Record<string,unknown>,step:Step,checks?:string[]):Record<string,unknown>|null{
 const record=stored(detail);
 if(!record)return null;
 // Trying the same step again is still the same wait; it is over once the merge gets further.
 const again=record.steps.at(-1)?.step===step,{waiting,...rest}=record;
 return {[RECORD]:{...rest,...(again&&waiting?{waiting}:{}),...(checks?{checks}:{}),steps:again?record.steps:[...record.steps.filter(s=>s.step!==step),{step,at:now()}]}};
}
/** The Host is asked for the command at this position; asked again after an interruption it is still the same one. */
export function atMergeCheck(detail:Record<string,unknown>,position:number):Record<string,unknown>|null{
 const record=stored(detail);
 if(!record)return null;
 const {waiting:_,...rest}=record;
 return {[RECORD]:{...rest,check:record.check?.position===position?record.check:{position,since:now()}}};
}

/** What a deferred Job waits for, by the code it defers with. Codes that only hand over to the next round say nothing here. */
const waitingFor=(code:string):Waiting['reason']|null=>code==='integration_verification_unanswered'?'check_result'
 :code==='integration_preverification_finishing'?'earlier_check'
 :/host_offline|host_disconnected|host_timeout|timeout/.test(code)?'host':/busy|main_checked_out_elsewhere/.test(code)?'target':null;
export function mergeWaits(detail:Record<string,unknown>,code:string):Record<string,unknown>|null{
 const record=stored(detail),reason=waitingFor(code);
 if(!record||!reason)return null;
 return {[RECORD]:{...record,waiting:{reason,since:record.waiting?.reason===reason?record.waiting.since:now()}}};
}

const KINDS=new Set(['command','test','lint','typecheck']);
/** Reads the private detail before the reader strips it. Step names, kinds, counts and times only: no command, path, output or Run. */
export function mergeProgressView(raw:unknown,row:{state:unknown;attempt_id:unknown;ended_at:unknown;as_of:unknown}):WorkspaceMergeProgress|null{
 const detail=objectValue(raw),record=stored(detail);
 if(!record||!['ready','integrating','blocked','integrated','no_changes'].includes(String(row.state)))return null;
 const active=row.state==='ready'||row.state==='integrating'||detail.continuation_active===true,ended=active||typeof row.ended_at!=='string'?null:row.ended_at;
 const receipt=detail[RECEIPT] as VerificationReceipt|undefined,coverage=objectValue(objectValue(detail.verification).coverage);
 const current=record.steps.at(-1)?.step,kinds=record.checks?.map(kind=>KINDS.has(kind)?kind:'command') as NonNullable<WorkspaceMergeProgress['checks']>['kinds']|undefined;
 let checks:WorkspaceMergeProgress['checks']=null;
 if(kinds){
  const verified=typeof coverage.commands==='number'&&(current==='publish'||!active);
  // Only what the engine recorded in this very candidate counts, and only while it still would for the merge.
  const counts=receipt?.attempt_id===row.attempt_id&&Array.isArray(receipt?.passed)&&(!active||Date.now()-Date.parse(receipt.at)<RECEIPT_MAX_AGE_MS);
  const passed=verified?kinds.length:counts?Math.min(receipt!.passed.length,kinds.length):0;
  const running=active&&current==='verify'&&counts&&Boolean(receipt!.started)&&passed<kinds.length&&record.waiting?.reason!=='check_result';
  checks={kinds,passed,reused:verified&&typeof coverage.reused==='number'?coverage.reused:null,running_since:running?record.check?.since??null:null};
 }
 return {
  as_of:String(row.as_of),clicked_at:record.clicked_at,ended_at:ended,
  steps:record.steps.map(({step,at},i)=>({step,started_at:at,ended_at:record.steps[i+1]?.at??ended})),
  checks,waiting:active?record.waiting??null:null,recovery:record.recovery??null,agent_reason:record.agent_reason??null,
 };
}
