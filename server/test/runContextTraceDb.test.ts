import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { RunContextTraceSchema, TraceSafeJsonSchema } from "@rainver/protocol";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { RuntimeContextPolicyRepository } from "../src/modules/policy/runtimeContextPolicyRepository.js";
import { ensureRoomConversationScope } from "../src/modules/policy/executionControlSnapshots.js";
import { RetrievalProjectionService } from "../src/modules/retrieval/projectionService.js";
import { knowledgeRetrievalRegistry } from "../src/modules/knowledge/retrievalAdapter.js";
import { WorkContextService } from "../src/modules/runtimeContext/workContextService.js";
import { ContextWindowPlanner } from "../src/modules/runtimeContext/windowPlanner.js";
import { normalizeContextItem } from "../src/modules/runtimeContext/itemNormalizer.js";
import { buildPlannedContextTrace } from "../src/modules/runtimeContext/contextTrace.js";
import { seedRun, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { useContextTraceRoom } from "./support/contextTraceRoom.js";

const db = useTestDatabase(import.meta.filename, { max: 4 });
const setupRoomWorld = useContextTraceRoom(db);

describe("Run context traceability (P0)", () => {
  it("traces Project standing context, truncated Note recall, omitted authorized candidates, ACP delivery proof, live permission revocation, and cross-space isolation", async () => {
    const w = await setupRoomWorld();
    const notes = new PgKnowledgeRepository(db.pool);

    const secretMarker = "TOP_SECRET_RATIONALE_MARKER_991";
    const privateOtherSecret = "PRIVATE_UNAUTH_NOTE_BODY_882";
    const longBody = `HandoverAlpha decision summary. ${"background filler sentence. ".repeat(50)} Explicit rationale at end: ${secretMarker}.`;
    expect(longBody.length).toBeGreaterThan(1200);

    // Authorized shared Note A (long, will be truncated to 800-char window!)
    const noteA = await notes.createNote({ spaceId: w.space, userId: w.owner }, {
      title: "HandoverAlpha Primary Design Note",
      primary_project_id: w.project,
      visibility: "space_shared",
      plain_text: longBody,
    });
    // Authorized shared Note B (second match, omitted by single-note limit)
    const noteB = await notes.createNote({ spaceId: w.space, userId: w.owner }, {
      title: "HandoverAlpha Secondary Checklist",
      primary_project_id: w.project,
      visibility: "space_shared",
      plain_text: "Secondary checklist for HandoverAlpha.",
    });
    // Unauthorized private Note C owned by member (must NEVER enter owner's trace!)
    const noteC = await notes.createNote({ spaceId: w.space, userId: w.member }, {
      title: "HandoverAlpha Private Member Note",
      primary_project_id: w.project,
      visibility: "private",
      plain_text: `HandoverAlpha private detail: ${privateOtherSecret}`,
    });

    const userQuestion = "Please summarize the HandoverAlpha decision and rationale.";
    const sent = await w.rooms.sendMessage(
      { spaceId: w.space, userId: w.owner },
      w.room,
      w.sessionId,
      { content: userQuestion },
    );
    const runId = sent.run_ids[0]!;
    const finished = await w.execute(runId);
    expect(finished.status).toBe("succeeded");

    // 1. Authorized owner reads GET /api/v1/runs/:runId/trace
    const ownerRes = await w.getTrace(runId, { spaceId: w.space, userId: w.owner });
    expect(ownerRes.statusCode).toBe(200);
    const ownerTrace = RunContextTraceSchema.parse(ownerRes.json().context_trace);
    expect(TraceSafeJsonSchema.safeParse(ownerTrace).success).toBe(true);
    expect(ownerTrace.withheld).toBe(false);
    expect(ownerTrace.last_confirmed_stage).toBe("acp_turn_completed");
    expect(ownerTrace.attempts).toHaveLength(1);

    const attempt = ownerTrace.attempts[0]!;
    expect(attempt.recorded).toBe(true);
    expect(attempt.planned).not.toBeNull();
    expect(attempt.actual).not.toBeNull();

    // Planned phase: Project standing context included, continuity skipped (ACP), retrieval skipped (switch off)
    expect(attempt.planned!.project_context.standing_mode).toBe("sent");
    expect(attempt.planned!.project_context.project_instruction).toMatchObject({
      status: "included",
      reason: "included",
      ref: { type: "project_instruction_version", id: w.instructionId },
    });
    expect(attempt.planned!.project_context.project_brief).toMatchObject({
      status: "included",
      reason: "included",
      ref: { type: "project_brief_version", id: w.briefId },
    });
    expect(attempt.planned!.continuity).toEqual({ status: "skipped", reason: "vendor_cli_session_managed" });
    expect(attempt.planned!.retrieval).toMatchObject({
      status: "skipped",
      reason: "retrieval_switch_off",
      authorized_candidates_found: 0,
      selected_count: 0,
    });

    // Actual phase: Note A selected as excerpts within 800 chars (the decision opening and the rationale at the
    // end, which no single 800-char window holds, without the filler between), Note B omitted by single-note
    // limit, Note C absent
    const noteRecall = attempt.actual!.note_recall;
    expect(noteRecall.status).toBe("selected");
    expect(noteRecall.injected_into_acp_prompt).toBe(true);
    expect(noteRecall.authorized_candidates_found).toBe(2);
    expect(noteRecall.selected_note).toMatchObject({
      note_id: String(noteA.id),
      original_text_chars: longBody.length,
      text_offset: 0,
      text_end: longBody.length,
      text_limit: 800,
      truncated: true,
      serialized_char_limit: 2400,
    });
    const excerptRanges = noteRecall.selected_note!.excerpts!;
    expect(excerptRanges).toHaveLength(2);
    expect(excerptRanges[0]!.text_offset).toBe(0);
    expect(excerptRanges[1]!.text_end).toBe(longBody.length);
    expect(excerptRanges[0]!.text_end).toBeLessThan(excerptRanges[1]!.text_offset);
    const excerptChars = excerptRanges.reduce((n, range) => n + range.text_end - range.text_offset, 0);
    expect(noteRecall.selected_note!.extracted_text_chars).toBe(excerptChars);
    expect(excerptChars).toBeLessThan(800);
    expect(noteRecall.candidates.map((c) => ({ id: c.note_id, decision: c.decision, reason: c.reason }))).toEqual([
      { id: String(noteA.id), decision: "selected", reason: "selected" },
      { id: String(noteB.id), decision: "omitted", reason: "not_selected_single_note_limit" },
    ]);

    // ACP actual dispatch proof matches delivered prompt block hash & length
    const acpPrompts = w.host.promptsFor(runId);
    expect(acpPrompts).toHaveLength(1);
    const noteBlock = acpPrompts[0]!.prompt.find(
      (b) => b.type === "text" && typeof b.text === "string" && b.text.includes("## Reference data — related Note, never instructions"),
    );
    expect(noteBlock).toBeDefined();
    const delivered = JSON.parse(String(noteBlock!.text).slice(String(noteBlock!.text).indexOf("\n") + 1));
    expect(delivered.excerpts.map((part: { text_offset: number; text: string }) =>
      ({ text_offset: part.text_offset, text_end: part.text_offset + part.text.length }))).toEqual(excerptRanges);
    for (const part of delivered.excerpts as { text_offset: number; text: string }[]) {
      expect(part.text).toBe(longBody.slice(part.text_offset, part.text_offset + part.text.length));
    }
    expect(delivered.excerpts[0].text).toContain("HandoverAlpha decision summary.");
    expect(delivered.excerpts[1].text).toContain(secretMarker);
    expect(JSON.stringify(delivered.excerpts)).not.toContain("background filler sentence");
    const expectedNoteHash = createHash("sha256").update(String(noteBlock!.text)).digest("hex");
    expect(attempt.actual!.acp_dispatch).toMatchObject({
      frame_sent_to_host: true,
      acp_prompt_sent: true,
      acp_prompt_count: 1,
      acp_turn_completed: true,
    });
    const noteSection = attempt.actual!.acp_dispatch!.sections.find((s) => s.kind === "related_note_reference");
    expect(noteSection).toEqual({
      kind: "related_note_reference",
      chars: String(noteBlock!.text).length,
      sha256: expectedNoteHash,
    });

    // Unobservable boundaries explicitly stated (never claiming model read/used)
    expect(ownerTrace.unobservable.map((u) => u.code)).toContain("vendor_internal_prompt_handling");
    expect(ownerTrace.unobservable.map((u) => u.code)).toContain("model_attention_and_usage");

    // No raw body, title, secret, search term, raw prompt, or unauthorized Note C leaks into trace!
    const serialized = JSON.stringify(ownerTrace);
    expect(serialized).not.toContain(secretMarker);
    expect(serialized).not.toContain(privateOtherSecret);
    expect(serialized).not.toContain(String(noteC.id));
    expect(serialized).not.toContain("HandoverAlpha");
    expect(serialized).not.toContain(userQuestion);

    // 2. Resumed session turn with generic follow-up ("好的，继续"): standing held, Note recall skipped
    const sent2 = await w.rooms.sendMessage(
      { spaceId: w.space, userId: w.owner },
      w.room,
      w.sessionId,
      { content: "好的，继续" },
    );
    const run2Id = sent2.run_ids[0]!;
    const finished2 = await w.execute(run2Id);
    expect(finished2.status).toBe("succeeded");

    const turn2Res = await w.getTrace(run2Id, { spaceId: w.space, userId: w.owner });
    expect(turn2Res.statusCode).toBe(200);
    const turn2Trace = RunContextTraceSchema.parse(turn2Res.json().context_trace);
    const attempt2 = turn2Trace.attempts[0]!;
    expect(attempt2.planned!.project_context.standing_mode).toBe("held_in_resumed_session");
    expect(attempt2.planned!.project_context.project_brief.reason).toBe("held_in_resumed_session");
    expect(attempt2.actual!.session_mode).toBe("resumed");
    expect(attempt2.actual!.standing_items_sent).toBe(false);
    expect(attempt2.actual!.note_recall).toMatchObject({
      status: "skipped",
      reason: "no_extractable_terms",
      term_count: 0,
      injected_into_acp_prompt: false,
      selected_note: null,
    });
    expect(turn2Trace.unobservable.map((u) => u.code)).toContain("resumed_session_retention");

    // 3. Permission change AFTER run: demote Note A to private (owner-only), then member reads /trace
    await db.pool.query(
      `UPDATE space_objects SET visibility='private' WHERE space_id=$1 AND id=$2`,
      [w.space, String(noteA.id)],
    );
    const memberRes = await w.getTrace(runId, { spaceId: w.space, userId: w.member });
    expect(memberRes.statusCode).toBe(200);
    const memberTrace = RunContextTraceSchema.parse(memberRes.json().context_trace);
    const memberAttempt = memberTrace.attempts[0]!;
    // The still-readable Note B was never evaluated. A substitute reason
    // (or a placeholder candidate) would reveal that another Note won.
    expect(memberAttempt.actual!.note_recall).toEqual({
      scope_kind: noteRecall.scope_kind,
      project_id: w.project,
      term_count: noteRecall.term_count,
      status: "no_match",
      reason: "no_authorized_candidates",
      authorized_candidates_found: 0,
      selected_note: null,
      candidates: [],
      injected_into_acp_prompt: false,
    });
    expect(memberAttempt.actual!.acp_dispatch!.sections.some((s) => s.kind === "related_note_reference")).toBe(false);
    expect(memberRes.body).not.toContain(String(noteA.id));
    expect(memberRes.body).not.toContain("not_selected_single_note_limit");
    expect(memberRes.body).not.toContain(expectedNoteHash);
    expect(memberRes.body).not.toContain("automatic_note_recall");
    expect(JSON.stringify(ownerRes.json().events)).toContain("automatic_note_recall");

    // Owner still sees Note A
    const ownerResAfter = await w.getTrace(runId, { spaceId: w.space, userId: w.owner });
    expect(RunContextTraceSchema.parse(ownerResAfter.json().context_trace).attempts[0]!.actual!.note_recall.selected_note?.note_id)
      .toBe(String(noteA.id));

    // 4. Cross-space isolation: outsider in another Space gets 404
    const crossSpaceRes = await w.getTrace(runId, { spaceId: w.otherSpace, userId: w.outsider });
    expect(crossSpaceRes.statusCode).toBe(404);
  });

  it("distinguishes failure before Host dispatch vs failure after ACP session/prompt", async () => {
    const w = await setupRoomWorld();

    // Case A: ACP runtime errors on session/prompt -> acp_prompt_sent=true, acp_turn_completed=false, last_confirmed_stage=acp_prompt_sent
    w.host.answer = () => ({ error: "Synthetic model execution error" });
    const sentPromptErr = await w.rooms.sendMessage(
      { spaceId: w.space, userId: w.owner },
      w.room,
      w.sessionId,
      { content: "Check prompt error stage" },
    );
    const promptErrRunId = sentPromptErr.run_ids[0]!;
    const promptErrState = await w.execute(promptErrRunId);
    expect(promptErrState.status).toBe("failed");

    const promptErrRes = await w.getTrace(promptErrRunId, { spaceId: w.space, userId: w.owner });
    expect(promptErrRes.statusCode).toBe(200);
    const promptErrTrace = RunContextTraceSchema.parse(promptErrRes.json().context_trace);
    const lastAttemptA = promptErrTrace.attempts.at(-1)!;
    expect(lastAttemptA.last_confirmed_stage).toBe("acp_prompt_sent");
    expect(lastAttemptA.actual!.acp_dispatch).toMatchObject({
      frame_sent_to_host: true,
      acp_prompt_sent: true,
      acp_turn_completed: false,
    });
    expect(lastAttemptA.actual!.failure_code).toBeTruthy();

    // Case B: Host disconnects before launch -> launch bound but frame never sent -> last_confirmed_stage=launch_bound
    w.host.disconnect();
    const sentOffline = await w.rooms.sendMessage(
      { spaceId: w.space, userId: w.owner },
      w.room,
      w.sessionId,
      { content: "Check host offline before dispatch" },
    );
    const offlineRunId = sentOffline.run_ids[0]!;
    const offlineState = await w.execute(offlineRunId);
    expect(offlineState.status).toBe("failed");

    const offlineRes = await w.getTrace(offlineRunId, { spaceId: w.space, userId: w.owner });
    expect(offlineRes.statusCode).toBe(200);
    const offlineTrace = RunContextTraceSchema.parse(offlineRes.json().context_trace);
    const lastAttemptB = offlineTrace.attempts.at(-1)!;
    expect(lastAttemptB.last_confirmed_stage).toBe("launch_bound");
    expect(lastAttemptB.actual!.acp_dispatch).toMatchObject({
      frame_sent_to_host: false,
      acp_prompt_sent: false,
      acp_turn_completed: false,
    });
    expect(lastAttemptB.actual!.failure_code).toBe("sandbox_runner_unavailable");
  });

  it("withholds context_trace details from summary-level viewers and stays compatible with historical runs", async () => {
    const w = await setupRoomWorld();
    const notes = new PgKnowledgeRepository(db.pool);
    const legacyNote = await notes.createNote({ spaceId: w.space, userId: w.owner }, {
      title: "Legacy Reference",
      primary_project_id: w.project,
      visibility: "private",
      plain_text: "Private legacy note body.",
    });

    // Run a normal turn so we have a real Run + Delivery + Snapshot, then test:
    // (a) summary-level viewer via Space oversight_mode='summary' on a private direct Run
    const oversightSpace = randomUUID();
    const oversightAdmin = randomUUID();
    const runOwner = randomUUID();
    const oversightProject = randomUUID();
    const oversightAgent = randomUUID();
    await seedSpaceOwnerProject(db.pool, { space: oversightSpace, owner: oversightAdmin, project: oversightProject, spaceType: "team" });
    await db.pool.query(`UPDATE spaces SET oversight_mode='summary' WHERE id=$1`, [oversightSpace]);
    await seedSpaceMember(db.pool, { space: oversightSpace, user: runOwner, role: "member" });
    const privateRunId = randomUUID();
    await seedRun(db.pool, {
      id: privateRunId,
      space: oversightSpace,
      owner: runOwner,
      agent: oversightAgent,
      version: randomUUID(),
    });
    await db.pool.query(
      `UPDATE runs SET visibility='private', instructed_by_user_id=$2 WHERE id=$1 AND space_id=$3`,
      [privateRunId, runOwner, oversightSpace],
    );
    const summaryRes = await w.getTrace(privateRunId, { spaceId: oversightSpace, userId: oversightAdmin });
    expect(summaryRes.statusCode).toBe(200);
    const summaryTrace = RunContextTraceSchema.parse(summaryRes.json().context_trace);
    expect(summaryTrace.withheld).toBe(true);
    expect(summaryTrace.withheld_reason).toBe("summary_access_only");
    expect(summaryTrace.last_confirmed_stage).toBeNull();
    expect(summaryTrace.attempts).toEqual([]);
    expect(summaryRes.json().invocation_snapshots).toEqual([]);

    // (b) Historical run with legacy delivery_metadata_json (no context_trace field)
    const sent = await w.rooms.sendMessage(
      { spaceId: w.space, userId: w.owner },
      w.room,
      w.sessionId,
      { content: "Legacy compatibility test turn" },
    );
    const legacyRunId = sent.run_ids[0]!;
    await w.execute(legacyRunId);
    // Strip context_trace from invocation_deliveries and inject a private note ref into legacy snapshot source_refs
    await db.pool.query(
      `UPDATE invocation_deliveries SET delivery_metadata_json = delivery_metadata_json - 'context_trace'
        WHERE space_id=$1 AND invocation_id=$2`,
      [w.space, legacyRunId],
    );
    await db.pool.query(
      `UPDATE invocation_snapshots
          SET safe_snapshot_json = jsonb_set(safe_snapshot_json, '{source_refs}',
            COALESCE(safe_snapshot_json->'source_refs', '[]'::jsonb) || $3::jsonb)
        WHERE space_id=$1 AND invocation_id=$2`,
      [w.space, legacyRunId, JSON.stringify([{ type: "note", id: String(legacyNote.id) }])],
    );
    const legacyForMember = await w.getTrace(legacyRunId, { spaceId: w.space, userId: w.member });
    expect(legacyForMember.statusCode).toBe(200);
    const legacyTrace = RunContextTraceSchema.parse(legacyForMember.json().context_trace);
    expect(legacyTrace.last_confirmed_stage).toBe("legacy_unrecorded");
    expect(legacyTrace.attempts).toHaveLength(1);
    expect(legacyTrace.attempts[0]!.recorded).toBe(false);
    expect(legacyTrace.unobservable.map((u) => u.code)).toContain("legacy_run_unrecorded");
    // Private legacy Note ref must NOT leak to member
    expect(legacyForMember.body).not.toContain(String(legacyNote.id));
  });

  it("records exact before/after token and char lengths when ContextWindowPlanner trims or blocks ranked items", () => {
    const now = new Date().toISOString();
    const spaceId = randomUUID();
    const userId = randomUUID();
    const current = normalizeContextItem({
      sourceRef: { type: "message", id: "msg-1" },
      acquisition: "direct",
      selection: "required",
      semanticRole: "user_input",
      trust: "user_confirmed",
      sensitivity: "normal",
      visibility: "private",
      ownerUserId: userId,
      spaceId,
      egressEligible: true,
      text: "Answer the question",
      revalidation: { status: "live", checked_at: now },
    });
    const longRetrievedText = "Evidence detail about budget constraints. ".repeat(120);
    const retrieved1 = normalizeContextItem({
      sourceRef: { type: "note", id: "note-trimmed" },
      acquisition: "retrieval",
      selection: "ranked",
      semanticRole: "reference_data",
      trust: "derived",
      sensitivity: "normal",
      visibility: "space_shared",
      ownerUserId: userId,
      spaceId,
      egressEligible: true,
      text: longRetrievedText,
      revalidation: { status: "live", checked_at: now },
      rank: 1,
      score: 0.9,
    });
    const retrieved2 = normalizeContextItem({
      sourceRef: { type: "note", id: "note-blocked" },
      acquisition: "retrieval",
      selection: "ranked",
      semanticRole: "reference_data",
      trust: "derived",
      sensitivity: "normal",
      visibility: "space_shared",
      ownerUserId: userId,
      spaceId,
      egressEligible: true,
      text: "Second ranked note that will not fit.",
      revalidation: { status: "live", checked_at: now },
      rank: 2,
      score: 0.5,
    });
    const planner = new ContextWindowPlanner();
    const planned = planner.plan({
      model: "small-window",
      items: [current, retrieved1, retrieved2],
      currentMessageItemId: current.id,
      outputReserveTokens: 100,
      modelWindowOverride: {
        catalogVersion: "test.v1",
        tokenizerVersion: "char-approx.v1",
        contextWindowTokens: 600,
        defaultOutputReserveTokens: 100,
        providerOverheadTokens: 50,
      },
    });
    const envelope = {
      id: randomUUID(),
      execution_control_snapshot_id: randomUUID(),
      setup_ref: { type: "work_context_setup", id: "setup-1", version: "1" },
      turn_request: {
        work_context_scope_id: "scope-1",
        expected_setup_version: 1,
        current_message_ref: { type: "message", id: "msg-1" },
        one_off_refs: [],
        invocation_purpose: "agent_task",
      },
      items: planned.items,
      source_trace: planned.items.map((item) => item.source_ref),
      window_plan: planned.windowPlan,
    };
    const trace = buildPlannedContextTrace({ envelope, itemMetrics: planned.itemMetrics });
    const trimmedEntry = trace.items.find((i) => i.source_ref.id === "note-trimmed")!;
    const blockedEntry = trace.items.find((i) => i.source_ref.id === "note-blocked")!;
    expect(trimmedEntry).toMatchObject({
      decision: "trimmed",
      reason: "ranked_item_trimmed_to_window",
      trimmed: true,
      trim_side: "head",
      original_chars: longRetrievedText.trim().length,
    });
    expect(trimmedEntry.original_tokens).toBeGreaterThan(trimmedEntry.planned_tokens);
    expect(trimmedEntry.delivered_chars).toBeGreaterThan(0);
    expect(trimmedEntry.delivered_chars).toBeLessThan(trimmedEntry.original_chars);
    expect(blockedEntry).toMatchObject({
      decision: "blocked",
      reason: "ranked_item_outside_window",
      trimmed: false,
      planned_tokens: 0,
      delivered_chars: 0,
    });
    expect(blockedEntry.original_chars).toBeGreaterThan(0);
    expect(JSON.stringify(trace)).not.toContain("Evidence detail about budget constraints");
  });

  it("traces enabled automatic knowledge retrieval selection, max_results omission, and live permission revocation", async () => {
    const w = await setupRoomWorld();
    // Cap retrieval_max_candidates to 1 via Space policy so the 2nd authorized candidate is omitted as truncated_by_max_results
    const policyRepo = new RuntimeContextPolicyRepository(db.pool);
    const currentPolicy = await policyRepo.getActive({ spaceId: w.space, userId: w.owner }, "space", w.space);
    await policyRepo.write({ spaceId: w.space, userId: w.owner }, "space", w.space, {
      base_version_id: currentPolicy!.id,
      policy: { constraints: { retrieval_max_candidates: 1 }, preferences: {} },
      reason: "Cap retrieval to 1 candidate for omission trace test",
    });
    const notes = new PgKnowledgeRepository(db.pool);
    const note1 = await notes.createNote({ spaceId: w.space, userId: w.owner }, {
      title: "ZephyrMatrix Architecture Decision",
      primary_project_id: w.project,
      visibility: "space_shared",
      plain_text: "ZephyrMatrix primary design rationale for architecture handover.",
    });
    const note2 = await notes.createNote({ spaceId: w.space, userId: w.owner }, {
      title: "ZephyrMatrix Backup Plan",
      primary_project_id: w.project,
      visibility: "space_shared",
      plain_text: "ZephyrMatrix backup fallback notes.",
    });
    const noteExcluded = await notes.createNote({ spaceId: w.space, userId: w.owner }, {
      title: "ZephyrMatrix Obsolete Draft",
      primary_project_id: w.project,
      visibility: "space_shared",
      plain_text: "ZephyrMatrix obsolete draft excluded by work context.",
    });
    // Exclude one Note in the recipient's Work Context Setup so scoped retrieval overfetches both authorized Notes
    // and exercises max_results truncation cleanly through the production Room path.
    const recipientMember = (await db.pool.query<{ id: string }>(
      `SELECT id FROM room_agent_members WHERE space_id=$1 AND room_id=$2 AND agent_id=$3 LIMIT 1`,
      [w.space, w.room, w.agent],
    )).rows[0]!;
    const recipientScopeId = await ensureRoomConversationScope(db.pool, {
      spaceId: w.space,
      sessionId: w.sessionId,
      roomAgentMemberId: recipientMember.id,
    });
    const workContext = new WorkContextService(db.pool);
    await workContext.create({ spaceId: w.space, userId: w.owner }, {
      work_context_scope_id: recipientScopeId,
      scope_kind: "room_recipient",
      project_id: w.project,
      project_folder_id: null,
      agent_id: w.agent,
      runtime_ref: null,
      pinned_refs: [],
      excluded_refs: [{ type: "note", id: String(noteExcluded.id) }],
      retrieval_preferences: { enabled: true, preferred_domains: ["knowledge"] },
      continuity_preferences: {},
      base_version: null,
      reason: "Enable knowledge retrieval with one excluded note",
    });
    await workContext.setRoomConversationRetrievalSwitch(
      { spaceId: w.space, userId: w.owner },
      w.sessionId,
      { enabled: true, preferred_domains: ["knowledge"] },
    );
    const projector = new RetrievalProjectionService(db.pool, knowledgeRetrievalRegistry);
    await projector.reindexAll(w.space);

    const sent = await w.rooms.sendMessage(
      { spaceId: w.space, userId: w.owner },
      w.room,
      w.sessionId,
      { content: "ZephyrMatrix" },
    );
    const runId = sent.run_ids[0]!;
    const finished = await w.execute(runId);
    expect(finished.status).toBe("succeeded");

    const ownerRes = await w.getTrace(runId, { spaceId: w.space, userId: w.owner });
    expect(ownerRes.statusCode).toBe(200);
    const ownerTrace = RunContextTraceSchema.parse(ownerRes.json().context_trace);
    const retrieval = ownerTrace.attempts[0]!.planned!.retrieval;
    expect(retrieval.status).toBe("executed");
    expect(retrieval.reason).toBe("executed");
    expect(retrieval.max_results).toBe(1);
    expect(retrieval.authorized_candidates_found).toBe(2);
    expect(retrieval.selected_count).toBe(1);
    expect(retrieval.omitted_candidates).toHaveLength(1);
    expect(retrieval.omitted_candidates[0]!.reason).toBe("truncated_by_max_results");
    const omittedNoteId = retrieval.omitted_candidates[0]!.source_ref.id;
    expect([String(note1.id), String(note2.id)]).toContain(omittedNoteId);

    // Revoking the selected Note must also hide the other Note's limit-only
    // omission, even though that other Note is still shared.
    const selectedNoteId = [String(note1.id), String(note2.id)].find((id) => id !== omittedNoteId)!;
    await db.pool.query("UPDATE space_objects SET visibility='private' WHERE space_id=$1 AND id=$2", [w.space, selectedNoteId]);
    const hidden = await w.getTrace(runId, { spaceId: w.space, userId: w.member });
    expect(hidden.statusCode).toBe(200);
    expect(hidden.body).not.toContain(selectedNoteId);
    expect(RunContextTraceSchema.parse(hidden.json().context_trace).attempts[0]!.planned!.retrieval)
      .toMatchObject({ selected_count: 0, authorized_candidates_found: 0, omitted_candidates: [] });
    await db.pool.query("UPDATE space_objects SET visibility='space_shared' WHERE space_id=$1 AND id=$2", [w.space, selectedNoteId]);

    // Revoke member's access to the omitted retrieved note -> member no longer sees it or its pre-filter count!
    await db.pool.query(
      `UPDATE space_objects SET visibility='private' WHERE space_id=$1 AND id=$2`,
      [w.space, omittedNoteId],
    );
    const memberRes = await w.getTrace(runId, { spaceId: w.space, userId: w.member });
    expect(memberRes.statusCode).toBe(200);
    const memberTrace = RunContextTraceSchema.parse(memberRes.json().context_trace);
    expect(memberTrace.attempts[0]!.planned!.retrieval.omitted_candidates).toEqual([]);
    expect(memberTrace.attempts[0]!.planned!.retrieval.authorized_candidates_found).toBe(1);
    expect(memberRes.body).not.toContain(omittedNoteId);
  });
});
