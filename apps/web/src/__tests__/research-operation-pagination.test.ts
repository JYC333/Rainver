import {afterEach,describe,expect,it,vi} from 'vitest'
import {projectsApi,setSpaceContext} from '../api/client'
afterEach(()=>{vi.unstubAllGlobals();setSpaceContext('')})
describe('Project operation metadata pagination',()=>{
 it.each([undefined, 'research'] as const)('keeps all matching operations across pages (kind: %s)',async kind=>{
  const records=Array.from({length:100},(_,i)=>({id:`operation-${String(i).padStart(3,'0')}`,updated_at:new Date(Date.UTC(2026,0,1,0,0,i)).toISOString()}))
  const latest={id:'operation-100',updated_at:'2026-01-01T00:02:00Z'}
  const tie={id:'operation-101',updated_at:'2026-01-01T01:00:00+01:00'}
  const fetcher=vi.fn(async(input:RequestInfo|URL)=>{
   const url=new URL(String(input),'http://test.invalid');const after=url.searchParams.get('after_id')
   expect(url.searchParams.get('limit')).toBe('100')
   expect(url.searchParams.get('kind')).toBe(kind ?? null)
   return new Response(JSON.stringify(after?[latest,tie]:records),{status:200,headers:{'Content-Type':'application/json'}})
  })
  vi.stubGlobal('fetch',fetcher);setSpaceContext('space')
  const result=await projectsApi.operations('project', kind)
  expect(result).toEqual([latest,...[...records].reverse(),tie])
  const base = '/api/v1/projects/project/operations?limit=100' + (kind ? '&kind=research' : '')
  expect(fetcher.mock.calls.map(([url])=>String(url))).toEqual([
   base,
   base + '&after_id=operation-099',
  ])
 })
})
