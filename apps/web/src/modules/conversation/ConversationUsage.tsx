import { hostTiming, timeSummary, useQuotaClock, useResetCacheRead } from '../usage/QuotaProgress'
import { waitsForClaudeRun } from '../usage/claudeUsage'
import {useCallback,useEffect,useMemo,useRef,useState,type ReactNode} from 'react'
import { CircleHelp } from 'lucide-react'
import { ACCOUNT_VERIFICATION_REQUIRED } from '@rainver/protocol'
import type {ApiPlanUsageSnapshot,ConversationAgentAccounts,ConversationPlanSource,ConversationSubscriptionLogin,ConversationQuotaDisplayWindow,RoomConversationQuota} from '@rainver/protocol'
import {useAppTranslation} from '../../i18n'
import {Button} from '../../components/ui/button'
import {Popover,PopoverContent,PopoverTrigger} from '../../components/ui/popover'
import {Dialog,DialogContent,DialogTitle,DialogDescription,DialogTrigger} from '../../components/ui/dialog'
import {SpaceLink} from '../../core/spaceNav'
import {hostsApi,type RequestOptions} from '../../api/client'
import {planSourceChanged} from '../../api/providers'
import {scopedUserStorageKey} from '../../lib/sessionResidue'
import {errMsg} from '../../lib/utils'
import {AccountUsage,RefreshButton,UsageRing,usageWindowLabel,windowExpired} from './UsageMeters'
import {ConversationAccounts,LongConversations,cliGroups,type CliGroup} from './ConversationAccounts'
import {accountName} from './ConversationAccountChoice'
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

/** Accounts the viewer can choose among are shown once, under their CLI; their login rows would repeat them. */
function otherLogins(logins:Login[],chosen:Set<string>):Login[]{
  return logins.flatMap(login=>{
    if(!login.agent_ids?.some(id=>chosen.has(id)))return [login]
    const agent_ids=login.agent_ids.filter(id=>!chosen.has(id))
    return agent_ids.length?[{...login,agent_ids}]:[]
  })
}

/**
 * The plan each Agent's CLI was linked to, for a CLI whose own quota nothing
 * can read. A plan is an account of its own: it keeps one row (`rest`) naming
 * everyone who spends it, whichever CLI or model service they reach it through.
 * A CLI with nothing left to choose or solve needs no card beside that row
 * (`moved`, by source); a missing or lost link is said on the CLI's card.
 */
function linkedPlans(sources:ConversationPlanSource[],groups:CliGroup[]){
  const unread=new Set(groups.flatMap(group=>group.entries).filter(entry=>!entry.can_refresh&&entry.accounts.some(account=>account.in_use&&!account.windows.length)).map(entry=>entry.agent_id))
  const linked=new Map<string,ConversationPlanSource>()
  const rest=sources.flatMap(source=>{
    const available=source.state==='available'
    if(available&&!source.via.includes('cli_link'))return [source]
    for(const id of source.agent_ids)if(unread.has(id))linked.set(id,source)
    if(available)return [source]
    const agent_ids=source.agent_ids.filter(id=>!unread.has(id))
    return agent_ids.length||!source.agent_ids.length?[{...source,agent_ids}]:[]
  })
  const moved=new Map<string,CliGroup[]>()
  const cards=groups.filter(group=>{
    const source=linked.get(group.entries[0].agent_id)
    if(source?.state!=='available'||!group.entries.every(entry=>linked.get(entry.agent_id)===source&&entry.accounts.length===1&&!entry.accounts[0]!.problem))return true
    moved.set(source.key,[...moved.get(source.key)??[],group])
    return false
  })
  return {linked,rest,moved,cards}
}

/**
 * The composer's one entry for accounts: what is used of them and which one
 * each CLI's Agents use. `conversation` names where a choice is saved; without it
 * (no conversation yet, or read-only) the panel only shows usage.
 */
export function ConversationUsage({quota,selectedAgents,agents,scope,userId,onRefresh,conversation}:{conversation?:{roomId:string;sessionId:string;onOpenAgent?:(agentId:string)=>void;onSaved?:()=>void};quota:RoomConversationQuota|null;selectedAgents:string[];agents:Array<{id:string;name:string}>;scope:RequestOptions;userId:string;onRefresh:()=>void}){
  const {t}=useAppTranslation()
  const now = useQuotaClock()
  const [open,setOpen]=useState(false),[mobile,setMobile]=useState(false),[help,setHelp]=useState(false)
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
  const choosable=Boolean(conversation)
  const entries=useMemo(()=>choosable?quota?.agent_accounts??[]:[],[quota,choosable])
  const {linked,rest,moved,cards}=useMemo(()=>linkedPlans(quota?.plan_sources??[],cliGroups(entries,t)),[quota,entries,t])
  const accounts=useMemo(()=>[
    ...usageAccounts(otherLogins(quota?.logins??[],new Set(entries.map(entry=>entry.agent_id)))),...planAccounts(rest,plans),
  ].map(account=>({...account,entry:undefined as ConversationAgentAccounts|undefined})).concat(entries.flatMap(entry=>{
    const used=entry.accounts.find(account=>account.in_use)
    return used?[{key:`agent:${entry.agent_id}`,label:accountName(used,t),labels:new Set<string>(),agents:new Set([entry.agent_id]),
      windows:new Map(used.windows.map(window=>[window.id,window])),target:undefined,plan:undefined,entry}]:[]
  })),[quota,plans,entries,rest,t])
  const allWindows = accounts.flatMap(account => [...account.windows.values()])
  useResetCacheRead(allWindows, now, onRefresh)
  const times = new Map(allWindows.map(window => [window, hostTiming(window, now)]))
  const expired = (window: Window) => windowExpired(window, now)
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
  let owner: typeof accounts[number] | undefined
  for (const account of selected) {
    const group = [...account.windows.values()].some(window => window.group === 'account') ? 'account' : 'native'
    for (const window of account.windows.values()) {
      if (window.group !== group || window.utilization === null) continue
      if (expired(window)) { previous ??= window; continue }
      if (!primary || (window.utilization - (primary.utilization ?? -1) || primary.id.localeCompare(window.id)) > 0) {
        primary = window
        owner = account
      }
    }
  }
  const value=primary?.utilization??null
  const summary=value===null?t('conversation_ui.usage.unknown'):`${primary?.group==='native'?`${usageWindowLabel(primary,t)}: `:''}${t('conversation_ui.usage.used',{pct:Math.round(value)})}`
  const shown = primary ?? previous
  const primaryTime = shown ? times.get(shown) ?? null : null
  const timingText = timeSummary(primaryTime, t)
  const description = shown && timingText ? `${usageWindowLabel(shown, t)} · ${timingText}` : undefined
  // The button names an account only where there is one to choose; the percentage beside it is that account's.
  const entry = (owner ?? selected.find(account => account.entry))?.entry
  const account = entry && entry.accounts.length > 1 ? accountName(entry.accounts.find(option => option.in_use)!, t) : null
  const accountText = account && entry?.choice?.mode === 'auto' ? t('conversation_ui.accounts.auto_short', { account }) : account
  const title = t(entries.length ? 'conversation_ui.accounts.title' : 'conversation_ui.usage.title')
  const trigger = <Button type="button" variant="ghost" size="sm"
    aria-label={`${title}: ${accountText ? `${entry!.runtime_name} · ${accountText} · ` : ''}${summary}`} aria-description={description}
    title={description ? `${summary} · ${description}` : summary}>
    <UsageRing value={value} elapsed={primaryTime?.elapsed} />
    {numbers && <span className="tabular-nums">{value === null ? '—' : `${Math.round(value)}%`}</span>}
    {accountText && <span className="max-w-32 truncate">{accountText}</span>}
  </Button>
  async function refreshAccount(key:string,target:NonNullable<Login['refresh_target']>){
    setRefreshes(previous=>({...previous,[key]:{busy:true}}))
    try{
      const result=await hostsApi.refreshUsage(target.host_id,target.runtime_key,target.installation,undefined,scope)
      onRefresh()
      setRefreshes(previous=>({...previous,[key]:{busy:false,error:result.quota?.error===ACCOUNT_VERIFICATION_REQUIRED?undefined:result.quota?.error??undefined}}))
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
  const planButton=(source:ConversationPlanSource,name:string)=>{
    if(source.state!=='available'||!source.provider_id)return null
    const slot={provider_id:source.provider_id,revision:source.revision}
    return <RefreshButton label={t('conversation_ui.usage.refresh_plan')} account={name} busy={plans[planReadingKey(slot)]?.busy} onClick={()=>queryPlan(slot,true)}/>
  }
  const planChip='rounded-full bg-muted px-2 py-0.5 text-xs'
  const linkedPlan=(agentId:string)=>{
    const source=linked.get(agentId)
    if(!source)return null
    return source.state==='available'?<span className={`inline-block max-w-full break-words ${planChip}`}>{t('conversation_ui.usage.plan_source')} · {source.label}</span>:planNote(source)
  }
  const refreshControl=(key:string,target:NonNullable<Login['refresh_target']>,account:string)=>({
    button:<RefreshButton label={t('conversation_ui.usage.refresh')} account={account} busy={refreshes[key]?.busy} onClick={()=>void refreshAccount(key,target)}/>,
    status:waitsForClaudeRun(refreshes[key]?.error)
      ? <p role="status" className="text-xs text-muted-foreground">{t('subscription_usage.claude_waiting')}</p>
      : refreshes[key]?.error?<p role="alert" className="break-words text-xs text-destructive">{refreshes[key].error}</p>:null,
  })
  const accountsChanged=()=>{onRefresh();conversation?.onSaved?.()}
  const row=(a:typeof accounts[number])=>{
    const {plan,target}=a
    const refresh=target?refreshControl(a.key,target,a.label):null
    const clis=plan?moved.get(plan.key)??[]:[]
    const names=[...a.agents].map(id=>{
      const agent=agents.find(agent=>agent.id===id)?.name??t('conversation_ui.usage.agent')
      const cli=clis.find(group=>group.entries.some(entry=>entry.agent_id===id))?.title
      return {id,name:cli&&cli!==agent?t('conversation_ui.usage.agent_on_cli',{agent,cli}):agent}
    })
    const via=plan?.state==='available'?plan.via:[]
    const details=(via.length>0||!names.length)&&<>
      {via.length>0&&<p className="text-xs text-muted-foreground">{t('conversation_ui.usage.plan_source')}{` · ${via.map(way=>t(`conversation_ui.usage.plan_via_${way}`)).join(' · ')}`}</p>}
      {!names.length&&<p className="text-xs text-muted-foreground">{t('conversation_ui.usage.agent_unknown')}</p>}
    </>
    return <section key={a.key} aria-label={a.label} className="space-y-2 rounded-md border border-border p-2.5">
      <AccountUsage name={a.label} windows={[...a.windows.values()]} now={now} details={details}
        users={<>{plan&&plan.state!=='unlinked'&&<span className="rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground">{t('conversation_ui.usage.plan_source')}</span>}{names.length>0&&<span role="group" aria-label={t('conversation_ui.accounts.used_by')} className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1 text-xs">{names.map(({id,name})=><span key={id} className="break-words rounded-full bg-muted px-2 py-0.5 text-foreground">{name}</span>)}</span>}</>}
        refresh={plan?planButton(plan,a.label):refresh?.button}>
        {!a.windows.size&&!plan&&<p className="text-xs text-muted-foreground">{t('conversation_ui.usage.unknown')}</p>}
        {plan&&planNote(plan)}
        {refresh?.status}
      </AccountUsage>
      {conversation&&clis.map(group=><LongConversations key={group.key} cli={group.title} entries={group.entries} agents={agents} roomId={conversation.roomId} sessionId={conversation.sessionId} scope={scope} onChanged={accountsChanged}/>)}
    </section>
  }
  // What the addressed Agents use comes first, also when it is a plan and no CLI's card.
  const planFirst=selectedAgents.length>0&&!cards.some(group=>group.entries.some(entry=>selectedAgents.includes(entry.agent_id)))
  const selectedRows=selected.filter(a=>!a.entry).map(row)
  const heading=(name:ReactNode)=><div className="mb-2 flex items-center gap-1">{name}
    <Button type="button" size="icon-sm" variant="ghost" className="max-md:-my-2 max-md:size-11" aria-expanded={help} aria-label={t('conversation_ui.usage.help')} title={t('conversation_ui.usage.help')} onClick={()=>setHelp(!help)}><CircleHelp aria-hidden="true" className="size-4"/></Button></div>
  const content = open && <div className="space-y-3">
    {help && <div role="note" className="space-y-1 rounded-md bg-muted p-2 text-xs text-muted-foreground">
      <p>{t('conversation_ui.usage.hint')}</p><p>{t('subscription_usage.ring_hint')}</p><p>{t('conversation_ui.usage.line_hint')}</p></div>}
    <div className="max-h-[50dvh] space-y-2 overflow-y-auto overscroll-contain">
      {planFirst&&selectedRows}
      {conversation&&<ConversationAccounts groups={cards} selectedAgents={selectedAgents} agents={agents} roomId={conversation.roomId} sessionId={conversation.sessionId} scope={scope}
        onOpenAgent={conversation.onOpenAgent&&(id=>{setOpen(false);conversation.onOpenAgent!(id)})}
        now={now} onChanged={accountsChanged} refreshControl={refreshControl} linkedPlan={linkedPlan}/>}
      {selectedRows.length?!planFirst&&selectedRows:!entries.length&&<p className="text-sm text-muted-foreground">{t('conversation_ui.usage.empty')}</p>}
      {other.filter(a=>!a.entry).map(row)}
    </div>
    <div className="flex flex-wrap gap-2">
    {/* An action label names what the click does, so it carries no aria-pressed: a pressed "Hide…" would read as the opposite state. */}
    <Button type="button" size="sm" variant="outline" onClick={()=>{setNumbers(!numbers);try{sessionStorage.setItem(pref,String(!numbers))}catch{}}}>{t(numbers?'conversation_ui.usage.hide_numbers':'conversation_ui.usage.show_numbers')}</Button>
    <Button asChild size="sm" variant="outline"><SpaceLink to={usagePath}>{t('conversation_ui.usage.full')}</SpaceLink></Button>
    </div>
  </div>
  const change=(next:boolean)=>{setOpen(next);if(next)onRefresh()}
  return mobile?<Dialog open={open} onOpenChange={change}><DialogTrigger asChild>{trigger}</DialogTrigger><DialogContent className="bottom-0 left-0 top-auto max-h-[85dvh] translate-x-0 translate-y-0 overflow-y-auto rounded-b-none p-4 data-[state=open]:animate-none data-[state=closed]:animate-none">{heading(<DialogTitle>{title}</DialogTitle>)}<DialogDescription className="sr-only">{t('conversation_ui.usage.hint')}</DialogDescription>{content}</DialogContent></Dialog>:<Popover open={open} onOpenChange={change}><PopoverTrigger asChild>{trigger}</PopoverTrigger><PopoverContent aria-label={title} className="w-[38rem] max-w-[calc(100vw-2rem)]" side="top">{heading(<p className="font-semibold">{title}</p>)}{content}</PopoverContent></Popover>
}
