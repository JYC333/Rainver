import {
  PERSONAL_ACCOUNT_READ_ACTION,
  RUN_CONTEXT_TRACE_LIMITS,
  type ContextTraceNoteRecall,
  type ContextTraceNoteRecallCandidate,
} from '@rainver/protocol'
import type { ServerConfig } from '../../config.js'
import { resolveAgentActorId } from '../../db/actorResolver.js'
import { recordAgentDataRead } from '../contentAccess/agentReads.js'
import { PgKnowledgeRepository } from '../knowledge/repository.js'
import { notePassageRange, noteText } from '../knowledge/personReads.js'
import { withProviderRouteHold } from '../providers/routeHold.js'
import { OperationError } from '../systemActions/operations/errors.js'
import { HttpError, type Queryable } from '../routeUtils/common.js'
import { PgRunRepository, type AgentRunRecord } from '../runs/repository.js'
import { workSkillOptionsForRun } from '../runs/runWorkSurface.js'
import { readAccount } from '../systemActions/moduleReads.js'
import { conversationNoteInputs, lockNoteAudienceRows, noteAudience, noteSelector, scopedNoteProof } from './conversationNotes.js'
import { launchReads, modelDelivery } from './personalAccountRead.js'
import { recordModelContextSources, sourceVerdict, type ResumeLaunch } from './personalModelSources.js'
import { launchDestinationFor, NOTE_BODY_PROJECTION, recordedLaunchRun, type SourceDependencyCollector } from './personalSourceRelease.js'
import { fitRecallRead, planRecallPassage, type PlannedExcerpt } from './noteRecallPassage.js'
import { hasScopedPrompt, lockScopedNoteSession, recordScopedNotes, SCOPED_NOTE_WITHHELD } from './scopedNoteContext.js'

const NOTE_RECALL_TEXT_LIMIT = 800
const NOTE_RECALL_SERIALIZED_LIMIT = 2400
const NOTE_RECALL_BLOCKS_LIMIT = 8

const NOTE_RECALL_EXCERPTS_LIMIT = RUN_CONTEXT_TRACE_LIMITS.maxNoteRecallExcerpts
/** The topic terms the Note search runs with; every topic term scores passages. */
const NOTE_RECALL_SEARCH_TERMS = 6
const NOTE_RECALL_TOPIC_TERMS = 12
/** The most text one recall read spans, so far-apart excerpts never widen it to a whole long Note. */
const NOTE_RECALL_READ_SPAN_LIMIT = 8000

// Words that carry no topic: requests, approvals, follow-ups, question and
// discourse words. A generic follow-up therefore yields no term at all.
const filler = /^(?:what|when|where|which|about|okay|continue|proceed|previous|earlier|plan|modify|change|follow|ahead|would|could|should|please|from|have|with|that|this|your|tell|find|show|notes?|help|does|approved?|confirmed?|agreed?|start|begin|sounds|good|there|their|they|them|then|than|also|just|some|into|were|been|being|because|whether|while|still|怎么|什么|如何|帮我|一下|相关|笔记|请问|可以|我们|这个|关于|查找|总结|之前|看看|哪些|好的|继续|刚才|方案|修改|调整|按照|执行|接着|就按|这样|完成|下一步|确认|开始|同意|建议|没问题|批准|修复|所有|问题|处理|这些|为什么|为何|为啥|怎样|怎么样|是否|哪里|哪个|多少|还是|因为|所以|但是|然后|已经|需要|应该|时候)$/i

/**
 * The topic terms of a question, most specific first: identifier-like words,
 * then longer words, then question order. No term is guessed from the answer.
 */
export function noteRecallTopicTerms(question: string): string[] {
  const seen = new Map<string, { specific: boolean; length: number; at: number }>()
  for (const part of new Intl.Segmenter(undefined,{granularity:'word'}).segment(question.slice(0,512))) {
    if (!part.isWordLike) continue
    const word = part.segment.toLowerCase()
    if (filler.test(word) || word.length > 64 || (/\p{Script=Han}/u.test(word) ? word.length < 2 : word.length < 4)) continue
    // Identifier-like (an inner capital or a digit): names a topic more specifically than an ordinary word.
    const specific = /\p{Lu}/u.test(part.segment.slice(1)) || /\p{N}/u.test(part.segment)
    const known = seen.get(word)
    if (known) known.specific ||= specific
    else seen.set(word, { specific, length: word.length, at: part.index })
  }
  return [...seen].sort(([,a],[,b]) => Number(b.specific)-Number(a.specific) || b.length-a.length || a.at-b.at)
    .slice(0,NOTE_RECALL_TOPIC_TERMS).map(([word]) => word)
}

export function noteRecallTask(run: AgentRunRecord): string | null {
  const task = (run.model_override_json as {chat_turn?:{assigned_task?:unknown}})?.chat_turn?.assigned_task
  return typeof task === 'string' ? task : null
}

export function diagnoseNoteRecallTerms(run: AgentRunRecord, question = noteRecallTask(run)): {
  terms: string[]
  skipReason: string | null
} {
  if (!run.session_id || !run.instructed_by_user_id) return { terms: [], skipReason: 'no_session_or_instructor' }
  if (!question) return { terms: [], skipReason: 'no_assigned_task' }
  if (hasScopedPrompt(question) || question.includes(SCOPED_NOTE_WITHHELD)) {
    return { terms: [], skipReason: 'staged_or_withheld_task' }
  }
  const grant = workSkillOptionsForRun(run)
  if (!grant.noteReads && !grant.personalAccountReads) return { terms: [], skipReason: 'no_note_read_grant' }
  const terms = noteRecallTopicTerms(question)
  return terms.length > 0 ? { terms, skipReason: null } : { terms: [], skipReason: 'no_extractable_terms' }
}

export function recallTerms(run: AgentRunRecord, question = noteRecallTask(run)) {
  return diagnoseNoteRecallTerms(run, question).terms
}

function unavailable(error: unknown) {
  return (error instanceof HttpError || error instanceof OperationError) && [403,404].includes(error.statusCode)
}

/** Only the selected passage leaves the server. Candidate summaries and
 * search terms are never put into history, the prompt or the read receipt.
 * Run inside the launch bind, after the attempt has its actual nonce. */
export async function recallNote(db: Queryable, run: AgentRunRecord, config: ServerConfig, launch: ResumeLaunch,
  fits: (text:string)=>boolean, terms = recallTerms(run), onTrace?: (trace: ContextTraceNoteRecall) => void): Promise<string | null> {
  const userId = run.instructed_by_user_id, spaceId = run.space_id
  const scopeKind: ContextTraceNoteRecall['scope_kind'] = run.project_id ? 'project' : 'personal_grant'
  const emit = (trace: Omit<ContextTraceNoteRecall, 'scope_kind' | 'project_id' | 'term_count'>) => {
    onTrace?.({
      ...trace,
      scope_kind: scopeKind,
      project_id: run.project_id ?? null,
      term_count: terms.length,
    })
  }
  if (!terms.length || !userId || !run.session_id) {
    emit({
      status: 'skipped',
      reason: !userId || !run.session_id ? 'no_session_or_instructor' : 'no_extractable_terms',
      authorized_candidates_found: 0,
      injected_into_acp_prompt: false,
      selected_note: null,
      candidates: [],
    })
    return null
  }
  // A fresh bind already holds the attempt. An optional read must give way
  // immediately if another transaction holds its audience or Session.
  await lockNoteAudienceRows(db,run,true)
  await lockScopedNoteSession(db,run,true)
  const personal = !!workSkillOptionsForRun(run).personalAccountReads
  const attempt = await launchReads(db,run,launch,true,!personal)
  if (!attempt) {
    emit({
      status: 'skipped',
      reason: 'attempt_unavailable',
      authorized_candidates_found: 0,
      injected_into_acp_prompt: false,
      selected_note: null,
      candidates: [],
    })
    return null
  }
  if ((await sourceVerdict(db,userId,spaceId,spaceId)).verdict) {
    emit({
      status: 'skipped',
      reason: 'space_model_read_blocked',
      authorized_candidates_found: 0,
      injected_into_acp_prompt: false,
      selected_note: null,
      candidates: [],
    })
    return null
  }
  const recorded = await recordedLaunchRun(db,spaceId,run.id,{lock:true})
  if (!recorded || recorded.model_provider_id !== launch.providerId) {
    emit({
      status: 'skipped',
      reason: 'launch_provider_mismatch',
      authorized_candidates_found: 0,
      injected_into_acp_prompt: false,
      selected_note: null,
      candidates: [],
    })
    return null
  }
  const destination = launchDestinationFor(db,recorded,launch,{lock:true,guardCommit:true})
  const repo = new PgKnowledgeRepository(db)
  const person = {spaceId,userId}
  const audience = await noteAudience(db,run,userId,noteSelector(run,{read:'notes.list'})).catch(error=>{
    if (unavailable(error)) return null
    throw error
  })
  if (!audience) {
    emit({
      status: 'skipped',
      reason: 'audience_unavailable',
      authorized_candidates_found: 0,
      injected_into_acp_prompt: false,
      selected_note: null,
      candidates: [],
    })
    return null
  }
  const matches = new Map<string,number>()
  const candidateMeta = new Map<string,{ canReadContent: boolean; version: string | null }>()
  for (const q of terms.slice(0,NOTE_RECALL_SEARCH_TERMS)) {
    const {items} = await repo.noteListModelBatch(person,{projectId:run.project_id,collectionId:audience.folderId,
      collectionIds:null,status:'active',limit:6,offset:0,q,recallAudience:audience.audience,reviewSharedNotes:!!run.project_id})
    for (const item of items) if (typeof item.id === 'string') {
      // A term many authorized Notes share says less about which one is meant.
      const score = (String(item.title).toLowerCase().includes(q) ? 2 : 1) / items.length
      matches.set(item.id,(matches.get(item.id) ?? 0)+score)
      if (!candidateMeta.has(item.id)) {
        candidateMeta.set(item.id, {
          canReadContent: item.can_read_content !== false,
          version: item.version != null ? String(item.version) : null,
        })
      }
    }
  }
  const candidates = [...matches].sort((a,b)=>b[1]-a[1])
  const candidateTraces: ContextTraceNoteRecallCandidate[] = []
  const pushCandidate = (entry: Omit<ContextTraceNoteRecallCandidate, 'rank'>) => {
    if (candidateTraces.length < RUN_CONTEXT_TRACE_LIMITS.maxNoteRecallCandidates) {
      candidateTraces.push({ ...entry, rank: candidateTraces.length + 1 })
    }
  }
  for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex += 1) {
    const [id] = candidates[candidateIndex]!
    let saving = false
    let verifiedReadableNote: { version: string | null; originalTextChars: number } | null = null
    try {
      const input = noteSelector(run,{read:'notes.get',note_id:id,text_offset:0})
      const scope = await noteAudience(db,run,userId,input)
      const {candidates:eligible} = scope
      const note = await repo.getNote(person,id,{logRead:false})
      if (!note || note.can_read_content === false) continue
      const plainText = noteText(note)
      const noteVersion = note.version != null ? String(note.version) : null
      verifiedReadableNote = { version: noteVersion, originalTextChars: plainText.length }
      const plan = planRecallPassage(plainText,terms,NOTE_RECALL_TEXT_LIMIT,NOTE_RECALL_EXCERPTS_LIMIT)
      // One read through the Note's gate spans every excerpt. It is planned on this same version with the gate's own
      // cut (`notePassageRange`), so far excerpts, or ones the gate would end the read before, give way to the primary.
      const planned = fitRecallRead(plan,NOTE_RECALL_READ_SPAN_LIMIT,(offset,limit)=>notePassageRange(note,offset,limit).end)
      const requestedOffset = planned[0]!.start
      const requestedLimit = Math.max(1, planned[planned.length-1]!.end - requestedOffset)
      input.query = {text_offset:String(requestedOffset),text_version:String(note.version),text_limit:String(requestedLimit)}
      const sources: SourceDependencyCollector = new Map()
      async function release(reader:string) {
        const result = await readAccount(db,{userId:reader,config,model:true},input)
        return withProviderRouteHold(db,()=>modelDelivery(db,run,reader,result,new Map(),
          reader===userId ? sources : new Map(),destination,config,eligible))
      }
      const delivery = await release(userId)
      if (!delivery.delivered || delivery.count !== 1) {
        pushCandidate({
          note_id: id, version: noteVersion, decision: 'omitted', reason: 'delivery_withheld',
          original_text_chars: plainText.length, extracted_text_chars: null,
          text_offset: requestedOffset, text_end: null, truncated: null, serialized_chars: null,
        })
        continue
      }
      await scope.verify(delivery,release)
      const passage = (delivery.result as {result?:Record<string,unknown>}).result
      const passageText = typeof passage?.text === 'string' ? passage.text : ''
      const passageOffset = typeof passage?.text_offset === 'number' && Number.isInteger(passage.text_offset) && passage.text_offset >= 0
        ? passage.text_offset : requestedOffset
      const passageOriginalChars = typeof passage?.text_length === 'number' && Number.isInteger(passage.text_length) && passage.text_length >= 0
        ? passage.text_length : plainText.length
      const passageEnd = typeof passage?.text_end === 'number' && Number.isInteger(passage.text_end) && passage.text_end >= passageOffset
        ? passage.text_end : passageOffset + passageText.length
      const passageTruncated = passageOffset > 0 || passageEnd < passageOriginalChars
      const passageBlocks = Array.isArray(passage?.blocks) ? passage.blocks as Array<Record<string,unknown>> : []
      // Each excerpt is cut from the released text itself and must hold a term on its own:
      // a term elsewhere in the read span never vouches for a neighbouring excerpt.
      const excerpts = passage && passage.id===id ? planned.flatMap(range => {
        const start = Math.max(range.start,passageOffset), end = Math.min(range.end,passageOffset+passageText.length)
        if (end <= start) return []
        const text = passageText.slice(start-passageOffset,end-passageOffset)
        const lowered = text.toLowerCase()
        const held = plan.matched ? terms.some(q=>lowered.includes(q))
          : terms.some(q=>[passage.title,text].some(value=>String(value).toLowerCase().includes(q)))
        if (!held) return []
        const blocks = passageBlocks.filter(block => typeof block.text_offset === 'number' && typeof block.text_end === 'number'
          && block.text_offset < end && block.text_end > start)
        return [{start,end,text,blocks,primary:range.primary}]
      }) : []
      // The released read must still hold the primary: a secondary never stands in for it.
      const primaryOnly = excerpts.find(excerpt=>excerpt.primary)
      if (!passage || passage.id!==id || !primaryOnly) {
        pushCandidate({
          note_id: id, version: noteVersion, decision: 'omitted', reason: 'term_not_in_extracted_passage',
          original_text_chars: passageOriginalChars, extracted_text_chars: passageText.length,
          text_offset: passageOffset, text_end: passageEnd, truncated: passageTruncated, serialized_chars: null,
        })
        continue
      }
      // Every excerpt, else the primary alone: the first that fits both the serialized and the prompt limit.
      const variants = excerpts.length > 1 ? [excerpts,[primaryOnly]] : [excerpts]
      // Trace ranges describe the excerpts actually serialized, never the wider read.
      const rangesOf = (variant: PlannedExcerpt[]) => {
        const start = variant[0]!.start, end = variant[variant.length-1]!.end
        return {extracted_text_chars:variant.reduce((n,excerpt)=>n+excerpt.end-excerpt.start,0),text_offset:start,text_end:end,
          truncated:variant.length > 1 || start > 0 || end < passageOriginalChars}
      }
      let chosen: typeof excerpts | null = null
      let tried: typeof excerpts = excerpts
      let text = ''
      let refusal: 'serialized_passage_exceeds_limit' | 'prompt_char_limit_exceeded' = 'serialized_passage_exceeds_limit'
      let blockCount = {included:0,total:0}
      for (const variant of variants) {
        // The primary's blocks are allotted first; excerpts stay in reading order.
        let blockBudget = NOTE_RECALL_BLOCKS_LIMIT
        const allotted = new Map<object,Array<Record<string,unknown>>>()
        for (const excerpt of [...variant].sort((a,b)=>Number(b.primary)-Number(a.primary))) {
          const blocks = excerpt.blocks.slice(0,blockBudget)
          blockBudget -= blocks.length
          allotted.set(excerpt,blocks)
        }
        const parts = variant.map(excerpt => ({...excerpt,included:allotted.get(excerpt)!}))
        tried = variant
        const header = {space_id:spaceId,note_id:id,version:passage.text_version,title:passage.title}
        const serialized = parts.length === 1
          ? JSON.stringify({...header,text:parts[0]!.text,text_offset:parts[0]!.start,blocks:parts[0]!.included})
          : JSON.stringify({...header,excerpts:parts.map(part=>({text_offset:part.start,text_end:part.end,text:part.text,blocks:part.included}))})
        text = serialized
        if (serialized.length > NOTE_RECALL_SERIALIZED_LIMIT) { refusal = 'serialized_passage_exceeds_limit'; continue }
        if (!fits(serialized)) { refusal = 'prompt_char_limit_exceeded'; continue }
        chosen = variant
        // A block spanning two excerpts is listed beside each but counted once.
        blockCount = {included:new Set(parts.flatMap(part=>part.included)).size,
          total:new Set(variant.flatMap(excerpt=>excerpt.blocks)).size}
        break
      }
      if (!chosen) {
        pushCandidate({
          note_id: id, version: noteVersion, decision: 'omitted', reason: refusal,
          original_text_chars: passageOriginalChars, ...rangesOf(tried), serialized_chars: text.length,
        })
        continue
      }
      const delivered = rangesOf(chosen)
      const deliveredChars = delivered.extracted_text_chars
      const deliveredStart = delivered.text_offset, deliveredEnd = delivered.text_end
      const deliveredTruncated = delivered.truncated
      const ranges = chosen.map(excerpt=>({text_offset:excerpt.start,text_end:excerpt.end}))
      const inputs = await conversationNoteInputs(db,spaceId,delivery)
      if (!inputs.note_inputs?.ids?.includes(id)) {
        pushCandidate({
          note_id: id, version: noteVersion, decision: 'omitted', reason: 'note_inputs_missing',
          original_text_chars: passageOriginalChars, ...delivered, serialized_chars: text.length,
        })
        continue
      }
      const proof = personal ? null : await scopedNoteProof(db,run,scope,sources)
      if (!personal && !proof) {
        pushCandidate({
          note_id: id, version: noteVersion, decision: 'omitted', reason: 'scoped_proof_unavailable',
          original_text_chars: passageOriginalChars, ...delivered, serialized_chars: text.length,
        })
        continue
      }
      saving = true
      const action = personal ? PERSONAL_ACCOUNT_READ_ACTION : 'conversation.notes.read'
      const event = await new PgRunRepository(db).appendRunEvent({
        space_id:spaceId,run_id:run.id,attempt_number:attempt,event_type:'action_completed',status:'succeeded',
        actor_id:await resolveAgentActorId(db,spaceId,run.agent_id),
        metadata_json:{action_id:action,automatic_note_recall:true,action_version:1,
          instructed_by_user_id:userId,account_read:input,note_body_projection:NOTE_BODY_PROJECTION,
          model_delivery:{delivered:true,count:1,withheld:0},note_recall_ranges:ranges,...inputs,...(!personal && {scoped_note_proof:proof})},
      })
      if (!event) throw new Error('Missing Note receipt')
      await recordAgentDataRead(db,{spaceId,ownerUserId:userId,agentId:run.agent_id,runId:run.id,launchId:launch.launchId,
        actionId:action,resourceType:'space_object',resourceIds:[id],dataClass:'personal',grantId:null})
      if (!personal) await recordScopedNotes(db,run.session_id,spaceId,run.id)
      if (personal) await recordModelContextSources(db,{sessionId:run.session_id,runId:run.id},[spaceId],new Map(),sources)
      const selectedVersion = passage.text_version != null ? String(passage.text_version) : noteVersion
      pushCandidate({
        note_id: id, version: selectedVersion, decision: 'selected', reason: 'selected',
        original_text_chars: passageOriginalChars, extracted_text_chars: deliveredChars,
        text_offset: deliveredStart, text_end: deliveredEnd, truncated: deliveredTruncated, serialized_chars: text.length,
      })
      for (const [otherId] of candidates.slice(candidateIndex + 1)) {
        const meta = candidateMeta.get(otherId)
        if (!meta?.canReadContent) continue
        pushCandidate({
          note_id: otherId, version: meta.version, decision: 'omitted', reason: 'not_selected_single_note_limit',
          original_text_chars: null, extracted_text_chars: null,
          text_offset: null, text_end: null, truncated: null, serialized_chars: null,
        })
      }
      emit({
        status: 'selected',
        reason: 'selected',
        authorized_candidates_found: candidateTraces.length,
        injected_into_acp_prompt: true,
        selected_note: {
          note_id: id,
          version: selectedVersion,
          original_text_chars: passageOriginalChars,
          extracted_text_chars: deliveredChars,
          text_offset: deliveredStart,
          text_end: deliveredEnd,
          text_limit: NOTE_RECALL_TEXT_LIMIT,
          truncated: deliveredTruncated,
          serialized_chars: text.length,
          serialized_char_limit: NOTE_RECALL_SERIALIZED_LIMIT,
          blocks_included: blockCount.included,
          blocks_total: blockCount.total,
          blocks_truncated: blockCount.total > blockCount.included,
          excerpts: ranges,
        },
        candidates: candidateTraces,
      })
      return text
    } catch (error) {
      if (saving || !unavailable(error)) throw error
      if (verifiedReadableNote) {
        pushCandidate({
          note_id: id, version: verifiedReadableNote.version, decision: 'omitted', reason: 'audience_or_release_withheld',
          original_text_chars: verifiedReadableNote.originalTextChars, extracted_text_chars: null,
          text_offset: null, text_end: null, truncated: null, serialized_chars: null,
        })
      }
    }
  }
  emit({
    status: candidateTraces.length > 0 ? 'all_candidates_omitted' : 'no_match',
    reason: candidateTraces.length > 0 ? 'all_candidates_omitted' : 'no_authorized_candidates',
    authorized_candidates_found: candidateTraces.length,
    injected_into_acp_prompt: false,
    selected_note: null,
    candidates: candidateTraces,
  })
  return null
}
