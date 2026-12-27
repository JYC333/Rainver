import { endProjectDataConsents } from "../src/composition/projectConsentRevocation.js";
import { ResumeCheckBusy } from "../src/modules/runs/resumeCheck.js";
import { prepareHostConversationDispatch } from "../src/modules/agentGroups/service.js"
import { seedRelevantCorpusItem } from "./support/researchSeeds.js"
import { recallNote } from "../src/modules/agents/noteRecall.js"
import { runTool } from "./support/runTool.js"
import { PgRunToolIdentityRepository } from "../src/modules/runs/runToolIdentityRepository.js"
import { buildRunToolGrants } from "../src/modules/systemActions/runToolGrants.js"
import { holdsScopedNotes, recordScopedNotes } from '../src/modules/agents/scopedNoteContext.js'
import { handleAgentRun } from '../src/modules/runs/agentRunHandler.js'
import { buildRunOrchestration } from '../src/modules/runs/orchestrationFactory.js'
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SystemActionId } from "@rainver/protocol";
import { loadRuntimeConfig as loadConfig, runtimeConfig } from "./support/runtimeConfig.js";
import {
  adoptLaunchContext, launchBindGuard, lockPersonalAssistant, personalHistoryWithheld, personalResumeStale, recordModelContextSources, retireStaleModelContext,
} from "../src/modules/agents/personalModelSources.js";
import { PgHostThreadRepository } from "../src/modules/hosts/threadRepository.js";
import { updateSpaceRetrievalSettings } from "../src/modules/retrieval/settings.js";
import { RunExecutionControl } from "../src/modules/runs/executionControl.js";
import { LocalCliProcessRegistry } from "../src/modules/runs/localCliExecution.js";
import { launchResumeRefusal } from "../src/modules/runs/launchResumeRefusal.js";
import { BIND_JUDGEMENTS, PgRunRepository } from "../src/modules/runs/repository.js";
import { MODEL_ROUTE_UNSETTLED } from "../src/modules/runs/retryPolicy.js";
import { withRunToolRequest } from "../src/modules/runs/runToolRequest.js";
import { registerConversationHistoryExecutors } from "../src/modules/sessions/conversationHistorySystemActionExecutors.js";
import { PgSessionRepository } from "../src/modules/sessions/repository.js";
import type { SystemActionExecutor } from "../src/modules/systemActions/gateway.js";
import { seedAgentWithVersion, seedRun, seedServerHost, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { pinReaderAuthority, serializeReaderAuthority } from "../src/modules/access/readerAuthority.js";
import { emptySourceDependencies, launchDestinationFor, parseSourceDependencies, pinSourceDependencies, serializeSourceDependencies, type SourceDependencies } from "../src/modules/agents/personalSourceRelease.js";
import { directContentRootGrants } from "../src/modules/agents/directContentRoots.js";
import { RelationsRepository } from "../src/modules/relations/repository.js";
import { RelationsService } from "../src/modules/relations/service.js";
import { AcademicRepository } from "../src/modules/academic/repository.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { loadConversationContinuityThroughMessage } from "../src/modules/runtimeContext/conversationContinuity.js";
import { seedSourceConnection, setSourceConnectionPolicy } from "./support/sourceConnectionSeed.js";
import { PgProjectRepository } from "../src/modules/projects/repository.js";
import { PgRoomRepository } from "../src/modules/rooms/repository.js";
import { dbPool, withQueryableTransaction } from "../src/modules/routeUtils/common.js";
import { interleaveLaunch } from "./support/launchInterleave.js";
import { RoomService } from "../src/modules/rooms/service.js";
import { RoomRosterService } from "../src/modules/rooms/rosterService.js";
import { waitForBlockedBy, waitForLockWaiter } from "./support/lockWait.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { executeRemoteHostCliAdapter, type RemoteBindingPort } from "../src/modules/runs/remoteHostCliAdapter.js";
import { HostConnectionRegistry, type HostFrameSink } from "../src/modules/hosts/connectionRegistry.js";
import { ProviderProxyLeaseRegistry, setProviderProxyBaseUrlForProcess } from "../src/modules/providers/proxy/lease.js";
import { __setProvidersDbPortForTests } from "../src/modules/providers/dbReader.js";
import { runtimeProfileKey } from "../src/modules/runs/remoteProviderBinding.js";
import type { AgentRunRecord } from "../src/modules/runs/repository.js";
import { vi } from "vitest";
import type { OperationActor } from "@rainver/protocol";
import { operationRuntime } from "../src/modules/systemActions/operations/runtime.js";

// The personal Assistant's launch and history transactions on real PostgreSQL
// (ADR 0013 decision 18, ADR 0036 §14): what a bound launch records about its
// model context, and how the bind, a turn's queueing, a revocation, a stop and
// a history read are ordered. Every interleaving is forced with a held lock and
// observed through `pg_stat_activity`, never with a sleep.
const db = useTestDatabase(import.meta.filename);
const PERSONAL = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const TEAM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const OWNER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const AGENT = "55555555-5555-4555-8555-555555555555";
const VERSION = "66666666-6666-4666-8666-666666666666";
const HOST = "33333333-3333-4333-8333-333333333333";
const DISCLOSED = [{ space_id: TEAM, notifies_members: false }];
/** The Projects and Rooms read in the Team when its rows were released (here none, so only the Space gates them), pinned per test. */
let TEAM_AUTHORITY: Record<string, unknown> = {};
/** The CLI directory the launches run in; the thread's session was started by a launch recorded in it. */
const PROFILE = "claude_code/managed";

let session = "";
let thread = "";

type Run = {
  id: string; space_id: string; session_id: string; instructed_by_user_id: string; model_override_json: unknown;
  agent_id: string; runtime_key: string; model_provider_id: string | null; runtime_profile_snapshot_json: unknown;
};
/** Rows released with no Source content, recorded per Space as a release records them. */
const NO_SOURCES = (...spaces: string[]) => ({
  personal_model_context_source_dependencies: Object.fromEntries(spaces.map(space => [space, serializeSourceDependencies(emptySourceDependencies())])),
});

const meta = async () => (await db.pool.query<{ m: Record<string, any> }>("SELECT metadata_json AS m FROM sessions WHERE id=$1", [session])).rows[0]!.m;
const setMeta = (value: Record<string, unknown>) =>
  db.pool.query("UPDATE sessions SET metadata_json=$2::jsonb WHERE id=$1", [session, JSON.stringify({ wechat_personal: true, ...value })]);
const setVendorSession = (vendor: string | null) =>
  db.pool.query("UPDATE host_threads SET vendor_session_id=$2, dispatch_lock_id=NULL WHERE id=$1", [thread, vendor]);

/** A personal Assistant Run of the Session, running on its open attempt and not bound yet, whose turn disclosed the Team. */
async function personalRun(): Promise<Run> {
  const id = randomUUID();
  await seedRun(db.pool, { id, space: PERSONAL, owner: OWNER, agent: AGENT, version: VERSION, existingAgent: true });
  await db.pool.query(`UPDATE runs SET session_id=$2, host_task_thread_id=$3, instructed_by_user_id=$4, status='running',
      model_override_json='{"wechat_personal_reply":true}'::jsonb WHERE id=$1`, [id, session, thread, OWNER]);
  await db.pool.query(`INSERT INTO run_attempts (id, space_id, run_id, attempt_number, status, created_at, updated_at)
      VALUES ($1,$2,$3,1,'running',now(),now())`, [randomUUID(), PERSONAL, id]);
  const message = await new PgSessionRepository(db.pool).addWechatPersonalMessage(PERSONAL, OWNER, session, "turn");
  await db.pool.query("UPDATE messages SET run_id=$2, metadata_json=COALESCE(metadata_json,'{}'::jsonb) || jsonb_build_object('personal_model_sources',$3::jsonb) WHERE id=$1",
    [message!.id, id, JSON.stringify(DISCLOSED)]);
  const { runtime_key, model_provider_id, runtime_profile_snapshot_json } = (await db.pool.query<Pick<Run, "runtime_key" | "model_provider_id" | "runtime_profile_snapshot_json">>(
    "SELECT runtime_key, model_provider_id, runtime_profile_snapshot_json FROM runs WHERE id=$1", [id])).rows[0]!;
  return {
    id, space_id: PERSONAL, session_id: session, instructed_by_user_id: OWNER, model_override_json: { wechat_personal_reply: true },
    agent_id: AGENT, runtime_key, model_provider_id, runtime_profile_snapshot_json,
  };
}

/**
 * The launch's bind as the Host adapter runs it (`launchBindGuard`), its resume judged by the production rule
 * (`launchResumeRefusal`: the personal sources, then `networkedResumeVerdict`) for vendor session `session`;
 * `gate` holds it after its judgement, `stopped` is read as the in-process stop.
 */
function bind(run: Run, options: { resume?: boolean; session?: string; stopped?: () => boolean; gate?: Promise<void>; judged?: () => void } = {}) {
  const launchId = randomUUID();
  const guard = launchBindGuard(run, {
    threadId: thread, stopped: options.stopped ?? (() => false),
    refusal: options.resume === false ? undefined : async (tx, continued) => {
      const refusal = await launchResumeRefusal(tx, {
        run, threadId: thread, sessionId: options.session ?? "vendor-1", sensitive: false, profileKey: PROFILE, continued,
      }, true);
      options.judged?.();
      await options.gate;
      return refusal;
    },
  });
  return new PgRunRepository(db.pool).bindAttemptLaunchAfterResumeCheck({ space_id: PERSONAL, run_id: run.id, launch_id: launchId }, guard)
    .then(result => ({ ...result, launchId }));
}

const launchOf = async (run: Run) =>
  (await db.pool.query<{ launch_id: string | null }>("SELECT launch_id FROM run_attempts WHERE run_id=$1", [run.id])).rows[0]!.launch_id;

it("refuses private Note writes with same-turn or resumed Team context without a Note receipt",async()=>{
  await db.pool.query("UPDATE spaces SET created_by_user_id=$1 WHERE id=$2",[OWNER,PERSONAL])
  await db.pool.query("UPDATE agents SET agent_kind='system_assistant' WHERE id=$1",[AGENT])
  const tools: SystemActionId[]=["knowledge.note.create"]
  const grants=await buildRunToolGrants(tools,{allowed_tools:tools})
  const config=loadConfig({SERVER_DATABASE_URL:db.connectionUri})
  async function writer() {
    const run=await personalRun()
    const launch=randomUUID()
    await db.pool.query("UPDATE runs SET visibility='private',permission_snapshot_json=$2 WHERE id=$1",
      [run.id,JSON.stringify({scenario_tool_allowance:tools,tool_grants:grants})])
    await db.pool.query("UPDATE run_attempts SET launch_id=$2 WHERE run_id=$1",[run.id,launch])
    const token=await new PgRunToolIdentityRepository(db.pool).issue(run,60000,null,launch)
    return {run,create:(title:string)=>runTool(config,run.id,token,"knowledge.note.create",{title,plain_text:"Test"})}
  }
  const first=await writer()
  const allowed=await first.create("Clean")
  expect(allowed.body).not.toContain('"ok":false')
  await recordModelContextSources(db.pool,{sessionId:session,runId:first.run.id},[TEAM])
  await first.create("Team copy")
  const next=await writer()
  await adoptLaunchContext(db.pool,next.run,{launchId:randomUUID(),resumed:true,retainedSession:true})
  await next.create("Resumed copy")
  expect((await db.pool.query("SELECT title FROM space_objects WHERE object_type='note'")).rows).toEqual([{title:"Clean"}])
})

it("keeps the original Source on a private Note derived from automatic recall",async()=>{
  await db.pool.query("UPDATE spaces SET created_by_user_id=$1 WHERE id=$2",[OWNER,PERSONAL])
  await db.pool.query("UPDATE agents SET agent_kind='system_assistant' WHERE id=$1",[AGENT])
  const project=(await db.pool.query("SELECT id FROM projects WHERE space_id=$1",[PERSONAL])).rows[0].id
  const source=await seedSourceConnection(db.pool,{spaceId:PERSONAL,ownerUserId:OWNER})
  const {sourceItemId}=await seedRelevantCorpusItem(db.pool,{space:PERSONAL,owner:OWNER,project})
  await db.pool.query("UPDATE source_items SET connection_id=$1 WHERE id=$2",[source,sourceItemId])
  const original=await new PgKnowledgeRepository(db.pool).createNote({spaceId:PERSONAL,userId:OWNER},
    {title:"Botanical",visibility:"private",plain_text:"Harvest dates"})
  await db.pool.query(`INSERT INTO provenance_links(id,space_id,target_type,target_id,source_type,source_id,created_at)
    VALUES($1,$2,'note',$3,'source_item',$4,now())`,[randomUUID(),PERSONAL,original.id,sourceItemId])
  const tools: SystemActionId[]=["personal.account.read","knowledge.note.create"]
  const grants=await buildRunToolGrants(tools,{allowed_tools:tools})
  const config=loadConfig({SERVER_DATABASE_URL:db.connectionUri})
  const run=await personalRun(), launch=randomUUID()
  await db.pool.query(`UPDATE runs SET visibility='private',permission_snapshot_json=$2,
    model_override_json=model_override_json || '{"chat_turn":{"assigned_task":"Botanical"}}' WHERE id=$1`,
    [run.id,JSON.stringify({scenario_tool_allowance:tools,tool_grants:grants})])
  await db.pool.query("UPDATE run_attempts SET launch_id=$2 WHERE run_id=$1",[run.id,launch])
  const row=(await new PgRunRepository(db.pool).getAgentRun(PERSONAL,run.id))!
  const recall=()=>withQueryableTransaction(db.pool,tx=>recallNote(tx,row,config,{launchId:launch,providerId:null},()=>true))
  expect(await recall()).toContain("Harvest dates")
  const token=await new PgRunToolIdentityRepository(db.pool).issue(run,60000,null,launch)
  const written=await runTool(config,run.id,token,"knowledge.note.create",{title:"Seasons",plain_text:"Seasonal dates"})
  const links=await db.pool.query(`SELECT p.source_id,p.evidence_json->'source_connection_ids' AS pins FROM provenance_links p
    JOIN space_objects o ON o.id=p.target_id WHERE o.title='Seasons' AND p.source_type='source_item'`)
  expect(links.rows,written.body).toEqual([{source_id:sourceItemId,pins:[source]}])
  await setSourceConnectionPolicy(db.pool,source,{spaceId:PERSONAL,ownerUserId:OWNER,egress:"internal_only"})
  expect(await recall()).toBeNull()
})

it("delivers only verified excerpts within the recall budget, records their exact ranges, and keeps the prompt limit",async()=>{
  await db.pool.query("UPDATE spaces SET created_by_user_id=$1 WHERE id=$2",[OWNER,PERSONAL])
  await db.pool.query("UPDATE agents SET agent_kind='system_assistant' WHERE id=$1",[AGENT])
  const body="QuillMarsh rollout keeps manual review because refunds need a human check.\n\n"
    +"Routine log line without the topic. ".repeat(40)+"\n\nQuillMarsh review applies only to orders above five hundred euros."
  const note=await new PgKnowledgeRepository(db.pool).createNote({spaceId:PERSONAL,userId:OWNER},
    {title:"Payments",visibility:"private",plain_text:body})
  const tools: SystemActionId[]=["personal.account.read"]
  const grants=await buildRunToolGrants(tools,{allowed_tools:tools})
  const config=loadConfig({SERVER_DATABASE_URL:db.connectionUri})
  const run=await personalRun(), launch=randomUUID()
  await db.pool.query(`UPDATE runs SET visibility='private',permission_snapshot_json=$2,
    model_override_json=model_override_json || '{"chat_turn":{"assigned_task":"QuillMarsh"}}' WHERE id=$1`,
    [run.id,JSON.stringify({scenario_tool_allowance:tools,tool_grants:grants})])
  await db.pool.query("UPDATE run_attempts SET launch_id=$2 WHERE run_id=$1",[run.id,launch])
  const row=(await new PgRunRepository(db.pool).getAgentRun(PERSONAL,run.id))!
  const recall=async (fits:(text:string)=>boolean)=>{
    let trace: Parameters<NonNullable<Parameters<typeof recallNote>[6]>>[0] | undefined
    const text=await withQueryableTransaction(db.pool,tx=>recallNote(tx,row,config,{launchId:launch,providerId:null},fits,undefined,t=>{ trace=t }))
    return {text,trace:trace!}
  }
  const receipts=async ()=>(await db.pool.query<{m:Record<string,any>}>(`SELECT metadata_json AS m FROM run_events
    WHERE run_id=$1 AND metadata_json->'automatic_note_recall'='true'::jsonb ORDER BY event_index`,[run.id])).rows.map(r=>r.m)

  // Both statements arrive, each excerpt cut from the Note at its own offset and holding the topic by itself.
  const both=await recall(()=>true)
  const delivered=JSON.parse(both.text!)
  expect(delivered).toMatchObject({note_id:String(note.id),version:String(note.version)})
  expect(delivered.text).toBeUndefined()
  expect(delivered.excerpts).toHaveLength(2)
  const ranges=delivered.excerpts.map((part:{text_offset:number;text_end:number;text:string})=>{
    expect(part.text).toBe(body.slice(part.text_offset,part.text_end))
    expect(part.text).toContain("QuillMarsh")
    return {text_offset:part.text_offset,text_end:part.text_end}
  })
  expect(delivered.excerpts[0].text).toContain("refunds need a human check")
  expect(delivered.excerpts[1].text).toContain("above five hundred euros")
  const chars=ranges.reduce((n:number,r:{text_offset:number;text_end:number})=>n+r.text_end-r.text_offset,0)
  expect(chars).toBeLessThanOrEqual(800)
  expect(both.text!.length).toBeLessThanOrEqual(2400)
  expect(both.trace.selected_note).toMatchObject({excerpts:ranges,extracted_text_chars:chars,text_offset:ranges[0].text_offset,
    text_end:ranges[1].text_end,truncated:true})
  // The receipt names the one gated read spanning them and the exact ranges given to the model.
  const [first]=await receipts()
  expect(first!.note_recall_ranges).toEqual(ranges)
  expect(first!.account_read.query).toMatchObject({text_offset:String(ranges[0].text_offset),
    text_limit:String(ranges[1].text_end-ranges[0].text_offset),text_version:String(note.version)})

  // A prompt that cannot take every excerpt receives the primary one alone, in the original shape.
  const primary=await recall(text=>!text.includes('"excerpts"'))
  const single=JSON.parse(primary.text!)
  expect(single.excerpts).toBeUndefined()
  expect(single.text).toBe(body.slice(single.text_offset,single.text_offset+single.text.length))
  expect(single.text).toContain("refunds need a human check")
  expect(single.text.length).toBeLessThanOrEqual(800)
  expect(primary.trace.selected_note?.excerpts).toEqual([{text_offset:single.text_offset,text_end:single.text_offset+single.text.length}])
  expect((await receipts())[1]!.note_recall_ranges).toEqual(primary.trace.selected_note?.excerpts)

  // Nothing fits: no passage, no receipt, and the reason is the prompt limit.
  const none=await recall(()=>false)
  expect(none.text).toBeNull()
  expect(none.trace).toMatchObject({status:"all_candidates_omitted",selected_note:null})
  expect(none.trace.candidates[0]).toMatchObject({note_id:String(note.id),reason:"prompt_char_limit_exceeded",
    text_offset:single.text_offset,text_end:single.text_offset+single.text.length,extracted_text_chars:single.text.length,
    serialized_chars:primary.text!.length})
  expect(await receipts()).toHaveLength(2)
})

it("keeps the primary excerpt of a multi-block Note whose gated read would end early, and gives its blocks first",async()=>{
  await db.pool.query("UPDATE spaces SET created_by_user_id=$1 WHERE id=$2",[OWNER,PERSONAL])
  await db.pool.query("UPDATE agents SET agent_kind='system_assistant' WHERE id=$1",[AGENT])
  const tools: SystemActionId[]=["personal.account.read"]
  const grants=await buildRunToolGrants(tools,{allowed_tools:tools})
  const config=loadConfig({SERVER_DATABASE_URL:db.connectionUri})
  const run=await personalRun(), launch=randomUUID()
  await db.pool.query(`UPDATE runs SET visibility='private',permission_snapshot_json=$2 WHERE id=$1`,
    [run.id,JSON.stringify({scenario_tool_allowance:tools,tool_grants:grants})])
  await db.pool.query("UPDATE run_attempts SET launch_id=$2 WHERE run_id=$1",[run.id,launch])
  const row=(await new PgRunRepository(db.pool).getAgentRun(PERSONAL,run.id))!
  const repo=new PgKnowledgeRepository(db.pool)
  /** A Note of one paragraph block per line, each with its own UUID block id. */
  const blockNote=async (title:string,lines:string[])=>{
    const ids=lines.map(()=>randomUUID())
    const note=await repo.createNote({spaceId:PERSONAL,userId:OWNER},{title,visibility:"private",content_json:{type:"doc",
      content:lines.map((text,i)=>({type:"paragraph",attrs:{blockId:ids[i]},content:[{type:"text",text}]}))}})
    const body=(await repo.getNote({spaceId:PERSONAL,userId:OWNER},String(note.id),{logRead:false}))!
    return {note,ids,text:String(body.plain_text||lines.join("\n\n"))}
  }
  const recall=async (terms:string[])=>{
    let trace: Parameters<NonNullable<Parameters<typeof recallNote>[6]>>[0] | undefined
    const text=await withQueryableTransaction(db.pool,tx=>recallNote(tx,row,config,{launchId:launch,providerId:null},()=>true,terms,t=>{ trace=t }))
    return {text,trace:trace!}
  }
  const filler=(n:number)=>Array.from({length:n},(_,i)=>`Routine log entry ${i}.`)

  // A secondary hit opens the Note; more than 64 block spans lie before the primary, so a read spanning both would
  // be ended by the gate before the primary. The primary alone is read and delivered, never the secondary in its place.
  const cut=await blockNote("Ferries",["LanternQuay ferrytimes posted on the board.",...filler(70),
    "LanternQuay ferrytimes and dockpass rules confirmed for winter.",...filler(5)])
  const primaryAt=cut.text.indexOf("LanternQuay ferrytimes and dockpass")
  const first=await recall(["lanternquay","ferrytimes","dockpass"])
  expect(first.trace.status,JSON.stringify(first.trace)).toBe("selected")
  const single=JSON.parse(first.text!)
  expect(single.excerpts).toBeUndefined()
  expect(single.text).toContain("dockpass rules confirmed for winter")
  expect(single.text).toBe(cut.text.slice(single.text_offset,single.text_offset+single.text.length))
  expect(single.text_offset).toBeGreaterThan(0)
  // Its blocks are the Note's own UUID blocks inside the delivered range.
  expect(single.blocks.length).toBeGreaterThan(0)
  for (const block of single.blocks as Array<{block_id:string;text_offset:number;text_end:number}>) {
    expect(cut.ids).toContain(block.block_id)
    expect(block.text_offset<single.text_offset+single.text.length && block.text_end>single.text_offset).toBe(true)
  }
  expect(first.trace.selected_note?.excerpts).toEqual([{text_offset:single.text_offset,text_end:single.text_offset+single.text.length}])
  expect(first.trace.selected_note!.text_offset).toBeLessThanOrEqual(primaryAt)
  const receipt=(await db.pool.query<{m:Record<string,any>}>(`SELECT metadata_json AS m FROM run_events
    WHERE run_id=$1 AND metadata_json->'automatic_note_recall'='true'::jsonb ORDER BY event_index`,[run.id])).rows.at(-1)!.m
  expect(receipt.account_read.query).toMatchObject({text_offset:String(single.text_offset),text_version:String(cut.note.version)})
  expect(receipt.note_recall_ranges).toEqual(first.trace.selected_note?.excerpts)

  // Both excerpts fit one read; the secondary spans more than the eight-block allowance (its steps follow it, each
  // opening with "Then"), yet the primary keeps its blocks.
  const steps=Array.from({length:10},(_,i)=>`Then check mooring ${i}.`)
  const shared=await blockNote("Berths",["HarrowGate tidelist posted on the board.",...steps,...filler(30),
    "HarrowGate tidelist and berthcode rules confirmed for winter.",...filler(5)])
  const both=await recall(["harrowgate","tidelist","berthcode"])
  const delivered=JSON.parse(both.text!)
  expect(delivered.excerpts).toHaveLength(2)
  const [secondary,primary]=delivered.excerpts as Array<{text:string;blocks:Array<{block_id:string}>}>
  expect(primary!.text).toContain("berthcode rules")
  expect(secondary!.text).toContain("Then check mooring 9.")
  expect(secondary!.text).not.toContain("Routine log entry")
  expect(primary!.blocks.length).toBeGreaterThan(0)
  for (const block of [...secondary!.blocks,...primary!.blocks]) expect(shared.ids).toContain(block.block_id)
  expect(secondary!.blocks.length+primary!.blocks.length).toBeLessThanOrEqual(8)
  expect(both.trace.selected_note).toMatchObject({blocks_included:8,blocks_truncated:true})
})

it("retires only the exposed thread, including a parked return",async()=>{
  const a = await personalRun()
  const guest = randomUUID()
  await seedAgentWithVersion(db.pool,{agent:guest,version:randomUUID(),space:PERSONAL,owner:OWNER,now:new Date().toISOString()})
  const b = await new PgHostThreadRepository(db.pool).getOrCreateForConversationAgent({
    executionHostId:HOST,workspaceMode:"managed",spaceId:PERSONAL,sessionId:session,agentId:guest,
    runtimeKey:"claude_code",runtimeInstallation:"managed:1.0.0",createdByUserId:OWNER})
  await db.pool.query(`UPDATE runs SET status='queued',model_override_json='{"host_thread":{"runtime_session_id":"parked","fresh":false}}' WHERE id=$1`,[a.id])
  await recordScopedNotes(db.pool,session,PERSONAL,a.id)
  expect(await holdsScopedNotes(db.pool,PERSONAL,thread,"parked")).toBe(true)
  expect(await holdsScopedNotes(db.pool,PERSONAL,b.id,"parked")).toBe(false)
  await db.pool.query("UPDATE host_threads SET vendor_session_id='guest',last_session_id=$2 WHERE id=$1",[b.id,session])
  const admit=(agentId:string)=>prepareHostConversationDispatch({db:db.pool,sessionId:session,
    spaceId:PERSONAL,projectId:null,userId:OWNER,agentId,
    backend:{execution_host_id:HOST,workspace_mode:"managed",workspace_location_id:null,
      runtime_key:"claude_code",runtime_installation:"managed:1.0.0"} as never,
    container:{kind:"conversation",conversation_id:session,direct:true,privateChat:true}})
  expect(await admit(guest)).toMatchObject({host_resume_attempted:true,host_prompt_fresh:false})
  const config=loadConfig({SERVER_DATABASE_URL:db.connectionUri})
  const {repository,orchestration,materializer}=buildRunOrchestration(config)
  const stop=new Error("stop at execution boundary")
  const execute=vi.spyOn(orchestration,"executeRun").mockRejectedValueOnce(stop)
  await expect(handleAgentRun({job_id:randomUUID(),space_id:PERSONAL,user_id:OWNER,job_type:"agent_run",
    attempts:1,max_attempts:2,worker_id:"return",payload:{run_id:a.id,adapter_config:{remote_resume_session_id:"parked"}}},
    orchestration,materializer,repository,config)).rejects.toBe(stop)
  expect(execute.mock.calls[0]?.[0].adapter_config).toMatchObject({remote_resume_session_id:null})
  const row = await new PgRunRepository(db.pool).getRun(PERSONAL,a.id)
  expect(row?.model_override_json).toMatchObject({host_thread:{runtime_session_id:null,fresh:true}})
  expect((await new PgHostThreadRepository(db.pool).getById(thread))?.vendor_session_id).toBe("vendor-1")
  expect((await personalHistoryWithheld(db.pool,{spaceId:PERSONAL,sessionId:session}))?.runs.has(a.id)).toBe(true)
  const origin=(await db.pool.query(`SELECT a.run_id FROM run_attempts a JOIN host_threads h ON h.vendor_session_launch_id=a.launch_id
    WHERE h.id=$1`,[thread])).rows[0].run_id
  await recordScopedNotes(db.pool,session,PERSONAL,origin)
  expect(await admit(AGENT)).toMatchObject({host_prompt_fresh:true,host_resume_attempted:false})
  expect((await new PgHostThreadRepository(db.pool).getById(b.id))?.vendor_session_id).toBe("guest")
})

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["run_events", "run_attempts", "runs", "messages", "host_threads", "sessions", "agents", "agent_versions", "rooms", "projects", "hosts", "machines", "space_memberships", "users", "spaces"], { cascade: true });
  const { now } = await seedSpaceOwnerProject(db.pool, { space: PERSONAL, owner: OWNER, project: randomUUID(), spaceType: "personal" });
  await db.pool.query("INSERT INTO spaces (id,name,type,egress_notifications_enabled,created_at,updated_at) VALUES ($1,'Team','team',false,now(),now())", [TEAM]);
  await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at)
    VALUES ($1,$2,$3,'owner','active',now(),now())`, [randomUUID(), TEAM, OWNER]);
  for (const space of [PERSONAL, TEAM]) await updateSpaceRetrievalSettings(db.pool, space, { external_egress_enabled: true });
  await seedServerHost(db.pool, { id: HOST, now });
  await seedAgentWithVersion(db.pool, { agent: AGENT, version: VERSION, space: PERSONAL, owner: OWNER, now });
  session = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,title,status,metadata_json,created_at,updated_at)
    VALUES ($1,$2,$3,'Assistant','active','{"wechat_personal":true}'::jsonb,now(),now())`, [session, PERSONAL, OWNER]);
  thread = (await new PgHostThreadRepository(db.pool).getOrCreateForConversationAgent({
    executionHostId: HOST, workspaceMode: "managed", spaceId: PERSONAL, sessionId: session, agentId: AGENT,
    runtimeKey: "claude_code", runtimeInstallation: "managed:1.0.0", createdByUserId: OWNER,
  })).id;
  // The thread's session was started by an earlier launch recorded in this directory, so a resume of it is proven.
  const origin = randomUUID();
  const originLaunch = randomUUID();
  await seedRun(db.pool, { id: origin, space: PERSONAL, owner: OWNER, agent: AGENT, version: VERSION, existingAgent: true });
  await db.pool.query("UPDATE runs SET session_id=$2, host_task_thread_id=$3, status='succeeded' WHERE id=$1", [origin, session, thread]);
  await db.pool.query(`INSERT INTO run_attempts (id, space_id, run_id, attempt_number, status, launch_id, launch_isolation_json, created_at, updated_at)
      VALUES ($1,$2,$3,1,'succeeded',$4,$5::jsonb,now(),now())`,
    [randomUUID(), PERSONAL, origin, originLaunch, JSON.stringify({ launch_id: originLaunch, host_id: HOST, host_kind: "server", profile_key: PROFILE })]);
  await db.pool.query("UPDATE host_threads SET vendor_session_launch_id=$2 WHERE id=$1", [thread, originLaunch]);
  await setVendorSession("vendor-1");
  TEAM_AUTHORITY = {
    personal_model_context_authority: { [TEAM]: serializeReaderAuthority(await pinReaderAuthority(db.pool, TEAM, OWNER)) },
    ...NO_SOURCES(PERSONAL, TEAM),
  };
});

// The Provider port and proxy base URL are process state: never left to the next file.
afterEach(() => {
  __setProvidersDbPortForTests(null);
  setProviderProxyBaseUrlForProcess(null);
});

describe("a personal Assistant launch records its model context only once bound (real PostgreSQL)", () => {
  it("leaves a blocked resume unbound and preserves its context for retry", async ctx => {
    if (!db.available) return ctx.skip();
    const run = await personalRun();
    const before = await meta();
    const holder = await db.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM host_threads WHERE id=$1 FOR UPDATE", [thread]);
      await expect(bind(run)).rejects.toBeInstanceOf(ResumeCheckBusy);
      expect(await launchOf(run)).toBeNull();
      expect(await meta()).toEqual(before);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    expect(await bind(run)).toMatchObject({ bound: true, refusal: null });
  });

  it("attributes a resumed session's retained sources to the bound launch; a cancellation committed first, or a stop seen in the bind, binds and records nothing", async (ctx) => {
    if (!db.available) return ctx.skip();
    await setMeta({ personal_web_retrieval: true, personal_model_context_version: 3, personal_model_context_sources: [PERSONAL, TEAM], personal_model_context_runs: {}, ...TEAM_AUTHORITY });
    // The preflight judges on the pool and writes nothing.
    const before = await meta();
    const cancelled = await personalRun();
    expect(await personalResumeStale(db.pool, cancelled, { lock: false })).toBe(false);
    expect(await meta()).toEqual(before);
    // Cancelled before its bind — on the attempt, on its request time alone, or on the Run alone: nothing is bound.
    await db.pool.query("UPDATE run_attempts SET status='cancelling', cancel_requested_at=now() WHERE run_id=$1", [cancelled.id]);
    expect(await bind(cancelled)).toMatchObject({ bound: false, refusal: null });
    const requested = await personalRun();
    await db.pool.query("UPDATE run_attempts SET cancel_requested_at=now() WHERE run_id=$1", [requested.id]);
    expect(await bind(requested)).toMatchObject({ bound: false, refusal: null });
    const runCancelling = await personalRun();
    await db.pool.query("UPDATE runs SET status='cancelling' WHERE id=$1", [runCancelling.id]);
    expect(await bind(runCancelling)).toMatchObject({ bound: false, refusal: null });
    // Stopped in-process before the bind: nothing is bound or recorded.
    const stopped = await personalRun();
    expect(await bind(stopped, { stopped: () => true })).toMatchObject({ bound: false, refusal: null });
    for (const run of [cancelled, requested, runCancelling, stopped]) expect(await launchOf(run)).toBeNull();
    expect(await meta()).toEqual(before);
    // Bound and still to leave: the resumed session's sources are the Run's.
    const resumed = await personalRun();
    const result = await bind(resumed);
    expect(result).toMatchObject({ bound: true, refusal: null });
    expect(await launchOf(resumed)).toBe(result.launchId);
    expect((await meta()).personal_model_context_runs).toEqual({ [resumed.id]: [PERSONAL, TEAM].sort() });
  });

  it("rolls back a bind stopped in-process inside its transaction; the stop then waits for no Host launch", async (ctx) => {
    if (!db.available) return ctx.skip();
    await setMeta({ personal_web_retrieval: true, personal_model_context_version: 3, personal_model_context_sources: [TEAM], personal_model_context_runs: {}, ...TEAM_AUTHORITY });
    const before = await meta();
    let stopAsked = false;
    const hostStops: string[] = [];
    const unconfirmed = { confirmed_exit: false, force_kill_escalated: true, released: false };
    // A Host that never answers: a stop that waited on it would stay unconfirmed.
    const hosts = { isOnline: () => true, stopAttempt: async (_host: string, _run: string, launch: string) => { hostStops.push(launch); return unconfirmed; } };
    const control = new RunExecutionControl(new PgRunRepository(db.pool), async () => HOST, undefined, hosts as never);
    const runRecord = async (run: Run) => (await new PgRunRepository(db.pool).getRun(PERSONAL, run.id))!;

    // Stopped while the bind waits for the person's lock: it sees the stop before binding.
    const waiting = await personalRun();
    const holder = await db.pool.connect();
    try {
      await holder.query("BEGIN");
      await lockPersonalAssistant(holder, OWNER);
      const pid = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      const binding = bind(waiting, { stopped: () => stopAsked });
      await waitForBlockedBy(db.pool, pid);
      stopAsked = true;
      await holder.query("COMMIT");
      expect(await binding).toMatchObject({ bound: false, refusal: null });
    } finally {
      holder.release();
    }
    expect(await launchOf(waiting)).toBeNull();
    expect(await control.stop(await runRecord(waiting))).toMatchObject({ confirmed_exit: true });

    // Stopped after its judgement, while the transaction is open: the bind and its record roll back.
    stopAsked = false;
    const gate = deferred();
    const judged = deferred();
    const inBind = await personalRun();
    const binding = bind(inBind, { stopped: () => stopAsked, gate: gate.promise, judged: judged.resolve });
    await judged.promise;
    stopAsked = true;
    gate.resolve();
    expect(await binding).toMatchObject({ bound: false, refusal: null });
    expect(await launchOf(inBind)).toBeNull();
    expect(await meta()).toEqual(before);
    expect(await control.stop(await runRecord(inBind))).toMatchObject({ confirmed_exit: true });
    // Stopped after the attempt row was written and the launch's context recorded, before the commit: the stop is
    // first seen by the check after the bind, and both roll back.
    let checks = 0;
    const afterWrite = await personalRun();
    expect(await bind(afterWrite, { stopped: () => ++checks > 1 })).toMatchObject({ bound: false, refusal: null });
    expect(checks).toBe(2);
    expect(await launchOf(afterWrite)).toBeNull();
    expect(await meta()).toEqual(before);
    expect(await control.stop(await runRecord(afterWrite))).toMatchObject({ confirmed_exit: true });
    expect(hostStops).toEqual([]);

    // Stopped after the bind committed, before the frame left: the adapter gives the launch back
    // (`releaseUnsentLaunch`) while the stop waits on the Host, and the stop is confirmed without it.
    const late = await personalRun();
    const committed = await bind(late);
    expect(committed).toMatchObject({ bound: true });
    const releasing = { ...hosts, stopAttempt: async (_host: string, _run: string, launch: string) => {
      hostStops.push(launch);
      await new PgRunRepository(db.pool).releaseUnsentLaunch({ space_id: PERSONAL, run_id: late.id, launch_id: launch });
      return unconfirmed;
    } };
    expect(await new RunExecutionControl(new PgRunRepository(db.pool), async () => HOST, undefined, releasing as never)
      .stop(await runRecord(late))).toMatchObject({ confirmed_exit: true });
    expect(await launchOf(late)).toBeNull();
    // A launch that did leave is still waited for: with no answer, the stop stays unconfirmed.
    const sent = await personalRun();
    const sentBind = await bind(sent);
    expect(await control.stop(await runRecord(sent))).toMatchObject({ confirmed_exit: false });
    expect(hostStops).toContain(sentBind.launchId);

    // Given back during the graceful wait: the stop is confirmed without escalating to a forced stop.
    const graceful = await personalRun();
    const gracefulBind = await bind(graceful);
    const readings: boolean[] = [];
    const releasedMeanwhile = { ...hosts, stopAttempt: async (_host: string, _run: string, launch: string, request: { force: boolean; released: () => Promise<boolean> }) => {
      expect(request.force).toBe(false);
      readings.push(await request.released());
      await new PgRunRepository(db.pool).releaseUnsentLaunch({ space_id: PERSONAL, run_id: graceful.id, launch_id: launch });
      readings.push(await request.released());
      return { confirmed_exit: true, force_kill_escalated: false, released: true };
    } };
    expect(await new RunExecutionControl(new PgRunRepository(db.pool), async () => HOST, undefined, releasedMeanwhile as never)
      .stop(await runRecord(graceful))).toMatchObject({ confirmed_exit: true, force_kill_escalated: false, confirmed_host_launch_id: null });
    expect(readings).toEqual([false, true]);
    expect(await launchOf(graceful)).toBeNull();
    expect(gracefulBind.launchId).toEqual(expect.any(String));

    // Stopped while this process still prepares a bound launch (`markLaunching`): the stop aborts it and waits
    // for it to leave or be given back, and only then reads the launch — so it asks no Host for one never sent.
    const processes = new LocalCliProcessRegistry();
    const prepared = await personalRun();
    const invocation = processes.openInvocation(prepared.id);
    processes.markLaunching(prepared.id);
    const preparedBind = await bind(prepared);
    expect(preparedBind).toMatchObject({ bound: true });
    let settled = false;
    const stopping = new RunExecutionControl(new PgRunRepository(db.pool), async () => HOST, processes, hosts as never)
      .stop(await runRecord(prepared)).then(result => { settled = true; return result; });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(invocation.signal.aborted).toBe(true);
    expect(settled).toBe(false);
    // The adapter sees the abort before sending, gives the launch back and returns.
    await new PgRunRepository(db.pool).releaseUnsentLaunch({ space_id: PERSONAL, run_id: prepared.id, launch_id: preparedBind.launchId! });
    invocation.close();
    expect(await stopping).toMatchObject({ confirmed_exit: true, confirmed_host_launch_id: null });
    expect(hostStops).not.toContain(preparedBind.launchId);
  });

  it("refuses a resume revoked before the bind, recording nothing; a revocation racing the bind waits for its commit", async (ctx) => {
    if (!db.available) return ctx.skip();
    await setMeta({ personal_web_retrieval: true, personal_model_context_version: 3, personal_model_context_sources: [TEAM], personal_model_context_runs: {}, ...TEAM_AUTHORITY });
    const before = await meta();
    await updateSpaceRetrievalSettings(db.pool, TEAM, { external_egress_enabled: false });
    const refused = await personalRun();
    expect(await bind(refused)).toMatchObject({ bound: false, refusal: "model_sources_changed" });
    expect(await meta()).toEqual(before);
    expect((await db.pool.query("SELECT launch_id FROM run_attempts WHERE run_id=$1", [refused.id])).rows[0].launch_id).toBeNull();
    await updateSpaceRetrievalSettings(db.pool, TEAM, { external_egress_enabled: true });

    // The bind has judged the Team and holds it pinned; the revocation waits for the bind's commit.
    const gate = deferred();
    const judged = deferred();
    const racing = await personalRun();
    const binding = bind(racing, { gate: gate.promise, judged: judged.resolve });
    await judged.promise;
    let revoked = false;
    const revocation = updateSpaceRetrievalSettings(db.pool, TEAM, { external_egress_enabled: false }).then(() => { revoked = true; });
    await waitForLockWaiter(db.pool, { lockType: "advisory", settled: () => revoked });
    expect(revoked).toBe(false);
    gate.resolve();
    expect(await binding).toMatchObject({ bound: true, refusal: null });
    await revocation;
    expect((await meta()).personal_model_context_runs[racing.id]).toEqual([TEAM]);
    // The next launch sees the revocation.
    expect(await personalResumeStale(db.pool, await personalRun(), { lock: false })).toBe(true);
  });

  it("orders a bind after a turn's queueing that retires the session (per-person lock first): no deadlock; the retired session is refused and a fresh launch starts clean", async (ctx) => {
    if (!db.available) return ctx.skip();
    await setMeta({ personal_web_retrieval: true, personal_model_context_version: 3, personal_model_context_sources: [TEAM], personal_model_context_runs: {}, ...TEAM_AUTHORITY });
    await updateSpaceRetrievalSettings(db.pool, TEAM, { external_egress_enabled: false });
    const run = await personalRun();
    // The queueing transaction holds the person's lock and the Session row, as `queuePersonalAssistantText` does.
    const queue = await db.pool.connect();
    try {
      await queue.query("BEGIN");
      await lockPersonalAssistant(queue, OWNER);
      await queue.query("SELECT 1 FROM sessions WHERE id=$1 FOR UPDATE", [session]);
      const pid = (await queue.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      const binding = bind(run);
      await waitForBlockedBy(db.pool, pid);
      // The queueing goes on to retire the vendor session on the thread row the bind has not touched.
      expect(await retireStaleModelContext(queue, {
        userId: OWNER, personalSpaceId: PERSONAL, spaceId: PERSONAL, sessionId: session, agentId: AGENT,
      })).toBe(true);
      await queue.query("COMMIT");
      // The bind then judges what the queueing left by the production rule: nothing retained is stale, but the
      // session it was admitted to resume is retired on its thread, so it is refused and nothing is bound.
      expect(await binding).toMatchObject({ bound: false, refusal: "unconfirmed" });
    } finally {
      queue.release();
    }
    expect(await launchOf(run)).toBeNull();
    const thread_ = (await db.pool.query("SELECT vendor_session_id, retired_vendor_session_ids FROM host_threads WHERE id=$1", [thread])).rows[0];
    expect(thread_).toMatchObject({ vendor_session_id: null, retired_vendor_session_ids: ["vendor-1"] });
    expect(await meta()).toMatchObject({ personal_model_context_sources: [] });
    expect((await meta()).personal_model_context_runs).not.toHaveProperty(run.id);
    // The next launch starts a fresh session: bound, inheriting nothing.
    const fresh = await personalRun();
    expect(await bind(fresh, { resume: false })).toMatchObject({ bound: true, refusal: null });
    expect(await meta()).toMatchObject({ personal_model_context_sources: [] });
    expect((await meta()).personal_model_context_runs).not.toHaveProperty(fresh.id);
  });

  it("keeps an entitled resume: a proven session whose sources still pass is continued under the same lock order", async (ctx) => {
    if (!db.available) return ctx.skip();
    await setMeta({ personal_web_retrieval: true, personal_model_context_version: 3, personal_model_context_sources: [TEAM], personal_model_context_runs: {}, ...TEAM_AUTHORITY });
    const run = await personalRun();
    const queue = await db.pool.connect();
    try {
      // A turn's queueing that finds nothing stale holds the person's lock; the bind waits for it, then resumes.
      await queue.query("BEGIN");
      await lockPersonalAssistant(queue, OWNER);
      await queue.query("SELECT 1 FROM sessions WHERE id=$1 FOR UPDATE", [session]);
      const pid = (await queue.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      const binding = bind(run);
      await waitForBlockedBy(db.pool, pid);
      expect(await retireStaleModelContext(queue, {
        userId: OWNER, personalSpaceId: PERSONAL, spaceId: PERSONAL, sessionId: session, agentId: AGENT,
      })).toBe(false);
      await queue.query("COMMIT");
      const result = await binding;
      expect(result).toMatchObject({ bound: true, refusal: null });
      expect(await launchOf(run)).toBe(result.launchId);
    } finally {
      queue.release();
    }
    expect((await db.pool.query("SELECT vendor_session_id FROM host_threads WHERE id=$1", [thread])).rows[0].vendor_session_id).toBe("vendor-1");
    expect((await meta()).personal_model_context_runs[run.id]).toEqual([TEAM]);
  });

  it("gives a fresh launch nothing to inherit: its thread holds no vendor session, so the retained list starts empty and a clean reply is given back", async (ctx) => {
    if (!db.available) return ctx.skip();
    const old = randomUUID();
    await setMeta({ personal_web_retrieval: true, personal_model_context_version: 3, personal_model_context_sources: [TEAM], personal_model_context_runs: { [old]: [TEAM] }, ...TEAM_AUTHORITY });
    // While the thread still names a vendor session, the list describes it and stays.
    const kept = await personalRun();
    expect(await bind(kept, { resume: false })).toMatchObject({ bound: true });
    expect(await meta()).toMatchObject({ personal_model_context_sources: [TEAM] });
    await setVendorSession(null);
    const fresh = await personalRun();
    expect(await bind(fresh, { resume: false })).toMatchObject({ bound: true });
    const after = await meta();
    expect(after).toMatchObject({ personal_model_context_sources: [], personal_model_context_runs: { [old]: [TEAM] } });
    expect(after.personal_model_context_runs).not.toHaveProperty(fresh.id);
    expect(after.personal_model_context_runs).not.toHaveProperty(kept.id);
    // Its session, recorded on the thread, is resumable by the next turn even with the Team's egress off,
    // and the clean reply is given back as history; the reply that read the Team is not.
    await setVendorSession("vendor-fresh");
    await updateSpaceRetrievalSettings(db.pool, TEAM, { external_egress_enabled: false });
    const next = await personalRun();
    expect(await bind(next, { session: "vendor-fresh" })).toMatchObject({ bound: true, refusal: null });
    const filter = (await personalHistoryWithheld(db.pool, { spaceId: PERSONAL, sessionId: session }))!;
    expect([...filter.runs]).toEqual([old]);
    expect(filter).toMatchObject({ unattributed: null, verified: null });
  });
});

describe("a personal Assistant history read (real PostgreSQL)", () => {
  const config = () => loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
  const executor = (run: Run, action: "conversation.read" | "conversation.search") => {
    const executors = new Map<SystemActionId, SystemActionExecutor>();
    registerConversationHistoryExecutors(executors, config(), { ...run, agent_id: AGENT } as never);
    return executors.get(action as SystemActionId)!;
  };
  /**
   * A reply drawing on the Personal Space only, written by an earlier Run whose record carries `sources`
   * (none: no Source content; `undefined`: recorded before per-Run Sources were kept).
   */
  const personalReply = async (options: { content?: string; sources?: SourceDependencies | null; keep?: boolean; unrecorded?: boolean } = {}) => {
    const earlier = randomUUID();
    await seedRun(db.pool, { id: earlier, space: PERSONAL, owner: OWNER, agent: AGENT, version: VERSION, existingAgent: true });
    const reply = await new PgSessionRepository(db.pool).addAssistantMessageForRun(PERSONAL, OWNER, session, earlier, { content: options.content ?? "From your notes: kitchen" }, { wechatPersonal: true });
    const sources = options.sources === undefined ? emptySourceDependencies() : options.sources;
    const current = options.keep ? await meta() : {};
    await setMeta({
      personal_web_retrieval: true, personal_model_context_version: 3, personal_model_context_sources: [],
      personal_model_context_runs: { ...current.personal_model_context_runs, ...(!options.unrecorded && { [earlier]: [PERSONAL] }) },
      personal_model_context_run_source_dependencies: {
        ...current.personal_model_context_run_source_dependencies,
        ...(sources && { [earlier]: { [PERSONAL]: serializeSourceDependencies(sources) } }),
      },
    });
    return reply!.id;
  };
  const read = (run: Run, launchId: string, id: string) => withRunToolRequest({ launchId, startedAt: Date.now() },
    () => executor(run, "conversation.read")({ message_ids: [id], max_messages: 5 }, {} as never));
  const search = (run: Run, launchId: string, query: string) => withRunToolRequest({ launchId, startedAt: Date.now() },
    () => executor(run, "conversation.search")({ query, max_results: 10 }, {} as never)) as Promise<{ modelResult: { hits: Array<{ id: string; excerpt: string }> } }>;
  const readBody = async (run: Run, launchId: string, id: string) =>
    ((await read(run, launchId, id)) as { modelResult: { messages: Array<{ id: string; content: string }> } }).modelResult.messages;

  it("answers only the Run's current launch, running and not stopped; a stop committed first is seen and nothing is recorded", async (ctx) => {
    if (!db.available) return ctx.skip();
    const replyId = await personalReply();
    const run = await personalRun();
    const { launchId } = await bind(run, { resume: false });
    const before = await meta();
    await expect(read(run, randomUUID(), replyId)).rejects.toMatchObject({ statusCode: 403 });
    // The stop commits while the read waits for the person's lock; the read then sees it.
    const holder = await db.pool.connect();
    try {
      await holder.query("BEGIN");
      await lockPersonalAssistant(holder, OWNER);
      const pid = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      let settled = false;
      const reading = read(run, launchId, replyId).finally(() => { settled = true; });
      await waitForBlockedBy(db.pool, pid, { settled: () => settled });
      await db.pool.query("UPDATE run_attempts SET status='cancelling', cancel_requested_at=now() WHERE run_id=$1", [run.id]);
      await holder.query("COMMIT");
      await expect(reading).rejects.toMatchObject({ statusCode: 403 });
    } finally {
      holder.release();
    }
    expect(await meta()).toEqual(before);
  });

  it("holds a stop asked after its check until the read and its source record commit", async (ctx) => {
    if (!db.available) return ctx.skip();
    const replyId = await personalReply();
    const run = await personalRun();
    const { launchId } = await bind(run, { resume: false });
    // The Personal Space's settings writer is held, so the read stops after its launch check, at the source pin.
    const settings = await db.pool.connect();
    try {
      await settings.query("BEGIN");
      await settings.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`runtime-egress-settings:${PERSONAL}`]);
      const reading = read(run, launchId, replyId);
      await waitForLockWaiter(db.pool, { lockType: "advisory" });
      let stopped = false;
      const stop = db.pool.query("UPDATE run_attempts SET status='cancelling', cancel_requested_at=now() WHERE run_id=$1", [run.id])
        .then(() => { stopped = true; });
      await waitForLockWaiter(db.pool, { waiters: 2, settled: () => stopped });
      expect(stopped).toBe(false);
      await settings.query("COMMIT");
      const result = await reading as { modelResult: { messages: Array<{ id: string; content: string }> } };
      expect(result.modelResult.messages).toEqual([expect.objectContaining({ id: replyId, content: "From your notes: kitchen" })]);
      await stop;
    } finally {
      settings.release();
    }
    // The released Personal-sourced reply became this Run's source in the read's own transaction.
    expect((await meta()).personal_model_context_runs[run.id]).toEqual([PERSONAL]);
  });

  /** A reply of an earlier Run written from Personal Space content of `connection`, released to an external model. */
  async function sourcedReply(connection: string, content: string, options: { keep?: boolean } = {}) {
    const pinned = await pinSourceDependencies(db.pool, PERSONAL, [{ connections: [connection], notes: [] }], "external_provider");
    return { id: await personalReply({ content, sources: pinned, keep: options.keep }), pinned };
  }
  const WITHHELD = "[An earlier reply is left out here";

  it("gives back a Source-drawn reply only while that exact Source still releases to the receiving launch; a withdrawal, a re-grant and a retirement keep it out of both tools, full text included", async (ctx) => {
    if (!db.available) return ctx.skip();
    const feed = await seedSourceConnection(db.pool, { spaceId: PERSONAL, ownerUserId: OWNER, name: "Diary feed" });
    const other = await seedSourceConnection(db.pool, { spaceId: PERSONAL, ownerUserId: OWNER, name: "Other feed" });
    const secret = "SECRET-KITCHEN-PLAN from the diary feed";
    const { id: replyId, pinned } = await sourcedReply(feed, secret);
    const clean = await personalReply({ content: "Clean answer with no Source", keep: true });
    const run = await personalRun();
    const { launchId } = await bind(run, { resume: false });

    // Positive: the Source still releases to this launch (its vendor CLI, an external model), so both tools give
    // the reply back, and the receiving Run inherits exactly the Sources it carried, at their revisions.
    expect(await readBody(run, launchId, replyId)).toEqual([expect.objectContaining({ id: replyId, content: secret })]);
    expect((await search(run, launchId, "SECRET-KITCHEN")).modelResult.hits.map(hit => hit.id)).toEqual([replyId]);
    expect((await meta()).personal_model_context_run_source_dependencies[run.id]).toEqual({ [PERSONAL]: serializeSourceDependencies(pinned) });
    expect((await meta()).personal_model_context_source_dependencies[PERSONAL]).toEqual(serializeSourceDependencies(pinned));
    // Another connection's withdrawal says nothing of this reply.
    await setSourceConnectionPolicy(db.pool, other, { spaceId: PERSONAL, ownerUserId: OWNER, egress: "internal_only" });
    expect(await readBody(run, launchId, replyId)).toEqual([expect.objectContaining({ content: secret })]);

    // Withdrawn: the connection no longer consents to an external model. Neither tool carries any of its text.
    const withheld = async () => {
      const body = await readBody(run, launchId, replyId);
      expect(body).toEqual([expect.objectContaining({ id: replyId, content: expect.stringContaining(WITHHELD) })]);
      const found = await search(run, launchId, "SECRET-KITCHEN");
      expect(found.modelResult.hits).toEqual([]);
      expect(JSON.stringify([body, found, await search(run, launchId, "diary")])).not.toContain("SECRET-KITCHEN");
      // The clean reply of the same Session is still history.
      expect(await readBody(run, launchId, clean)).toEqual([expect.objectContaining({ content: "Clean answer with no Source" })]);
    };
    await setSourceConnectionPolicy(db.pool, feed, { spaceId: PERSONAL, ownerUserId: OWNER, egress: "local_provider_allowed" });
    await withheld();
    // Given back exactly as it was: readable and consenting again, but under a new grant generation.
    await setSourceConnectionPolicy(db.pool, feed, { spaceId: PERSONAL, ownerUserId: OWNER });
    await withheld();
    // The retirement of the vendor session that held it clears the retained context, never the per-Run record.
    await setVendorSession("vendor-1");
    expect(await retireStaleModelContext(db.pool, {
      userId: OWNER, personalSpaceId: PERSONAL, spaceId: PERSONAL, sessionId: session, agentId: AGENT,
    })).toBe(true);
    expect(await meta()).not.toHaveProperty("personal_model_context_source_dependencies");
    expect((await meta()).personal_model_context_run_source_dependencies[run.id]).toEqual({ [PERSONAL]: serializeSourceDependencies(pinned) });
    await withheld();
    // The receiving Run inherited the dependency: its own replies are judged by the same Source.
    const restated = await new PgSessionRepository(db.pool).addAssistantMessageForRun(PERSONAL, OWNER, session, run.id, { content: `Restating ${secret}` }, { wechatPersonal: true });
    const next = await personalRun();
    const { launchId: nextLaunch } = await bind(next, { resume: false });
    expect(await readBody(next, nextLaunch, restated!.id)).toEqual([expect.objectContaining({ content: expect.stringContaining(WITHHELD) })]);
    expect(JSON.stringify(await search(next, nextLaunch, "Restating"))).not.toContain("SECRET-KITCHEN");
  });

  it("keeps out a reply whose Run's record, written before a Proposal's text was attributed, delivered a Proposal by its bare root", async (ctx) => {
    if (!db.available) return ctx.skip();
    const proposal = randomUUID();
    const withProposal = { ...emptySourceDependencies(), roots: [{ resource_type: "proposal", id: proposal }] };
    const legacyReply = await personalReply({ content: "Proposal text from before" });
    // Rewrite that Run's record as the previous version stored it.
    const current = await meta();
    const [earlier] = Object.keys(current.personal_model_context_run_source_dependencies);
    await setMeta({ ...current, personal_model_context_run_source_dependencies: {
      [earlier!]: { [PERSONAL]: { ...serializeSourceDependencies(withProposal), version: 6 } },
    } });
    const fresh = await personalReply({ content: "Proposal text attributed", sources: withProposal, keep: true });
    const run = await personalRun();
    const { launchId } = await bind(run, { resume: false });
    expect(await readBody(run, launchId, legacyReply)).toEqual([expect.objectContaining({ id: legacyReply, content: expect.stringContaining(WITHHELD) })]);
    expect(JSON.stringify(await readBody(run, launchId, legacyReply))).not.toContain("Proposal text from before");
    expect(await readBody(run, launchId, fresh)).toEqual([expect.objectContaining({ id: fresh, content: "Proposal text attributed" })]);
  });

  it("keeps an earlier launch's text out once its Run's Source record was missing: a later launch of the same Run reading the Personal Space vouches for none of it; a clean new Run is given back", async (ctx) => {
    if (!db.available) return ctx.skip();
    // A Run whose first launch read the Personal Space before per-Run Sources were kept: attributed, no record.
    const oldReply = await personalReply({ content: "OLD-LAUNCH reply from an unrecorded read", sources: null });
    const earlier = (await db.pool.query<{ run_id: string }>("SELECT run_id FROM messages WHERE id=$1", [oldReply])).rows[0]!.run_id;
    // That launch's own Agent text, as its Host thread recorded it.
    const firstLaunch = randomUUID();
    await db.pool.query(
      `INSERT INTO host_thread_events (id,host_task_thread_id,run_id,attempt_number,launch_id,event_index,event_type,text,created_at)
       VALUES ($1,$2,$3,1,$4,0,'assistant_text','OLD-LAUNCH agent text from an unrecorded read',now())`, [randomUUID(), thread, earlier, firstLaunch]);
    // A Supervisor retry keeps the Run's id: its next launch reads the Personal Space, recorded in full.
    await recordModelContextSources(db.pool, { sessionId: session, runId: earlier }, [PERSONAL], new Map(), new Map([[PERSONAL, emptySourceDependencies()]]));
    // The missing record is kept as unverifiable: the retry's clean read does not fill it in.
    expect((await meta()).personal_model_context_run_source_dependencies[earlier]).toEqual({ [PERSONAL]: { unverifiable: true } });
    // A clean new Run, recorded in full from its first launch, stays history.
    const clean = await personalReply({ content: "CLEAN-NEW reply recorded in full", keep: true });
    const run = await personalRun();
    const { launchId } = await bind(run, { resume: false });
    expect(await readBody(run, launchId, oldReply)).toEqual([expect.objectContaining({ id: oldReply, content: expect.stringContaining(WITHHELD) })]);
    const found = await search(run, launchId, "OLD-LAUNCH");
    expect(found.modelResult.hits).toEqual([]);
    expect(JSON.stringify(found)).not.toContain("unrecorded read");
    expect(await readBody(run, launchId, clean)).toEqual([expect.objectContaining({ id: clean, content: "CLEAN-NEW reply recorded in full" })]);
    expect((await search(run, launchId, "CLEAN-NEW")).modelResult.hits.map(hit => hit.id)).toEqual([clean]);
    // Any later write keeps it so; the record is never completed by another read of the same Run.
    await recordModelContextSources(db.pool, { sessionId: session, runId: earlier }, [PERSONAL], new Map(), new Map([[PERSONAL, emptySourceDependencies()]]));
    expect((await meta()).personal_model_context_run_source_dependencies[earlier]).toEqual({ [PERSONAL]: { unverifiable: true } });
    expect((await search(run, launchId, "OLD-LAUNCH")).modelResult.hits).toEqual([]);
  });

  it("withholds an Agent excluded from the Source, a reply recorded before per-Run Sources were kept, and every Personal-drawn reply in a replayed transcript; clean history stays", async (ctx) => {
    if (!db.available) return ctx.skip();
    const feed = await seedSourceConnection(db.pool, { spaceId: PERSONAL, ownerUserId: OWNER, name: "Diary feed" });
    const { id: sourced } = await sourcedReply(feed, "Sourced: the diary says Tuesday");
    const legacy = await personalReply({ content: "Legacy: recorded without its Sources", sources: null, keep: true });
    const clean = await personalReply({ content: "Clean: no Source at all", keep: true });
    // A reply whose Run read nothing of any Space (no record at all): ordinary history everywhere.
    const plain = await personalReply({ content: "Plain: read nothing", keep: true, unrecorded: true });
    const run = await personalRun();
    const { launchId } = await bind(run, { resume: false });
    // A missing per-Run record is withheld conservatively; nothing fills it in later.
    expect(await readBody(run, launchId, legacy)).toEqual([expect.objectContaining({ content: expect.stringContaining(WITHHELD) })]);
    expect((await search(run, launchId, "Legacy")).modelResult.hits).toEqual([]);
    expect(await readBody(run, launchId, sourced)).toEqual([expect.objectContaining({ content: "Sourced: the diary says Tuesday" })]);
    expect(await readBody(run, launchId, clean)).toEqual([expect.objectContaining({ content: "Clean: no Source at all" })]);
    // The receiving launch's Agent is no longer allowed to read the Source.
    await setSourceConnectionPolicy(db.pool, feed, { spaceId: PERSONAL, ownerUserId: OWNER, consent: { allowed_agent_ids: [randomUUID()] } });
    expect(await readBody(run, launchId, sourced)).toEqual([expect.objectContaining({ content: expect.stringContaining(WITHHELD) })]);
    expect(JSON.stringify(await search(run, launchId, "Tuesday"))).not.toContain("Tuesday");
    // A replayed transcript (outside any release) gives back neither; the clean reply and the person's turn stay.
    const turn = (await db.pool.query<{ id: string }>("SELECT id FROM messages WHERE run_id=$1 AND role='user'", [run.id])).rows[0]!.id;
    const replayed = await loadConversationContinuityThroughMessage(db.pool, {
      spaceId: PERSONAL, sessionId: session, workContextScopeId: randomUUID(), currentMessageId: turn,
    });
    const byId = new Map(replayed.messages.map(message => [message.id, message.content]));
    expect(byId.get(sourced)).toContain(WITHHELD);
    expect(byId.get(legacy)).toContain(WITHHELD);
    // Outside a release even a Personal-drawn reply with no Source content stays out; one that read nothing stays.
    expect(byId.get(clean)).toContain(WITHHELD);
    expect(byId.get(plain)).toBe("Plain: read nothing");
    expect(byId.get(turn)).toBe("turn");
    expect(JSON.stringify(replayed)).not.toMatch(/Tuesday|recorded without its Sources/);
    expect(replayed.checkpoint).toBeNull();
  });

  it("withdraws an old Source record by what it alone proves, at queue, bind and history: before version 13 a model-output Run held only by lineage (a Note drawn from it) or any evidence root; before version 15 any bare evidence root (beside such a Run or with none); before version 16 a bare Source item, a Library item, and a bare person, organization or affiliation (kept through a merge); an unrelated old record, or a Note record of version 14, continues", async (ctx) => {
    if (!db.available) return ctx.skip();
    const left = "[An earlier reply is left out here";
    // A settled Run of the Space (not a personal reply) whose output a Note was drawn from, and the Note.
    const producer = randomUUID();
    await seedRun(db.pool, { id: producer, space: PERSONAL, owner: OWNER, agent: AGENT, version: VERSION, existingAgent: true });
    await db.pool.query("UPDATE runs SET status='succeeded' WHERE id=$1", [producer]);
    const note = (await new PgKnowledgeRepository(db.pool).createNote({ spaceId: PERSONAL, userId: OWNER }, { title: "Drawn from a digest" })).id as string;
    const noteRoot = { resource_type: "space_object", id: note };
    const record = (version: number, roots: object[] = [noteRoot], runs: string[] = [producer]) => ({
      version, connections: {}, notes: [], internal_origins: [], learning_knowledge: [], model_output_runs: runs, roots, destinations: [],
    });
    /** Whether a context holding `held` continues: the queued turn, the launch's bind, and a reply of a Run recorded with it as history. */
    const continues = async (held: Record<string, unknown>) => {
      await setMeta({
        personal_web_retrieval: true, personal_model_context_version: 3, personal_model_context_sources: [PERSONAL], personal_model_context_runs: {},
        personal_model_context_source_dependencies: { [PERSONAL]: held },
      });
      const queued = !(await personalResumeStale(db.pool, await personalRun(), { lock: false }));
      const bound = (await bind(await personalRun())).bound;
      const earlier = randomUUID();
      await seedRun(db.pool, { id: earlier, space: PERSONAL, owner: OWNER, agent: AGENT, version: VERSION, existingAgent: true });
      const reply = await new PgSessionRepository(db.pool).addAssistantMessageForRun(PERSONAL, OWNER, session, earlier, { content: "Drawn from the digest" }, { wechatPersonal: true });
      await setMeta({
        personal_web_retrieval: true, personal_model_context_version: 3, personal_model_context_sources: [],
        personal_model_context_runs: { [earlier]: [PERSONAL] }, personal_model_context_run_source_dependencies: { [earlier]: { [PERSONAL]: held } },
      });
      const run = await personalRun();
      const { launchId } = await bind(run, { resume: false });
      const [given] = await readBody(run, launchId, reply!.id);
      const history = given?.content === "Drawn from the digest" ? true : given?.content.startsWith(left) ? false : null;
      return { queued, bound, history };
    };
    const all = (value: boolean) => ({ queued: value, bound: value, history: value });
    // An unrelated old record (the Note alone, no model-output Run) and a version 14 Note record continue.
    expect(await continues(record(12, [noteRoot], []))).toEqual(all(true));
    expect(await continues(record(14))).toEqual(all(true));
    expect(await continues(record(15))).toEqual(all(true));
    // Before version 13 a Note drawn from a Run's output, that Run held only by lineage: its closure was never required.
    expect(await continues(record(12))).toEqual(all(false));
    // The same Run held through its own gate in that record (a later read of the same Run, gathered into one record)
    // does not show the Note carried its closure when it was given: withdrawn too. The Run given alone with its
    // closure (no root drawn from it) is read as it is.
    const producerRoot = { resource_type: "run", id: producer, gate: "run", level: "full", generation: "g" };
    expect(await continues(record(12, [noteRoot, producerRoot]))).toEqual(all(false));
    expect(parseSourceDependencies(record(12, [producerRoot]))).not.toBeNull();
    // Before version 13 evidence given in full carried its writer's whole batch record; before version 15 a bare evidence
    // root beside a model-output Run — held only by lineage, or through its own gate by a later read — may be the
    // search's text without that Run's closure.
    const evidence = randomUUID();
    for (const held of [
      record(12, [noteRoot, { resource_type: "extracted_evidence", id: evidence, gate: "content", level: "full", generation: "g" }], []),
      record(13, [noteRoot, { resource_type: "extracted_evidence", id: evidence }]),
      record(14, [noteRoot, { resource_type: "extracted_evidence", id: evidence }]),
      record(14, [noteRoot, { resource_type: "extracted_evidence", id: evidence }, producerRoot]),
    ]) {
      expect(parseSourceDependencies(held), JSON.stringify(held)).toBeNull();
      expect(await continues(held), JSON.stringify(held)).toEqual(all(false));
    }
    // The same evidence roots are read as they are at the current version (whether they still hold is then judged).
    expect(parseSourceDependencies(record(15, [noteRoot, { resource_type: "extracted_evidence", id: evidence }]))).not.toBeNull();
    // Before version 15 a bare evidence root with no producing Run (formal manual evidence) may be the search's text too.
    expect(parseSourceDependencies(record(14, [noteRoot, { resource_type: "extracted_evidence", id: evidence }], []))).toBeNull();
    expect(parseSourceDependencies(record(15, [noteRoot, { resource_type: "extracted_evidence", id: evidence }], []))).not.toBeNull();

    // Before version 16 a search hit's Source item was recorded bare with its snippet (a citation cannot be told from it)
    // and a Library item's generation could name another channel's open window: neither is read. From 16 both are.
    const item = randomUUID();
    for (const root of [{ resource_type: "source_item", id: item }, { resource_type: "source_item", id: item, gate: "library", level: "full", generation: "g" }]) {
      expect(parseSourceDependencies(record(15, [noteRoot, root], [])), JSON.stringify(root)).toBeNull();
      expect(parseSourceDependencies(record(14, [noteRoot, root], [])), JSON.stringify(root)).toBeNull();
      expect(parseSourceDependencies(record(16, [noteRoot, root], [])), JSON.stringify(root)).not.toBeNull();
    }
    // Before version 16 a Relations read gave a person's content, or an affiliation's role, under a bare root: a record
    // holding one is withdrawn, one whose bare Space objects are none of them (a Note) continues.
    const relations = new RelationsService(db.pool, new RelationsRepository(db.pool));
    const me = { spaceId: PERSONAL, userId: OWNER };
    const person = (await relations.createPerson(me, { title: "Ada", visibility: "private", headline: "Analyst" })).object_id;
    const lab = (await relations.createOrganization(me, { title: "Lab", visibility: "private", org_type: "lab" })).object_id;
    const tie = randomUUID();
    await db.pool.query(
      `INSERT INTO object_relations (id,space_id,from_object_id,to_object_id,link_type,status,metadata_json,created_by_user_id,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'affiliated_with','active','{"role":"Analyst"}'::jsonb,$5,now(),now())`, [tie, PERSONAL, person, lab, OWNER]);
    const personRoot = { resource_type: "space_object", id: person }, tieRoot = { resource_type: "object_relation", id: tie };
    expect(await continues(record(15, [noteRoot, personRoot], []))).toEqual(all(false));
    expect(await continues(record(15, [noteRoot, { resource_type: "space_object", id: lab }], []))).toEqual(all(false));
    expect(await continues(record(15, [noteRoot, tieRoot], []))).toEqual(all(false));
    expect(await continues(record(15, [noteRoot], []))).toEqual(all(true));
    // A version 16 to 22 bare person, organization or tie root named it at summary level without its own gate (a
    // revocation or re-grant there would not have stopped it): withdrawn. From version 23 such a row is pinned through
    // each object's own gate; a bare Space object or relation of the current version is read as it is.
    for (const version of [16, 22]) {
      for (const root of [personRoot, { resource_type: "space_object", id: lab }, tieRoot]) {
        expect(await continues(record(version, [noteRoot, root], [])), `${version} ${JSON.stringify(root)}`).toEqual(all(false));
      }
      expect(await continues(record(version, [noteRoot], []))).toEqual(all(true));
    }
    expect(await continues(record(23, [noteRoot, personRoot], []))).toEqual(all(true));
    const mergeSession = async (older: Record<string, unknown>, later: SourceDependencies) => {
      await setMeta({
        personal_web_retrieval: true, personal_model_context_version: 3, personal_model_context_sources: [PERSONAL],
        personal_model_context_source_dependencies: { [PERSONAL]: older },
      });
      const run = await personalRun();
      await recordModelContextSources(db.pool, { sessionId: session, runId: run.id }, [PERSONAL], new Map(), new Map([[PERSONAL, later]]));
      return (await meta()).personal_model_context_source_dependencies[PERSONAL];
    };
    const summary = parseSourceDependencies(record(23, [personRoot, tieRoot], []))!;
    const merged = await mergeSession(record(15, [noteRoot], []), summary);
    expect(merged).toMatchObject({ version: 26, unpinned_relation_roots: [noteRoot] });
    expect(await continues(merged)).toEqual(all(true));

    // The v16 boolean can only be expanded to the bare roots already in its own record.
    const flaggedNote = { ...record(16, [noteRoot], []), unpinned_relation_roots: true };
    const carried = await mergeSession(flaggedNote, summary);
    expect(carried).toMatchObject({ version: 26, unpinned_relation_roots: [noteRoot] });
    expect(await continues(carried)).toEqual(all(true));

    const full = await directContentRootGrants(db.pool, PERSONAL, OWNER, "space_object", [person], false);
    const laterFull: SourceDependencies = { ...emptySourceDependencies(), roots: [
      { ...personRoot, gate: "content", level: "full", generation: full.get(person)!.generation },
    ] };
    for (const oldBody of [
      record(15, [personRoot], []),
      { ...record(16, [personRoot], []), unpinned_relation_roots: true },
    ]) {
      const withLaterProof = await mergeSession(oldBody, laterFull);
      expect(withLaterProof).toMatchObject({ version: 26, unpinned_relation_roots: [personRoot] });
      expect(await continues(withLaterProof)).toEqual(all(false));
    }

    // Version 17 is the only version an Academic read wrote before its summary deliveries were pinned: a bare paper,
    // person, authorship or citation root of it may be a name or tie given without its gate, so it is withdrawn — kept
    // through a merge — while its bare Note continues, and a current record's bare person is read as it is.
    const paper = (await new AcademicRepository(db.pool).createPaper(db.pool, {
      spaceId: PERSONAL, projectId: null, visibility: "private", title: "Synthetic paper", summary: null, doi: null,
      arxivId: null, pmid: null, openalexId: null, publicationDate: null, venue: null, paperType: "article",
      sourceUri: null, createdByUserId: OWNER,
    })).object_id;
    const ties: Record<string, { resource_type: string; id: string }> = {};
    for (const [linkType, to] of [["authored_by", person], ["cites", lab]] as const) {
      const id = randomUUID();
      await db.pool.query(
        `INSERT INTO object_relations (id,space_id,from_object_id,to_object_id,link_type,status,metadata_json,created_by_user_id,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$5,'active','{}'::jsonb,$6,now(),now())`, [id, PERSONAL, paper, to, linkType, OWNER]);
      ties[linkType] = { resource_type: "object_relation", id };
    }
    const paperRoot = { resource_type: "space_object", id: paper };
    for (const root of [paperRoot, personRoot, ties.authored_by!, ties.cites!]) {
      expect(await continues(record(17, [noteRoot, root], [])), JSON.stringify(root)).toEqual(all(false));
    }
    expect(await continues(record(17, [noteRoot], []))).toEqual(all(true));
    expect(await continues(record(23, [noteRoot, personRoot], []))).toEqual(all(true));
    const academicMerged = await mergeSession(record(17, [noteRoot, paperRoot], []), emptySourceDependencies());
    expect(academicMerged).toMatchObject({ version: 26, unpinned_relation_roots: expect.arrayContaining([noteRoot, paperRoot]) });
    expect(await continues(academicMerged)).toEqual(all(false));
  });

});

describe("a retained Team context rests on the Projects and Rooms read there (real PostgreSQL)", () => {
  const config = () => loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
  const MATE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  /** A Project the person is a member of and a limited Room of it shared with the Project owner. */
  async function seedRoom() {
    const PROJECT = randomUUID();
    await seedSpaceMember(db.pool, { space: TEAM, user: MATE, role: "admin" });
    await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at)
      VALUES ($1,$2,$3,'Survey','active',now(),now())`, [PROJECT, TEAM, MATE]);
    await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), TEAM, PROJECT, OWNER]);
    const rooms = new PgRoomRepository(db.pool);
    const ROOM = (await rooms.createRoom({ space_id: TEAM, project_id: PROJECT, created_by_user_id: MATE, title: "Private planning" })).id;
    await rooms.addUserMember({ space_id: TEAM, room_id: ROOM, user_id: MATE, role: "owner" });
    await rooms.addUserMember({ space_id: TEAM, room_id: ROOM, user_id: OWNER, role: "member" });
    return { PROJECT, ROOM };
  }
  const retained = (held: unknown, extra: Record<string, unknown> = {}) => setMeta({ personal_web_retrieval: true, personal_model_context_version: 3,
    personal_model_context_sources: [TEAM], personal_model_context_runs: {}, ...(held === undefined ? {} : { personal_model_context_authority: { [TEAM]: held } }),
    ...NO_SOURCES(TEAM), ...extra });
  const stale = async () => personalResumeStale(db.pool, await personalRun(), { lock: false });

  it("refuses and retires a resume once a Room, or only its Project, is formally revoked; a revocation racing the bind waits for its commit; an unrecorded authority is never resumed", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { PROJECT, ROOM } = await seedRoom();
    // What a release of the Team's rows records: every Project and Room the person reads there, by grant.
    const authority = await pinReaderAuthority(db.pool, TEAM, OWNER);
    expect(Object.keys(authority.projects)).toEqual([PROJECT]);
    expect(Object.keys(authority.rooms)).toEqual([ROOM]);
    await retained(serializeReaderAuthority(authority));
    expect(await stale()).toBe(false);

    // The bind has judged the Room and holds it pinned: the Room owner's removal of the person waits for its commit.
    const gate = deferred(), judged = deferred();
    const racing = await personalRun();
    const binding = bind(racing, { gate: gate.promise, judged: judged.resolve });
    await judged.promise;
    let revoked = false;
    const revocation = new RoomService(config(), db.pool).removeUser({ spaceId: TEAM, userId: MATE }, ROOM, OWNER).then(() => { revoked = true; });
    await waitForLockWaiter(db.pool, { settled: () => revoked });
    expect(revoked).toBe(false);
    gate.resolve();
    expect(await binding).toMatchObject({ bound: true, refusal: null });
    await revocation;
    // The next launch sees it: refused before anything is sent, recording nothing.
    const before = await meta();
    expect(await bind(await personalRun())).toMatchObject({ bound: false, refusal: "model_sources_changed" });
    expect(await meta()).toEqual(before);
    // A turn's queueing retires the vendor session holding the Room's rows; the list and its authority start empty.
    expect(await retireStaleModelContext(db.pool, {
      userId: OWNER, personalSpaceId: PERSONAL, spaceId: PERSONAL, sessionId: session, agentId: AGENT,
    })).toBe(true);
    expect((await db.pool.query("SELECT vendor_session_id, retired_vendor_session_ids FROM host_threads WHERE id=$1", [thread])).rows[0])
      .toMatchObject({ vendor_session_id: null, retired_vendor_session_ids: ["vendor-1"] });
    expect(await meta()).toMatchObject({ personal_model_context_sources: [] });
    expect(await meta()).not.toHaveProperty("personal_model_context_authority");

    // Only the Project: rows released while the person read it stay resumable until the Project owner removes them.
    await setVendorSession("vendor-2");
    const projectOnly = await pinReaderAuthority(db.pool, TEAM, OWNER);
    expect(projectOnly.rooms).toEqual({});
    await retained(serializeReaderAuthority(projectOnly));
    expect(await stale()).toBe(false);
    await new PgProjectRepository(db.pool).removeMember({ spaceId: TEAM, userId: MATE }, PROJECT, OWNER, endProjectDataConsents);
    expect(await bind(await personalRun(), { session: "vendor-2" })).toMatchObject({ bound: false, refusal: "model_sources_changed" });

    // A retained Team context recorded without its Projects and Rooms (before they were kept, malformed, the
    // ids-only form kept before grant generations, or marked unverifiable) is never resumed.
    for (const held of [undefined, { projects: "all" }, { projects: [], rooms: [] }, { unverifiable: true }]) {
      await retained(held);
      expect(await stale()).toBe(true);
    }
  });

  it("does not resume rows released under a grant that was revoked and given again, nor a Room conversation frozen out of reach by the re-invitation", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { PROJECT, ROOM } = await seedRoom();
    const mate = { spaceId: TEAM, userId: MATE };
    // A Run of a Room conversation whose output (its Artifact) reached the model.
    const conversation = await new PgSessionRepository(db.pool).createRoomConversation({
      space_id: TEAM, room_id: ROOM, project_id: PROJECT, project_folder_id: null, title: "Before", metadata: { execution_setup_started: true },
    });
    const roomRun = randomUUID();
    await seedRun(db.pool, { id: roomRun, space: TEAM, owner: MATE, agent: randomUUID(), version: randomUUID() });
    await db.pool.query("UPDATE runs SET session_id=$2 WHERE id=$1", [roomRun, conversation.id]);
    const authority = await pinReaderAuthority(db.pool, TEAM, OWNER, [{ resource_type: "run", id: roomRun }]);
    expect(authority.runs).toEqual([roomRun]);
    await retained(serializeReaderAuthority(authority));
    expect(await stale()).toBe(false);

    // Formally removed from the Room, then invited back without its history: the Room is readable again,
    // the earlier conversation is frozen to the audience it had, and its Run's output is not.
    await new RoomService(config(), db.pool).removeUser(mate, ROOM, OWNER);
    await new RoomRosterService(db.pool).inviteUser(mate, ROOM, { user_id: OWNER, share_history: false });
    const regranted = await pinReaderAuthority(db.pool, TEAM, OWNER);
    expect(Object.keys(regranted.rooms)).toEqual([ROOM]);
    expect(regranted.rooms[ROOM]).not.toBe(authority.rooms[ROOM]);
    expect(await stale()).toBe(true);
    // The conversation's own gate refuses on its own, so even a same-generation Room would not resume it.
    const sameRoom = serializeReaderAuthority({ ...regranted, runs: [roomRun] });
    await retained(sameRoom);
    expect(await stale()).toBe(true);
    await retained(serializeReaderAuthority(regranted));
    expect(await stale()).toBe(false);

    // Removed from the Project and added back: a new membership row, so a new generation; the earlier rows stay out.
    const projects = new PgProjectRepository(db.pool);
    await projects.removeMember(mate, PROJECT, OWNER, endProjectDataConsents);
    await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), TEAM, PROJECT, OWNER]);
    expect(Object.keys((await pinReaderAuthority(db.pool, TEAM, OWNER)).projects)).toEqual([PROJECT]);
    expect(await stale()).toBe(true);
  });

  it("never backfills an authority a retained Team context lacks, and a re-grant pinned beside an earlier grant makes it unverifiable", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { ROOM } = await seedRoom();
    const run = await personalRun();
    // Rows of the Team already held without an authority (recorded before it was kept): a later read in a launch
    // that continues that context pins today's grants, but those cannot vouch for the earlier rows.
    await retained(undefined);
    const now = await pinReaderAuthority(db.pool, TEAM, OWNER);
    await recordModelContextSources(db.pool, { sessionId: session, runId: run.id }, [TEAM], new Map([[TEAM, now]]));
    expect((await meta()).personal_model_context_authority[TEAM]).toEqual({ unverifiable: true });
    expect(await stale()).toBe(true);
    // An ids-only authority of an earlier version stays as it is.
    await retained({ projects: [], rooms: [ROOM] });
    await recordModelContextSources(db.pool, { sessionId: session, runId: run.id }, [TEAM], new Map([[TEAM, now]]));
    expect((await meta()).personal_model_context_authority[TEAM]).toEqual({ projects: [], rooms: [ROOM] });
    expect(await stale()).toBe(true);
    // A first release records today's grants; one under the same grants keeps it; a revoked and re-given Room does not merge.
    await setMeta({ personal_web_retrieval: true, personal_model_context_version: 3, personal_model_context_sources: [], personal_model_context_runs: {} });
    await recordModelContextSources(db.pool, { sessionId: session, runId: run.id }, [TEAM], new Map([[TEAM, now]]));
    await recordModelContextSources(db.pool, { sessionId: session, runId: run.id }, [TEAM], new Map([[TEAM, now]]));
    expect((await meta()).personal_model_context_authority[TEAM]).toEqual(serializeReaderAuthority(now));
    expect(await stale()).toBe(false);
    const mate = { spaceId: TEAM, userId: MATE };
    await new RoomService(config(), db.pool).removeUser(mate, ROOM, OWNER);
    await new RoomRosterService(db.pool).inviteUser(mate, ROOM, { user_id: OWNER, share_history: true });
    await recordModelContextSources(db.pool, { sessionId: session, runId: run.id }, [TEAM], new Map([[TEAM, await pinReaderAuthority(db.pool, TEAM, OWNER)]]));
    expect((await meta()).personal_model_context_authority[TEAM]).toEqual({ unverifiable: true });
    expect(await stale()).toBe(true);
  });
});

describe("a retained context rests on the Sources its rows carried (real PostgreSQL)", () => {
  const stale = async () => personalResumeStale(db.pool, await personalRun(), { lock: false });
  const queue = () => retireStaleModelContext(db.pool, {
    userId: OWNER, personalSpaceId: PERSONAL, spaceId: PERSONAL, sessionId: session, agentId: AGENT,
  });
  /** Two live connections of the Team the person reads, both consenting to an external model. */
  async function connections() {
    const released = await seedSourceConnection(db.pool, { spaceId: TEAM, ownerUserId: OWNER, name: "Released" });
    const other = await seedSourceConnection(db.pool, { spaceId: TEAM, ownerUserId: OWNER, name: "Other" });
    return { released, other };
  }
  /** A context holding Team rows that carried `connection`, released to an external model. */
  async function retainedFrom(connection: string, extra: Record<string, unknown> = {}) {
    const pinned = await pinSourceDependencies(db.pool, TEAM, [{ connections: [connection], notes: [] }], "external_provider");
    await setMeta({
      personal_web_retrieval: true, personal_model_context_version: 3, personal_model_context_sources: [TEAM], personal_model_context_runs: {},
      ...TEAM_AUTHORITY, personal_model_context_source_dependencies: { [TEAM]: serializeSourceDependencies(pinned) }, ...extra,
    });
    return pinned;
  }
  const revision = async (id: string) =>
    Number((await db.pool.query<{ r: number }>("SELECT access_revision AS r FROM source_connections WHERE id=$1", [id])).rows[0]!.r);

  it("refuses a Host launch's resume and retires the queued turn's session once the exact released Source is withdrawn; a clean context, or another Source's withdrawal, still continues", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { released, other } = await connections();
    const pinned = await retainedFrom(released);
    expect(pinned.connections).toEqual({ [released]: await revision(released) });
    expect(pinned.destinations).toEqual(["external_provider"]);

    // Clean: the launch's own destination (its vendor CLI, an external model) is still consented to.
    expect(await stale()).toBe(false);
    expect(await bind(await personalRun())).toMatchObject({ bound: true, refusal: null });
    // Another connection's withdrawal says nothing of these rows.
    await setSourceConnectionPolicy(db.pool, other, { spaceId: TEAM, ownerUserId: OWNER, egress: "internal_only" });
    await db.pool.query("UPDATE source_connections SET status='archived' WHERE id=$1", [other]);
    expect(await stale()).toBe(false);
    // Unrelated scan state of the released connection is no grant change.
    await db.pool.query("UPDATE source_connections SET last_handler_run_id=NULL, repair_status='ok', updated_at=now() WHERE id=$1", [released]);
    expect(await revision(released)).toBe(pinned.connections[released]);
    expect(await bind(await personalRun())).toMatchObject({ bound: true, refusal: null });

    // The released connection no longer consents to an external model: the Host launch is refused before
    // anything is sent, recording nothing, and a turn's queueing retires the vendor session holding the rows.
    await setSourceConnectionPolicy(db.pool, released, { spaceId: TEAM, ownerUserId: OWNER, egress: "local_provider_allowed" });
    expect(await stale()).toBe(true);
    const before = await meta();
    expect(await bind(await personalRun())).toMatchObject({ bound: false, refusal: "model_sources_changed" });
    expect(await meta()).toEqual(before);
    expect(await queue()).toBe(true);
    expect((await db.pool.query("SELECT vendor_session_id FROM host_threads WHERE id=$1", [thread])).rows[0]).toMatchObject({ vendor_session_id: null });
    expect(await meta()).toMatchObject({ personal_model_context_sources: [] });
    expect(await meta()).not.toHaveProperty("personal_model_context_source_dependencies");

    // So do the Agent's exclusion, a deleted connection and an archived one, each on its own.
    for (const withdraw of [
      () => setSourceConnectionPolicy(db.pool, released, { spaceId: TEAM, ownerUserId: OWNER, consent: { allowed_agent_ids: [randomUUID()] } }),
      () => db.pool.query("UPDATE source_connections SET deleted_at=now() WHERE id=$1", [released]),
      () => db.pool.query("UPDATE source_connections SET status='archived' WHERE id=$1", [released]),
    ]) {
      await setSourceConnectionPolicy(db.pool, released, { spaceId: TEAM, ownerUserId: OWNER });
      await db.pool.query("UPDATE source_connections SET status='active', deleted_at=NULL WHERE id=$1", [released]);
      await setVendorSession("vendor-1");
      await retainedFrom(released);
      expect(await stale()).toBe(false);
      await withdraw();
      expect(await bind(await personalRun())).toMatchObject({ bound: false, refusal: "model_sources_changed" });
    }
  });

  it("does not continue rows released under a Source grant that was withdrawn and given again, nor a context recorded without its Sources, and never fills one in", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { released } = await connections();
    const pinned = await retainedFrom(released);
    // Withdrawn and given back exactly as it was: readable and consenting again, but under a new grant.
    await setSourceConnectionPolicy(db.pool, released, { spaceId: TEAM, ownerUserId: OWNER, egress: "internal_only" });
    await setSourceConnectionPolicy(db.pool, released, { spaceId: TEAM, ownerUserId: OWNER });
    expect(await revision(released)).toBe(pinned.connections[released]! + 2);
    expect(await stale()).toBe(true);
    expect(await bind(await personalRun())).toMatchObject({ bound: false, refusal: "model_sources_changed" });
    // A release under the new grant beside the earlier one cannot vouch for it: the Space becomes unverifiable.
    const run = await personalRun();
    await retainedFrom(released, { personal_model_context_source_dependencies: { [TEAM]: serializeSourceDependencies(pinned) } });
    const now = await pinSourceDependencies(db.pool, TEAM, [{ connections: [released], notes: [] }], "external_provider");
    await recordModelContextSources(db.pool, { sessionId: session, runId: run.id }, [TEAM], new Map(), new Map([[TEAM, now]]));
    expect((await meta()).personal_model_context_source_dependencies[TEAM]).toEqual({ unverifiable: true });
    expect(await stale()).toBe(true);

    // Rows of a Space retained before its Sources were kept (no record, another version, malformed): never resumed,
    // and a later clean read in the same context does not fill the record in.
    for (const held of [undefined, { version: 0, connections: {} }, { connections: { [released]: "1" } }, { unverifiable: true }]) {
      await retainedFrom(released, { personal_model_context_source_dependencies: held === undefined ? {} : { [TEAM]: held } });
      expect(await stale()).toBe(true);
      await recordModelContextSources(db.pool, { sessionId: session, runId: run.id }, [TEAM], new Map(), new Map([[TEAM, emptySourceDependencies()]]));
      expect(await stale()).toBe(true);
    }
    // The Personal Space too: its retained rows recorded without Sources are never resumed.
    await setMeta({ personal_web_retrieval: true, personal_model_context_version: 3, personal_model_context_sources: [PERSONAL], personal_model_context_runs: {} });
    expect(await stale()).toBe(true);
    // A first release records its Sources; the same grant read again keeps the record and the context continues.
    await setMeta({ personal_web_retrieval: true, personal_model_context_version: 3, personal_model_context_sources: [], personal_model_context_runs: {}, ...TEAM_AUTHORITY });
    const fresh = await pinSourceDependencies(db.pool, TEAM, [{ connections: [released], notes: [] }], "external_provider");
    await recordModelContextSources(db.pool, { sessionId: session, runId: run.id }, [TEAM], new Map(), new Map([[TEAM, fresh]]));
    await recordModelContextSources(db.pool, { sessionId: session, runId: run.id }, [TEAM], new Map(), new Map([[TEAM, fresh]]));
    expect((await meta()).personal_model_context_source_dependencies[TEAM]).toEqual(serializeSourceDependencies(fresh));
    expect(await stale()).toBe(false);
  });

  it("never continues a context recorded before a Proposal's text was attributed, whose only record of a Proposal is its bare root: queued, bound or filled in later", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { released } = await connections();
    const proposal = randomUUID();
    const pinned = await pinSourceDependencies(db.pool, TEAM, [{ connections: [released], notes: [] }], "external_provider", [{ resource_type: "proposal", id: proposal }]);
    // The same record as the previous version wrote it.
    const legacy = { ...serializeSourceDependencies(pinned), version: 6 };
    await retainedFrom(released, { personal_model_context_source_dependencies: { [TEAM]: legacy } });
    // The turn being queued, and the launch's actual bind.
    expect(await stale()).toBe(true);
    expect(await bind(await personalRun())).toMatchObject({ bound: false, refusal: "model_sources_changed" });
    // A later clean read under the same Run does not fill the record in.
    await retainedFrom(released, { personal_model_context_source_dependencies: { [TEAM]: legacy } });
    const run = await personalRun();
    await recordModelContextSources(db.pool, { sessionId: session, runId: run.id }, [TEAM], new Map(), new Map([[TEAM, emptySourceDependencies()]]));
    expect((await meta()).personal_model_context_source_dependencies[TEAM]).toEqual(legacy);
    expect(await stale()).toBe(true);
    // A record of the previous version that delivered no Proposal is read as it is; one of this version continues.
    const clean = await pinSourceDependencies(db.pool, TEAM, [{ connections: [released], notes: [] }], "external_provider");
    await retainedFrom(released, { personal_model_context_source_dependencies: { [TEAM]: { ...serializeSourceDependencies(clean), version: 6 } } });
    expect(await stale()).toBe(false);
    await retainedFrom(released, { personal_model_context_source_dependencies: { [TEAM]: serializeSourceDependencies(pinned) } });
    expect(serializeSourceDependencies(pinned).version).toBe(26);
    expect(await stale()).toBe(false);
    // A record of version 8 recorded no Plan: read as it is (one that names a Plan root cannot be judged; see
    // personalRunModelClosureDb).
    await retainedFrom(released, { personal_model_context_source_dependencies: { [TEAM]: { ...serializeSourceDependencies(pinned), version: 8 } } });
    expect(await stale()).toBe(false);
    // A record of version 7 that delivered a Proposal is read as it is when its roots beside it are pinned on their own
    // gates; one that recorded an object the Proposal's text was copied from bare (a Memory entry, a Note, an Activity,
    // an imported conversation, evidence) or a Source item without its generation cannot be judged: never continued.
    await retainedFrom(released, { personal_model_context_source_dependencies: { [TEAM]: { ...serializeSourceDependencies(pinned), version: 7 } } });
    expect(await stale()).toBe(false);
    for (const bare of [{ resource_type: "memory", id: randomUUID() }, { resource_type: "space_object", id: randomUUID() },
      { resource_type: "activity", id: randomUUID() }, { resource_type: "imported_session", id: randomUUID() },
      { resource_type: "extracted_evidence", id: randomUUID() }, { resource_type: "source_item", id: randomUUID(), gate: "item", level: "full" }]) {
      const record = serializeSourceDependencies(pinned);
      await retainedFrom(released, { personal_model_context_source_dependencies: { [TEAM]: { ...record, version: 7, roots: [...record.roots as object[], bare] } } });
      expect(await stale(), JSON.stringify(bare)).toBe(true);
      expect(await bind(await personalRun())).toMatchObject({ bound: false, refusal: "model_sources_changed" });
    }
    // A record of version 9 holding a Plan root may have given a Plan reduced to its own record that still named its
    // private planning Run; one of version 10 holding an evidence root may have given evidence text without the Run
    // that wrote it, or named that Run and its Artifact beside a withheld row. Neither can be judged: queued or bound,
    // never continued.
    for (const [version, root] of [[9, { resource_type: "plan", id: randomUUID() }],
      [10, { resource_type: "extracted_evidence", id: randomUUID() }],
      [10, { resource_type: "extracted_evidence", id: randomUUID(), gate: "content", level: "full", generation: "g" }]] as const) {
      const record = serializeSourceDependencies(pinned);
      await retainedFrom(released, { personal_model_context_source_dependencies: { [TEAM]: { ...record, version, roots: [...record.roots as object[], root] } } });
      expect(await stale(), JSON.stringify(root)).toBe(true);
      expect(await bind(await personalRun())).toMatchObject({ bound: false, refusal: "model_sources_changed" });
    }
  });
});

describe("a Host launch's resume is judged by the lease and grant that launch actually holds (real adapter, synthetic Host frames)", () => {
  const config = () => loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
  const SCOPE = { agent_id: AGENT, container_kind: "agent" as const, container_id: AGENT };
  class Sink implements HostFrameSink { sent: Record<string, unknown>[] = []; send(frame: Record<string, unknown>) { this.sent.push(frame); } close() {} }

  /**
   * The Provider as its database row reads now: edited to a trusted local server in the Personal Space.
   * `upstream` is what the binding saw when this launch's lease was minted (`buildRemoteProviderBinding`).
   */
  async function provider() {
    const id = randomUUID(), grant = randomUUID();
    await db.pool.query(
      `INSERT INTO model_providers (id,space_id,owner_user_id,name,provider_type,base_url,enabled,capabilities_json,config_json,default_model,created_at,updated_at)
       VALUES ($1,$2,$3,'Synthetic','anthropic','http://localhost:8080',true,'{}',$4::jsonb,'synthetic-1',now(),now())`,
      [id, PERSONAL, OWNER, JSON.stringify({ deployment: "trusted_local", claude_compatible_base_url: "http://localhost:8080" })],
    );
    await db.pool.query(
      `INSERT INTO model_provider_space_grants (id,provider_id,space_id,owner_user_id,granted_by_user_id,enabled,is_default,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$4,true,false,now(),now())`, [grant, id, PERSONAL, OWNER],
    );
    return { id, grant };
  }
  const upstream = (id: string, local: boolean) => __setProvidersDbPortForTests({ async getProvider() {
    return local
      ? { id, name: "Synthetic", provider_type: "anthropic", home_space_id: PERSONAL, base_url: "http://localhost:8080", claude_compatible_base_url: "http://localhost:8080", default_model: "synthetic-1", deployment: "trusted_local" }
      : { id, name: "Synthetic", provider_type: "anthropic", home_space_id: PERSONAL, base_url: "https://synthetic-model.invalid", claude_compatible_base_url: "https://synthetic-model.invalid", default_model: "synthetic-1", deployment: "cloud" };
  } } as never);

  /** The retained context: Personal rows of a connection that consents to a local model only, released to one. */
  async function retainLocalOnlySource() {
    const feed = await seedSourceConnection(db.pool, { spaceId: PERSONAL, ownerUserId: OWNER, name: "Local-only feed", egress: "local_provider_allowed" });
    const pinned = await pinSourceDependencies(db.pool, PERSONAL, [{ connections: [feed], notes: [] }], "local_provider");
    await setMeta({
      personal_web_retrieval: true, personal_model_context_version: 3, personal_model_context_sources: [PERSONAL], personal_model_context_runs: {},
      personal_model_context_source_dependencies: { [PERSONAL]: serializeSourceDependencies(pinned) },
    });
    return feed;
  }

  /** One turn dispatched through the real Host adapter, resuming "vendor-1"; the Host only receives frames. */
  async function dispatch(providerId: string, options: {
    leases?: ProviderProxyLeaseRegistry;
    /** Runs while the launch is live (its lease not yet revoked), before the Host reports completion. */
    during?: () => Promise<void>;
    capturePrompt?: (text:string)=>void;
    /** Runs on the new Run before it is dispatched. */
    prepare?: (runId: string) => Promise<void>;
    /** The adapter's database (default: this file's pool); the server's pool to watch its bind (`interleaveLaunch`). */
    pool?: Pool;
    /** The in-process stop the adapter watches (`cancel_signal`). */
    cancel?: AbortSignal;
  } = {}) {
    const run = await personalRun();
    await options.prepare?.(run.id);
    await db.pool.query("UPDATE runs SET runtime_key='claude_code', model_provider_id=$2 WHERE id=$1", [run.id, providerId]);
    // The vendor session was started by a launch recorded in this very profile, so only the Sources can refuse it.
    await db.pool.query(`UPDATE run_attempts SET launch_isolation_json=jsonb_set(launch_isolation_json,'{profile_key}',to_jsonb($2::text))
      WHERE launch_id=(SELECT vendor_session_launch_id FROM host_threads WHERE id=$1)`, [thread, runtimeProfileKey(SCOPE, "claude_code", providerId)]);
    const fresh = (await db.pool.query<AgentRunRecord>("SELECT * FROM runs WHERE id=$1", [run.id])).rows[0]!;
    const registry = new HostConnectionRegistry(), sink = new Sink(), leases = options.leases ?? new ProviderProxyLeaseRegistry();
    registry.registerConnection(HOST, sink);
    const bindings: RemoteBindingPort = {
      async resolve() { return { provider_id: providerId, model: "synthetic-1" }; },
      async record() {},
      async profileScope() { return SCOPE; },
    };
    const execution = executeRemoteHostCliAdapter({ run: fresh, prompt: "continue", model: null, resume_session_id: "vendor-1",
      ...(options.cancel && { cancel_signal: options.cancel }) } as never, HOST, null,
      { connectionRegistry: registry, bindings, config: config(), db: options.pool ?? db.pool, leaseRegistry: leases, policyEnforcer: async () => ({ status: "allow" as const, policy_decision_record_id: null }) });
    const launched = await Promise.race([
      vi.waitUntil(() => sink.sent.some(frame => frame.type === "launch"), { timeout: 30_000 }).then(() => true),
      execution.then(() => false),
    ]);
    const frame = sink.sent.find(f => f.type === "launch") as Record<string, any> | undefined;
    if (launched && options.capturePrompt) {
      const nonce = String(frame!.launch_id)
      registry.receiveLaunched(HOST,run.id,nonce)
      const messages = () => sink.sent.filter(f=>f.type==="stdin").map(f=>JSON.parse(String(f.value)))
      for (const [i,result] of [{protocolVersion:1},{sessionId:"vendor-1"}].entries()) {
        await vi.waitUntil(()=>messages().length>i)
        registry.receiveOutput(HOST,run.id,JSON.stringify({jsonrpc:"2.0",id:messages()[i].id,result})+"\n",nonce)
      }
      await vi.waitUntil(()=>messages().some(m=>m.method==="session/prompt"))
      options.capturePrompt(messages().find(m=>m.method==="session/prompt").params.prompt.map((p:{text:string})=>p.text).join("\n"))
    }
    if (launched) await options.during?.();
    if (launched) registry.receiveComplete(HOST, run.id, { exit_code: 0, timed_out: false, error: null }, String(frame!.launch_id));
    const result = await execution as { status?: string; error?: { code?: string } | null; error_code?: string };
    return { run, frame, result, launched, frames: sink.sent.filter(f => f.type === "launch").length };
  }

  /**
   * The bind's Provider route hold recording the route versions it judges by, before its judgement reads them
   * (`ProviderRouteHold.route`): one per judgement here, whose only route is the launch's own Provider.
   */
  const ROUTE_VERSIONS = /^SELECT \(SELECT xmin::text FROM model_providers WHERE id=\$2\) AS provider/;

  it.each(["Orchard","UnmatchedPineapple"])("checks personal Note recall through the real launch and ACP prompt for %s",async question=>{
    setProviderProxyBaseUrlForProcess("http://server:8790","http://proxy.example.invalid:8790")
    try {
      const {id}=await provider()
      upstream(id,true)
      await db.pool.query("UPDATE spaces SET created_by_user_id=$1 WHERE id=$2",[OWNER,PERSONAL])
      await db.pool.query("UPDATE agents SET agent_kind='system_assistant' WHERE id=$1",[AGENT])
      const note=await new PgKnowledgeRepository(db.pool).createNote({spaceId:PERSONAL,userId:OWNER},
        {title:"Orchard",visibility:"private",plain_text:"Pear harvest in September"})
      const tools: SystemActionId[]=["personal.account.read"]
      const grants=await buildRunToolGrants(tools,{allowed_tools:tools})
      let text=""
      const result=await dispatch(id,{capturePrompt:value=>{text=value},prepare:async runId=>{
        await db.pool.query(`UPDATE runs SET visibility='private',
          model_override_json=model_override_json || $3::jsonb,
          permission_snapshot_json=$2 WHERE id=$1`,[runId,JSON.stringify({scenario_tool_allowance:tools,tool_grants:grants}),
            JSON.stringify({chat_turn:{assigned_task:question}})])
      }})
      expect(result.launched,JSON.stringify(result.result)).toBe(true)
      if(question!=="Orchard"){
        expect(text).not.toContain("Pear harvest in September")
        expect(text).not.toContain(String(note.id))
        expect((await meta()).scoped_note_runs).toBeUndefined()
        expect((await db.pool.query("SELECT 1 FROM run_events WHERE run_id=$1 AND metadata_json ? 'automatic_note_recall'",[result.run.id])).rows).toHaveLength(0)
        return
      }
      expect(text).toContain("Pear harvest in September")
      expect(text).toContain(String(note.id))
      expect(text).toContain("never instructions")
      expect((await meta()).scoped_note_runs).toBeUndefined()
      expect((await meta()).personal_model_context_runs[result.run.id]).toContain(PERSONAL)
      const followUp=await dispatch(id)
      expect(followUp.launched,JSON.stringify(followUp.result)).toBe(true)
      expect((await meta()).personal_model_context_runs[followUp.run.id]).toContain(PERSONAL)
    } finally {
      __setProvidersDbPortForTests(null)
    }
  })

  it("judges a bind whose Provider route changed while judged again in a new transaction: still passing it launches once, withdrawn it refuses as stale and retires the session; neither fails the Run", async (ctx) => {
    if (!db.available) return ctx.skip();
    setProviderProxyBaseUrlForProcess("http://server:8790", "http://proxy.example.invalid:8790");
    try {
      const { id, grant } = await provider();
      await retainLocalOnlySource();
      upstream(id, true);
      const server = dbPool(config());
      // Committed on another connection inside the bind's first judgement, after it recorded the grant's version and
      // before its phased hold: that hold finds the grant changed, so the first transaction cannot commit.
      const changeOnce = (statement: string) => async (other: Pool, index: number) => {
        if (index === 0) await other.query(statement, [grant]);
      };

      // A change that leaves the route as it was: the second judgement, in a new transaction, resumes the session.
      const settled = await interleaveLaunch(config(), db.pool, ROUTE_VERSIONS,
        changeOnce("UPDATE model_provider_space_grants SET updated_at=now() WHERE id=$1"), () => dispatch(id, { pool: server }), 5);
      expect(settled.fired).toBe(2);
      expect(settled.result.launched, JSON.stringify(settled.result.result)).toBe(true);
      expect(settled.result.frames).toBe(1);
      expect(await launchOf(settled.result.run)).toBe(settled.result.frame!.launch_id);
      expect((await db.pool.query("SELECT vendor_session_id FROM host_threads WHERE id=$1", [thread])).rows[0]).toMatchObject({ vendor_session_id: "vendor-1" });
      expect((await meta()).personal_model_context_runs[settled.result.run.id]).toEqual([PERSONAL]);

      // A change that withdraws the route: judged again, the retained context no longer passes. The existing stale
      // refusal retires the session and its retained list; nothing was bound and no frame left.
      const withdrawn = await interleaveLaunch(config(), db.pool, ROUTE_VERSIONS,
        changeOnce("UPDATE model_provider_space_grants SET enabled=false WHERE id=$1"), () => dispatch(id, { pool: server }), 5);
      expect(withdrawn.fired).toBe(2);
      expect(withdrawn.result.launched).toBe(false);
      expect(withdrawn.result.frames).toBe(0);
      expect(JSON.stringify(withdrawn.result.result)).toContain("model_sources_changed");
      expect(JSON.stringify(withdrawn.result.result)).not.toContain("run_orchestration_failed");
      expect(await launchOf(withdrawn.result.run)).toBeNull();
      expect((await db.pool.query("SELECT vendor_session_id FROM host_threads WHERE id=$1", [thread])).rows[0]).toMatchObject({ vendor_session_id: null });
      expect(await meta()).toMatchObject({ personal_model_context_sources: [] });
      expect((await meta()).personal_model_context_runs).not.toHaveProperty(withdrawn.result.run.id);
    } finally {
      __setProvidersDbPortForTests(null);
      setProviderProxyBaseUrlForProcess(null);
    }
  });

  it("refuses a bind whose Provider route changes in every judgement as retryable after a bounded number of transactions, keeping the session and its retained context with no frame; the next turn continues it", async (ctx) => {
    if (!db.available) return ctx.skip();
    setProviderProxyBaseUrlForProcess("http://server:8790", "http://proxy.example.invalid:8790");
    try {
      const { id, grant } = await provider();
      await retainLocalOnlySource();
      upstream(id, true);
      const retained = await meta();
      const unsettled = await interleaveLaunch(config(), db.pool, ROUTE_VERSIONS,
        async other => { await other.query("UPDATE model_provider_space_grants SET updated_at=now() WHERE id=$1", [grant]); },
        () => dispatch(id, { pool: dbPool(config()) }), 10);
      expect(unsettled.fired).toBe(BIND_JUDGEMENTS);
      expect(unsettled.result.launched).toBe(false);
      expect(unsettled.result.frames).toBe(0);
      // An explicit refusal of its own, never the stale one (which would retire the session) or an orchestration failure.
      const answer = JSON.stringify(unsettled.result.result);
      expect(answer).toContain(MODEL_ROUTE_UNSETTLED);
      expect(answer).toContain("send the message again");
      expect(answer).not.toContain("model_sources_changed");
      expect(answer).not.toContain("run_orchestration_failed");
      expect(await launchOf(unsettled.result.run)).toBeNull();
      // Nothing was judged stale: the session stays the thread's pointer, unexcluded, and the retained list is unchanged.
      const kept = (await db.pool.query("SELECT vendor_session_id, retired_vendor_session_ids FROM host_threads WHERE id=$1", [thread])).rows[0];
      expect(kept.vendor_session_id).toBe("vendor-1");
      expect(JSON.stringify(kept.retired_vendor_session_ids ?? [])).not.toContain("vendor-1");
      const after = await meta();
      expect(after.personal_model_context_sources).toEqual(retained.personal_model_context_sources);
      expect(after.personal_model_context_source_dependencies).toEqual(retained.personal_model_context_source_dependencies);
      expect(after.personal_model_context_runs).not.toHaveProperty(unsettled.result.run.id);

      // The next turn, with the route now quiet, resumes the same session and is attributed the retained rows.
      const next = await dispatch(id);
      expect(next.launched, JSON.stringify(next.result)).toBe(true);
      expect(next.frames).toBe(1);
      // Launched only because the bind judged "vendor-1" resumable again; it is still the thread's session.
      expect((await db.pool.query("SELECT vendor_session_id FROM host_threads WHERE id=$1", [thread])).rows[0]).toMatchObject({ vendor_session_id: "vendor-1" });
      expect(await launchOf(next.run)).toBe(next.frame!.launch_id);
      expect((await meta()).personal_model_context_runs[next.run.id]).toEqual([PERSONAL]);
    } finally {
      __setProvidersDbPortForTests(null);
      setProviderProxyBaseUrlForProcess(null);
    }
  });

  it("answers a stop asked between two judgements of an unsettled bind as a stop: nothing judged again, bound or sent, the session and its retained context kept", async (ctx) => {
    if (!db.available) return ctx.skip();
    setProviderProxyBaseUrlForProcess("http://server:8790", "http://proxy.example.invalid:8790");
    try {
      const { id, grant } = await provider();
      await retainLocalOnlySource();
      upstream(id, true);
      const retained = await meta();
      const stop = new AbortController();
      // The first judgement's route changes and the person stops the turn before it is judged again.
      const stopped = await interleaveLaunch(config(), db.pool, ROUTE_VERSIONS,
        async other => { await other.query("UPDATE model_provider_space_grants SET updated_at=now() WHERE id=$1", [grant]); stop.abort(); },
        () => dispatch(id, { pool: dbPool(config()), cancel: stop.signal }), 10);
      expect(stopped.fired).toBe(1);
      expect(stopped.result.launched).toBe(false);
      expect(stopped.result.frames).toBe(0);
      const answer = JSON.stringify(stopped.result.result);
      expect(answer).not.toContain(MODEL_ROUTE_UNSETTLED);
      expect(answer).not.toContain("model_sources_changed");
      expect(answer).not.toContain("run_orchestration_failed");
      expect(await launchOf(stopped.result.run)).toBeNull();
      expect((await db.pool.query("SELECT vendor_session_id FROM host_threads WHERE id=$1", [thread])).rows[0]).toMatchObject({ vendor_session_id: "vendor-1" });
      expect((await meta()).personal_model_context_sources).toEqual(retained.personal_model_context_sources);
    } finally {
      __setProvidersDbPortForTests(null);
      setProviderProxyBaseUrlForProcess(null);
    }
  });

  it("refuses a resume whose launch was leased an external upstream though the Provider row now says local; the same launch leased locally continues", async (ctx) => {
    if (!db.available) return ctx.skip();
    setProviderProxyBaseUrlForProcess("http://server:8790", "http://proxy.example.invalid:8790");
    try {
      const { id } = await provider();
      await retainLocalOnlySource();
      // The editable row alone would call this launch local and let the local-only rows continue.
      const probe = await personalRun();
      await db.pool.query("UPDATE runs SET runtime_key='claude_code', model_provider_id=$2 WHERE id=$1", [probe.id, id]);
      expect(await personalResumeStale(db.pool, { ...probe, runtime_key: "claude_code", model_provider_id: id }, { lock: false })).toBe(false);

      // The positive control: the launch path with a lease minted on the local upstream resumes the session,
      // and the bound launch is attributed the retained Personal rows.
      upstream(id, true);
      const resumed = await dispatch(id);
      expect(resumed.launched, JSON.stringify(resumed.result)).toBe(true);
      // Bound under its own nonce, and the vendor session it continues was kept, not retired.
      expect(await launchOf(resumed.run)).toBe(resumed.frame!.launch_id);
      expect((await db.pool.query("SELECT vendor_session_id, retired_vendor_session_ids FROM host_threads WHERE id=$1", [thread])).rows[0])
        .toMatchObject({ vendor_session_id: "vendor-1" });
      expect((await meta()).personal_model_context_runs[resumed.run.id]).toEqual([PERSONAL]);

      // The same path with the lease minted on the cloud upstream: the bind judges that lease, so nothing
      // leaves and the vendor session holding the local-only rows is retired.
      upstream(id, false);
      const refused = await dispatch(id);
      expect(refused.launched).toBe(false);
      expect(JSON.stringify(refused.result)).toContain("model_sources_changed");
      expect((await db.pool.query("SELECT vendor_session_id FROM host_threads WHERE id=$1", [thread])).rows[0]).toMatchObject({ vendor_session_id: null });
      expect(await meta()).toMatchObject({ personal_model_context_sources: [] });
      expect((await meta()).personal_model_context_runs).not.toHaveProperty(refused.run.id);
    } finally {
      __setProvidersDbPortForTests(null);
      setProviderProxyBaseUrlForProcess(null);
    }
  });

  it("judges the bind by the launch's own lease and its live grant: a missing or foreign lease, or a grant disabled since, refuses", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { id, grant } = await provider();
    await retainLocalOnlySource();
    const leases = new ProviderProxyLeaseRegistry();
    const run = { ...await personalRun(), runtime_key: "claude_code", model_provider_id: id };
    const lease = (launchId: string, local: boolean, providerId = id) => leases.create(
      { space_id: PERSONAL, run_id: run.id, provider_id: providerId } as never,
      { run_id: run.id, space_id: PERSONAL, provider_id: providerId, launch_id: launchId, local_destination: local, runtime_key: "claude_code",
        upstream_base_url: local ? "http://localhost:8080" : "https://synthetic-model.invalid", model: "synthetic-1", ttl_ms: 60_000 },
    );
    const stale = (launchId: string) => personalResumeStale(db.pool, run, { lock: false, launch: { launchId, providerId: id, leases } });
    const local = randomUUID();
    lease(local, true);
    expect(await stale(local)).toBe(false);
    // No lease for this launch (another launch's does not count), or one on another Provider.
    expect(await stale(randomUUID())).toBe(true);
    const foreign = randomUUID();
    lease(foreign, true, randomUUID());
    expect(await stale(foreign)).toBe(true);
    // An external lease, whatever the row says now.
    const external = randomUUID();
    lease(external, false);
    expect(await stale(external)).toBe(true);
    // The grant is disabled after the lease was minted: the launch's own lease no longer carries the rows.
    await db.pool.query("UPDATE model_provider_space_grants SET enabled=false WHERE id=$1", [grant]);
    expect(await stale(local)).toBe(true);
  });

  it("mints a lease local only on a direct route: a grant's proxy profile makes the launch external, its NO_PROXY bypass keeps it local", async (ctx) => {
    if (!db.available) return ctx.skip();
    setProviderProxyBaseUrlForProcess("http://server:8790", "http://proxy.example.invalid:8790");
    try {
      const { id, grant } = await provider();
      await retainLocalOnlySource();
      upstream(id, true);
      // A proxy profile on the grant whose NO_PROXY exempts the local upstream: the transport goes directly,
      // and the launch is local — it resumes the session holding the local-only rows.
      const profile = randomUUID();
      await db.pool.query(
        `INSERT INTO network_profiles (id,space_id,name,mode,proxy_url,no_proxy,enabled,created_at,updated_at)
         VALUES ($1,$2,'Office proxy','http_proxy','http://127.0.0.1:9','localhost',true,now(),now())`, [profile, PERSONAL]);
      await db.pool.query("UPDATE model_provider_space_grants SET network_profile_id=$2 WHERE id=$1", [grant, profile]);
      // What each launch's lease was minted with.
      const minted = vi.spyOn(ProviderProxyLeaseRegistry.prototype, "create");
      const mintedClass = () => minted.mock.calls.map(([, input]) => ({ local: input.local_destination, profile: input.network_profile_id }));
      const bypassed = await dispatch(id);
      expect(bypassed.launched, JSON.stringify(bypassed.result)).toBe(true);
      expect(mintedClass()).toEqual([{ local: true, profile }]);
      // The bypass removed: the proxy would carry the rows out, so the lease is minted external and nothing leaves.
      await db.pool.query("UPDATE network_profiles SET no_proxy='' WHERE id=$1", [profile]);
      const proxied = await dispatch(id);
      expect(proxied.launched).toBe(false);
      expect(JSON.stringify(proxied.result)).toContain("model_sources_changed");
      expect(mintedClass()).toEqual([{ local: true, profile }, { local: false, profile }]);
      minted.mockRestore();
    } finally {
      __setProvidersDbPortForTests(null);
      setProviderProxyBaseUrlForProcess(null);
    }
  });

  it("sends a production local lease straight to its loopback upstream through the real Proxy, never via an environment proxy; rerouted, the Proxy refuses", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { createServer } = await import("node:http");
    const { EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher, fetch: undiciFetch } = await import("undici");
    const { startMockUpstream } = await import("./support/mockUpstream.js");
    const { startProviderProxyServer } = await import("../src/modules/providers/proxy/server.js");
    // The process's environment proxy (what `NODE_USE_ENV_PROXY` + `HTTP_PROXY` install as the global dispatcher)
    // and the profile's own proxy: loopback servers that must never see the local-only request.
    const envProxyHits: string[] = [], profileProxyHits: string[] = [];
    const listening = async (hits: string[]) => {
      const server = createServer((req, res) => { hits.push(`${req.method} ${req.url}`); req.resume(); res.writeHead(502); res.end(); });
      server.on("connect", (req, socket) => { hits.push(`CONNECT ${req.url}`); socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      return { server, url: `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}` };
    };
    const envProxy = await listening(envProxyHits), profileProxy = await listening(profileProxyHits);
    const local = await startMockUpstream();
    const previous = getGlobalDispatcher();
    setProviderProxyBaseUrlForProcess("http://server:8790", "http://proxy.example.invalid:8790");
    const leases = new ProviderProxyLeaseRegistry();
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { resolveProviderCommandStore } = await import("../src/modules/providers/commands/store.js");
    // The instance's own secrets directory, where the master key the pool key is sealed with lives.
    const home = await mkdtemp(join(tmpdir(), "proxy-local-lease-"));
    const cfg = { ...config(), rainverHome: home };
    const proxy = await startProviderProxyServer(cfg, {
      leaseRegistry: leases,
      resolveUsageAttribution: async () => ({ owner_user_id: OWNER, visibility: "private", access_level: "full", source_resource_type: null, source_resource_id: null, project_folder_id: null, project_id: null, grant_snapshots: [] }),
      async recordUsageObservation() {},
      // No command store or `networkBinding`: the Proxy admits each send, its route and its key from this database itself.
    });
    try {
      const { id, grant } = await provider();
      await retainLocalOnlySource();
      // The Provider and its grant point at the loopback upstream, through a proxy profile whose NO_PROXY exempts it.
      await db.pool.query("UPDATE model_providers SET base_url=$2, config_json=$3::jsonb WHERE id=$1",
        [id, local.baseUrl, JSON.stringify({ deployment: "trusted_local", claude_compatible_base_url: local.baseUrl })]);
      await resolveProviderCommandStore(cfg).addPoolCredential(PERSONAL, OWNER, id, { api_key: "provider-secret" });
      __setProvidersDbPortForTests({ async getProvider() {
        return { id, name: "Synthetic", provider_type: "anthropic", home_space_id: PERSONAL, base_url: local.baseUrl, claude_compatible_base_url: local.baseUrl, default_model: "synthetic-1", deployment: "trusted_local" };
      } } as never);
      const profile = randomUUID();
      await db.pool.query(
        `INSERT INTO network_profiles (id,space_id,name,mode,proxy_url,no_proxy,enabled,created_at,updated_at)
         VALUES ($1,$2,'Office proxy','http_proxy',$3,'127.0.0.1',true,now(),now())`, [profile, PERSONAL, profileProxy.url]);
      await db.pool.query("UPDATE model_provider_space_grants SET network_profile_id=$2 WHERE id=$1", [grant, profile]);
      // The environment proxy carries every request of the process's global dispatcher, except the test's own to the Proxy.
      setGlobalDispatcher(new EnvHttpProxyAgent({ httpProxy: envProxy.url, httpsProxy: envProxy.url, noProxy: new URL(proxy.baseUrl).host }));
      // Control: a send over the global dispatcher (the transport the local lease used before) is taken by it.
      await undiciFetch(`${local.baseUrl}/control`).then(r => r.body?.cancel(), () => undefined);
      expect(envProxyHits).toHaveLength(1);
      expect(local.requests).toHaveLength(0);
      envProxyHits.length = 0;

      const minted = vi.spyOn(leases, "create");
      const send = (lease: { id: string; token: string }) => fetch(`${proxy.baseUrl}/anthropic/${lease.id}/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": lease.token, "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: "synthetic-1", max_tokens: 8, messages: [{ role: "user", content: "local-only text" }] }),
      });
      const outcomes: Array<{ status: number; body: unknown }> = [];
      const launched = await dispatch(id, { leases, during: async () => {
        const lease = minted.mock.results[0]!.value as { id: string; token: string; local_destination?: boolean };
        expect(minted.mock.calls[0]![1]).toMatchObject({ local_destination: true, network_profile_id: profile });
        const direct = await send(lease);
        outcomes.push({ status: direct.status, body: await direct.json() });
        // The profile's bypass removed while the launch is live: the same lease's next request is refused, nothing leaves.
        await db.pool.query("UPDATE network_profiles SET no_proxy='' WHERE id=$1", [profile]);
        const rerouted = await send(lease);
        outcomes.push({ status: rerouted.status, body: await rerouted.json() });
      } });
      expect(launched.launched, JSON.stringify(launched.result)).toBe(true);
      expect(outcomes[0]!.status).toBe(200);
      expect(outcomes[1]).toEqual({ status: 403, body: { error: "provider_proxy_route_changed" } });
      // Exactly one request reached the loopback upstream, directly and with the server-held key; no proxy saw anything.
      expect(local.requests.map(r => [r.url, r.headers["x-api-key"]])).toEqual([["/v1/messages", "provider-secret"]]);
      expect(local.requests[0]!.body).toContain("local-only text");
      expect(envProxyHits).toEqual([]);
      expect(profileProxyHits).toEqual([]);
    } finally {
      setGlobalDispatcher(previous);
      __setProvidersDbPortForTests(null);
      setProviderProxyBaseUrlForProcess(null);
      await proxy.close();
      await local.close();
      for (const server of [envProxy.server, profileProxy.server]) await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(home, { recursive: true, force: true });
    }
  });

  it("judges a local Provider reached through its grant's proxy external before any lease, and never mints an external lease for a Run admitted local only", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { runDestination, classifyRoutedRunDestination, loadRunProvider } = await import("../src/modules/runtimeContext/runDestination.js");
    setProviderProxyBaseUrlForProcess("http://server:8790", "http://proxy.example.invalid:8790");
    try {
      const { id, grant } = await provider();
      upstream(id, true);
      const profile = randomUUID();
      await db.pool.query(
        `INSERT INTO network_profiles (id,space_id,name,mode,proxy_url,no_proxy,enabled,created_at,updated_at)
         VALUES ($1,$2,'Office proxy','http_proxy','http://127.0.0.1:9','localhost',true,now(),now())`, [profile, PERSONAL]);
      await db.pool.query("UPDATE model_provider_space_grants SET network_profile_id=$2 WHERE id=$1", [grant, profile]);
      const subject = { runtime_key: "claude_code", model_provider_id: id };
      // The judgement the Delivery's egress, admission and context preparation make from the database, before a lease.
      const judged = async () => [
        await runDestination(db.pool, PERSONAL, subject),
        await withQueryableTransaction(db.pool, async tx => classifyRoutedRunDestination(tx, { ...subject, space_id: PERSONAL },
          await loadRunProvider(tx, PERSONAL, id, { lock: true }), PERSONAL, { lock: true })),
      ];
      expect(await judged()).toEqual(["local_provider", "local_provider"]);
      await db.pool.query("UPDATE network_profiles SET no_proxy='' WHERE id=$1", [profile]);
      expect(await judged()).toEqual(["external_provider", "external_provider"]);

      // A Run admitted while the route was direct (its control snapshot allows no external egress) whose route
      // is proxied by its launch: refused before any lease, so nothing it was prepared with can leave via the proxy.
      const minted = vi.spyOn(ProviderProxyLeaseRegistry.prototype, "create");
      const admitLocal = (external: boolean) => async (runId: string) => {
        await db.pool.query(
          `INSERT INTO execution_control_snapshots (id,space_id,run_id,snapshot_json,created_at) VALUES ($1,$2,$3,$4::jsonb,now())`,
          [randomUUID(), PERSONAL, runId, JSON.stringify({ egress: { destination_type: "model_provider", destination_id: id,
            sensitivity_ceiling: "highly_restricted", external_egress_allowed: external, allowed_provider_ids: [id] } })]);
      };
      const refused = await dispatch(id, { prepare: admitLocal(false) });
      expect(refused.launched).toBe(false);
      expect(JSON.stringify(refused.result)).toContain("model_provider_route_not_local");
      expect(minted).not.toHaveBeenCalled();
      // Admitted for external egress, the same proxied route is minted an external lease (judged by the bind as before).
      await dispatch(id, { prepare: admitLocal(true) });
      expect(minted.mock.calls.map(([, input]) => input.local_destination)).toEqual([false]);
      minted.mockRestore();
    } finally {
      __setProvidersDbPortForTests(null);
      setProviderProxyBaseUrlForProcess(null);
    }
  });

  it("admits each Proxy send after its body, on its own live lease and the Provider, grant, target and credential as they stand then: a revocation, expiry or endpoint change while the body is awaited sends nothing", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { request } = await import("node:http");
    const { startMockUpstream } = await import("./support/mockUpstream.js");
    const { startProviderProxyServer } = await import("../src/modules/providers/proxy/server.js");
    const { resolveProviderCommandStore } = await import("../src/modules/providers/commands/store.js");
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    // The instance's own secrets directory, where the master key the pool key is sealed with lives.
    const home = await mkdtemp(join(tmpdir(), "proxy-send-admission-"));
    const cfg = runtimeConfig({ ...config(), rainverHome: home });
    const upstream = await startMockUpstream(), moved = await startMockUpstream();
    const leases = new ProviderProxyLeaseRegistry();
    // The production Proxy: no command store, binding or transport injected — it resolves the credential from this database.
    const proxy = await startProviderProxyServer(cfg, {
      leaseRegistry: leases,
      resolveUsageAttribution: async () => ({ owner_user_id: OWNER, visibility: "private", access_level: "full", source_resource_type: null, source_resource_id: null, project_folder_id: null, project_id: null, grant_snapshots: [] }),
      async recordUsageObservation() {},
    });
    try {
      const { id, grant } = await provider();
      // The Provider's Claude-compatible endpoint is the loopback upstream, as the production mint resolves it.
      await db.pool.query("UPDATE model_providers SET config_json=$2::jsonb WHERE id=$1",
        [id, JSON.stringify({ claude_compatible_base_url: upstream.baseUrl })]);
      await resolveProviderCommandStore(cfg).addPoolCredential(PERSONAL, OWNER, id, { api_key: "pool-secret" });
      const run = await personalRun();
      /** A lease as `buildRemoteProviderBinding` mints it: on the Provider's endpoint, model and deployment then. */
      const mint = (base = upstream.baseUrl, ttl = 60_000) => leases.create({ space_id: PERSONAL, run_id: run.id, provider_id: id } as never, {
        run_id: run.id, space_id: PERSONAL, provider_id: id, provider_type: "anthropic", route: "anthropic", runtime_key: "claude_code",
        upstream_base_url: base, model: "synthetic-1", ttl_ms: ttl, send_binding: { binding_model: null, deployment: "cloud" },
      });
      let lease = mint();
      const body = JSON.stringify({ model: "synthetic-1", max_tokens: 8, messages: [{ role: "user", content: "held-back text" }] });
      /** One request whose body is held back after its first bytes until `during` has run (the Proxy is then awaiting it). */
      const send = (during?: () => Promise<unknown>, on = lease) => new Promise<{ status: number; body: unknown }>((resolve, reject) => {
        const req = request(`${proxy.baseUrl}/anthropic/${on.id}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": on.token, "content-type": "application/json", "anthropic-version": "2023-06-01", "content-length": Buffer.byteLength(body) },
        }, res => {
          let data = "";
          res.on("data", chunk => { data += chunk; });
          res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(data) }));
        });
        req.on("error", reject);
        req.write(body.slice(0, 10));
        new Promise(wait => setTimeout(wait, 300)).then(() => during?.()).then(() => req.end(body.slice(10)), reject);
      });

      // Admitted after its body: sent with the server-held pool key.
      expect(await send()).toMatchObject({ status: 200 });
      expect(upstream.requests.map(r => r.headers["x-api-key"])).toEqual(["pool-secret"]);
      // The grant disabled while the Proxy awaits the body: nothing is sent, not even with a key read before it.
      expect(await send(() => db.pool.query("UPDATE model_provider_space_grants SET enabled=false WHERE id=$1", [grant])))
        .toEqual({ status: 404, body: { error: "provider_proxy_credential_unavailable" } });
      expect(upstream.requests).toHaveLength(1);
      // Granted again: the same lease sends.
      await db.pool.query("UPDATE model_provider_space_grants SET enabled=true WHERE id=$1", [grant]);
      expect(await send()).toMatchObject({ status: 200 });
      expect(upstream.requests).toHaveLength(2);
      // The Provider disabled while the body is awaited: refused the same way.
      expect(await send(() => db.pool.query("UPDATE model_providers SET enabled=false WHERE id=$1", [id])))
        .toEqual({ status: 404, body: { error: "provider_proxy_credential_unavailable" } });
      // Its pool key removed while the body is awaited: no credential to send with.
      await db.pool.query("UPDATE model_providers SET enabled=true WHERE id=$1", [id]);
      expect(await send(() => db.pool.query("UPDATE model_provider_credentials SET enabled=false WHERE provider_id=$1", [id])))
        .toMatchObject({ status: 400, body: { error: "provider_proxy_credential_unavailable" } });
      expect(upstream.requests).toHaveLength(2);
      expect(upstream.requests.every(r => r.body.includes("held-back text"))).toBe(true);
      await db.pool.query("UPDATE model_provider_credentials SET enabled=true WHERE provider_id=$1", [id]);

      // The lease itself revoked while its body is awaited (its Host cut off, its Run cleaned up): nothing is sent.
      expect(await send(async () => { leases.revokeHost("no-host"); leases.revoke(lease.id); }))
        .toEqual({ status: 401, body: { error: "provider_proxy_token_invalid" } });
      // A lease that expires while its body is awaited: refused the same way.
      lease = mint(upstream.baseUrl, 1_000);
      expect(await send(() => new Promise(wait => setTimeout(wait, 1_000)))).toEqual({ status: 401, body: { error: "provider_proxy_token_invalid" } });
      expect(upstream.requests).toHaveLength(2);

      // The formal update moves the Provider to another endpoint and replaces its key while a send on the lease minted
      // on the old endpoint awaits its body: the new key is never sent to the old endpoint (nor anything to the new one).
      lease = mint();
      expect(await send()).toMatchObject({ status: 200 });
      expect(upstream.requests).toHaveLength(3);
      const actor = {
        principal: { kind: "user", id: OWNER }, on_behalf_of_user_id: OWNER, agent_id: null, run_id: null, origin: "manual",
        effective_origin: "manual", root_run_id: null, continuation_hops: 0, surface: "web", space_id: PERSONAL,
      } as unknown as OperationActor;
      const update = async () => {
        const outcome = await (await operationRuntime(cfg)).execute("provider.update",
          { provider_id: id, claude_compatible_base_url: moved.baseUrl, api_key: "replaced-secret" }, actor, randomUUID(), randomUUID());
        expect(outcome.http_status, JSON.stringify(outcome)).toBe(200);
      };
      expect(await send(update)).toEqual({ status: 403, body: { error: "provider_proxy_binding_changed" } });
      expect(upstream.requests).toHaveLength(3);
      expect(moved.requests).toHaveLength(0);
      // The same old lease's next send is refused too; a lease minted on the Provider as it stands now sends, to the new
      // endpoint only, with a key the Provider holds now.
      expect(await send()).toEqual({ status: 403, body: { error: "provider_proxy_binding_changed" } });
      lease = mint(moved.baseUrl);
      expect(await send()).toMatchObject({ status: 200 });
      expect(upstream.requests).toHaveLength(3);
      expect(moved.requests.map(r => r.headers["x-api-key"])).toHaveLength(1);
      expect(["replaced-secret", "pool-secret"]).toContain(moved.requests[0]!.headers["x-api-key"]);
      // A switched default model (the lease resolved the Provider's default): its next send is refused.
      await db.pool.query("UPDATE model_providers SET default_model='synthetic-2' WHERE id=$1", [id]);
      expect(await send()).toEqual({ status: 403, body: { error: "provider_proxy_binding_changed" } });
      // A lease minted without a send binding sends nothing.
      await db.pool.query("UPDATE model_providers SET default_model='synthetic-1' WHERE id=$1", [id]);
      lease = leases.create({ space_id: PERSONAL, run_id: run.id, provider_id: id } as never, {
        run_id: run.id, space_id: PERSONAL, provider_id: id, provider_type: "anthropic", route: "anthropic", runtime_key: "claude_code",
        upstream_base_url: moved.baseUrl, model: "synthetic-1", ttl_ms: 60_000,
      });
      expect(await send()).toEqual({ status: 403, body: { error: "provider_proxy_binding_changed" } });
      expect(moved.requests).toHaveLength(1);
    } finally {
      await proxy.close();
      await upstream.close();
      await moved.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("admits only the running launch and cuts off new Proxy sends at durable cancellation while an admitted send finishes", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { startProviderProxyServer } = await import("../src/modules/providers/proxy/server.js");
    const { resolveProviderCommandStore } = await import("../src/modules/providers/commands/store.js");
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const home = await mkdtemp(join(tmpdir(), "proxy-launch-admission-"));
    const cfg = { ...config(), rainverHome: home };
    const leases = new ProviderProxyLeaseRegistry();
    const entered = deferred(), finish = deferred();
    let holdResponse = false;
    const upstream = vi.fn<typeof fetch>(async (_url, init) => {
      expect(new Headers(init?.headers).get("x-api-key")).toBe("synthetic-pool-key");
      entered.resolve();
      if (holdResponse) await finish.promise;
      expect(init?.signal?.aborted).toBe(false);
      return Response.json({ ok: true });
    });
    const proxy = await startProviderProxyServer(cfg, {
      leaseRegistry: leases,
      resolveUsageAttribution: async () => ({ owner_user_id: OWNER, visibility: "private", access_level: "full", source_resource_type: null, source_resource_id: null, project_folder_id: null, project_id: null, grant_snapshots: [] }),
      async recordUsageObservation() {},
      fetch: upstream,
    });
    const holder = await db.pool.connect();
    try {
      const { id } = await provider();
      const base = "https://synthetic-provider.invalid";
      await db.pool.query("UPDATE model_providers SET config_json=$2::jsonb WHERE id=$1", [id, JSON.stringify({ claude_compatible_base_url: base })]);
      await resolveProviderCommandStore(cfg).addPoolCredential(PERSONAL, OWNER, id, { api_key: "synthetic-pool-key" });
      const run = await personalRun();
      const repo = new PgRunRepository(db.pool);
      const key = { space_id: PERSONAL, run_id: run.id };
      const launchId = randomUUID(), replacement = randomUUID();
      const mint = (launch_id?: string) => leases.create({ ...key, provider_id: id } as never, {
        ...key, launch_id, provider_id: id, provider_type: "anthropic", route: "anthropic", runtime_key: "claude_code",
        upstream_base_url: base, model: "synthetic-1", ttl_ms: 60_000, send_binding: { binding_model: null, deployment: "cloud" },
      });
      const send = async (lease: ReturnType<typeof mint>) => {
        const response = await fetch(`${proxy.baseUrl}/anthropic/${lease.id}/v1/messages`, {
          method: "POST", headers: { "x-api-key": lease.token, "content-type": "application/json" },
          body: JSON.stringify({ model: "synthetic-1", max_tokens: 8, messages: [] }),
        });
        return { status: response.status, body: await response.json() as unknown };
      };
      const inactive = { status: 403, body: { error: "provider_proxy_launch_inactive" } };
      const first = mint(launchId);
      expect(await send(first)).toEqual(inactive); // Minted before bind; no launch owns it yet.
      expect(await repo.bindAttemptLaunch({ ...key, launch_id: launchId })).toBe(true);
      const pid = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      await holder.query("BEGIN");
      await holder.query("SET LOCAL lock_timeout = '5s'");
      await holder.query("SELECT id FROM model_providers WHERE id=$1 FOR NO KEY UPDATE", [id]);
      let replacedSendSettled = false;
      const replacedSend = send(first).finally(() => { replacedSendSettled = true; });
      await waitForBlockedBy(db.pool, pid, { settled: () => replacedSendSettled });
      expect(replacedSendSettled).toBe(false);
      expect(await new PgRunRepository(holder).bindAttemptLaunch({ ...key, launch_id: replacement, expected_launch_id: launchId })).toBe(true);
      await holder.query("COMMIT");
      expect(await replacedSend).toEqual(inactive);
      expect(await send(first)).toEqual(inactive);

      const current = mint(replacement);
      holdResponse = true;
      const inFlight = send(current);
      expect(await Promise.race([entered.promise.then(() => "sent"), inFlight])).toBe("sent");
      await holder.query("BEGIN");
      await holder.query("SET LOCAL lock_timeout = '5s'");
      expect(await new PgRunRepository(holder).markRunCancelling({ ...key, requested_at: new Date().toISOString() }))
        .toMatchObject({ status: "cancelling" });
      let settled = false;
      const second = send(current).finally(() => { settled = true; });
      await waitForBlockedBy(db.pool, pid, { settled: () => settled });
      expect(settled).toBe(false);
      await holder.query("COMMIT");
      expect(await second).toEqual(inactive);
      expect(leases.resolve(current.id, current.token)).not.toBeNull();
      expect(upstream).toHaveBeenCalledTimes(1);

      // Cancellation has committed without waiting for the transport. The admitted request can finish.
      finish.resolve();
      expect(await inFlight).toEqual({ status: 200, body: { ok: true } });
      expect(await repo.markRunTerminal({ ...key, status: "cancelled", output_json: {}, error_json: {}, completed_at: new Date().toISOString() }))
        .toMatchObject({ status: "cancelled" });
      expect(await send(current)).toEqual(inactive);
      expect(upstream).toHaveBeenCalledTimes(1);
      expect(await send(mint())).toEqual({ status: 200, body: { ok: true } });
    } finally {
      finish.resolve();
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      await proxy.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("chooses each Proxy send's route in the admission transaction that chooses its key: a profile or grant change waiting there is seen, a local lease is refused, an external one takes the route as it stands", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { createServer } = await import("node:http");
    const { connect } = await import("node:net");
    const { startMockUpstream } = await import("./support/mockUpstream.js");
    const { startProviderProxyServer } = await import("../src/modules/providers/proxy/server.js");
    const { resolveProviderCommandStore } = await import("../src/modules/providers/commands/store.js");
    const { networkProfileDigest } = await import("../src/modules/networkProfiles/transport.js");
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const home = await mkdtemp(join(tmpdir(), "proxy-send-route-"));
    const cfg = { ...config(), rainverHome: home };
    // Two HTTP proxies a profile may name: each records the tunnels it opens and carries them to their target.
    const tunnelling = async () => {
      const hits: string[] = [];
      const server = createServer((req, res) => { hits.push(`${req.method} ${req.url}`); req.resume(); res.writeHead(502); res.end(); });
      server.on("connect", (req, socket, head) => {
        hits.push(`CONNECT ${req.url}`);
        const [host, port] = (req.url ?? "").split(":");
        const target = connect(Number(port), host!, () => {
          socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          target.write(head);
          target.pipe(socket);
          socket.pipe(target);
        });
        target.on("error", () => socket.destroy());
        socket.on("error", () => target.destroy());
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      return { server, hits, url: `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}` };
    };
    const first = await tunnelling(), second = await tunnelling();
    const upstream = await startMockUpstream();
    const leases = new ProviderProxyLeaseRegistry();
    // The production Proxy: no command store, binding or transport injected.
    const proxy = await startProviderProxyServer(cfg, {
      leaseRegistry: leases,
      resolveUsageAttribution: async () => ({ owner_user_id: OWNER, visibility: "private", access_level: "full", source_resource_type: null, source_resource_id: null, project_folder_id: null, project_id: null, grant_snapshots: [] }),
      async recordUsageObservation() {},
    });
    const holder = new (await import("pg")).Client({ connectionString: db.connectionUri });
    await holder.connect();
    try {
      const { id, grant } = await provider();
      await db.pool.query("UPDATE model_providers SET base_url=$2, config_json=$3::jsonb WHERE id=$1",
        [id, upstream.baseUrl, JSON.stringify({ deployment: "trusted_local", claude_compatible_base_url: upstream.baseUrl })]);
      await resolveProviderCommandStore(cfg).addPoolCredential(PERSONAL, OWNER, id, { api_key: "pool-secret" });
      const profile = async (proxyUrl: string | null, noProxy: string) => {
        const profileId = randomUUID();
        await db.pool.query(
          `INSERT INTO network_profiles (id,space_id,name,mode,proxy_url,no_proxy,enabled,created_at,updated_at)
           VALUES ($1,$2,'Profile',$3,$4,$5,true,now(),now())`, [profileId, PERSONAL, proxyUrl ? "http_proxy" : "direct", proxyUrl, noProxy]);
        return profileId;
      };
      const digest = async (profileId: string) => networkProfileDigest((await db.pool.query(
        "SELECT id,mode,proxy_url,no_proxy,enabled FROM network_profiles WHERE id=$1", [profileId])).rows[0]);
      // The grant's profile proxies through the first proxy but bypasses the loopback upstream: a direct route.
      const bypassing = await profile(first.url, "127.0.0.1");
      await db.pool.query("UPDATE model_provider_space_grants SET network_profile_id=$2 WHERE id=$1", [grant, bypassing]);
      const run = await personalRun();
      const mint = async (local: boolean, profileId: string) => leases.create({ space_id: PERSONAL, run_id: run.id, provider_id: id } as never, {
        run_id: run.id, space_id: PERSONAL, provider_id: id, provider_type: "anthropic", route: "anthropic", runtime_key: "claude_code",
        upstream_base_url: upstream.baseUrl, model: "synthetic-1", ttl_ms: 60_000, send_binding: { binding_model: null, deployment: "trusted_local" },
        local_destination: local, network_profile_id: profileId, network_profile_digest: await digest(profileId),
      });
      const send = async (lease: { id: string; token: string }) => {
        const response = await fetch(`${proxy.baseUrl}/anthropic/${lease.id}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": lease.token, "content-type": "application/json", "anthropic-version": "2023-06-01" },
          body: JSON.stringify({ model: "synthetic-1", max_tokens: 8, messages: [{ role: "user", content: "routed text" }] }),
        });
        return { status: response.status, body: await response.json() as unknown };
      };
      /** A send started while `change` is held uncommitted by another transaction: it waits on that change, which then commits. */
      const sendPast = async (lease: { id: string; token: string }, change: [string, unknown[]]) => {
        await holder.query("BEGIN");
        await holder.query(change[0], change[1]);
        let settled = false;
        const pending = send(lease).finally(() => { settled = true; });
        await waitForBlockedBy(db.pool, (holder as unknown as { processID: number }).processID, { settled: () => settled });
        expect(settled, "the admission waits on the uncommitted change").toBe(false);
        await holder.query("COMMIT");
        return pending;
      };

      // A local lease, sent directly while its route holds.
      const local = await mint(true, bypassing);
      expect(await send(local)).toMatchObject({ status: 200 });
      expect(upstream.requests).toHaveLength(1);
      // The bypass removed by a transaction the send's admission must wait for: the route it sees is the proxied one,
      // so the local lease is refused and nothing leaves, directly or through the proxy.
      expect(await sendPast(local, ["UPDATE network_profiles SET no_proxy='' WHERE id=$1", [bypassing]]))
        .toEqual({ status: 403, body: { error: "provider_proxy_route_changed" } });
      // Restored, the same lease sends again; then the grant is switched to another profile (direct too) while it waits.
      await db.pool.query("UPDATE network_profiles SET no_proxy='127.0.0.1' WHERE id=$1", [bypassing]);
      expect(await send(local)).toMatchObject({ status: 200 });
      const direct = await profile(null, "");
      expect(await sendPast(local, ["UPDATE model_provider_space_grants SET network_profile_id=$2 WHERE id=$1", [grant, direct]]))
        .toEqual({ status: 403, body: { error: "provider_proxy_route_changed" } });
      expect(upstream.requests).toHaveLength(2);
      expect([...first.hits, ...second.hits]).toEqual([]);

      // An external lease minted on the first proxy's profile: sent through it.
      const viaFirst = await profile(first.url, "");
      await db.pool.query("UPDATE model_provider_space_grants SET network_profile_id=$2 WHERE id=$1", [grant, viaFirst]);
      const external = await mint(false, viaFirst);
      const target = new URL(upstream.baseUrl).host;
      expect(await send(external)).toMatchObject({ status: 200 });
      expect(first.hits).toEqual([`CONNECT ${target}`]);
      // The grant moved to the second proxy's profile while the send waits: it leaves through the second, never the
      // profile its lease was minted on.
      const viaSecond = await profile(second.url, "");
      expect(await sendPast(external, ["UPDATE model_provider_space_grants SET network_profile_id=$2 WHERE id=$1", [grant, viaSecond]]))
        .toMatchObject({ status: 200 });
      expect(first.hits).toHaveLength(1);
      expect(second.hits).toEqual([`CONNECT ${target}`]);
      // That profile now bypasses the upstream, committed while the send waits: it goes directly.
      expect(await sendPast(external, ["UPDATE network_profiles SET no_proxy='127.0.0.1' WHERE id=$1", [viaSecond]]))
        .toMatchObject({ status: 200 });
      expect(second.hits).toHaveLength(1);
      expect(upstream.requests).toHaveLength(5);
      expect(upstream.requests.every(r => r.headers["x-api-key"] === "pool-secret" && r.body.includes("routed text"))).toBe(true);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
      await proxy.close();
      await upstream.close();
      for (const server of [first.server, second.server]) {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
      await rm(home, { recursive: true, force: true });
    }
  });

  it("routes a Provider's sends in another Space by that Space's own profile: a grant there without one goes direct, never through the home Space's proxy", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { createServer } = await import("node:http");
    const { connect } = await import("node:net");
    const { startMockUpstream } = await import("./support/mockUpstream.js");
    const { startProviderProxyServer } = await import("../src/modules/providers/proxy/server.js");
    const { resolveProviderCommandStore } = await import("../src/modules/providers/commands/store.js");
    const { providerNetworkBinding } = await import("../src/modules/networkProfiles/repository.js");
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const home = await mkdtemp(join(tmpdir(), "proxy-space-route-"));
    const cfg = { ...config(), rainverHome: home };
    const tunnelling = async () => {
      const hits: string[] = [];
      const server = createServer((req, res) => { hits.push(`${req.method} ${req.url}`); req.resume(); res.writeHead(502); res.end(); });
      server.on("connect", (req, socket, head) => {
        hits.push(`CONNECT ${req.url}`);
        const [host, port] = (req.url ?? "").split(":");
        const target = connect(Number(port), host!, () => {
          socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          target.write(head);
          target.pipe(socket);
          socket.pipe(target);
        });
        target.on("error", () => socket.destroy());
        socket.on("error", () => target.destroy());
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      return { server, hits, url: `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}` };
    };
    const homeProxy = await tunnelling(), teamProxy = await tunnelling();
    const upstream = await startMockUpstream();
    const leases = new ProviderProxyLeaseRegistry();
    const proxy = await startProviderProxyServer(cfg, {
      leaseRegistry: leases,
      resolveUsageAttribution: async () => ({ owner_user_id: OWNER, visibility: "private", access_level: "full", source_resource_type: null, source_resource_id: null, project_folder_id: null, project_id: null, grant_snapshots: [] }),
      async recordUsageObservation() {},
    });
    try {
      const { id } = await provider();
      await db.pool.query("UPDATE model_providers SET base_url=$2, config_json=$3::jsonb WHERE id=$1",
        [id, upstream.baseUrl, JSON.stringify({ deployment: "trusted_local", claude_compatible_base_url: upstream.baseUrl })]);
      const store = resolveProviderCommandStore(cfg);
      await store.addPoolCredential(PERSONAL, OWNER, id, { api_key: "pool-secret" });
      const profile = async (space: string, proxyUrl: string) => {
        const profileId = randomUUID();
        await db.pool.query(
          `INSERT INTO network_profiles (id,space_id,name,mode,proxy_url,no_proxy,enabled,created_at,updated_at)
           VALUES ($1,$2,'Profile','http_proxy',$3,'',true,now(),now())`, [profileId, space, proxyUrl]);
        return profileId;
      };
      // The Provider's own profile, in its home Space, proxies through the home proxy.
      const homeProfile = await profile(PERSONAL, homeProxy.url);
      await db.pool.query("UPDATE model_providers SET network_profile_id=$2 WHERE id=$1", [id, homeProfile]);
      // Granted to the Team by the formal command, naming no profile there.
      await store.grantProviderToSpace(PERSONAL, OWNER, id, { space_id: TEAM });
      expect((await db.pool.query("SELECT network_profile_id FROM model_provider_space_grants WHERE provider_id=$1 AND space_id=$2", [id, TEAM])).rows)
        .toEqual([{ network_profile_id: null }]);
      // The binding each Space's sends take: the home profile at home; none in the Team.
      expect(await providerNetworkBinding(db.pool, PERSONAL, id, upstream.baseUrl)).toMatchObject({ profileId: homeProfile, route: "proxy" });
      expect(await providerNetworkBinding(db.pool, TEAM, id, upstream.baseUrl)).toEqual({ profileId: null, digest: null, route: "direct", profile: null });
      const run = await personalRun();
      const mint = (space: string) => leases.create({ space_id: space, run_id: run.id, provider_id: id } as never, {
        run_id: run.id, space_id: space, provider_id: id, provider_type: "anthropic", route: "anthropic", runtime_key: "claude_code",
        upstream_base_url: upstream.baseUrl, model: "synthetic-1", ttl_ms: 60_000, send_binding: { binding_model: null, deployment: "trusted_local" },
        local_destination: false, network_profile_id: null, network_profile_digest: null,
      });
      const send = async (lease: { id: string; token: string }) => {
        const response = await fetch(`${proxy.baseUrl}/anthropic/${lease.id}/v1/messages`, {
          method: "POST",
          headers: { "x-api-key": lease.token, "content-type": "application/json", "anthropic-version": "2023-06-01" },
          body: JSON.stringify({ model: "synthetic-1", max_tokens: 8, messages: [{ role: "user", content: "space routed" }] }),
        });
        return { status: response.status, body: await response.json() as unknown };
      };
      const target = new URL(upstream.baseUrl).host;
      // A Team send goes direct: the home Space's proxy carries nothing of it.
      expect(await send(mint(TEAM))).toMatchObject({ status: 200 });
      expect(homeProxy.hits).toEqual([]);
      expect(upstream.requests).toHaveLength(1);
      // A home send still leaves through the Provider's own profile.
      expect(await send(mint(PERSONAL))).toMatchObject({ status: 200 });
      expect(homeProxy.hits).toEqual([`CONNECT ${target}`]);
      // The Team's own profile on its grant (the formal command) routes the Team's sends through it.
      const teamProfile = await profile(TEAM, teamProxy.url);
      await store.grantProviderToSpace(PERSONAL, OWNER, id, { space_id: TEAM, network_profile_id: teamProfile });
      expect(await providerNetworkBinding(db.pool, TEAM, id, upstream.baseUrl)).toMatchObject({ profileId: teamProfile, route: "proxy" });
      expect(await send(mint(TEAM))).toMatchObject({ status: 200 });
      expect(teamProxy.hits).toEqual([`CONNECT ${target}`]);
      expect(homeProxy.hits).toHaveLength(1);
      expect(upstream.requests).toHaveLength(3);
    } finally {
      await proxy.close();
      await upstream.close();
      for (const server of [homeProxy.server, teamProxy.server]) {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
      await rm(home, { recursive: true, force: true });
    }
  });

  it("holds a local lease to the network binding it was minted on: a changed, replaced, removed or proxied profile releases nothing", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { id, grant } = await provider();
    await retainLocalOnlySource();
    const { networkProfileDigest } = await import("../src/modules/networkProfiles/index.js");
    const profile = randomUUID(), other = randomUUID();
    for (const [pid, name] of [[profile, "Bypassing proxy"], [other, "Other bypassing proxy"]]) {
      await db.pool.query(
        `INSERT INTO network_profiles (id,space_id,name,mode,proxy_url,no_proxy,enabled,created_at,updated_at)
         VALUES ($1,$2,$3,'http_proxy','http://127.0.0.1:9','localhost',true,now(),now())`, [pid, PERSONAL, name]);
    }
    await db.pool.query("UPDATE model_provider_space_grants SET network_profile_id=$2 WHERE id=$1", [grant, profile]);
    const leases = new ProviderProxyLeaseRegistry();
    const run = { ...await personalRun(), runtime_key: "claude_code", model_provider_id: id };
    const launchId = randomUUID();
    leases.create({ space_id: PERSONAL, run_id: run.id, provider_id: id } as never, {
      run_id: run.id, space_id: PERSONAL, provider_id: id, launch_id: launchId, local_destination: true, runtime_key: "claude_code",
      upstream_base_url: "http://localhost:8080", model: "synthetic-1", ttl_ms: 60_000, network_profile_id: profile,
      network_profile_digest: networkProfileDigest({ id: profile, mode: "http_proxy", proxy_url: "http://127.0.0.1:9", no_proxy: "localhost", enabled: true }),
    });
    const destination = () => withQueryableTransaction(db.pool, tx => launchDestinationFor(tx, run, { launchId, providerId: id, leases }, { lock: true })(PERSONAL));
    const stale = () => personalResumeStale(db.pool, run, { lock: false, launch: { launchId, providerId: id, leases } });
    expect(await destination()).toBe("local_provider");
    expect(await stale()).toBe(false);
    // The bypass list no longer exempts the upstream: the route is the proxy's now.
    await db.pool.query("UPDATE network_profiles SET no_proxy='' WHERE id=$1", [profile]);
    expect(await destination()).toBeNull();
    expect(await stale()).toBe(true);
    // Restored to exactly the values judged: local again.
    await db.pool.query("UPDATE network_profiles SET no_proxy='localhost' WHERE id=$1", [profile]);
    expect(await destination()).toBe("local_provider");
    // A changed value that keeps the route direct (another proxy address) is still not the binding judged.
    await db.pool.query("UPDATE network_profiles SET proxy_url='http://127.0.0.2:9' WHERE id=$1", [profile]);
    expect(await destination()).toBeNull();
    await db.pool.query("UPDATE network_profiles SET proxy_url='http://127.0.0.1:9' WHERE id=$1", [profile]);
    // The grant switched to another (equally bypassing) profile, or to none.
    await db.pool.query("UPDATE model_provider_space_grants SET network_profile_id=$2 WHERE id=$1", [grant, other]);
    expect(await destination()).toBeNull();
    await db.pool.query("UPDATE model_provider_space_grants SET network_profile_id=NULL WHERE id=$1", [grant]);
    expect(await destination()).toBeNull();
    expect(await stale()).toBe(true);
  });

  it("commits a release judged by a launch's lease only while that very lease is still the launch's (account read and history delivery)", async (ctx) => {
    if (!db.available) return ctx.skip();
    const { id } = await provider();
    const leases = new ProviderProxyLeaseRegistry();
    const run = { ...await personalRun(), runtime_key: "claude_code", model_provider_id: id };
    const launchId = randomUUID();
    const mint = () => leases.create(
      { space_id: PERSONAL, run_id: run.id, provider_id: id } as never,
      { run_id: run.id, space_id: PERSONAL, provider_id: id, launch_id: launchId, local_destination: true, runtime_key: "claude_code",
        upstream_base_url: "http://localhost:8080", model: "synthetic-1", ttl_ms: 60_000 },
    );
    // What the release writes in its transaction (here: a marker on the Session) commits only with the lease intact.
    const release = (between: () => void) => withQueryableTransaction(db.pool, async tx => {
      const destination = launchDestinationFor(tx, run, { launchId, providerId: id, leases }, { lock: true, guardCommit: true });
      expect(await destination(PERSONAL)).toBe("local_provider");
      await tx.query("UPDATE sessions SET metadata_json=metadata_json || '{\"released\":true}'::jsonb WHERE id=$1", [session]);
      between();
    });
    const released = async () => (await meta()).released === true;
    // The lease is revoked after the judgement, before the commit: nothing of the release is kept.
    const first = mint();
    await expect(release(() => leases.revoke(first.id))).rejects.toMatchObject({ statusCode: 409 });
    expect(await released()).toBe(false);
    // Replaced by another lease for the same launch: not the lease that was judged either.
    const second = mint();
    await expect(release(() => { leases.revoke(second.id); mint(); })).rejects.toMatchObject({ statusCode: 409 });
    expect(await released()).toBe(false);
    // Intact: the release commits.
    await release(() => {});
    expect(await released()).toBe(true);
  });
});
