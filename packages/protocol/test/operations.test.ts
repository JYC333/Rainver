import { describe, expect, it } from 'vitest';
import { SYSTEM_ACTION_REGISTRY, OPERATION_SCHEMA_TABLE, OperationErrorSchema, OperationActorSchema } from '../src/index.js';
it('keeps standalone placement human-only and excludes lifecycle bypasses from its strict contract',()=>{
  const definition=SYSTEM_ACTION_REGISTRY.find(d=>d.id==='task.place_in_space_board')!;
  expect(definition.allowed_actor_types).toEqual(['user']);
  expect(definition.visibility.has('agent_tool')).toBe(false);
  const schema=OPERATION_SCHEMA_TABLE['task.place_in_space_board'].input;
  expect(schema.parse({task_id:'task',changes:{board_id:null,title:'Contract save'}})).toMatchObject({changes:{board_id:null,title:'Contract save'}});
  for(const changes of [{title:'No placement'},{board_id:null,status:'done'},{board_id:null,deleted_at:'now'},{board_id:null,project_id:'project'}])expect(schema.safeParse({task_id:'task',changes}).success).toBe(false);
});
describe('operation public contracts', () => {
  it('uses the same input/output Zod authority for typed callers and the migrated registry', () => {
    const def = SYSTEM_ACTION_REGISTRY.find(d => d.id === 'system.actions.list')!;
    expect(def.input_schema).toBe(OPERATION_SCHEMA_TABLE['system.actions.list'].input);
    expect(def.output_schema).toBe(OPERATION_SCHEMA_TABLE['system.actions.list'].output);
    expect(def.execution).toEqual({
      kind: 'query',
      tx: 'core_owned'
    });
    expect(def.idempotency_required).toBe(false);
  });
  it('keeps retryable conflicts distinct from pending approval and rejects unregistered error codes', () => {
    const error = {
      error: {
        code: 'idempotency_in_progress',
        domain: 'operations',
        message: 'in progress',
        metadata: {},
        retryable: true,
        request_id: 'current'
      }
    };
    expect(OperationErrorSchema.parse(error)).toEqual(error);
    expect(OperationErrorSchema.safeParse({
      error: {
        ...error.error,
        code: 'arbitrary_exception'
      }
    }).success).toBe(false);
    expect(OperationErrorSchema.safeParse({
      status: 'pending_approval',
      proposal_id: 'p'
    }).success).toBe(false);
  });
  it('rejects unknown actor origin and caller-controlled extra authority fields', () => {
    const actor = {
      principal: {
        kind: 'user',
        id: 'u'
      },
      on_behalf_of_user_id: 'u',
      agent_id: null,
      run_id: null,
      origin: 'manual',
      effective_origin: 'manual',
      root_run_id: null,
      continuation_hops: 0,
      surface: 'public_api',
      space_id: 's'
    };
    expect(OperationActorSchema.parse(actor)).toEqual(actor);
    expect(OperationActorSchema.safeParse({
      ...actor,
      origin: 'unknown'
    }).success).toBe(false);
    expect(OperationActorSchema.safeParse({
      ...actor,
      approved_by_user: true
    }).success).toBe(false);
  });
});

it('keeps grant commands human-only with strict shared schemas and nullable defaults', () => {
  for (const id of ['policy.action_grant.create','policy.action_grant.revoke'] as const) {
    const definition = SYSTEM_ACTION_REGISTRY.find(d => d.id === id)!;
    expect(definition.allowed_actor_types).toEqual(['user']);
    expect(definition.visibility.has('agent_tool')).toBe(false);
    expect(definition.grantable).toBe(false);
    expect(definition.input_schema).toBe(OPERATION_SCHEMA_TABLE[id].input);
    expect(definition.output_schema).toBe(OPERATION_SCHEMA_TABLE[id].output);
  }
  const schema = OPERATION_SCHEMA_TABLE['policy.action_grant.create'].input;
  const input = {agent_id:'agent',action_id:'project.source.propose_bind'};
  expect(schema.parse(input)).toEqual({...input,project_id:null,target_run_id:null,resource_kind:null,resource_id:null,max_uses:null,expires_at:null});
  for (const extra of [{max_uses:'1'},{max_uses:0},{max_uses:2147483648},{approved_by_user:true},{expires_at:'tomorrow'}]) {
    expect(schema.safeParse({...input,...extra}).success).toBe(false);
  }
});

it('keeps Project operation drafts strict and leaves managed orchestration state internal',()=>{
  const create=OPERATION_SCHEMA_TABLE['project.operation.create'].input;
  const input={project_id:'project',kind:'custom',title:' Draft ',steps:[{title:' Prepare '}]};
  expect(create.parse(input)).toEqual({...input,title:'Draft',intent_text:null,initiating_run_id:null,plan_artifact_id:null,steps:[{title:'Prepare',detail:{}}]});
  for(const kind of ['custom','source_setup','source_backfill']) expect(create.parse({...input,kind}).kind).toBe(kind);
  expect(create.parse({...input,initiating_run_id:'run',plan_artifact_id:'artifact'})).toMatchObject({initiating_run_id:'run',plan_artifact_id:'artifact'});
  for(const extra of [{kind:'research'},{progress:{projection_mode:'managed'}},{space_id:'other'}])
    expect(create.safeParse({...input,...extra}).success).toBe(false);
  for(const id of ['project.operation.create','project.operation.cancel'] as const) {
    const definition=SYSTEM_ACTION_REGISTRY.find(d=>d.id===id)!;
    expect(definition.input_schema).toBe(OPERATION_SCHEMA_TABLE[id].input);
    expect(definition.output_schema).toBe(OPERATION_SCHEMA_TABLE[id].output);
    expect(definition.allowed_actor_types).toEqual(['user']);expect(definition.visibility.has('agent_tool')).toBe(false);
  }
  expect(OPERATION_SCHEMA_TABLE['project.operation.cancel'].input.safeParse({project_id:'p',operation_id:'o',reason:'override'}).success).toBe(false);
});

it('shares strict Board operation schemas with Agent metadata and typed callers',()=>{
 for(const id of ['board.configure','task.move_to_column'] as const){
  const definition=SYSTEM_ACTION_REGISTRY.find(d=>d.id===id)!;
  expect(definition.input_schema).toBe(OPERATION_SCHEMA_TABLE[id].input);expect(definition.output_schema).toBe(OPERATION_SCHEMA_TABLE[id].output);
  expect(definition.allowed_actor_types).toEqual(['user','agent']);expect(definition.visibility.has('agent_tool')).toBe(true);
 }
 const move=OPERATION_SCHEMA_TABLE['task.move_to_column'].input;
 expect(move.parse({task_id:'task',column_key:'column',columns_revision:'revision'})).toMatchObject({reason:null,override_completion:null});
 expect(move.safeParse({task_id:'task',column_key:'column',columns_revision:'revision',actor_id:'pretend-owner'}).success).toBe(false);
 expect(move.safeParse({task_id:'task',column_key:'column'}).success).toBe(false);
});

it('keeps Task lifecycle inputs strict and command semantics distinct',()=>{
 expect(OPERATION_SCHEMA_TABLE['task.set_status'].input.parse({task_id:'task',status:'done'})).toMatchObject({reason:null,override_completion:null});
 expect(OPERATION_SCHEMA_TABLE['task.set_status'].input.safeParse({task_id:'task',status:'act'}).success).toBe(false);
 expect(OPERATION_SCHEMA_TABLE['task.delete'].input.parse({task_id:'task'})).toEqual({task_id:'task',reason:null});
 expect(OPERATION_SCHEMA_TABLE['task.report'].input.parse({task_id:'task',summary:'Progress'})).toMatchObject({outcome:'progress',refs:[]});
 expect(OPERATION_SCHEMA_TABLE['task.report'].input.safeParse({task_id:'task',summary:'Progress',refs:[{type:'note',id:'n',secret:true}]}).success).toBe(false);
 expect(OPERATION_SCHEMA_TABLE['task.handoff'].input.safeParse({task_id:'task',to:null}).success).toBe(true);
 expect(OPERATION_SCHEMA_TABLE['task.complete'].input.safeParse({task_id:'task',summary:'Done',override_completion:{acknowledged:['file']}}).success).toBe(false);
});

it('binds Source planning/control to strict human-only contracts without changing proposal grants',()=>{
  for(const id of ['source.backfill.preview','source.backfill.create_plan','source.backfill.pause','source.backfill.resume'] as const){
    const definition=SYSTEM_ACTION_REGISTRY.find(d=>d.id===id)!;
    expect(definition.input_schema).toBe(OPERATION_SCHEMA_TABLE[id].input);
    expect(definition.output_schema).toBe(OPERATION_SCHEMA_TABLE[id].output);
    expect(definition.execution).toEqual({kind:id.endsWith('preview')?'query':'command',tx:'core_owned'});
    expect(definition.allowed_actor_types).toEqual(['user']);expect(definition.grantable).toBe(false);
    expect(definition.visibility.has('agent_tool')).toBe(false);
  }
  const create=OPERATION_SCHEMA_TABLE['source.backfill.create_plan'].input;
  expect(create.parse({source_channel_id:'channel',idempotency_key:' domain-key ',strategy:{max_items:'5'}})).toMatchObject({idempotency_key:'domain-key',strategy:{max_items:5,history_mode:'bounded_range',direction:'backward'},project_source_binding_id:null});
  for(const body of [{strategy:{unbounded:true}},{strategy:{direction:'forward'}},{quota_policy:{limit_count:1001}},{idempotency_key:'x'.repeat(257)}])expect(create.safeParse({source_channel_id:'channel',idempotency_key:'domain',...body}).success).toBe(false);
  const proposal=SYSTEM_ACTION_REGISTRY.find(d=>d.id==='source.backfill.propose_start')!;
  expect(proposal.allowed_actor_types).toContain('agent');expect(proposal.execution).toBeUndefined();
});

it('keeps raising a Note as human Inquiry structure with a strict selection and no approval/Agent expansion',()=>{
  const d=SYSTEM_ACTION_REGISTRY.find(d=>d.id==='note.raise_as_question')!;
  expect(d.allowed_actor_types).toEqual(['user']);expect(d.visibility.has('agent_tool')).toBe(false);
  expect(d.gate_class).toBeNull();expect(d.proposal_type).toBeNull();
  expect(d.input_schema).toBe(OPERATION_SCHEMA_TABLE['note.raise_as_question'].input);
  const input={project_id:'project',note_object_id:'note',statement:'  A question?  '};
  expect(d.input_schema.parse(input)).toMatchObject({statement:'A question?',kind:'question',link_kind:'linked_note',producer_idempotency_key:null});
  for(const extra of [{statement:' '},{kind:'answer'},{visibility:'space_shared'},{run_id:'forged'},{link_kind:'semantic_edge'}])expect(d.input_schema.safeParse({...input,...extra}).success).toBe(false);
});

it('separates human Thread creation from the existing origin-gated Agent tool',()=>{
  const d=SYSTEM_ACTION_REGISTRY.find(d=>d.id==='inquiry.thread.create')!;
  expect(d.execution).toEqual({kind:'command',tx:'core_owned'});expect(d.allowed_actor_types).toEqual(['user']);
  expect(d.input_schema.safeParse({project_id:'project',kind:'question',statement:'Human question?'}).success).toBe(true);
  expect(d.input_schema.safeParse({project_id:'project',statement:'Missing kind'}).success).toBe(false);
  expect(d.input_schema.safeParse({project_id:'project',kind:'question',statement:'Human question?',created_by_run_id:'forged'}).success).toBe(false);
  const agent=SYSTEM_ACTION_REGISTRY.find(d=>d.id==='inquiry.create_thread')!;expect(agent.allowed_actor_types).toEqual(['agent']);expect(agent.execution).toBeUndefined();
});

it('declares strict human Project Source consumption commands without adding activation authority',()=>{
  for(const id of ['project.source.bind','project.source.update','project.source.unbind','project.source.backfill'] as const){
    const d=SYSTEM_ACTION_REGISTRY.find(d=>d.id===id)!;expect(d.execution).toEqual({kind:'command',tx:'core_owned'});
    expect(d.allowed_actor_types).toEqual(['user']);expect(d.visibility.has('agent_tool')).toBe(false);expect(d.policy_action).toBe('project.source.bind');
    expect(d.input_schema).toBe(OPERATION_SCHEMA_TABLE[id].input);expect(d.proposal_type).toBeNull();
  }
  expect(OPERATION_SCHEMA_TABLE['project.source.bind'].input.safeParse({project_id:'project',source_channel_id:'channel',standing_comparison_enabled:true}).success).toBe(true);
  expect(OPERATION_SCHEMA_TABLE['project.source.bind'].input.safeParse({project_id:'project',source_channel_id:'channel',status:'active'}).success).toBe(false);
  expect(OPERATION_SCHEMA_TABLE['project.source.update'].input.safeParse({project_id:'project',binding_id:'binding',changes:{project_id:'other'}}).success).toBe(false);
  expect(OPERATION_SCHEMA_TABLE['project.source.update'].input.safeParse({project_id:'project',binding_id:'binding',changes:{status:'paused',extraction_policy:{profile_key:'document'}}}).success).toBe(true);
});

it('keeps Source recommendation/subscription commands personal and human-only',()=>{
  for(const id of ['source.channel.set_subscription','source.recommendation.decide'] as const){
    const d=SYSTEM_ACTION_REGISTRY.find(d=>d.id===id)!;expect(d.allowed_actor_types).toEqual(['user']);expect(d.visibility.has('agent_tool')).toBe(false);
    expect(d.execution).toEqual({kind:'command',tx:'core_owned'});expect(d.policy_action).toBe('source.subscription.manage');expect(d.grantable).toBe(false);
  }
  const schema=OPERATION_SCHEMA_TABLE['source.channel.set_subscription'].input;
  expect(schema.safeParse({source_channel_id:'channel',status:'muted'}).success).toBe(true);
  for(const body of [{source_channel_id:'channel',status:'pending'},{source_channel_id:'channel',status:'muted',user_id:'another'},{source_channel_id:'channel',status:'muted',consent:{allow:true}}])expect(schema.safeParse(body).success).toBe(false);
});

it('keeps Source draft creation human-only, strict and distinct from activation',()=>{
  const definition=SYSTEM_ACTION_REGISTRY.find(d=>d.id==='source.recipe.create')!;
  expect(definition.allowed_actor_types).toEqual(['user']);expect(definition.grantable).toBe(false);expect(definition.visibility.has('agent_tool')).toBe(false);expect(definition.side_effects).toBe('draft');
  const schema=OPERATION_SCHEMA_TABLE['source.recipe.create'].input;
  expect(schema.safeParse({name:'Feed',endpoint_url:'https://example.test/feed',project_id:'project',source_type:'web_list'}).success).toBe(true);
  for(const extra of [{space_id:'other'},{owner_user_id:'other'},{status:'active'},{_force_create:true}])expect(schema.safeParse({name:'Feed',endpoint_url:'https://example.test/feed',...extra}).success).toBe(false);
});

it('keeps Monitor commands user-only and separates durable scan enqueue from activation',()=>{
  for(const id of ['source.channel.update','source.channel.scan']){const d=SYSTEM_ACTION_REGISTRY.find(d=>d.id===id)!;expect(d.allowed_actor_types).toEqual(['user']);expect(d.visibility.has('agent_tool')).toBe(false);expect(d.grantable).toBe(false);expect(d.proposal_type).toBeNull();}
  const schema=OPERATION_SCHEMA_TABLE['source.channel.update'].input;
  expect(schema.safeParse({source_channel_id:'channel',changes:{name:'Morning',status:'paused'}}).success).toBe(true);
  for(const changes of [{},{space_id:'other'},{capture_policy:'archive_original'},{created_by_user_id:'other'}])expect(schema.safeParse({source_channel_id:'channel',changes}).success).toBe(false);
  expect(OPERATION_SCHEMA_TABLE['source.channel.scan'].input.safeParse({source_channel_id:'channel',force:true}).success).toBe(false);
});

it('keeps human Note history/trash controls strict and separate from selection actions and body reads',()=>{
  for(const id of ['knowledge.note.rollback','knowledge.note.delete']){const d=SYSTEM_ACTION_REGISTRY.find(d=>d.id===id)!;expect(d.allowed_actor_types).toEqual(['user']);expect(d.visibility.has('agent_tool')).toBe(false);expect(d.grantable).toBe(false);expect(d.applies_to).toBeUndefined();}
  const input=OPERATION_SCHEMA_TABLE['knowledge.note.rollback'].input;
  expect(input.safeParse({note_id:'note',to_version:1,expect_version:2}).success).toBe(true);
  for(const extra of [{to_version:0},{force:true},{user_id:'other'}])expect(input.safeParse({note_id:'note',to_version:1,...extra}).success).toBe(false);
  expect(OPERATION_SCHEMA_TABLE['knowledge.note.delete'].output.safeParse({id:'note',space_id:'space',version:1,content_json:{}}).success).toBe(false);
});

it('keeps public Monitor creation strict, user-only and ungrantable',()=>{
 const d=SYSTEM_ACTION_REGISTRY.find(d=>d.id==='source.channel.create')!;
 expect(d.allowed_actor_types).toEqual(['user']);expect(d.grantable).toBe(false);expect(d.execution).toEqual({kind:'command',tx:'core_owned'});
 expect(d.input_schema.safeParse({provider_key:'arxiv',query:{search_query:'cat:cs.AI'},_force_create:true}).success).toBe(false);
 expect(d.input_schema.safeParse({provider_key:'arxiv',query:{search_query:'cat:cs.AI'},consent:{allow_external_model_egress:false}}).success).toBe(true);
});

it('keeps Source rule/extraction dispatch strictly user-only with explicit enqueue receipts',()=>{
 for(const id of ['source.processing.rule.create','source.processing.rule.update','source.processing.rule.dispatch','source.extraction.dispatch'] as const){
  const d=SYSTEM_ACTION_REGISTRY.find(x=>x.id===id)!;expect(d.allowed_actor_types).toEqual(['user']);expect(d.visibility.has('agent_tool')).toBe(false);expect(d.grantable).toBe(false);expect(d.execution).toEqual({kind:'command',tx:'core_owned'});
 }
 const schema=OPERATION_SCHEMA_TABLE['source.processing.rule.create'].input;
 expect(schema.safeParse({source_channel_id:'c',rule:{_force_create:true}}).success).toBe(false);
 expect(OPERATION_SCHEMA_TABLE['source.extraction.dispatch'].input.safeParse({extraction_job_id:'j',user_id:'forged'}).success).toBe(false);
 expect(OPERATION_SCHEMA_TABLE['source.processing.rule.dispatch'].output.safeParse({job_id:'j',status:'pending',source_channel_id:'c',extraction_job_id:null,extraction_status:null}).success).toBe(true);
});

it('canonicalizes optional Note rollback concurrency to null without loosening the strict DTO',()=>{
 const schema=OPERATION_SCHEMA_TABLE['knowledge.note.rollback'].input;
 expect(schema.parse({note_id:'note',to_version:1})).toEqual({note_id:'note',to_version:1,expect_version:null});
 expect(schema.parse({note_id:'note',to_version:1,expect_version:null})).toEqual(schema.parse({note_id:'note',to_version:1}));
 expect(schema.safeParse({note_id:'note',to_version:1,force:true}).success).toBe(false);
});

it('exposes only working Project Note commands to Agents without author or Run injection',()=>{
 const ids=['knowledge.note.create','knowledge.note.update','knowledge.collection.create','knowledge.collection.update','knowledge.collection.delete','knowledge.collection.ensure_project','knowledge.note.placement.add','knowledge.note.placement.remove','knowledge.note.share.revoke','knowledge.note.tree.reorder'] as const;
 const agentIds: readonly string[] = ['knowledge.note.create','knowledge.note.update','knowledge.collection.create','knowledge.collection.update','knowledge.note.tree.reorder'];
 for(const id of ids){const def=SYSTEM_ACTION_REGISTRY.find(d=>d.id===id)!;const agent=agentIds.includes(id);expect(def.allowed_actor_types).toEqual(agent?['user','agent']:['user']);expect(def.grantable).toBe(false);expect(def.visibility.has('agent_tool')).toBe(agent);expect(def.execution).toEqual({kind:'command',tx:'core_owned'});}
 const schema=OPERATION_SCHEMA_TABLE['knowledge.note.create'].input;
 for(const extra of [{user_id:'other'},{created_by_run_id:'run'},{force:true},{space_id:'other'}])expect(schema.safeParse({title:'Draft',...extra}).success).toBe(false);
 const doc={type:'doc',attrs:{custom:'kept'},content:[{type:'paragraph',attrs:{block_id:'stable'},content:[{type:'text',text:'Working'}]}]};expect(schema.parse({title:'Draft',content_json:doc}).content_json).toEqual(doc);
});

it('keeps Note promotion a human-only proposal draft and evidence Source DTOs strict',()=>{
 for(const id of ['note.promote_to_knowledge','knowledge.source.create','knowledge.source.update','knowledge.source.archive'] as const){const d=SYSTEM_ACTION_REGISTRY.find(d=>d.id===id)!;expect(d.allowed_actor_types).toEqual(['user']);expect(d.visibility.has('agent_tool')).toBe(false);expect(d.execution?.tx).toBe('core_owned');}
 expect(OPERATION_SCHEMA_TABLE['note.promote_to_knowledge'].input.parse({note_id:'n',content:'Passage'})).toMatchObject({project_id:null,source_refs:[],tags:[]});
 expect(OPERATION_SCHEMA_TABLE['knowledge.source.update'].input.safeParse({source_id:'s',changes:{visibility:'space_shared'}}).success).toBe(false);
 expect(OPERATION_SCHEMA_TABLE['note.promote_to_knowledge'].input.safeParse({note_id:'n',content:'Passage',depends_on_proposal_id:'foreign'}).success).toBe(false);
});

it('declares curated evidence and Candidate commands as strict human-only core operations',()=>{
 for(const id of ['knowledge.evidence.add','knowledge.evidence.remove','knowledge.candidate.from_note','knowledge.candidate.from_thread','knowledge.candidate.from_interpretation','knowledge.candidate.decide','knowledge.candidate.reopen','knowledge.candidate.packet.open','knowledge.candidate.packet.close'] as const){const definition=SYSTEM_ACTION_REGISTRY.find(d=>d.id===id)!;expect(definition.execution?.tx).toBe('core_owned');expect(definition.visibility.has('agent_tool')).toBe(false);expect(definition.allowed_actor_types).toEqual(['user']);}
 expect(OPERATION_SCHEMA_TABLE['knowledge.candidate.decide'].input.safeParse({project_id:'p',candidate_id:'c',decision:'accept'}).success).toBe(false);
 expect(OPERATION_SCHEMA_TABLE['knowledge.evidence.add'].input.parse({item_id:'i',source_id:'s'})).toMatchObject({quote:null,note:null,locator:null,confidence:null});
 expect(OPERATION_SCHEMA_TABLE['knowledge.candidate.from_note'].input.safeParse({project_id:'p',note_id:'n',candidate_kind:'concept',proposed_title:'T',proposed_content:'C',visibility:'space_shared'}).success).toBe(false);
});

it('keeps Candidate extraction a strict human-only queued intent with no source body in its receipt',()=>{
 const definition=SYSTEM_ACTION_REGISTRY.find(d=>d.id==='knowledge.candidate.extract')!;expect(definition.allowed_actor_types).toEqual(['user']);expect(definition.visibility.has('agent_tool')).toBe(false);expect(definition.execution?.tx).toBe('core_owned');const schema=OPERATION_SCHEMA_TABLE['knowledge.candidate.extract'];expect(schema.input.parse({project_id:'p',source_kind:'note',source_id:'n',agent_id:'a'})).toMatchObject({runtime_profile_id:null});expect(schema.input.safeParse({project_id:'p',source_kind:'note',source_id:'n',agent_id:'a',prompt:'untrusted'}).success).toBe(false);expect(schema.output.safeParse({run_id:'r',space_id:'s',status:'succeeded'}).success).toBe(false);
});

it('keeps confirmed conversation backend switches mutually exclusive with session config and auto-continue',()=>{
 const schema=OPERATION_SCHEMA_TABLE['conversation.session_config.save'].input;
 const adopt={agent_id:'agent',session_id:'session',runtime_profile_id:'profile',adopt_backend:{backend_mode:'model_provider',model_provider_id:'provider',model_name:'MiniMax-M4'}};
 expect(schema.safeParse(adopt).success).toBe(true);
 expect(schema.safeParse({...adopt,adopt_backend:{backend_mode:'runtime_native',model_provider_id:null,model_name:null}}).success).toBe(true);
 expect(schema.safeParse({...adopt,session_config:[]}).success).toBe(false);
 expect(schema.safeParse({...adopt,allow_quota_model_switch:true}).success).toBe(false);
 expect(schema.safeParse({...adopt,allow_quota_auto_continue:true}).success).toBe(false);
 expect(schema.safeParse({agent_id:'agent',session_id:'session',adopt_backend:adopt.adopt_backend}).success).toBe(false);
});
