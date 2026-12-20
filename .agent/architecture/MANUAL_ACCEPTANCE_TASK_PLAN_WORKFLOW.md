# Manual acceptance: Task, Agent Plan, Workflow Automation

Use a real authenticated user in one operational Space and an active Agent.
The shared PostgreSQL test fixture is the only database test infrastructure;
the manual steps below use the product UI and server APIs behind it.

## Task → Agent Plan

1. Open `/spaces/<spaceId>/tasks` and create a source Task using the compact
   natural-language form. Confirm it does not ask for a parent Task ID or raw
   JSON; execution limits use the displayed defaults unless changed later in
   Task Detail advanced settings.
2. Open the Task Detail page. Confirm there is no Plan immediately after Task
   creation. Click **Ask Agent to plan**.
3. In the Task Detail Runs tab, confirm a `planning` Run is queued and linked
   with the `planning` role. Open the Run and confirm its contract contains the
   source Task context and `task.plan.propose` capability.
4. After the Agent completes the planning Run, refresh Task Detail. The Agent
   Plan panel should show the Plan and current Version. A non-low-risk plan
   shows a **Review proposal** link.
5. Open the proposal from Task Detail or `/evolution/inbox`, approve it, then
   return to Plan Detail. The Version should be `approved`, nodes should be
   unlocked, and **Execute** should be available.
6. Execute the Plan. Confirm Plan Detail shows a root Run, Plan Nodes, and
   child node Run links. A node cannot become done solely from an adapter exit;
   it requires a passed evaluation.
7. Use **Reconcile** only as an owner/admin recovery action. Confirm the root
   Run and Plan finish after all node evaluations/checkpoints pass.
8. Click **Ask Agent to revise** on Task Detail. This queues another planning
   Run; it does not expose a raw Plan definition editor or direct Version
   mutation. The resulting Agent proposal creates the next Version.

## Fixed Workflow Automation

1. Open `/spaces/<spaceId>/automations` and choose **New automation** →
   **Workflow**. Use an account with permission to create and fire Workflow
   Automations in that Space.
2. Choose an Agent and a Workflow template. For **Schedule (cron)**, confirm
   that **Resolution** is locked to **Pin version**, select an approved Version,
   and set the cron expression and timezone. **Manual only** also allows
   **Follow approved version**. Provide the input JSON object and save. For a
   schedule, confirm the card displays the saved cron and timezone.
3. Click **Run now**. In the network panel, confirm `POST …/fire` returns `202`
   with a pending fire receipt carrying the `job_id`. The client uses it to poll
   the [private fire result](../modules/automations.md#trigger-model) at
   `GET …/fire-requests/<jobId>`. When `outcome` is `completed`, read
   `result.workflow_execution_id` and `result.root_run_id` from that GET response.
   The UI shows **Run queued** after the launch result arrives.
4. Reload the page and inspect **Workflow executions** on the Automation card.
   Confirm the execution shows the pending count out of the total node count,
   execution status, timestamp, and **root run** link. Open the link and confirm
   it leads to the coordinator Run in the same Space. Compare the count with
   `pending_node_count` and `node_count` in the execution row. Nodes in
   `done`, `failed`, or `cancelled`
   are excluded from the pending count. Use the execution status to distinguish
   success, failure, and cancellation. Check `result.workflow_version_id` in
   the completed fire response to verify the resolved Version.
5. For a Workflow with an approval checkpoint, approve the
   `workflow_execution_checkpoint` Proposal from the normal proposal or
   Evolution Inbox surface. Refresh the Automation card and confirm the
   Workflow Execution advances independently of Agent Plans.
6. As the owner with configuration authority, verify **Pause**, **Resume**,
   then **Archive**. Archiving removes the card from the list.

### Scheduled launch and version pin

1. Use a fresh Automation owned by a signed-in test user in an isolated test
   instance with its Automation scheduler and fire worker running. Use synthetic
   data and a Workflow fixture with no external effects or live provider calls.
   In step 2 above, pin approved Version A and use a daily cron a few minutes
   ahead in `Asia/Tokyo`. For example, `15 9 * * *` is 09:15 Tokyo time
   (00:15 UTC). Before the slot, use the signed-in session to read
   `GET /api/v1/spaces/<spaceId>/automations/<automationId>`. Check
   `config_json.cron`, `config_json.timezone`, and `config_json.workflow_version_id`.
   Verify that `next_run_at` matches the cron and timezone, then record it as the planned slot.
2. Before that slot, complete one **Run now** on the scheduled Automation.
   In the same authorized session, read
   `GET /api/v1/spaces/<spaceId>/automations/<automationId>/workflow-executions`.
   Match `result.workflow_execution_id` from the completed private fire
   response in step 3 above to a row with `trigger_type: manual` and Version A.
   The Automation card's trigger label describes its configuration. Use each
   execution row's trigger for the comparison.
3. To verify that the saved pin holds when **Follow approved version** would
   choose a different version, establish the control before the slot. Version B
   of the same template must be approved before the slot and have the highest
   version number among approved versions scoped to that Space. Keep Version A
   approved. Fire a separate **Manual only** Automation set to
   **Follow approved version**, with the same
   owner, Agent, and Project binding. Verify its execution has
   `trigger_type: manual`, Version B, and `space_approved:<versionId>` for B in
   `resolution_trace_json`. Project, Agent, or Space pins can take precedence
   over the latest Space version. Keep approvals and resolution settings stable
   until the scheduled launch is observed.
4. Leave the schedule active and wait through the recorded slot, allowing for
   the scheduler poll interval and worker delay. Refresh both reads. Confirm
   `next_run_at` advanced and exactly one new row for this observation window
   has `trigger_type: schedule`, `workflow_version_id` equal to Version A, a
   `root_run_id` and a launch status such as `running` or `completed`. For a
   pin, `resolution_trace_json` includes `explicit_override:<versionId>`.
   Compare the row's `created_at` and `started_at` to the recorded slot as
   observed times. The exact due slot is carried internally as `schedule_slot`
   on the queued intent and is absent from the execution response.
   Schedule advancement alone can also occur after failed admission.
5. Record both execution rows when the follow control passed. If the control
   conditions were unverified, record only the timed launch of Version A as
   verified. A run explicitly pinned to B, a B approved after the slot, or a B
   that follow would not select can be shown for comparison only. Pause or
   archive the test schedule after observing the slot.

Existing coverage checks [cron timezone calculation](../../server/test/schedule.test.ts),
[concurrent sweeps and the shared worker on a seeded due slot](../../server/test/automationFireOperationsDb.test.ts),
and [pinned Workflow launch and refusal of scheduled follow](../../server/test/automationsProjectDb.test.ts)
separately. Use the isolated timed run above to verify that they work together.

## Negative checks

- There is no **New plan**, raw Definition, LLM planner, or **Revise** control
  on `/plans` or Plan Detail.
- A normal Task does not create a Plan unless **Ask Agent to plan** is clicked.
- A Workflow Automation fire never creates `plans`, `plan_versions`, or a
  `plan_review` Proposal.
- Plan Nodes do not appear as Task rows and are visible only inside Plan Detail.
- Cross-Space Task, Plan, and Workflow Execution links return the normal
  not-found/access-denied surface.
