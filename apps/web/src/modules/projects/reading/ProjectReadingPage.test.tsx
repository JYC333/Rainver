import {render,screen,fireEvent,waitFor,act,within} from '@testing-library/react'
import {MemoryRouter,Routes,Route} from 'react-router-dom'
import {beforeEach,it,expect,vi} from 'vitest'
import ProjectReadingPage from './ProjectReadingPage'
import {readingReturnTo} from '../../library/readingLinks'
import {projectReadingApi,sourceGoalsApi,informationDigestsApi,projectsApi,notesApi,projectFoldersApi,sourcesApi} from '../../../api/client'
import {informationCenterApi} from '../../../api/informationCenter'
import {useReadingResource} from './useReadingResource'
import {clearSessionResidue} from '../../../lib/sessionResidue'
import {ApiRequestError} from '../../../api/transport'
vi.mock('../../../contexts/SpaceContext',()=>({useSpace:()=>({activeSpaceId:'space',userId:'reader'})}))
vi.mock('../../../core/spaceNav',async()=>{const router=await import('react-router-dom');return{SpaceLink:router.Link,useSpaceNavigate:router.useNavigate}})
vi.mock('../../../api/client',()=>({projectFoldersApi:{list:vi.fn(async()=>({items:[],total:0})),locations:vi.fn(async()=>[]),searchFiles:vi.fn()},projectsApi:{get:vi.fn()},projectReadingApi:{archivedTheme:vi.fn(),retryComposition:vi.fn(),composition:vi.fn(),operations:vi.fn(),favorite:vi.fn(),favoriteStatus:vi.fn(),records:vi.fn(),record:vi.fn(),purposes:vi.fn(),start:vi.fn(),cancel:vi.fn(),cancelEligibility:vi.fn()},sourceGoalsApi:{list:vi.fn()},informationDigestsApi:{reading:vi.fn(),readingState:vi.fn()},notesApi:{jot:vi.fn()},sourcesApi:{removeItem:vi.fn()}}))
vi.mock('../../../api/informationCenter',()=>({informationCenterApi:{projectSupply:vi.fn(async()=>({items:[],truncated:false,supplies:[]}))}}))
vi.mock('../../sources/topics/TopicMaterialFeedback', () => ({
 TopicMaterialFeedback: ({onSaved}: {onSaved: () => void}) => <button onMouseDown={event => {
   event.currentTarget.onclick = onSaved
 }}>Refresh after feedback</button>,
}))
const editionVersion={id:'edition',revision:2,edition_date:'2026-01-01',timezone:'UTC',day_revision:2,created_at:'2026-01-01T00:00:00Z',previous_id:null,reason:'theme_terminal'}
const composition={date:'2026-01-01',today:'2026-01-01',composition_status:'failed',latest:{id:'edition',revision:2,edition_date:'2026-01-01',timezone:'UTC',day_revision:2,created_at:'2026-01-01T00:00:00Z',previous_id:null,reason:'theme_terminal',sections:[]},history:[editionVersion],rounds:[],cross_theme_status:'not_generated'}
const goal={display:{version_id:'v',title:'Robot learning',summary:'Research and product designs'},id:'g',project_id:'p',owner_user_id:'reader',status:'running',intent_json:{intent:'Robot learning'}}
const item={key:'m',source_item_id:'m',source_item_ids:['m'],title:'Author evidence',source_uri:'https://example.test/article',occurred_at:null,summary:null,access_level:'full' as const,reader_origin:'project' as const,read_status:'unread' as const,dismissed:false,favorite:false,available_at:'2026-01-01T00:00:00Z',contributions:[],topics:[],material_links:[]}
beforeEach(()=>{vi.clearAllMocks();vi.mocked(projectsApi.get).mockResolvedValue({current_user_can_write:false} as never);vi.mocked(sourceGoalsApi.list).mockResolvedValue({goals:[]});vi.mocked(projectReadingApi.composition).mockResolvedValue(composition as never);vi.mocked(informationDigestsApi.reading).mockResolvedValue({items:[item],total:1,next_cursor:null});vi.mocked(projectReadingApi.operations).mockResolvedValue({items:[],next_offset:null,limits:{}} as never);vi.mocked(projectReadingApi.favorite).mockResolvedValue({item_id:'m',favorite:true});vi.mocked(projectReadingApi.purposes).mockResolvedValue({choices:[],truncated:false});vi.mocked(projectReadingApi.start).mockResolvedValue({status:'queued',processing_id:'op'})})
function page(search=''){return render(<MemoryRouter initialEntries={['/projects/p/sources'+search]}><Routes><Route path="/projects/:projectId/sources" element={<ProjectReadingPage/>}/></Routes></MemoryRouter>)}
it('opens the durable composition by default without acquiring materials or executing',async()=>{page();expect(await screen.findByText(/Version 2/)).toBeVisible();expect(projectReadingApi.composition).toHaveBeenCalledWith('space','p',undefined,expect.anything());expect(informationDigestsApi.reading).not.toHaveBeenCalled();expect(projectReadingApi.start).not.toHaveBeenCalled()})
it('keeps both concrete versions when switching to an older body and back to the latest of that day',async()=>{
 const old={...editionVersion,id:'old',revision:1,day_revision:1,created_at:'2026-01-01T00:00:00Z'};
 vi.mocked(projectReadingApi.composition).mockImplementation(async(_space,_project,id)=>({...composition,today:'2026-01-02',latest:{...(id==='old'?old:editionVersion),sections:[]},history:[editionVersion,old]}) as never);
 page('?date=2026-01-01');
 const select=await screen.findByRole('button',{name:'Version history'});
 expect(select).toHaveTextContent('Version 2 · Latest');fireEvent.click(select);
 expect(screen.getAllByRole('option')).toHaveLength(2);
 fireEvent.click(screen.getByRole('option',{name:/Version 1/}));
 await waitFor(()=>expect(screen.getByRole('button',{name:'Version history'})).toHaveTextContent('Version 1'));
 fireEvent.click(screen.getByRole('button',{name:'Version history'}));
 expect(screen.getAllByRole('option')).toHaveLength(2);
 expect(screen.getByRole('option',{name:/Version 2 · Latest/})).toBeVisible();
 expect(screen.queryByRole('option',{name:/^Latest$/})).toBeNull();
 fireEvent.click(screen.getByRole('option',{name:/Version 2 · Latest/}));
 await waitFor(()=>expect(screen.getByRole('button',{name:'Version history'})).toHaveTextContent('Version 2 · Latest'));
 expect(projectReadingApi.composition).toHaveBeenLastCalledWith('space','p',undefined,expect.objectContaining({date:'2026-01-01'}));
 expect(projectReadingApi.start).not.toHaveBeenCalled();expect(projectReadingApi.retryComposition).not.toHaveBeenCalled();
});
it('favorites and explicit deep requests stay independent; filters are server queries',async()=>{page('?tab=materials');expect(await screen.findByRole('link',{name:'Author evidence'})).toHaveAttribute('href',expect.stringContaining('original=1'));fireEvent.click(screen.getByRole('button',{name:'Favorite'}));await waitFor(()=>expect(projectReadingApi.favorite).toHaveBeenCalledWith('space','p','m',true));expect(projectReadingApi.start).not.toHaveBeenCalled();fireEvent.click(screen.getByRole('button',{name:'Favorites only'}));await waitFor(()=>expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space',expect.objectContaining({favorite:'only'}),'p',expect.anything()));fireEvent.click(screen.getByRole('button',{name:'Deep read'}));expect(await screen.findByRole('dialog')).toBeVisible();expect(projectReadingApi.start).not.toHaveBeenCalled();fireEvent.click(screen.getAllByRole('button',{name:'Deep read'}).slice(-1)[0]);await waitFor(()=>expect(projectReadingApi.start).toHaveBeenCalledWith('space','p','m',{following:null}));expect(await screen.findByText(/No private deep readings/)).toBeVisible()})
it.each(['favorite', 'read'] as const)('refreshes the active materials filter after a pending %s write', async field => {
 let finish!: () => void
 if (field === 'favorite') {
   vi.mocked(projectReadingApi.favorite).mockImplementationOnce(() => new Promise(resolve => {
     finish = () => resolve({item_id:'m',favorite:true})
   }))
 } else {
   vi.mocked(informationDigestsApi.readingState).mockImplementationOnce(() => new Promise(resolve => {
     finish = () => resolve({updated:1})
   }))
 }
 vi.mocked(informationDigestsApi.reading)
   .mockResolvedValueOnce({items:[item],total:1,next_cursor:null})
   .mockResolvedValueOnce({items:[],total:0,next_cursor:null})
   .mockResolvedValueOnce({items:[{...item,favorite:true,read_status:'read'}],total:1,next_cursor:null})
 page('?tab=materials')
 fireEvent.click(await screen.findByRole('button',{name:field==='favorite'?'Favorite':'Mark read'}))
 if (field === 'favorite') fireEvent.click(screen.getByRole('button',{name:'Favorites only'}))
 else {
   fireEvent.click(screen.getByRole('button',{name:'Filter by reading state'}))
   fireEvent.click(screen.getByRole('option',{name:'Read'}))
 }
 await waitFor(() => expect(informationDigestsApi.reading).toHaveBeenCalledTimes(2))
 expect(screen.queryByRole('link',{name:item.title})).not.toBeInTheDocument()
 await act(async () => finish())
 expect(await screen.findByRole('link',{name:item.title})).toBeVisible()
 expect(informationDigestsApi.reading).toHaveBeenLastCalledWith(
   'space',expect.objectContaining(field==='favorite'?{favorite:'only'}:{view:'read'}),'p',expect.anything(),
 )
})

it.each([null, new TypeError('Offline'), Object.assign(new Error('Read denied'), {status:403})])('recovers after a favorite rejection (list error: %s)', async failure => {
 const other = {...item,key:'b',source_item_id:'b',title:'Still readable'}
 const remaining = {items:[other],total:1,next_cursor:null}
 let completeRead!: () => void
 vi.mocked(informationDigestsApi.reading)
   .mockResolvedValueOnce({items:[item,other],total:2,next_cursor:null})
   .mockImplementationOnce(() => new Promise((resolve, reject) => { completeRead = () => failure ? reject(failure) : resolve(remaining) }))
   .mockResolvedValueOnce(remaining)
 vi.mocked(projectReadingApi.favorite).mockRejectedValueOnce(Object.assign(new Error('Material missing'),{status:404}))
 page('?tab=materials')
 await screen.findByRole('link',{name:item.title})
 fireEvent.click(screen.getAllByRole('button',{name:'Favorite'})[0])
 await screen.findByRole('alert')
 expect(informationDigestsApi.reading).toHaveBeenCalledTimes(2)
 expect(screen.queryByRole('link',{name:item.title})).not.toBeInTheDocument()
 expect(screen.getByRole('link',{name:other.title})).toBeVisible()
 await act(async () => completeRead())
 expect(screen.queryByRole('link',{name:item.title})).not.toBeInTheDocument()
 if (failure && 'status' in failure) expect(screen.queryByRole('link',{name:other.title})).not.toBeInTheDocument()
 else expect(screen.getByRole('link',{name:other.title})).toBeVisible()
 fireEvent.click(within(screen.getByRole('alert')).getByRole('button'))
 await waitFor(() => expect(informationDigestsApi.reading).toHaveBeenCalledTimes(3))
 expect(await screen.findByRole('link',{name:other.title})).toBeVisible()
 expect(screen.queryByRole('alert')).not.toBeInTheDocument()
 expect(projectReadingApi.favorite).toHaveBeenCalledTimes(1)
})

it('keeps a rejected material hidden and preserves expanded rows when feedback supersedes recovery', async () => {
 const others = Array.from({length: 29}, (_, index) => ({...item,key:`b${index}`,source_item_id:`b${index}`,title:`Still readable ${index}`}))
 const extra = {...item,key:'extra',source_item_id:'extra',title:'Expanded row'}
 const original = {items:[item,...others],total:31,next_cursor:'more'}
 const remaining = {items:[...others,extra],total:30,next_cursor:null}
 let finishRecovery!: () => void
 let finishFeedback!: () => void
 vi.mocked(sourceGoalsApi.list).mockResolvedValue({goals:[goal]} as never)
 vi.mocked(projectReadingApi.favorite).mockRejectedValueOnce(Object.assign(new Error('Material missing'),{status:404}))
 vi.mocked(informationDigestsApi.reading)
   .mockResolvedValueOnce(original)
   .mockResolvedValueOnce({items:[extra],total:31,next_cursor:null})
   .mockImplementationOnce(() => new Promise(resolve => { finishRecovery = () => resolve(original) }))
   .mockImplementationOnce(() => new Promise(resolve => { finishFeedback = () => resolve(remaining) }))
 page('?tab=materials&topic=g')
 await screen.findByRole('link',{name:item.title})
 const otherRow = screen.getByRole('link',{name:others[0].title}).closest('li')!
 const feedback = within(otherRow).getByRole('button',{name:'Refresh after feedback',hidden:true})
 fireEvent.mouseDown(feedback)
 fireEvent.click(screen.getByRole('button',{name:'Load more'}))
 await screen.findByRole('link',{name:extra.title})
 fireEvent.click(screen.getAllByRole('button',{name:'Favorite'})[0])
 await screen.findByRole('alert')
 fireEvent.click(feedback)
 expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space',expect.objectContaining({limit:31,cursor:undefined}),'p',expect.anything())
 await act(async () => finishRecovery())
 expect(screen.queryByRole('link',{name:item.title})).not.toBeInTheDocument()
 expect(screen.getByRole('link',{name:extra.title})).toBeVisible()
 await act(async () => finishFeedback())
 expect(screen.queryByRole('link',{name:item.title})).not.toBeInTheDocument()
 expect(screen.getByRole('link',{name:extra.title})).toBeVisible()
})

it.each(['Try again', 'Load more'])('preserves expanded materials after feedback using %s', async control => {
 const first = Array.from({length: 30}, (_, index) => ({...item,key:`b${index}`,source_item_id:`b${index}`,title:`Material ${index}`}))
 const extra = {...item,key:'extra',source_item_id:'extra',title:'Expanded row'}
 vi.mocked(sourceGoalsApi.list).mockResolvedValue({goals:[goal]} as never)
 vi.mocked(informationDigestsApi.reading)
   .mockResolvedValueOnce({items:first,total:31,next_cursor:'more'})
   .mockResolvedValueOnce({items:[extra],total:32,next_cursor:'stale-cursor'})
   .mockRejectedValueOnce(new TypeError('Offline'))
   .mockRejectedValueOnce(new TypeError('Still offline'))
   .mockResolvedValueOnce({items:first,total:30,next_cursor:null})
 page('?tab=materials&topic=g')
 const row = (await screen.findByRole('link',{name:first[0].title})).closest('li')!
 const feedback = within(row).getByRole('button',{name:'Refresh after feedback',hidden:true})
 fireEvent.mouseDown(feedback)
 fireEvent.click(screen.getByRole('button',{name:'Load more'}))
 await screen.findByRole('link',{name:extra.title})
 fireEvent.click(feedback)
 for (const message of ['Offline', 'Still offline']) {
   const alert = await screen.findByRole('alert')
   expect(alert).toHaveTextContent(message)
   expect(screen.getByRole('link',{name:extra.title})).toBeVisible()
   expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space',expect.objectContaining({limit:31,cursor:undefined}),'p',expect.anything())
   await act(async () => fireEvent.click(screen.getByRole('button',{name:control})))
 }
 expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space',expect.objectContaining({limit:31,cursor:undefined}),'p',expect.anything())
 expect(screen.queryByRole('alert')).not.toBeInTheDocument()
 expect(screen.queryByRole('link',{name:extra.title})).not.toBeInTheDocument()
})

it('blocks repeat favorite writes until the refreshed state is visible', async () => {
 let completeRead!: () => void
 vi.mocked(informationDigestsApi.reading).mockImplementationOnce(async () => ({items:[item],total:1,next_cursor:null}))
   .mockImplementationOnce(() => new Promise(resolve => {
     completeRead = () => resolve({items:[{...item,favorite:true}],total:1,next_cursor:null})
   }))
 page('?tab=materials')
 const favorite = await screen.findByRole('button',{name:'Favorite'})
 fireEvent.click(favorite)
 await waitFor(() => expect(informationDigestsApi.reading).toHaveBeenCalledTimes(2))
 expect(favorite).toBeDisabled()
 fireEvent.click(favorite)
 expect(projectReadingApi.favorite).toHaveBeenCalledTimes(1)
 await act(async () => completeRead())
 expect(await screen.findByRole('button',{name:'Unfavorite'})).toBeEnabled()
})

it.each(['overview', 'materials'])('generates a valid materials return address from a %s URL with archive parameters', async tab => {
 if (tab === 'overview') vi.mocked(projectReadingApi.archivedTheme).mockRejectedValueOnce(new Error('Historical analysis unavailable'))
 page(`?tab=${tab}&archive=theme&briefing=historic&view=read`)
 if (tab === 'overview') fireEvent.keyDown(screen.getByRole('tab',{name:'Original materials'}),{key:'Enter'})
 const link = await screen.findByRole('link',{name:item.title})
 const returnTo = new URL(link.getAttribute('href')!, 'https://example.test').searchParams.get('returnTo')
 expect(readingReturnTo(returnTo,'p')).toBe('/projects/p/sources?tab=materials&view=read')
})

it('opens and confirms exactly the topic update a row delivers, never its material',async()=>{
 const change={...item,key:'topic-change:c1',topic_change:{id:'c1',goal_id:'g',kind:'evidenced_change' as const,evidence_url:'https://example.test/v2'}}
 vi.mocked(informationDigestsApi.reading).mockResolvedValue({items:[change],total:1,next_cursor:null} as never)
 vi.mocked(informationDigestsApi.readingState).mockResolvedValue({updated:1})
 page('?tab=materials')
 const href=(await screen.findByRole('link',{name:'Author evidence'})).getAttribute('href')!
 expect(new URL(href,'http://local').searchParams.get('change')).toBe('c1')
 expect(new URL(href,'http://local').searchParams.get('projectId')).toBe('p')
 fireEvent.click(screen.getByRole('button',{name:'Mark read'}))
 await waitFor(()=>expect(informationDigestsApi.readingState).toHaveBeenCalledWith('space','m',{topic_change_id:'c1',read_status:'read'},'p'))
})
it('restores a discussed project material to unread', async () => {
 vi.mocked(informationDigestsApi.reading).mockResolvedValue({items:[{...item,read_status:'discussed'}],total:1,next_cursor:null})
 vi.mocked(informationDigestsApi.readingState).mockResolvedValueOnce({updated:1})
 page('?tab=materials&view=read')
 fireEvent.click(await screen.findByRole('button',{name:'Restore unread'}))
 expect(informationDigestsApi.readingState).toHaveBeenCalledWith('space','m',{read_status:'unread'},'p')
})

it('retries a failed next materials page from the same cursor without removing loaded items', async () => {
 const second = {...item,key:'m2',source_item_id:'m2',title:'Additional evidence'}
 vi.mocked(informationDigestsApi.reading)
   .mockResolvedValueOnce({items:[item],total:2,next_cursor:'page-two'})
   .mockRejectedValueOnce(new TypeError('Network unavailable'))
   .mockResolvedValueOnce({items:[second],total:2,next_cursor:null})
 page('?tab=materials')
 expect(await screen.findByRole('link',{name:'Author evidence'})).toBeVisible()
 fireEvent.click(screen.getByRole('button',{name:'Load more'}))
 const alert = await screen.findByRole('alert')
 expect(screen.getByRole('link',{name:'Author evidence'})).toBeVisible()
 fireEvent.click(within(alert).getByRole('button'))
 expect(await screen.findByRole('link',{name:'Additional evidence'})).toBeVisible()
 expect(screen.getByRole('link',{name:'Author evidence'})).toBeVisible()
 expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space',expect.objectContaining({cursor:'page-two'}),'p',expect.anything())
})
it('private list is available independently of favorites and page opens never start a Run',async()=>{page('?tab=deep');expect(await screen.findByText(/No private deep readings/)).toBeVisible();expect(projectReadingApi.operations).toHaveBeenCalled();expect(projectReadingApi.start).not.toHaveBeenCalled();expect(projectReadingApi.favorite).not.toHaveBeenCalled()})
it('returns from an empty deep reading page directly to the first page', async () => {
 page('?tab=deep&ops_offset=9999')
 expect(await screen.findByText('No deep readings on this page.')).toBeVisible()
 expect(screen.queryByText(/No private deep readings/)).not.toBeInTheDocument()
 fireEvent.click(screen.getByRole('button', { name: 'Back to first page' }))
 expect(await screen.findByText(/No private deep readings/)).toBeVisible()
 expect(projectReadingApi.operations).toHaveBeenLastCalledWith('space', 'p', 0, expect.anything())
})
it('scope changes, A→B→A and logout discard late results; transient errors retain authorized history',async()=>{
 const pending:Array<{resolve:(v:string)=>void;reject:(e:unknown)=>void}>=[];let key='A';const read=()=>new Promise<string>((resolve,reject)=>pending.push({resolve,reject}));let reload=()=>{}
 function Probe(){const r=useReadingResource(key,read);reload=r.reload;return <p>{r.data??'empty'}</p>}
 const p=render(<Probe/>);key='B';p.rerender(<Probe/>);key='A';p.rerender(<Probe/>);await act(async()=>{pending[0].resolve('old secret');pending[2].resolve('current')});expect(await screen.findByText('current')).toBeVisible();expect(screen.queryByText('old secret')).toBeNull();await act(async()=>reload());await waitFor(()=>expect(pending).toHaveLength(4));await act(async()=>pending[3].reject({status:500}));expect(await screen.findByText('current')).toBeVisible();await act(async()=>reload());await waitFor(()=>expect(pending).toHaveLength(5));await act(async()=>pending[4].reject({status:403}));expect(await screen.findByText('empty')).toBeVisible();await act(async()=>reload());await waitFor(()=>expect(pending).toHaveLength(6));await act(async()=>{clearSessionResidue();pending[5].resolve('logout secret')});await waitFor(()=>expect(screen.queryByText('logout secret')).toBeNull());p.unmount()
})

it('needs-consent failure keeps the explicit request open and does not pretend it queued',async()=>{
 vi.mocked(projectReadingApi.start).mockResolvedValue({status:'needs_consent'});page('?tab=materials');await screen.findByRole('link',{name:'Author evidence'});fireEvent.click(screen.getByRole('button',{name:'Deep read'}));await screen.findByRole('dialog');fireEvent.click(screen.getAllByRole('button',{name:'Deep read'}).slice(-1)[0]);expect(await screen.findByText(/Source does not currently permit retained analysis/)).toBeVisible();expect(screen.getByRole('dialog')).toBeVisible();expect(projectReadingApi.operations).not.toHaveBeenCalled()
})

it('a content refusal clears private labels yet retains only owned cancellation handles until logout',async()=>{
 vi.mocked(projectReadingApi.operations).mockResolvedValueOnce({items:[{id:'owned-op',item_id:'m',run_id:'r',project_id:'p',title:'PRIVATE TITLE',purpose_version_id:'v',purpose_label:'PRIVATE PURPOSE',status:'running',withheld:false,report:null,created_at:'2026-01-01T00:00:00Z',generation:1,original:null}],next_offset:null,limits:{attemptsPerInput:3,runSeconds:600}} as never).mockRejectedValue({status:403});
 vi.mocked(projectReadingApi.cancel).mockResolvedValue({space_id:'space',project_id:'p',user_id:'reader',operation_id:'owned-op',id:'owned-op',run_id:'r',status:'cancelling'});page('?tab=deep');expect(await screen.findByText('PRIVATE TITLE')).toBeVisible();fireEvent.click(screen.getByRole('button',{name:'Refresh'}));expect(await screen.findByText(/Previously visible private requests/)).toBeVisible();expect(screen.queryByText('PRIVATE TITLE')).toBeNull();expect(screen.queryByText(/PRIVATE PURPOSE/)).toBeNull();fireEvent.click(screen.getByRole('button',{name:/^Cancel(?: request \d+)?$/}));await waitFor(()=>expect(projectReadingApi.cancel).toHaveBeenCalledWith('space','p','owned-op'));expect(await screen.findByText(/Cancellation requested/)).toBeVisible();await act(async()=>clearSessionResidue());expect(screen.queryByText(/Cancellation requested/)).toBeNull()
})

it('selects the exact Following connection, including two memberships of the same purpose version',async()=>{
 vi.mocked(projectReadingApi.purposes).mockResolvedValue({choices:[{goal_id:'g',version_id:'v',connection_id:'one',label:'Primary membership'},{goal_id:'g',version_id:'v',connection_id:'two',label:'Second membership'}],truncated:false});page('?tab=materials');await screen.findByRole('link',{name:'Author evidence'});fireEvent.click(screen.getByRole('button',{name:'Deep read'}));const purpose=await screen.findByRole('button',{name:'Purpose for this reading'});fireEvent.click(purpose);fireEvent.click(await screen.findByRole('option',{name:'Second membership'}));fireEvent.click(screen.getAllByRole('button',{name:'Deep read'}).slice(-1)[0]);await waitFor(()=>expect(projectReadingApi.start).toHaveBeenCalledWith('space','p','m',{following:{goal_id:'g',version_id:'v',connection_id:'two'}}));
})

it('retries a failed deep read submission with the selected purpose', async () => {
 vi.mocked(projectReadingApi.purposes).mockResolvedValue({choices:[{goal_id:'g',version_id:'v',connection_id:'c',label:'Selected purpose'}],truncated:false})
 vi.mocked(projectReadingApi.start).mockRejectedValueOnce(Object.assign(new Error('Temporary failure'),{status:503}))
 page('?tab=materials')
 fireEvent.click(await screen.findByRole('button',{name:'Deep read'}))
 const dialog = within(await screen.findByRole('dialog'))
 fireEvent.click(await dialog.findByRole('button',{name:'Purpose for this reading'}))
 fireEvent.click(await screen.findByRole('option',{name:'Selected purpose'}))
 fireEvent.click(dialog.getByRole('button',{name:'Deep read'}))
 fireEvent.click(within(await dialog.findByRole('alert')).getByRole('button'))
 await waitFor(() => expect(projectReadingApi.start).toHaveBeenCalledTimes(2))
 expect(vi.mocked(projectReadingApi.start).mock.calls[1]).toEqual(vi.mocked(projectReadingApi.start).mock.calls[0])
 expect(projectReadingApi.purposes).toHaveBeenCalledTimes(1)
})

it('refreshes a conflicting Following purpose and waits for a new choice', async () => {
 const old = {goal_id:'g',version_id:'old',connection_id:'c',label:'Old purpose'}
 const next = {...old,version_id:'new',label:'New purpose'}
 let finish!: () => void
 vi.mocked(projectReadingApi.purposes)
   .mockResolvedValueOnce({choices:[old],truncated:false})
   .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({choices:[next],truncated:false}) }))
 vi.mocked(projectReadingApi.start).mockRejectedValueOnce(Object.assign(new Error('Purpose changed'),{status:409,payload:{error:{metadata:{code:'deep_read_purpose_changed'}}}}))
 page('?tab=materials')
 fireEvent.click(await screen.findByRole('button',{name:'Deep read'}))
 const dialog = within(await screen.findByRole('dialog'))
 const purpose = await dialog.findByRole('button',{name:'Purpose for this reading'})
 fireEvent.click(purpose)
 fireEvent.click(await screen.findByRole('option',{name:old.label}))
 const start = dialog.getByRole('button',{name:'Deep read'})
 fireEvent.click(start)
 await dialog.findByText('Purpose changed')
 expect(projectReadingApi.purposes).toHaveBeenCalledTimes(2)
 expect(start).toBeDisabled()
 expect(purpose).toBeDisabled()
 await act(async () => finish())
 fireEvent.click(start)
 expect(projectReadingApi.start).toHaveBeenCalledTimes(1)
 fireEvent.click(purpose)
 fireEvent.click(await screen.findByRole('option',{name:next.label}))
 fireEvent.click(start)
 await waitFor(() => expect(projectReadingApi.start).toHaveBeenCalledTimes(2))
 expect(projectReadingApi.start).toHaveBeenLastCalledWith('space','p','m',{following:{goal_id:'g',version_id:'new',connection_id:'c'}})
})

it('opens a new deep read from a third-generation operation', async () => {
 const op = {id:'past',item_id:'m',title:'Historical operation',status:'completed',generation:3,created_at:'2026-01-01T00:00:00Z'}
 vi.mocked(projectReadingApi.operations).mockResolvedValue({items:[op],next_offset:null,limits:{}} as never)
 vi.mocked(projectReadingApi.start).mockResolvedValueOnce({status:'succeeded',processing_id:'past',reused_generation:3})
 vi.mocked(projectReadingApi.purposes).mockResolvedValue({choices:[{goal_id:'g',version_id:'v',connection_id:'c',label:'Different purpose'}],truncated:false})
 page('?tab=deep')
 fireEvent.click(await screen.findByRole('button',{name:'Start a new deep read'}))
 const dialog = within(await screen.findByRole('dialog'))
 const submit = await dialog.findByRole('button',{name:'Deep read'})
 await waitFor(()=>expect(submit).toBeEnabled())
 fireEvent.click(submit)
 await waitFor(()=>expect(projectReadingApi.start).toHaveBeenCalledWith('space','p','m',{following:null}))
 expect(await dialog.findByText(/already have three attempts/)).toBeVisible()
 fireEvent.click(dialog.getByRole('button',{name:'Purpose for this reading'}))
 fireEvent.click(await screen.findByRole('option',{name:'Different purpose'}))
 expect(dialog.queryByText(/already have three attempts/)).not.toBeInTheDocument()
})

it.each([false,true])('can start a new deep read with an unlisted historical purpose (truncated: %s)', async truncated => {
 const {DeepReadRequest} = await import('./DeepReadRequest')
 const old = {goal_id:'g',version_id:'old',connection_id:'c',label:'Old purpose'}
 const next = {...old,version_id:'new',label:'New purpose'}
 vi.mocked(projectReadingApi.purposes).mockResolvedValue({choices:[next],truncated})
 render(<MemoryRouter><DeepReadRequest space="space" project="p" user="reader" item="m" previous={{id:'past',following:old} as never} onClose={vi.fn()} onStarted={vi.fn()}/></MemoryRouter>)
 const fresh = await screen.findByRole('button',{name:'Start a new deep read'})
 expect(screen.getByText(truncated ? /could not confirm the purpose/ : /is no longer available/)).toBeVisible()
 if (truncated) expect(screen.getByRole('button',{name:'Try again'})).toBeEnabled()
 else expect(screen.getByRole('button',{name:'Try again'})).toBeDisabled()
 fireEvent.click(fresh)
 const submit=screen.getByRole('button',{name:'Deep read'})
 expect(submit).toBeDisabled()
 fireEvent.click(screen.getByRole('button',{name:'Purpose for this reading'}))
 fireEvent.click(await screen.findByRole('option',{name:next.label}))
 fireEvent.click(submit)
 await waitFor(()=>expect(projectReadingApi.start).toHaveBeenCalledWith('space','p','m',{following:{goal_id:'g',version_id:'new',connection_id:'c'}}))
 expect(projectReadingApi.start).toHaveBeenCalledTimes(1)
})

it('submits the exact frozen Following purpose when the choice list is truncated', async () => {
 const {DeepReadRequest} = await import('./DeepReadRequest')
 const following = {goal_id:'g',version_id:'old',connection_id:'c'}
 vi.mocked(projectReadingApi.purposes).mockResolvedValue({choices:[],truncated:true})
 render(<MemoryRouter><DeepReadRequest space="space" project="p" user="reader" item="m" previous={{id:'past',following} as never} onClose={vi.fn()} onStarted={vi.fn()}/></MemoryRouter>)
 const retry=await screen.findByRole('button',{name:'Try again'})
 await waitFor(()=>expect(retry).toBeEnabled())
 fireEvent.click(retry)
 await waitFor(()=>expect(projectReadingApi.start).toHaveBeenCalledWith('space','p','m',{following,retry_of:'past'}))
})

it.each([403,409])('blocks reusing a refused frozen purpose (HTTP %s)', async status => {
 const {DeepReadRequest} = await import('./DeepReadRequest')
 const following = {goal_id:'g',version_id:'old',connection_id:'c'}
 vi.mocked(projectReadingApi.purposes).mockResolvedValue({choices:[],truncated:true})
 vi.mocked(projectReadingApi.start).mockRejectedValueOnce(Object.assign(new Error('Following purpose not available for this material'),{
   status,payload:status===409?{error:{metadata:{code:'deep_read_purpose_changed'}}}:undefined,
 }))
 render(<MemoryRouter><DeepReadRequest space="space" project="p" user="reader" item="m" previous={{id:'past',following} as never} onClose={vi.fn()} onStarted={vi.fn()}/></MemoryRouter>)
 const retry=await screen.findByRole('button',{name:'Try again'})
 await waitFor(()=>expect(retry).toBeEnabled())
 fireEvent.click(retry)
 await screen.findByText("Following purpose not available for this material")
 expect(await screen.findByRole('button',{name:'Start a new deep read'})).toBeVisible()
 expect(retry).toBeDisabled()
 fireEvent.click(retry)
 expect(projectReadingApi.start).toHaveBeenCalledTimes(1)
 expect(projectReadingApi.purposes).toHaveBeenCalledTimes(status===409?2:1)
 expect(screen.getByRole('button',{name:'Start a new deep read'})).toBeEnabled()
})

it.each([[403,undefined],[409,'deep_read_inputs_changed'],[409,'deep_read_purpose_changed']])('remembers a historical start refusal (HTTP %s, %s) across history pages', async (status, code) => {
 const op = {id:'past',item_id:'m',title:'Historical operation',status:'failed',generation:1,created_at:'2026-01-01T00:00:00Z'}
 vi.mocked(projectReadingApi.operations).mockImplementation(async (_space,_project,offset)=>({items:offset?[]:[op],next_offset:offset?null:25,limits:{}} as never))
 vi.mocked(projectReadingApi.start).mockRejectedValueOnce(Object.assign(new Error('Historical inputs rejected'),{
   status,payload:code?{error:{metadata:{code}}}:undefined,
 }))
 page('?tab=deep')
 fireEvent.click(await screen.findByRole('button',{name:'Try again'}))
 const dialog=within(await screen.findByRole('dialog'))
 const retry=dialog.getByRole('button',{name:'Try again'})
 await waitFor(()=>expect(retry).toBeEnabled())
 fireEvent.click(retry)
 await dialog.findByText('Historical inputs rejected')
 expect(retry).toBeDisabled()
 fireEvent.click(dialog.getByRole('button',{name:'Close'}))
 expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
 fireEvent.click(screen.getByRole('button',{name:'Next item'}))
 await waitFor(()=>expect(screen.getByRole('button',{name:'Previous item'})).toBeEnabled())
 fireEvent.click(screen.getByRole('button',{name:'Previous item'}))
 await screen.findByText(op.title)
 expect(screen.queryByRole('button',{name:'Try again'})).not.toBeInTheDocument()
 fireEvent.click(screen.getByRole('button',{name:'Start a new deep read'}))
 const submit=within(await screen.findByRole('dialog')).getByRole('button',{name:'Deep read'})
 await waitFor(()=>expect(submit).toBeEnabled())
 fireEvent.click(submit)
 await waitFor(()=>expect(projectReadingApi.start).toHaveBeenCalledTimes(2))
 expect(projectReadingApi.start).toHaveBeenNthCalledWith(1,'space','p','m',{following:null,retry_of:'past'})
 expect(projectReadingApi.start).toHaveBeenNthCalledWith(2,'space','p','m',{following:null})
})

it.each(['success','still-readable','withheld'])('restores a checked historical retry and handles later refusal: %s', async outcome => {
 const missing=outcome!=='success'
 const following={goal_id:'g',version_id:'v',connection_id:'c'}
 const op={id:'past',item_id:'m',title:'Historical operation',status:'failed',generation:1,created_at:'2026-01-01T00:00:00Z',following}
 const available={choices:[{...following,label:'Resumed purpose'}],truncated:false}
 vi.mocked(projectReadingApi.operations).mockResolvedValue({items:[op],next_offset:null,limits:{}} as never)
 vi.mocked(projectReadingApi.purposes).mockResolvedValue(available)
   .mockResolvedValueOnce(available).mockResolvedValueOnce({choices:[],truncated:true})
   .mockResolvedValueOnce(available).mockResolvedValueOnce({choices:[],truncated:true})
 vi.mocked(projectReadingApi.start).mockRejectedValueOnce(Object.assign(new Error('Following paused'),{
   status:409,payload:{error:{metadata:{code:'deep_read_purpose_changed'}}},
 }))
 if(missing) vi.mocked(projectReadingApi.start).mockRejectedValueOnce(Object.assign(new Error('Source missing'),{status:404}))
 if(outcome==='still-readable') vi.mocked(projectReadingApi.operations).mockImplementation(async()=>({items:[op],next_offset:null,limits:{}} as never))
 if(outcome==='withheld') vi.mocked(projectReadingApi.operations)
  .mockResolvedValueOnce({items:[op],next_offset:null,limits:{}} as never)
  .mockResolvedValueOnce({items:[{...op,withheld:true}],next_offset:null,limits:{}} as never)
 page('?tab=deep')
 fireEvent.click(await screen.findByRole('button',{name:'Try again'}))
 const dialog=within(await screen.findByRole('dialog'))
 const retry=dialog.getByRole('button',{name:'Try again'})
 await waitFor(()=>expect(retry).toBeEnabled())
 fireEvent.click(retry)
 await dialog.findByText('Following paused')
 fireEvent.click(dialog.getByRole('button',{name:'Close'}))
 fireEvent.click(await screen.findByRole('button',{name:'Check historical purpose'}))
 const restored=await screen.findByRole('button',{name:'Try again'})
 expect(projectReadingApi.start).toHaveBeenCalledTimes(1)
 expect(projectReadingApi.purposes).toHaveBeenLastCalledWith('space','p','m',{following})
 fireEvent.click(restored)
 const restoredRetry=within(await screen.findByRole('dialog')).getByRole('button',{name:'Try again'})
 await waitFor(()=>expect(restoredRetry).toBeEnabled())
 const restoredDialog=within(screen.getByRole('dialog'))
 expect(restoredDialog.getByRole('button',{name:'Purpose for this reading'})).toHaveTextContent('Resumed purpose')
 expect(restoredDialog.queryByText(/could not confirm the purpose/)).not.toBeInTheDocument()
 expect(restoredDialog.queryByRole('button',{name:'Start a new deep read'})).not.toBeInTheDocument()
 fireEvent.click(restoredRetry)
 await waitFor(()=>expect(projectReadingApi.start).toHaveBeenNthCalledWith(2,'space','p','m',{following,retry_of:'past'}))
 if(missing){
  await restoredDialog.findByText('Source missing')
  expect(restoredRetry).toBeDisabled()
  expect(restoredDialog.getByRole('button',{name:'Purpose for this reading'})).not.toHaveTextContent('Resumed purpose')
  fireEvent.click(restoredRetry)
  expect(projectReadingApi.start).toHaveBeenCalledTimes(2)
  fireEvent.click(restoredDialog.getByRole('button',{name:'Close'}))
  expect(screen.queryByRole('button',{name:'Try again'})).not.toBeInTheDocument()
  if(outcome==='withheld'){
   expect(projectReadingApi.operations).toHaveBeenCalledTimes(2)
   expect(screen.queryByText(op.title)).not.toBeInTheDocument()
   expect(screen.queryByRole('button',{name:'Start a new deep read'})).not.toBeInTheDocument()
  }else expect(await screen.findByRole('button',{name:'Start a new deep read'})).toBeEnabled()
 }
})

it('hides a card after a late 404 even if a newer history snapshot was already displayed', async () => {
 const op={id:'past',item_id:'m',title:'Original history',status:'failed',generation:1,created_at:'2026-01-01T00:00:00Z'}
 const snapshot=(items:unknown[])=>({items,next_offset:null,limits:{}} as never)
 let rejectWrite!: (error: Error) => void
 vi.mocked(projectReadingApi.operations)
  .mockResolvedValueOnce(snapshot([op]))
  .mockResolvedValueOnce(snapshot([{...op,title:'Refreshed history'}]))
  .mockRejectedValueOnce(new TypeError('History offline'))
  .mockResolvedValueOnce(snapshot([{...op,withheld:true}]))
 vi.mocked(projectReadingApi.start).mockImplementationOnce(()=>new Promise((_,reject)=>{rejectWrite=reject}))
 page('?tab=deep')
 const refresh=await screen.findByRole('button',{name:'Refresh'})
 fireEvent.click(await screen.findByRole('button',{name:'Try again'}))
 const dialog=within(await screen.findByRole('dialog'))
 const retry=dialog.getByRole('button',{name:'Try again'})
 await waitFor(()=>expect(retry).toBeEnabled())
 fireEvent.click(retry)
 fireEvent.click(refresh)
 await screen.findByText('Refreshed history')
 await act(async()=>rejectWrite(Object.assign(new Error('Material missing'),{status:404})))
 await dialog.findByText('Material missing')
 fireEvent.click(dialog.getByRole('button',{name:'Close'}))
 expect(await screen.findByText('History offline')).toBeVisible()
 expect(screen.queryByText('Refreshed history')).not.toBeInTheDocument()
 expect(screen.queryByRole('button',{name:'Start a new deep read'})).not.toBeInTheDocument()
 fireEvent.click(within(screen.getByRole('alert')).getByRole('button'))
 await waitFor(()=>expect(projectReadingApi.operations).toHaveBeenCalledTimes(4))
 expect(screen.queryByText('Original history')).not.toBeInTheDocument()
})

it('lets a slow history refresh finish before polling again', async () => {
 const active={id:'active',item_id:'m',title:'Running operation',status:'running',generation:1,created_at:'2026-01-01T00:00:00Z'}
 const snapshot=(status:string)=>({items:[{...active,status}],next_offset:null,limits:{}} as never)
 let resolveRead!:()=>void
 vi.mocked(projectReadingApi.operations)
  .mockResolvedValueOnce(snapshot('running'))
  .mockImplementationOnce(()=>new Promise(resolve=>{resolveRead=()=>resolve(snapshot('completed'))}))
 vi.useFakeTimers()
 try{
  await act(async()=>{page('?tab=deep')})
  expect(screen.getByText(active.title)).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:'Refresh'}))
  const options=vi.mocked(projectReadingApi.operations).mock.calls[1][3]
  await act(async()=>{await vi.advanceTimersByTimeAsync(15000)})
  expect(projectReadingApi.operations).toHaveBeenCalledTimes(2)
  expect(options?.signal?.aborted).toBe(false)
  await act(async()=>resolveRead())
  expect(screen.getByRole('button',{name:'Request another version'})).toBeVisible()
 }finally{vi.useRealTimers()}
})

it('rechecks material availability before allowing another new deep read after a 404', async () => {
 const op={id:'past',item_id:'m',title:'Historical operation',status:'completed',generation:3,created_at:'2026-01-01T00:00:00Z'}
 let finish!:()=>void
 let finishHistory!:()=>void
 vi.mocked(projectReadingApi.operations)
  .mockResolvedValueOnce({items:[op],next_offset:null,limits:{}} as never)
  .mockImplementationOnce(()=>new Promise(resolve=>{finishHistory=()=>resolve({items:[{...op,withheld:true}],next_offset:null,limits:{}} as never)}))
 vi.mocked(projectReadingApi.purposes).mockResolvedValueOnce({choices:[],truncated:false})
  .mockImplementationOnce(()=>new Promise(resolve=>{finish=()=>resolve({choices:[],truncated:false})}))
 vi.mocked(projectReadingApi.start).mockRejectedValueOnce(Object.assign(new Error('Missing material'),{status:404}))
 page('?tab=deep')
 fireEvent.click(await screen.findByRole('button',{name:'Start a new deep read'}))
 const dialog=within(await screen.findByRole('dialog'))
 const submit=dialog.getByRole('button',{name:'Deep read'})
 await waitFor(()=>expect(submit).toBeEnabled())
 fireEvent.click(submit)
 await dialog.findByText('Missing material')
 expect(submit).toBeDisabled()
 await act(async()=>finish())
 expect(submit).toBeDisabled()
 await act(async()=>finishHistory())
 expect(submit).toBeDisabled()
 fireEvent.click(submit)
 expect(projectReadingApi.start).toHaveBeenCalledTimes(1)
 fireEvent.click(dialog.getByRole('button',{name:'Close'}))
 expect(screen.queryByText(op.title)).not.toBeInTheDocument()
})

it.each(['denied','recovered','only-missing'])('keeps missing cancellation handles hidden (%s)', async outcome => {
 const op={id:'a',item_id:'m',title:'Active operation',status:'running',generation:1,created_at:'2026-01-01T00:00:00Z'}
 const items=outcome==='only-missing'?[op]:[op,{...op,id:'b'}]
 const firstPage={items,next_offset:25,limits:{}} as never
 vi.mocked(projectReadingApi.operations)
  .mockResolvedValueOnce(firstPage)
  .mockRejectedValueOnce(Object.assign(new Error('History denied'),{status:403}))
 if(outcome!=='denied') vi.mocked(projectReadingApi.operations).mockResolvedValueOnce(firstPage)
 else vi.mocked(projectReadingApi.operations).mockRejectedValueOnce(Object.assign(new Error('History denied'),{status:403}))
 vi.mocked(projectReadingApi.cancel).mockRejectedValueOnce(Object.assign(new Error('Cancel missing'),{status:404}))
 page('?tab=deep')
 await screen.findAllByText(op.title)
 fireEvent.click(screen.getByRole('button',{name:'Refresh'}))
 await screen.findByText('History denied')
 fireEvent.click(screen.getAllByRole('button',{name:/^Cancel(?: request \d+)?$/})[0])
 await screen.findByText('Cancel missing')
 if(outcome!=='denied'){
  vi.mocked(projectReadingApi.operations)
   .mockResolvedValueOnce({items:[],next_offset:null,limits:{}} as never)
   .mockResolvedValueOnce(firstPage)
  await waitFor(()=>expect(screen.getByRole('button',{name:'Next item'})).toBeEnabled())
  fireEvent.click(screen.getByRole('button',{name:'Next item'}))
  await waitFor(()=>expect(screen.getByRole('button',{name:'Previous item'})).toBeEnabled())
  fireEvent.click(screen.getByRole('button',{name:'Previous item'}))
  await screen.findAllByText(op.title)
  expect(screen.queryAllByRole('button',{name:/^Cancel(?: request \d+)?$/})).toHaveLength(outcome==='only-missing'?0:1)
 }
 if(outcome==='only-missing'){
  vi.mocked(projectReadingApi.operations).mockRejectedValueOnce(Object.assign(new Error('History denied again'),{status:403}))
  fireEvent.click(screen.getByRole('button',{name:'Refresh'}))
  await screen.findByText('History denied again')
  expect(screen.queryByText(/You can still request cancellation/)).not.toBeInTheDocument()
  expect(screen.queryByRole('button',{name:/^Cancel(?: request \d+)?$/})).not.toBeInTheDocument()
  return
 }
 const remaining=await screen.findByRole('button',{name:/^Cancel(?: request \d+)?$/})
 expect(projectReadingApi.operations).toHaveBeenCalledTimes(outcome==='denied'?3:5)
 expect(remaining).toBeEnabled()
 fireEvent.click(remaining)
 await waitFor(()=>expect(projectReadingApi.cancel).toHaveBeenNthCalledWith(2,'space','p','b'))
 if(outcome==='denied'){
  vi.mocked(projectReadingApi.cancelEligibility).mockResolvedValueOnce({can_request_cancel:true})
  fireEvent.click(await screen.findByRole('button',{name:'Check cancellation for request 1'}))
  expect(await screen.findByRole('button',{name:'Cancel request 1'})).toBeEnabled()
  expect(screen.queryByText(op.title)).not.toBeInTheDocument()
  expect(projectReadingApi.cancelEligibility).toHaveBeenCalledWith('space','p','a')
  expect(projectReadingApi.cancel).toHaveBeenCalledTimes(2)
 }

})

it.each([true,false])('keeps both cancellation outcomes (failure first: %s)', async failureFirst => {
 const op={id:'a',item_id:'m',title:'Active operation',status:'running',generation:1,created_at:'2026-01-01T00:00:00Z'}
 vi.mocked(projectReadingApi.operations)
  .mockResolvedValueOnce({items:[op,{...op,id:'b'}],next_offset:null,limits:{}} as never)
  .mockRejectedValueOnce(Object.assign(new Error('History denied'),{status:403}))
 let rejectFirst!: (error: Error) => void
 let resolveSecond!: (value: never) => void
 vi.mocked(projectReadingApi.cancel)
  .mockImplementationOnce(()=>new Promise((_,reject)=>{rejectFirst=reject}))
  .mockImplementationOnce(()=>new Promise(resolve=>{resolveSecond=resolve}))
 page('?tab=deep')
 await screen.findAllByText(op.title)
 fireEvent.click(screen.getByRole('button',{name:'Refresh'}))
 await screen.findByText('History denied')
 const first=screen.getByRole('button',{name:'Cancel request 1'})
 const second=screen.getByRole('button',{name:'Cancel request 2'})
 fireEvent.click(first)
 fireEvent.click(second)
 const fail=()=>rejectFirst(new Error('Cancellation failed'))
 const succeed=()=>resolveSecond(undefined as never)
 await act(async()=>{if(failureFirst)fail();else succeed()})
 await act(async()=>{if(failureFirst)succeed();else fail()})
 expect(screen.getAllByRole('alert').some(alert=>alert.textContent?.includes('Request 1: Cancellation failed'))).toBe(true)
 expect(screen.getAllByRole('status').some(status=>status.textContent?.includes('Request 2: Cancellation requested'))).toBe(true)
 expect(screen.queryByRole('button',{name:'Cancel request 2'})).not.toBeInTheDocument()
 expect(screen.getByRole('button',{name:/^Cancel(?: request \d+)?$/})).toBeEnabled()
})

it('keeps a cancellation refusal received after paging', async () => {
 const op={id:'a',item_id:'m',title:'First page operation',status:'running',generation:1,created_at:'2026-01-01T00:00:00Z'}
 const firstPage={items:[op,{...op,id:'b',title:'Other active operation'}],next_offset:25,limits:{}} as never
 const secondPage={items:[{...op,id:'c',title:'Second page operation'}],next_offset:null,limits:{}} as never
 vi.mocked(projectReadingApi.operations)
  .mockResolvedValueOnce(firstPage)
  .mockResolvedValueOnce(secondPage)
  .mockResolvedValueOnce(secondPage)
  .mockResolvedValueOnce(firstPage)
 let resolveOther!: (value: never) => void
 let rejectCancel!: (error: Error) => void
 vi.mocked(projectReadingApi.cancel).mockImplementationOnce(() => new Promise((_,reject) => { rejectCancel=reject })).mockImplementationOnce(() => new Promise(resolve => { resolveOther=resolve }))
 page('?tab=deep')
 await screen.findByText(op.title)
 fireEvent.click(screen.getAllByRole('button',{name:/^Cancel(?: request \d+)?$/})[0])
 fireEvent.click(screen.getByRole('button',{name:'Next item'}))
 const previous=await screen.findByRole('button',{name:'Previous item'})
 await waitFor(()=>expect(previous).toBeEnabled())
 const cancelOther=await screen.findByRole('button',{name:/^Cancel(?: request \d+)?$/})
 expect(cancelOther).toBeEnabled()
 fireEvent.click(cancelOther)
 expect(projectReadingApi.cancel).toHaveBeenNthCalledWith(2,'space','p','c')
 await act(async()=>rejectCancel(Object.assign(new Error('Late cancellation refusal'),{status:404})))
 expect(screen.queryByText('Late cancellation refusal')).not.toBeInTheDocument()
 expect(cancelOther).toBeDisabled()
 await waitFor(()=>expect(previous).toBeEnabled())
 fireEvent.click(previous)
 await screen.findByText(op.title)
 expect(screen.getAllByRole('button',{name:/^Cancel(?: request \d+)?$/})).toHaveLength(1)
 expect(screen.getByRole('button',{name:/^Cancel(?: request \d+)?$/})).toBeEnabled()
 await act(async()=>resolveOther(undefined as never))
})

it('does not show cancellation feedback after returning to the originating page', async () => {
 const op={id:'a',item_id:'m',title:'Original page operation',status:'running',generation:1,created_at:'2026-01-01T00:00:00Z'}
 const first={items:[op],next_offset:25,limits:{}} as never
 vi.mocked(projectReadingApi.operations)
  .mockResolvedValueOnce(first)
  .mockResolvedValueOnce({items:[],next_offset:null,limits:{}} as never)
  .mockResolvedValueOnce(first)
  .mockResolvedValueOnce(first)
 let rejectCancel!: (error: Error) => void
 vi.mocked(projectReadingApi.cancel).mockImplementationOnce(()=>new Promise((_,reject)=>{rejectCancel=reject}))
 page('?tab=deep')
 await screen.findByText(op.title)
 fireEvent.click(screen.getByRole('button',{name:'Cancel'}))
 fireEvent.click(screen.getByRole('button',{name:'Next item'}))
 const previous=screen.getByRole('button',{name:'Previous item'})
 await waitFor(()=>expect(previous).toBeEnabled())
 fireEvent.click(previous)
 await screen.findByText(op.title)
 await act(async()=>rejectCancel(Object.assign(new Error('Old visit refusal'),{status:404})))
 expect(screen.queryByText('Old visit refusal')).not.toBeInTheDocument()
 expect(screen.queryByRole('button',{name:'Cancel'})).not.toBeInTheDocument()
})

it('retains an in-flight cancellation while switching reading tabs', async () => {
 const op={id:'a',item_id:'m',title:'Active cancellation',status:'running',generation:1,created_at:'2026-01-01T00:00:00Z'}
 const history={items:[op],next_offset:null,limits:{}} as never
 vi.mocked(projectReadingApi.operations).mockResolvedValue(history)
 let rejectCancel!: (error: Error) => void
 vi.mocked(projectReadingApi.cancel).mockImplementationOnce(()=>new Promise((_,reject)=>{rejectCancel=reject}))
 page('?tab=deep')
 fireEvent.click(await screen.findByRole('button',{name:'Cancel'}))
 fireEvent.keyDown(screen.getByRole('tab',{name:'Original materials'}),{key:'Enter'})
 expect(screen.queryByRole('button',{name:'Cancel'})).not.toBeInTheDocument()
 fireEvent.keyDown(screen.getByRole('tab',{name:'Deep readings'}),{key:'Enter'})
 expect(await screen.findByRole('button',{name:'Cancel'})).toBeDisabled()
 await act(async()=>rejectCancel(Object.assign(new Error('Abandoned tab refusal'),{status:404})))
 expect(screen.queryByText('Abandoned tab refusal')).not.toBeInTheDocument()
 expect(screen.queryByRole('button',{name:'Cancel'})).not.toBeInTheDocument()
 expect(projectReadingApi.cancel).toHaveBeenCalledTimes(1)
})

it('rechecks permission before showing history on return to the deep reading tab', async () => {
 const op={id:'a',item_id:'m',title:'Previously readable history',status:'completed',generation:1,created_at:'2026-01-01T00:00:00Z'}
 let rejectRead!: (error: Error) => void
 vi.mocked(projectReadingApi.operations)
  .mockResolvedValueOnce({items:[op],next_offset:null,limits:{}} as never)
  .mockImplementationOnce(()=>new Promise((_,reject)=>{rejectRead=reject}))
 page('?tab=deep')
 await screen.findByText(op.title)
 fireEvent.keyDown(screen.getByRole('tab',{name:'Original materials'}),{key:'Enter'})
 expect(projectReadingApi.operations).toHaveBeenCalledTimes(1)
 fireEvent.keyDown(screen.getByRole('tab',{name:'Deep readings'}),{key:'Enter'})
 expect(projectReadingApi.operations).toHaveBeenCalledTimes(2)
 expect(screen.queryByText(op.title)).not.toBeInTheDocument()
 await act(async()=>rejectRead(Object.assign(new Error('History access ended'),{status:403})))
 expect(screen.getByText('History access ended')).toBeVisible()
 expect(screen.queryByText(op.title)).not.toBeInTheDocument()
})

it('restores a refused cancellation only after a successful eligibility check', async () => {
 const op={id:'a',item_id:'m',title:'Active operation',status:'running',generation:1,created_at:'2026-01-01T00:00:00Z'}
 vi.mocked(projectReadingApi.operations).mockResolvedValue({items:[op],next_offset:null,limits:{}} as never)
 vi.mocked(projectReadingApi.cancel).mockRejectedValueOnce(Object.assign(new Error('Cancellation refused'),{status:404}))
 vi.mocked(projectReadingApi.cancelEligibility)
  .mockResolvedValueOnce({can_request_cancel:false})
  .mockResolvedValueOnce({can_request_cancel:true})
 page('?tab=deep')
 fireEvent.click(await screen.findByRole('button',{name:'Cancel'}))
 const check=await screen.findByRole('button',{name:'Check cancellation availability'})
 await waitFor(()=>expect(check).toBeEnabled())
 fireEvent.click(check)
 await screen.findByText('Cancellation is currently unavailable.')
 expect(screen.queryByRole('button',{name:'Cancel'})).not.toBeInTheDocument()
 fireEvent.click(check)
 expect(await screen.findByRole('button',{name:'Cancel'})).toBeEnabled()
 expect(projectReadingApi.cancelEligibility).toHaveBeenNthCalledWith(2,'space','p','a')
 expect(projectReadingApi.cancel).toHaveBeenCalledTimes(1)
})

it('discards a historical refusal that arrives after session cleanup', async () => {
 const {DeepReadRequest} = await import('./DeepReadRequest')
 const refused = vi.fn()
 let rejectWrite!: (error: Error) => void
 vi.mocked(projectReadingApi.start).mockImplementationOnce(() => new Promise((_,reject) => { rejectWrite=reject }))
 render(<MemoryRouter><DeepReadRequest space="space" project="p" user="reader" item="m" previous={{id:'past'} as never} onHistoricalRefused={refused} onClose={vi.fn()} onStarted={vi.fn()}/></MemoryRouter>)
 const retry=await screen.findByRole('button',{name:'Try again'})
 await waitFor(()=>expect(retry).toBeEnabled())
 fireEvent.click(retry)
 await act(async()=>{
   clearSessionResidue()
   rejectWrite(Object.assign(new Error('Late refusal'),{status:403}))
 })
 expect(refused).not.toHaveBeenCalled()
 expect(screen.queryByText('Late refusal')).not.toBeInTheDocument()
})

it('keeps a valid Following choice after an execution conflict', async () => {
 const choice={goal_id:'g',version_id:'v',connection_id:'c',label:'Selected purpose'}
 vi.mocked(projectReadingApi.purposes).mockResolvedValue({choices:[choice],truncated:false})
 vi.mocked(projectReadingApi.start).mockRejectedValueOnce(Object.assign(new Error('Execution unavailable'),{status:409,code:'operation_conflict'}))
 page('?tab=materials')
 fireEvent.click(await screen.findByRole('button',{name:'Deep read'}))
 const dialog=within(await screen.findByRole('dialog'))
 fireEvent.click(await dialog.findByRole('button',{name:'Purpose for this reading'}))
 fireEvent.click(await screen.findByRole('option',{name:choice.label}))
 const start=dialog.getByRole('button',{name:'Deep read'})
 fireEvent.click(start)
 await dialog.findByText('Execution unavailable')
 expect(start).toBeEnabled()
 expect(projectReadingApi.purposes).toHaveBeenCalledTimes(1)
 fireEvent.click(start)
 await waitFor(()=>expect(projectReadingApi.start).toHaveBeenCalledTimes(2))
 expect(vi.mocked(projectReadingApi.start).mock.calls[1]).toEqual(vi.mocked(projectReadingApi.start).mock.calls[0])
})

it('shows other operations after a cancellation is denied and the list is revalidated', async () => {
 const op = {id:'a',item_id:'m',title:'First operation',status:'running',generation:1,created_at:'2026-01-01T00:00:00Z'}
 const other = {...op,id:'b',title:'Other operation'}
 vi.mocked(projectReadingApi.operations)
   .mockResolvedValueOnce({items:[op,other],next_offset:null,limits:{}} as never)
   .mockResolvedValueOnce({items:[other],next_offset:null,limits:{}} as never)
 vi.mocked(projectReadingApi.cancel).mockRejectedValueOnce(Object.assign(new Error('Cancel denied'),{status:404}))
 page('?tab=deep')
 await screen.findByText(op.title)
 fireEvent.click(screen.getAllByRole('button',{name:/^Cancel(?: request \d+)?$/})[0])
 expect(await screen.findByText('Cancel denied')).toBeVisible()
 await waitFor(() => expect(screen.queryByText(op.title)).not.toBeInTheDocument())
 expect(screen.getByText(other.title)).toBeVisible()
 expect(screen.getByRole('button',{name:/^Cancel(?: request \d+)?$/})).toBeEnabled()
})

it('keeps history back navigation on read failure and labels the selected snapshot outside the page', async () => {
 const {ProjectReaderTools} = await import('./ProjectReaderTools')
 const selected={snapshot_id:'internal-id',artifact_id:'a',role:'analysis',captured_at:'2026-01-01T00:00:00Z'}
 vi.mocked(projectReadingApi.records).mockImplementation(async (_space,_project,_item,offset) => {
   if (offset) throw new Error('History page failed')
   return {original:null,items:[],next_offset:25} as never
 })
 vi.mocked(projectReadingApi.record).mockResolvedValue({original:null,items:[selected],next_offset:null} as never)
 vi.mocked(projectReadingApi.favoriteStatus).mockResolvedValue({item_id:'m',favorite:false})
 render(<MemoryRouter><ProjectReaderTools space="space" user="reader" project="p" item="m" version={selected.snapshot_id} currentArtifact="a" onChoose={vi.fn()} onDenied={vi.fn()}/></MemoryRouter>)
 const history = await screen.findByRole('button',{name:'Original and analysis versions'})
 await waitFor(() => expect(history).toHaveTextContent(/Read analysis/i))
 fireEvent.click(screen.getByRole('button',{name:'More original and analysis versions'}))
 await screen.findByText('History page failed')
 fireEvent.click(screen.getByRole('button',{name:/Previous/}))
 expect(await screen.findByRole('button',{name:'Original and analysis versions'})).toHaveTextContent(/Read analysis/i)
})

it.each([false,true])('uses the verified snapshot even if history fails: %s', async fail => {
 const {ProjectReaderTools} = await import('./ProjectReaderTools')
 const selected={snapshot_id:'selected-report',artifact_id:'a',role:'analysis',captured_at:'2026-01-01T00:00:00Z',original_snapshot_id:'frozen-original'} as const
 vi.mocked(projectReadingApi.records).mockResolvedValue({original:null,items:[],next_offset:null} as never)
 if (fail) vi.mocked(projectReadingApi.records).mockRejectedValueOnce(new TypeError('History unavailable'))
 vi.mocked(projectReadingApi.favoriteStatus).mockResolvedValue({item_id:'m',favorite:false})
 const choose = vi.fn()
 render(<MemoryRouter><ProjectReaderTools space="space" user="reader" project="p" item="m" version={selected.snapshot_id} verifiedRecord={selected as never} currentArtifact="a" onChoose={choose} onDenied={vi.fn()}/></MemoryRouter>)
 if (fail) await screen.findByText('History unavailable')
 expect(await screen.findByRole('button',{name:'Original and analysis versions'})).toHaveTextContent(/Read analysis/)
 fireEvent.click(screen.getByRole('button',{name:'Read original used for this report'}))
 expect(choose).toHaveBeenCalledWith('frozen-original')
 expect(screen.queryByText(/No readable deterministic original/)).not.toBeInTheDocument()
 expect(projectReadingApi.record).not.toHaveBeenCalled()
})

it('keeps Reader favorite disabled until a reliable status is read back', async () => {
 const {ProjectReaderTools} = await import('./ProjectReaderTools')
 let failRead!: () => void
 vi.mocked(projectReadingApi.records).mockResolvedValue({original:null,items:[],next_offset:null} as never)
 vi.mocked(projectReadingApi.favoriteStatus)
   .mockResolvedValueOnce({item_id:'m',favorite:false})
   .mockImplementationOnce(() => new Promise((_, reject) => { failRead = () => reject(new TypeError('Offline')) }))
   .mockResolvedValueOnce({item_id:'m',favorite:true})
 render(<MemoryRouter><ProjectReaderTools space="space" user="reader" project="p" item="m" version={null} currentArtifact={null} onChoose={vi.fn()} onDenied={vi.fn()}/></MemoryRouter>)
 const favorite = await screen.findByRole('button',{name:'Favorite'})
 await waitFor(() => expect(favorite).toBeEnabled())
 fireEvent.click(favorite)
 await waitFor(() => expect(projectReadingApi.favoriteStatus).toHaveBeenCalledTimes(2))
 expect(favorite).toBeDisabled()
 fireEvent.click(favorite)
 expect(projectReadingApi.favorite).toHaveBeenCalledTimes(1)
 await act(async () => failRead())
 expect(favorite).toBeDisabled()
 fireEvent.click(within(await screen.findByRole('alert')).getByRole('button'))
 expect(await screen.findByRole('button',{name:'Unfavorite'})).toBeEnabled()
})

it('returns from an exact report to its supplied original, not a later author version',async()=>{
 const {ProjectReaderTools}=await import('./ProjectReaderTools');const report={snapshot_id:'report',artifact_id:'d',captured_at:'2026-01-01T00:00:00Z',role:'analysis',original_snapshot_id:'used-v1'};const data={original:{snapshot_id:'later-v2',artifact_id:'a2'},items:[report],next_offset:null};vi.mocked(projectReadingApi.records).mockResolvedValue(data as never);vi.mocked(projectReadingApi.record).mockResolvedValue(data as never);vi.mocked(projectReadingApi.favoriteStatus).mockResolvedValue({item_id:'m',favorite:false});const choose=vi.fn();render(<MemoryRouter><ProjectReaderTools space="space" user="reader" project="p" item="m" version="report" currentArtifact="d" onChoose={choose} onDenied={vi.fn()}/></MemoryRouter>);fireEvent.click(await screen.findByRole('button',{name:'Read original used for this report'}));expect(choose).toHaveBeenCalledWith('used-v1');expect(choose).not.toHaveBeenCalledWith('later-v2');
});

it('reports completion only for a composition this view watched while it was queued',async()=>{
 const done={...composition,composition_status:'complete',rounds:[{id:'r',goal_id:'g',status:'complete',error_code:null,coverage:{}}]}
 vi.mocked(projectReadingApi.composition).mockResolvedValue(done as never)
 const opened=page();await screen.findByText(/Version 2/);expect(screen.queryByText('Composition check complete.')).toBeNull();opened.unmount()
 vi.mocked(projectReadingApi.composition).mockResolvedValueOnce({...done,composition_status:'queued'} as never)
 page();await screen.findByText('Composition is queued.')
 fireEvent.click(screen.getByRole('button',{name:'Refresh'}))
 expect(await screen.findByText('Composition check complete.')).toBeVisible();expect(screen.queryByText('Composition is queued.')).toBeNull()
})
it('viewer and unknown capability keep a real composition without a retry control; history is read-only',async()=>{
 const value={...composition,rounds:[{id:'r',goal_id:'g',status:'complete',error_code:null,coverage:{}}]};vi.mocked(projectReadingApi.composition).mockResolvedValue(value as never);const p=page();await screen.findByText(/Version 2/);expect(screen.queryByRole('button',{name:'Retry composition only'})).toBeNull();p.unmount();vi.mocked(projectsApi.get).mockResolvedValue({current_user_can_write:true} as never);page('?composition=old');await screen.findByText(/Historical · read only/);expect(screen.queryByRole('button',{name:'Retry composition only'})).toBeNull();
});
it('writer retry runs once; a rejected write revalidates reads instead of inventing an empty composition; refresh recovers',async()=>{
 const value={...composition,rounds:[{id:'r',goal_id:'g',status:'complete',error_code:null,coverage:{}}]};vi.mocked(projectsApi.get).mockResolvedValue({current_user_can_write:true} as never);vi.mocked(projectReadingApi.composition).mockResolvedValue(value as never);vi.mocked(projectReadingApi.retryComposition).mockRejectedValue(Object.assign(new Error('Write permission changed'),{status:404}));page();await screen.findByText(/Version 2/);fireEvent.click(await screen.findByRole('button',{name:'Retry composition only'}));await screen.findByText('Write permission changed');await waitFor(()=>expect(projectReadingApi.composition).toHaveBeenCalledTimes(2));expect(screen.getByText(/Version 2/)).toBeVisible();expect(screen.queryByText('Start with a topic and a purpose')).toBeNull();expect(projectReadingApi.retryComposition).toHaveBeenCalledTimes(1);
 vi.mocked(projectReadingApi.composition).mockRejectedValueOnce(Object.assign(new Error('Read revoked'),{status:403}));fireEvent.click(screen.getByRole('button',{name:'Refresh'}));await screen.findByText('Read revoked');expect(screen.queryByText(/Version 2/)).toBeNull();vi.mocked(projectReadingApi.composition).mockResolvedValue(value as never);vi.mocked(projectReadingApi.retryComposition).mockResolvedValue({space_id:'space',project_id:'p',user_id:'reader',status:'queued',round_ids:[]});fireEvent.click(screen.getByRole('button',{name:'Refresh'}));expect(await screen.findByText(/Version 2/)).toBeVisible();expect(screen.queryByText('Write permission changed')).toBeNull();fireEvent.click(await screen.findByRole('button',{name:'Retry composition only'}));await waitFor(()=>expect(projectReadingApi.retryComposition).toHaveBeenCalledTimes(2));
});
it('never exposes retry while Project capability is unresolved or missing',async()=>{
 let resolve!:(v:never)=>void;vi.mocked(projectsApi.get).mockImplementationOnce(()=>new Promise(r=>{resolve=r}));vi.mocked(projectReadingApi.composition).mockResolvedValue({...composition,rounds:[{id:'r',goal_id:'g',status:'complete',error_code:null,coverage:{}}]} as never);page();await screen.findByText(/Version 2/);expect(screen.queryByRole('button',{name:'Retry composition only'})).toBeNull();await act(async()=>resolve({} as never));expect(screen.queryByRole('button',{name:'Retry composition only'})).toBeNull();expect(screen.getByText(/Version 2/)).toBeVisible();
});

it.each(['','?date=2026-01-01'])('shows progress without yesterday\'s body or a version, then the first published analysis (%s)',async search=>{
 vi.useFakeTimers();try{
  vi.mocked(sourceGoalsApi.list).mockResolvedValue({goals:[goal]} as never);
  const waiting={...composition,today:'2026-01-02',latest:null,history:[],composition_status:'waiting_for_analysis',rounds:[{id:'r',goal_id:'g',status:'generating',error_code:null,coverage:{}}]};
  vi.mocked(projectReadingApi.composition).mockResolvedValueOnce(waiting as never).mockResolvedValue({...composition,today:'2026-01-02',latest:{...composition.latest,day_revision:1,sections:[section('g')]},history:[{...editionVersion,day_revision:1}],composition_status:'complete',rounds:[{id:'r',goal_id:'g',status:'complete',error_code:null,coverage:{}}]} as never);
  let view!:ReturnType<typeof page>;await act(async()=>{view=page(search)});
  expect(screen.queryByRole('button',{name:'Version history'})).toBeNull();expect(screen.queryByText('Summary for g')).toBeNull();
  await act(async()=>{await vi.advanceTimersByTimeAsync(5000)});
  expect(screen.getByRole('button',{name:'Version history'})).toHaveTextContent('Version 1');expect(screen.getByText('Summary for g')).toBeVisible();
  expect(projectReadingApi.start).not.toHaveBeenCalled();expect(projectReadingApi.retryComposition).not.toHaveBeenCalled();view.unmount();
 }finally{vi.useRealTimers()}
});

it('refreshes current collecting composition reads until complete without starting or retrying work',async()=>{
 vi.useFakeTimers();try{
  vi.mocked(sourceGoalsApi.list).mockResolvedValue({goals:[goal]} as never);
  vi.mocked(projectReadingApi.composition).mockResolvedValueOnce({...composition,rounds:[{id:'r',goal_id:'g',status:'collecting',error_code:null,coverage:{}}]} as never).mockResolvedValue({...composition,rounds:[{id:'r',goal_id:'g',status:'complete',error_code:null,coverage:{}}]} as never);
  let view!:ReturnType<typeof page>;await act(async()=>{view=page()});expect(screen.getByText(/Collecting/)).toBeVisible();
  await act(async()=>{await vi.advanceTimersByTimeAsync(5000)});expect(screen.queryByText(/Collecting/)).toBeNull();expect(screen.getByText('No analysis has been published for this topic. Collected materials remain available.')).toBeVisible();await act(async()=>{await vi.advanceTimersByTimeAsync(10000)});
  expect(projectReadingApi.composition).toHaveBeenCalledTimes(2);expect(projectReadingApi.retryComposition).not.toHaveBeenCalled();view.unmount()
 }finally{vi.useRealTimers()}
})
it.each([null, 401, 403, 404])('polls through a temporary failure and stops on access denial (%s)', async status => {
  vi.useFakeTimers()
  try {
    const failure = Object.assign(new Error('Composition read failed'), { status })
    vi.mocked(projectReadingApi.composition)
      .mockResolvedValueOnce({ ...composition, composition_status: 'running' } as never)
      .mockRejectedValueOnce(failure)
      .mockResolvedValue({ ...composition, composition_status: 'complete' } as never)

    await act(async () => { page() })
    expect(screen.getByText(/Version 2/)).toBeVisible()
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(screen.getByText('Composition read failed')).toBeVisible()
    if (status === null) {
      expect(screen.getByText(/Version 2/)).toBeVisible()
      await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
      expect(projectReadingApi.composition).toHaveBeenCalledTimes(3)
      expect(screen.queryByText('Composition read failed')).not.toBeInTheDocument()
    } else {
      expect(screen.queryByText(/Version 2/)).not.toBeInTheDocument()
      await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
      expect(projectReadingApi.composition).toHaveBeenCalledTimes(2)
    }
  } finally {
    vi.useRealTimers()
  }
})

it('routes an upstream analysis failure to its Topic instead of offering composition retry',async()=>{
 vi.mocked(sourceGoalsApi.list).mockResolvedValue({goals:[goal]} as never);
 vi.mocked(projectsApi.get).mockResolvedValue({current_user_can_write:true} as never);vi.mocked(projectReadingApi.composition).mockResolvedValue({...composition,composition_status:'waiting_for_analysis',rounds:[{id:'r',goal_id:'g',status:'blocked',error_code:'briefing_output_invalid',coverage:{complete:true}}]} as never);page();
 expect(await screen.findByText(/did not pass format or citation checks/)).toBeVisible();expect(screen.queryByText('Daily editions record completed collection checks. Topic analysis is optional and uses its own authorization. Opening this page starts nothing.')).toBeNull();expect(screen.getByRole('link',{name:'Open topic to resolve'})).toHaveAttribute('href','/projects/p/sources/goals/g#topic-analysis');expect(screen.queryByRole('button',{name:'Retry composition only'})).toBeNull();expect(projectReadingApi.retryComposition).not.toHaveBeenCalled()
})
it.each(['idle','complete','queued','running','waiting_for_analysis'])('does not offer composition retry for %s',async composition_status=>{
 vi.mocked(projectsApi.get).mockResolvedValue({current_user_can_write:true} as never);vi.mocked(projectReadingApi.composition).mockResolvedValue({...composition,composition_status,rounds:[{id:'r',goal_id:'g',status:'complete',error_code:null,coverage:{}}]} as never);const view=page();await screen.findByText(/Version 2/);expect(screen.queryByRole('button',{name:'Retry composition only'})).toBeNull();view.unmount()
})

function section(id:string){
 return {goal_id:id,published_at:'2026-01-01T12:00:00Z',purpose_text:'Frozen purpose',visibility:'visible',briefing:{id:'brief-'+id,status:'ready',scope_type:'project',visibility:'visible',comparison:'baseline',outcome:'briefing',context_outdated:false,hidden_units:0,
  topic:{quick_line:'REDUNDANT QUICK LINE',summary:'Summary for '+id,stop_reason:'Evidence limits'},overview:{text:'Complete evidence-based overview',refs:['S1']},
  highlights:[0,1,2,3].map(index=>({index,title:`Finding ${id} ${index}`,what_changed:`Discovery ${index}`,refs:['S1'],rests_on_unverified:index===0,statements:[],novelty:'baseline',importance:'high',source_domains:1,why_it_matters:'Purpose relevance',impact:{assessment:'insufficient_context',text:'Unknown impact',context_refs:[]},suggested_action:'watch'})),
  evidence:[{key:'S1',title:'Exact retained source',source_item_id:'m',original_snapshot_id:'frozen-original',source_domain:'example.test',delta_class:'new',lenses:[{kind:'following',label:'OLD RAW REQUEST — retry again'}],unverified:true}],context:[],open_questions:[],coverage:{included:1,complete:true}}}
}
it('shows each topic once with bounded cited findings and its own failed check beside retained content',async()=>{
 vi.mocked(sourceGoalsApi.list).mockResolvedValue({goals:[goal]} as never)
 vi.mocked(projectReadingApi.composition).mockResolvedValue({...composition,composition_status:'waiting_for_analysis',latest:{...composition.latest,sections:[section('g'),section('two')]},rounds:[{goal_id:'g',status:'blocked',error_code:'briefing_output_invalid',coverage:{complete:true}}]} as never)
 const view=page();await screen.findByText('Summary for g')
 expect(screen.getAllByRole('heading',{name:'Robot learning'})).toHaveLength(1)
 expect(screen.queryByText('At a glance')).toBeNull();expect(screen.queryByText('Latest collection and analysis checks')).toBeNull();expect(screen.queryByText('REDUNDANT QUICK LINE')).toBeNull()
 expect(screen.queryByText('Finding g 3')).toBeNull();expect(screen.getByText('Finding two 0')).toBeVisible()
 fireEvent.focus(screen.getAllByRole('link',{name:'View source: Exact retained source'})[0])
 expect(await screen.findByRole('dialog',{name:'Exact retained source'})).toBeVisible()
 expect(within(screen.getByRole('dialog',{name:'Exact retained source'})).getByRole('link',{name:'Exact retained source'})).toHaveAttribute('href',expect.stringContaining('version=frozen-original'))
 expect(screen.getByText('The previous published analysis is retained.')).toBeVisible()
 expect(screen.getByRole('link',{name:'Open topic to resolve'})).toHaveAttribute('href','/projects/p/sources/goals/g#topic-analysis')
 expect(screen.queryByTestId('briefing-view')).toBeNull();expect(projectReadingApi.retryComposition).not.toHaveBeenCalled();view.unmount()
})
it('opens a pinned full analysis, restores its entry focus, and clears report content after a read refusal',async()=>{
 const value={...composition,composition_status:'complete',latest:{...composition.latest,sections:[section('g')]}}
 vi.mocked(sourceGoalsApi.list).mockResolvedValue({goals:[goal]} as never);vi.mocked(projectReadingApi.composition).mockResolvedValue(value as never)
 page();const entry=await screen.findByRole('link',{name:'Read full analysis'});fireEvent.click(entry)
 expect(await screen.findByTestId('briefing-view')).toBeVisible();expect(screen.queryByText(/OLD RAW REQUEST/)).toBeNull();expect(projectReadingApi.composition).toHaveBeenCalledWith('space','p','edition',expect.anything())
 expect(within(screen.getByRole('region',{name:'Evidence'})).getByText(/Robot learning/)).toBeVisible()
 expect(screen.getAllByRole('heading',{name:'Robot learning'})).toHaveLength(1)
 expect(screen.getByRole('link',{name:'Exact retained source'})).toHaveAttribute('href',expect.stringContaining('analysisVersion%3Dedition'))
 fireEvent.click(screen.getByRole('link',{name:'Back to overview'}));await waitFor(()=>expect(screen.queryByTestId('briefing-view')).toBeNull());expect(entry).toHaveFocus()
 vi.mocked(projectReadingApi.composition).mockRejectedValue(Object.assign(new Error('Report access revoked'),{status:403}));fireEvent.click(entry);await screen.findByText('Report access revoked');await waitFor(()=>expect(screen.queryByTestId('briefing-view')).toBeNull());fireEvent.click(screen.getByRole('link',{name:'Back to overview'}));await waitFor(()=>expect(screen.queryByText('Summary for g')).toBeNull());expect(screen.queryByText('No analysis has been published for this topic. Collected materials remain available.')).toBeNull()
})
it('historical topic sections never inherit a current failed run or unanalysed goal',async()=>{
 vi.mocked(sourceGoalsApi.list).mockResolvedValue({goals:[goal]} as never)
 vi.mocked(projectReadingApi.composition).mockResolvedValue({...composition,latest:{...composition.latest,sections:[section('two')]},rounds:[]} as never)
 page('?composition=old');await screen.findByText('Summary for two');expect(screen.queryByRole('heading',{name:'Robot learning'})).toBeNull();expect(screen.queryByText(/did not pass format/)).toBeNull()
})

it('REPORTED: never says no check happened on a day a Channel topic was checked, and shows each Channel topic’s real last check', async () => {
 const channel={...goal,id:'ch',display:{version_id:null,title:'arXiv — Monitor',summary:null},active_version_id:null,compatibility_json:{collector:'channel'},
  follow_state:{collector:'channel',intent:'following',results:{last_checked_at:'2026-01-01T09:30:00Z'}}}
 vi.mocked(sourceGoalsApi.list).mockResolvedValue({goals:[channel]} as never)
 vi.mocked(projectReadingApi.composition).mockResolvedValue({...composition,composition_status:'complete'} as never)
 const view=page()
 expect(await screen.findByText(/Topics collected by a Source monitor check on that Source's schedule/)).toBeInTheDocument()
 expect(screen.queryByText(/No collection check has completed for this day/)).toBeNull()
 expect(view.container.querySelector('[data-channel-last-check]')?.textContent).toMatch(/^Last check: /)
 view.unmount()
 // Last checked before that day: then no check happened on it, and a never-checked topic says so.
 vi.mocked(sourceGoalsApi.list).mockResolvedValue({goals:[{...channel,follow_state:{collector:'channel',intent:'following',results:{last_checked_at:null}}}]} as never)
 const again=page()
 expect(await screen.findByText(/No collection check has completed for this day/)).toBeInTheDocument()
 expect(again.container.querySelector('[data-channel-last-check]')?.textContent).toBe('No check finished yet')
})

it('one material list: says why each item is here, filters by it, keeps topic failure apart from nothing new, and saves only chosen items to the Project note', async () => {
 const supplied={...item,key:'s',source_item_id:'s',source_item_ids:['s'],title:'Supplied paper',source_uri:'https://paper.test/s',topics:[],material_links:[],contributions:[{delivery_id:'supply:g1',source_item_id:'s',kind:'project_supply',project_id:'p',project_name:'P',digest_id:null,digest_date:null,timezone:null,available_at:'2026-01-01T08:00:00Z',position:0,section:null,summary:null,rationale:null,supplied_by:'Owner'}]}
 const privateOnly={...item,key:'b',source_item_id:'b',title:'My own link',topics:[],contributions:[],material_links:[{kind:'private_link',reference_id:'l',source_item_id:'b',project_id:'p'}]}
 vi.mocked(projectsApi.get).mockResolvedValue({current_user_can_write:true} as never)
 vi.mocked(informationDigestsApi.reading).mockResolvedValue({items:[supplied,privateOnly],total:2,next_cursor:null} as never)
 vi.mocked(informationCenterApi.projectSupply).mockResolvedValue({items:[],truncated:false,supplies:[{grant_id:'g1',supplied_by:'Owner',selection:'important',state:'paused_access',supplied_count:0}]})
 vi.mocked(notesApi.jot).mockResolvedValue({} as never)
 vi.mocked(sourceGoalsApi.list).mockResolvedValue({goals:[{...goal,follow_state:{intent:'following',results:{last_outcome:'failed',last_new_items:0,last_checked_at:'2026-01-01T09:00:00Z'}}}]} as never)
 const view=page('?tab=materials&origin=supply&topic=g')
 expect(await screen.findByText('Supplied paper')).toBeInTheDocument()
 // The server filters by origin; the request says so.
 expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space',expect.objectContaining({origin:'supply',topic:'g'}),'p',expect.anything())
 const why=view.container.querySelectorAll('[data-why-here]')
 expect(why[0]?.textContent).toContain('Supplied by Owner')
 expect(why[1]?.textContent).toContain('Your private link (only you)')
 // A failed check is not "nothing new"; the supply's own state shows here.
 expect(view.container.querySelector('[data-topic-outcome]')?.textContent).toMatch(/^Last check failed · last check /)
 expect(await screen.findByText(/From Owner · paused/)).toBeInTheDocument()
 // A private link never goes into a Project-wide note; a supplied item can, only when chosen.
 const rows=screen.getAllByRole('listitem').filter(li=>within(li).queryByText(/Supplied paper|My own link/))
 expect(within(rows.find(r=>within(r).queryByText('My own link'))!).queryByRole('button',{name:'Add to note'})).toBeNull()
 expect(notesApi.jot).not.toHaveBeenCalled()
 fireEvent.click(within(rows.find(r=>within(r).queryByText('Supplied paper'))!).getByRole('button',{name:'Add to note'}))
 fireEvent.click(screen.getByRole('button',{name:'Save 1 to the Project note'}))
 await waitFor(()=>expect(notesApi.jot).toHaveBeenCalledTimes(1))
 const [body]=vi.mocked(notesApi.jot).mock.calls[0]!
 // Only the chosen references and the person's labels go up; the server writes each title, address and why itself.
 expect(body).toEqual({project_id:'p',link_type:'references',text:'From Project Reading',reading_materials:{items:[{source_item_ids:['s']}],
  labels:{project_material:'Project material',project_topic:'Project topic',project_digest:'Project recommendation',supplied:'Supplied by {by}'}}})
 expect(JSON.stringify(body)).not.toMatch(/Supplied paper|paper\.test/)
 expect(await screen.findByText('Saved to the Project note with a link to each original.')).toBeInTheDocument()
 // A choice the server no longer accepts (supply stopped, access lost) saves nothing, refreshes and clears it once gone.
 fireEvent.click(within(screen.getAllByRole('listitem').find(r=>within(r).queryByText('Supplied paper'))!).getByRole('button',{name:'Add to note'}))
 vi.mocked(notesApi.jot).mockRejectedValueOnce(new ApiRequestError('stale',409,'operation_conflict',{error:{metadata:{reason:'project_material_unavailable',unavailable_items:[0]}}}))
 vi.mocked(informationDigestsApi.reading).mockResolvedValue({items:[privateOnly],total:1,next_cursor:null} as never)
 fireEvent.click(screen.getByRole('button',{name:'Save 1 to the Project note'}))
 expect(await screen.findByText(/can no longer be shared in this Project/)).toBeInTheDocument()
 await waitFor(()=>expect(screen.queryByText('Supplied paper')).toBeNull())
 expect(screen.getByRole('button',{name:'Save 0 to the Project note'})).toBeDisabled()
})

it('deletes a material somebody added to the Project, after saying who loses it', async () => {
 vi.mocked(informationDigestsApi.reading).mockResolvedValueOnce({items:[{...item,deletion:{kind:'page',project_name:'Thesis'}}],total:1,next_cursor:null}).mockResolvedValue({items:[],total:0,next_cursor:null})
 page('?tab=materials')
 fireEvent.click(await screen.findByRole('button',{name:'Delete Author evidence'}))
 const dialog=screen.getByRole('dialog')
 expect(dialog).toHaveAccessibleDescription(/^Everyone in “Thesis” loses it\./)
 fireEvent.click(within(dialog).getByRole('button',{name:'Delete'}))
 await waitFor(()=>expect(sourcesApi.removeItem).toHaveBeenCalledWith('space','m',expect.any(String)))
 await waitFor(()=>expect(screen.queryByRole('link',{name:'Author evidence'})).not.toBeInTheDocument())
})
it('a host page with its own view parameter reads the material filter from another parameter', async () => {
 const {ProjectMaterials}=await import('./ProjectMaterials')
 vi.mocked(informationDigestsApi.reading).mockResolvedValue({items:[],total:0,next_cursor:null})
 render(<MemoryRouter initialEntries={['/x?view=reading&read=pending']}><Routes><Route path="/x" element={<ProjectMaterials space="space" project="p" user="u" goals={[]} canWrite={false} readParam="read"/>}/></Routes></MemoryRouter>)
 await waitFor(()=>expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space',expect.objectContaining({view:'pending'}),'p',expect.anything()))
})

it('searches reading materials and every Folder from one place, keeping same-name files apart and saying what was not searched',async()=>{
 vi.mocked(projectFoldersApi.list).mockResolvedValue({items:[{id:'a',name:'app',system_managed:true},{id:'b',name:'app'},{id:'c',name:'away'}],total:3} as never)
 vi.mocked(projectFoldersApi.locations).mockImplementation(async(_project,id)=>[{status:'active',execution_host_kind:id==='a'?'server':'remote',host_name:'Laptop',host_online:id!=='c',display_path:`/work/${id}`,branch:id==='b'?'main':null}] as never)
 vi.mocked(projectFoldersApi.searchFiles).mockImplementation(async(_project,id)=>{
  if(id==='c')throw Object.assign(new Error('offline'),{code:'host_offline',payload:{code:'host_offline',host_name:'Laptop'}})
  return {items:[{path:'docs/plan.md',name:'plan.md'}],incomplete:id==='b'}
 })
 page('?tab=search&q=plan')
 expect(await screen.findByRole('link',{name:/Author evidence/})).toHaveAttribute('href',expect.stringContaining('original=1'))
 expect(informationDigestsApi.reading).toHaveBeenCalledWith('space',expect.objectContaining({q:'plan',view:'all'}),'p',expect.anything())
 const places=await screen.findAllByRole('region',{name:'app'})
 expect(await within(places[0]!).findByText('Kept by Rainver · /work/a')).toBeVisible()
 expect(await within(places[1]!).findByText('Laptop · Git · /work/b')).toBeVisible()
 expect(await within(places[1]!).findByText(/Not everything in this Folder/)).toBeVisible()
 expect(within(places[0]!).getByRole('link')).toHaveAttribute('href','/projects/p/files?folder=a&path=docs%2Fplan.md')
 expect(within(places[1]!).getByRole('link')).toHaveAttribute('href','/projects/p/files?folder=b&path=docs%2Fplan.md')
 expect(await screen.findByText('Laptop is offline, so its files were not searched.')).toBeVisible()
 fireEvent.click(screen.getByRole('button',{name:'Search in'}));fireEvent.click(screen.getByRole('option',{name:'away'}))
 await waitFor(()=>expect(screen.queryByRole('region',{name:'app'})).toBeNull())
})
it('starts on the list of places at the bare address and shows content once one is chosen',async()=>{
 page();const sidebar=screen.getByTestId('materials-sidebar')
 expect(sidebar).not.toHaveClass('max-md:hidden')
 fireEvent.click(screen.getByRole('tab',{name:'Overview'}))
 await waitFor(()=>expect(sidebar).toHaveClass('max-md:hidden'))
 fireEvent.click(screen.getByRole('link',{name:'All materials'}))
 await waitFor(()=>expect(sidebar).not.toHaveClass('max-md:hidden'))
})
it('opens favorites as their own entry and leaves them again for all materials',async()=>{
 page('?tab=materials&favorite=only')
 expect(screen.getByRole('tab',{name:'Favorites'})).toHaveAttribute('aria-selected','true')
 await waitFor(()=>expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space',expect.objectContaining({favorite:'only'}),'p',expect.anything()))
 fireEvent.keyDown(screen.getByRole('tab',{name:'Original materials'}),{key:'Enter'})
 await waitFor(()=>expect(informationDigestsApi.reading).toHaveBeenLastCalledWith('space',expect.objectContaining({favorite:undefined}),'p',expect.anything()))
})
