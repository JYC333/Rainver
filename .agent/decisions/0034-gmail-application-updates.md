# ADR 0034 — Gmail application updates

Date: 2026-11-21

Status: accepted

## Context

The mailbox owner wants routine application receipts, institutional
outcomes, deadlines, and supervisor correspondence reflected in the Project.
The application record must preserve the person's decisions and give ambiguous
mail a review path. This record consolidates the original automation, its
shared-Project delivery rules, and the later execution and model choices.

## Decision

### 1. Rule and recovery

Use the existing Gmail scheduler and one owner-confirmed `application` digest
per mailbox and Project. Its separate `application_update` grant follows
[ADR 0033](0033-gmail-project-consent-and-private-delivery.md). The card names
the mailbox, approved effects, execution choice, and any shared audience.
Subsequent cards update the same rule and preserve its mail ledger. Each Run
carries the accepted card's rule version. Changing the card ends earlier
deliveries and leaves their pending mail for the current rule.

*Superseded in part by [ADR 0039 §3](0039-project-collaboration-scheduled-work.md#3-independent-tasks)
(2026-12-19):* a mailbox and Project may hold several independent `application`
rules, identical ones too; a later card updates only the rule it names
(`digest_id`), a card naming none is a new rule, and "replaced" (below) means
set up again from the ended rule. A mailbox still updates one Project's
applications, and a Project's updates still come from one mailbox.

A manual pause or a replacement grant starts coverage at new acceptance.
After repeated Run failures, a new card may explicitly authorize bounded
recovery under the same still-live consent. The scan starts at the later of
the consent and last successful delivery window, up to the Gmail sync limit.
It records missing message IDs once, keeps other rules' mailbox cursor intact,
and exposes incomplete recovery. The next batch waits for that recovery to
settle before taking the pending mail.

A mailbox owner can also confirm a one-time backfill of the exact incoming and authorized
sent messages (including archived mail) selected by their own on-demand reads in the current launch.
The private card identifies the size of that selection, its Project destination,
effects and execution choice. Acceptance revalidates the source reads and adds
missing IDs to the existing ledger. A card explicitly offering rechecks also reopens
selected done or failed items without duplicating previously recorded facts. The ordinary coverage window stays in force
for other messages. The private execution and fact checks below apply to each
selected message. The owner's private conversation can retrieve the outcomes
of the accepted batch.

### 1a. Daily catch-up instead of frequent checks

New mail still triggers an application rule (Google push, a mailbox check).
The owner may replace the rule's fallback check — by default a mailbox check
about every 3 minutes, or 5 while push is proven — with a daily catch-up at a
local time in an IANA time zone (`fallback_check`). It finds mail the trigger
missed and is not a summary.

*Amended 2026-12-17:* the catch-up may follow any recurring time rule instead
of one daily time (`fallback_check` mode `schedule`, a `ScheduleSpec`: every N
minutes anchored, several times a day, chosen weekdays or month days, nth
weekdays, cron lists, in its time zone; stored in `catch_up_schedule`). Every
rule below that speaks of the daily check applies to its slots alike: only the
owner's card sets it, the scan window runs from the previous check, a missed
slot runs once, and a rule-checked mailbox has no frequent check. A one-time
rule is refused (a check repeats; see the second amendment). A rule with an end replaces the frequent
checks only until then: after its last check the automation is back on them, so
the mailbox is never left with neither. Asking for one check now (`schedule.run_now`
in the owner's own turn) makes the current slot due without moving later
slots; without a catch-up rule it asks for one mailbox check under the
mailbox's own pacing.

*Amended again 2026-12-17 (owner request):* the catch-up rule may also be one
check at a later time (`once`, unlike a check now). After a one-time or ended
rule's last check nothing is due and the automation is **not** switched back to
the frequent checks by itself; only the owner's card (`frequent` or a new rule)
does. New mail still triggers it on push; the watch is renewed on the mailbox's
idle schedule (about hourly while push fails, each also syncing new mail; about
daily otherwise), failed syncs retry, and any other rule of the mailbox keeps its
own checks. Without push on the instance new mail then waits for that daily sync;
the card and the owner's status say so. This replaces "back on them" above. A
last slot reached while a check runs waits for it rather than being absorbed.

- **Changing it.** In the Project mainline, a Room or the private conversation,
  `source.gmail.application_updates.propose` with only `fallback_check`
  drafts a schedule-only owner card for the existing rule; the combined setup
  card and full cards carry it too. The card states what changes and that the
  current schedule stays until acceptance. Acceptance changes only the
  schedule, atomically and against the card's revision, current setting and
  schedule revision (`replaces_fallback_check`, `replaces_schedule_revision`;
  a stale card is refused, also after A → B → A). A card that also adds
  selected mail applies its schedule in the same transaction without
  superseding the delivery in flight. A combined card asking only for the
  schedule already in force adds no part for it and says so (a paused rule
  stays paused); its other parts stay on the card. Waiting, declining or
  a failure changes nothing. Consent, effects, execution choice, audience and
  coverage are kept. A paused rule (also one paused by hand) stays paused:
  nothing resumes it and no authorization extends over the paused period.
  Agents never pause a rule to change its schedule.
- **Mailbox checks.** A mailbox is checked every few minutes only while an
  active monitor or an application rule without a daily catch-up wants it
  (`gmailSyncPollWantedSql`); other rules of the same mailbox keep their pace
  and share the account quota only with such mailboxes. Otherwise the mailbox
  waits for push, with a check at the daily watch refresh, or hourly while push
  is set up but not proven (never retried when the instance has no push). That
  wait is a schedule, not a floor: quota pacing holds wake-ups only for its own
  spacing, up to the longest interval and never past the quota's reset.
  Watch renewal, failure retries and follow-ups are unchanged.
  Without push, new mail can wait until the daily check; it is never called
  real time.
- **The check.** At the slot (cron evaluation in the zone, so day boundaries
  and DST follow the zone; a slot missed while offline runs once at the next
  heartbeat), the rule's recovery scan lists mail since the previous check
  minus 10 minutes (first check: 24 hours, never before coverage), up to 5
  pages of 100 and 7 days. Message IDs already in the rule's ledger are skipped;
  the rest are recorded once and go through the ordinary private execution and
  fact gate below. More than that is reported as partial. A check waits for the
  mailbox's ordinary check and for a running failure recovery; a failure keeps
  its position and is retried with the mailbox's backoff. Pausing (by hand or
  by itself), ending or losing consent stops the check and its next slot and
  keeps nothing of it; the owner's own failed-delivery recovery is untouched.
- **Paused period.** Resuming restarts coverage at the resume; the daily check
  never reaches back into the paused period. The owner may select that
  period's mail with a one-time backfill (§1).
- **Status.** The owner's rule reports `catch_up` (setting, next and last check,
  what it added, running, partial); the mailbox reports `daily_only` with no
  promised interval, judged by the work asked of it rather than its day-long
  schedule; Project readers of a shared rule see `daily_check`, and without an
  interval no cause is named to them.
  Existing rules keep the frequent check.

### 2. Private execution and shared results

The mailbox owner's own manual turn may draft or manage the automation in an
ordinary Project conversation whose readers all read the Project. A shared
card names its audience and explains who can read what is posted there,
including eligible future readers. Acceptance rechecks the named audience.

Automation always runs in the owner's private execution conversation of the
Project. Mail, its report, and individual mail outcomes stay there.
A shared conversation receives only structured changes on applications
visible to the Project. Each notice rechecks the live audience, application
visibility, package enablement, and Project binding. A fact's approved
destination and card version bind the notice. Publication deduplicates by
fact and records completion in the same transaction. Pending notices from a
failed delivery can follow a successful delivery under the same card. A
later card cannot send them to a different audience. The scheduler can
finish a successfully settled delivery's notices without another Gmail read.

### 3. Owner-chosen execution

The owner chooses the Agent and runtime configuration, then a model on the
card. Candidate Agents come from the Project, including its Assistant.
The card remains usable when the drafting conversation's binding cannot run
the automation. It shows unavailable configurations with their reasons, and
offers the eligible runtime's picker choices, aliases or default, or the
ModelProvider lease model. Acceptance rechecks the exact shown revision and
binds the private execution conversation independently of where setup began.

The automation launches as that private conversation normally launches.
The approved runtime, session options, and provider lease target are applied
strictly and rechecked at the send, release, fact, flag, and settlement
boundaries. The decision permits runtimes that provide no proof of the
answering model. It requires an actual newly confirmed card for earlier
bindings that promised model proof or an isolated ModelProvider launch.
A Run from an earlier rule version cannot be claimed, release mail, write a
fact or flag, or publish a result. Its recorded review flags, facts, and audit
evidence retain their outcomes. [ADR 0030](0030-plugin-agent-data-access.md)
continues to govern isolated vendor sessions and sensitive plugin launches.

### 4. Model refusal and fallback

A retained automation session uses the cold-cache occupancy rule and may be reopened
through the owner's thread reset. A launch reporting
`runtime_model_handoff_required` refused the switch before sending the prompt.
The next round retires that exact retained session and opens a fresh session
on the same approved configuration. The stored request alone cannot prove
the model was applied. An unambiguous picker alias that already names the
live choice needs no switch, even on a full session. Reopening respects the
thread's current claim and Host ownership. A prior reported fallback can
require reopening even for a configuration without a picker.

The fallback rule recognizes explicit catalog-declared reports from the
launch's main prompt session. Model echoes, usage, and replay or child-session
events cannot trigger it. After receipt, later Gmail sends and the release,
fact, and flag commit boundaries refuse further work. Earlier commits stand.
Settlement withholds the round's report and shared notices and gives the
owner one deduplicated notice of what had already been handed out. A
reported fallback charges no per-message attempt and counts toward the
three-delivery failure threshold. A pre-prompt refusal charges no mail.
The next round uses the approved configuration.

### 5. Structured facts

Sync stages eligible new inbox messages and authorized sent correspondence
by Gmail ID and receipt time. Each new batch freezes an ordered set of IDs
that fits one bounded Gmail read. The scheduler drains the remaining backlog
in subsequent Runs, using the same consent and configuration.
The Agent interprets the messages as untrusted data, matches an application,
and submits one fact per call. Allowed effects are receipt of submission,
external status, a deadline, or inbound or outbound contact. Contact can be
recorded independently of a status change, including an automatic reply.
Institutional facts require incoming mail. Application-update cards that disclose sharing a correspondent’s name, role, email
address and structured correspondence with Project members create contacts with the visibility
of their application. Previously accepted cards keep new addresses private and may record new
events on an existing shared contact linked to the shared application. Earlier private events
and the original mail retain their audience. A card disclosing structured progress also
permits correspondence topics, proposal page constraints and a next step from a closed
vocabulary. A prior card cannot authorize those extra details.

The host checks the current rule, approved effect, Project, consent,
owner-only audience, runtime binding, and the exact frozen message and its
release to this request's launch. Foreign or unknown sensitive reads, other
Projects, and personal Memory keep this unattended write refused. An inherited on-demand
read qualifies only with verified same-owner Gmail provenance and a live
grant for this Project. This is the scheduled Run's only application write:
its tool grant offers no general application mutation. The host locks
the Project before the actor and Run so a fact and the next mail release
serialize safely. The package rejects archived or stale revisions and checks
receipt order and the owner's own decisions. A fact replay returns its
committed outcome. The ledger stores IDs, times, effects and outcomes.
Mail bodies and subjects stay outside the application history.

### 5a. Explicit Project item approval

The mailbox owner can separately approve `item_progress` on the same card.
Omission on a new rule leaves this off. This approval covers a bounded
projection of a verified shared PhD request onto its one Project item and
Task. It is consumed through the host's private nested Task port in the
same transaction. It gives the Run no general Board authority. The host
checks the live rule and released message again and passes the original
automation actor through the registered Task operation and policy audit.
The plugin supplies an item identifier. The host resolves its Task inside
the approved Project and application. Creation uses fixed action text and
the shared program. Status and date updates require an exact match to the
Task version written by this projection. Human edits stop automation.

The rule distinguishes requests, actual outgoing materials, and confirmed
receipt. A portal receipt also requires the submission receipt effect.
A new request can reopen a previously settled automated Task. Shared
readers may receive structured alerts. Mail, message identifiers and
unresolved matches stay in the private delivery ledger.

### 6. Human decisions

An unclear fact, conflict, or missing or ambiguous application goes to the
owner's review ledger. Flags pass the same live consent, runtime, and mail
release checks. Application creation, accepting, declining, withdrawing,
archiving, deleting, and sending remain human actions.

### 7. Review and settlement

A successful delivery checks the eligible messages its finishing launch received.
A committed fact decision or explicit no-update classification accounts for a message.
Conflicts remain for review. Missing decisions get one retry on a fresh item and then
require review. Delivery success alone cannot certify a write. A message released only to an earlier launch can be retried.
Ineligible or permanently deleted mail is accounted for without releasing
it or charging an attempt. Transient Gmail errors remain retryable.
A delivery failure charges only mail actually released to that Run, subject
to the fallback rule in §4. Repeated per-message failures settle that message
separately. Superseding a delivery charges neither the message nor the rule.
The digest pauses after repeated delivery failures and resumes on a new card
as described in §1 (never by the manual resume in §8).

A Google credential refusal ends the corresponding Project grants and records
`gmail_reauth_required`. It does not charge a mail attempt during settlement.
Restarting Rainver leaves live credentials and grants in place.

### 8. Management and results

Only the owner or an Agent in their private Project conversation sees
per-message outcomes and the fact ledger. Their release records sensitive
Gmail provenance, so what that Run produces stays private. In a shared conversation,
owner management tools return only the rule's content-free status.

A rule enabled from a Room or the mainline is shared with its Project.
While its consent is live for that Project and mailbox, every Project reader
sees its content-free status: owner, Agent and model, last round, failure
code, retry time, and how new mail reaches it (real time, scheduled or
delayed, the check interval and who has to act). No mailbox address, push or check times, counts, per-message outcomes or
ledger. A Project editor may pause it, or resume it after a manual pause.
A resume keeps the same card, Agent, model and consent and starts coverage
at the resume, as after any manual pause. It is refused across Projects,
after the consent ended, after a pause with a reason, and when the owner can no
longer run it (write access, package binding, Agent, private execution
conversation). Ending (which revokes the consent), changing the rule,
resuming a private rule or one paused for a reason, reconnecting and widening
access remain the owner's. A private rule stays visible and manageable only
by its owner.

Whether monitoring works is answered without reading mail, so asking needs
no Gmail read permission. The owner gets details only where nobody else
reads; a shared conversation gets the Project's content-free status. There
the owner's own details reach neither the model nor other readers: the same
conversation shows them, and only them, an owner-only panel read for the
signed-in owner, from which they also manage their own monitors. Saying
"real time" needs a push that actually arrived, not a configured one.

When Google refuses the mailbox or the consent ends, a shared rule ends, and
for 30 days (until a live shared rule of the same owner replaces it) Project readers
see that it ended, whose it was and what comes next: reconnect if stopped, or —
once the mailbox is connected again — confirm a new card (or, under
[ADR 0039](0039-project-collaboration-scheduled-work.md) §2–3, recover an unreplaced
authorization-lost shared rule via `schedule.update` within a live current-generation
Project offer, or send a private owner request when outside it). They get no time,
address or count. Reconnecting itself never restarts anything, and nothing ended or
revoked is restored without either that live current-generation Project offer or the
owner's fresh confirmation/approval. The owner sees the connection's own
fault history (when, which class, what it stopped, how it ended), kept after
recovery, a restart or a reconnect.

## Details

The [Sources guide](../modules/sources.md#automatic-application-updates-adr-0034)
owns the request bounds, launch and commit checks, failure codes, and
settlement mechanics. The [Applications package guide](../architecture/OFFICIAL_OPTIONAL_MODULES.md#phd-application-package)
owns fact validation, revision ordering, and the application history.
