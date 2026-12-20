import {describe,expect,it} from 'vitest';
import {SOURCE_GOAL_OPERATION_IDS,SOURCE_GOAL_SCHEMAS,SYSTEM_ACTION_REGISTRY,OPERATION_SCHEMA_TABLE} from '../src/index.js';

describe('Source Goal family operations',()=>{
  it('registers 21 human-only, ungrantable core commands under source.goal.manage; the retired legacy mapping and rollback are gone',()=>{
    expect(SOURCE_GOAL_OPERATION_IDS).toHaveLength(21);
    // The two Source-choice commands of a follow (Information Center → All Sources) are among them, by name.
    expect(SOURCE_GOAL_OPERATION_IDS).toEqual(expect.arrayContaining(['source.goal.source_preference.set','source.goal.source_preference.undo']));
    // The Agent's bounded adjustment is a tool, never one of the person's commands.
    expect(SOURCE_GOAL_OPERATION_IDS).not.toContain('source.goal.source_adjust');
    for(const retired of ['source.goal.setup.legacy','source.goal.setup.compatibility_rollback'])expect(SYSTEM_ACTION_REGISTRY.find(a=>a.id===retired),retired).toBeUndefined();
    for(const id of SOURCE_GOAL_OPERATION_IDS){
      const d=SYSTEM_ACTION_REGISTRY.find(a=>a.id===id)!;
      expect(d,id).toBeDefined();
      expect(d).toMatchObject({policy_action:'source.goal.manage',allowed_actor_types:['user'],grantable:false,execution:{kind:'command',tx:'core_owned'}});
      expect(OPERATION_SCHEMA_TABLE[id as keyof typeof OPERATION_SCHEMA_TABLE]).toBe(SOURCE_GOAL_SCHEMAS[id]);
    }
  });
  it('accepts the retained bodies plus URL targets and nothing else',()=>{
    expect(SOURCE_GOAL_SCHEMAS['source.goal.follow'].input.safeParse({goal_id:'g',idempotency_key:'k',version_id:'v'}).success).toBe(true);
    expect(SOURCE_GOAL_SCHEMAS['source.goal.follow'].input.safeParse({goal_id:'g',idempotency_key:'k',extra:1}).success).toBe(false);
    expect(SOURCE_GOAL_SCHEMAS['source.goal.feedback'].input.safeParse({goal_id:'g',kind:'exclude_term',idempotency_key:'k',term:'ads'}).success).toBe(true);
    expect(SOURCE_GOAL_SCHEMAS['source.goal.feedback'].input.safeParse({kind:'exclude_term',idempotency_key:'k',term:'ads'}).success).toBe(false);
    expect(SOURCE_GOAL_SCHEMAS['source.goal.resume'].input.safeParse({goal_id:'g',version_id:null}).success).toBe(true);
    expect(SOURCE_GOAL_SCHEMAS['source.goal.theme.configure'].input.safeParse({goal_id:'g',expected_version_id:'v',enabled:true}).success).toBe(false);
    expect(SOURCE_GOAL_SCHEMAS['source.goal.setup.message'].input.safeParse({goal_id:'g',content:'x',idempotency_key:'k',agent_id:'a'}).success).toBe(false);
  });
  it('keeps receipts identity-only: a preview receipt carries no result',()=>{
    const receipt=SOURCE_GOAL_SCHEMAS['source.goal.preview.request'].output;
    expect(receipt.safeParse({id:'g',space_id:'s',preview_id:'p',job_id:'j',status:'pending'}).success).toBe(true);
    expect(receipt.safeParse({id:'g',space_id:'s',preview_id:'p',job_id:'j',status:'pending',contributions:[]}).success).toBe(false);
  });
  it('a follow\'s Source choice: the person sets or undoes it naming the change they saw; nothing else is accepted',()=>{
    const set=SOURCE_GOAL_SCHEMAS['source.goal.source_preference.set'].input;
    expect(set.safeParse({goal_id:'g',source_connection_id:'s',preference:'excluded',expected_change_id:null}).success).toBe(true);
    expect(set.safeParse({goal_id:'g',source_connection_id:'s',preference:'pinned',expected_change_id:'c',reason:'best source'}).success).toBe(true);
    // The change the page showed is required (null for none), so a stale page never overwrites a later change.
    expect(set.safeParse({goal_id:'g',source_connection_id:'s',preference:'excluded'}).success).toBe(false);
    expect(set.safeParse({source_connection_id:'s',preference:'excluded',expected_change_id:null}).success).toBe(false);
    expect(set.safeParse({goal_id:'g',source_connection_id:'s',preference:'deleted',expected_change_id:null}).success).toBe(false);
    expect(set.safeParse({goal_id:'g',source_connection_id:'s',preference:'excluded',expected_change_id:null,reason:'  '}).success).toBe(false);
    expect(set.safeParse({goal_id:'g',source_connection_id:'s',preference:'excluded',expected_change_id:null,actor:'agent'}).success).toBe(false);
    const undo=SOURCE_GOAL_SCHEMAS['source.goal.source_preference.undo'].input;
    expect(undo.safeParse({goal_id:'g',change_id:'c'}).success).toBe(true);
    expect(undo.safeParse({goal_id:'g'}).success).toBe(false);
    expect(undo.safeParse({goal_id:'g',change_id:'c',preference:'none'}).success).toBe(false);
  });
  it('the Agent\'s source.goal.source_adjust is an Agent-only, ungrantable tool under source.goal.manage with a required reason',()=>{
    const d=SYSTEM_ACTION_REGISTRY.find(a=>a.id==='source.goal.source_adjust')!;
    expect(d).toBeDefined();
    expect(d).toMatchObject({policy_action:'source.goal.manage',allowed_actor_types:['agent'],grantable:false});
    expect(d.execution).toBeUndefined();
    expect(d.allowed_actor_types).not.toContain('user');
    expect(d.input_schema.safeParse({goal_id:'g',source_connection_id:'s',action:'exclude',reason:'off topic for weeks'}).success).toBe(true);
    expect(d.input_schema.safeParse({goal_id:'g',source_connection_id:'s',action:'restore',reason:'back on topic'}).success).toBe(true);
    expect(d.input_schema.safeParse({}).success).toBe(false);
    expect(d.input_schema.safeParse({goal_id:'g',source_connection_id:'s',action:'exclude'}).success).toBe(false);
    expect(d.input_schema.safeParse({goal_id:'g',source_connection_id:'s',action:'exclude',reason:' '}).success).toBe(false);
    // It can only exclude or restore: never pin, delete or add authority.
    for(const action of ['pin','delete','connect'])expect(d.input_schema.safeParse({goal_id:'g',source_connection_id:'s',action,reason:'x'}).success,action).toBe(false);
    expect(d.input_schema.safeParse({goal_id:'g',source_connection_id:'s',action:'exclude',reason:'x',preference:'pinned'}).success).toBe(false);
  });
});
