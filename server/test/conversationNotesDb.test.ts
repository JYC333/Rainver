import { changeNoteMetadata } from "../src/modules/knowledge/noteMetadata.js";
import { saveNoteType } from "../src/modules/knowledge/noteTypes.js";
import { releaseScopedPrompt, scopedNoteInputs, scopedNoteRelease, SCOPED_NOTE_WITHHELD, stageScopedPrompt } from '../src/modules/agents/scopedNoteContext.js'
import { PgRoomRepository } from '../src/modules/rooms/repository.js'
import { PgAgentGroupRepository } from '../src/modules/agentGroups/repository.js'
import { HostConnectionRegistry } from '../src/modules/hosts/connectionRegistry.js'
import { executeRemoteHostCliAdapter } from '../src/modules/runs/remoteHostCliAdapter.js'
import { resolveAgentDelegationToolBinding, runAgentRoomToolCall } from '../src/modules/runs/managedAgentDelegationTools.js'
import { withRunToolRequest } from '../src/modules/runs/runToolRequest.js'
import { seedRelevantCorpusItem } from './support/researchSeeds.js'
import { seedSourceConnection, setSourceConnectionPolicy } from './support/sourceConnectionSeed.js'
import { recallNote } from '../src/modules/agents/noteRecall.js'
import { PgRunRepository, type AgentRunRecord } from '../src/modules/runs/repository.js'
import { updateSpaceRetrievalSettings } from '../src/modules/retrieval/settings.js'
import { PgRunToolIdentityRepository } from '../src/modules/runs/runToolIdentityRepository.js'
import { buildRunToolGrants } from '../src/modules/systemActions/runToolGrants.js'
import { conversationToolGrantInput } from '../src/modules/systemActions/scenarioToolAllowance.js'
import { runtimeConfig } from './support/runtimeConfig.js'
import { loadConfig } from '../src/config.js'
import { runTool } from './support/runTool.js'
import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { migrate } from '../src/db/migrator.js'
import { changeNoteGrant, liveNoteGrant, noteGrantForTurn, requirePrivateNote } from '../src/modules/agents/noteGrant.js'
import { PgSessionRepository } from '../src/modules/sessions/repository.js'
import { PgKnowledgeRepository } from '../src/modules/knowledge/repository.js'
import { writeParagraph } from '../src/modules/knowledge/noteParagraph.js'
import { withTransaction } from '../src/db/tx.js'
import { seedServerHost, seedSpaceOwnerProject, seedRun, seedSpaceMember } from './support/domainSeeds.js'
import { useTestDatabase } from './support/testDatabase.js'
import { interleaveLaunch } from './support/launchInterleave.js'
import { startRacing, waitForLockWaiter } from './support/lockWait.js'
import { invocationDelivery } from './support/runtimeDelivery.js'

const db = useTestDatabase(import.meta.filename,{ empty:true })
it('upgrades 0024 in place, fences owner grants and merges only unchanged paragraphs',async()=>{
  const migrations=resolve(import.meta.dirname,'../migrations')
  const prefix=mkdtempSync(join(tmpdir(),'rainver-0024-'))
  try {
    for(const file of readdirSync(migrations)) if (/^\d{4}_.*\.sql$/.test(file) && file<'0025')
      copyFileSync(join(migrations,file),join(prefix,file))
    await migrate(db.pool,prefix)
  } finally { rmSync(prefix,{recursive:true}) }
  const project=randomUUID(),space=randomUUID(),owner=randomUUID(),agent=randomUUID(),run=randomUUID(),other=randomUUID()
  await seedSpaceOwnerProject(db.pool,{space,owner,project,spaceType:'personal'})
  await db.pool.query('UPDATE spaces SET created_by_user_id=$1 WHERE id=$2',[owner,space])
  for(const id of [agent,other]) await seedRun(db.pool,{space,owner,agent:id,id:id===agent?run:randomUUID(),version:randomUUID()})
  const guest=randomUUID(),guestRun=randomUUID()
  await seedRun(db.pool,{space,owner,agent:guest,id:guestRun,version:randomUUID()})
  await db.pool.query("UPDATE agents SET visibility='private' WHERE id IN ($1,$2)",[agent,guest])
  expect((await migrate(db.pool,migrations)).applied[0]).toBe('0025')
  const grant=await noteGrantForTurn(db.pool,space,owner,agent)
  expect(grant).toEqual({mode:'write',revision:0,folder_id:null})
  expect(await noteGrantForTurn(db.pool,space,owner,other)).toBeUndefined()
  expect(await noteGrantForTurn(db.pool,space,randomUUID(),agent)).toBeUndefined()
  const session=await new PgSessionRepository(db.pool).createSession(space,owner,{title:'Personal'})
  await db.pool.query(`UPDATE runs SET status='running',visibility='private',session_id=$1,instructed_by_user_id=$2,
    model_override_json='{"note_grant_revision":0}' WHERE id=$3`,[session!.id,owner,run])
  expect(await liveNoteGrant(db.pool,space,owner,run,true)).toEqual(grant)
  const repo=new PgKnowledgeRepository(db.pool), person={spaceId:space,userId:owner}
  const folder=await withTransaction(db.pool,tx=>new PgKnowledgeRepository(tx).createNoteCollection(person,{name:'Shared topic'}))
  const note=await repo.createNote(person,{title:'Example',visibility:'private',collection_id:folder.id,content_format:'prosemirror_json',
    content_json:{type:'doc',content:['one','two'].map(text=>({type:'paragraph',attrs:{blockId:text},content:[{type:'text',text}]}))}})
  const id=String(note.id)
  await requirePrivateNote(db.pool,space,owner,id,grant!)
  await expect(requirePrivateNote(db.pool,space,owner,id,{...grant!,folder_id:randomUUID()})).rejects.toThrow()
  const home=mkdtempSync(join(tmpdir(),'note-tools-'))
  onTestFinished(()=>rmSync(home,{recursive:true,force:true}))
  const config=runtimeConfig({...loadConfig({SERVER_DATABASE_URL:db.connectionUri}),rainverHome:home})
  const launch=randomUUID()
  const allowed=conversationToolGrantInput({direct_chat:true,privateParticipant:true,noteAccess:'write'}).capabilities_json
  expect(allowed).not.toContain('personal.account.read')
  await updateSpaceRetrievalSettings(db.pool,space,{external_egress_enabled:true})
  await db.pool.query('UPDATE runs SET permission_snapshot_json=$2 WHERE id=$1',[run,JSON.stringify({
    scenario_tool_allowance:allowed,tool_grants:await buildRunToolGrants(allowed,{allowed_tools:allowed})})])
  await db.pool.query(`INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,launch_id,created_at,updated_at)
    VALUES ($1,$2,$3,1,'running',$4,now(),now())`,[randomUUID(),space,run,launch])
  const token=await new PgRunToolIdentityRepository(db.pool).issue({id:run,space_id:space},5*60_000,null,launch)
  const recall=async (runId:string, launchId:string, question:string)=>{
    const row = await new PgRunRepository(db.pool).getRun(space,runId) as AgentRunRecord
    return withTransaction(db.pool,tx=>recallNote(tx,{...row,model_override_json:{
      ...row.model_override_json as object,chat_turn:{assigned_task:question}}},config,
      {launchId,providerId:row.model_provider_id},()=>true))
  }
  // More recent Project matches cannot consume the owner-only shortlist.
  for (let i=0;i<7;i++) await repo.createNote(person,{
    title:`Example Project ${i}`,primary_project_id:project,visibility:'space_shared',plain_text:'Unrelated',
  })
  expect(await recall(run,launch,'What about Example?')).toContain('"block_id":"two"')
  expect(await recall(run,launch,'UnmatchedPineapple')).toBeNull()
  await repo.createNote(person,{title:'继续 修改 方案',visibility:'private',plain_text:'Unrelated filler'})
  expect(await recall(run,launch,'好的，继续')).toBeNull()
  expect(await recall(run,launch,'继续按你刚才的方案修改')).toBeNull()
  await repo.createNote(person,{title:'确认 开始 同意 建议 没问题 批准 修复 所有 问题 处理 这些',visibility:'private',plain_text:'Filler only'})
  await repo.createNote(person,{title:'Approved start sounds good',visibility:'private',plain_text:'Filler only'})
  for (const task of ['确认，开始吧','同意，按建议做','没问题，批准','请修复所有问题','继续处理这些问题',
    'Approved, start.','Sounds good, proceed.']) {
    expect(await recall(run,launch,task)).toBeNull()
  }
  expect(await recall(run,launch,'确认，请修复所有 Example 问题')).toContain(id)
  expect(await recall(run,launch,'Approved, start with Example.')).toContain(id)
  const read=()=>runTool(config,run,token,'conversation.notes.read',{read:'notes.get',note_id:id})
  const response=await read()
  expect(response.statusCode,response.body).toBe(200)
  expect(response.body).toContain('Example')
  const search=await runTool(config,run,token,'conversation.notes.read',{read:'notes.list',q:'Example'})
  expect(search.body,search.body).toContain(id)
  const secretRun = randomUUID(), secretLaunch = randomUUID()
  const secretSession = await new PgSessionRepository(db.pool).createSession(space,owner,{title:"Diary direct chat"})
  const agentVersion = (await db.pool.query<{ agent_version_id: string }>("SELECT agent_version_id FROM runs WHERE id=$1",[run])).rows[0]!.agent_version_id
  await seedRun(db.pool,{space,owner,agent,id:secretRun,version:agentVersion,existingAgent:true})
  await db.pool.query(`UPDATE runs SET status='running',visibility='private',session_id=$1,instructed_by_user_id=$2,
    model_override_json='{"note_grant_revision":0}',permission_snapshot_json=(SELECT permission_snapshot_json FROM runs WHERE id=$4)
    WHERE id=$3`,[secretSession!.id,owner,secretRun,run])
  await db.pool.query(`INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,launch_id,created_at,updated_at)
    VALUES ($1,$2,$3,1,'running',$4,now(),now())`,[randomUUID(),space,secretRun,secretLaunch])
  const secretToken=await new PgRunToolIdentityRepository(db.pool).issue({id:secretRun,space_id:space},60000,null,secretLaunch)
  const privateType = await saveNoteType(db.pool, person, null, {
    name: "Diary", agent_private: true, display_mode: "document", active: true, properties: [], templates: [],
  })
  const secret = String((await repo.createNote(person, {title:"DiaryOnly",visibility:"private",note_type_id:privateType.id,
    content_json:{type:"doc",content:[{type:"paragraph",content:[{type:"text",text:"DiaryOnly"}]}]}})).id)
  const readSecret = () => runTool(config,secretRun,secretToken,"conversation.notes.read",{read:"notes.get",note_id:secret,include_metadata:true})
  expect((await readSecret()).body).not.toContain("DiaryOnly")
  await expect(changeNoteMetadata(db.pool,person,secret,{action:"grant",agent_id:agent,mode:"write"})).rejects.toMatchObject({statusCode:409})
  await changeNoteMetadata(db.pool,person,secret,{action:"grant",agent_id:agent,mode:"read"})
  const optedIn = await readSecret()
  expect(optedIn.body,optedIn.body).toContain("DiaryOnly")
  expect(optedIn.body).toContain("metadata")
  // The external channel creates manual Runs, so test both persisted markers.
  await db.pool.query(`UPDATE sessions SET metadata_json='{"wechat_personal":true}' WHERE id=$1`, [secretSession!.id])
  expect((await readSecret()).body).not.toContain("DiaryOnly")
  await db.pool.query("UPDATE sessions SET metadata_json='{}' WHERE id=$1", [secretSession!.id])
  await db.pool.query(`UPDATE runs SET trigger_origin='manual',model_override_json=model_override_json ||
    '{"wechat_reply":true}'::jsonb WHERE id=$1`, [secretRun])
  expect((await readSecret()).body).not.toContain("DiaryOnly")
  await db.pool.query("UPDATE runs SET model_override_json=model_override_json-'wechat_reply' WHERE id=$1", [secretRun])

  expect(await recall(secretRun,secretLaunch,"DiaryOnly")).toBeNull()
  const editMetadata = () => runTool(config,secretRun,secretToken,"knowledge.note.update",{
    note_id:secret,changes:{metadata:{action:"tag",tag:"agent-edited",present:true}},
  })
  expect((await editMetadata()).body).toContain('"ok":false')
  await changeNoteMetadata(db.pool,person,secret,{action:"grant",agent_id:agent,mode:"write"})
  const metadataWrite = await editMetadata()
  expect(metadataWrite.body,metadataWrite.body).not.toContain('"ok":false')
  const copyAttempt = await runTool(config,secretRun,secretToken,"knowledge.note.create",{title:"Must not copy the diary",note_type_id:privateType.id});
  expect(copyAttempt.body).toContain('"ok":false');
  await db.pool.query("UPDATE runs SET session_id=$1 WHERE id=$2",[secretSession!.id,guestRun]);
  expect((await readSecret()).body).not.toContain("DiaryOnly");
  await db.pool.query("UPDATE runs SET session_id=NULL WHERE id=$1",[guestRun]);
  await changeNoteMetadata(db.pool,person,secret,{action:"grant",agent_id:agent,mode:"off"})
  expect((await readSecret()).body).not.toContain("DiaryOnly")

  const {personalHistoryWithheld,personalResumeStale}=await import('../src/modules/agents/personalModelSources.js')
  expect((await personalHistoryWithheld(db.pool,{spaceId:space,sessionId:session!.id}))?.runs.has(run)).toBe(true)
  expect(await personalResumeStale(db.pool,{id:run,space_id:space,session_id:session!.id,instructed_by_user_id:owner},{lock:false})).toBe(true)
  const create=await runTool(config,run,token,'knowledge.note.create',{title:'Independent result',plain_text:'Something new'})
  expect(create.body,create.body).not.toContain('"ok":false')
  expect(create.statusCode,create.body).toBeLessThan(300)
  expect((await db.pool.query("SELECT id FROM space_objects WHERE title='Independent result' AND visibility='private'")).rows).toHaveLength(1)
  const edit=(before:string,after:string)=>withTransaction(db.pool,tx=>writeParagraph(tx,space,id,run,1,{block_id:before,before,after}))
  // Two Agents in the same private chat use separate grants and launches.
  const guestLaunch=randomUUID()
  await changeNoteGrant(db.pool,space,owner,guest,{mode:'write',revision:0,folder_id:String(folder.id)})
  await db.pool.query(`UPDATE runs SET status='running',visibility='private',session_id=$1,instructed_by_user_id=$2,
    model_override_json='{"note_grant_revision":1}',permission_snapshot_json=(SELECT permission_snapshot_json FROM runs WHERE id=$4)
    WHERE id=$3`,[session!.id,owner,guestRun,run])
  await db.pool.query(`INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,launch_id,created_at,updated_at)
    VALUES ($1,$2,$3,1,'running',$4,now(),now())`,[randomUUID(),space,guestRun,guestLaunch])
  const guestToken=await new PgRunToolIdentityRepository(db.pool).issue({id:guestRun,space_id:space},60000,null,guestLaunch)
  expect(await personalResumeStale(db.pool,{id:guestRun,space_id:space,session_id:session!.id,instructed_by_user_id:owner},{lock:false})).toBe(false)
  expect(await recall(guestRun,guestLaunch,'Example')).toContain(id)
  expect(await recall(guestRun,guestLaunch,'Independent')).toBeNull()
  const guestSearch=await runTool(config,guestRun,guestToken,'conversation.notes.read',{read:'notes.list'})
  expect(guestSearch.body,guestSearch.body).toContain('Example')
  expect(guestSearch.body).not.toContain('Independent result')
  expect((await runTool(config,guestRun,guestToken,'conversation.notes.read',{read:'notes.get',note_id:id})).body).toContain('Example')
  const replace=(before:string,after:string)=>({note_id:id,changes:{expect_version:1,paragraph:{block_id:before,before,after}}})
  const writes=await Promise.all([runTool(config,run,token,'knowledge.note.update',replace('one','first')),
    runTool(config,guestRun,guestToken,'knowledge.note.update',replace('two','second'))])
  for (const write of writes) expect(write.body,write.body).not.toContain('"ok":false')
  const writers=(await db.pool.query('SELECT created_by_run_id FROM note_revisions WHERE note_id=$1 AND version>1',[id])).rows
  expect(writers.map(row=>row.created_by_run_id).sort()).toEqual([guestRun,run].sort())
  expect((await repo.getNote(person,id))?.version).toBe(3)
  expect((await edit('two','second')).version).toBe(3)
  await expect(edit('one','competing')).rejects.toThrow()
  expect((await repo.getNote(person,id))?.plain_text).toContain('first')
  const target=(await db.pool.query("SELECT id FROM space_objects WHERE title='Independent result'")).rows[0].id
  expect((await db.pool.query('SELECT source, created_by_run_id FROM note_revisions WHERE note_id=$1',[target])).rows)
    .toEqual([{source:'ai_adhoc',created_by_run_id:run}])
  const cited=await runTool(config,run,token,'conversation.notes.read',{read:'notes.get',note_id:target})
  expect(cited.body).toContain('Independent result')
  const stale=await runTool(config,run,token,'knowledge.note.update',{note_id:id,changes:{expect_version:3,
    paragraph:{block_id:'two',before:'second',after:'Guessed version'}}})
  expect((await repo.getNote(person,id))?.version,stale.body).toBe(3)
  expect((await read()).body).toContain('second')
  const patch=await runTool(config,run,token,'knowledge.note.update',{note_id:id,changes:{expect_version:3,
    paragraph:{block_id:'two',before:'second',after:'Second result',cite_note_id:target}}})
  expect((await repo.getNote(person,id))?.version,patch.body).toBe(4)
  expect((await repo.readNoteBlockBacklinks(person,target)).map(row=>row.note_id)).toContain(id)
  const passage=await runTool(config,run,token,'conversation.notes.read',{read:'notes.get',note_id:id,text_offset:0})
  expect(passage.body).toContain('"block_id":"two"')
  const local=(version:number,change:Parameters<typeof writeParagraph>[5])=>
    withTransaction(db.pool,tx=>writeParagraph(tx,space,id,run,version,change))
  expect((await local(4,{block_id:'two',before:'Second result',after:'Revised'})).version).toBe(5)
  expect((await repo.readNoteBlockBacklinks(person,target)).map(row=>row.note_id)).toContain(id)
  const insert = {block_id:'one',before:'first',after:'Middle',position:'after' as const}
  expect((await local(5,insert)).version).toBe(6)
  expect((await local(5,insert)).version).toBe(6)
  await expect(local(5,{...insert,after:'Other'})).rejects.toThrow()
  expect((await repo.getNote(person,id))?.plain_text).toContain('Middle')
  const empty=await repo.createNote(person,{title:'Truly blank',visibility:'private'})
  const initialize=()=>withTransaction(db.pool,tx=>writeParagraph(tx,space,String(empty.id),run,1,{before:'',after:'Initial'}))
  expect((await initialize()).version).toBe(2)
  await expect(initialize()).rejects.toThrow()
  const blank=await repo.createNote(person,{title:'Blank',visibility:'private',content_format:'prosemirror_json',
    content_json:{type:'doc',content:[{type:'paragraph',attrs:{blockId:'empty'}}]}})
  const fill=async(version:number,paragraph:object)=>{
    const response=await runTool(config,run,token,'conversation.notes.read',{read:'notes.get',note_id:blank.id})
    expect(response.body).toContain('empty')
    const result=await runTool(config,run,token,'knowledge.note.update',{note_id:blank.id,changes:{expect_version:version,paragraph}})
    expect((await repo.getNote(person,String(blank.id)))?.version,result.body).toBe(version+1)
  }
  await fill(1,{block_id:'empty',before:'',after:'Now written'})
  await fill(2,{block_id:'empty',before:'Now written',cite_note_id:target})
  await fill(3,{block_id:'empty',before:'Now written',after:'Updated'})
  await fill(4,{block_id:'empty',before:'Updated',position:'before',after:'Opening'})
  expect((await repo.readNoteBlockBacklinks(person,target)).map(row=>row.note_id)).toContain(blank.id)
  const rich = await repo.createNote(person, { title: 'Rich paragraph', visibility: 'private',
    content_json: { type: 'doc', content: [{
      type: 'noteCallout', attrs: { blockId: 'callout', tone: 'warning' },
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Check the numbers' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Keep this note' }] }],
    }, { type: 'blockMath', attrs: { blockId: 'formula', latex: 'x^2' } }] },
  })
  const richRead = await runTool(config, run, token, 'conversation.notes.read', { read: 'notes.get', note_id: rich.id })
  expect(richRead.body).toContain('Check the numbers')
  const editedRich = await runTool(config, run, token, 'knowledge.note.update', {
    note_id: rich.id, changes: { expect_version: 1, paragraph: { block_id: 'callout', before: 'Check the numbers', after: 'Check final figures' } },
  })
  expect(editedRich.statusCode, editedRich.body).toBeLessThan(300)
  expect((await repo.getNote(person, String(rich.id)))?.content_json).toMatchObject({
    content: [{ type: 'noteCallout', attrs: { blockId: 'callout', tone: 'warning' }, content: [
      { content: [{ text: 'Check final figures' }] }, { content: [{ text: 'Keep this note' }] },
    ] }, { type: 'blockMath', attrs: { blockId: 'formula', latex: 'x^2' } }],
  })
  const mathRead = await runTool(config, run, token, 'conversation.notes.read', { read: 'notes.get', note_id: rich.id })
  expect(mathRead.body).toContain('x^2')
  const editedMath = await runTool(config, run, token, 'knowledge.note.update', {
    note_id: rich.id, changes: { expect_version: 2, paragraph: { block_id: 'formula', before: 'x^2', after: 'x^3' } },
  })
  expect(editedMath.statusCode, editedMath.body).toBeLessThan(300)
  expect((await repo.getNote(person, String(rich.id)))?.plain_text).toContain('x^3')
  const pinned=await runTool(config,run,token,'conversation.notes.read',{read:'notes.revisions',note_id:id,text_version:1})
  expect(pinned.body,pinned.body).toContain('"version":1')
  expect(pinned.body).not.toContain('Second result')
  const block=await runTool(config,run,token,'conversation.notes.read',{read:'notes.block_reference',note_id:id,block_id:'one',text_version:1})
  expect(block.body,block.body).toContain('one')
  expect(block.body).not.toContain('first')
  const long=await repo.createNote(person,{title:'Long',visibility:'private',content_format:'prosemirror_json',
    content_json:{type:'doc',content:['x'.repeat(4500),'Review checklist',...Array.from({length:70},(_,i)=>`Row ${i}`)]
      .map((text,index)=>({type:'paragraph',attrs:{blockId:index===0?'lead':index===1?'tail':`row-${index-2}`},
        content:[{type:'text',text}]}))}})
  const tail=await runTool(config,run,token,'conversation.notes.read',{
    read:'notes.get',note_id:long.id,text_offset:4400,text_version:1})
  expect(tail.body).toContain('"block_id":"tail"')
  expect(tail.body).toContain('Review checklist')
  expect(tail.body).not.toContain('x'.repeat(200))
  expect(tail.body).not.toContain('Row 69')
  const offset=Number(/"next_text_offset":(\d+)/.exec(tail.body)?.[1])
  expect(offset).toBeGreaterThan(4500)
  const last=await runTool(config,run,token,'conversation.notes.read',{
    read:'notes.get',note_id:long.id,text_offset:offset,text_version:1})
  expect(last.body).toContain('"block_id":"row-69"')
  expect(last.body).toContain('Row 69')
  expect(last.body).not.toContain('next_text_offset')
  const longId=String(long.id)
  expect((await withTransaction(db.pool,tx=>writeParagraph(tx,space,longId,run,1,{
    block_id:'lead',position:'before',after:'A short heading',
  }))).version).toBe(2)
  await expect(withTransaction(db.pool,tx=>writeParagraph(tx,space,longId,run,1,{
    block_id:'lead',position:'before',after:'A competing heading',
  }))).rejects.toThrow()
  await changeNoteGrant(db.pool,space,owner,agent,{...grant!,mode:'off'})
  expect((await read()).body).not.toContain('Example')
  await expect(liveNoteGrant(db.pool,space,owner,run,false)).rejects.toThrow()
  await expect(changeNoteGrant(db.pool,space,owner,agent,grant!)).rejects.toThrow()
  await migrate(db.pool,migrations)
  expect((await noteGrantForTurn(db.pool,space,owner,agent))?.mode).toBe('off')
  await changeNoteGrant(db.pool,space,owner,agent,{...grant!,revision:1})
  await expect(liveNoteGrant(db.pool,space,owner,run,false)).rejects.toThrow()
  expect((await read()).body).not.toContain('Example')
  const room=(await db.pool.query('SELECT id FROM rooms WHERE project_id=$1',[project])).rows[0].id
  const member=randomUUID()
  await seedSpaceMember(db.pool,{space,user:member})
  await db.pool.query(`INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'member','active',now(),now())`,[randomUUID(),space,project,member])
  const shared=await new PgSessionRepository(db.pool).createRoomConversation({space_id:space,project_id:project,room_id:room})
  const projectNote=await repo.createNote(person,{primary_project_id:project,title:'Project example',visibility:'space_shared',
    content_format:'prosemirror_json',content_json:{type:'doc',content:[
      {type:'paragraph',attrs:{blockId:'summary'},content:[{type:'text',text:'Initial'}]}]}})
  const roomTools=conversationToolGrantInput({project_id:project,room_id:room}).capabilities_json
  expect(roomTools).not.toContain('personal.account.read')
  const roomRun=randomUUID(),roomLaunch=randomUUID(),roomAgent=randomUUID()
  await seedRun(db.pool,{space,owner,agent:roomAgent,id:roomRun,version:randomUUID()})
  await db.pool.query(`UPDATE runs SET status='running',session_id=$1,project_id=$2,instructed_by_user_id=$3,
    permission_snapshot_json=$4 WHERE id=$5`,[shared.id,project,owner,JSON.stringify({scenario_tool_allowance:roomTools,
      tool_grants:await buildRunToolGrants(roomTools,{allowed_tools:roomTools})}),roomRun])
  await db.pool.query(`INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,launch_id,created_at,updated_at)
    VALUES ($1,$2,$3,1,'running',$4,now(),now())`,[randomUUID(),space,roomRun,roomLaunch])
  const roomToken=await new PgRunToolIdentityRepository(db.pool).issue({id:roomRun,space_id:space},60000,null,roomLaunch)
  const readRoom=(note_id:unknown)=>runTool(config,roomRun,roomToken,'conversation.notes.read',{read:'notes.get',note_id})
  expect(await recall(roomRun,roomLaunch,'Project example')).toContain(String(projectNote.id))
  const given=await readRoom(projectNote.id)
  expect(given.body,given.body).toContain('Project example')
  expect(given.body).not.toContain('current_user_can_classify')
  const found=await runTool(config,roomRun,roomToken,'conversation.notes.read',{read:'notes.list',q:'Project example'})
  expect(found.body,found.body).toContain('Project example')
  expect((await readRoom(id)).body).not.toContain('Example')
  const root=randomUUID(),rootAgent=randomUUID(),rootLaunch=randomUUID()
  await seedRun(db.pool,{space,owner,agent:rootAgent,id:root,version:randomUUID()})
  const roomRepo=new PgRoomRepository(db.pool)
  const admitAgent=(agent_id:string)=>roomRepo.addAgentMember({space_id:space,room_id:room,agent_id,role:'member'})
  await admitAgent(rootAgent)
  await admitAgent(roomAgent)
  const trigger=await new PgSessionRepository(db.pool).addRoomUserMessage(space,owner,room,shared.id,{content:'Return results'})
  const group=await new PgAgentGroupRepository(db.pool).createGroup({
    space_id:space,room_id:room,project_id:project,session_id:shared.id,trigger_message_id:trigger!.id,
    manager_user_id:owner,manager_agent_id:rootAgent,title:'Return',goal:'Return',
  })
  await db.pool.query(`UPDATE runs SET session_id=$1,project_id=$2,instructed_by_user_id=$3,
    run_group_id=$5,root_run_id=$4,permission_snapshot_json=(SELECT permission_snapshot_json FROM runs WHERE id=$6)
    WHERE id=$4 OR id=$6`,[shared.id,project,owner,root,group.id,roomRun])
  await db.pool.query(`UPDATE runs SET status='running' WHERE id=$1`,[root])
  await db.pool.query(`INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,launch_id,created_at,updated_at)
    VALUES ($1,$2,$3,1,'running',$4,now(),now())`,[randomUUID(),space,root,rootLaunch])
  await db.pool.query('UPDATE runs SET parent_run_id=$1 WHERE id=$2',[root,roomRun])
  expect((await readRoom(projectNote.id)).body).toContain('Project example')
  const roomEdit=await runTool(config,roomRun,roomToken,'knowledge.note.update',{note_id:projectNote.id,
    changes:{expect_version:1,paragraph:{block_id:'summary',before:'Initial',after:'Shared edit'}}})
  expect((await repo.getNote(person,String(projectNote.id)))?.version,roomEdit.body).toBe(2)
  const nextAgent=randomUUID()
  const source=await seedSourceConnection(db.pool,{spaceId:space,ownerUserId:owner,readers:[member],
    consent:{allowed_agent_ids:[roomAgent,rootAgent,nextAgent]}})
  const {sourceItemId}=await seedRelevantCorpusItem(db.pool,{space,project,owner})
  await db.pool.query('UPDATE source_items SET connection_id=$1 WHERE id=$2',[source,sourceItemId])
  const original=await repo.createNote(person,{title:'Evidence A',visibility:'space_shared',primary_project_id:project,plain_text:'Source A detail'})
  await db.pool.query(`INSERT INTO provenance_links(id,space_id,target_type,target_id,source_type,source_id,created_at)
    VALUES($1,$2,'note',$3,'source_item',$4,now())`,[randomUUID(),space,original.id,sourceItemId])
  expect((await readRoom(original.id)).body).toContain('Source A detail')
  await db.pool.query(`UPDATE runs SET status='succeeded',output_json='{"summary":"Derived summary A"}'
    WHERE id=$1`,[roomRun])
  const runs=new PgRunRepository(db.pool)
  const parent=(await runs.getAgentRun(space,root))!
  const binding=(await resolveAgentDelegationToolBinding(config,parent,{pool:db.pool,targets:[]}))!
  const take=()=>withRunToolRequest({launchId:rootLaunch,startedAt:Date.now()},()=>runAgentRoomToolCall({
    id:randomUUID(),name:'agent.wait_for_results',arguments_json:JSON.stringify({scope:'run_ids',run_ids:[roomRun]}),
  },binding,parent))
  const staged=await stageScopedPrompt(db.pool,space,roomRun,'Derived summary A')
  expect(staged).not.toContain('Derived summary A')
  expect(JSON.stringify((await take()).modelResult)).toContain('Derived summary A')
  const nextId=randomUUID()
  await seedRun(db.pool,{space,owner,agent:nextAgent,id:nextId,version:randomUUID()})
  await db.pool.query('UPDATE runs SET session_id=$1,project_id=$2,instructed_by_user_id=$3 WHERE id=$4',[shared.id,project,owner,nextId])
  await admitAgent(nextAgent)
  const next=(await runs.getAgentRun(space,nextId))!
  const replay=async (prompt:string)=>withTransaction(db.pool,tx=>releaseScopedPrompt(tx,next,prompt,{config,lock:true}))
  const relay=await stageScopedPrompt(db.pool,space,root,'Relayed summary A')
  expect(await replay(relay)).toBe('Relayed summary A')
  const excludedId=randomUUID()
  await seedRun(db.pool,{space,owner,agent:randomUUID(),id:excludedId,version:randomUUID()})
  await db.pool.query('UPDATE runs SET session_id=$1,project_id=$2,instructed_by_user_id=$3 WHERE id=$4',[shared.id,project,owner,excludedId])
  const excluded=(await runs.getAgentRun(space,excludedId))!
  await admitAgent(excluded.agent_id)
  expect(await withTransaction(db.pool,tx=>releaseScopedPrompt(tx,excluded,staged,{config,lock:true}))).toBe(SCOPED_NOTE_WITHHELD)

  // Dispatch two read-only children of the same Note-bearing parent. Their
  // assigned tasks are saved as references, just as in Room delegation.
  expect(await recall(root,rootLaunch,'Evidence')).toContain(String(original.id))
  const parentReceipts = (await scopedNoteInputs(db.pool,parent,[root]))!.receipts.map(row=>row.receipt).sort()
  const task = '请核对 QuartzFalcon'
  const assigned = await stageScopedPrompt(db.pool,space,root,task)
  const related = await repo.createNote(person,{title:'QuartzFalcon',visibility:'space_shared',primary_project_id:project,
    plain_text:'Calibration details for the specialist'})
  const groups = new PgAgentGroupRepository(db.pool)
  async function child(agent: AgentRunRecord) {
    const id = randomUUID()
    await seedRun(db.pool,{id,space,owner,agent:agent.agent_id,version:agent.agent_version_id!,existingAgent:true})
    const delegation = await groups.createDelegation({
      space_id:space,group_id:group.id,parent_run_id:root,requesting_agent_id:rootAgent,
      target_agent_id:agent.agent_id,requested_by_user_id:owner,instruction:task,
    })
    await db.pool.query(`UPDATE runs SET status='running',trigger_origin='delegation',runtime_key='claude_code',
      session_id=$2,project_id=$3,instructed_by_user_id=$4,parent_run_id=$5::varchar,root_run_id=$5::varchar,run_group_id=$6,
      delegation_id=$7,permission_snapshot_json=(SELECT permission_snapshot_json FROM runs WHERE id=$5),
      required_sandbox_level='read_only', model_override_json=jsonb_build_object(
        'chat_turn',jsonb_build_object('assigned_task',$8::text)),prompt=$9,instruction=$8
      WHERE id=$1`,[id,shared.id,project,owner,root,group.id,delegation.id,assigned,`BackgroundKeyword\n\n${assigned}`])
    await db.pool.query(`INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,created_at,updated_at)
      VALUES ($1,$2,$3,1,'running',now(),now())`,[randomUUID(),space,id])
    return (await runs.getAgentRun(space,id))!
  }
  const first = await child(next)
  const second = await child((await runs.getAgentRun(space,roomRun))!)
  const denied = await child(excluded)
  const host = randomUUID()
  await seedServerHost(db.pool,{id:host})
  async function dispatch(run: AgentRunRecord) {
    const registry = new HostConnectionRegistry()
    const frames: Array<Record<string,unknown>> = []
    const stop = new AbortController()
    registry.registerConnection(host,{send(frame) { frames.push(frame) },close() {}})
    const execution = startRacing(executeRemoteHostCliAdapter({run,prompt:run.prompt,model:null,resume_session_id:null,
      invocation_delivery:invocationDelivery(run.prompt!),cancel_signal:stop.signal},
      host,null,{config,connectionRegistry:registry,bindings:{
        async resolve() { return null },async record() {},
        async profileScope() { return {agent_id:run.agent_id,container_kind:'conversation',container_id:shared.id} },
      }}))
    let nonce: string | undefined
    try {
      await vi.waitUntil(()=>frames.some(frame=>frame.type==='launch') || execution.settled(),{timeout:15_000})
      const launchFrame = frames.find(frame=>frame.type==='launch')
      if (!launchFrame) throw new Error(`Child did not launch: ${JSON.stringify(await execution.outcome)}`)
      nonce = String(launchFrame.launch_id)
      expect(launchFrame).toMatchObject({isolation:{sandbox_mode:'read_only'}})
      registry.receiveLaunched(host,run.id,nonce)
      const messages = () => frames.filter(frame=>frame.type==='stdin').map(frame=>JSON.parse(String(frame.value)))
      for (const [index,result] of [{protocolVersion:1},{sessionId:'child-session'}].entries()) {
        await vi.waitUntil(()=>messages().length>index || execution.settled(),{timeout:10_000})
        registry.receiveOutput(host,run.id,JSON.stringify({jsonrpc:'2.0',id:messages()[index].id,result})+'\n',nonce)
      }
      await vi.waitUntil(()=>messages().some(message=>message.method==='session/prompt') || execution.settled(),{timeout:10_000})
      const sent = messages().find(message=>message.method==='session/prompt')
      expect(sent).toBeDefined()
      registry.receiveOutput(host,run.id,JSON.stringify({jsonrpc:'2.0',id:sent.id,result:{stopReason:'end_turn'}})+'\n',nonce)
      return sent.params.prompt.map((block:{text:string})=>block.text).join('\n')
    } finally {
      if (nonce) registry.receiveComplete(host,run.id,{exit_code:0,timed_out:false,error:null},nonce)
      else stop.abort()
      await execution.outcome
    }
  }
  let parallel: ReturnType<typeof startRacing<string>> | undefined
  let sawWait = false
  try {
    const race = await interleaveLaunch(config,db.pool,/FROM sessions\s+WHERE.*FOR (?:SHARE|UPDATE)/,
      async pool => {
        parallel = startRacing(dispatch(second))
        // The second may wait at its very first Session lock. Observe that
        // wait and let the first commit without waiting for the second to pass it.
        await waitForLockWaiter(pool,{settled:parallel.settled})
        sawWait = !parallel.settled()
      },()=>dispatch(first))
    expect(race.fired).toBe(1)
    expect(sawWait).toBe(true)
    expect(race.failures).not.toContain('40P01')
    for (const prompt of [race.result,await parallel!.outcome]) {
      expect(prompt).toContain(task)
      expect(prompt).toContain('Calibration details for the specialist')
      expect(prompt).not.toContain(assigned)
    }
  } finally {
    await parallel?.done
  }
  for (const run of [first,second]) {
    const kept = (await scopedNoteInputs(db.pool,run,[run.id]))!.copied
    expect([...kept.keys()].sort()).toEqual(parentReceipts)
    expect([...kept.values()].some(row=>Object.hasOwn(row.sources.connections,source))).toBe(true)
    expect((await runs.getAgentRun(space,run.id))?.model_override_json).toMatchObject({chat_turn:{assigned_task:assigned}})
    expect((await db.pool.query(`SELECT 1 FROM run_events WHERE run_id=$1
      AND metadata_json->'automatic_note_recall'='true' AND metadata_json->'note_inputs'->'ids' ? $2`,[run.id,related.id])).rows).toHaveLength(1)
  }
  await repo.createNote(person,{title:'rainver context withheld BackgroundKeyword',visibility:'space_shared',primary_project_id:project,
    plain_text:'Unrelated decoy for a refused instruction'})
  const refused = await dispatch(denied)
  expect(refused).toContain(SCOPED_NOTE_WITHHELD)
  expect(refused).not.toContain(task)
  expect(refused).not.toContain('Related Note')
  expect((await db.pool.query(`SELECT 1 FROM run_events WHERE run_id=$1
    AND metadata_json ? 'automatic_note_recall'`,[denied.id])).rows).toHaveLength(0)

  await db.pool.query("UPDATE room_agent_members SET status='removed' WHERE room_id=$1 AND agent_id=$2",[room,nextAgent])
  expect(await replay(relay)).toBe(SCOPED_NOTE_WITHHELD)
  await db.pool.query("UPDATE room_agent_members SET status='active' WHERE room_id=$1 AND agent_id=$2",[room,nextAgent])
  const rootToken=await new PgRunToolIdentityRepository(db.pool).issue(parent,60000,null,rootLaunch)
  const rootRead=(note_id:unknown)=>runTool(config,root,rootToken,'conversation.notes.read',{read:'notes.get',note_id})
  expect((await rootRead(projectNote.id)).body).toContain('Shared edit')
  const writeB=(version:number,before:string,after:string)=>runTool(config,root,rootToken,'knowledge.note.update',{
    note_id:projectNote.id,changes:{expect_version:version,paragraph:{block_id:'summary',before,after}},
  })
  const written=await writeB(2,'Shared edit','Derived B')
  expect((await repo.getNote(person,String(projectNote.id)))?.version,written.body).toBe(3)
  expect((await db.pool.query(`SELECT evidence_json->'source_connection_ids' AS pins FROM provenance_links
    WHERE target_id=$1 AND source_type='source_item' AND source_id=$2`,[projectNote.id,sourceItemId])).rows)
    .toEqual([{pins:[source]}])
  expect((await rootRead(projectNote.id)).body).toContain('Derived B')
  await setSourceConnectionPolicy(db.pool,source,{spaceId:space,ownerUserId:owner,readers:[member],egress:'internal_only'})
  expect(JSON.stringify((await take()).modelResult)).not.toContain('Derived summary A')
  expect(await replay(staged)).toBe(SCOPED_NOTE_WITHHELD)
  expect(await replay(relay)).toBe(SCOPED_NOTE_WITHHELD)
  expect(await scopedNoteRelease(db.pool,next,[next.id],{config,lock:false})).toBeNull()
  expect((await writeB(3,'Derived B','Unauthorized B')).statusCode).toBeGreaterThanOrEqual(400)
  expect((await repo.getNote(person,String(projectNote.id)))?.version).toBe(3)
  const fallback=await repo.createNote(person,{title:'Alternate',visibility:'space_shared',primary_project_id:project,
    plain_text:'Evidence that the audience may read'})
  expect(await recall(root,rootLaunch,'Evidence')).toContain(String(fallback.id))
  await updateSpaceRetrievalSettings(db.pool,space,{external_egress_enabled:false})
  expect(await recall(roomRun,roomLaunch,'Project example')).toBeNull()
  expect((await readRoom(projectNote.id)).body).not.toContain('Project example')
})
