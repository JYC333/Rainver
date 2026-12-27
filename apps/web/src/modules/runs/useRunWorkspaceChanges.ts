import {useCallback,useEffect,useMemo,useRef,useState} from 'react'
import type {WorkspaceChangeView} from '@rainver/protocol'
import type {RequestOptions} from '../../api/client'
import type {Run} from '../../types/api'
import i18n from '../../i18n'
import {errMsg} from '../../lib/utils'
import {useRunAccesses,useShownRuns} from './shownRuns'
import {mergeInProgress} from './WorkspaceMergeProgress'
import {TERMINAL_CHANGE_STATES,workspaceRunActive,type WorkspaceChangeEntryView} from './WorkspaceChangeList'

const POLL_MS=3000,MAX_POLLS=120,FORCED_POLLS=5
/** A read that has not answered by then is abandoned and reported as failed. */
export const WORKSPACE_READ_TIMEOUT_MS=20_000
/** Reading a batch that still awaits confirmation never stops; reads start at most this far apart. */
export const WORKSPACE_CONFIRM_MAX_INTERVAL_MS=30_000
const CONFIRM_FAST_READS=10

/**
 * Number of the newest workspace read started anywhere on this page. Every
 * read takes the next number, so a number recorded when something was
 * observed tells any summary, mounted then or later, which reads began after it.
 */
let readClock=0
export function workspaceReadClock(){return readClock}
class ReadTimeout extends Error{}

/**
 * Whether a batch, as one read reported it through the given Run, still
 * awaits the caller's confirmation. `readSeq` is the number of the latest
 * successful read of that Run, or undefined if there is none yet.
 */
export type WorkspaceAwaitingConfirmation=(change:WorkspaceChangeView,readSeq:number|undefined)=>boolean

/** What is known of one Run's batches: under which access to the Run, and by which successful read, if any yet. */
type RunFacts={readonly access:AbortSignal;readonly changes:readonly WorkspaceChangeView[];readonly seq?:number}
type Facts=Readonly<Record<string,RunFacts>>

/** Each batch once, through the first listed Run that reports it. */
function firstListings(runs:readonly Run[],byRun:Readonly<Record<string,readonly WorkspaceChangeView[]>>){
 const seen=new Set<string>(),out:{change:WorkspaceChangeView;run:Run}[]=[]
 for(const run of runs)for(const change of byRun[run.id]??[])if(!seen.has(change.change_set_id)){seen.add(change.change_set_id);out.push({change,run})}
 return out
}

export function workspaceEnabled(run:Run){return run.contract_snapshot_json?.execution_workspace_version===1||Boolean(run.workspace_changes?.length)}

/** Work whose server facts can still change without a person acting. */
export function workspaceChangePending(c:WorkspaceChangeView){
 return c.integration_detail?.continuation_active===true||c.state==='open'&&c.merge_check?.state==='checking'||Boolean(c.merge_blocker)&&['open','blocked'].includes(c.state)||Boolean(c.lifecycle&&['awaiting_release','cleanup'].includes(c.lifecycle.phase))||['ready','integrating'].includes(c.state)||c.state==='open'&&!c.source_commit&&c.workspace_state!=='blocked'
  ||TERMINAL_CHANGE_STATES.includes(c.state)&&['pending','running','retry_wait'].includes(c.cleanup_state)||c.retention?.state==='reclaiming'
}

/**
 * Each Run's bound batches, read through that Run and refreshed while they can
 * still change. A read failure is reported as such: it is never shown as "no
 * changes". The first Run listed keeps a batch several Runs share; it is
 * active while any of them is.
 *
 * Each read takes the next `workspaceReadClock()` number when it starts and
 * `readSeq` holds the number of each Run's latest successful read since the
 * Run set was last replaced, so a caller can wait for a read that began after
 * something it observed. Each is a read of the page's own Run (`ShownRuns`),
 * and what it said is kept with the access it was read under: a Run refused
 * to the page, by whoever asked, has no batches here from that moment, also
 * while other Runs are still being read, and is not asked for; once it may be
 * asked for again it is read at once, in step with the reads already going on.
 * Snapshots carried by the Runs themselves have no number. Each read is
 * abandoned after WORKSPACE_READ_TIMEOUT_MS and when the reader unmounts. Ordinary pending work is polled every POLL_MS for at most
 * MAX_POLLS reads. Batches `confirming.current` still awaits (those the
 * caller still waits to confirm) are not ordinary pending work: while any is,
 * reading continues without a limit, backing off until reads start at most
 * WORKSPACE_CONFIRM_MAX_INTERVAL_MS apart, a timed-out read included. Each
 * read decides what follows from its own result: a batch it confirms becomes
 * ordinary pending work if the server still reports it changing. The ordinary
 * limit applies to each batch, counting reads from when it last became
 * ordinary pending work, so a batch entering it gets its own MAX_POLLS reads
 * while one that remains such work is not restarted.
 * `reload` restarts both with an immediate read.
 */
export function useRunWorkspaceChanges(runs:readonly Run[],scope:RequestOptions,confirming?:{readonly current:WorkspaceAwaitingConfirmation}){
 const page=useShownRuns(scope)
 const enabledRuns=useMemo(()=>runs.filter(workspaceEnabled),[runs])
 const key=enabledRuns.map(run=>run.id).join(',')
 const accesses=useRunAccesses(page,useMemo(()=>key?key.split(','):[],[key]))
 const [facts,setFacts]=useState<Facts>({})
 const confirmingRef=useRef(confirming);confirmingRef.current=confirming
 const [failure,setFailure]=useState<string|null>(null)
 const [loaded,setLoaded]=useState(false)
 const [refresh,setRefresh]=useState(0)
 const forced=useRef(0)
 const quietRead=useRef<()=>void>(()=>{})
 const shownFrame=useRef<{key:string;page:object}|null>(null)
 /** The access each Run was last asked for under. */
 const askedUnder=useRef<ReadonlyMap<string,AbortSignal|null>>(new Map())
 const runsRef=useRef(enabledRuns);runsRef.current=enabledRuns
 // What the latest read left, so the read itself can judge what follows.
 const factsRef=useRef(facts)
 useEffect(()=>{
  let cancelled=false,timer:ReturnType<typeof setTimeout>|undefined,attempts=0,inFlight:AbortController|undefined,deadline:ReturnType<typeof setTimeout>|undefined
  let readOwed=false
  const current=runsRef.current
  // A different set of Runs, or another page of them, starts over; a refresh of the same
  // set keeps the stable frame (and an open summary) while it reads again.
  if(shownFrame.current?.key!==key||shownFrame.current.page!==page){
   shownFrame.current={key,page}
   factsRef.current=Object.fromEntries(current.flatMap(run=>{
    const access=page.access(run.id)
    return access&&page.admits(run)?[[run.id,{access,changes:run.workspace_changes??[]}]]:[]
   }))
   setFacts(factsRef.current);setFailure(null);setLoaded(current.length===0)
  }
  if(!current.length)return
  // Ordinary reads made for each batch since it last became ordinary pending
  // work. A batch that stays such work keeps its count, exhausted or not.
  let ordinaryReads=new Map<string,number>()
  async function load(){
   const seq=++readClock,startedAt=Date.now()
   // One timeout per read: it fails the read even if the request ignores the
   // abort, and is cancelled when the read settles or the reader goes away.
   const controller=new AbortController();inFlight=controller
   const timedOut=new Promise<never>((_,reject)=>{deadline=setTimeout(()=>{reject(new ReadTimeout());controller.abort()},WORKSPACE_READ_TIMEOUT_MS)})
   // Forward the conversation's abort for this read only, so unlimited
   // confirmation reading leaves no listeners behind.
   const forward=()=>controller.abort()
   scope.signal?.addEventListener('abort',forward,{once:true})
   const options={...scope,signal:controller.signal}
   const under=new Map(current.map(run=>[run.id,page.access(run.id)]))
   askedUnder.current=under
   const results=await Promise.all(current.map(async run=>{
    let read:Run|null=null
    try{await Promise.race([page.read(run.id,options,taken=>{read=taken}),timedOut]);return {run,read:read as Run|null,error:null}}
    catch(e){return {run,read:null,error:e instanceof ReadTimeout?i18n.t('workspace_ui.execution.read_timed_out'):errMsg(e)}}
   }))
   clearTimeout(deadline);inFlight=undefined;scope.signal?.removeEventListener('abort',forward)
   if(cancelled||scope.signal?.aborted)return
   // Keep the last read after a transient failure, including whether it still
   // needs polling. What was read under an access that has ended is not kept.
   const held=factsRef.current
   const next:Facts=Object.fromEntries(results.flatMap(({run,read})=>{
    const access=page.access(run.id),kept=held[run.id]
    if(!access)return []
    if(read&&access===under.get(run.id))return [[run.id,{access,changes:read.workspace_changes??[],seq}]]
    return kept?.access===access?[[run.id,kept]]:[]
   }))
   const nextByRun=Object.fromEntries(Object.entries(next).map(([id,known])=>[id,known.changes]))
   factsRef.current=next
   setFacts(next)
   setFailure(results.find(r=>r.error)?.error??null);setLoaded(true)
   attempts+=1
   // Judged on this read's result, not on what the caller last rendered: a
   // batch this read confirms is no longer awaited, whatever it still reports.
   const awaiting=confirmingRef.current?.current
   const waiting=new Set(awaiting?firstListings(current,nextByRun).filter(e=>awaiting(e.change,next[e.run.id]?.seq)).map(e=>e.change.change_set_id):[])
   const ordinary=new Set(Object.values(nextByRun).flat().filter(workspaceChangePending).map(c=>c.change_set_id).filter(id=>!waiting.has(id)))
   ordinaryReads=new Map([...ordinary].map(id=>[id,(ordinaryReads.get(id)??0)+1]))
   const polling=forced.current>0||[...ordinaryReads.values()].some(n=>n<MAX_POLLS)
   if(forced.current>0)forced.current-=1
   // A confirmation interval runs from when this read started, so one that
   // timed out is not followed by the full interval again.
   const confirmIn=Math.min(POLL_MS*2**Math.max(0,attempts-CONFIRM_FAST_READS),WORKSPACE_CONFIRM_MAX_INTERVAL_MS)-(Date.now()-startedAt)
   // A merge may outlast the ordinary limit; its times must not go on without its facts.
   const merging=Object.values(nextByRun).flat().some(mergeInProgress)
   const delays=[...polling?[POLL_MS]:merging?[WORKSPACE_CONFIRM_MAX_INTERVAL_MS]:[],...waiting.size?[Math.max(0,confirmIn)]:[]]
   if(readOwed){
    readOwed=false
    timer=setTimeout(()=>void load(),0)
   }else if(delays.length)timer=setTimeout(()=>void load(),Math.min(...delays))
  }
  quietRead.current=()=>{
   if(cancelled||scope.signal?.aborted)return
   if(inFlight){readOwed=true;return}
   clearTimeout(timer);void load()
  }
  void load()
  return()=>{cancelled=true;inFlight?.abort();clearTimeout(deadline);clearTimeout(timer)}
 },[key,refresh,scope,page])
 // A Run that may be asked for again, though its set stayed the same, is read now.
 useEffect(()=>{
  if(runsRef.current.some((run,index)=>accesses[index]&&askedUnder.current.get(run.id)!==accesses[index]))quietRead.current()
 },[accesses])
 // Only what was read under each Run's present access is shown.
 const known=useMemo(()=>Object.fromEntries(enabledRuns.flatMap((run,index)=>{
  const of=facts[run.id]
  return of&&of.access===accesses[index]?[[run.id,of]]:[]
 })) as Facts,[facts,enabledRuns,accesses])
 const entries=useMemo(()=>{
  const byRun=Object.fromEntries(Object.entries(known).map(([id,of])=>[id,of.changes]))
  // The batch is busy while any of its listed Runs works, not only the first.
  const active=new Set(enabledRuns.filter(run=>workspaceRunActive(run.status)).flatMap(run=>(byRun[run.id]??[]).map(c=>c.change_set_id)))
  return firstListings(enabledRuns,byRun).map(({change,run}):WorkspaceChangeEntryView=>({change,runId:run.id,runSucceeded:run.status==='succeeded',runActive:active.has(change.change_set_id)}))
 },[known,enabledRuns])
 const readSeq=useMemo<Readonly<Record<string,number|undefined>>>(()=>Object.fromEntries(Object.entries(known).map(([id,of])=>[id,of.seq])),[known])
 const error=accesses.includes(null)?i18n.t('agent_work.denied'):failure
 const revalidate=useCallback(()=>quietRead.current(),[])
 const reload=useCallback(()=>{forced.current=FORCED_POLLS;setRefresh(n=>n+1)},[])
 return {entries,error,loaded,reload,revalidate,enabled:enabledRuns.length>0,readSeq}
}
