import {useEffect, useId, useRef, useState} from 'react';
import {k, Notice, touch, useOperations, type Ctx, type NextTask} from './viewKit';
import type {Deadline, OverviewRecord} from './homeSchedule';

export type EvidenceDraft = {
  application:string; applicationRevision:number; note?:string; date?:string;
} & ({action:'create'} | {item:string; revision:number; action:'sent'|'confirmed'|'submission'});
type Props = {ctx:Ctx; record?:OverviewRecord; deadline?:Deadline; task?:NextTask; refresh:()=>void;
  /** The row's action is the one the page leads with. */
  lead?:boolean;
  snoozes?:Record<string,string>; editing:boolean; start:Start};
type Start=(draft:EvidenceDraft,button:HTMLButtonElement)=>void;

/** The one recorded step the person can take on an item from here, if any. */
export function itemAction(record?:OverviewRecord,d?:Deadline) {
  return d?.task_unavailable ? null : d?.settlement_pending ? 'settle_task' : d?.official_task_changed ? 'sync_official_date'
    : d?.kind==='supplement' && d.state==='waiting' ? 'confirmed'
    : d?.state==='action' ? d.kind==='supplement' ? 'sent'
      : ['application','funding'].includes(d.kind)
        ? record && ['planning','preparing','ready'].includes(record.status) &&
          (record.track==='funding' ? d.kind==='funding' && record.submission==='separate' : d.kind==='application') ? 'submission' : null
      : d.kind==='offer_reply' ? null : 'complete'
    : null;
}

/**
 * Mounted once in the person/project-scoped overview, outside every sorted list, and shown over the
 * page: it is in front of the person wherever in a long list they asked for it, and the list stays
 * where it was. Escape or a click outside closes an empty draft and asks first about a typed one.
 */
export function EvidenceEditor({ctx,draft,change,records,close,refresh}:{
  ctx:Ctx; draft:EvidenceDraft; change:(draft:EvidenceDraft)=>void; records?:OverviewRecord[]|null; close:()=>void; refresh:()=>void;
}) {
  const {Input,Button,Dialog,DialogContent,DialogTitle,DialogDescription,t}=ctx.ui;
  const {command,reason}=useOperations(ctx);
  const {note='',date=''}=draft;
  const inputId=useId();
  const [asking,setAsking]=useState(false);
  const asked=useRef(false);
  useEffect(()=>{
    if (asked.current && !asking) document.getElementById(inputId)?.focus();
    asked.current=asking;
  },[asking,inputId]);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const record=records?.find(r=>r.id===draft.application);
  const {DatePicker}=ctx.ui;
  const item=draft.action==='create' ? undefined : record?.items.find(d=>d.id===draft.item);
  const conflict=!record || record.archived || (draft.action==='create'
    ? record.revision!==draft.applicationRevision || !canCreate(record)
    : !item || item.revision!==draft.revision
    || itemAction(record,item)!==draft.action
    || (draft.action==='submission' && record.revision!==draft.applicationRevision));
  const save=async()=>{
    if (busy || conflict || !ctx.projectCanWrite || !note.trim()) return;
    setBusy(true);
    try {
      const data={application_id:draft.application,evidence:note.trim()};
      const result=draft.action==='create'
        ? await command('item.create',{...data,kind:'application',due_on:date,expected_revision:draft.applicationRevision})
        : draft.action==='submission'
        ? await command('application.record_submission',{...data,from_item:{item_id:draft.item,
            item_revision:draft.revision,application_revision:draft.applicationRevision}})
        : await command('item.update',{...data,item_id:draft.item,expected_revision:draft.revision,transition:draft.action});
      if (!('status' in result) || result.status!=='succeeded') throw result;
      close();
    } catch (err) { setError(reason(err)); }
    finally { setBusy(false); refresh(); }
  };
  const label=t(k(draft.action==='create'?'item_evidence':'desk_evidence'));
  return <Dialog open onOpenChange={()=>{
    if (busy) return;
    if (note.trim() || date) setAsking(value=>!value); else close();
  }}>
    <DialogContent showClose={false} onCloseAutoFocus={event=>event.preventDefault()}
      className="max-h-[calc(100dvh-2rem)] space-y-3 overflow-y-auto p-4 text-sm max-md:w-[calc(100%-2rem)] sm:p-6">
      <DialogTitle className="break-words">{[t(k(draft.action==='create'?'desk_create':draft.action==='submission'?'desk_receipt':'item_transition.'+draft.action)),
        item?.label].filter(Boolean).join(' · ')}</DialogTitle>
      <DialogDescription className="break-words">{[record?.institution,record?.program].filter(Boolean).join(' · ')}</DialogDescription>
      {draft.action==='create' && <>
        <p>{t(k('desk_verify'))}</p>
        <DatePicker ariaLabel={t(k('due_on'))} value={date} onChange={value=>change({...draft,date:value})} disabled={busy} triggerClassName={touch}/>
      </>}
      <Input id={inputId} autoFocus className={touch} aria-label={label} placeholder={label}
        maxLength={1000} disabled={busy} value={note} onChange={e=>change({...draft,note:e.target.value})}/>
      {(error || conflict || !ctx.projectCanWrite) && <p role="alert" className="text-destructive">
        {/* Once the record is known to have moved on, "try again" would be the wrong advice. */}
        {(!(records && conflict) && error) || t(k(records?'desk_conflict':'overview_load_failed'))}
      </p>}
      {asking ? <div className="space-y-2">
        <p role="alert">{t(k('desk_unsaved'))}</p>
        <div className="flex flex-wrap gap-2">
          <Button autoFocus className={touch} size="sm" variant="outline" onClick={()=>setAsking(false)}>{t(k('desk_keep'))}</Button>
          <Button className={touch} size="sm" variant="destructive" onClick={close}>{t(k('desk_discard'))}</Button>
        </div>
      </div> : <div className="flex flex-wrap gap-2">
        <Button className={touch} size="sm" disabled={busy || conflict || !ctx.projectCanWrite || !note.trim() || (draft.action==='create' && !date)} onClick={()=>void save()}>{t(k(draft.action==='create'?'desk_create':'desk_save'))}</Button>
        <Button className={touch} size="sm" variant="ghost" disabled={busy} onClick={close}>{t(k('desk_discard'))}</Button>
      </div>}
    </DialogContent>
  </Dialog>;
}

export function WorkActions({ctx, record, deadline:d, task, refresh, snoozes, editing, start, lead}:Props) {
  const {Button, t, formatInstant} = ctx.ui;
  const {command,reason} = useOperations(ctx);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const until = d && snoozes?.[d.id];
  const paused = until && Date.parse(until)>Date.now();
  const action = !d && task && ctx.ui.completeProjectTask ? 'complete' : itemAction(record,d);
  const evidence = action==='sent' || action==='confirmed' || action==='submission';
  const save = async (snooze=false) => {
    setBusy(true);
    setError('');
    try {
      if (snooze && d) {
        const result = await command('reminder.update',{item_id:d.id,snooze_hours:paused?0:24});
        if (!('status' in result) || result.status!=='succeeded') throw result;
      } else if (d && record && action && !evidence) {
        const result = await command('item.update',{application_id:record.id,item_id:d.id,expected_revision:d.revision,transition:action});
        if (!('status' in result) || result.status!=='succeeded') throw result;
      } else if (task && !d) await ctx.ui.completeProjectTask?.(task.id);
      refresh();
    } catch (err) {
      setError(reason(err));
      refresh();
    } finally { setBusy(false); }
  };
  const snooze = t(k(paused?'remind_item_resume':'remind_item_pause'));
  return <>
    {d && snoozes && !['done','cancelled'].includes(d.state) && <>
      {paused && <span className="text-xs text-muted-foreground">{t(k('remind_until'))} {formatInstant(until)}</span>}
      <Button className={touch} size="sm" variant="ghost" disabled={busy} aria-label={snooze} title={snooze} onClick={()=>void save(true)}>
        {t(k(paused?'remind_resume':'remind_later'))}
      </Button>
    </>}
    {action && ctx.projectCanWrite && <Button className={touch} size="sm" variant={lead?'default':'outline'}
      disabled={busy || editing} onClick={event=>{
        if (!evidence) return void save();
        if (record?.revision && d?.revision) start({application:record.id,item:d.id,revision:d.revision,applicationRevision:record.revision,action},event.currentTarget);
      }}>
      {t(k(action==='submission'?'desk_receipt':'item_transition.'+action))}
    </Button>}
    {error && <span role="alert" className="basis-full text-xs text-destructive">{error}</span>}
  </>;
}

function canCreate(record:OverviewRecord) {
  return !record.archived && !record.opportunity_closed && record.track!=='funding'
    && ['planning','preparing','ready'].includes(record.status)
    && !record.items.some(d=>d.kind==='application' && (d.task_id || d.task_unavailable || d.state!=='action'));
}

// Translate known system events only. Never render a stored title or body,
// which may include an application name that is no longer visible.
const notices = new Map([
  ['Official PhD deadline changed','desk_change'],
  ['PhD opportunity closed or withdrawn','desk_closed'],
  ['Application follow-up search','desk_follow'],
  ['Application verification delayed','desk_delay'],
  ['Pending application checks cancelled','desk_checks_cancelled'],
  ['Official page check restored','desk_restored'],
  ['Official page check incomplete','desk_failed'],
  ['PhD opportunity search paused','desk_paused'],
  ['Verify conflicting official dates','desk_dates'],
  ['Application action requested','desk_request'],
  ['Application still due','desk_pending'],
  ['PhD application deadline coming up','desk_due'],
  ['Shared application due','desk_shared'],
  ['PhD interview coming up','desk_interview'],
  ['PhD meeting coming up','desk_meeting'],
  ['Weekly application review','desk_week'],
  ['Daily application summary','desk_daily'],
  ['Check the linked application task','desk_linked'],
  ['Application follow-up needs review','desk_check_next'],
]);

type Reminders = Awaited<ReturnType<NonNullable<Ctx['ui']['loadReminders']>>>;
/** The person's unread reminders, read again each minute and when the page is shown. Reading them here never marks them. */
export function useReminders({ui}:Ctx, revision:number) {
  const {loadReminders} = ui;
  const [rows,setRows] = useState<Reminders>();
  const [reload,setReload] = useState(0);
  const [error,setError] = useState(false);
  useEffect(()=>{
    let live=true;
    let generation=0;
    const read = () => {
      if (!loadReminders || document.hidden) return;
      const seq=++generation;
      void loadReminders().then(value=>{
        if (live && seq===generation) {setRows(value);setError(false);}
      },()=>{if(live && seq===generation){setRows([]);setError(true);}});
    };
    read();
    const timer=window.setInterval(read,60000);
    window.addEventListener('focus',read);
    return ()=>{live=false;window.clearInterval(timer);window.removeEventListener('focus',read);};
  },[loadReminders,reload,revision]);
  return {rows,error,setError,reload:()=>setReload(n=>n+1)};
}

export function Unread({ctx,records,tasks,start,editing,reminders:{rows=[],error,setError,reload}}:{
  ctx:Ctx; records:OverviewRecord[]; tasks:NextTask[]; editing:boolean; start:Start;
  reminders:ReturnType<typeof useReminders>;
}) {
  const {t,Button,EntryLink,WorkList,WorkRow} = ctx.ui;
  const [busy,setBusy] = useState(false);
  const groups=new Map<string,Reminders>();
  for(const row of rows) {
    const id=row.application ?? records.find(a=>a.items.some(d=>d.task_id===row.task))?.id;
    const key=id ?? row.task ?? row.id;
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key)!.push(row);
  }
  return <section className="space-y-3" aria-label={t(k('desk_unread'))}>
    {error && <><Notice tone="alert" text={t(k('load_failed'))}/><Button size="sm" variant="outline" className={touch} onClick={reload}>{t(k('retry'))}</Button></>}
    {!error && !groups.size && <Notice text={t(k('desk_unread_empty'))}/>}
    {groups.size>0 && <WorkList limit={10}>{[...groups].map(([id,group])=>{
      const a=records.find(r=>r.id===id);
      const task=tasks.find(r=>r.id===id);
      const followUp = group.some(row=>row.search?.startsWith('?batch=') && row.application===a?.id);
      const labels=group.map(row=>{
        const key=notices.get(row.title.split(' · ')[0]) ?? (row.task?'desk_task':row.search?'desk_match':'desk_notice');
        const label=t(k(key));
        return <span key={row.id} className="flex flex-wrap items-center gap-x-2">
          {row.search ? <EntryLink entry="opportunities" search={row.search}>{label}</EntryLink> : <span>{label}</span>}
          <time className="text-xs font-normal text-muted-foreground" dateTime={row.at}>{ctx.ui.formatInstant(row.at)}</time>
        </span>;
      });
      return <WorkRow key={id} tone="schedule" stack title={labels}
        basis={a ? <EntryLink entry="board" className="hover:underline" search={'?record='+encodeURIComponent(id)}>{a.institution} · {a.program}</EntryLink> : task?.title}
        actions={<>
          {followUp && a?.revision && canCreate(a) && ctx.projectCanWrite && <Button className={touch} size="sm" variant="outline"
            disabled={editing} onClick={event=>start({application:a.id,applicationRevision:a.revision!,action:'create'},event.currentTarget)}>{t(k('desk_create'))}</Button>}
          <Button size="sm" variant="outline" className={touch} disabled={busy} onClick={async()=>{
            setBusy(true);
            try {for(const row of group) await row.markRead();reload();}
            catch {setError(true);} finally {setBusy(false);}
          }}>{t(k('desk_read'))}{group.length>1 && ` (${group.length})`}</Button>
        </>}/>;
    })}</WorkList>}
  </section>;
}
