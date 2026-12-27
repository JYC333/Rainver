# Notifications and personal connectors

The Activity Inbox remains the durable store for in-app notification pointers.
Project publishers use `emitProjectNotification` in the transaction that creates
the event and provide the recipient and a stable event key. Pass the active
transaction client so the Inbox write and queue savepoint share one connection. Project briefing
settlement uses this port for meaningful changes. It keeps the existing private
pointer and stable aggregation, and its destination rechecks Project access.
Personal briefings continue through the existing Inbox path.

## Webhook dispatch

For notification Webhooks, the dispatch receipt acknowledges admission. The
issuer’s command status reports success for HTTP 2xx, failure with the HTTP
status for other responses, and `needs_attention` for an unreported send.
The worker makes one send attempt per dispatched command.

## Personal setup

### Browser

Open **Connectors → Browser**. Install the official extension in the
Default profile, select your personal Host, detect browsers and choose
**Connect and test**. Approve a dedicated anchor tab locally. Confirm the
account yourself. The connection can serve later authorized checks without
further prompts while it remains live. After disconnect reconnect here.
Never paste a token. The pinned upstream version exposes it in launch arguments.

Choose an owned Agent and a Run, owned Task, Project or future default. The first
HTTPS origin and browser are the default. Add up to seven more origin and
browser pairs and refer to them by number starting at one. The same permissions
apply to all entries. Edit may autosave. Unknown effects include payments,
sending and deletion. Enable only if you accept those risks. Revoke and
recreate to change a grant. Use Custom for Task sharing, scheduled checks,
delegation, local browser launch, retention and approved summary indicators.
For shared operations list the exact allowed control labels and enable the
corresponding effect. No page text or images are shared with the group.

To let an Agent look at and operate a site from a Project's conversations,
choose the Project as the scope, then view, view and click, or view, click and
type. By default the Agent uses the tab you select while connecting: open the
site and sign in first, then connect and select only that tab. It is handed
back after each turn and stays open. Reconnect to change tabs or to grant again
after revoking. Choose an independent tab to have a new one opened instead.
The grant covers one Agent, one Project and one site until you revoke it, and
clicks run without a question each time. Only turns you ask for yourself use
it. Other members, delegated Agents, Tasks and scheduled checks cannot. Text
and screenshots go to the Agent alone, but everyone in the conversation reads
its answer. A click may send, delete or pay on sites that offer it: the Agent
is told to do so only when you ask, and the system does not enforce that.

The connection reports active and paused tab counts. Pause stops the grant.
Review any effect on the actual page before resuming and inspecting again.
Take over keeps the current tabs for your use and detaches them. After
resuming, inspect the page again. After a Host restart, reconnect and locally
approve the selected tab again before using it. Form submission requires
both navigation and unknown-effect permission. Stop connection affects all
tasks on the channel.
An unexpected navigation may require takeover. Do not repeat uncertain writes.
See [wire and authorization](client-server-protocol.md#browser-connector).

### Gmail

Open **Connectors → Gmail** to connect a Google mailbox once. **Manage Project
access** assigns on-demand reading in the owner's own turns to selected
Projects across Spaces. The owner can save several assignments at once.
**Gmail rules and monitors** opens the existing rules in the selected Space,
with the status of every monitored mailbox: real time, scheduled checks,
delayed or stopped, the last successful check, the next one and what to do.
When monitoring stays broken, or an automatic application update pauses for
a reason, its owner gets one private Inbox notice, and another when it works again.
An Agent answers "is my mail monitoring working?" in your own turn without reading mail.
See [Sources and Gmail](sources.md#personal-gmail-connections-connection-lifecycle-new-mail-monitors-mail-reads).

### WeChat

Open **Connectors** from the account avatar. Choose
**Scan to connect**, scan with the WeChat account you want to link, and confirm
on your phone. WeChat may display “Connect to OpenClaw” during confirmation.
The connector binds the account to Rainver. Enter the phone's verification code if requested. Send the
new bot a message in WeChat to activate delivery and start chatting. Background
receives cover confirmed bindings even while the browser is closed. **Check for a
WeChat message** refreshes the displayed connection status. Rainver attempts one confirmation per binding after the first successful
activation. A confirmation failure does not undo activation, except when iLink
reports an expired session. Later checks refresh the conversation context. If a
status check fails, retry from the same QR code.

The binding belongs to the authenticated person across Spaces. Its five-minute
challenge is person-scoped and single-use. The browser renders the QR locally,
and the server encrypts the upstream polling key, bot token, recipient, cursor,
and conversation context with the instance secret key. API and job payloads carry
no bot credential. Disconnect
removes the local credential and pending challenge. Vendor-side removal is
managed in WeChat. When iLink reports that a session expired, Rainver removes
the affected binding only if its generation still matches. **Connectors**
shows **Scan to connect** again. Project opt-ins apply to future events once
the new binding is ready.

Open **Notifications** on a Project to change your own WeChat preference. Inbox
delivery is always enabled. On open, the dialog reads your Project WeChat
preference and personal WeChat connection status independently. It shows the
checkbox once the preference loads and the connection status once that read
succeeds. If either read fails, the dialog shows **Could not load notification
settings.** and **Retry**. Retry repeats only the failed reads.
The Web personal Assistant shares the browser preference read, with the
same Project access check and the Project's Space egress policy for model delivery.
You can save your opt-in before connecting. Once the binding is ready,
the preference applies to future eligible events in that Project. The switch is
off by default. Eligible events include new verified matches from scheduled PhD
searches, verified changes to opportunity deadlines or availability, PhD
application and task reminders, and sealed Project daily digests. Daily
digest delivery uses the existing schedule and requires a published result.
The publisher enqueues the delivery in `projectDelivery.ts`. The job handler in
`projectDeliveryWorker.ts` checks current binding and Project eligibility before
sending.
WeChat briefing and daily digest notices show up to two currently authorized
changes or item summaries and link to Project Reading. If a known briefing has no eligible preview, WeChat identifies the briefing
and links to Project Reading without exposing restricted items. An empty daily
digest explicitly says it contains no new entries. Other events
can still use a generic reminder. From the personal route, send `/notifications`
or ask about recent Project notifications to retrieve deliveries accepted by
iLink for the current binding and Projects you can still read. “刚才那条通知”
selects the latest eligible delivery. Explicit notification queries report when
no eligible delivery is found. A bare follow-up such as “具体内容是什么” uses the
notification flow only if an otherwise eligible delivery was recorded as
accepted in the past 24 hours with no intervening incoming message on that
binding. With no match, it follows the ordinary personal message flow.
Multiple matches offer up to three numbered options.
The bridge re-resolves the original event and checks read access at delivery.
If the selected notification has no shareable summary, the reply links to the Inbox in the Space of that delivery.
The Inbox links to the authorized opportunity
or task, or opens Project Reading for a daily digest notice.

If a save response is lost or the server returns a 5xx error, the dialog shows
**Checking your saved WeChat preference…** in place of the **Also remind me in
WeChat** checkbox while it reads the stored preference. If that read fails,
select **Retry** or reconnect to the network to read it again. Recovery sends
no additional save request.

## Personal and Project conversations over WeChat

The personal conversation is the same account Session used by the
[Web personal assistant](agents.md#account-personal-assistant). The browser
works before a connector is bound. Explicit WeChat navigation and
notification follow-up retain their current route and release checks.

The first text after QR confirmation enters the user's project-free personal
conversation. It belongs to the owner in their personal Space and has its own
Session and Run history. Each turn uses the current eligible selection. After
a Host, CLI installation, runtime profile, or provider change, the next turn
waits for the previous turn to settle and opens a fresh vendor session on a
new Host thread. Prior messages and Runs remain in the same Session. Vendor
session state and files remain on their original Host. The conversation
survives disconnect and rebind. Replacing an active binding preserves its
personal model setting. The dedicated conversation stays out of regular chat
lists and Agent Work. Regular web chat links do not expose its messages or allow sending into it.
Saved messages and runs remain available to the connector. For a long eligible
reply the connector sends a link to its saved answer in Connectors. Proposal
review stays on the existing approval surfaces.

Personal Settings configures the model preference shared by the Web and WeChat personal assistant. Automatic selection
uses text models that the built-in Server Host's OpenCode installation offers and
itself prices at zero ([hosts](hosts.md), `native_free_models`); without that
report there is no automatic free candidate. Explicit choices include the personal
Assistant's eligible managed native CLI profiles and OpenCode profiles backed
by registered model providers. Provider-backed profiles require OpenCode.
Saved legacy provider selections resolve to a matching eligible OpenCode
profile; unmatched legacy provider selections use Automatic. With fallback
enabled, an unavailable preferred configuration or model can use a free
Server Host OpenCode candidate before dispatch. If the runtime rejects model
configuration before prompting, another free model in that same binding can
be attempted. A locked OpenCode session may keep its current model if it is
an approved free candidate. A change that needs a new OpenCode session keeps
the Rainver conversation and uses its saved history. Once the prompt has been sent, Rainver cannot verify that an
upstream error left the turn unexecuted, so the connector never resends it.
An unavailable selection receives a fixed system status. Choose an eligible
model or Automatic in Connectors, then send a new message. A prompt that
already started is never reissued by the connector.

In the personal conversation, ask “我有哪些空间？” or “某某空间里有哪些项目？”
to list eligible Spaces or show the Projects in one Space. Space and Project
names are checked again before delivery using live membership and read permissions.
When content cannot be shown in WeChat, the connector can direct the person
back to Rainver without revealing the restricted content.
Ask what Projects or conversations you can
access, how a Project is progressing, or which of its Tasks are unfinished.
Exact short commands such as `列出项目`, `列出对话`, and
`打开对话：每周例会` work without a model. Queries use the bound person's access to active Projects and Tasks
across the Spaces they can read. Progress counts and up to ten visible
unfinished Task titles per Project are refreshed before delivery, with the
outgoing snapshot rechecked before each part. An exact command with one
authorized conversation can switch directly. Partial and ambiguous switches require a numbered selection.

In the personal route, ask “请帮我查找资料：实验设计” or
“帮我查看历史对话「每周例会」”. English examples include “find materials:
experiment design” and “read chat history: weekly review”. The server extracts
a named query and runs it without a model, including when the selected chat
model is unavailable. Results are limited to eight hits per request.
Ordinary questions go to the personal Assistant. `交给项目研读：…` also works without a space
before the Project name.

- Materials use ADR 0013's personal lexical retrieval registry across active
  memberships and resolve its pointers with live release checks. The item text
  is the existing resolver's full text or approved summary, according to the
  current access decision. The connector stores retrieval pointer IDs.
- History matches active conversation titles, with exact matches first. It finds
  the person's ordinary direct conversations and Rooms whose Project, Room and
  conversation audience admit the person. The connector stores Space and
  conversation references. Connectors reads the latest ten visible-path
  messages through the session repository, up to 4,000 characters per message.
- The worker can return short Notes or Wiki results and original links. It
  uses the currently readable summary or a short full-access result, with a
  600-byte limit per preview and a 2,000-byte envelope. A summary-only grant
  can release only the summary. Connected or provenance-linked material
  remains in Rainver. A private, project-free direct conversation can show the
  person's own latest message. A Room can show a previously delivered reply
  from this binding only when that exact reply still passes the Room audience, Run body and Runtime Context baseline checks.
- A preview requires the current owned Personal Space or an eligible Team
  Space, and the Space's retrieval egress setting. The member copy-out switch
  applies to cross-Space relocation. Team results
  require an advance disclosure and a fresh confirmation as the next input,
  within two minutes of the original request. Confirmation binds the result
  and notification settings. Each physical attempt checks the generation
  and reconstructs the result. Team attempts write an egress record and, when
  enabled, send pointer-only in-app notifications. A vendor failure can leave
  an audited attempt with an uncertain outcome. If a pre-send SQL check or
  audit write fails, its transaction rolls back and the claimed receipt is
  marked failed on the live lock session. The worker never retries that send.
- An unavailable, restricted, empty, or oversized result uses the same
  content-free notice and opaque link. Within a recognized personal lookup, an
  explicit no-export instruction receives a fixed Rainver prompt before the
  server retrieves anything. This also applies to lookups identified by the
  personal model. Ordinary personal text and Room text retain their normal
  paths, including phrases such as `link only`. The lookup confirmation phrase
  is handled in the personal route. Link-only deliveries create no content
  read audit. Retrieval and previews run on the server without a model.

Coverage follows the explicit personal aggregate registry. Reader attachments
and retained Reading originals or analyses still use their own Source and
Project release authorization. Project Folder files require the owning Host's
file reader. Artifacts, raw captures, provider mail and connector data keep
their own web access paths. Imported CLI history and Host thread events are
outside the saved-message transcript. These paths have no lookup adapter here.

A clear request such as `在研读项目里建个任务：整理笔记` or
`交给项目 研读：整理本周讨论的结论` offers existing authorized Project conversations. Reply with a number as the next new message within
two minutes after iLink accepts the list. The original message is sealed to the
offer receipt. Confirming consumes the offer, rechecks the current Project
and Room access under the current binding, and enqueues the exact original
text as the bound user's input in the same transaction. The personal route
stays selected. A Project with no authorized, initialized Room conversation
gets an explicit unavailable reply. The Room processes the request under its
existing actions and approval rules and any reply comes from the Room turn.

### Slash commands

Send exactly `/help`, `/where`, or `/home` from either route. `/help` lists
the commands and examples available on the current route. `/where` shows the
personal route or the currently selected Space, Project, Room and conversation.
The Room label uses the bound person's current conversation access. Rainver
checks it again before delivery, and uses a
name-free Rainver notice if the selected target is restricted. `/home` returns
to the personal route. All commands work even when the chat model is unavailable.

| Personal route command | Example and result |
| --- | --- |
| `/spaces [关键词]` | Choose a visible Space by number to list its Projects. |
| `/projects [关键词]` | Browse recently updated Projects or filter by Project or Space name. Choose a Project to see its Task progress. |
| `/rooms` | List authorized conversations and offer a numbered choice. |
| `/open [关键词]` | Browse recently updated conversations or filter by conversation, Room or Project name. Reply with a number to enter, including for a single match. |
| `/tasks [关键词]` | Choose a Project to see Task counts grouped by status. |
| `/find [关键词]` | With no keyword, shows examples. With a keyword, uses the existing material preview or authenticated Rainver link. |
| `/history [关键词]` | With no keyword, opens recent visible history in Rainver. With a keyword, uses the existing history preview or authenticated Rainver link. |

Navigation menus rank exact names, partial keywords and one-edit matches in that order.
Reply with a number such as `1` or `一`. Choosing a Space opens its Project
menu. Choosing a Project keeps it as the current Project on the personal route.
Ask “总结这个项目” for the published Project goal, recent visible completions,
task counts, up to two unfinished items and a link to the Project, or “还有哪些任务没做完” for the unfinished list. `/where` confirms the
current Project, and bare `/tasks` uses it. Bare `/open` offers the current
Project's authorized Room conversations, as does “打开项目对话”. Expired or
out-of-range menu numbers return instructions to reopen the menu. Only selecting a conversation switches
message routing. `/home` and rebinding clear the current Project, and source
permissions are checked again on each use and at delivery. Named slash commands and
recognized natural-language lookups accept a trimmed query of up to 160 UTF-16 code units.
Longer queries get a system reply asking the sender to shorten the query.
The delivery receipt stores the system reply without the query body, lookup
pointers, or a personal chat turn. Numbered choices keep their existing
delivery and next-message rules, including disambiguation for Space and Project
names. Team lookups keep the same confirmation and egress audit. In the Room
route, personal slash commands and unrecognized slash input follow the original
text path. Known navigation phrases and ordinary text keep their existing behavior.

Room messages keep their original text and enter the existing Room queue as
the bound user. The Room's own routing, runtime, model and history apply. A
reply is the saved assistant message with a Rainver-generated Agent and
conversation label. Pending replies follow the source queue item and Run even
after switching the destination. Before sending, Rainver checks the binding
generation, active account and source Conversation permissions. If the queued
input still exists but its conversation is no longer available, WeChat sends
a fixed notice without the Room name, reply text or link and withdraws the
input if it is still queued. Navigation replies containing names also
recheck access. Room reply egress requires the existing positive Runtime Context
baseline, which can withhold a reply that used resumed or restricted context.
When an authorized saved reply fails the baseline, WeChat sends a fixed
Rainver notice without including the Room name or reply text. The saved reply
remains available in the source conversation. For an eligible Room reply
that exceeds one WeChat text part, the connector sends the authenticated
Rainver conversation link. The original reply is saved in the Room. Disconnect or replacement retires
pending work for the old binding.

## API and storage

- `GET /api/v1/me/connectors/wechat` returns connection status
  (`wechatConnectorState.ts`); the personal Assistant reads the same status
  through its `wechat_connector` account selector (see
  [agents.md](agents.md#account-personal-assistant)).
- `GET /api/v1/me/connectors/wechat/results/:id` is a read-only, no-store view.
  It uses the browser session's authenticated person, the receipt owner and the
  current ready binding generation. The receipt ID confers no read authority.
  Disconnecting or replacing the binding invalidates old links. Links have no
  separate expiry while the binding stays current. The response
  returns only accessible lookup results or one authorized saved personal answer.
- `POST /api/v1/me/connectors/wechat/binding` starts a challenge.
- `POST /api/v1/me/connectors/wechat/binding/poll` takes the challenge `id`
  and optional phone `pin`. `POST .../binding/cancel` takes the challenge `id`.
- `POST /api/v1/me/connectors/wechat/context` receives one update batch or returns
  current status if another receive owns the binding. `DELETE /api/v1/me/connectors/wechat`
  disconnects locally.
- `GET` and `PUT /api/v1/me/connectors/wechat/model` read or replace the
  personal chat model. PUT takes the selection directly. Supported shapes are
  `{ "mode": "automatic" }` and
  `{ "mode": "cli", "runtime_profile_id": "...", "model": "...", "fallback": true }`.
  The profile identifies the native CLI or provider-backed OpenCode runtime.
  GET is read-only. `availability` distinguishes a disconnected binding,
  an uninitialized personal Assistant, and a ready catalogue. Each option
  lists eligible free candidates in `free_model_ids`. `last_reply` identifies
  the most recent accepted, successful personal assistant reply when one
  exists. Its `model` is null when the current answer has no unambiguous
  runtime evidence, including historical replies that predate evidence
  capture. Saved choices and ACP configuration echoes supply no evidence.
  The connector page offers a retry for catalogue errors. Checking for a
  WeChat message refreshes the model settings.
- `GET` and `PUT /api/v1/projects/:projectId/notification-preferences` use the
  authenticated Space and Project read authority. The update accepts
  `{ "wechat": true|false }`. Both return `in_app: true` and the current
  user's `wechat` value.

Migration `0025_project_notifications` adds personal connector state and
challenges, Project/user preferences, and Project/user/channel/event delivery
records. A delivery and its queue job share a savepoint after the Inbox write.
The queue carries only the delivery ID. The worker takes the same per-user
WeChat delivery lock as binding changes, deferring before claim if it is busy.
The worker claims the delivery and checks active Project and Space access,
opt-in, and the exact binding generation in one database statement before
sending a bounded preview or a generic reminder. A failed lock connection, claim or eligibility query leaves the
delivery queued for the Job’s bounded retry (5 and 10 seconds before the
second and third attempts). A final pre-send failure marks a still-queued
delivery failed when the database can record the outcome. Only the reminder text and vendor routing fields
go to iLink. The result records vendor acceptance, skipped delivery or failure.
An HTTP success with a JSON object and no nonzero `ret` or `errcode` is accepted.
The delivery record stores the outcome only.
A worker crash after claiming can leave an attempted delivery with an unknown
outcome. On replay the Job reads the delivery for its Space and owner. It reports
`status: attempted` and `outcome: unknown` when the final write is missing,
or the stored terminal status when available. Neither path sends again. The Inbox
remains available across these outcomes. Conversation context is refreshed on
request and during background polling for a confirmed binding. The iLink token lifetime and push limits still need
live verification.

Migration `0029_wechat_personal_chat` preserves current bindings and their
deduplication history and resets the former Room-scoped user selections.
Pending old receipts are retired and their unreleased queue entries withdrawn.
A per-user PostgreSQL lock serializes receives. The encrypted cursor and
context, generation-scoped deduplication, route changes and Room enqueue
commit together. The receipt keeps personal input encrypted through Run
settlement so a confirmed handoff can preserve the exact text. Reply attempts are claimed once
and ambiguous sends are never replayed. Navigation can use up to four UTF-8-safe
parts of 2,000 bytes each, in order. Saved personal and Room answers over one
part use a Rainver link. Lookup previews also fit within one part.
A rejected part stops the remainder. Pending receipts expire after 15 minutes.

Migration `0030_wechat_lookup_pointers` adds pointer-only lookup state to the
existing input receipt. It introduces no model, copy-out grant or browser session
credential.

Migration `0031_wechat_lookup_egress` lets the shared egress ledger reference a
WeChat receipt for each contributing Team Space. The ledger and notification
carry pointer metadata. The receipt tracks the vendor outcome.

The transport follows Tencent's [iLink protocol](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md)
for self-binding and text messages. It allows HTTPS only on the iLink AI host
and its subdomains and declines HTTP redirects. iLink acceptance is separate
from receipt on the phone. Live acceptance requires a person with WeChat to
scan, confirm, send the initial message and verify a later reminder.

## Reuse / Dependency Check

Activity Inbox and `OperationalAlertService` own in-app pointers. The existing
PostgreSQL queue and handler registry own background execution. The connector
uses existing instance key storage and authenticated encryption. Tencent's
OpenClaw plugin combines bot transport with the OpenClaw runtime, login, media,
and chat handling. Rainver uses its documented iLink endpoints in a narrow
adapter. `qrcode.react` is the browser QR encoder and renderer, pinned to
4.2.0. It keeps pairing data in the browser without a third-party QR service.

The bridge reuses the existing Room queue, private direct-chat dispatcher, Room
and Run access services, chat completion, scheduler and PostgreSQL locks.
Tencent's OpenClaw plugin was evaluated at the transport boundary above.
It would add a parallel Room runtime and storage path. No new dependency is
needed for this bridge.

Personal model selection uses the existing conversation binding, ACP options,
pricing catalog, provider eligibility and proxy leases. The connector extends
its Room choices, ingress receipts, content-access SQL and pre-send checks.
Model evidence is recorded only when supported by an unambiguous turn-scoped
ACP report, such as a Claude answer's model field or a single model reported
in quota usage. OpenCode and API proxy replies can remain unknown when the
runtime supplies no verifiable evidence. Provider settings and aliases do not
establish which model answered.

Named lookup reuses the ADR 0013 lexical registry and loss-of-access checks,
the Session repository's message projection, the existing receipt and binding
lock, Room reply provenance, the existing egress ledger and pointer-only
notifications, and Connectors' authenticated client. A third-party search or transcript
service would require an additional index of governed content. This path adds
no dependency and retains no second copy of a source body.

Slash commands reuse the bridge's generation-scoped receipt and navigation
authority checks. They map to existing navigation and lookup intents without a
model, additional storage or a new dependency.
