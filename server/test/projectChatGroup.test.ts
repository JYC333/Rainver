import { SYSTEM_ACTION_REGISTRY, systemActionInputJsonSchema } from "@rainver/protocol";
import { describe, expect, it, vi } from "vitest";
import { loadProjectChatActionPreviews } from "../src/modules/agents/projectChatActionPreviews.js";
import { CONVERSATION_TOOL_ALLOWANCE, PROJECT_APPLICATIONS_TOOL_ALLOWANCE, ROOM_CONVERSATION_TOOL_ALLOWANCE, conversationToolGrantInput } from "../src/modules/systemActions/scenarioToolAllowance.js";
import type { Queryable } from "../src/modules/routeUtils/common.js";

describe("projectChatActionPreviews", () => {
  describe("loadProjectChatActionPreviews", () => {
    it("deduplicates proposal events and projects failed action events", async () => {
      const query = vi.fn(async (sql: string, params?: unknown[]) => {
        expect(params?.slice(0, 2)).toEqual(["space-1", ["run-1"]]);
        // No owner-only card was shown again under this reply.
        if (sql.includes("FROM proposal_card_placements")) return { rows: [] };
        if (sql.includes("FROM proposals")) {
          return { rows: [{
            id: "proposal-1",
            proposal_type: "source_backfill_start",
            title: "Start history import",
            status: "pending",
            risk_level: "high",
            payload_json: { action_id: "source.backfill.propose_start", project_id: "project-1" },
            action_idempotency_key: "call-1",
            created_by_run_id: "run-1",
          }] };
        }
        return { rows: [
          { run_id: "run-1", status: "succeeded", metadata_json: { action_id: "source.backfill.propose_start", tool_call_id: "call-1", ok: true } },
          { run_id: "run-1", status: "failed", metadata_json: { action_id: "project.source.propose_bind", tool_call_id: "call-2", ok: false, error_code: "system_action_policy_denied" } },
          { run_id: "run-1", status: "failed", metadata_json: { action_id: "research.start_acquisition", tool_call_id: "call-3", ok: false, error_code: "system_action_failed", error_message: "No active Question Thread has id 'memory-classification'. Use one of these ids exactly: t-1 — Why?" } },
          { run_id: "run-1", status: "failed", metadata_json: null },
        ] };
      });

      await expect(loadProjectChatActionPreviews({ query } as unknown as Queryable, "space-1", "run-1")).resolves.toEqual([
        expect.objectContaining({ proposal_id: "proposal-1", status: "proposed", scope: { project_id: "project-1" } }),
        expect.objectContaining({ action_id: "project.source.propose_bind", status: "failed", summary: "system_action_policy_denied" }),
        // The reason, when one was recorded, not just the code.
        expect.objectContaining({ action_id: "research.start_acquisition", status: "failed", summary: expect.stringContaining("Use one of these ids exactly: t-1") }),
      ]);
      expect(query).toHaveBeenCalledTimes(3);
    });

    it("projects a rejected proposal as status 'rejected', not 'failed'", async () => {
      const query = vi.fn(async (sql: string) => {
        if (sql.includes("FROM proposals")) {
          return { rows: [{
            id: "proposal-2",
            proposal_type: "knowledge_create",
            title: "Record conclusion",
            status: "rejected",
            risk_level: "medium",
            payload_json: { action_id: "inquiry.promote_knowledge" },
            action_idempotency_key: "call-3",
            created_by_run_id: "run-2",
          }] };
        }
        return { rows: [] };
      });

      await expect(loadProjectChatActionPreviews({ query } as unknown as Queryable, "space-1", "run-2")).resolves.toEqual([
        expect.objectContaining({ proposal_id: "proposal-2", status: "rejected" }),
      ]);
    });
  });
});

describe("projectChatToolPermissions", () => {
  describe("Project Chat tool permissions",()=>{
    // Project tools belong to the conversation's Project. Personal quotas
    // belong to the private conversation's owner.
    it("gives both Project chats the Project allowance and reserves quotas for a direct chat",()=>{
      const inProject = ["conversation.notes.read", ...ROOM_CONVERSATION_TOOL_ALLOWANCE, "browser.page.use", "browser.page.interact", ...PROJECT_APPLICATIONS_TOOL_ALLOWANCE];
      expect(conversationToolGrantInput({ room_id: "room-1", project_id: "project-1" })).toEqual({
        capabilities_json: inProject,
        scenario_tool_allowance: inProject,
      });
      const inPrivateProject = [
        "conversation.notes.read",
        ...ROOM_CONVERSATION_TOOL_ALLOWANCE,
        "host.subscription_quota.read",
        "browser.page.use",
        "browser.page.interact",
        ...PROJECT_APPLICATIONS_TOOL_ALLOWANCE,
      ];
      expect(conversationToolGrantInput({ project_id: "project-1" })).toEqual({
        capabilities_json: inPrivateProject,
        scenario_tool_allowance: inPrivateProject,
      });
      expect(conversationToolGrantInput({ project_id: "project-1", delegated: true }).scenario_tool_allowance).not.toContain("host.subscription_quota.read");
      expect(ROOM_CONVERSATION_TOOL_ALLOWANCE).toContain("project.source.propose_bind");
      expect(ROOM_CONVERSATION_TOOL_ALLOWANCE).toContain("source.backfill.propose_start");
    });
    it("adds the public original reader only for the PhD companion directly addressed in a Project Room", () => {
      const room = { room_id: "room-1", project_id: "project-1" };
      const ordinary = conversationToolGrantInput(room);
      const companion = conversationToolGrantInput({ ...room, phdCompanion: true });
      expect(companion.capabilities_json).toEqual([...ordinary.capabilities_json, "project.reading.read_public"]);
      expect(companion.scenario_tool_allowance).toEqual(companion.capabilities_json);
      expect(conversationToolGrantInput({ ...room, phdCompanion: true, delegated: true }).capabilities_json).not.toContain("project.reading.read_public");
      expect(conversationToolGrantInput({ project_id: "project-1", phdCompanion: true }).capabilities_json).not.toContain("project.reading.read_public");
    });
    it("gives a chat outside any Project only what talking to someone allows",()=>{
      expect(conversationToolGrantInput({ project_id: null }).scenario_tool_allowance).toEqual([
        ...CONVERSATION_TOOL_ALLOWANCE,
        "host.subscription_quota.read",
      ]);
      expect(conversationToolGrantInput({ room_id: "room-1" }).scenario_tool_allowance).toEqual([...ROOM_CONVERSATION_TOOL_ALLOWANCE, "browser.page.use", "browser.page.interact"]);
    });
    it("adds lazy resource tools only when the triggering message owns resources",()=>{
      const clean = conversationToolGrantInput({ project_id: "project-1" });
      const withResource = conversationToolGrantInput({ project_id: "project-1", has_input_resources: true });
      expect(clean.scenario_tool_allowance).not.toContain("input_resource.read");
      expect(withResource.scenario_tool_allowance).toEqual([
        "conversation.notes.read",
        ...ROOM_CONVERSATION_TOOL_ALLOWANCE,
        "host.subscription_quota.read",
        "browser.page.use",
        "browser.page.interact",
        ...PROJECT_APPLICATIONS_TOOL_ALLOWANCE,
        "input_resource.read",
        "input_resource.search",
      ]);
    });
    it("publishes required model fields for proposal tools, derived from the Zod that validates them",async ()=>{
      const definitionFor=(id:string)=>{
        const found=SYSTEM_ACTION_REGISTRY.find((definition)=>definition.id===id);
        if(!found) throw new Error(`Missing system action definition: ${id}`);
        return found;
      };
      expect(systemActionInputJsonSchema(definitionFor("project.source.propose_bind"))).toMatchObject({required:["source_channel_id"]});
      expect(systemActionInputJsonSchema(definitionFor("source.backfill.propose_start"))).toMatchObject({required:["source_channel_id","source_backfill_plan_id"]});
    });
  });
});
