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
missing IDs to the existing ledger. The ordinary coverage window stays in force
for other messages. The private execution and fact checks below apply to each
selected message. The owner's private conversation can retrieve the outcomes
of the accepted batch.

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
and the original mail retain their audience.

The host checks the current rule, approved effect, Project, consent,
owner-only audience, runtime binding, and the exact frozen message and its
release to this request's launch. Foreign or unknown sensitive reads, other
Projects, and personal Memory keep the write refused. An inherited on-demand
read qualifies only with verified same-owner Gmail provenance and a live
grant for this Project. This is the designated application write for a Run
holding this mail. General application mutations stay closed. The host locks
the Project before the actor and Run so a fact and the next mail release
serialize safely. The package rejects archived or stale revisions and checks
receipt order and the owner's own decisions. A fact replay returns its
committed outcome. The ledger stores IDs, times, effects and outcomes.
Mail bodies and subjects stay outside the application history.

### 6. Human decisions

An unclear fact, conflict, or missing or ambiguous application goes to the
owner's review ledger. Flags pass the same live consent, runtime, and mail
release checks. Application creation, accepting, declining, withdrawing,
archiving, deleting, and sending remain human actions.

### 7. Review and settlement

A successful delivery settles the eligible messages its finishing launch
received. A message released only to an earlier launch can be retried.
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
Gmail provenance and constrains later writes. In a shared conversation,
owner management tools return only the rule's content-free status.

A rule enabled from a Room or the mainline is shared with its Project.
While its consent is live for that Project and mailbox, every Project reader
sees its content-free status: owner, Agent and model, last round, failure
code and retry time. No mailbox address, counts, per-message outcomes or
ledger. A Project editor may pause it, or resume it after a manual pause.
A resume keeps the same card, Agent, model and consent and starts coverage
at the resume, as after any manual pause. It is refused across Projects,
after the consent ended, after a pause with a reason, and when the owner can no
longer run it (write access, package binding, Agent, private execution
conversation). Ending (which revokes the consent), changing the rule,
resuming a private rule or one paused for a reason, reconnecting and widening
access remain the owner's. A private rule stays visible and manageable only
by its owner.

## Details

The [Sources guide](../modules/sources.md#automatic-application-updates-adr-0034)
owns the request bounds, launch and commit checks, failure codes, and
settlement mechanics. The [Applications package guide](../architecture/OFFICIAL_OPTIONAL_MODULES.md#phd-application-package)
owns fact validation, revision ordering, and the application history.
