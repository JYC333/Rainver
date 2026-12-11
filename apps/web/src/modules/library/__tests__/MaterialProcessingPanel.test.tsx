import {render,screen,fireEvent,waitFor,within,act} from '@testing-library/react'
import {deferred} from '../../projects/__tests__/deferred.test-support'
import {MemoryRouter} from 'react-router-dom'
import {afterEach,beforeEach,it,expect,vi} from 'vitest'
import {MaterialProcessingPanel} from '../MaterialProcessingPanel'
import {sourcesApi,proposalsApi} from '../../../api/client'
import {ApiRequestError} from '../../../api/transport'
import {clearSessionResidue} from '../../../lib/sessionResidue'
vi.mock('../../../api/client',()=>({sourcesApi:{materialProcessing:vi.fn(),prepareMaterial:vi.fn(),cancelMaterialProcessing:vi.fn(),requestMaterialStorage:vi.fn()},proposalsApi:{accept:vi.fn()}}))
vi.mock('../../../contexts/SpaceContext',()=>({useSpace:()=>({userId:'u'})}))
vi.mock('../../../components/agents/AgentExecutionPicker',()=>({AgentExecutionPicker:({onChange}:{onChange:(v:{agent_id:string;runtime_profile_id:string})=>void})=><><button onClick={()=>onChange({agent_id:'anti-agent',runtime_profile_id:'anti-profile'})}>Choose Antigravity</button><button onClick={()=>onChange({agent_id:'api-agent',runtime_profile_id:'opencode-api'})}>Choose OpenCode API</button></>}))
vi.mock('../../../core/spaceNav',async()=>({SpaceLink:(await import('react-router-dom')).Link}))
const api=vi.mocked(sourcesApi)
beforeEach(()=>{vi.clearAllMocks();api.materialProcessing.mockReset().mockResolvedValue({status:'idle'});api.prepareMaterial.mockReset().mockResolvedValue({status:'queued',run_id:'r'});api.cancelMaterialProcessing.mockReset().mockResolvedValue({status:'failed',reason:'Cancelled'});})
function page(onReady=vi.fn().mockResolvedValue(undefined)){render(<MemoryRouter><MaterialProcessingPanel itemId="i" spaceId="s" hasContent={false} onReady={onReady}/></MemoryRouter>);return onReady}
it('observes old material without starting an Agent or changing policy',async()=>{page();await waitFor(()=>expect(api.materialProcessing).toHaveBeenCalledWith('i',{spaceId:'s'}));expect(api.prepareMaterial).not.toHaveBeenCalled();expect(api.requestMaterialStorage).not.toHaveBeenCalled();})
it('resumes queued work after reload and links to its actual Run',async()=>{api.materialProcessing.mockResolvedValue({status:'queued',run_id:'r'});page();expect(await screen.findByText('Queued')).toBeInTheDocument();expect(screen.getByRole('link',{name:'View execution'})).toHaveAttribute('href','/spaces/s/runs/r');expect(api.prepareMaterial).not.toHaveBeenCalled();fireEvent.click(screen.getByRole('button',{name:'Cancel'}));await waitFor(()=>expect(api.cancelMaterialProcessing).toHaveBeenCalledWith('i',{spaceId:'s'}));})
it('requires explicit Source-wide review before canonical proposal acceptance',async()=>{api.prepareMaterial.mockResolvedValueOnce({status:'needs_consent',source_id:'source',source_name:'Research source',can_request_consent:true}).mockResolvedValue({status:'queued'});api.requestMaterialStorage.mockResolvedValue({source_id:'source',proposal_id:'p'});page();fireEvent.click(screen.getByRole('button',{name:'Read and prepare'}));const dialog=await screen.findByRole('dialog');expect(dialog).toHaveTextContent('Research source');expect(api.requestMaterialStorage).not.toHaveBeenCalled();fireEvent.click(within(dialog).getByRole('button',{name:'Allow this Source and prepare'}));await waitFor(()=>expect(proposalsApi.accept).toHaveBeenCalledWith('p',{spaceId:'s'}));expect(api.requestMaterialStorage).toHaveBeenCalledWith('i','source',{spaceId:'s'});await waitFor(()=>expect(api.prepareMaterial).toHaveBeenCalledTimes(2));})

it.each(['requesting', 'accepting'])('does not continue material consent after logout while %s a proposal', async pending => {
  let finish!: () => void
  const held = new Promise<void>(resolve => { finish = resolve })
  api.prepareMaterial.mockResolvedValueOnce({ status: 'needs_consent', source_id: 'source', can_request_consent: true })
  api.requestMaterialStorage.mockImplementationOnce(async () => {
    if (pending === 'requesting') await held
    return { source_id: 'source', proposal_id: 'p' }
  })
  if (pending === 'accepting') vi.mocked(proposalsApi.accept).mockImplementationOnce(() => held as never)
  page()
  fireEvent.click(screen.getByRole('button', { name: 'Read and prepare' }))
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Allow this Source and prepare' }))
  await waitFor(() => expect(api.requestMaterialStorage).toHaveBeenCalledOnce())
  if (pending === 'accepting') await waitFor(() => expect(proposalsApi.accept).toHaveBeenCalledOnce())
  await act(async () => { clearSessionResidue(); finish() })
  expect(proposalsApi.accept).toHaveBeenCalledTimes(pending === 'requesting' ? 0 : 1)
  expect(api.prepareMaterial).toHaveBeenCalledOnce()
})

it.each([
  { pending: 'requesting', status: 403 },
  { pending: 'accepting', status: 404 },
])('stops later material consent writes after a $status poll while $pending a proposal', async ({pending, status}) => {
  const poll = deferred<Awaited<ReturnType<typeof api.materialProcessing>>>()
  const proposal = deferred<void>()
  api.materialProcessing.mockReturnValueOnce(poll.promise)
  api.prepareMaterial.mockResolvedValueOnce({status:'needs_consent',source_id:'source',can_request_consent:true})
  api.requestMaterialStorage.mockImplementationOnce(async () => {
    if (pending === 'requesting') await proposal.promise
    return {source_id:'source',proposal_id:'p'}
  })
  if (pending === 'accepting') vi.mocked(proposalsApi.accept).mockImplementationOnce(() => proposal.promise as never)
  page()
  fireEvent.click(screen.getByRole('button',{name:'Read and prepare'}))
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button',{name:'Allow this Source and prepare'}))
  await waitFor(() => expect(api.requestMaterialStorage).toHaveBeenCalledOnce())
  if (pending === 'accepting') await waitFor(() => expect(proposalsApi.accept).toHaveBeenCalledOnce())
  await act(async () => poll.reject(new ApiRequestError('Access changed', status)))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(screen.getByRole('alert')).toHaveTextContent('Access changed')
  await act(async () => proposal.resolve())
  expect(proposalsApi.accept).toHaveBeenCalledTimes(pending === 'requesting' ? 0 : 1)
  expect(api.prepareMaterial).toHaveBeenCalledOnce()
  const retry = screen.getByRole('button',{name:'Read and prepare'})
  expect(retry).toBeEnabled()
  fireEvent.click(retry)
  await waitFor(() => expect(api.prepareMaterial).toHaveBeenCalledTimes(2))
  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
})

it.each(['needs_consent', 'queued'] as const)('handles an already sent prepare response of %s after a denied poll', async status => {
  const poll = deferred<Awaited<ReturnType<typeof api.materialProcessing>>>()
  const prepare = deferred<Awaited<ReturnType<typeof api.prepareMaterial>>>()
  api.materialProcessing.mockReturnValueOnce(poll.promise).mockResolvedValue({status:'queued',run_id:'r'})
  api.prepareMaterial.mockReturnValueOnce(prepare.promise)
  page()
  fireEvent.click(screen.getByRole('button',{name:'Read and prepare'}))
  await act(async () => poll.reject(new ApiRequestError('Access changed', 403)))
  await act(async () => prepare.resolve({status,can_request_consent:true}))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  if (status === 'queued') expect(await screen.findByRole('link',{name:'View execution'})).toHaveAttribute('href','/spaces/s/runs/r')
  else expect(screen.getByRole('alert')).toHaveTextContent('Access changed')
})
it('refreshes Reader after the canonical operation saves content',async()=>{api.materialProcessing.mockResolvedValueOnce({status:'idle'}).mockResolvedValue({status:'succeeded',run_id:'r'});const ready=page();await waitFor(()=>expect(api.materialProcessing).toHaveBeenCalled());fireEvent.click(screen.getByRole('button',{name:'Read and prepare'}));await waitFor(()=>expect(ready).toHaveBeenCalledTimes(1));})
it('does not apply a stale reply to another material',async()=>{let finish:((v:{status:string})=>void)|undefined;api.materialProcessing.mockReturnValueOnce(new Promise(resolve=>{finish=resolve}));const ready=vi.fn().mockResolvedValue(undefined);const rendered=render(<MemoryRouter><MaterialProcessingPanel key="a" itemId="a" spaceId="s" hasContent={false} onReady={ready}/></MemoryRouter>);rendered.rerender(<MemoryRouter><MaterialProcessingPanel key="b" itemId="b" spaceId="s" hasContent={false} onReady={ready}/></MemoryRouter>);await act(async()=>{finish?.({status:'succeeded'})});expect(ready).not.toHaveBeenCalled();})

it('inherits execution until the reader explicitly selects another Agent configuration',async()=>{page();await waitFor(()=>expect(api.materialProcessing).toHaveBeenCalled());expect(screen.getByRole('button',{name:'Execution settings'})).toBeInTheDocument();fireEvent.click(screen.getByRole('button',{name:'Read and prepare'}));await waitFor(()=>expect(api.prepareMaterial).toHaveBeenCalledWith('i',{investigation:true}, {spaceId:'s'}));});
it('shows a refusal after allowing storage instead of hiding it behind the consent dialog',async()=>{api.prepareMaterial.mockResolvedValueOnce({status:'needs_consent',source_id:'source',source_name:'Research source',can_request_consent:true}).mockRejectedValueOnce(new Error('This source has not allowed external model processing.'));api.requestMaterialStorage.mockResolvedValue({source_id:'source',proposal_id:'p'});page();fireEvent.click(await screen.findByRole('button',{name:'Read and prepare'}));const dialog=await screen.findByRole('dialog');fireEvent.click(within(dialog).getByRole('button',{name:'Allow this Source and prepare'}));await waitFor(()=>expect(screen.queryByRole('dialog')).not.toBeInTheDocument());expect(screen.getByRole('alert')).toHaveTextContent('has not allowed external model processing')})

it.each([['Choose Antigravity','anti-agent','anti-profile'],['Choose OpenCode API','api-agent','opencode-api']])('selects %s for the next explicit reading Run',async(label,agent_id,runtime_profile_id)=>{
 page();fireEvent.click(screen.getByRole('button',{name:'Execution settings'}));fireEvent.click(await screen.findByRole('button',{name:label}));fireEvent.click(screen.getByRole('button',{name:'Done'}));fireEvent.click(screen.getByRole('button',{name:'Read and prepare'}));await waitFor(()=>expect(api.prepareMaterial).toHaveBeenCalledWith('i',{agent_id,runtime_profile_id,investigation:true},{spaceId:'s'}));
});
it('cannot change execution while a reading Run is active',async()=>{api.materialProcessing.mockResolvedValue({status:'running',run_id:'r',execution:{agent_id:'anti-agent',agent_name:'Reviewer',profile_id:'anti-profile',profile_name:'Antigravity',runtime_key:'antigravity'}});page();await screen.findByText('Reading and preparing');expect(screen.getByRole('button',{name:'Execution settings'})).toBeDisabled();expect(screen.getByText(/Reviewer · Antigravity/)).toBeVisible();expect(api.prepareMaterial).not.toHaveBeenCalled();});

afterEach(() => { vi.useRealTimers() })

it('recovers from a failed status poll and refreshes the reader on success', async () => {
 vi.useFakeTimers()
  api.materialProcessing
   .mockResolvedValueOnce({ status: 'queued' })
   .mockRejectedValueOnce(new Error('Connection interrupted'))
   .mockResolvedValueOnce({ status: 'succeeded' })
  const ready = page()
  await act(() => vi.advanceTimersByTimeAsync(1200))
  expect(screen.getByRole('alert')).toHaveTextContent('Connection interrupted')
  expect(screen.getByText('Queued')).toBeInTheDocument()
  await act(() => vi.advanceTimersByTimeAsync(2400))
  expect(ready).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('retries refreshing the completed material without starting another Run', async () => {
 vi.useFakeTimers()
 api.materialProcessing.mockResolvedValue({ status: 'succeeded' })
 const ready = page(vi.fn().mockRejectedValueOnce(new Error('Reader unavailable')).mockResolvedValue(undefined))
 await act(() => vi.advanceTimersByTimeAsync(0))
 expect(screen.getByRole('alert')).toHaveTextContent('Reader unavailable')
 await act(() => vi.advanceTimersByTimeAsync(2400))
 expect(ready).toHaveBeenCalledTimes(2)
 expect(api.materialProcessing).toHaveBeenCalledTimes(1)
 expect(api.prepareMaterial).not.toHaveBeenCalled()
 expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('keeps the consent details from the explicit prepare response after a stale idle poll', async () => {
  const poll = deferred<Awaited<ReturnType<typeof api.materialProcessing>>>()
  api.materialProcessing.mockReturnValueOnce(poll.promise)
  api.prepareMaterial.mockResolvedValueOnce({
    status:'needs_consent',source_id:'source',source_name:'Current source',can_request_consent:true,
  })
  page()
  fireEvent.click(screen.getByRole('button',{name:'Read and prepare'}))
  const dialog = await screen.findByRole('dialog')
  await act(async () => poll.resolve({status:'idle'}))
  expect(dialog).toHaveTextContent('Current source')
  expect(within(dialog).getByRole('button',{name:'Allow this Source and prepare'})).toBeEnabled()
})

it('replaces a previous poll refusal when an explicit prepare returns fresh consent', async () => {
  api.materialProcessing.mockRejectedValueOnce(new ApiRequestError('Previous access refusal',403))
  api.prepareMaterial.mockResolvedValueOnce({status:'needs_consent',source_id:'source',can_request_consent:true})
  page()
  expect(await screen.findByRole('alert')).toHaveTextContent('Previous access refusal')
  fireEvent.click(screen.getByRole('button',{name:'Read and prepare'}))
  expect(await screen.findByRole('dialog')).toBeInTheDocument()
  expect(screen.queryByText('Previous access refusal')).not.toBeInTheDocument()
})

it('never accepts a receipt for a Source that differs from the confirmed Source', async () => {
  api.prepareMaterial.mockResolvedValueOnce({status:'needs_consent',source_id:'source',source_name:'Confirmed source',can_request_consent:true})
  api.requestMaterialStorage.mockResolvedValueOnce({source_id:'another-source',proposal_id:'unexpected'})
  page()
  fireEvent.click(screen.getByRole('button',{name:'Read and prepare'}))
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button',{name:'Allow this Source and prepare'}))
  expect(await screen.findByRole('alert')).toHaveTextContent('Source permissions or the material changed')
  expect(api.requestMaterialStorage).toHaveBeenCalledWith('i','source',{spaceId:'s'})
  expect(proposalsApi.accept).not.toHaveBeenCalled()
  expect(api.prepareMaterial).toHaveBeenCalledOnce()
})

it('requires the person to review again when the confirmed Source was rebound', async () => {
  api.prepareMaterial.mockResolvedValueOnce({status:'needs_consent',source_id:'source',can_request_consent:true})
  api.requestMaterialStorage.mockRejectedValueOnce(new ApiRequestError('Source changed',409,'source_material_source_changed'))
  page()
  fireEvent.click(screen.getByRole('button',{name:'Read and prepare'}))
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button',{name:'Allow this Source and prepare'}))
  expect(await screen.findByRole('alert')).toHaveTextContent('Prepare it again to review the current Source')
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(proposalsApi.accept).not.toHaveBeenCalled()
  expect(api.prepareMaterial).toHaveBeenCalledOnce()
})
