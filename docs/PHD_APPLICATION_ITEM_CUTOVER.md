# PhD Application item cutover

Use the offline plugin installer for a fresh install or an upgrade from
`0005_meeting_attendance`. The consolidated `0006_application_items_and_follow_up`
replaces the deadline table and includes scheduling, recovery, fact timing
and shared and personal follow-up. If the journal contains any original
development step from `0006_application_items` through `0011_personal_follow_up`,
use the [offline history conversion](../.agent/decisions/0025-unpublished-migration-squash.md)
after backup and rehearsal before running the installer. Core Tasks,
Calendar events and Gmail grants remain in their owning modules. Run this
procedure only for an authorized instance and keep all archives outside the
checkout.

## Backup and rehearse

1. Record the running release, planned release, PostgreSQL version and applied
   `phd_application` migration IDs and checksums. Keep the previous server and
   Web releases available. Use the deployment maintenance procedure to stop
   application writers and schedulers for the checkpoint.
2. Take a full custom-format PostgreSQL backup with the standard repository
   dump procedure. Store it with the instance's normal backup permissions and
   required secret and file-store recovery material. Validate it with
   `pg_restore --list`, record its checksum, and keep it until the acceptance
   and rollback windows close.
3. Restore into a scratch PostgreSQL 18 instance with pgvector and an
   independent database, storage root and credentials. Keep connectors,
   scheduling, notification workers and outbound integrations disabled there.
   Use a synthetic fixture when the exercise has no authorization for
   production data. For an authorized copy, restrict access to the restored
   data at least as tightly as the source.
4. With the new release built and the scratch application stopped, run the
   offline history conversion if needed, then the documented plugin installer.
   Repeat the same install and compare the journal and row counts. Reconcile
   schema roles and ACLs on restore using the normal restore scripts.

See [repository commands](../.agent/COMMANDS.md) and
[database migrations and restore](../server/migrations/README.md).

## Reconcile before opening the application

- Compare the application, funding link, supervisor/contact event, material,
  Note reference, mail-fact, membership and consent counts across the cutover.
  Sample scope, owner, source and manual notes in the authorized scratch copy.
  The migration writes only the package's schema and keeps these other records.
- Every old deadline ID should appear on an item, including entries marked
  as a duplicate. Compare application, date, label, attendance, and task ID
  using `coalesce(task_id,prior_task_id)`. The oldest exact duplicate is the representative. Same-date and same-label
  rows which differ only by an absent Task link keep the Task-bearing row.
  Independently named funding deadlines on a program remain separate. `duplicate_of` retains the other IDs for existing audits.
  Simultaneous conflicting primary dates and shared legacy Task references
  are flagged for human review. Do not guess which date belongs to which action
  or consolidate applicant projects, applications, contacts, or grants by name.
- Inspect items marked **Needs review** on Home and open the application
  detail. Keep the correct date, cancel the redundant entries, then reopen the
  retained item. This restores the unique submission identity. Compare the
  recorded deadline and any readable linked Task date separately. A deleted
  link retains the recorded date, and a Project writer can rebuild or cancel
  the item from its editor.
- Verify that submission settles the portal item. Independently verify a
  supplementary request, a recommendation, separate funding, an offer reply
  with a date, and an event. Recheck after editing and closing the linked Task
  from its ordinary Task page. Review the Calendar overlay using a separate
  Project member and a Space member without Project access.
- Compare non-ended Gmail application automations by Space, Project and
  connection. Each Project has one application mailbox and each connection
  serves one application Project within the Space. The gates withhold
  automated delivery while conflicting bindings exist. The owners can resolve it through the existing
  consent and end controls. The migration preserves authorizations and mail
  audit rows. A mailbox owner can use the existing authorized message IDs,
  timestamps and contact history to trace old correspondence. Project readers
  have the released facts under normal Project access.
- Record Task counts before and after migration. Migration creates zero core
  Tasks, Calendar events or notifications. Rehearse a reminder tick on a
  synthetic clone. Linked Tasks get one item reminder in its lookahead
  window. Review dates and outstanding references can alert when due, and open
  Tasks remain visible while their dates are under review. Scans use the existing
  one-day window and check historic delivery keys. Compare reminder delivery
  for a private application with the Task assigned to another Project member.

The existing Gmail consent authorizes verified application facts. A portal
receipt from that path settles the application item and suppresses its
reminder. If a linked core Task stays open, an authorized Project writer can use
**Settle linked task** on the item. A Task already reopened by hand stays open.
Accepting an offer closes the portal and reply items. Independent supplementary
requirements and funding remain actionable. Include this condition when comparing application and Task results
during rehearsal. An archived application is withheld from the active agenda
while its retained items and Task references remain available to its readers.

The standalone and main application share item reads and writes. Verify the
same retained ID when cancelling from one entry and reopening from the other.
When a verified official time changes, the projections follow it while the
Task still carries its copied time. A writer can sync the new official time
from the item. A manual Task date takes precedence. Official time is displayed
in the viewer's zone and the source's recorded civil date is retained. Team
Spaces use the Project agenda. The Calendar overlay follows the native
Calendar's Personal and Household access rules.

## Verify corrections on synthetic records

- Remove the portal deadline, then replay a matching authorized mail fact.
  Check for one private conflict audit, an unchanged revision and no duplicate.
  Repeat with a completed reference and a meeting moved onto a cancelled date.
- Finish the portal Task in Core, record review, reopen the Task and record
  interview. Verify a single Calendar entry and reminder, with no settlement
  prompt. Older inferred submissions use the creation time as a conservative
  bound when the first signal is unknown. A recorded submission blocks
  returning to preparation and reopening the portal.
- Settle a rejected supplement from the detail. Correct the rejection and
  check that the matching cancellation is reversed. Repeat after a manual
  reopen and cancellation and verify that the manual decision survives.
  A subsequent rejection may settle work reopened before its receipt.
- Delete the linked Task of a sent supplement in the fixture and confirm
  receipt directly. Verify the retained prior Task ID. Reopen an attended
  meeting on its original date and verify that attendance clears.
- Clear an inherited date and confirm it remains blank. Choose **Follow
  official date** in the editor and compare the Task instant, local display
  and official civil date. Check that later official revisions follow again.

## Recover

Stop writers and schedulers if the migration fails or reconciliation finds
a material mismatch. Keep the failed journal, diagnostic output and the
pre-cutover archive. Verify which SQL committed. Use the installer’s documented
repair option only for a diagnosed, authorized retry of the same release.

To roll back a committed cutover, restore the full pre-cutover archive into a
separate staging database, verify row counts and access, and switch back using
the normal restore procedure and the matching previous application release.
Keep post-cutover data and the former database under restricted access until
an authorized owner reconciles any writes made since the backup. Restart
mail and notification delivery only after its owner verifies the restore and
decides how to account for external deliveries since that backup.

## Follow-up after the additive migration

1. Install through the existing offline package migration path. Existing
   Gmail rules keep their effects. In a private Project conversation the
   mailbox owner may request shared application follow-up and approve the
   card that explicitly lists linked Tasks and calendar dates. Verify the
   named mailbox, Project and audience. Never include a second applicant.
2. For missing history, read only the relevant threads and confirm the
   one-time selection on the backfill card. Check the private per-message
   outcomes for missing work or conflicts. Replaying a recorded result
   does not create a second Task. The installer never imports mail.
3. Incoming requests use the subject supervisor, portal, references,
   transcript, proposal or supplement. Sent documents move to waiting.
   Confirmed receipt ends that request. A new request can reopen the same
   Task. Correct a mistake in the application item or the linked Task.
   A person’s edit fences automated settlement. End the rule to revoke
   future access. Earlier facts and the private audit remain.
4. In Opportunities, edit the search plan and enter up to five official
   pages, one public HTTPS URL per line. Confirm the schedule. Check
   coverage and original evidence in the resulting batch. Pause the
   schedule to stop checks. A failed fetch cannot establish closure.
5. In Applications, each reader controls their own reminders. Use local
   time for the daily check, pause for a day or turn reminders off. Open
   the linked application or Task to act. With the personal follow-up step of `0006`, snooze just one item from application detail.
   Confirm another urgent item still alerts. Resume the item and verify any
   still-current official change appears once. Repeat after withdrawing
   Project access and verify no delivery. Check local morning follow-ups and
   the reduced overdue cadence. Reopen a completed mail request with and
   without a new date and inspect both the original Task and Calendar.
   Test a failed public check alongside scheduled discovery and restore the
   page during backoff. Check the recovery alert and the next search slot.
   Reading the alert leaves work
   open. External delivery still requires the separate Project opt-in.
