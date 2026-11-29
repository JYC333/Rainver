import {afterEach,describe,expect,it,vi} from 'vitest'
import {projectsApi,setSpaceContext} from '../api/client'
afterEach(()=>{vi.unstubAllGlobals();setSpaceContext('')})
describe('Project operation metadata pagination',()=>{
 it('keeps every operation across bounded pages and sorts by update time with stable ties',async()=>{
  const records=Array.from({length:100},(_,i)=>({id:`operation-${String(i).padStart(3,'0')}`,updated_at:new Date(Date.UTC(2026,0,1,0,0,i)).toISOString()}))
  const latest={id:'operation-100',updated_at:'2026-01-01T00:02:00Z'}
  const tie={id:'operation-101',updated_at:'2026-01-01T01:00:00+01:00'}
  const fetcher=vi.fn(async(input:RequestInfo|URL)=>{
   const url=new URL(String(input),'http://test.invalid');const after=url.searchParams.get('after_id')
   expect(url.searchParams.get('limit')).toBe('100')
   return new Response(JSON.stringify(after?[latest,tie]:records),{status:200,headers:{'Content-Type':'application/json'}})
  })
  vi.stubGlobal('fetch',fetcher);setSpaceContext('space')
  const result=await projectsApi.operations('project')
  expect(result).toEqual([latest,...[...records].reverse(),tie])
  expect(fetcher.mock.calls.map(([url])=>String(url))).toEqual([
   '/api/v1/projects/project/operations?limit=100',
   '/api/v1/projects/project/operations?limit=100&after_id=operation-099',
  ])
 })
})
