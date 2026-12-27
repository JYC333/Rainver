import {act,cleanup,render} from '@testing-library/react'
import {MemoryRouter} from 'react-router-dom'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {useConversationLiveRefresh,useProjectLiveRefresh} from './useProjectLiveRefresh'
import {projectsApi} from '../api/client'
import {UNHEARD_READ_MS} from '../lib/projectUpdates'
import {clearSessionResidue} from '../lib/sessionResidue'
import {fakeProjectStream} from '../test/projectStream'
vi.mock('../api/client',async()=>{const {ApiRequestError}=await import('../test/apiClientMock');return {ApiRequestError,projectsApi:{streamUpdates:vi.fn()}}})
let stream:ReturnType<typeof fakeProjectStream>
const signal=()=>stream.connections.at(-1)!.signal
function Watch({refresh}:{refresh:()=>void|Promise<void>}){useProjectLiveRefresh('p',refresh,true,undefined,0,'s');return null}
const show=async(...reads:Array<()=>void|Promise<void>>)=>{
 const view=render(<MemoryRouter>{reads.map((read,i)=><Watch key={i} refresh={read}/>)}</MemoryRouter>)
 await act(async()=>{});return view
}
const visibility=async(value:'hidden'|'visible')=>{
 Object.defineProperty(document,'visibilityState',{configurable:true,value})
 await act(async()=>{document.dispatchEvent(new Event('visibilitychange'))})
}
beforeEach(()=>{
 vi.useFakeTimers();vi.clearAllMocks()
 Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'})
 stream=fakeProjectStream(projectsApi.streamUpdates)
})
// The next test starts with a stream that never failed.
afterEach(()=>{cleanup();clearSessionResidue();vi.useRealTimers()})
it('shares one connection, collapses bursts and makes no refresh queries while idle',async()=>{
 const a=vi.fn(),b=vi.fn(),view=await show(a,b)
 expect(projectsApi.streamUpdates).toHaveBeenCalledTimes(1);expect(stream.connections[0]!.watch).toEqual(['s:p'])
 // One read after the handshake: what was read before it may have missed something.
 await act(async()=>{stream.say('ready');await vi.advanceTimersByTimeAsync(150)});for(const read of [a,b]){expect(read).toHaveBeenCalledTimes(1);read.mockClear()}
 for(let i=0;i<6;i++)await act(async()=>{await vi.advanceTimersByTimeAsync(30000);stream.connections[0]!.beat()})
 expect(a).not.toHaveBeenCalled();expect(b).not.toHaveBeenCalled();expect(projectsApi.streamUpdates).toHaveBeenCalledTimes(1)
 await act(async()=>{for(let i=0;i<30;i++)stream.say('changed');await vi.advanceTimersByTimeAsync(150)})
 expect(a).toHaveBeenCalledTimes(1);expect(b).toHaveBeenCalledTimes(1)
 view.unmount();await act(async()=>{});expect(signal()?.aborted).toBe(true)
})
it('reads about once a minute while nothing is heard, once for all readers, and not for a surface that was refused',async()=>{
 const refused=vi.fn(),a=vi.fn(),b=vi.fn()
 function Refused({denied}:{denied:boolean}){useProjectLiveRefresh('p',refused,denied?'heard':true,undefined,0,'s');return null}
 const page=(denied:boolean)=><MemoryRouter><Refused denied={denied}/><Watch refresh={a}/><Watch refresh={b}/></MemoryRouter>
 const view=render(page(false));await act(async()=>{})
 await act(()=>vi.advanceTimersByTimeAsync(1.3*UNHEARD_READ_MS))
 for(const read of [refused,a,b])expect(read).toHaveBeenCalledTimes(1)
 // Refused, it goes on listening with the same subscription.
 const opened=stream.connections.length
 view.rerender(page(true));await act(async()=>{});expect(stream.connections).toHaveLength(opened)
 await act(()=>vi.advanceTimersByTimeAsync(5*UNHEARD_READ_MS))
 expect(refused).toHaveBeenCalledTimes(1);expect(a.mock.calls.length).toBeGreaterThan(3);expect(b).toHaveBeenCalledTimes(a.mock.calls.length)
 while(stream.connections.at(-1)!.signal?.aborted)await act(()=>vi.advanceTimersByTimeAsync(1000))
 await act(async()=>{stream.say('ready');stream.say('changed');await vi.advanceTimersByTimeAsync(150)})
 expect(refused).toHaveBeenCalledTimes(2)
})
it('serializes refreshes and folds intervening events into one catch-up read',async()=>{
 let finish!:()=>void;const read=vi.fn().mockImplementationOnce(()=>new Promise<void>(resolve=>{finish=resolve})).mockResolvedValue(undefined)
 await show(read)
 await act(async()=>{stream.say('changed');await vi.advanceTimersByTimeAsync(150)})
 await act(async()=>{stream.say('changed');stream.say('changed');await vi.advanceTimersByTimeAsync(150)})
 expect(read).toHaveBeenCalledTimes(1)
 await act(async()=>{finish()});expect(read).toHaveBeenCalledTimes(2)
})
it('pauses hidden tabs and revalidates once on return or focus instead of polling',async()=>{
 const read=vi.fn();await show(read)
 await visibility('hidden')
 expect(signal()?.aborted).toBe(true)
 await act(()=>vi.advanceTimersByTimeAsync(60000));expect(read).not.toHaveBeenCalled()
 await visibility('visible')
 await act(async()=>{window.dispatchEvent(new Event('focus'));stream.say('ready');await vi.advanceTimersByTimeAsync(150)})
 expect(projectsApi.streamUpdates).toHaveBeenCalledTimes(2);expect(read).toHaveBeenCalledTimes(1)
 await act(()=>vi.advanceTimersByTimeAsync(2000));expect(read).toHaveBeenCalledTimes(1)
 await act(async()=>{window.dispatchEvent(new Event('focus'));await vi.advanceTimersByTimeAsync(150)})
 expect(read).toHaveBeenCalledTimes(2)
 // Without a stream the return is read a moment later all the same.
 await visibility('hidden');await visibility('visible')
 await act(()=>vi.advanceTimersByTimeAsync(1000));expect(read).toHaveBeenCalledTimes(3)
})
it('reconnects with backoff and only catches up on ready, and stops after an authorization refusal',async()=>{
 const {ApiRequestError}=await import('../api/client')
 vi.mocked(projectsApi.streamUpdates).mockRejectedValueOnce(new Error('disconnected'))
 const read=vi.fn();await show(read)
 await act(()=>vi.advanceTimersByTimeAsync(1));expect(read).not.toHaveBeenCalled()
 await act(()=>vi.advanceTimersByTimeAsync(2000));expect(projectsApi.streamUpdates).toHaveBeenCalledTimes(2)
 await act(async()=>{stream.say('ready');await vi.advanceTimersByTimeAsync(150)})
 expect(read).toHaveBeenCalledTimes(1)
 cleanup();await act(async()=>{})
 vi.mocked(projectsApi.streamUpdates).mockRejectedValueOnce(new ApiRequestError('denied',403))
 await show(read)
 await act(()=>vi.advanceTimersByTimeAsync(60000))
 expect(projectsApi.streamUpdates).toHaveBeenCalledTimes(3)
 // The surface reads once more, and its own refusal says what is gone.
 expect(read).toHaveBeenCalledTimes(2)
})
it('aborts subscriptions on logout and cannot deliver an old session event',async()=>{
 const read=vi.fn();await show(read)
 await act(async()=>{clearSessionResidue();stream.say('changed');await vi.advanceTimersByTimeAsync(150)})
 expect(signal()?.aborted).toBe(true);expect(read).not.toHaveBeenCalled()
})

it('uses the first ready frame for the initial snapshot and catches up after a delayed handshake', async () => {
 const initial=vi.fn(),refresh=vi.fn()
 function Initial(){useProjectLiveRefresh('p',refresh,true,initial);return null}
 const view=render(<MemoryRouter><Initial/></MemoryRouter>);await act(async()=>{})
 expect(initial).not.toHaveBeenCalled()
 await act(async()=>{stream.say('ready');await vi.advanceTimersByTimeAsync(500)})
 expect(initial).toHaveBeenCalledTimes(1);expect(refresh).not.toHaveBeenCalled()
 view.unmount();await act(async()=>{})
 render(<MemoryRouter><Initial/></MemoryRouter>)
 await act(()=>vi.advanceTimersByTimeAsync(260))
 expect(initial).toHaveBeenCalledTimes(2)
 await act(async()=>{stream.say('ready');await vi.advanceTimersByTimeAsync(150)})
 expect(refresh).toHaveBeenCalledTimes(1)
})

it('reads a conversation for its own changes and its Project\'s, and says whether they are heard',async()=>{
 const own=vi.fn(),other=vi.fn(),project=vi.fn(),heard:boolean[]=[]
 function Conversation({id,read}:{id:string;read:(project:boolean)=>void}){
  const live=useConversationLiveRefresh(id,'p',read,true,undefined,0,'s')
  if(id==='own'&&heard.at(-1)!==live)heard.push(live)
  return null
 }
 render(<MemoryRouter><Conversation id="own" read={own}/><Conversation id="other" read={other}/><Watch refresh={project}/></MemoryRouter>);await act(async()=>{})
 await act(async()=>{stream.say('ready');await vi.advanceTimersByTimeAsync(150)})
 for(const read of [own,other,project]){expect(read).toHaveBeenCalledTimes(1);read.mockClear()}
 await act(async()=>{stream.say('changed',{project:false,conversations:['own']});await vi.advanceTimersByTimeAsync(150)})
 expect(own.mock.calls).toEqual([[false]]);expect(other).not.toHaveBeenCalled();expect(project).not.toHaveBeenCalled()
 // Both kinds within one moment are one read of everything.
 await act(async()=>{stream.say('changed',{project:false,conversations:['own']});stream.say('changed');await vi.advanceTimersByTimeAsync(150)})
 expect(own.mock.calls).toEqual([[false],[true]]);expect(other.mock.calls).toEqual([[true]]);expect(project).toHaveBeenCalledTimes(1)
 expect(heard).toEqual([false,true])
 await visibility('hidden');expect(heard).toEqual([false,true,false])
})

it('waits for no handshake while the stream sits out a failure, and reads once more when it is heard', async () => {
 const initial=vi.fn(),refresh=vi.fn()
 function Initial(){useProjectLiveRefresh('p',refresh,true,initial,0,'s');return null}
 const page=()=>render(<MemoryRouter><Initial/></MemoryRouter>)
 vi.mocked(projectsApi.streamUpdates).mockRejectedValueOnce(new Error('unavailable'))
 const view=page();await act(()=>vi.advanceTimersByTimeAsync(1));view.unmount();await act(async()=>{});initial.mockClear()
 page();await act(async()=>{})
 // For it and for whoever comes beside it.
 expect(initial).toHaveBeenCalledTimes(1);expect(initial).toHaveBeenLastCalledWith(expect.objectContaining({heard:false}))
 page();await act(async()=>{});expect(initial).toHaveBeenCalledTimes(2);expect(refresh).not.toHaveBeenCalled()
 await act(()=>vi.advanceTimersByTimeAsync(1500));expect(projectsApi.streamUpdates).toHaveBeenCalledTimes(2)
 await act(async()=>{stream.say('ready');await vi.advanceTimersByTimeAsync(150)})
 expect(initial).toHaveBeenCalledTimes(2);expect(refresh).toHaveBeenCalledTimes(2)
})
