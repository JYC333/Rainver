import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PERSON_READ_CATALOG, SYSTEM_ACTION_REGISTRY } from "@rainver/protocol";
import { createConfigSnapshot, loadConfig } from "../src/config.js";
import { createServerApp, registerGatewayConventions } from "../src/gateway/appShell.js";
import { SERVER_MODULES } from "../src/gateway/routeRegistry.js";
import { BUILT_IN_PLUGINS } from "../src/modules/plugins/builtInPlugins.js";
import { createPluginHost } from "../src/composition/pluginHost.js";
import { personReads } from "../src/modules/systemActions/personReads.js";
import { conversationToolGrantInput } from "../src/modules/systemActions/scenarioToolAllowance.js";

/**
 * The Web personal Assistant's coverage of the person's own read entries.
 * Every registered GET route and every person-invocable query operation
 * (core and bundled plugin) is listed exactly once in a frozen inventory. A
 * new read entry fails this test until it is either served through
 * `personReads()` (the route and the Assistant share one function) or given an
 * explicit reason here. Regenerate with UPDATE_PERSON_READ_COVERAGE=1 after
 * reviewing the classification.
 */
type Classification =
  | "assistant_read" // served by a personReads() entry: same function, fields and refusals as the route
  | "assistant_account" // summarized by an account selector of personal.account.read, not field-identical
  | "assistant_action" // the Assistant calls this same query as a tool, within the limits of its turn
  | "technical" // not a content read: transport, stream, binary, auth/session protocol, health
  | "side_effect" // the read writes, logs, marks, enqueues, calls out or lazily creates on each call
  | "plugin_consent_gate" // a plugin query an Agent reaches only through its ADR 0030 consent grant
  | "uncovered"; // a person-visible read the Assistant cannot reach yet
interface Row { entry: "GET" | "query"; path: string; classification: Classification; reason: string }

const inventoryPath = new URL("../src/modules/systemActions/personReadCoverage.json", import.meta.url);

const ACCOUNT: Record<string, string> = {
  "/api/v1/me/assistant": "The Assistant's own conversation; account results are re-read for its cards",
  "/api/v1/me/assistant/threads": "Owner-only Web assistant conversation directory",
  "/api/v1/me/assistant/model": "personal.account.read settings: saved model only, not the option list",
  "/api/v1/me/keyboard-shortcuts/voice_record": "personal.account.read settings: voice shortcut binding",
  "/api/v1/reader/preferences/appearance": "personal.account.read reader_appearance: the person's own Reader appearance",
  "/api/v1/me/connectors/wechat": "personal.account.read wechat_connector: the person's own WeChat connection status",
};

const STREAM = "Live stream or long-poll transport, not a single JSON read";
const BINARY = "Returns file bytes, not a JSON read; the content's own read entry decides access";
const PICTURE = "Returns a picture of the file's first page, not a JSON read; the content's own read entry decides access";
const AUTH = "Authentication/session protocol owned by auth, not account content";
const INTERNAL = "Internal service or Host transport authenticated without a person session";
const HEALTH = "Instance health/status/capability probe, not person content";
const TECHNICAL: Record<string, string> = {
  "/health": HEALTH,
  "/api/v1/server/health": HEALTH,
  "/api/v1/status": HEALTH,
  "/api/v1/features": HEALTH,
  "/api/v1/server/features": HEALTH,
  "/api/v1/deployments/status": HEALTH,
  "/api/v1/server/catalog/capabilities": HEALTH,
  // The Knowledge module's availability probe: `{ ok: true }` for a signed-in member, no content.
  "/api/v1/knowledge": HEALTH,
  "/api/v1/knowledge/": HEALTH,
  "/api/v1/sources": HEALTH,
  "/api/v1/sources/": HEALTH,
  "/internal/hosts/ws": INTERNAL,
  "/internal/deployment/drain": INTERNAL,
  // The same-origin model proxy a dispatched Run reaches with its lease token, not a person session.
  "/api/v1/provider-proxy/*": INTERNAL,
  "/api/v1/auth/config": AUTH,
  "/api/v1/auth/capabilities": AUTH,
  "/api/v1/auth/introspect": AUTH,
  "/api/v1/auth/reauth/status": AUTH,
  "/api/v1/auth/google": AUTH,
  "/api/v1/auth/callback/google": AUTH,
  "/api/v1/auth/browser-accounts": AUTH,
  "/api/v1/sources/gmail/oauth/callback": AUTH,
  "/api/v1/me/assistant/latest-reply": "Unread-reply badge poll of the Assistant conversation",
  "/api/v1/me/agent-attention/stream": STREAM,
  "/api/v1/me/project-updates/stream": STREAM,
  "/api/v1/runs/:runId/turn/stream": STREAM,
  "/api/v1/runs/:runId/live-input": STREAM,
  "/api/v1/server/web-release/stream": STREAM,
  "/api/v1/providers/subscriptions/login/stream": STREAM,
  "/api/v1/hosts/:hostId/installations/:runtimeKey/:installation/login/stream": STREAM,
  "/api/v1/hosts/:hostId/ordinary-tools/:toolId/account/session/stream": STREAM,
  "/api/v1/conversation-inputs/media/:mediaId": BINARY,
  "/api/v1/artifacts/:artifactId/export": BINARY,
  "/api/v1/artifacts/:artifactId/content": BINARY,
  "/api/v1/artifacts/:artifactId/cover": PICTURE,
  "/api/v1/files/uploads/:uploadId/content": BINARY,
  "/api/v1/files/uploads/:uploadId": "Progress of the person's own upload in flight, polled by the uploading client",
  "/api/v1/reader/source-items/:itemId/original/:snapshotId/content": BINARY,
  "/api/v1/reader/source-items/:itemId/original/:snapshotId/cover": PICTURE,
  "/api/v1/knowledge/notes/:noteId/attachments/:attachmentId": BINARY,
  "/api/v1/knowledge/object-schema/export": BINARY,
  "/api/v1/sources/goals/:goalId/theme-rounds/:roundId/export": BINARY,
  "/api/v1/spaces/:spaceId/projects/:projectId/reading-compositions/:compositionId/export": BINARY,
  "/api/v1/queries/:opId": "Generic query transport; each operation is classified separately",
  "/api/v1/runs/details": "Several `runs.get` answers in one response for a page of Runs; the Assistant reads each Run as `runs.get`",
};

const TECHNICAL_QUERIES: Record<string, string> = {
  "system.actions.list": "Enabled public operation metadata only: action ID, version, title and kind",
  "file.upload.matches": "Tells the uploading client what is already there before the person places the file",
};

const OWN_FILES = "The Assistant's own tool for the person's own Reading files (files/agents.ts); a Project's files only in a conversation of the Project";
const ASSISTANT_QUERIES: Record<string, string> = { "file.list": OWN_FILES, "file.get": OWN_FILES };

/** Reads with an effect beyond answering; sharing them needs their own release review. */
const WRITE = "Writes state while reading (projection refresh, stale-intent settlement or grant expiry)";
const LAZY = "Lazily creates its row on first read";
const EXTERNAL = "Calls a Host relay or external service on each read";
const SIDE_EFFECT: Record<string, string> = {
  "/api/v1/me": "Refreshes or clears browser session cookies while reading the account",
  "/api/v1/me/spaces": "Validates and refreshes the browser session while reading",
  "/api/v1/projects/:projectId/operations": WRITE,
  "/api/v1/projects/:projectId/operations/:operationId": WRITE,
  "/api/v1/projects/:projectId/inquiry/threads/:threadId/research-operations": WRITE,
  "/api/v1/hosts/:hostId/commands/:commandId": WRITE,
  "/api/v1/system/commands/:commandId": WRITE,
  "/api/v1/personal-memory-grants": WRITE,
  "/api/v1/daily-capture-report/settings": LAZY,
  "/api/v1/spaces/:spaceId/retrieval-settings": LAZY,
  "/api/v1/agents/default-assistant/settings": LAZY,
  "/api/v1/spaces/:spaceId/interest-profile": LAZY,
  "/api/v1/me/agent-attention": LAZY,
  "/api/v1/me/agent-attention/item": LAZY,
  "/api/v1/me/agent-attention/snapshot": LAZY,
  "/api/v1/hosts": LAZY,
  "/api/v1/hosts/:hostId/runtime-provisioning/opencode": LAZY,
  "/api/v1/projects/:projectId/mainline-room": LAZY,
  "/api/v1/projects/:projectId/rooms": LAZY,
  "/api/v1/projects/:projectId/conversations": LAZY,
  "/api/v1/providers/:configId/credentials": LAZY,
  "/api/v1/acp-agents/registry": EXTERNAL,
  "/api/v1/providers/:configId/models": EXTERNAL,
  "/api/v1/hosts/:hostId/ordinary-tools/:toolId/account": EXTERNAL,
  "/api/v1/workspace-locations/:locationId/ambient-sessions/candidates": EXTERNAL,
  "/api/v1/projects/:projectId/folders/:folderId/tree": EXTERNAL,
  "/api/v1/projects/:projectId/folders/:folderId/search": EXTERNAL,
  "/api/v1/projects/:projectId/folders/:folderId/file": EXTERNAL,
  "/api/v1/projects/:projectId/folders/:folderId/git/status": EXTERNAL,
  "/api/v1/projects/:projectId/folders/:folderId/git/diff": EXTERNAL,
  "/api/v1/runs/:runId/file-preview": EXTERNAL,
  "/api/v1/me/information-library/export": "Records a B11 Source item read for each exported shared-Space original",
};

/** Person-only reads deliberately withheld from Agents (not merely not yet shared). */
const PERSON_ONLY = "Information Library copies are never released to an Agent or model (SECURITY_AND_ACCESS_BOUNDARIES §8b)";
const WITHHELD: Record<string, string> = {
  "/api/v1/knowledge/note-types": "Space type and template administration is person-only",
  "/api/v1/knowledge/notes/:noteId/metadata": "Person editor metadata includes owner-only per-Agent settings. Agents use the scoped explicit Note read",
  "/api/v1/knowledge/notes/:noteId/metadata/history": "Person-only revision recovery controls",
  "/api/v1/me/note-views": "Personal saved Note view settings",
  "/api/v1/me/note-views/rows": "Person-only Note browsing and inline editing surface",
  "/api/v1/me/note-tags": "Person-only tag browse and suggestions",
  "/api/v1/me/note-todos": "Person-only Note to-do summary",

  "/api/v1/me/information-library": PERSON_ONLY,
  "/api/v1/me/information-library/entries/:entryId": PERSON_ONLY,
  "/api/v1/me/information-library/backfill": PERSON_ONLY,
  // Merges the person's retained copies into the results, so it is withheld like the library it reads.
  "/api/v1/me/information-library/search": PERSON_ONLY,
  // One person's own recommendation feedback and settings: owner-only, never released to an Agent or model.
  "/api/v1/me/information-center/recommendations/preferences": "The person's own recommendation preferences are never released to an Agent or model (SECURITY_AND_ACCESS_BOUNDARIES §8b)",
  // One person's own alert rules, settings and alerted results: owner-only; their Assistant sees rules and counts only.
  "/api/v1/me/information-center/alerts": "The person's own alert rules and alerted results are never released to an Agent or model; their Assistant's information.alert.manage sees rules, settings and counts only (SECURITY_AND_ACCESS_BOUNDARIES §8b)",
  "/api/v1/reader/search": "Finds quotes of PDFs, which reach a model only through reader.annotation.list",
  "/api/v1/reader/questions/:questionId": "An answer of the reader's panel is kept for the person alone and only until it is read",
  "/api/v1/reader/searchable-texts": "How far the text extraction of one's own PDFs is; the Reader page shows it",
};

function classify(path: string, personRead: string | undefined): Row {
  if (personRead) return { entry: "GET", path, classification: "assistant_read", reason: `person read ${personRead}` };
  if (ACCOUNT[path]) return { entry: "GET", path, classification: "assistant_account", reason: ACCOUNT[path] };
  if (TECHNICAL[path]) return { entry: "GET", path, classification: "technical", reason: TECHNICAL[path] };
  if (SIDE_EFFECT[path]) return { entry: "GET", path, classification: "side_effect", reason: SIDE_EFFECT[path] };
  return { entry: "GET", path, classification: "uncovered", reason: WITHHELD[path] ?? "Person-visible read not yet shared with the Assistant" };
}

function queryRows(): Row[] {
  const core = SYSTEM_ACTION_REGISTRY
    .filter(definition => definition.execution?.kind === "query" && definition.allowed_actor_types.includes("user"))
    .map((definition): Row => TECHNICAL_QUERIES[definition.id] ? {
      entry: "query", path: definition.id, classification: "technical", reason: TECHNICAL_QUERIES[definition.id]!,
    } : ASSISTANT_QUERIES[definition.id] ? {
      entry: "query", path: definition.id, classification: "assistant_action", reason: ASSISTANT_QUERIES[definition.id]!,
    } : ({
      entry: "query", path: definition.id, classification: "uncovered",
      reason: "Person query operation not yet shared with the Assistant",
    }));
  const plugins = BUILT_IN_PLUGINS.flatMap(plugin => plugin.operationManifest?.operations ?? [])
    .filter(operation => operation.kind === "query")
    .map((operation): Row => ({
      entry: "query", path: operation.id, classification: "plugin_consent_gate",
      reason: `${operation.data_class} plugin query; Agents read it only through the owner's plugin grant (ADR 0030)`,
    }));
  return [...core, ...plugins];
}

describe("personal Assistant read coverage", () => {
  it("lists every registered person read entry with its Assistant coverage", async () => {
    const config = loadConfig({});
    const app = createServerApp(config, { logger: false });
    const rows: Row[] = [];
    const served = new Map<string, string>();
    app.addHook("onRoute", route => {
      for (const method of [route.method].flat()) {
        if (method !== "GET") continue;
        const personRead = route.config?.personRead;
        if (personRead) served.set(route.url, personRead);
        rows.push(classify(route.url, personRead));
      }
    });
    registerGatewayConventions(app, config);
    const pluginHost = createPluginHost(BUILT_IN_PLUGINS);
    for (const module of SERVER_MODULES) module.registerRoutes(app, { config, snapshot: createConfigSnapshot(config), pluginHost });
    pluginHost.activate(app, config);
    try {
      await app.ready();
      const actual = [...rows, ...queryRows()]
        .sort((a, b) => `${a.entry}:${a.path}`.localeCompare(`${b.entry}:${b.path}`));
      if (process.env.UPDATE_PERSON_READ_COVERAGE === "1") writeFileSync(inventoryPath, JSON.stringify(actual, null, 2) + "\n");
      expect(actual).toEqual(JSON.parse(readFileSync(inventoryPath, "utf8")));

      // Each catalog read is registered at its route (and aliases) by the shared helper, and nothing else claims one.
      for (const listed of PERSON_READ_CATALOG) {
        const entry = personReads()[listed.id];
        expect(`GET ${entry.url}`).toBe(listed.route);
        for (const url of [entry.url, ...entry.aliases ?? []]) expect(served.get(url), url).toBe(listed.id);
      }
      for (const [url, id] of served) {
        const entry = personReads()[id as keyof ReturnType<typeof personReads>];
        expect([entry?.url, ...entry?.aliases ?? []], url).toContain(url);
      }
      // A classified exception is a real route, so a renamed route cannot keep a stale reason.
      for (const path of [...Object.keys(ACCOUNT), ...Object.keys(TECHNICAL), ...Object.keys(SIDE_EFFECT)]) {
        expect(rows.some(row => row.path === path), path).toBe(true);
      }
      for (const id of [...Object.keys(TECHNICAL_QUERIES), ...Object.keys(ASSISTANT_QUERIES)]) {
        expect(actual.some(row => row.entry === "query" && row.path === id), id).toBe(true);
      }
      const offered: readonly string[] = conversationToolGrantInput({ personalAssistant: true, direct_chat: true }).scenario_tool_allowance;
      for (const id of Object.keys(ASSISTANT_QUERIES)) expect(offered, id).toContain(id);
    } finally {
      await app.close();
    }
  });
});
