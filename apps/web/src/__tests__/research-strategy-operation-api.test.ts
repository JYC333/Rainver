// @vitest-environment node
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {researchDiscoveryApi} from '../api/client';
beforeEach(()=>vi.stubGlobal('fetch',vi.fn()));afterEach(()=>vi.unstubAllGlobals());
it('uses retained materialize/activate URLs with explicit retry keys and original bodies',async()=>{
 vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({status:'succeeded',data:{strategy_id:'strategy'}}),{headers:{'Content-Type':'application/json'}}));
 await researchDiscoveryApi.materialize('strategy',{provider_keys:['openalex']},'materialize');
 vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({status:'succeeded',data:{strategy_id:'strategy'}}),{headers:{'Content-Type':'application/json'}}));
 await researchDiscoveryApi.activate('strategy',{reason:'rollback'},'activate');
 expect(vi.mocked(fetch).mock.calls.map(([url])=>url)).toEqual(['/api/v1/research/query-strategies/strategy/materialize','/api/v1/research/query-strategies/strategy/activate']);
 expect(vi.mocked(fetch).mock.calls.map(([,init])=>new Headers(init!.headers).get('Idempotency-Key'))).toEqual(['materialize','activate']);
 expect(vi.mocked(fetch).mock.calls.map(([,init])=>JSON.parse(init!.body as string))).toEqual([{provider_keys:['openalex']},{reason:'rollback'}]);
});
it('does not retry an unknown write outcome',async()=>{
 vi.mocked(fetch).mockRejectedValue(new Error('lost'));
 await expect(researchDiscoveryApi.activate('strategy',{reason:'manual'},'same')).rejects.toThrow('lost');expect(fetch).toHaveBeenCalledTimes(1);
});
it('queues evaluation and provider retry through keyed formal URLs',async()=>{
 const accepted={job_id:'job',strategy_id:'strategy',run_id:null,status:'queued'};
 vi.mocked(fetch).mockImplementation(async()=>new Response(JSON.stringify({status:'succeeded',data:accepted}),{headers:{'Content-Type':'application/json'}}));
 expect(await researchDiscoveryApi.evaluate({project_id:'project',research_context_version_id:'context',providers:['openalex'],candidate_budget:100},'evaluate')).toEqual(accepted);
 expect(await researchDiscoveryApi.retryProvider('strategy','openalex',{project_id:'project'},'retry')).toEqual(accepted);
 expect(vi.mocked(fetch).mock.calls.map(([url])=>url)).toEqual(['/api/v1/research/query-strategies/evaluate','/api/v1/research/query-strategies/strategy/providers/openalex/retry']);
 expect(vi.mocked(fetch).mock.calls.map(([,init])=>new Headers(init!.headers).get('Idempotency-Key'))).toEqual(['evaluate','retry']);
});
it('reads settled strategy content only from the evaluation result endpoint',async()=>{
 const receipt={job_id:'job',strategy_id:'strategy',run_id:null,status:'queued' as const},result={strategy:{id:'strategy'}};
 vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({...receipt,status:'succeeded',result}),{headers:{'Content-Type':'application/json'}}));
 expect(await researchDiscoveryApi.waitEvaluation(receipt)).toEqual(result);
 expect(fetch).toHaveBeenCalledTimes(1);expect(vi.mocked(fetch).mock.calls[0]![0]).toBe('/api/v1/research/query-evaluations/job');
});
it('never resends evaluation after result access is withdrawn or a send outcome is unknown',async()=>{
 vi.mocked(fetch).mockRejectedValue(new Error('withdrawn'));
 await expect(researchDiscoveryApi.waitEvaluation({job_id:'job',strategy_id:'strategy',run_id:null,status:'queued'})).rejects.toThrow('withdrawn');expect(fetch).toHaveBeenCalledTimes(1);
});
const settling=()=>new Response(JSON.stringify({detail:'Research evaluation settled during this read; read it again',code:'research_evaluation_settling'}),{status:409,headers:{'Content-Type':'application/json'}});
const receipt={job_id:'job',strategy_id:'strategy',run_id:null,status:'queued'} as const;
it('rereads only the same Job, without resending, when the server reports the narrow settling 409',async()=>{
 vi.useFakeTimers();
 try{
  const result={strategy:{id:'strategy',status:'selected'}};
  vi.mocked(fetch).mockResolvedValueOnce(settling()).mockResolvedValueOnce(new Response(JSON.stringify({...receipt,status:'succeeded',result}),{headers:{'Content-Type':'application/json'}}));
  const waited=researchDiscoveryApi.waitEvaluation(receipt);await vi.runAllTimersAsync();
  expect(await waited).toEqual(result);
  expect(vi.mocked(fetch).mock.calls.map(([url,init])=>[url,init?.method??'GET'])).toEqual([['/api/v1/research/query-evaluations/job','GET'],['/api/v1/research/query-evaluations/job','GET']]);
 }finally{vi.useRealTimers();}
});
it('bounds settling rereads and never retries other conflicts or refusals',async()=>{
 vi.useFakeTimers();
 try{
  vi.mocked(fetch).mockImplementation(async()=>settling());
  const bounded=researchDiscoveryApi.waitEvaluation(receipt).catch((error:unknown)=>error);await vi.runAllTimersAsync();
  expect(await bounded).toMatchObject({status:409,code:'research_evaluation_settling'});expect(fetch).toHaveBeenCalledTimes(4);
  for(const [status,body] of [[409,{detail:'operation_conflict'}],[409,{detail:'Research evaluation changed'}],[404,{detail:'Research evaluation unavailable',code:'research_evaluation_settling'}]] as const){
   vi.mocked(fetch).mockReset().mockResolvedValue(new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json'}}));
   const refused=researchDiscoveryApi.waitEvaluation(receipt).catch((error:unknown)=>error);await vi.runAllTimersAsync();
   expect(await refused).toMatchObject({status});expect(fetch).toHaveBeenCalledTimes(1);
  }
 }finally{vi.useRealTimers();}
});
