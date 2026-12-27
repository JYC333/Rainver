# Module: Project Work Docs

## Status

Implemented. Server module `server/src/modules/projectWorkDocs/`, schema
`server/src/db/schema/projectWorkDocs.ts`, wire contract
`packages/protocol/src/projectWorkDocs.ts`, Web panel
`apps/web/src/modules/projects/notes/WorkDocsPanel.tsx` (supplies the **Project docs** folder
in Project Notes: numbers, names and stages `workDocNames.ts`, the overview and empty state `WorkDocsOverview.tsx`,
its menu and dialogs `WorkDocsDialog.tsx`, `WorkDocsReview.tsx`, `WorkDocsBackfill.tsx`; mounted across
tree, compact strip and editor navigation).

## Purpose

A Project keeps a structured, living set of working documents — what was
decided and why, what was rejected, what is still open and where work stopped —
so the next conversation, Agent or person continues from the last decision
instead of rereading logs. The documents are ordinary Project Notes: people find
and edit them in the Project's Notes tree, history and rollback are the Note
revision chain, and links/backlinks/search are the Note ones. There is no second
document store, no local folder and no file synchronisation.

## Reuse / Dependency Check

- Documents, revisions, stable block ids, search, links, history: native Notes
  through `NoteWriteScope` (`knowledge/noteWriter.ts`). Revisions carry the
  source `ai_work_docs` (also the first revision of a created document,
  `NoteInsert.initialRevisionSource`) so History attributes system writes.
- Background organisation: the bounded ProviderTask Run
  (`runs/providerTaskRunHandler.ts`, `runs/boundedProviderTaskRun.ts`) — frozen
  prompt on a queued private Run, per-attempt authorization, egress policy,
  `spend: {kind: "run"}`, `claimBound`, `allowProviderFallback: false`,
  `singleAttempt`, `deadlineSeconds: 180` and the Run-terminal transaction for
  the writes. No new executor, no Agent loop, no second or daily budget.
- Organisation by a chosen Agent: the ordinary managed Agent Run
  (`createQueuedRunWithBudgetAdmission`, the Runtime Context Gateway, the Host
  launch, `runs/structuredOutputValidation.ts` for the declared result), closed
  with what already existed: `prompts/reading/closedContext.ts` (a Work Context
  that retrieves and pins nothing), the read-only Host sandbox
  (`readOnlyWorkspaceHostRefusal`), run-scoped CLI profiles, and the tool guard
  of the runtime trial, extracted to `runs/toolFreeController.ts` and shared.
  Runtime choice and its problems come from
  `sessions/conversationBackendRepository.ts#listOptions`, the Agent list from
  `projects/projectAgents.ts`. No new dependency, launcher or login path.
- The model for organising: the catalog is that same `listOptions` answer (a
  Host's reported options, or the bound provider's own list), the launch is the
  conversation's strict session option (`sessions/sessionConfig.ts`,
  `runs/cliConversationProtocol.ts`) or its provider binding
  (`runs/remoteProviderBinding.ts`), and a runtime's own switch is read from
  `runs/runtimeModelFallback.ts` (ADR 0037). No second catalog or launcher.
- What a turn holds of anybody's own: `runs/contextTaint.ts` (`sensitiveConversationReads`,
  `conversationSourceFacts`, `readRunContextTaint`, `runSensitiveReads`), read by
  `projectWorkDocs/admission.ts`. The permission a mailbox has for a Project is the existing standing consent
  (`plugin_data_grants`, purpose `project_results`: [Sources](sources.md#reading-for-the-owner-and-results-for-the-project)).
- Restructuring moves the blocks of the native Notes themselves (`restructure.ts`); undoing one document is its
  ordinary Note history. Directories of their own are Notes folders with the same placer and navigation (`sets.ts`).
- Upkeep is a scan on the server's existing scheduler (`upkeep.ts`), with the ordinary job, Run and budget.
  No new dependency, queue, notification or authorization service.
- Detail-read audit: `contentAccess/audit.ts` (B11).
- Agent capture/read: two `agent_tool` System Actions behind the Room
  conversation scenario allowance; human commands are Operation Core
  registrations with route adapters.
- Audience: `projectWorkDocs/audience.ts` — `projectConversation` (a live
  session of this Project and who reads its history: a Room conversation's
  Room audience through `plugins/dataAccess.ts#runAudience` /
  `rooms/threadReferences.ts#roomAudience`, nobody added beside it),
  `runReaders` (a Run's candidate audience asked of the Run's own content read
  gate at `full`, no oversight, and the Room gate
  `access/contentAccessSql.ts#roomRunReadAccessSql`), `turnReaders`
  (conversation ∩ Run), `capturedTurnReaders` (conversation ∩ Run, or the
  conversation alone for a Room turn whose Run held only that turn:
  `runs/contextTaint.ts#isRoomReplyBaseline`), `outputReaders`
  (conversation ∪ Run), `ownDirectConversation`; and
  `projects/access.ts#projectReaderIds`.
- Placement, navigation and retry: the same `NoteWriteScope` in the settlement's
  transaction, the note revision chain to recognise the system's own lines, and
  the server job queue's `scheduled_at`. No new worker, queue or dependency.
- Going on by itself: the queue only wakes; what may be done lives on this module's own rows, since a
  queued job cannot be recalled when a setting changes. `nativeProfileFingerprint` and the credential
  rows give the executor's identity, `visibleMessagePathAgainstHeadSql` the history of many conversations at once.
  A lost document returns through `knowledge/noteSystemRestore.ts` on the Note writer's own scope and locks.
- Taking over: one item of the Runtime Context Gateway (`runtimeContext/productionAcquisition.ts`,
  its Delivery authorization, window planner, snapshot and resume check), topic terms from
  `agents/noteRecallTerms.ts`, audiences from `audience.ts`. No second prompt channel, index or search.
- Markdown export: `fflate` (already a server dependency) builds the zip.
- Progress: Tasks through `tasks/releaseGate.ts#taskReadableSql`, saved work from
  `workspace_change_sets` (with `workspaceOverview.ts#missingBranchSql`) and merges from `task_merges`, both behind
  `workspaceContributorsReadableSql`. No git command, new table or copy of a status.
- External option considered: writing Markdown files into a Project Folder.
  Rejected by the request (no local folder dependency) and by B17/B19.

## Tasks and documents

Each fact has one home. **Tasks** hold what changes as work moves: the list, status,
owner, due date, progress and deliverables. **Work documents** hold what should
still be readable later: background, decisions and reasons, rejected options,
evidence, open questions, design, results and the context needed to resume. A
document may cite a Task by link; it never copies the Task's fields or a Task list.

| In one turn | Task actions | Capture |
|---|---|---|
| Only Task changes | yes | nothing |
| Only knowledge, a decision or a question | no Task is created for it | yes |
| Both | the work, once | the decision and why, once |

- The conversation rule is `PROJECT_WORK_DOCS_POLICY`; `PLAN_ACTION_POLICY` adds that
  creating a Task records work and starts nothing. The organiser and backfill prompts
  carry the same split (`METHOD_RELEASE` `wd-method-2.0.0`), and so does the reading
  protocol of `00`.
- Pure Task changes are kept out where entries are made: the conversation rule and the
  backfill prompt capture none, and a message that mixes both yields only its knowledge,
  blocker, reason or handover part. Nobody is asked about one that slipped through. An entry
  the organiser calls Task state (`skip`) is closed on the record (`discarded`, reason
  `task_state`) only when its kind may be nothing else (`process`, `continuation`, `material`) and
  its words hold no reason, blocker, finding or handover (`onlyTaskState`); it stays listed in the
  organising log and can still be applied. Any other `skip` is not believed: the entry's own words are filed.
- A Task link (its words, then `/tasks/<id>` as the address) in organised or confirmed text becomes a link only for a live
  Task of the same Space and Project (`taskReferences.ts`). Any other id keeps its words
  and loses the link. Following a link asks the Task's own read access.
- `taskIdOf` is the only reading of a Task address, for rich text, Markdown, the retention check and
  writing alike. Every Space or Project the address states must be this one, so another
  Project's address is neither rewritten as a local link nor counted as keeping one. An id that is not
  validly encoded or could not be a stored id never reaches a query and never stops the rest of the batch.
- In Markdown a Task link is recognised only when everything between its brackets is a Task address:
  optional `/spaces/<id>` then `/projects/<id>`, `/tasks/<id>`, an optional `/`, an optional query and an
  optional fragment. An id is ASCII letters, digits, `_`, `-` and whole `%XX` escapes; a query or fragment is the
  RFC 3986 characters without parentheses, so other scripts must be percent-encoded there, and so must any
  `#` after the one that starts the fragment. Such a link that
  names no live Task here keeps its words only. Anything else (a bad escape such as `/tasks/%`, prose in the
  address, a second bare `#`, no closing bracket) stays exactly as typed, and the links after it are read on their own.
  Limit: ASCII text run onto a valid query without a space and closed by an outer bracket
  (`/tasks/<id>?a=b,done)`) is itself a valid address and is read as one.
- A Task's name is given its link back only in text that is certainly prose: never in code, a link, or what
  may still be an unclosed link's address. An unclosed Task address ends with its id. Another unclosed
  address (or a Task's query) ends after its ASCII characters (square brackets too, as in an
  IPv6 host, unless they start another link), unless a letter or digit of another script
  follows directly; it then reaches the next space or link.
- The outline the organiser reads keeps a live citation's address (`/tasks/<id>`) beside its words, so an
  `update` can keep it. `carryTaskLinks` compares what an update removes with what it writes: words that still name the Task get their link
  back; a live Task whose citation would vanish without being listed in `dropped_task_ids`
  keeps the original paragraph, and what the records say goes beside it. Ended, deleted or foreign
  Tasks are let go and never added back.
- Whether work is merged, deployed or under review is neither captured nor written: see **Progress**.
- Resuming reads both: `project.work_docs.read` returns `live_state` (`tasks: "task.list"`, and what is under way now),
  and the policy asks for `task.list` before saying what is open or done. Documents
  written earlier are not rewritten; where one still names a status, the Task decides.

The split is an instruction to the Agent plus the server checks above. The server does
not judge whether a sentence repeats a Task, so a model can still word one badly.

## Method rules (better-notes adaptation)

`projectWorkDocs/method/betterNotesMethod.ts` is the only home of the rules.

- Upstream: WhyAI better-notes, body v1.0.1 (catalogue tag 1.0.0). Internal
  method release `METHOD_RELEASE` (compatible corrections ship with Rainver
  releases and apply to every Project) and structure version
  `STRUCTURE_VERSION` (pinned per Project).
- **One set, flat, `00` first.** A Project's documents lie in one Notes folder initially named **项目文档**. `00. 顶层：…`
  is made first: an index or a charter with the Project's actual goal (its current Brief's; said to be missing when there is
  none), the dependency map of the groups, how each group works (`expand` from its lead, or `summarise` into it), the
  continuation points and the reading protocol. `01. 背景：…`, `02. 边界：…` and `90. 复盘：…` are always there.
- **Groups are a process, a content spectrum or a mix** (`basis`), numbered 1–8 by what depends on what. There is no fixed
  list of stages and no subject is built in. Several may be open at once (`parallel`: it depends on none that is open).
  `X0` leads a group with a synthesis, an overview of its documents and the guide; the server makes a missing one.
- **A group closes on four conditions together** (`WORK_DOC_CLOSING_CONDITIONS`): its core conclusions suffice, nothing open
  blocks what follows, the next group really builds on it, and its lead can be taken over. The organiser reports a `group_change`
  with evidence for each. `WorkDocsPlacer.considerGroupChange` holds it only at confidence ≥ 0.9, when all four are met
  with evidence, the lead has or gets a synthesis, and an entry of this batch settles something (`decision`, `conclusion`,
  `continuation`, `process`), said live or confirmed, after the group began. Time, number of records, a new topic, a full group
  and backfilled history open nothing. The change is made (`enterGroup`) in the transaction that writes that evidence, and
  its grounds stay in `groups_json`. A closed group is still supplemented. Nobody is shown a preview or asked per group.
- Numbers: `03`–`09` global references, `91`–`93` retrospectives from other angles, `95`+ deprecated traces, kept. No group
  after the eighth is opened. Three-digit slots (`100`–`109`, …) of an earlier release are still read and
  supplemented; none is added.
- **Titles and numbers are the server's.** `NN. 短词：说明`: a short word of more than one character, taken from upstream's six
  families first (`CORE_WORDS`; its replaced words are corrected, `WORD_ALIASES`), proper names exempt; a description of 4–15
  units; at most 80 characters, no emoji. The organiser gives a name and what it covers; `readRequestedTitle` corrects what
  does not fit. `allocateDocument` finds the document of that name, else gives the next free number, a `V2`, or a dated
  parallel piece `YYMMDD-主题：说明`; a number is used twice, under another name, only when all nine are taken. Nothing is ever looked up to be
  written over by number alone.
- Each document opens with its own **定位** and **使用方式** (its own words, not a template's). Method, retrospective, research and conclusion
  documents put what holds first. One fact has one document and is referred to elsewhere.
- What is recorded: the eight lasting kinds (`ASSET_KINDS`). Small fixes and logs get no document of their own.
- Sources stay traceable: each organised passage ends with where it came from; repeated lines for the same source are
  gathered into one (`sources.ts#tidySources`).
- Agents read `00`, then the relevant `X0`, then only the details needed.

A future structure version is previewed and switched as a whole after a person
confirms it; there is currently only one structure version, so the preview
reports none available. No method selector exists.

## Data model

| Table | Role |
|---|---|
| `project_work_doc_settings` | One row per Project: `enabled`, pinned `structure_version`, `method_release` seen, `history_boundary_at`, the folder, `executor` (`api` by default, or `agent` with `executor_agent_id` and `executor_profile_id`, and optionally `executor_model` with the `executor_model_binding` it was chosen on), optional provider/model, groups (`groups_json`), `revision` for optimistic concurrency, `recovery_json` (the one thing planned or stopped for waiting records) and `automation_since` (when a person last turned it on or changed what organises) |
| `project_work_doc_entries` | Captured changes: kind, summary/detail, topic, source (session, run, message, time), audience (`project` or `private` + owner), why it is private (`restriction`) and what its turn held of anybody's own (`held_sources_json`), status (`pending` → `claimed` → `applied` / `unplaced` / `discarded`; `needs_review` only from earlier releases), applied note/version, suggestion (one `id` for all its entries, the document or the new title proposed, `block_hashes` when it names a passage), attempt count, `retry_after`, indexed (not unique) `dedupe_key` |
| `project_work_doc_documents` | Which Notes are work documents: slot code, group, status (`active`/`deprecated`), `superseded_at` (gave its place to another one, **One present document for a place**), structure version, `system_blocks_json` (block id → hash and entries of each paragraph the organiser wrote from entries; templates, headings and source lines are never recorded) and, under `nav:index`, `nav:groups`, `nav:guide` and `nav:overview`, the lists the system keeps with the hash of each of its lines and what a person took out; `nav:gist` (a document in one line) and `nav:summary` (a lead's synthesis, its blocks), each with a hash of what it was written from; `nav:retired` (entries of a table taken out of a lead); a paragraph's `reviewed` (the merges it was checked against) |
| `project_work_doc_jobs` | Consolidation and backfill attempts: kind, status, Run, requester, claimed entries, range, result, the executor's `route_hash` and `credential_hash`, `backfill_id` of a batch; one active row per Project (partial unique index) |
| `project_work_doc_backfills` | One person's authorised backfill: scope, range, frozen executor hashes, the cursor (message time in microseconds, id, offset in a partly read message with its hash), progress, status and reason, failures, next attempt, `root_run_id`; one unfinished row per person and Project |
| `project_work_doc_collections` | A directory of its own: name, goal, acceptance, folder, its own `groups_json`, and what showed the three conditions (`evidence_json`). `project_work_doc_documents.collection_id` puts a document in it; null is the main set |
| `project_work_doc_changes` | One line per change of a document as a whole or on a person's request (write, rename, merge, split, deprecate, open a directory, move, withdraw), who and which Run, why, and the request it answered (`request_key`, unique) |
| `project_work_doc_sources` | What a held document rests on: whose mail or private content, where it stood (directory, number, group) and when its owner released it. It outlives the document: only a release ends a hold |
| `project_work_doc_deliveries` | Which Run was given which document or record, so a later turn that repeats what was since withdrawn is known to |
| `project_confidential_marks` | What a person called confidential: a conversation, message, passage or mail; lifted, never deleted on its own. It stays, with a marked passage's words, while the purged conversation keeps its row, and goes with that row |

Settings rows for Projects that existed when the migration ran are inserted by
the migration with `history_boundary_at = now()` (only new content is
processed). A Project created later gets its row lazily (on its first command
or capture; the state GET never writes) with the boundary at its creation time.
Both start enabled.

## Flows

**Capture.** In a Room or Project conversation the current Agent calls
`project.work_docs.capture` (rule `PROJECT_WORK_DOCS_POLICY`) with up to six
entries about this turn only: `decision`, `rationale`, `rejected`,
`open_question`, `continuation`, or a topic kind (`research`, `design`,
`conclusion`, `rule`, `material`, `process`, `insight`, `lesson`). The executor
refuses Runs without a conversation, the work-doc ProviderTask capabilities (no
recursion) and every Run whose effective root (`effectiveRunTrigger`: delegated,
continued and automation/scheduled chains resolve to their root) is not an
attended `manual` turn with an instructing person (`unattended_origin`; refused
in the executor, not through `ORIGIN_GATED_PROJECT_WRITES`, so no approval card
is raised). It records at most 18 entries per Run. Disabled: nothing is written.
The entry time is the turn message's time (else the Run's); before the
setting's `history_boundary_at` it is refused (`before_history_boundary`).
Audience is never taken from the Run's visibility label (a Project direct
turn's Run is `space_shared`; its conversation is one person's). The session
must be a live conversation of this Project (`conversation_unavailable`) that
the instructing person reads (`not_conversation_reader`); the readers are
`capturedTurnReaders` (unknown on either side is unknown). A Room Run is
`selected_users`, granted to the Room's active roster when it starts; the
mainline enrols people on first open and a later member never gets an older
Run's grant, while the mainline conversation is read by every Project reader.
So what the Run alone holds (tool results, reads, its log) reaches only those
who read both the conversation and the Run through its read gate and the Room
gate (`runReaders`: a grant held after leaving the Room or Project, or outside a
frozen conversation's audience, does not count). Only a Room turn whose recorded
context is its own Room turn, and at most the Project documents given to it
(`isRoomTurnProjectContent`; merge-only, so a later read only narrows) rests on the conversation's readers alone. `project` only when every
Project reader is among them **and** what the turn holds admits what this entry says (**Sources of a turn**);
otherwise `private` to the instructing person, with the reason returned
(`restriction`, `kept_private`), each entry by itself. The Agent says once, to that person only, what was not recorded and why. A duplicate is only an unchanged repeat: the same audience,
owner, kind, topic, normalised summary and detail (NFKC, case and spacing only;
digits and punctuation count) as the latest live entry of that kind and topic
(searched page by page until that entry is found, never within a fixed recent
window), decided under the setting row lock; a decision changed and changed back is
recorded again. Rooms carry the rule in their standing context; direct Project
chats get the same rule through the Work Skill prompt pointer (`workDocs`
option, set when the Run is granted `project.work_docs.capture`).

A dispatched Task's Run has no conversation. It holds both tools
(`dispatchToolAllowance`) and records under the same attended-origin gate: its readers are the
Run's, and it is `project` only when nothing the Run holds is anyone's own, the
person's own private content included.

**Sources of a turn** (`admission.ts`). A turn may hold private mail, a person's notes, memory, a held document, a passage
called confidential, or words copied from another conversation. What it held is what the server recorded at delivery, inherited
from turn to turn; what a model says it used is never asked. Each source is weighed by whose it is and who reads the Project:

| Source | What rests on it |
|---|---|
| Its owner allowed this Project the mailbox's organised results | recorded for the Project |
| Its owner is the only reader of the Project | recorded and organised, in documents held to that person (**Held documents**) |
| Mail without that permission, another person's private content | stays with the instructing person: `mail_not_shared`, `private_source` |
| Marked confidential | `confidential` |
| Unknown owner, incomplete record, a bounded task's transcript, an untrusted copy | `source_unresolved` |

One protected read does not make a conversation private for good. A turn before the read is judged without it, and a sentence that
the conversation said by itself is the conversation's: words written before anything protected arrived, or typed by the one
person it belongs to (`independentTexts`, `saidFrom.ts#saidIn`: every number, name and word of substance must stand in
one such text; a doubt answers no). What cannot be told apart stays private. The same rule decides capture, admission, finalize,
the state, read-back, sharing, backfill and **On request**. The verdict names what keeps this very text back (`blocked`), so the reason told and the
way out always belong together; of several the foremost is told, and on a person's request their own notes are left out of it, not what else is there.
Text that stands apart from what is protected, but may rest on the only reader's own content or names a held document of theirs, is recorded and held with that; a mark it has nothing of is not told as its reason.

**Held documents** (`documentSources.ts`). While one person alone reads a Project, what is organised from their own mail or notes is
written into documents private to them from the first write. Records resting on nothing of anybody's are organised in passes of their own that
never read a held document. The shared `00` and group leads belong to everybody and are never held for what they list: they
name no held document, directory, goal or group title (`navigation.ts`, `held_by` in `groups_json`), and a synthesis for others rests only on
what they read; what is held is found in Project docs and in its owner's own handoffs. A directory is named to whoever reads its own `00`, also
in an export or a handoff that has another document of it; until everybody does, its folder is called `独立目录（内容未向项目开放）` (`nameSetFolder`), for folders are listed to every reader.
What is kept opens on a recorded release and on nothing less (`pastSources`): deleting, deprecating or moving a document, and releasing the others, releases nothing. A group's title
and grounds are told once every document of its owner's that was ever held in it is released; a lead made for it before says nothing of it. A directory is one person's until its `00`, or everything a `00` of it was
ever held for, is released: what it lacks is made again for them alone, all four required documents included (`keptDirectory`). The owner goes on finding both under their names.
What deleted documents left is offered with the rest (`held.note_ids`), said as such in the panel, and opened by the same release or by allowing the mailbox it rested on.
A held document in the trash or archived (`held.restorable`) is no deleted one: released, it is read in full by everybody as soon as it is back, and the panel names it so. One moved out of the Project keeps its own visibility:
only the names it left are opened. Whoever releases holds the setting row before any document; an authorization takes it after the mailbox and its consents, the order of `lockProjectMailConsents`, for the documents may be under upkeep that no consent of a first authorization stops.
When somebody joins they read the rest, and see only how many documents are not listed for them. The owner opens held documents by allowing the mailbox for the
Project, or names them and confirms (`project.work_docs.document.release`); access then returns to what it was.
Where 0059 had run before 0060, a `00` or a lead could be held only for the list it kept. 0060 drops that distinction and opens nothing: the list's
history says the held titles, so such a document stays private to its owner like any other held one, and everybody else gets a `00` and a lead of their own.
Before 0061 a hold went with its document. 0061 notes where each held document stood, and keeps a directory without a `00`, and a group whose title or grounds are held,
closed until their owner releases all they hold: what was deleted before left no trace of whose it was. A directory that was already made again for everybody before the upgrade cannot be told from one that always was theirs, and stays as it is.

**One present document for a place** (`places.ts`). A `00`, another required document or a group's lead that is or was held may stand beside the one everybody was given instead. The latter has the place, for
good: the earlier one is `superseded` (`settlePlaces`, stored, never worked out from who reads what), also when its owner opens it. It keeps its words, number, id, links, history and readers, needs nobody to clear it up, and may be deprecated.
Nothing is organised into it, handed on or continued from it; the lists take nothing new in it and name it `旧版`; a number or a name means the present one, and only its id reaches it (`atPlace`, `resolveDocument`): what fits only the earlier one, its whole title included, is refused with both (`document_superseded`), never taken for a like document, one of another directory or a new one, also while the present one is in the trash. The closer name comes first, wherever the documents lie: the whole title, that without its number, a part of it (short word, description), then what is only like it; among equally close ones the main documents' present one, then an earlier one (refused), then another directory's. A directory is still named to whoever reads a `00` of it, earlier or not; only the present one is linked as its `00`. Its owner's own lead goes
on for them while it is held. It has the place again only once the present one is deleted for good (`reinstate`). Two documents of one number that were never held to anybody are not chosen between: naming them stays ambiguous.

**Confidential** (`confidential.ts`, `project.work_docs.confidential`). A person may name a passage, a message, a mail or the whole
conversation. The mark covers that and what is said from it, in later turns, in conversations it was copied to, and for a mail in every conversation of the
Project that read the same mail of the same mailbox. A sentence is judged by what it says (`saidFrom.ts`: the amounts, dates and
quantities in any form, the names and the wording): a bare retelling such as "预算 18 万" is held, a year, a version, an API or a document's number is not, and
unrelated content goes on being recorded. Setting a mark takes back what already rests on it (`withdrawal.ts#takeBack`), followed through
every step: records and their shared copies, passages written from them or straight from such a turn, documents based on those, what a merge, split
or directory carried on, syntheses, one-line summaries, titles, group names and grounds, suggestions, and an organisation under way. Records that said something else in a mixed passage
are organised again without it. A session that was given such a passage starts fresh (`revokedWorkDocsSession`). A passage a person has edited is
never changed: it is named to them (`still_in_documents`), as is a document written from it without a visible trace (`written_from_it`),
and a document's history keeps its earlier text, which is said. Only its maker sees or lifts a mark (`project.work_docs.confidential.lift`).
Only marks decide what goes, not who reads the conversation: a copy shared from the owner's own chat goes back like any record, unless they shared it after marking.
It is judged by the conversation as it stood when it was shared (`copyMarks`), so words of a later turn put into it count, and what was said only afterwards does not; the two times are compared to the microsecond, both taken under the Project's setting row.
A record is kept back for each mark's own maker, whoever's marking took it along. A text that only names somebody's held document is told that reason, not a mark it has nothing of.
Each withdrawal records the marks its passages rest on (`marksIn`), so lifting those gives it back while unrelated marks stand; text a conversation has only
from a passage since withdrawn is refused on request as well. A directory's name, goal and acceptance that say it are replaced (unless the turn that opened it, or a passage that stands, says them by itself),
and with the name its folder, its required documents' titles, the lists and every link label the system wrote. A folder a person named is theirs and told (`still_in_folder_names`). Lifting does not bring a replaced name back.

**Judged again** (`recheck.ts`). When an owner allows a mailbox, releases a document or lifts a mark, and in the regular upkeep, private
records kept back for their sources are judged as things are now. One that is allowed becomes a new Project record, checked for
repetition; the private one is closed as its source and never turned public. Every such record comes up in turn, however many there are. One kept only for who reads its conversation is left for its owner to
share. Conversations an earlier backfill left out are read under that person's request, range and executor, once;
one whose requester may no longer write the Project is passed over, and any other failure is still one.

**Executor.** `settings.executor` says who organises: `{kind: "api"}` (the
default, and every Project's state before the setting existed) or
`{kind: "agent", agent_id, runtime_profile_id, model}`. It covers automatic
organisation, **Organise now** and backfill alike. The API provider and model
stay stored while an Agent is chosen, and are never used by it. There is no
fallback in either direction: a chosen executor that cannot run is a stated
`executor_problem`, and the entries stay `pending`.

**Agent.** `executor.ts#checkWorkDocsAgent` answers for one person: the Agent is
an active standard one on this Project's Agent list that they read, the Profile
is an enabled Host-bound one of that Agent, and

| Problem | Meaning |
|---|---|
| `agent_unavailable` | inactive, off the Project's list, unreadable, or its Profile is gone |
| `agent_host_owner_only` | a paired machine of someone else: only its owner's own triggers may use it, so nobody spends another person's login |
| `agent_offline` | its Host is not connected |
| `agent_runtime_unavailable` | not installed, or its provider is unusable |
| `agent_login_required` | a runtime on its own login has none it can use (below) |
| `agent_isolation_unsupported` | the Host cannot confine a Run to read-only |
| `agent_egress_disabled` | the Space forbids sending content where that runtime sends it, judged on the chosen model |
| `agent_model_unavailable` | the model chosen for organising is no longer offered, or was chosen on another runtime, provider or Host |

A native-login Agent needs no API: the Run uses its Host's own runtime login.
Such a Profile stores no model, so the runtime's own default answers unless one is
chosen (below). Whether it
has a login to use is the conversation's rule
(`sessions/executionRuntimeAvailability.ts#hostInstallationAvailability`): a copy
reported `logged_in: false` is refused unless it reports an available session;
an unreported login is not. A `login_unshareable` copy ([hosts](hosts.md)) must
also list a model without signing in, as the source trial requires. A Profile
bound to an API provider never depends on the Host's login. A Host that is
offline is `agent_offline` whatever its last report said.

`billing` says what it runs on, before anything is saved, and claims a signed-in
account only when the Host reported one: `provider`, `login`, `login_none` (no
account; only a session opened without one), `login_unshared` (models without
sign-in only) and `login_unknown` (not reported, or another person's machine).
It is a statement for the reader, never a routing input.

**Model for organising.** `executor.model` is this Project's own choice among the
models that runtime offers; absent or null follows the Agent's default. It is
separate from `consolidation_provider_id`/`consolidation_model` (the API
choice) and changes nothing of the Agent, its Profile or its conversations.
`GET …/work-docs/agents` lists each runtime's `models`: for a native login what
its Host last reported for that copy, for a bound provider that provider's
configured models, never the login's. `default` is not a model. The list is empty when the runtime
offers no choice (for example a runtime that reports none) or the Host is not
the viewer's; the form says so and the Agent's default is used.

The choice belongs to the Agent and Profile named with it. A command that names
an executor without a model starts from the default, so switching Agent, runtime
or API carries nothing over. `executor_model_binding` (a hash of runtime,
backend, provider and Host) catches a Profile edited in place: the same name
elsewhere is another choice. The form then lists the earlier choice (disabled) apart from
the same name offered now; picking the latter saves it for the new binding. A CLI update keeps it. Nothing stands in for a model
that is gone: the setting keeps naming it (`agent_model_unavailable`), nothing is
queued and entries wait until a person chooses again or resets. A viewer who does
not see the Agent is not told its model either.

Saving the setting refuses every problem except `agent_offline` (422). The state
gives the viewer's own `executor_problem`; admission asks for the requester. Automatic
admission that meets a problem claims nothing.

Admission freezes Agent, Profile, `profile_hash` (`nativeProfileFingerprint`:
runtime, backend, model, Host, installation), and `request_hash` over the exact prompt and
instruction, beside what an API job freezes (`agentRunContract.ts`). A chosen model
is frozen as `agent_model`, the runtime's own session option, and set as the Run's
strict `acp_session_config`; without one neither is set. The Run is
private, has the same lineage (`system` child of the asking turn, or `manual`),
`max_attempts: 1`, `max_duration_seconds: 600` and normal Agent-Run budget and
usage. What closes it:

- context: the rules, the output schema, the isolation instruction and the
  frozen batch, nothing else. Persona, Project instruction and brief, Room identity,
  retrieval and history are omitted (`work_docs_executor`; the closed kinds of Run share `runs/closedAnswerRun.ts`);
- tools: no grant, no work surface, no connected account, hence no capture,
  delegation, Skill or Project write. A permission request is refused and the
  first tool call stops the launch (`tool_use_refused`);
- workspace: an empty managed directory mounted read-only, no Project Folder,
  and a CLI profile that belongs to this Run alone;
- a provider-bound Profile is pinned at the proxy to the chosen model, else its
  own (`conversationBindingModel`; `effectiveRunProviderModel` judges egress on
  the same one), through the same lease, credential and usage path.

`agentDispatch.ts#assertWorkDocsRunDispatch` repeats the whole check (requester,
setting, method, job, frozen entries or messages and documents, closed context,
hashes, Agent availability, the frozen model still offered and still the one the
Run asks for) when the Run is prepared, in the context gateway and
right before the launch; a refusal sends nothing and names its reason on the job.
A failure before any launch counts no attempt against the entries, nor does a job of either kind queued under an earlier
release's rules, which is refused unsent (`rules_changed`, recorded on the Run where it is refused; one that had
already been sent and then failed is an ordinary failure): it is planned again, and is no failure for the cooldown,
the automatic retries or a backfill's stop.

A runtime can still refuse a listed model. If its live session does not offer it,
refuses it or stays on another, the launch ends before the prompt
(`agent_model_refused`): nothing was sent, no attempt is counted, entries wait. If
the runtime itself reports that it answered on another model (its declared
notice, ADR 0037; Claude Code and Codex have one), the result is not written
(`agent_model_replaced`, an attempt counted). A runtime that switches without
saying so cannot be detected. Neither moves to another model, Agent or the API.
The job keeps the model it ran on (`agent_model` in the state), and the folder and
settings say so until a later job or another choice.

The Agent only returns text. When its Run succeeds, the
`project_work_docs_reconcile` job validates the declared output strictly against
the same contract as a provider's answer (`invalid_output` otherwise: nothing
written, an attempt counted) and applies it once, under the job row lock, through
the same whole-batch check (`batch_changed`), writers and person-edit protection
as below. An answer is read by the contract its Run was queued under
(`CONSOLIDATION_ANSWER_CONTRACTS`), so one from the release before still counts.
Turning the setting off ends the active job; its Agent Run is stopped
on the Host and a late answer is not applied. Changing the executor applies from
the next job; a running one keeps what it froze.

**Provider.** With the API executor, organisation and backfill run only on a provider and model
resolved and frozen at admission: the Project's chosen provider (its chosen
model, else the provider's declared default) while it is still granted to the
Space, otherwise the first entry of the Space's `project_work_docs` task policy
(its model, else the provider's default) when granted. Nothing else is tried
and no model is inferred downstream: no provider gives `provider_required`, a
chosen one no longer granted `provider_unavailable`, a provider with neither a
chosen nor a declared model `model_required`, all shown in the settings and backfill dialogs (backfill and **Organise now** are disabled meanwhile). An empty
or blank model name is refused (422), never read as "default". The frozen
provider and model go into the Run's contract (a frozen authority without a
model is refused), and every attempt and every physical send checks that the
route it resolved carries exactly that provider and model.

**Consolidation.** A key change (`decision`, `rejected`, `conclusion`,
`continuation`), or five pending Project entries, triggers one background
organisation when the instructing person writes the Project, a provider
resolves, no job is active and the last failure is older than the cool-down.
Automatic admission only claims entries from `history_boundary_at` on (by their
source time) whose `retry_after` has passed; **Organise now** claims every pending one. Admission claims up to 40 pending Project entries (entries whose
conversation no longer admits the Project audience are first narrowed back to
private) and freezes the provider, method release, structure, each entry's
fingerprint and the outline of admissible documents (Project-visible, no Source
lineage; each block with its stable id, when what it says was said (`as_of`) and whether the organiser may update it)
on a queued private ProviderTask Run. The Run is a child of the turn that asked
(`parent_run_id`, `trigger_origin: system`) so credential policy decides by that
turn's root (`spend: {kind: "run"}`); **Organise now** creates a `manual` Run
for the person. Either way it is
[routine background](agent-attention.md#reading-automation-and-result-presentation): no
conversation, Task or work list is active or unread for it, so the state and any problem
are told here, in the folder and the settings. Lock order everywhere: Project (FOR SHARE, active) → setting row
→ job row → Run. Each attempt rechecks the Project is active and the person
writes it, the setting is enabled with the same structure and method release,
the job is still active and the route is the frozen provider and model; before
sending, every frozen entry still matches its fingerprint, its source still
admits the Project audience and every frozen document is still read in full by
every Project reader. Before writing, the finalizer locks the job's entries,
their conversations and the frozen documents in the Run-terminal transaction
and checks the same as a whole batch (`frozenBatchVerdict`). If anything changed
— an entry left or changed, a source (conversation or capturing Run) no longer
admits the Project, a document is no longer readable — the **whole output** is
dropped, suggestions included (any of it may carry the changed entry's words):
entries whose source was revoked narrow back to their owner, the rest are
released with no attempt counted, the job ends `cancelled` (`batch_changed`)
and the Run succeeds with outcome `discarded`; nothing is resent until a later
trigger admits the entries anew. The structured result
(`project.work_docs.consolidation.v7`) is an optional `group_change`, a list of
operations, `gists`, `group_summaries` and `refreshed` (see **Group leads** and **Progress**), `document_changes` and an optional
`new_collection` (**Restructuring**). An answer to an earlier contract or method release is refused and its entries
organised again, so no older answer is read by the new contract:

- `append` — new paragraphs at the end of a named section (or a new section) of
  an existing document, or of a new one described by name, coverage, its own positioning and usage, and
  `new_document_stage` (`current`/`new`) or an existing `new_document_group`, in the main set or a directory (`collection_id`).
  An unknown document or a missing section falls back to the entry's own kind and topic. Sections the system keeps take no
  text. The same words for the same place in one answer are written once.
- `update` — replace paragraphs, at the version read under the Note lock. A person's own passage may be reworded only when it stands
  as it was read and nothing it commits to is lost (`reword.ts#lostInRewording`, clause by clause: every number, date, name, quotation, link and code
  as a whole, each allowance, ban, limit, condition and doubt, a question mark included, still beside what it was said of).
  Nothing may be put into a clause either (“甲” is not “甲和乙”). Each sentence is said as often as before. A passage that allows, binds, limits, doubts or decides something, is a numbered list, or holds a word of order, reference or a step
  (之后, 它, 审批, after that, publish) is only said again: the same clauses one for one in their order, none before, between or after them, and no label, for one cannot be told from a step (“审批。先审批。”). What is new stands beside it.
  Plain statements may change places, be joined, take a label with its colon or a further sentence. The check is given the answer's text alone: the source line the server adds is put under it afterwards and nothing is taken for one by its words, so whatever the answer itself gives as a source (来源：…, Source: …, also inside a sentence, with a half-width colon or right before a number; also with its brackets, its colon or what it gives on lines of their own; a time such as 10:30 beside it is kept whole) refuses the rewording unless the passage had that very one. Nothing is struck out or brought back. Otherwise it stays word for word and the
  records are written beside it. History keeps each earlier text.
- `confirm`, or a confidence below 0.9 — where it belongs or whether it holds is not settled: see **Unsettled records**.
- `skip` — nothing but Task state. See [Tasks and documents](#tasks-and-documents).

An older record never replaces a newer one: an `update` said before what the
passage already says, or an older continuation point, goes to that document's
**历史记录** section. Entries an answer leaves out are asked for once more, then
filed by the server under their own words.

**Navigation.** `navigation.ts#syncNavigation` runs after every organisation,
deprecation and group change. It keeps `00`'s index (every live document, a
deprecated or superseded one marked) and group map and each lead's **导读** and **速览表** true, adding what
earlier releases left out. Each is one list, whose lines are the
system's one by one: a line that says what the system wrote is kept up in place, one a person edited or
added is theirs and stays where it is, what they took out stays out, and new documents
go to the end. A list they removed is not made again; only new documents are then
listed, in one of the system's own. So is a line they moved into another list. Whether a block or line is as written is
asked of its content alone (`blockHash`), without the defaults the editor adds on every save; one changed and put back
word for word counts as unchanged. Index lines from before that record existed are recognised
by the revision that brought them in (`untouchedSystemBlocks`). Only documents every
Project reader reads in full are named or written.

**Group leads.** `leads.ts` keeps each `X0` aligned with its documents, in the organisation that adds or changes
one. `gists` gives every document of a group one line, stored on that document and shown in the lead's **速览表** (a
list: Notes have no tables); `group_summaries` gives the lead's **综述**. Each remembers a hash of what it was written
from (`documentBasis`: the paragraphs, without headings, frame sections and source lines). Admission names what no
longer matches (`gists_due`, at most 20, and `summaries_due`, at most 3), so a document a person edited, a line an
answer left out and leads from earlier releases are caught up at the next organisation, and nothing else is rewritten. A
document that changed while the organiser worked stays due. What no organisation caught up is asked for by the upkeep (**Upkeep**).

A synthesis a person changed or wrote is reworded only when nothing they said is lost; otherwise it stays and
the system's own stands beside it. One they removed stays out. Text
organised into a lead goes to its other sections (`LEAD_SECTIONS`). A Markdown table an earlier organiser wrote as a
paragraph under a 速览 heading of a lead is taken out while both are untouched (`retireTables`); the history keeps it, and its entries are not
reported as no longer in force. `00` takes only what concerns the whole Project.

**Progress.** `liveProgress.ts` looks it up when somebody reads; the documents never state it. `workProgress`: Tasks in
progress, waiting for review and blocked, changes saved but not merged, the latest merges; each is filtered by its readers before it is counted or cut to a page.
`outdatedContinuation`: a paragraph of `00`'s continuation section whose own change was merged after it was recorded,
followed from its entries' Run to that Run's change and its merge receipt, never by commit id (a rebase changes those).
It is said only when each of its entries was recorded beside a change, all of these are finished and readable, one reached its target branch, all entries
are older, and the paragraph is still the organiser's; anything less is unknown and nothing is said. Everything is
what every reader of the answer may read, and is asked again (`lookedUpReleased`) before it is delivered, before a
session that holds it goes on, and before an organisation told of a merge is sent or written. Such paragraphs go to the next organisation (`needs_review`, with the fact);
only those offered may come back in `refreshed`, rewritten in place on the same entries or left as they are, and neither is
offered again for that merge. Deployment is not looked up.

Writes, entry transitions and the Run's terminal state commit together. A
disabled setting at finalize releases the claim without writing; turning the
setting off cancels the queued or running Run in the same transaction
(`markRunTerminal` under `withRunTerminalOwner`). The provider
job has one attempt (`max_attempts: 1`): a failed, cancelled or orphaned Run is
settled by the `project_work_docs_reconcile` job (enqueued by
`runs/runTerminalReconcilers.ts`, and repeated on the next admission if that
nudge was lost), which gives the claim back, counts an attempt and sets each
entry's `retry_after` (10 min, 1 h, 6 h, 24 h). What is left is taken up again by itself
(see **Going on by itself**). A failure is never handed to a person as something to confirm. Entries an earlier
release put there for such a reason (`consolidation_failed`, `naming`, a refused
group, an unplaced or skipped entry without a question: `INTERNAL_REVIEW_SQL`) return to
`pending` with a fresh count at the next admission or upkeep (`recoverInternalReviews`), as do its suggestions to reword a person's
text, which the organiser now settles itself. An earlier question about where something belongs becomes an unsettled record.
A request made while a job is active is recorded on that job (`deferred`): a
later turn's key change keeps its Run as the follow-up's parent, a person's
**Organise now** or share becomes a `manual` Run for that person. After the job
settles the reconciler starts at most one next job, marked on the settled job so it
happens once: that request, else the next batch of a backfill, else what a finished
backfill gave the Project, else, after an organisation that wrote or decided something,
the records it had no room for.

**Going on by itself** (`recovery.ts`, `reconcile.ts#carryOutRecovery`). A Project has at
most one plan for waiting records, on its setting row (`recovery_json`, shown as
`settings.recovery`): when, for whom, as whose child, and on exactly which executor. The queued
`project_work_docs_retry` job is only its alarm. When it rings, everything is asked again under the
row's lock:

| Found | Then |
|---|---|
| No plan (turned off, taken up, cancelled) or a later one | nothing |
| The person no longer writes the active Project | stopped, `not_allowed` |
| The model or Agent cannot be used now | looked at again after 10 min, 30 min, 1 h, 3 h, then every 6 h, at most 120 times; nothing is sent |
| Another model, endpoint, runtime, Host or payer than the plan's | stopped, `execution_changed` |
| The same, but another key, pool or account | stopped, `credential_changed` |
| Otherwise | one ordinary organisation, a child of the same turn (same payer, budget and origin gates) |

- `executionIdentity.ts` computes that identity from the rows, available or not, as two hashes: where
  the content goes and who pays, and the credential. A renewed subscription token is the same sign-in. Every
  job records it; an API job's is compared again before each attempt and send, an Agent job's account before its launch
  (`agent_account_changed`).
- **A permission never moves.** What was allowed on one account, key pool, subscription or payer is not carried out on
  another by itself: a retry, a backlog, a batch, or a request kept behind a running job (`deferred_trigger.identity`).
  The records wait, stated, for a person's request, a changed setting or a new turn's own key change. An executor that was only away goes on
  by itself. A job that recorded no identity allows nothing further.
- Planned: after a failure (10 min, 1 h, 6 h, 24 h, 24 h; the sixth in a row on one executor stops,
  `attempts_exhausted`), after an answer that left records out, and when a request or key change
  finds the chosen model or Agent unavailable.
- Turning organisation off removes the plan. Turning it on, or choosing another model or
  Agent, replaces it: earlier failures no longer count, and what waits is organised at once as
  the request of the person who changed it. Cancelling the Run stops it (`cancelled`).
- A stopped plan starts again only with a key change, a request or a changed setting.
- A backlog of several batches is worked through as children of the same turn, while the Project still organises
  on what the first batch ran on (else it becomes a plan, and the table above decides); an organisation that got
  nowhere is never followed by another at once.
- Each queued Run is looked at again 30 min later and while it lasts (`watchWorkDocsRun`), so a restart that
  lost its nudge leaves nothing standing.

**Required documents.** The `00 … 90` structure is created on the first organisation or by
**Create documents now**. Both also bring back a required document that is missing
(`missing_required`): from the trash or the archive as it was, with its words, versions,
visibility and folders; made anew only when it was deleted for good or left the Project. Nothing a person
wrote is replaced, and the navigation names it again.

**Upkeep** (`upkeep.ts`, a scan of `scheduler/backgroundServices.ts`). Every 12 hours, only after 20 quiet minutes, or at once when a
person allowed something: earlier reviews are taken up, private records judged again, required documents, indexes, maps and leads brought up to
date by the server, and what only a model can write — a synthesis or line older than its documents, an overtaken continuation point —
is asked of the organiser, without new records if need be. It is a child of the last organisation a person or their turn
set off, with its payer, budget and gates; a Project nobody ever had organised by a model gets none started. A synthesis comes only from what the documents say.

**Unsettled records** (`unplaced.ts`). A record below 0.9 waits alone (`unplaced`) with its words, source and question; the rest of the batch is
written. It is judged again beside new records that bear on it. Only when it matters to what comes next is it given, with the proposed answer, to the Agent of
a conversation that works on that very thing, to ask in passing, once in 14 days; the person's answer is carried out by
`project.work_docs.settle`. It is never a Task, notice, Attention item or count. The log lists it, and a writer may settle it there.

**On request** (`agentEdits.ts`, `project.work_docs.edit`). When a person names material and target ("read 00, 11, 12 and 13 and write 10",
"split this into three"), the Agent reads up to 24 000 characters of the named documents a call, the rest by offset, and writes at once, without a preview:
the required documents are made first where they are missing. `write` (append, replace a section, replace; up to 100 000 characters whole), `rename`, `merge`, `split`, `deprecate`, `open_directory`. It
needs the person's own attended turn and write access, and carries no more than they may give (**Sources of a turn**).
A document is named by number, name or id (`documentRefs.ts`): a number means the main set unless a directory is named, a named directory also binds an id, a version or a date means
exactly that one (a date must exist), and what fits several is refused with the
candidates, so the Agent asks. Replacing needs the version read (`changed_since_read` otherwise); one request is carried out once
(`request_key`); each is one transaction, one Note revision per document and one line in `project_work_doc_changes`.

**Restructuring** (`restructure.ts`). Rename, merge, split and deprecate move the blocks themselves: no word passes through a model, ids, links and
history hold, and a document left behind says where its content went. A deprecated one keeps its version, and a dated one its date, in the title. A document is undone from its own history; there is no undo of a batch.

**A directory of its own** (`openDirectory`, `sets.ts`). By itself the organiser opens one only when all three hold and each is shown by passages or records it names, which the server
looks up (`borneOut`): a goal and acceptance that were said, with no figure of its own; work over several turns, where a passage of the moving
documents builds on one of another turn and was said wholly after it (spans that overlap or touch show no order); and the passages that no longer fit, at least one named for every document that moves
(standing in the chain of what builds on what is not enough). How many turns, days, words or documents there are
neither opens one nor keeps one from opening. A person may ask for one outright. It lies inside the same Project (no Rainver Project is made), has its own `00`, `01`, `02`, `90`, groups and numbers, and takes the
detail of the named documents. Each of those keeps its place, number, id, links and history as an overview leading there, and
the detail names it back. The groups go along as they stood, open or closed with their grounds, numbered from 1; one builds on another only where it did (`carriedGroups`).
Documents of more than eight groups are refused, not cut. Its name is kept as given.

**Private entries.** Listed only to their owner, with the reason, and never organised.
**Share to Project** requires the owner, Project write access, an enabled
setting, a source that is the owner's own direct chat (`ownDirectConversation`:
an ordinary conversation of this Project — no Room — started by
the owner, active, read by nobody else) or a conversation every Project reader reads where the entry was kept back for its sources
(`mayShareFrom`), nothing in the turn that is somebody else's or unresolved (`ownToGive`), and the owner's explicit confirmation (`confirm: true`) of the exact
text, which they may edit. The confirmed text becomes a new Project entry
(`source_kind = shared`, `source_entry_id` → the private one, which is closed)
carrying only that text: no topic, detail, conversation, Run, message or source
time — its time is the share. The private provenance stays on the server
(`source_entry_id`); the panel, read-back and the organiser's prompt never see
it (`publicSource`/`publicContent`, also for older shared rows). It is
organised right away (or right after the running job); the source conversation
is not widened. Anything from a narrower shared conversation stays
private. `ownDirectConversation` also decides `own` backfill and private read-back.

**Stale audience.** The stored `audience` of a Project entry may be stale.
Wherever one is shown or written — the state (panel), read-back, admission,
finalize and applying a review item — its source is asked again
(`entriesWithRevokedSource`: the conversation is live and in the Project, it —
and, unless the turn held only its own Room turn, the capturing Run — is read
by every Project reader, nothing restricts it). In the state a revoked one is
shown only to its owner, as their private open entry (`pending`, no review
item or suggestion, as narrowing leaves it); read-back leaves it out; applying
**or discarding** it narrows it back to its owner and writes nothing (status
`pending`), so no other writer decides about what is now only the owner's.

**Review.** A Project writer decides an unsettled entry they open from the log, or a `needs_review` entry of an earlier release. The state shows
the question, the proposed text, the place (`target`: a document and section, or
the title a new document would get) and, for a change of existing words, the
passage as it stands now (`current`), each only when the viewer reads that
document in full (`reviews.ts#reviewView`). One suggestion may stand on several entries
(`entry_ids`); one with the same words for the same document, section and replaced passage — the same blocks with
the same content — that already waits is joined, not repeated. The same words for another section or passage, or for
a passage someone changed since, are another question; the earlier one keeps the content it was based on, so
confirming it still refuses to replace the changed text.
Applying or discarding settles all of them together and writes the text
once; a repeated request answers with what was written (`settled_entry_ids`).

Apply (`mode: append`) puts the confirmed text, as the person's own `user_edit`
revision, where they choose (`target`: a current document and section, or a new title and
optionally a group), else where the suggestion named, else where the
entry's kind and topic belong. A new document is numbered, created and added to the navigation then.
The person needs their own Note write reach, and every Project reader must read the document in full (409 otherwise).
`mode: replace` is offered only for a suggestion that names its passage: it
replaces exactly those blocks while their hashes still match; otherwise it
refuses (409) and the person edits the document by hand. Note history keeps the
earlier text. When the suggestion's lineage no longer
stands (an entry it was written from lost the Project, changed or left), apply
withdraws the model text from all of its entries and writes nothing (status
stays `needs_review`; the panel says nothing was written); the person decides
again with the entry's own words.

**Groups and deprecation.** Groups open and close by themselves (**Method rules**); a writer may still
close an open one (settings `close_group`, no control in the Web). Deprecating moves a non-required
document to the next free `95+` slot and renames it there; nothing is deleted.
Both are followed by the navigation above.

**Backfill.** A Project writer picks a date range and one scope: `project`
(conversations every Project reader reads, into Project entries) or `own` (the
requester's own direct chats, `ownDirectConversation`, into their private
entries; a Room reduced to the requester is left out and counted). One batch never
mixes scopes, so the model's `message_id` attribution cannot widen anything.
In a conversation that holds protected sources only the messages that rest on none of them are read
(`independentMessages`); one with none is left out. Both are counted (`skipped_conversations`) and read again once allowed (**Judged again**), also when the first request could read nothing at all; conversations the requester does not read
are neither read nor counted, and narrower shared conversations are never
backfilled.

One request authorises its whole range, up to the moment it was made (later content is captured live),
on the executor frozen then. It is read in batches of at most 80 pieces / 30 000 characters
(`backfill.ts`), each an ordinary job: the first Run is the person's own `manual` Run, every later
one its child, so all of them spend and are gated as that request.

- **Order and cursor.** All conversations of the scope are read in one order, by message time in
  microseconds and then id; the cursor names the last message whose entries are stored. It moves in the
  transaction that stores them, so a message is neither missed nor read twice, whatever stops the
  backfill. A message over 1 500 characters is sent as consecutive pieces (`chars`: start-end/length), over
  several batches if need be; one that changed after it was partly read starts again. Blank messages are not counted.
- **Before every batch**: the person still writes the active Project, organisation is on, the frozen
  executor is still the chosen one (route and credential) and usable, and each conversation is still in scope and
  unrestricted. Before sending and before writing, every frozen message must still be on the visible path with
  the same content; otherwise nothing is written.
- **States** (`backfills` in the state, only the person's own): `active`; `waiting` (the executor is
  unavailable, a batch failed: again after 10 min, 1 h and 6 h, or organisation is off: on again it goes on);
  `stopped` (a fourth failure, another executor, no longer a writer or an archived Project); `cancelled`;
  `completed`. `messages_done`, `messages_total`, `batches_left`, `reached_at` and `entries_found` show how far it is.
- **Cancel** ends the running batch and keeps what earlier ones found. **Resume** goes on behind the cursor as a new
  request of the same person, on what organises the Project now.
- Other requests take their turn between two batches. What it found is organised after the last batch, or once it stops for failures.
- `insertEntries` judges a repetition by when things were said, not stored: history found later hides no current
  record, and reading a range again adds nothing. Older entries never replace newer text (**Consolidation**).

**Taking over.** Every Run that takes up Project work — a direct Project chat, a
Room turn, a delegated child, a resumed session, a dispatched Task without a
conversation — is given the documents in its ordinary Runtime Context
(`handoffContext.ts#workDocsHandoff`, source type `project_work_docs`), before
it calls anything. The item is reference data of at most 7 000 characters:

- what is under way now: how many Tasks and unmerged changes, and the latest merges, looked up (**Progress**);
- where work stands: the latest paragraphs of `00`'s continuation section, one overtaken by a merge marked to be checked first;
- decisions in force, newest first, read from the documents as they stand now (a
  ruled-out option is marked);
- what no longer holds: a decision replaced, taken out or left in a deprecated document;
- what is not settled: records not yet organised, unsettled ones, open questions; and at most one of them to ask about in passing;
- up to three passages that match the words of this turn or Task;
- the index with each `document_id`, and to read `task.list` for live state.

It is given on every Run, not once per conversation. A Run that resumes a runtime
session is given only the sections that changed and matching passages it has not
had since that session last accepted them (`delivery_metadata_json.project_work_docs`);
nothing new, nothing sent. It is ranked, so a small model window trims it before the Run would be refused.

Only documents that everyone who will see the answer reads in full are named or
quoted: the readers of the Run's output and of its conversation, or of the output alone for a
dispatched Task. If one of them does not read the Project or cannot be
determined, the Run gets nothing. Nor does a Run while the setting is off, a bounded or
managed method (the organiser included, so documents never feed the job that writes
them), an invited guest's session, or a turn answered on WeChat, whose reply must stay
publishable. The Gateway asks all this again under its locks
(`authorizeWorkDocsHandoff`), records quoted documents as B11 detail reads, and refuses to resume
a session that was given something since withdrawn from these readers or called confidential
(`revokedWorkDocsSession`): as for a withdrawn Brief that turn fails unsent and the
next one starts fresh. A document moved to the trash is not a withdrawal, nor is a deleted Task that was counted.

Being given the documents does not narrow what a Room turn may record: its
taint keeps `room_reply_baseline_only: false` (the reply cannot leave the Space on that
fact) and records `room_turn_project_content_only: true`, which `capturedTurnReaders` accepts.

**Read-back.** `project.work_docs.read` returns the reading protocol, the
document index, `00` (or the documents named by number, name or id, 24 000 characters a call in all, with
`next_offset`), items not yet organised and where live Task state is read (`live_state`). What it returns is seen by
everyone who reads the Run's output or the conversation it answers in
(`outputReaders`, each side by its real readers: a `space_shared` Project Run is
read only by the Space members who read the Project, so a member outside the
Project neither withholds documents nor is audited). A document is listed or
returned only when all of them read it in full and it carries no Source lineage;
nothing about a withheld document (title, count) is returned. Project items only
when all of them read the Project, each rechecked against its source; private
items only in the owner's own direct chat on a Run only they read (never into a
shared Run). Access is the content read predicate together with the `full`
access level (the level alone does not gate a private row). A returned document
is recorded in the B11 detail-read audit for each of those readers
(`agent_read`, cross-person rows only).

**Folder and panel.** The Project's Notes tree and narrow-screen folder strip
show **Project docs** with an AI mark and a count of decisions awaiting a writer.
A person never needs the method: they see each document's number but never choose, enter or manage one, and
slots, the reading protocol, closing a group and error codes are not shown or asked for. What they see:

- **Numbers** (`workDocNumber`, `DocumentNumber`). The number is the registered `slot_code`, shown as written
  (`00`, `112`), never one read out of a title. In the tree and list it has its own column before the name: muted,
  tabular, wide enough for three digits and never shrinking, so names start on one line; in the tree the name is cut
  off instead, and `OverflowTooltip` then gives number and name. A document without a number (`P`, a dated piece)
  keeps the column empty; other notes in the folder have no column. Where one line of text refers to a document
  (tabs, menus, decisions, **Where it goes**, the log, missing documents) it is `00 Project summary`
  (`workDocLabel`). A document only proposed goes by its name alone: it gets its number when it is created.
- **Names** (`workDocName`). A name leaves out only the document's own number (`12.5 % …` or another number
  stays), and a required one is called by its translated name (Project summary, Background, Scope and boundaries, Retrospective).
  This is display only: the Note keeps its title, which its editor still shows and links still use; a required
  document that a person renamed keeps that name. The list's line under it says what a required document is for, and
  leaves the template's frame out of the others' excerpt (`workDocExcerpt`).
- **Directories of their own.** Each is a folder inside, with its own numbers and headings; its folder says its goal and
  when it is done, the overview lists them, and its documents are offered under its name wherever one is chosen.
- **Only you.** A held document carries a lock while others read the Project. The overview says how many there are and
  offers **Let the Project read them**, which names them and asks; another reader is told only how many are not listed. Those in the
  trash or archived are counted and named apart, as text that opens too, and names left by documents deleted for good or moved out as names alone. One request
  names 200 at most (`WORK_DOC_RELEASE_MAX`): more are sent as several, exactly those confirmed; the first that fails ends it and the rest stay held and offered. The controls stay off, and nothing is read in between, until the state is read again once at the end. What was opened is no longer offered or sent, also when that read fails. A request whose outcome is unknown goes again as it was, under its own key, never with documents confirmed since.
- **Out of date.** While the state could not be read again, the overview says so once and offers to refresh, whether or not a document is still held; a read that succeeds takes it away.
- **Earlier version.** A superseded document keeps its number with `（旧版）` behind its name; it is not offered as a place to write to.
- **Stages.** Headings stand between the rows of the reading order: About the Project, Looking back, one for each
  group by its title, then No longer in use (folded). A dot marks the stage in progress. Headings fold, are not
  folders, take no drops and move nothing; the open note is never folded away. Stages change by themselves
  (**Groups and deprecation**), so there is no control for it.

Selecting the folder opens its overview above the list (`WorkDocsOverview.tsx`): one line when nothing is
organised, with the reason and the one thing to do; **Where things stand** — the stage in progress and `current`, the
latest of `00`'s continuation section (at most 1 200 characters, `state.ts#currentPosition`: its last whole
paragraphs, or the end of a longer one, and then it says the full text is in the document), with a link to it, a note under
a passage overtaken by a merge, and the Tasks, unmerged changes and latest merges as looked up (`WorkDocsProgress.tsx`);
**Needs your decision**; and required documents that are missing, with **Restore now**, which brings them back
from the trash as they were and creates anew those deleted for good.

Before the first structure exists, the pane says whether the documents will come by themselves: on and
ready, they are created at the first automatic organisation and nothing needs
turning on, and history can be the start; off, without a model or with an Agent that cannot organise for the
viewer (with the reason), they are not, and the button leads to the settings that change it. **Create documents
now** is an extra for editors while recording is on; it needs no model.
The empty entry has no placement id, accepts no drops and creates nothing on
selection. Ordinary note creation stays disabled until there is a real target.
If the person is still viewing the empty folder when the structure appears, the
list follows its registered id once the collection is visible in scope. New
folders start at sort position zero. Both Notes surfaces recognize the registered
folder by id, localize the default name (including the former 工作文档), and
preserve custom names. Global Notes lists visible, materialized folders in the
authorized Project directory, without copying or sharing any Notes.

There is no management page. Documents are browsed only in the Notes tree and
list; the folder's **…** menu gives each task its own entry and dialog
(`WorkDocsDialog.tsx`), in this order:

1. **Changes to confirm (N)** — writers only, and only while something is
   `needs_review`; the count beside the folder and each decision in the overview open it too.
   One card per suggestion, however many records it rests on (`decisions`): the question, the words as they
   stand beside the words proposed (`suggestion.current`), which can be edited, and **Where it goes** — the
   proposed place, another document, or a new one with a name and a stage. That name is kept whole (`readRequestedTitle`, `byPerson`);
   the half the title format still asks for is a filler the view leaves out. A sentence says what
   will be written where before it is confirmed. A suggestion whose document is gone, or not the viewer's to read,
   asks for a place. Afterwards it says where the words landed and links there, or that nothing was
   written and why; a passage that changed meanwhile is reread, with the person's edit kept. A failed organisation is
   never listed as a decision.
2. **AI organising log** — why nothing is organised, the latest job (earlier ones folded, failures in words),
   then every visible entry with its status: a private one is marked **Only you**, with why and what would change it; an unsettled one **Place not settled**, with its question and
   **Settle it here**. The person's own confidential marks stand below, each with **Lift**. A written one
   links to its document; **Share to Project** is there for
   the owner's private ones. A waiting item opens the confirmation dialog
   on that item alone instead of repeating its controls; once it stops waiting
   the dialog says so and never moves on to another item by itself. A reader
   sees its reason only.
3. **Organise now** (says why when it is off or has no model), **Backfill
   history** (`WorkDocsBackfill.tsx`: range, scope, who will see the result, what the model receives and who pays; then
   progress, batches left, what was found, why it waits and when it goes on, **Stop** and **Resume**; after a
   changed account or model, resuming says it goes on with the current one) and **Export Markdown**.
4. **Automatic organisation settings** — the switch, **Organised by** (**API
   model** and **Specified Agent** side by side, `WorkDocsExecutorForm.tsx`), and
   the cost and privacy note of the chosen one. With an Agent it lists the
   Project's Agents the person may see with their state (offline, owner only …),
   and, in every option, whether it runs on a native login, on models without
   sign-in or on the Agent's own API provider; then where the chosen one runs,
   and that nothing falls back. **Model for organising** follows the Agent's
   default or names one of that runtime's models, with **Reset to default**; a
   model that is gone stays shown as such. The choice switches only once an Agent is
   picked; until then, and when the list is empty, failed or holds nothing
   choosable, it says the API model is still used. An unavailable Agent is
   named in the folder, menu, backfill and settings with the number of waiting
   entries. With the API model, provider and model occupy separate rows. Both
   selections and menu options wrap, including the Space policy. The model
   field explains when the Space supplies it or a provider must be picked
   first. A reader sees the switch read-only.

**Deprecate** is in the document's own menu: the row's **…** in the list and the
tree's context menu, never for `00`, `01`, `02` or `90`. While the registered
folder is hidden or deleted, the Project folder carries this status and the
same menu as a submenu. A spinner beside **AI** marks a running job.

The state
GET is read-only and returns only documents the viewer reads in full. The page
follows active jobs every 5 s, refreshes while visible every 30 s and on return,
and refreshes the Notes tree and list when jobs, folder identity or document
versions change. The subscription does not depend on an open dialog.

**Reading order.** A work document is filed in the work-document folder after
the last work document whose position is not greater than its own
(`placeInReadingOrder`, `readingPosition`): its number, and a dated parallel
piece right after its group's `X9` (before the next group's `X0`). So `00` comes
first, a `V2` or reused number follows what is already in its slot, parallel
pieces follow their group in creation order; deprecation refiles it among the
`95+`. Nothing else moves
relative to anything else, so a person's own arrangement of the folder is kept,
and no other folder or note is touched.

**Export.** `GET /api/v1/projects/:projectId/work-docs/export` returns a zip of
Markdown files (`NN-短词.md`) whose links between work documents are relative.
Only documents the requester reads in full are included, a superseded one under `earlier/`; each is recorded as a
B11 detail read.

## API

| Method | Path | Operation / read |
|---|---|---|
| GET | `/api/v1/projects/:projectId/work-docs` | state (read-only): settings with `provider_source`/`provider_problem`, `executor`/`executor_problem` and `recovery`, documents the viewer reads in full, entries visible to the viewer, recent jobs, the viewer's own `backfills`, `current`: the end of `00`'s continuation section, if the viewer reads it in full, with its `outdated` passages, and `progress` (**Progress**), as this viewer may see them |
| GET | `/api/v1/projects/:projectId/work-docs/export` | Markdown zip |
| GET | `/api/v1/projects/:projectId/work-docs/agents` | the Project's Agent runtimes this editor may see, each with its state, host, model and what it bills |
| PATCH | `/api/v1/projects/:projectId/work-docs/settings` | `project.work_docs.settings.update` |
| POST | `/api/v1/projects/:projectId/work-docs/structure` | `project.work_docs.structure.ensure` |
| POST | `/api/v1/projects/:projectId/work-docs/consolidate` | `project.work_docs.consolidate` |
| POST | `/api/v1/projects/:projectId/work-docs/backfill` | `project.work_docs.backfill.request` |
| POST | `/api/v1/projects/:projectId/work-docs/backfills/:backfillId/cancel` | `project.work_docs.backfill.cancel` (the requester only) |
| POST | `/api/v1/projects/:projectId/work-docs/backfills/:backfillId/resume` | `project.work_docs.backfill.resume` (the requester only) |
| POST | `/api/v1/projects/:projectId/work-docs/entries/:entryId/share` | `project.work_docs.entry.share` |
| POST | `/api/v1/projects/:projectId/work-docs/entries/:entryId/resolve` | `project.work_docs.entry.resolve` (apply suggestion or discard) |
| POST | `/api/v1/projects/:projectId/work-docs/documents/:noteId/deprecate` | `project.work_docs.document.deprecate` |
| POST | `/api/v1/projects/:projectId/work-docs/documents/release` | `project.work_docs.document.release`: open held documents to the Project (their owner only, `confirm: true`) |
| POST | `/api/v1/projects/:projectId/work-docs/confidential/:markId/lift` | `project.work_docs.confidential.lift`: lift one's own confidential mark |

Every command but the last two requires Project write access (Operation Core, keyed, receipts); those are the owner's own, and need only that they read the Project;
settings changes carry `expected_revision`. Turning the setting off cancels the
active job and gives its entries back.

Agent tools: `project.work_docs.capture`, `.read`, `.edit` (**On request**), `.settle` (**Unsettled records**), `.confidential`.
Policy actions: `project.work_docs.write`, `project.work_docs.read`.

## Invariants

The block hash used by navigation and syntheses ignores nested list-item
addresses. Saving an old list to fill in its addresses leaves its authored
content hash stable. Repeating a synthesis with identical content preserves
its Note revision.

- Work documents are Notes; nothing else stores their text.
- Automatic writes append, or replace a passage at the version read; a person's words only when nothing they commit to is lost. Each earlier text is in the Note's history.
- An unsettled record holds up nothing else and never becomes a Task, notice or Attention item.
- No document, list, title or count tells another reader what a held document or a confidential mark is about.
- No failure, name, number or group of the documents' own order is ever put to a person.
- A group change, its first documents and the entries behind them commit together or not at all.
- Turning the setting off stops capture, admission, attempts and finalize writes,
  and ends the active Run.
- Organisation and backfill never use a provider, Agent or runtime other than
  the frozen one, and never switch between the API and an Agent by themselves. A retry or a
  later batch goes only to the account, model and runtime it was planned for.
- A queued alarm carries no authority: only the plan or backfill row, read under lock, does.
- An organising Agent returns text; only the server writes documents.
- Content never reaches a wider audience than its source conversation without
  the owner's explicit confirmation of the exact text.
- Formal Project goals, Tasks and Memory are not written by this module.
- Other Notes are never modified; only documents registered in
  `project_work_doc_documents` receive system writes.

## Known limits

- Document templates are written in Chinese.
- Backfill and organisation send conversation-derived text to the frozen
  provider; they require the Space's external egress setting when it is
  external, like other bounded tasks. Admission uses the recorded facts only:
  Source text an Agent quoted through retrieval tools without a recorded
  per-conversation read is not detected.
- Telling a sentence apart from a protected source compares numbers, names and words, not meaning: a free paraphrase of
  something the conversation said itself may stay private, and its owner can share it.
- A held document opens as a whole; its paragraphs are not released one by one.
- A confidential mark does not reach into a document's history, or passages a person has rewritten; both are said when it is set. A retelling that shares no
  figure, name or wording with what is marked is not recognised.
- An organising Agent's reasoning before a refused tool call still costs usage on
  its login or provider, and a native login's usage is not metered by Rainver.
- Whether an Agent's Host confines a Run to read-only depends on its platform
  and daemon version; one that cannot is shown as `agent_isolation_unsupported`.
- At send time documents are rechecked for readability, not for a changed
  version; the write itself uses the version read under the Note lock (the
  finalizer takes the folder `FOR KEY SHARE`, then the frozen documents
  `FOR UPDATE` by id before writing — never a share lock upgraded).
- Room content stays narrow when its publication cannot be proven: a Room turn
  whose Run held more than its own Room turn (conversation history, attachments,
  retrieved items, tool reads, an older or incomplete taint summary) is judged
  by its Run's grantees. In the mainline such entries stay `private` while a
  Project reader has not opened it, and a Project entry of this kind is narrowed
  back to its owner when someone joins the Project later (they never receive
  the older Run's grant). Only the recorded `room_reply_baseline_only` fact
  (or `room_turn_project_content_only`) widens a Room turn to its conversation's readers; nothing compares the
  entry's words with the published reply.
- Whether the four conditions of a group, or the three of a directory, hold is the organising model's reading; the server checks
  confidence, that each has evidence, and the source, kind and time of the records it names, not their meaning. A wrong change
  is not undone automatically; its documents stay valid where they are.
- `lostInRewording` leans to keeping a person's words: a good rewording, or a harmless label or sentence beside a step, may be refused, and the new text then stands beside the old. An order that
  matters between plain statements is known only by the words listed in it (Chinese and English), a numbered list, or a duty, limit or condition.
- `onlyTaskState` is a word list (Chinese and English): in another language a
  skipped entry with a reason in it may be closed; it stays in the log and can be applied.
- Global Notes, links and the editor show a document's own title, number included; the number column, names and stages are a
  view of the Project's folder only. A stage's name is the organising model's.
- A machine's own CLI login reports no account identity to Rainver unless its accounts are listed, so another
  person signing in there is noticed only as far as the Host reports it.
- An organisation dropped because its batch changed (`batch_changed`) waits for the next trigger, not for a plan;
  so do entries of a cancelled backfill.
- A retry queued by a release before `recovery_json` cannot say which executor it was allowed on, so it does nothing:
  that backlog waits for the next key change, request or changed setting.
- The background is chosen by recorded kinds, dates and shared words, not by
  meaning: a decision written by hand, never captured, is found by the index,
  a matching passage or a read, not listed under decisions.
- A turn that resumes a session holding a withdrawn document fails once before the
  next starts fresh (the Gateway's rule for every held resource).
- A line of a lead's overview that a person rewrote is theirs and is not updated.
- Which merge a paragraph waits for is known only from the turn that recorded it. One filled in from history, or
  recorded in another turn than the one that made the change, is never marked.
- Structure upgrades have no second version to switch to yet.
- A Project reader who cannot write records entries that wait for a writer's
  turn or request. A person's request deferred behind a running job becomes a
  `manual` Run for that person when the follow-up starts.
- The Notes sidebar chat (`project_research_notebook_chat`) is a bounded,
  tool-less ProviderTask Run over frozen Source material, not an Agent
  conversation: it has no capture tool, and its sessions are excluded from
  sharing and backfill (`bounded_task`).
- Reading order is applied when a document is created or deprecated: a folder
  created before this change keeps its existing placement (`00` after the other
  required documents) until a person moves it; later documents are filed by
  number around it.
- Tests: `server/test/projectWorkDocsMethod.test.ts` (rules, versions, export,
  dedupe, allowance, the direct-chat Work Skill rule),
  `server/test/projectWorkDocsDb.test.ts` (real PostgreSQL:
  defaults and boundary, capture/audience/restriction/sharing, provider
  resolution from the Project or the task policy and no fallback from a revoked
  choice, an explicit frozen model (`model_required`, blank refused), lineage
  and who a share or deferred request bills, organisation, narrowing at
  admission, a source revoked while the model works (whole output dropped),
  withdrawn suggestions and apply rechecks, the automatic boundary filter,
  in-place update vs. a person's edit and protected template/source blocks,
  review, disable cancelling the Run, failure attempts, read-back isolation, a
  direct chat on a Space-shared Run (private capture, no private read-back, no
  outsider audit), a Room reduced to one member, real `selected_users` Room Runs
  (mainline lazy enrolment, a later Project member, Run-only vs. own-turn
  content, a member who left keeping a grant or Run ownership, a frozen
  conversation), a revoked review item nobody else discards, share redaction, B11, 00 write
  reach for group closing and deprecation, reading order (V2 and parallel pieces), dedupe beyond any
  window, deprecation, export, backfill scopes and frozen-message changes),
  `server/test/projectWorkDocsRecoveryDb.test.ts` (real PostgreSQL through the queue: old retries after
  off/on, cancel, another model, endpoint, payer or key; a model that returns, a backlog of several batches, limits;
  required documents from the trash; a backfill of several conversations at one moment, long and changed messages,
  cancel, resume, failure, lost nudges, off/on, narrowed conversations; dedupe by time),
  `server/test/projectWorkDocsLeadsDb.test.ts` (group leads following their documents, a person's synthesis, catching up an
  earlier release; overtaken paragraphs, their readers and what stays unknown; progress. Merge receipts are seeded),
  `server/test/projectWorkDocsGroupsDb.test.ts` (groups with four conditions, parallel ones, directories, rename, merge, split, a person's words,
  unsettled records and the light question, upkeep without new records),
  `server/test/projectWorkDocsEditsDb.test.ts` (named reads and writes, ambiguity, versions, one request once, settling an answer),
  `server/test/projectWorkDocsPrivacyDb.test.ts` (sources, a Project one person reads and then two, retelling in a later turn, held documents and
  their release, marks, records judged again),
  `server/test/projectWorkDocsIndexDb.test.ts` (shared `00` and leads beside held documents, directories and groups; what opens them and what does not),
  `server/test/projectWorkDocsPlacesDb.test.ts` (holds after their documents are gone, and one present `00` or lead beside an earlier one, in reading, writing, handoff and export),
  `server/test/projectWorkDocsWithdrawalDb.test.ts` (a mark followed through every document, the same mail in another conversation, a mailbox revoked while an organisation settles,
  each withdrawal by its own mark, shared copies, directory names),
  `server/test/workDocsNavigationMigrationDb.test.ts` (documents 0059 held for their lists, through 0060 and 0061, and opened),
  `server/test/workDocsLastingHoldsMigrationDb.test.ts` (0061: emptied directories, held groups and replaced documents of 0060),
  `server/test/projectWorkDocsSaidFrom.test.ts` (what rests on a text and what only looks alike),
  `server/test/projectWorkDocsHandoffDb.test.ts` (one Agent records, the organiser
  writes, another takes over in a direct chat, Room turn, delegated child,
  resumed session and dispatched Task; read-back; private, revoked, guest and
  externally answered turns. Real PostgreSQL, routes, Gateway and jobs; the Host, vendor CLI
  and organising answer are synthetic),
  `server/test/projectWorkDocsAgentDb.test.ts` (the Agent executor through the
  real managed chain, with a synthetic Host and CLI: settings, frozen launch,
  isolation, tool refusal, invalid output, changed batch, unavailability without
  fallback, cancellation, backfill in batches, a Host that returns, a changed runtime or login),
  `apps/web/.../__tests__/WorkDocsPanel.test.tsx`, and the browser check
  `server/test/projectWorkDocsBrowser.browser.ts` (notes-browser config; Notes
  empty folder selection, in-pane creation, menu order and each destination, folder overview and status,
  document menu, reader view, list, editor and tree reading order across themes and widths,
  a decision compared, refused after an edit, placed in a new document and followed there, stopping and resuming
  a backfill, a changed account, deprecation, choosing an Agent, its offline
  state and an organisation by it, tree refresh after a job finishes,
  screenshots under `WORK_DOCS_SHOTS`),
  `server/test/projectWorkDocsSharing.browser.ts` (same config; a directory, held documents as their owner and another reader see them,
  unsettled and private records, marks), and `server/test/projectNotesTree.browser.ts` (same config; the tree's divider,
  the number column, cut-off names, stages and focus, screenshots under `NOTES_TREE_SHOTS`).

Agent reads, handoff context and consolidation check the Note type privacy
fence as well as Project visibility and Source lineage. A Note with a
private type remains readable through its existing person-facing Note ACL.

Agent work-document projections check links to Notes in relative routes and
absolute URLs on the configured Rainver origin. External URLs keep their text
and destination, including URLs whose paths end in a Note-shaped route.
