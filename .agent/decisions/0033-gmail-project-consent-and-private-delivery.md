# ADR 0033 — Gmail Project consent, reads, and summaries

Date: 2026-11-18

Status: accepted. Amended 2026-12-26: the owner's own reading comes with the
connection, organised results are one authorization per mailbox and Project, and
members reading the mail is a separate permission (§1, §2, §4, §6, §8, §9).

## Context

People need to read and summarize mail in their Project conversations and to
schedule summaries on the runtime they already use. A mailbox owner should be
able to confirm a bounded authority once and manage it in one place. The
original per-Run Gmail design and its later shared-Project extensions are
consolidated here. [ADR 0034](0034-gmail-application-updates.md) covers automatic
updates to PhD applications. [ADR 0030](0030-plugin-agent-data-access.md) owns the
general sensitive-data and isolated-launch contract.

## Decision

### 1. Standing consent

Core Sources tools use the operation core and the sensitive-data authority in
ADR 0030. The core registry reserves their identifiers. Gmail grants are
read-only, with Project scope only. Each is bound to the mailbox owner, one
Project, one connection at its current generation, and one purpose. Summaries
and application updates use `core:gmail_digest` with distinct purposes.
`core:gmail` has three, and none is ever read as another:

| Purpose | What it allows | How it comes about |
| --- | --- | --- |
| `owner_only_read` | The owner's own turn reads while the owner alone reads the answer | With the connection; written on first use, no card |
| `on_demand_read` | The owner's own turn reads in every conversation of the Project whose readers all read the Project | The owner's authorization (§2) |
| `project_results` | The Project keeps what is organised from the mail as far as it concerns the Project | The same authorization; live only beside `on_demand_read` |

A member searching or opening the original mail is a delegation (§9), not a
purpose of these grants. The grant stands until ended under §4. A person connects each Google mailbox
once. Its encrypted credential is owned by that person. The Space connection
IDs used by grants and rules refer to this same credential.

### 2. The owner confirms the exact scope

**For the owner's own eyes nothing is asked.** Connecting a mailbox turns Agent
reads on for the Space it is connected in. From then on the owner's own manual
turn reads in any ordinary Project conversation that only they read. The
server counts that conversation's actual readers at the call, before each send
and at release; a second reader ends it at once. It is not written again in a
Project where the owner ended Gmail, until they allow it there or turn Agent
reads back on. Connections made before this keep the switch their owner left.

**For a Project others work in the owner authorizes once per mailbox and
Project.** That one decision covers the owner's reading there and the Project
keeping organised results: decisions, facts and conclusions in its documents,
which present and later members read. It holds for every Agent, conversation,
restart and background organisation of that Project, and is not asked again
while it is live. It opens no mail to anybody. Content that does not concern
the Project, or whose source cannot be established, stays with the owner.

**Members searching or reading the original mail is a second, separate
permission** (§9), unchecked by default and never implied by the first.

In Connectors → Gmail, the mailbox owner can give both for Projects across
their Spaces in one submission. The server rechecks the signed-in owner and
their current Project access under the Project's lock.

An earlier consent keeps exactly what it said. A read-only consent stays one:
the Project keeps nothing organised from that mail until the owner authorizes
it, and an earlier Project-wide read delegation does not count as that either.
A pending card frozen for reading alone is refused as changed and asked anew.

The owner's own manual turn in an ordinary Project conversation may request
the authorization on an active connection with Agent reads on. The owner and
all conversation readers must be able to read the Project.
The card freezes the owner, Project, mailbox, generation, and purpose. Only
the mailbox owner can see or decide it. Approval rechecks each part, including
that the exact Run is still waiting on this request, then continues the same
Run. Other purposes, Projects, or mailboxes require their own confirmation.
Project or Space membership alone confers no right to use the owner's
on-demand grant. Scheduled summaries and member delegation use separate
authority.

### 3. Bounded reads and private diagnostics

`source.gmail.mail.read` returns paginated plain text from the newest inbox
messages or the owner's Gmail search. The server uses an allowlist for
`messages.list` and `messages.get` in full format, excludes spam, trash,
drafts, and chats, and keeps the credential on the server. The card states
the actual page limits and who can read the answer, including future readers
of its conversation history.

Before each upstream send and at release, the server rechecks the running
Run, active consent, connection generation, and Project and audience access.
Release locks the Project in the membership writer's order and commits the
taint, Agent-read attribution, and the owner's Gmail audit before returning
mail. The tool arguments and result stay out of the Run event logs.

### 4. Ending authority

The owner can revoke immediately. Opt-out, disconnect, reconnect,
reauthorization, loss of Project membership, and account disablement end the
applicable grants. A changed connection generation blocks admission
independently of cleanup. Restoring access to a Project others work in requires
new owner confirmation in Connectors or on a card; connecting again after a
disconnect restores only the reading of §2 that the owner alone sees. Ending
the owner's reading in a Project ends its `project_results` too, and allowing
reads again does not bring it back. Records still
waiting go back to the owner; text already organised into the Project's
documents under a live authorization stays, and nothing further is added. Pending requests expire and their waiting Runs are cancelled when their
authority ends. Writers serialize on the connection and request locks.
Forgetting a disconnected mailbox removes its connection and monitoring data.
Ended grants and approved requests retain their frozen audit evidence.

### 5. Management

Connectors → Gmail lists the signed-in person's mailboxes and lets that person
manage shared Project assignments for their own bindings. Separate Rainver
accounts can independently authorize the same Google mailbox. Project use
grants convey no control over another person's binding, including for Project
or Space administrators. Removing an assigned Project also ends the binding's scheduled
consents and delegations in that Project. The Space selector under Gmail rules
shows scheduled rules, monitoring, last use, and delegated access. Combined
cards (§8) still create independently managed grants.

### 6. In-place reads and inherited scope

The owner can read in their private conversation, a Room, or the Project
mainline during their own manual turn. The conversation keeps its selected
Agent, Host, runtime, login, and model. Gmail's Project-bound core tools use the
backend broker. ADR 0030's model-only isolation still applies to sensitive
plugin data. The read refuses if the owner or any reader falls outside the
Project. A private Run that pins Gmail access is owner-only, including under
oversight. Room replies use the conversation's audience.

Mail is untrusted data. Reading records merge-only taint that follows later
turns, retries, and permitted same-Project references and excerpts. It keeps the
actual mailbox owner and Project across hops. Unknown or malformed provenance
fails closed, with no assumption that the read belonged to a later speaker.
The recorded reads keep mail out of Memory and keep work products made from it
private, with one exception: a Project work document may hold what was organised
from mail whose owner's `project_results` for that mailbox and Project is live.
That is judged per record by the source it came from, not by the conversation
it stands in, so one sensitive read no longer makes later unrelated content
private ([work documents](../modules/project-work-docs.md)). They do not restrict the turn's other writes, which are decided by the
target's own authority ([ADR 0030](0030-plugin-agent-data-access.md) decision 7). Each Project conversation uses its own Host container and execution
history.

Only the mailbox owner can approve same-Project disclosure of their own mail
beyond its source audience. The owner previews and edits the excerpt before
posting it as themselves. The command rechecks the source and destination
audience, records provenance, and starts no Agent Run. The owning guide
documents the reference rules.

### 7. Retired consent scopes

Per-Run Gmail grants and the private handoff and private check paths are
historical. Earlier cards that promised a narrower launch or audience require
the owner's new confirmation. Pending cards and unfinished Runs under the
withdrawn paths are closed. A digest paused for scope reconfirmation can be
reconfirmed only in its own delivery conversation. Its history stays available
for audit.

### 8. Summaries and combined cards

Daily and monitor-match digests are configured in the owner's manual turn and
deliver into that same private conversation, Room, or mainline. A daily card
shows the local time and time zone. Monitor digests consume the server-matched
message IDs. A digest freezes its delivery destination, Agent, runtime profile,
backend, provider, model, and session options. The dispatcher applies that choice
strictly and rechecks the binding through release and settlement. Provider leases
stay pinned to the approved target. The mailbox owner must retain access to
the delivery conversation and all its readers must retain Project access.
If the runtime or audience ceases to qualify, the failed delivery preserves
its frozen window. A changed binding pauses the digest and requires a new
card in its own conversation.

`source.gmail.setup.propose` can bundle reading, the Project keeping organised
results, daily or monitor summaries, and application updates. Acceptance applies every part atomically under its
own checks and gives each purpose its own grant and lifecycle. Exact live
settings are reused. A changed part freezes the existing grant or automation
version, so a stale card cannot replace later settings. Coverage and history
remain attached to the appropriate record.

### 9. Delegated reads

Members reach the original mail only through a delegation, whichever shape it
has: Project-wide for the current members, given on its own in Connectors or on
a card, or for one member. Withdrawing the Project-wide one leaves the
authorization of §2 and named members' delegations as they are.

The mailbox owner can explicitly grant one named Project member a separate,
revocable read-only delegation for a bounded Gmail search scope. The member
uses `source.gmail.delegated.read` in their own manual turn in the same
Project. The owner's standing grant is inaccessible to the member. The
server combines the approved scope and the member's words as separate
validated search groups so the member cannot override the approved scope.
Every send and release requires both people,
the current connection, the delegation, and all readers to remain eligible.

Results retain the mailbox owner's taint and audit attribution, including in
later turns. The delegation decides what the member may read. What they then
write is decided by their own authority over the target, for an individual
delegation and a Project-wide share alike.
The owner's audit shows the delegate's actor, use count, and last
use. Revocation, connection endings, departure of either person from the
Project, or account disablement stop future sends and withhold any result
still waiting at the release gate.

## Details

The [Sources guide](../modules/sources.md#personal-gmail-connections-connection-lifecycle-new-mail-monitors-mail-reads)
owns request sizes, cursor behavior, concrete authority checks, tool names,
and the read and sharing surfaces. The [security guide](../architecture/SECURITY_AND_ACCESS_BOUNDARIES.md)
covers inherited provenance and disclosure.
