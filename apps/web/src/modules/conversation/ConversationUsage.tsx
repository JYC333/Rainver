import { QuotaReset, hostTiming, timeSummary, useQuotaClock, useResetCacheRead } from '../usage/QuotaProgress'
import { waitsForClaudeRun } from '../usage/claudeUsage'
import {useCallback,useEffect,useMemo,useRef,useState} from 'react'
import type {ApiPlanUsageSnapshot,ConversationPlanSource,ConversationSubscriptionLogin,ConversationQuotaDisplayWindow,RoomConversationQuota} from '@rainver/protocol'
import {useAppTranslation} from '../../i18n'
import {Button} from '../../components/ui/button'
import {Popover,PopoverContent,PopoverTrigger} from '../../components/ui/popover'
import {Dialog,DialogContent,DialogTitle,DialogDescription,DialogTrigger} from '../../components/ui/dialog'
import {SpaceLink} from '../../core/spaceNav'
import {hostsApi,type RequestOptions} from '../../api/client'
import {planSourceChanged} from '../../api/providers'
import {scopedUserStorageKey} from '../../lib/sessionResidue'
import {errMsg} from '../../lib/utils'
import {readingFreshness} from './quotaDismissal'
import {formatDateTime} from '../../i18n/format'
import {planWindows,readPlanUsage,readingMatches} from './conversationPlanUsage'

type Login=ConversationSubscriptionLogin
type Window=ConversationQuotaDisplayWindow
export function usageAccounts(logins:Login[]){
  const groups=new Map<string,{key:string;label:string;labels:Set<string>;agents:Set<string>;windows:Map<string,Window>;target:Login['refresh_target']}>()
  for(const login of logins){
    const key=login.pool_key??login.login_key
    let group=groups.get(key)
    if(!group){group={key,label:login.account_label,labels:new Set(),agents:new Set(),windows:new Map(),target:login.refresh_target};groups.set(key,group)}
    group.labels.add(login.account_label)
    for(const agent of login.agent_ids??[])group.agents.add(agent)
    group.target??=login.refresh_target
    for(const window of login.display_windows??(login.windows??(login.window?[{...login.window,checked_at:login.checked_at}]:[])).map(w=>({id:w.kind,label:w.kind,group:'account' as const,utilization:w.utilization,resets:w.resets_at,checked_at:w.checked_at}))){
      const old=group.windows.get(window.id)
      if(!old || Date.parse(window.checked_at??'')>Date.parse(old.checked_at??'') || (!old.checked_at&&window.checked_at))group.windows.set(window.id,window)
    }
  }
  return [...groups.values()].map(group=>({...group,label:[...group.labels].sort().join(' / '),plan:undefined as ConversationPlanSource|undefined}))
}

/** A plan source's reading slot: its connection at its current revision (another key or grant is another slot). */
export const planReadingKey=(source:Pick<ConversationPlanSource,'provider_id'|'revision'>)=>`${source.provider_id??''}\u0000${source.revision??''}`
/** The viewer's API plan sources as account rows, one per connection, with the latest reading of its current revision taken in this view. */
export function planAccounts(sources:ConversationPlanSource[],readings:Record<string,{snapshot?:ApiPlanUsageSnapshot}>):ReturnType<typeof usageAccounts>{
  return sources.map(source=>{
    const kept=source.state==='available'&&source.provider_id?readings[planReadingKey(source)]?.snapshot:undefined
    const snapshot=kept&&readingMatches(kept,source.revision)?kept:undefined
    return {key:`plan:${source.key}`,label:source.label,labels:new Set([source.label]),agents:new Set(source.agent_ids),
      windows:new Map((snapshot?planWindows(snapshot):[]).map(window=>[window.id,window])),target:undefined,plan:source}
  })
}

/** A stroke twice the inner radius fills the sector all the way to its centre. */
export function UsageRing({ value, elapsed }: { value: number | null; elapsed?: number | null }) {
  const pct = Math.min(100, Math.max(0, value ?? 0))
  return <svg aria-hidden="true" viewBox="0 0 24 24" className={`size-6 shrink-0 -rotate-90 ${value === null ? 'text-muted-foreground' : pct >= 90 ? 'text-destructive' : pct >= 70 ? 'text-warning' : 'text-primary'}`}>
    <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" strokeWidth="2.5" className="opacity-20"/>
    {value !== null && pct > 0 && <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" strokeWidth="2.5"
      pathLength="100" strokeDasharray={`${pct} 100`} />}
    {elapsed != null && <g className="text-quota-time">
      <circle cx="12" cy="12" r="7" fill="currentColor" className="opacity-15" />
      <circle cx="12" cy="12" r="3.5" fill="none" stroke="currentColor" strokeWidth="7"
        pathLength="100" strokeDasharray={`${elapsed} 100`} />
    </g>}
  </svg>
}

export function ConversationUsage({quota,selectedAgents,agents,scope,userId,onRefresh}:{quota:RoomConversationQuota|null;selectedAgents:string[];agents:Array<{id:string;name:string}>;scope:RequestOptions;userId:string;onRefresh:()=>void}){
  const {t}=useAppTranslation()
  const now = useQuotaClock()
  const [open,setOpen]=useState(false),[mobile,setMobile]=useState(false)
  const [refreshes,setRefreshes]=useState<Record<string,{busy:boolean;error?:string}>>({})
  // Plan readings belong to this mount: it is keyed by viewer, Space, Room and conversation, so a switch starts empty and late answers are dropped.
  // Each slot is one connection at one revision (`planReadingKey`): a new key or a restored grant starts an empty slot, so the old reading is never shown for it.
  const [plans,setPlans]=useState<Record<string,{snapshot?:ApiPlanUsageSnapshot;busy?:boolean;failed?:boolean}>>({})
  const alive=useRef(true),planStarted=useRef(new Set<string>()),refreshQuota=useRef(onRefresh)
  refreshQuota.current=onRefresh
  useEffect(()=>{alive.current=true;return()=>{alive.current=false}},[])
  const planSpace=scope.spaceId??''
  const queryPlan=useCallback((source:{provider_id:string;revision?:string},force:boolean)=>{
    if(!userId||!planSpace)return
    const slot=planReadingKey(source)
    setPlans(previous=>({...previous,[slot]:{...previous[slot],busy:true,failed:false}}))
    readPlanUsage({userId,spaceId:planSpace,providerId:source.provider_id,revision:source.revision,force}).then(
      snapshot=>{
        if(!alive.current)return
        setPlans(previous=>({...previous,[slot]:{snapshot,busy:false}}))
        // Taken with a newer revision than this view knows: re-read the conversation's sources (no vendor call); the new slot reuses this reading.
        if(!readingMatches(snapshot,source.revision))refreshQuota.current()
      },
      error=>{
        if(!alive.current)return
        setPlans(previous=>({...previous,[slot]:{busy:false,failed:true}}))
        // The connection moved during this view's own read: re-read the sources (no vendor call) so a new revision gets its own slot.
        if(planSourceChanged(error))refreshQuota.current()
      })
  },[userId,planSpace])
  const planSlots=(quota?.plan_sources??[]).flatMap(source=>source.state==='available'&&source.provider_id?[planReadingKey(source)]:[]).sort().join('\u0001')
  // Entering the conversation reads each plan connection once per revision; later quota re-reads do not ask the vendor again.
  // A source that leaves and comes back is read again (the tab's young reading is reused, so this does not ask the vendor either).
  useEffect(()=>{
    const current=new Set(planSlots?planSlots.split('\u0001'):[])
    for(const slot of [...planStarted.current])if(!current.has(slot))planStarted.current.delete(slot)
    for(const slot of current){
      if(planStarted.current.has(slot))continue
      planStarted.current.add(slot)
      const [provider_id,revision]=slot.split('\u0000')
      queryPlan({provider_id,revision:revision||undefined},false)
    }
  },[planSlots,queryPlan])
  const pref=scopedUserStorageKey('quota-numbers',userId,scope.spaceId??'')
  const [numbers,setNumbers]=useState(()=>{try{return sessionStorage.getItem(pref)!=='false'}catch{return true}})
  useEffect(()=>{if(typeof window.matchMedia!=='function')return;const media=window.matchMedia('(max-width: 639px)');const change=()=>setMobile(media.matches);change();media.addEventListener('change',change);return()=>media.removeEventListener('change',change)},[])
  const accounts=useMemo(()=>[...usageAccounts(quota?.logins??[]),...planAccounts(quota?.plan_sources??[],plans)],[quota,plans])
  const allWindows = accounts.flatMap(account => [...account.windows.values()])
  useResetCacheRead(allWindows, now, onRefresh)
  const times = new Map(allWindows.map(window => [window, hostTiming(window, now)]))
  const expired = (window: Window) => times.get(window)?.remaining === 0
  const selected: typeof accounts = []
  const other: typeof accounts = []
  const peakUsage = new Map<string, number>()
  for (const account of accounts) {
    let peak = -1
    for (const window of account.windows.values()) if (!expired(window)) peak = Math.max(peak, window.utilization ?? -1)
    peakUsage.set(account.key, peak)
    if (!selectedAgents.length || selectedAgents.some(id => account.agents.has(id))) selected.push(account)
    else other.push(account)
  }
  const compareAccounts = (a: typeof accounts[number], b: typeof accounts[number]) =>
    peakUsage.get(b.key)! - peakUsage.get(a.key)! || a.key.localeCompare(b.key)
  selected.sort(compareAccounts)
  other.sort(compareAccounts)
  // With no shared account meter, name one native allowance explicitly; never invent an overall total.
  let primary: Window | undefined
  let previous: Window | undefined
  for (const account of selected) {
    const group = [...account.windows.values()].some(window => window.group === 'account') ? 'account' : 'native'
    for (const window of account.windows.values()) {
      if (window.group !== group || window.utilization === null) continue
      if (expired(window)) { previous ??= window; continue }
      if (!primary || (window.utilization - (primary.utilization ?? -1) || primary.id.localeCompare(window.id)) > 0) {
        primary = window
      }
    }
  }
  const value=primary?.utilization??null
  const summary=value===null?t('conversation_ui.usage.unknown'):`${primary?.group==='native'?`${primary.label}: `:''}${t('conversation_ui.usage.used',{pct:Math.round(value)})}`
  const windowLabel=(window:Window)=>{
    if (window.id === 'cursor_billing_cycle') return t('subscription_usage.billing_cycle')
    const kind=window.id==='five_hour'?'session':window.id==='seven_day'?'week':window.id
    return kind==='session'||kind==='week'?t(`conversation_ui.usage.${kind}`):window.label
  }
  const shown = primary ?? previous
  const primaryTime = shown ? times.get(shown) ?? null : null
  const timingText = timeSummary(primaryTime, t)
  const description = shown && timingText ? `${windowLabel(shown)} · ${timingText}` : undefined
  const trigger = <Button type="button" variant="ghost" size="sm"
    aria-label={`${t('conversation_ui.usage.title')}: ${summary}`} aria-description={description}
    title={description ? `${summary} · ${description}` : summary}>
    <UsageRing value={value} elapsed={primaryTime?.elapsed} />
    {numbers && <span className="tabular-nums">{value === null ? '—' : `${Math.round(value)}%`}</span>}
  </Button>
  async function refreshAccount(key:string,target:NonNullable<Login['refresh_target']>){
    setRefreshes(previous=>({...previous,[key]:{busy:true}}))
    try{
      const result=await hostsApi.refreshUsage(target.host_id,target.runtime_key,target.installation,undefined,scope)
      onRefresh()
      setRefreshes(previous=>({...previous,[key]:{busy:false,error:result.quota?.error??undefined}}))
    }catch(error){
      setRefreshes(previous=>({...previous,[key]:{busy:false,error:errMsg(error)}}))
    }
  }
  const usagePath=scope.spaceId?`/spaces/${scope.spaceId}/usage`:'/usage'
  function planNote(source:ConversationPlanSource){
    if(source.state!=='available'){
      return <p className="text-xs text-muted-foreground">{t(`conversation_ui.usage.plan_${source.state}`)}{' '}
        <SpaceLink className="underline underline-offset-2" to={usagePath}>{t('conversation_ui.usage.plan_manage')}</SpaceLink></p>
    }
    const reading=source.provider_id?plans[planReadingKey(source)]:undefined
    if(reading?.failed)return <p role="alert" className="text-xs text-destructive">{t('conversation_ui.usage.plan_failed')}</p>
    if(!reading?.snapshot||!readingMatches(reading.snapshot,source.revision))return <p role="status" className="text-xs text-muted-foreground">{reading?.busy?t('conversation_ui.usage.plan_reading'):t('conversation_ui.usage.unknown')}</p>
    return reading.snapshot.windows.length?null:<p className="text-xs text-muted-foreground">{t('conversation_ui.usage.unknown')}</p>
  }
  const row=(a:typeof accounts[number])=><section key={a.key} className="space-y-2 rounded-md border border-border p-3">
    <p className="break-words text-sm font-medium">{a.label}</p>
    {a.plan?.state==='available'&&<p className="text-xs text-muted-foreground">{t('conversation_ui.usage.plan_source')}{a.plan.via.length>0&&` · ${a.plan.via.map(via=>t(`conversation_ui.usage.plan_via_${via}`)).join(' · ')}`}</p>}
    <details className="text-xs text-muted-foreground"><summary className="cursor-pointer">{a.agents.size?t('conversation_ui.usage.agents',{count:a.agents.size}):t('conversation_ui.usage.agent_unknown')}</summary><p className="mt-1 break-words">{[...a.agents].map(id=>agents.find(agent=>agent.id===id)?.name??t('conversation_ui.usage.agent')).join(', ')}</p></details>
    <div className="space-y-3">{(['account','native','third_party','other'] as const).map(group=>{
      const windows=[...a.windows.values()].filter(w=>w.group===group)
      if(!windows.length)return null
      const meters = <div className="mt-2 flex flex-wrap gap-3">{windows.map(window => {
        const timing = times.get(window) ?? null
        return <div key={window.id} className="min-w-0 flex-1 basis-32 space-y-0.5 text-xs">
          <div className="flex items-center gap-2 [&>svg]:size-8">
            <UsageRing value={expired(window) ? null : window.utilization} elapsed={timing?.elapsed} />
            <div className="min-w-0">
              <p className="break-words">{windowLabel(window)}</p>
              <p className="font-medium tabular-nums">{window.utilization === null ? '—' : expired(window)
                ? t('subscription_usage.previous_used', { percent: Math.round(window.utilization) })
                : t('conversation_ui.usage.used', { pct: Math.round(window.utilization) })}</p>
            </div>
          </div>
          <QuotaReset timing={timing} />
          <p className="text-muted-foreground">
            {window.checked_at ? t('conversation_ui.usage.updated', { time: formatDateTime(window.checked_at) }) : t('conversation_ui.usage.unknown')}
            {readingFreshness(window.checked_at, now) === 'stale' && ` · ${t('conversation_ui.usage.stale')}`}
          </p>
        </div>
      })}</div>
      const warning=windows.some(w=>!expired(w)&&w.utilization!==null&&w.utilization>=(quota?.warn_pct??70))
      return group==='third_party'||group==='other'?<details key={group}><summary className="cursor-pointer text-xs">{t(`conversation_ui.usage.${group==='other'?'other_windows':group}`)} ({windows.length}){warning&&<span className="ml-2 text-warning">{t('conversation_ui.usage.attention')}</span>}</summary>{meters}</details>:<div key={group}>{group==='native'&&<><p className="text-xs font-medium">{t('conversation_ui.usage.native')}</p><p className="text-xs text-muted-foreground">{t('conversation_ui.usage.independent')}</p></>}{meters}</div>
    })}{!a.windows.size&&!a.plan&&<p className="text-xs text-muted-foreground">{t('conversation_ui.usage.unknown')}</p>}
    {a.plan&&planNote(a.plan)}</div>
    {waitsForClaudeRun(refreshes[a.key]?.error)
      ? <p role="status" className="text-xs text-muted-foreground">{t('subscription_usage.claude_waiting')}</p>
      : refreshes[a.key]?.error&&<p role="alert" className="text-xs text-destructive">{refreshes[a.key].error}</p>}
    {a.target&&<Button size="sm" variant="outline" disabled={refreshes[a.key]?.busy} onClick={()=>void refreshAccount(a.key,a.target!)}>{refreshes[a.key]?.busy?t('conversation_ui.usage.refreshing'):t('conversation_ui.usage.refresh')}</Button>}
    {a.plan?.state==='available'&&a.plan.provider_id&&<Button size="sm" variant="outline" disabled={plans[planReadingKey(a.plan)]?.busy} onClick={()=>queryPlan({provider_id:a.plan!.provider_id!,revision:a.plan!.revision},true)}>{plans[planReadingKey(a.plan)]?.busy?t('conversation_ui.usage.refreshing'):t('conversation_ui.usage.refresh_plan')}</Button>}
  </section>
  const content = open && <div className="space-y-3">
    <p className="text-xs text-muted-foreground">{t('conversation_ui.usage.hint')}</p>
    {allWindows.some(w => times.get(w)?.elapsed != null) &&
      <p className="text-xs text-muted-foreground">{t('subscription_usage.ring_hint')}</p>}
    {/* An action label names what the click does, so it carries no aria-pressed: a pressed "Hide…" would read as the opposite state. */}
    <Button type="button" size="sm" variant="outline" onClick={()=>{setNumbers(!numbers);try{sessionStorage.setItem(pref,String(!numbers))}catch{}}}>{t(numbers?'conversation_ui.usage.hide_numbers':'conversation_ui.usage.show_numbers')}</Button>
    <div className="max-h-[50dvh] space-y-2 overflow-y-auto overscroll-contain">{selected.length?selected.map(row):<p className="text-sm text-muted-foreground">{t('conversation_ui.usage.empty')}</p>}
      {other.map(row)}
    </div>
    <Button asChild size="sm" variant="outline"><SpaceLink to={usagePath}>{t('conversation_ui.usage.full')}</SpaceLink></Button>
  </div>
  const change=(next:boolean)=>{setOpen(next);if(next)onRefresh()}
  return mobile?<Dialog open={open} onOpenChange={change}><DialogTrigger asChild>{trigger}</DialogTrigger><DialogContent className="bottom-0 left-0 top-auto max-h-[85dvh] translate-x-0 translate-y-0 overflow-y-auto rounded-b-none p-4 data-[state=open]:animate-none data-[state=closed]:animate-none"><DialogTitle>{t('conversation_ui.usage.title')}</DialogTitle><DialogDescription className="sr-only">{t('conversation_ui.usage.hint')}</DialogDescription>{content}</DialogContent></Dialog>:<Popover open={open} onOpenChange={change}><PopoverTrigger asChild>{trigger}</PopoverTrigger><PopoverContent aria-label={t('conversation_ui.usage.title')} className="w-96" side="top"><p className="mb-2 font-semibold">{t('conversation_ui.usage.title')}</p>{content}</PopoverContent></Popover>
}
