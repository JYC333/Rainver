import {useCallback,useEffect,useRef,useState} from 'react'
import {registerInMemoryResidue,sessionEpoch} from '../../../lib/sessionResidue'
/** One page-owned request generation. Same-scope transient failures retain history;
 * permission failures and scope changes remove it, including A→B→A replies. */
export function useReadingResource<T>(key:string|null,read:(signal:AbortSignal)=>Promise<T>,options?:{pollWhile:(data:T)=>boolean}){
 const getter=useRef(read);getter.current=read
 const requested=useRef(0),[readRevision,setReadRevision]=useState(-1)
 const [revision,setRevision]=useState(0),[state,setState]=useState<{key:string|null;data:T|null;error:unknown;loading:boolean}>({key,data:null,error:null,loading:true})
 useEffect(()=>{if(key===null){setState({key,data:null,error:null,loading:false});return}const c=new AbortController(),epoch=sessionEpoch();setState(s=>({key,data:s.key===key?s.data:null,error:null,loading:true}));getter.current(c.signal).then(data=>{if(!c.signal.aborted&&epoch===sessionEpoch()){setState({key,data,error:null,loading:false});setReadRevision(revision)}}).catch(error=>{if(!c.signal.aborted&&epoch===sessionEpoch())setState(s=>({key,data:[401,403,404].includes(error?.status)?null:s.key===key?s.data:null,error,loading:false}))});const unregister=registerInMemoryResidue(()=>{c.abort();setState({key,data:null,error:null,loading:false})});return()=>{unregister();c.abort()}},[key,revision])
 const polling=state.key===key&&!state.loading&&state.data!==null&&!!options?.pollWhile(state.data)
 useEffect(()=>{if(!polling)return;const timer=setTimeout(()=>setRevision(++requested.current),5000);return()=>clearTimeout(timer)},[key,polling,state.data])
 const reloadWithRevision=useCallback(()=>{const next=++requested.current;setState(s=>({...s,loading:true}));setRevision(next);return next},[])
 const reload=useCallback(()=>{reloadWithRevision()},[reloadWithRevision])
 return {...(state.key===key?state:{data:null,error:null,loading:true}),readRevision,reload,reloadWithRevision}
}
export function useReadingAction(){
 const owner=useRef<object|null>(null),lock=useRef(false);const [busy,setBusy]=useState(false),[error,setError]=useState<unknown>(null)
 useEffect(()=>{const id={};owner.current=id;const unregister=registerInMemoryResidue(()=>{owner.current=null;lock.current=false;setBusy(false);setError(null)});return()=>{unregister();owner.current=null}},[])
 const isDenied = (failure: unknown) => [401, 403, 404].includes((failure as {status?: number})?.status ?? 0)
 const run = async (action: () => Promise<unknown>, done?: () => void | Promise<void>, recovery?: { onDenied?: () => Promise<void>; onFailure?: (failure: unknown) => void }) => {
   if (lock.current || !owner.current) return
   const id = owner.current, epoch = sessionEpoch()
   const active = () => owner.current === id && epoch === sessionEpoch()
   lock.current = true
   setBusy(true)
   setError(null)
   try {
     await action()
     if (active()) await done?.()
   } catch (failure) {
     if (active()) {
       setError(failure)
       recovery?.onFailure?.(failure)
       if (isDenied(failure)) await recovery?.onDenied?.()
     }
   } finally {
     if (active()) {
       lock.current = false
       setBusy(false)
     }
   }
 }
 return {busy, error, clearError: useCallback(() => setError(null), []), denied: isDenied(error), run}
}
