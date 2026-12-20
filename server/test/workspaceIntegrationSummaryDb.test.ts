import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { seedAttentionRun } from "./support/agentAttentionSeeds.js";
import { seedServerHost, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import {
  conversationIntegrationSummaries,
  integrationSessionKey,
} from "../src/modules/projectFolders/workspaceIntegrationSummary.js";
import { workspaceContributorsReadableSql } from "../src/modules/projectFolders/workspaceContributors.js";

const db = useTestDatabase(import.meta.url);
const user = randomUUID(), otherUser = randomUUID(), space = randomUUID(), project = randomUUID();
const now = new Date().toISOString();

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users"], { cascade: true });
  await seedSpaceOwnerProject(db.pool, { space, owner: user, project, now });
  await seedSpaceMember(db.pool, { space, user: otherUser, now });
});

async function canonicalReadable(changeId: string): Promise<boolean> {
  const { rows } = await db.pool.query<{ ok: boolean }>(
    `SELECT ${workspaceContributorsReadableSql("c", "$1")} AS ok
     FROM workspace_change_sets c WHERE c.id=$2 AND c.space_id=$3`,
    [user, changeId, space],
  );
  return rows[0]?.ok === true;
}

async function summaryPresent(sessionId: string): Promise<boolean> {
  const summaries = await conversationIntegrationSummaries(db.pool, user, [[space, sessionId]]);
  return summaries.has(integrationSessionKey(space, sessionId));
}

describe("conversation integration summary vs canonical contributor gate", () => {
  it("hides a whole conversation batch from the summary whenever any contributor is unreadable", async () => {
    const roomId = (await db.pool.query<{ id: string }>(
      `SELECT id FROM rooms WHERE space_id=$1 AND is_mainline=true LIMIT 1`,
      [space],
    )).rows[0]!.id;
    const hostId = randomUUID();
    const folderId = randomUUID();
    const locationId = randomUUID();
    await seedServerHost(db.pool, { id: hostId, now });
    await db.pool.query(
      `INSERT INTO project_folders(id,space_id,project_id,name,kind,status,protected,system_managed,created_at,updated_at)
       VALUES($1,$2,$3,'repo','code','active',false,false,$4,$4)`,
      [folderId, space, project, now],
    );
    await db.pool.query(
      `INSERT INTO workspace_locations(id,space_id,project_folder_id,execution_host_id,execution_host_kind,display_path,execution_ready,status,created_at,updated_at)
       VALUES($1,$2,$3,$4,'server','/repo',true,'active',$5,$5)`,
      [locationId, space, folderId, hostId, now],
    );

    const templateRun = await seedAttentionRun(db.pool, { space, owner: user, now });
    await db.pool.query(`UPDATE runs SET project_id=$2 WHERE id=$1`, [templateRun, project]);

    const seedConversationBatch = async (opts: {
      hideBinding?: boolean;
      hideRecorded?: boolean;
      hideAdoptedChild?: boolean;
      readableBinding?: boolean;
    }) => {
      const sessionId = randomUUID();
      const workspaceId = randomUUID();
      const originRunId = randomUUID();
      const changeId = randomUUID();
      await db.pool.query(
        `INSERT INTO sessions(id,space_id,project_id,room_id,title,status,created_at,updated_at)
         VALUES($1,$2,$3,$4,'Summary','active',$5,$5)`,
        [sessionId, space, project, roomId, now],
      );
      await db.pool.query(
        `INSERT INTO runs(id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,
          runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,instructed_by_user_id,
          project_id,session_id,visibility,access_level,execution_kind,created_at,updated_at,ended_at)
         SELECT $1,space_id,agent_id,agent_version_id,run_type,'manual','succeeded',mode,
          runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,owner_user_id,
          $2,$3,'space_shared','full','agent',$4,$4,$4 FROM runs WHERE id=$5`,
        [originRunId, project, sessionId, now, templateRun],
      );
      await db.pool.query(
        `INSERT INTO execution_workspaces(id,space_id,project_id,workspace_location_id,execution_host_id,owner_kind,session_id,generation,state,target_ref,base_commit,head_commit,created_at,updated_at)
         VALUES($1,$2,$3,$4,$5,'conversation',$6,1,'ready','refs/heads/main','aaaa','bbbb',$7,$7)`,
        [workspaceId, space, project, locationId, hostId, sessionId, now],
      );
      await db.pool.query(
        `INSERT INTO workspace_change_sets(id,workspace_id,space_id,generation,sequence,originating_run_id,root_run_id,base_commit,source_commit,state,created_at,updated_at)
         VALUES($1,$2,$3,1,1,$4,$4,'aaaa','bbbb','integrated',$5,$5)`,
        [changeId, workspaceId, space, originRunId, now],
      );
      await db.pool.query(
        `INSERT INTO execution_workspace_runs(space_id,workspace_id,run_id,change_set_id,checkpoint_state,created_at) VALUES($1,$2,$3,$4,'saved',$5)`,
        [space, workspaceId, originRunId, changeId, now],
      );
      await db.pool.query(
        `INSERT INTO task_merges(id,space_id,workspace_id,change_set_id,workspace_location_id,basis,generation,attempt_id,source_commit,base_commit,target_ref,status,requested_by_user_id,task_commit,merged_commit,onto_commit,detail_json,created_at,updated_at,completed_at)
         VALUES($1,$2,$3,$4,$5,'fixture',1,$6,'bbbb','aaaa','refs/heads/main','merged',$7,'bbbb','cccc','aaaa','{}'::jsonb,$8,$8,$8)`,
        [randomUUID(), space, workspaceId, changeId, locationId, randomUUID(), user, now],
      );

      const hiddenRun = async () => {
        const runId = randomUUID();
        await db.pool.query(
          `INSERT INTO runs(id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,
            runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,instructed_by_user_id,
            project_id,session_id,visibility,access_level,execution_kind,created_at,updated_at,ended_at)
           SELECT $1,space_id,agent_id,agent_version_id,run_type,'delegation','succeeded',mode,
            runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,$2,$2,
            $3,$4,'private','full','agent',$5,$5,$5 FROM runs WHERE id=$6`,
          [runId, otherUser, project, sessionId, now, templateRun],
        );
        return runId;
      };

      const readableRun = async () => {
        const runId = randomUUID();
        await db.pool.query(
          `INSERT INTO runs(id,space_id,agent_id,agent_version_id,run_type,trigger_origin,status,mode,
            runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,instructed_by_user_id,
            project_id,session_id,visibility,access_level,execution_kind,created_at,updated_at,ended_at)
           SELECT $1,space_id,agent_id,agent_version_id,run_type,'manual','succeeded',mode,
            runtime_profile_id,runtime_profile_selection_source,runtime_key,runtime_profile_snapshot_json,owner_user_id,owner_user_id,
            $2,$3,'space_shared','full','agent',$4,$4,$4 FROM runs WHERE id=$5`,
          [runId, project, sessionId, now, templateRun],
        );
        return runId;
      };

      if (opts.readableBinding || opts.hideBinding) {
        const contributorId = opts.hideBinding ? await hiddenRun() : await readableRun();
        await db.pool.query(
          `INSERT INTO execution_workspace_runs(space_id,workspace_id,run_id,change_set_id,checkpoint_state,created_at) VALUES($1,$2,$3,$4,'saved',$5)`,
          [space, workspaceId, contributorId, changeId, now],
        );
      }
      if (opts.hideRecorded) {
        const recordedId = await hiddenRun();
        await db.pool.query(
          `UPDATE workspace_change_sets SET verification_json=$2::jsonb WHERE id=$1`,
          [changeId, JSON.stringify({ contributor_run_ids: [recordedId] })],
        );
      }
      if (opts.hideAdoptedChild) {
        const parentMsg = randomUUID();
        await db.pool.query(
          `INSERT INTO messages(id,space_id,session_id,user_id,role,content,metadata_json,path_depth,branch_path,created_at)
           VALUES($1,$2,$3,$4,'user','delegate','{}'::jsonb,1,'/',$5)`,
          [parentMsg, space, sessionId, user, now],
        );
        await db.pool.query(`UPDATE sessions SET head_message_id=$2 WHERE id=$1`, [sessionId, parentMsg]);
        const groupId = randomUUID();
        const agentId = (await db.pool.query<{ agent_id: string }>(`SELECT agent_id FROM runs WHERE id=$1`, [originRunId])).rows[0]!.agent_id;
        await db.pool.query(
          `INSERT INTO agent_run_groups(id,space_id,project_id,room_id,session_id,trigger_message_id,manager_agent_id,manager_user_id,title,goal,status,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,'G','Goal','succeeded',$9,$9)`,
          [groupId, space, project, roomId, sessionId, parentMsg, agentId, user, now],
        );
        const childRunId = await hiddenRun();
        await db.pool.query(
          `UPDATE runs SET run_group_id=$2,parent_run_id=$3,root_run_id=$3 WHERE id=$1`,
          [childRunId, groupId, originRunId],
        );
        const delegationId = randomUUID();
        await db.pool.query(
          `INSERT INTO run_delegations(id,space_id,group_id,parent_run_id,child_run_id,requesting_agent_id,target_agent_id,requested_by_user_id,status,instruction,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,$6,$7,'succeeded','child',$8,$8)`,
          [delegationId, space, groupId, originRunId, childRunId, agentId, otherUser, now],
        );
        const childWorkspaceId = randomUUID();
        const childChangeId = randomUUID();
        await db.pool.query(
          `INSERT INTO execution_workspaces(id,space_id,project_id,workspace_location_id,execution_host_id,owner_kind,delegation_id,parent_workspace_id,generation,state,target_ref,base_commit,head_commit,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,'delegation',$6,$7,1,'ready','refs/heads/main','aaaa','bbbb',$8,$8)`,
          [childWorkspaceId, space, project, locationId, hostId, delegationId, workspaceId, now],
        );
        await db.pool.query(
          `INSERT INTO workspace_change_sets(id,workspace_id,space_id,generation,sequence,originating_run_id,root_run_id,base_commit,source_commit,state,created_at,updated_at)
           VALUES($1,$2,$3,1,1,$4,$5,'aaaa','bbbb','integrated',$6,$6)`,
          [childChangeId, childWorkspaceId, space, childRunId, originRunId, now],
        );
        await db.pool.query(
          `UPDATE workspace_change_sets SET verification_json=$2::jsonb WHERE id=$1`,
          [changeId, JSON.stringify({ adopted_child_change_ids: [childChangeId] })],
        );
      }

      return { sessionId, changeId };
    };

    const cases = [
      { name: "readable origin only", opts: {}, visible: true },
      { name: "readable extra binding", opts: { readableBinding: true }, visible: true },
      { name: "unreadable bound contributor", opts: { hideBinding: true }, visible: false },
      { name: "unreadable recorded contributor", opts: { hideRecorded: true }, visible: false },
      { name: "unreadable adopted child", opts: { hideAdoptedChild: true }, visible: false },
    ] as const;

    const seeded = [];
    for (const entry of cases) {
      seeded.push({ ...entry, ...(await seedConversationBatch(entry.opts)) });
    }

    const batchSessions = seeded.map((entry) => [space, entry.sessionId] as [string, string]);
    const summaries = await conversationIntegrationSummaries(db.pool, user, batchSessions);

    for (const entry of seeded) {
      const canonical = await canonicalReadable(entry.changeId);
      const shown = summaries.has(integrationSessionKey(space, entry.sessionId));
      expect(canonical, `${entry.name} canonical`).toBe(entry.visible);
      expect(shown, `${entry.name} summary`).toBe(entry.visible);
      expect(shown, `${entry.name} agreement`).toBe(canonical);
      expect(await summaryPresent(entry.sessionId)).toBe(canonical);
    }

    expect([...summaries.keys()].sort()).toEqual(
      seeded.filter((entry) => entry.visible).map((entry) => integrationSessionKey(space, entry.sessionId)).sort(),
    );
  });
});
