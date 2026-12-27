import {act,render,screen,fireEvent,waitFor,within} from '@testing-library/react'
import {MemoryRouter} from 'react-router-dom'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {ConversationUsage,usageAccounts} from './ConversationUsage'
import i18n from '../../i18n'
import {hostsApi,providersApi} from '../../api/client'
import {__clearPlanUsageForTests} from './conversationPlanUsage'
vi.mock('../../api/client',()=>({hostsApi:{refreshUsage:vi.fn()},providersApi:{refreshPlanUsage:vi.fn()}}))
vi.mock('../../contexts/SpaceContext',()=>({useSpace:()=>({spaceId:'space-1',activeSpaceId:'space-1'})}))
const now=new Date().toISOString()
const login=(key:string,ids:string[],pct:number)=>({login_key:key,pool_key:'shared-account',account_label:'Shared account',agent_ids:ids,checked_at:now,window:{kind:'week' as const,utilization:pct,resets_at:null},windows:[{kind:'week' as const,utilization:pct,resets_at:null,checked_at:now}]})
const quota={warn_pct:70,reserve_pct:90,holds:[],logins:[login('a',['a'],80),login('b',['b'],80)]}
beforeEach(()=>{sessionStorage.clear();vi.clearAllMocks();__clearPlanUsageForTests();vi.stubGlobal('matchMedia',()=>({matches:false,addEventListener:vi.fn(),removeEventListener:vi.fn()}))})
it('drops an expired reading and re-reads the cache once without probing the account', () => {
 vi.useFakeTimers()
 try {
   vi.setSystemTime(new Date('2026-12-19T12:00:00Z'))
   const refresh = vi.fn()
   const entry = login('a', ['a'], 80)
   const windows = [{ ...entry.windows[0], resets_at: '2026-12-19T12:01:00Z' }]
   render(<MemoryRouter><ConversationUsage quota={{...quota, logins:[{...entry, windows}]}}
     selectedAgents={['a']} agents={[]} scope={{}} userId="u" onRefresh={refresh} /></MemoryRouter>)
   const trigger = screen.getByRole('button', {name:'Usage: 80% used'})
   expect(trigger.title).toContain('1m left')
   act(() => { vi.advanceTimersByTime(60_000) })
   expect(trigger.title).toContain('Reset time passed')
   expect(trigger.title).not.toContain('elapsed')
   expect(trigger).toHaveTextContent('—')
   expect(refresh).not.toHaveBeenCalled()
   act(() => { vi.advanceTimersByTime(3 * 60_000) })
   act(() => { vi.advanceTimersByTime(5 * 60_000) })
   expect(refresh).toHaveBeenCalledTimes(1)
   expect(hostsApi.refreshUsage).not.toHaveBeenCalled()
 } finally {
   vi.useRealTimers()
 }
})
it('groups copies by canonical account and unions their Agents without adding percentages',()=>{
 const accounts=usageAccounts(quota.logins)
 expect(accounts).toHaveLength(1);expect([...accounts[0].agents]).toEqual(['a','b']);expect(accounts[0].windows.get('week')?.utilization).toBe(80)
 expect(usageAccounts([login('a',['a'],80),{...login('b',['b'],20),pool_key:'other'}])).toHaveLength(2)
})
it('keeps usage reachable after warnings are closed and shows one row per account',async()=>{
 const refresh=vi.fn()
 const unrelated={...login('c',['c'],95),pool_key:'unrelated',account_label:'Unrelated account'}
 render(<MemoryRouter><ConversationUsage quota={{...quota,logins:[unrelated,...quota.logins]}} selectedAgents={['a']} agents={[]} scope={{spaceId:'space-1'}} userId="u" onRefresh={refresh}/></MemoryRouter>)
 fireEvent.click(screen.getByRole('button',{name:'Usage: 80% used'}))
 const selected=await screen.findByText('Shared account')
 expect(selected.compareDocumentPosition(screen.getByText('Unrelated account')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
 expect(screen.getAllByText('Agent').length).toBeGreaterThan(1)
 expect(screen.getByText('80% used')).toBeInTheDocument();expect(screen.queryByRole('button',{name:'Refresh account'})).toBeNull()
 fireEvent.click(screen.getByRole('button',{name:'Hide percentage on the button'}));expect(screen.getByRole('button',{name:'Usage: 80% used'})).not.toHaveTextContent('80%')
 expect(refresh).toHaveBeenCalledTimes(1)
})
it('names the percentage toggle by its next action in both states and keeps the choice',async()=>{
 const view=()=>render(<MemoryRouter><ConversationUsage quota={quota} selectedAgents={['a']} agents={[]} scope={{spaceId:'space-1'}} userId="u" onRefresh={()=>{}}/></MemoryRouter>)
 const first=view()
 fireEvent.click(screen.getByRole('button',{name:'Usage: 80% used'}))
 const hide=await screen.findByRole('button',{name:'Hide percentage on the button'})
 // The label is the action; a toggle-state attribute beside it would contradict it.
 expect(hide).not.toHaveAttribute('aria-pressed')
 expect(screen.getByRole('button',{name:'Usage: 80% used'})).toHaveTextContent('80%')
 fireEvent.click(hide)
 const show=screen.getByRole('button',{name:'Show percentage on the button'})
 expect(show).not.toHaveAttribute('aria-pressed')
 expect(screen.queryByRole('button',{name:'Hide percentage on the button'})).toBeNull()
 expect(screen.getByRole('button',{name:'Usage: 80% used'})).not.toHaveTextContent('80%')
 first.unmount()
 view()
 // The hidden choice survives a remount in the same session and scope.
 expect(screen.getByRole('button',{name:'Usage: 80% used'})).not.toHaveTextContent('80%')
 fireEvent.click(screen.getByRole('button',{name:'Usage: 80% used'}))
 fireEvent.click(await screen.findByRole('button',{name:'Show percentage on the button'}))
 expect(screen.getByRole('button',{name:'Hide percentage on the button'})).toBeInTheDocument()
 expect(screen.getByRole('button',{name:'Usage: 80% used'})).toHaveTextContent('80%')
})
it('does not substitute unrelated account usage for a selected recipient with no reading',()=>{
 render(<MemoryRouter><ConversationUsage quota={quota} selectedAgents={['other']} agents={[]} scope={{}} userId="u" onRefresh={()=>{}}/></MemoryRouter>)
 expect(screen.getByRole('button',{name:'Usage: No current reading'})).toHaveTextContent('—')
})
it('refreshes only through an authorized target with the explicit source Space',async()=>{
 vi.mocked(hostsApi.refreshUsage).mockResolvedValue({} as never)
 const refresh=vi.fn(),scope={spaceId:'source-space'}
 render(<MemoryRouter><ConversationUsage quota={{...quota,logins:[{...quota.logins[0],refresh_target:{host_id:'host',runtime_key:'claude_code',installation:'own'}}]}} selectedAgents={['a']} agents={[]} scope={scope} userId="u" onRefresh={refresh}/></MemoryRouter>)
 fireEvent.click(screen.getByRole('button',{name:'Usage: 80% used'}));fireEvent.click(await screen.findByRole('button',{name:'Refresh account'}))
 await waitFor(()=>expect(hostsApi.refreshUsage).toHaveBeenCalledWith('host','claude_code','own',undefined,scope));await waitFor(()=>expect(refresh).toHaveBeenCalledTimes(2))
})

it('keeps another CLI account idle while the selected account refreshes',async()=>{
 vi.mocked(hostsApi.refreshUsage).mockReturnValue(new Promise(()=>{}))
 const logins=[
   {...quota.logins[0],refresh_target:{host_id:'host',runtime_key:'claude_code',installation:'own'}},
   {...quota.logins[1],pool_key:'codex',account_label:'Codex account',refresh_target:{host_id:'host',runtime_key:'codex_cli',installation:'own'}},
 ]
 render(<MemoryRouter><ConversationUsage quota={{...quota,logins}} selectedAgents={[]} agents={[]} scope={{}} userId="u" onRefresh={()=>{}}/></MemoryRouter>)
 fireEvent.click(screen.getByRole('button',{name:'Usage: 80% used'}))
 const claude=within((await screen.findByText('Shared account')).closest('section')!)
 const codex=within(screen.getByText('Codex account').closest('section')!)
 fireEvent.click(claude.getByRole('button',{name:'Refresh account'}))
 expect(claude.getByRole('button',{name:'Refreshing…'})).toBeDisabled()
 expect(codex.getByRole('button',{name:'Refresh account'})).toBeEnabled()
 expect(hostsApi.refreshUsage).toHaveBeenCalledExactlyOnceWith('host','claude_code','own',undefined,{})
})

it('orders accounts by peak usage, then by account key', async () => {
 const logins = [
   {...login('unknown', ['a'], 0), pool_key:'a-unknown', account_label:'Unknown account', window:null, windows:[]},
   {...login('unmeasured', ['a'], 0), pool_key:'a-unmeasured', account_label:'Unmeasured account', window:null, windows:[],
     display_windows:[{id:'week',label:'week',group:'account' as const,utilization:null,resets:null,checked_at:now}]},
   {...login('high-b', ['a'], 40), pool_key:'d-high', account_label:'Alpha account'},
   {...login('zero', ['a'], 0), pool_key:'b-zero', account_label:'Zero account'},
   {...login('high-a', ['a'], 40), pool_key:'c-high', account_label:'Zulu account'},
 ]
 render(<MemoryRouter><ConversationUsage quota={{...quota,logins}} selectedAgents={['a']} agents={[]} scope={{}} userId="u" onRefresh={()=>{}}/></MemoryRouter>)
 fireEvent.click(screen.getByRole('button',{name:'Usage: 40% used'}))
 await screen.findByText('Zulu account')
 expect(screen.getAllByText(/^(Zulu|Alpha|Zero|Unknown|Unmeasured) account$/).map(label=>label.textContent))
   .toEqual(['Zulu account','Alpha account','Zero account','Unknown account','Unmeasured account'])
})

it('renders only measured windows, keeps zero and removes the visible Usage label',async()=>{
 render(<MemoryRouter><ConversationUsage quota={{...quota,logins:[login('a',['a'],0)]}} selectedAgents={['a']} agents={[]} scope={{}} userId="u" onRefresh={()=>{}}/></MemoryRouter>)
 const trigger=screen.getByRole('button',{name:'Usage: 0% used'})
 expect(trigger).toHaveTextContent('0%');expect(trigger).not.toHaveTextContent('Usage')
 fireEvent.click(trigger)
 expect(await screen.findByText('Weekly')).toBeInTheDocument()
 expect(screen.queryByText('Short')).toBeNull()
})
it('keeps the entry reading unknown when a shared window has no measurement',()=>{
 const display_windows=[
   {id:'weekly',label:'Shared weekly',group:'account' as const,utilization:null,resets:null,checked_at:now},
   {id:'native',label:'Native weekly',group:'native' as const,utilization:95,resets:null,checked_at:now},
 ]
 const logins=[{...login('a',['a'],0),window:null,windows:[],display_windows}]
 render(<MemoryRouter><ConversationUsage quota={{...quota,logins}} selectedAgents={['a']} agents={[]} scope={{}} userId="u" onRefresh={()=>{}}/></MemoryRouter>)
 expect(screen.getByRole('button',{name:'Usage: No current reading'})).toHaveTextContent('—')
})
it('keeps native and shared third-party buckets separate without inventing an account total',async()=>{
 const windows=[
  {id:'gemini-weekly',label:'Gemini weekly',group:'native' as const,utilization:20,resets:null,checked_at:now},
  {id:'3p-weekly',label:'Claude / GPT weekly',group:'third_party' as const,utilization:95,resets:null,checked_at:now},
  {id:'future-model',label:'New allowance',group:'other' as const,utilization:null,resets:null,checked_at:now},
 ]
 const agy={...login('agy',['a'],0),window:null,windows:[],display_windows:windows}
 const grouped=usageAccounts([agy,{...agy,login_key:'second',display_windows:[{...windows[1],utilization:70,checked_at:new Date(Date.parse(now)-1000).toISOString()}]}])
 expect(grouped).toHaveLength(1);expect(grouped[0].windows.size).toBe(3);expect(grouped[0].windows.get('3p-weekly')?.utilization).toBe(95)
 render(<MemoryRouter><ConversationUsage quota={{...quota,logins:[agy]}} selectedAgents={['a']} agents={[]} scope={{}} userId="u" onRefresh={()=>{}}/></MemoryRouter>)
 fireEvent.click(screen.getByRole('button',{name:'Usage: Gemini · Weekly window: 20% used'}))
 // One line per allowance, none of them folded.
 const line=(name:string)=>within(screen.getByText(name).parentElement!)
 expect(await screen.findByText('Gemini')).toBeVisible()
 expect(line('Gemini').getByText('20% used')).toBeInTheDocument()
 expect(line('Claude / GPT').getByText('95%').parentElement).toHaveClass('text-destructive')
 expect(line('New allowance').getByText('—')).toBeInTheDocument()
 expect(screen.queryByText('Short')).toBeNull()
})

it('keeps exact times and the explanation behind a click, and old or ended readings in view',async()=>{
 const ago=(minutes:number)=>new Date(Date.now()-minutes*60_000).toISOString(),ahead=(minutes:number)=>new Date(Date.now()+minutes*60_000).toISOString()
 const windows=(checked:string)=>[
  {id:'five_hour',label:'Session',group:'account' as const,utilization:30,resets:ago(1),checked_at:checked},
  {id:'seven_day',label:'Weekly',group:'account' as const,utilization:91,resets:ahead(3*1440+120),checked_at:checked},
  {id:'seven_day_fable',label:'Fable weekly',group:'other' as const,utilization:12,resets:ahead(1440),checked_at:ago(0)},
  {id:'gemini-argon-wtu-weekly',label:'Gemini 4 Argon · Weekly',group:'other' as const,utilization:7,resets:null,checked_at:ago(0)},
 ]
 const at=(checked:string)=><MemoryRouter><ConversationUsage quota={{...quota,logins:[{...login('claude',['a'],0),display_windows:windows(checked)}]}} selectedAgents={['a']} agents={[]} scope={{}} userId="u" onRefresh={()=>{}}/></MemoryRouter>
 const view=render(at(ago(0)))
 fireEvent.click(screen.getByRole('button',{name:'Usage: 91% used'}))
 expect(await screen.findByText('· awaiting a reading')).toBeVisible()
 expect(screen.getByText('· 3d 2h')).toBeVisible()
 // Usage and time passed side by side: 3 d 22 h of the week's 7 d; none for a window that has ended.
 expect(within(screen.getByText('· 3d 2h').parentElement!).getByText('Time 56%')).toBeVisible()
 expect(screen.getAllByText(/^Time \d+%$/)).toHaveLength(2)
 expect(within(screen.getByText('Fable').parentElement!).getByText('12% used')).toBeInTheDocument()
 expect(within(screen.getByText('Gemini 4 Argon').parentElement!).getByText('Weekly')).toBeVisible()
 for(const hidden of [/^Updated/,/Resets/,/Outer ring/,/May be out of date/])expect(screen.queryByText(hidden)).toBeNull()
 fireEvent.click(screen.getByRole('button',{name:'About these figures'}))
 expect(screen.getByText(/Outer ring/)).toBeVisible()
 const name=screen.getByRole('button',{name:'Shared account'})
 fireEvent.click(name)
 expect(name).toHaveAttribute('aria-expanded','true')
 expect(screen.getAllByText(/Resets/)).toHaveLength(2)
 expect(screen.getByText(/Previous: 30% used · Reset time passed/)).toBeVisible()
 expect(screen.getAllByText(/Updated/)).toHaveLength(1)
 // An old reading is said without opening anything, by the windows it concerns.
 fireEvent.click(name);view.rerender(at(ago(600)))
 expect(screen.getByText('Short window, Weekly window · May be out of date')).toBeVisible()
 fireEvent.click(name)
 expect(screen.getAllByText(/Updated/)).toHaveLength(4)
})

afterEach(async()=>{await i18n.changeLanguage('en')})
it('localizes canonical named Claude windows in the new display DTO',async()=>{
 await i18n.changeLanguage('zh-CN')
 const reading={...login('claude',['a'],80),display_windows:[
  {id:'five_hour',label:'Session',group:'account' as const,utilization:80,resets:null,checked_at:now},
  {id:'seven_day',label:'Weekly',group:'account' as const,utilization:40,resets:null,checked_at:now},
 ]}
 render(<MemoryRouter><ConversationUsage quota={{...quota,logins:[reading]}} selectedAgents={['a']} agents={[]} scope={{}} userId="u" onRefresh={()=>{}}/></MemoryRouter>)
 fireEvent.click(screen.getByRole('button',{name:'用量: 已用 80%'}))
 expect(await screen.findByText('短期')).toBeInTheDocument()
 expect(screen.getByText('每周')).toBeInTheDocument()
 expect(screen.queryByText('Session')).toBeNull();expect(screen.queryByText('Weekly')).toBeNull()
})
it('localizes the percentage toggle action in both states',async()=>{
 await i18n.changeLanguage('zh-CN')
 render(<MemoryRouter><ConversationUsage quota={quota} selectedAgents={['a']} agents={[]} scope={{}} userId="u" onRefresh={()=>{}}/></MemoryRouter>)
 fireEvent.click(screen.getByRole('button',{name:'用量: 已用 80%'}))
 fireEvent.click(await screen.findByRole('button',{name:'在按钮上隐藏百分比'}))
 expect(screen.getByRole('button',{name:'在按钮上显示百分比'})).toBeInTheDocument()
 expect(screen.getByRole('button',{name:'用量: 已用 80%'})).not.toHaveTextContent('80%')
})

const plan=(id:string,agent_ids:string[],via:Array<'model_provider'|'cli_link'>=['model_provider'])=>({key:`provider:${id}`,state:'available' as const,provider_id:id,label:`Plan ${id}`,agent_ids,via})
const snapshot=(id:string,used:number)=>({provider_id:id,checked_at:new Date().toISOString(),windows:[
 {id:'session-0',label:'5h',used_pct:used,resets_at:new Date(Date.now()+3600_000).toISOString()},
 {id:'week-0',label:'7d',used_pct:12,resets_at:new Date(Date.now()+3*86400_000).toISOString()}]})
const usageView=(q:typeof quota&{plan_sources?:unknown[]},selected:string[],spaceId='space-1',userId='u')=>
 <MemoryRouter><ConversationUsage key={`${userId}:${spaceId}`} quota={q as never} selectedAgents={selected} agents={[{id:'a',name:'Writer'},{id:'b',name:'Reviewer'}]} scope={{spaceId}} userId={userId} onRefresh={()=>{}}/></MemoryRouter>
it('reads each plan the conversation uses once on entry, in its Space, and shares it across its Agents',async()=>{
 vi.mocked(providersApi.refreshPlanUsage).mockResolvedValue(snapshot('p1',64))
 const q={...quota,logins:[],plan_sources:[plan('p1',['a','b'],['cli_link','model_provider'])]}
 const view=render(usageView(q,['a'],'space-2'))
 const trigger=await screen.findByRole('button',{name:'Usage: 64% used'})
 expect(providersApi.refreshPlanUsage).toHaveBeenCalledExactlyOnceWith('p1',undefined,{spaceId:'space-2'},undefined)
 // A later quota re-read with the same sources asks no vendor.
 view.rerender(usageView({...q},['a'],'space-2'))
 fireEvent.click(trigger)
 expect(await screen.findByText('Plan p1')).toBeInTheDocument()
 expect(screen.getByRole('group',{name:'Used by'})).toHaveTextContent('WriterReviewer')
 expect(screen.getByText('Short')).toBeInTheDocument();expect(screen.getByText('Weekly')).toBeInTheDocument()
 fireEvent.click(screen.getByRole('button',{name:'Plan p1'}))
 expect(screen.getByText(/API plan · your CLI copy's linked source · used by the Agents' model service/)).toBeInTheDocument()
 // Refresh pressed right after the entry reading reuses it; later it asks again.
 fireEvent.click(screen.getByRole('button',{name:'Refresh plan'}))
 await waitFor(()=>expect(screen.getByRole('button',{name:'Refresh plan'})).toBeEnabled())
 expect(providersApi.refreshPlanUsage).toHaveBeenCalledTimes(1)
 const later=Date.now()+20_000;vi.spyOn(Date,'now').mockReturnValue(later)
 try{
   vi.mocked(providersApi.refreshPlanUsage).mockResolvedValue(snapshot('p1',70))
   fireEvent.click(screen.getByRole('button',{name:'Refresh plan'}))
   await waitFor(()=>expect(providersApi.refreshPlanUsage).toHaveBeenCalledTimes(2))
   expect(await screen.findByRole('button',{name:'Usage: 70% used'})).toBeInTheDocument()
 }finally{vi.mocked(Date.now).mockRestore()}
})
it('shows failure, a lost link and a manual-link hint without inventing a reading',async()=>{
 vi.mocked(providersApi.refreshPlanUsage).mockRejectedValue(new Error('vendor down'))
 const q={...quota,logins:[],plan_sources:[plan('p1',['a']),
   {key:'copy:1',state:'unavailable' as const,provider_id:null,label:'MiniMax Code · Laptop',agent_ids:['b'],via:[]},
   {key:'copy:2',state:'unlinked' as const,provider_id:null,label:'MiniMax Code · Desk',agent_ids:['a'],via:[]}]}
 render(usageView(q,['a','b']))
 const trigger=screen.getByRole('button',{name:'Usage: No current reading'})
 await waitFor(()=>expect(providersApi.refreshPlanUsage).toHaveBeenCalledTimes(1))
 fireEvent.click(trigger)
 expect(await screen.findByRole('alert')).toHaveTextContent('Plan reading failed')
 expect(screen.getByText(/no longer available/)).toBeInTheDocument()
 expect(screen.getByText(/has no quota reader/)).toBeInTheDocument()
 // Without a reading there is nothing behind the name; a linked plan is named as one beside it.
 expect(screen.queryByRole('button',{name:'MiniMax Code · Desk'})).toBeNull()
 expect(screen.getAllByText('API plan')).toHaveLength(2)
 expect(screen.getAllByRole('link',{name:'Manage on the Usage page'})[0]).toHaveAttribute('href','/spaces/space-1/usage')
 expect(screen.queryByText(/% used/)).toBeNull()
})
it('drops a plan answer that arrives after the viewer moved to another Space or person',async()=>{
 let answer!:(value:ReturnType<typeof snapshot>)=>void
 vi.mocked(providersApi.refreshPlanUsage).mockReturnValueOnce(new Promise(resolve=>{answer=resolve}))
 const q={...quota,logins:[],plan_sources:[plan('p1',['a'])]}
 const view=render(usageView(q,['a'],'space-1','u'))
 await waitFor(()=>expect(providersApi.refreshPlanUsage).toHaveBeenCalledTimes(1))
 view.rerender(usageView({...quota,logins:[]},['a'],'space-2','v'))
 await act(async()=>{answer(snapshot('p1',99))})
 expect(screen.getByRole('button',{name:'Usage: No current reading'})).toBeInTheDocument()
 // Another viewer of the same Space never reuses the first viewer's reading.
 vi.mocked(providersApi.refreshPlanUsage).mockResolvedValue(snapshot('p1',50))
 view.rerender(usageView(q,['a'],'space-1','w'))
 expect(await screen.findByRole('button',{name:'Usage: 50% used'})).toBeInTheDocument()
 expect(providersApi.refreshPlanUsage).toHaveBeenCalledTimes(2)
})
const revised=(id:string,used:number,revision:string)=>({...snapshot(id,used),source_revision:revision})
it('hides the old key reading at once, reads the new revision and never lets the old answer through',async()=>{
 let oldAnswer!:(value:ReturnType<typeof revised>)=>void
 vi.mocked(providersApi.refreshPlanUsage).mockReturnValueOnce(new Promise(resolve=>{oldAnswer=resolve}))
 const at=(revision:string)=>({...quota,logins:[],plan_sources:[{...plan('p1',['a']),revision}]})
 const view=render(usageView(at('rev:1'),['a']))
 await waitFor(()=>expect(providersApi.refreshPlanUsage).toHaveBeenCalledTimes(1))
 // The key changes while the first reading is still on the wire.
 vi.mocked(providersApi.refreshPlanUsage).mockResolvedValueOnce(revised('p1',20,'rev:2'))
 view.rerender(usageView(at('rev:2'),['a']))
 expect(await screen.findByRole('button',{name:'Usage: 20% used'})).toBeInTheDocument()
 expect(providersApi.refreshPlanUsage).toHaveBeenCalledTimes(2)
 await act(async()=>{oldAnswer(revised('p1',90,'rev:1'))})
 expect(screen.getByRole('button',{name:'Usage: 20% used'})).toBeInTheDocument()
 // Going back to a kept young revision reuses its own reading only.
 view.rerender(usageView(at('rev:1'),['a']))
 expect(await screen.findByRole('button',{name:'Usage: 90% used'})).toBeInTheDocument()
 expect(providersApi.refreshPlanUsage).toHaveBeenCalledTimes(2)
})
it('reads again when a revoked source comes back, and ignores a reading of another revision',async()=>{
 const onRefresh=vi.fn()
 const at=(sources:unknown[])=><MemoryRouter><ConversationUsage quota={{...quota,logins:[],plan_sources:sources} as never} selectedAgents={['a']} agents={[{id:'a',name:'Writer'}]} scope={{spaceId:'space-1'}} userId="u" onRefresh={onRefresh}/></MemoryRouter>
 vi.mocked(providersApi.refreshPlanUsage).mockResolvedValueOnce(revised('p1',30,'rev:1'))
 const view=render(at([{...plan('p1',['a']),revision:'rev:1'}]))
 expect(await screen.findByRole('button',{name:'Usage: 30% used'})).toBeInTheDocument()
 view.rerender(at([]))
 expect(screen.getByRole('button',{name:'Usage: No current reading'})).toBeInTheDocument()
 // Restored grant: a new revision, so a new reading; the server already sees a newer key.
 vi.mocked(providersApi.refreshPlanUsage).mockResolvedValueOnce(revised('p1',55,'rev:3'))
 view.rerender(at([{...plan('p1',['a']),revision:'rev:2'}]))
 await waitFor(()=>expect(onRefresh).toHaveBeenCalled())
 expect(screen.getByRole('button',{name:'Usage: No current reading'})).toBeInTheDocument()
 // The conversation's next read names rev:3; its kept reading is shown without asking the vendor.
 view.rerender(at([{...plan('p1',['a']),revision:'rev:3'}]))
 expect(await screen.findByRole('button',{name:'Usage: 55% used'})).toBeInTheDocument()
 expect(providersApi.refreshPlanUsage).toHaveBeenCalledTimes(2)
})
it('re-reads the sources once when its own plan read was refused for a moved connection, and keeps other failures as they are',async()=>{
 const onRefresh=vi.fn()
 const refusal=(code:string)=>Object.assign(new Error('Plan usage refresh did not complete'),{payload:{error:{metadata:{code}}}})
 const at=(revision:string)=><MemoryRouter><ConversationUsage quota={{...quota,logins:[],plan_sources:[{...plan('p1',['a']),revision}]} as never} selectedAgents={['a']} agents={[]} scope={{spaceId:'space-1'}} userId="u" onRefresh={onRefresh}/></MemoryRouter>
 vi.mocked(providersApi.refreshPlanUsage).mockRejectedValueOnce(refusal('plan_source_changed'))
 const view=render(at('rev:1'))
 await waitFor(()=>expect(onRefresh).toHaveBeenCalledTimes(1))
 expect(providersApi.refreshPlanUsage).toHaveBeenCalledWith('p1',undefined,{spaceId:'space-1'},'rev:1')
 // The re-read names a new revision: its own slot is read once.
 vi.mocked(providersApi.refreshPlanUsage).mockRejectedValueOnce(refusal('provider_unavailable'))
 view.rerender(at('rev:2'))
 await waitFor(()=>expect(providersApi.refreshPlanUsage).toHaveBeenCalledTimes(2))
 await act(async()=>{})
 expect(onRefresh).toHaveBeenCalledTimes(1)
})
