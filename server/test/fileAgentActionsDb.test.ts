import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FileReceipt, FileTarget, OperationActor } from "@rainver/protocol";
import { withTransaction } from "../src/db/tx.js";
import { agentFileTurns } from "../src/modules/agents/fileTurns.js";
import { actionPreviewsForViewer, loadProjectChatActionPreviews, sharedActionPreviews } from "../src/modules/agents/projectChatActionPreviews.js";
import { registerProjectDocumentFiles } from "../src/modules/artifacts/documentFiles.js";
import { importableArtifacts } from "../src/modules/artifacts/fileImport.js";
import { FILE_WRITES_PER_TURN } from "../src/modules/files/agents.js";
import { FILE_IMPORT_JOB, runImport } from "../src/modules/files/imports.js";
import { fileUseSites } from "../src/modules/files/useSites.js";
import { policyModule } from "../src/modules/policy/index.js";
import { PgProposalApplyService } from "../src/modules/proposals/applyService.js";
import { proposalsModule } from "../src/modules/proposals/index.js";
import { updateSpaceRetrievalSettings } from "../src/modules/retrieval/settings.js";
import { persistRunContextTaint } from "../src/modules/runs/contextTaint.js";
import { fetchLargePdf } from "../src/modules/sources/linkDownload.js";
import { registerSourceItemFiles } from "../src/modules/sources/originalFiles.js";
import { lockSourceRetrievalRelease } from "../src/modules/sources/retrievalReleaseLocks.js";
import { OperationBusinessError, OperationError } from "../src/modules/systemActions/operations/errors.js";
import { conversationToolGrantInput } from "../src/modules/systemActions/scenarioToolAllowance.js";
import { agentTurns, type Turn } from "./support/agentTurn.js";
import { seedSpaceMember } from "./support/domainSeeds.js";
import { createFileWorld, pdf, READING, type FileWorld } from "./support/fileWorld.js";
import { rollBackAndRelease, startRacing, waitForBlockedBy } from "./support/lockWait.js";
import { claimJobForHandler } from "./support/jobClaim.js";
import { seedSourceConnection } from "./support/sourceConnectionSeed.js";
import { startMockUpstream, type MockUpstream } from "./support/mockUpstream.js";
import { fixtureServerGuard } from "./support/outboundGuard.js";
import { useTestDatabase } from "./support/testDatabase.js";

/** What an Agent may do with files, called as a runtime calls it, over the real owners of Source items and Project documents. */
const database = useTestDatabase(import.meta.filename, { max: 10 });
let world: FileWorld, upstream: MockUpstream;
/** An ordinary member of the Space who may write to the Project, and their own Space with their personal Assistant. */
let person: string, home: string;
let colleague: string, viewer: string;

const rows = async (sql: string, params: unknown[] = []) => (await database.pool.query(sql, params)).rows;
const reading = (visibility: "private" | "space_shared" = "space_shared", project = world.project): FileTarget => ({ kind: "reading", project_id: project, visibility });
const documents = (): FileTarget => ({ kind: "project_document", project_id: world.project });
const places = async (file: FileReceipt) => (await rows("SELECT id FROM file_uses WHERE file_id = $1 AND removed_at IS NULL", [file.file_id])).length;
const count = async (table: "file_ingests" | "proposals" | "file_uses") => (await rows(`SELECT count(*)::int AS n FROM ${table}`))[0].n as number;

async function member(role: string | null, space = world.space): Promise<string> {
  const id = randomUUID();
  await seedSpaceMember(database.pool, { space, user: id });
  if (role) await rows("INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, 'active', now(), now())",
    [randomUUID(), space, world.project, id, role]);
  return id;
}

/** Adds a file as this person does in the app. */
async function addAs(user: string, target: FileTarget, name = "paper.pdf", space = world.space): Promise<FileReceipt> {
  world.as(user, space);
  try { return await world.add(pdf(randomUUID()), { target, name }); } finally { world.as(world.owner); }
}

const turn = agentTurns(() => ({ pool: database.pool, world, home, person, colleague }));
const answer = ({ status, code }: { status: number; code: string | undefined }) => [status, code];
const listMine = (t: Turn) => t.call("file.list", { scope: "mine" });
const listProject = (t: Turn, project = world.project) => t.call("file.list", { scope: { project_id: project } });
const propose = (t: Turn, file: FileReceipt, key?: string, project = world.project) => t.call("file.share.propose", { file_id: file.file_id, project_id: project }, key);
const add = (t: Turn, file: FileReceipt, target: FileTarget, key?: string) => t.call("file.add", { file_id: file.file_id, target }, key);
const importLink = (t: Turn, url: string, target: FileTarget = READING, title?: string, key?: string) => t.call("file.import", { from: { url }, target, ...(title ? { title } : {}) }, key);
const names = (list: { data: any }) => list.data.files.map((file: { title: string }) => file.title).sort();
/** Reads a sensitive plugin, or another person's private material, into the Run's context. */
const taint = (t: Turn, kind: "sensitive" | "foreign") => persistRunContextTaint(database.pool, {
  runId: t.id, spaceId: t.space, instructingUserId: t.user, runVisibility: "private",
  ...(kind === "sensitive"
    ? { items: [], pluginReads: [{ plugin_id: "core:gmail", owner_user_id: t.user, data_class: "sensitive" as const }] }
    : { items: [{ ownerUserId: colleague, visibility: "private" }] }),
});
async function work(upload: string) {
  const [job] = await rows("SELECT id FROM jobs WHERE job_type = $1 AND payload_json->>'ingest_id' = $2 AND status = 'pending'", [FILE_IMPORT_JOB, upload]);
  return runImport(world.config, await claimJobForHandler(database.pool, job.id), new AbortController().signal, lockSourceRetrievalRelease,
    { fetchLink: fetchLargePdf(fixtureServerGuard), artifacts: importableArtifacts });
}
/** A Source item with this address, saved by `owner`. */
async function item(owner: string, address: string, { visibility = "private", space = world.space, project = world.project as string | null } = {}): Promise<string> {
  const id = randomUUID();
  await rows(
    `INSERT INTO source_items (id, space_id, owner_user_id, project_id, visibility, item_type, title, source_uri, canonical_uri, first_seen_at, last_seen_at, content_state, retention_policy, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'external_url', 'Saved page', $6, $6, now(), now(), 'metadata_only', 'summary_only', now(), now())`, [id, space, owner, project, visibility, address]);
  return id;
}
async function output(owner: string, { visibility = "private", project = world.project as string | null } = {}): Promise<string> {
  const id = randomUUID(), path = `${world.space}/${id}.pdf`, file = join(world.config.artifactStorageRoot, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, pdf(id));
  await rows(
    `INSERT INTO artifacts (id, space_id, artifact_type, title, export_formats_json, owner_user_id, project_id, visibility, exportable, storage_path, mime_type, created_at, updated_at)
     VALUES ($1, $2, 'document', 'report.pdf', '[]', $3, $4, $5, true, $6, 'application/pdf', now(), now())`, [id, world.space, owner, project, visibility, path]);
  return id;
}
const importArtifact = (t: Turn, artifact: string, target: FileTarget) => t.call("file.import", { from: { artifact_id: artifact }, target });

/** Decides the card on the Proposal's own route, as its owner does in the conversation. */
async function decide(user: string, proposal: string, decision: "accept" | "reject" = "accept") {
  world.as(user);
  try {
    const response = await world.app.inject({ method: "POST", url: `/api/v1/proposals/${proposal}/${decision}`, headers: { "idempotency-key": randomUUID() }, payload: {} });
    const body = response.json();
    return { status: response.statusCode, body: body.data ?? body };
  } finally { world.as(world.owner); }
}
async function view(user: string, proposal: string) {
  world.as(user);
  try {
    const one = await world.app.inject({ url: `/api/v1/proposals/${proposal}` }), list = await world.app.inject({ url: "/api/v1/proposals" });
    return { one: { status: one.statusCode, body: one.json() }, listed: list.body.includes(proposal), oversight: (await world.app.inject({ url: `/api/v1/proposals/${proposal}?oversight=true` })).statusCode };
  } finally { world.as(world.owner); }
}
const stateOf = async (proposal: string) => (await rows("SELECT status FROM proposals WHERE id = $1", [proposal]))[0].status as string;

beforeAll(() => { registerSourceItemFiles(); registerProjectDocumentFiles(); });
afterAll(() => fileUseSites.__resetForTests());
beforeEach(async () => {
  if (!database.available) return;
  world = await createFileWorld(database, { modules: [proposalsModule, policyModule] });
  person = await member("member");
  colleague = await member("member");
  viewer = await member("viewer");
  home = randomUUID();
  await rows("INSERT INTO spaces (id, name, type, created_by_user_id, created_at, updated_at) VALUES ($1, 'Home', 'personal', $2, now(), now())", [home, person]);
  await rows("INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, 'owner', 'active', now(), now())", [randomUUID(), home, person]);
  for (const space of [home, world.space]) await updateSpaceRetrievalSettings(database.pool, space, { external_egress_enabled: true });
  upstream = await startMockUpstream((_request, response) => {
    const body = pdf("linked");
    response.writeHead(200, { "content-type": "application/pdf", "content-length": body.byteLength, connection: "close" });
    response.end(body);
  });
  world.as(world.owner);
});
afterEach(async () => {
  if (!database.available) return;
  await upstream.close();
  await world.close();
});

describe("the place of a turn", () => {
  it("reaches the person's own Reading only in their personal Assistant, and charges them", async () => {
    await addAs(person, READING, "mine.pdf", home);
    const elsewhere = await addAs(person, READING, "in-the-team-space.pdf"), url = `${upstream.baseUrl}/a.pdf`;
    const t = await turn("assistant", { text: `Put ${url} in my reading` });
    const listed = await listMine(t);
    expect([listed.status, names(listed)]).toEqual([200, ["mine.pdf"]]);
    expect((await t.call("file.get", { file_id: listed.data.files[0].file_id })).data.title).toBe("mine.pdf");
    expect((await t.call("file.get", { file_id: elsewhere.file_id })).status).toBe(404);

    const begun = await importLink(t, url);
    expect(begun.status, begun.body).toBe(200);
    await work(begun.data.upload_id);
    expect(names(await listMine(t))).toHaveLength(2);
    expect(await rows("SELECT DISTINCT charged_user_id FROM file_versions WHERE space_id = $1", [home])).toEqual([{ charged_user_id: person }]);
    // What it named is in the record of what Agents read of this person.
    expect((await rows("SELECT DISTINCT action_id FROM agent_data_read_logs WHERE owner_user_id = $1 AND run_id = $2 ORDER BY 1", [person, t.id])).map((row) => row.action_id))
      .toEqual(["file.get", "file.list"]);

    // A Project's files are for a conversation of the Project.
    expect(answer(await listProject(t))).toEqual([409, "file_conversation"]);
    expect(answer(await importLink(t, url, reading()))).toEqual([409, "file_conversation"]);
  });

  it("reaches a Project's files only in a conversation of that Project", async () => {
    const other = randomUUID();
    await rows("INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at) VALUES ($1, $2, $3, 'Other', 'active', now(), now())", [other, world.space, person]);
    const mine = await addAs(person, READING), here = await addAs(person, reading(), "here.pdf"), there = await addAs(person, reading("private", other), "there.pdf");
    const url = `${upstream.baseUrl}/a.pdf`, before = [await count("file_ingests"), await count("file_uses"), await count("proposals")];
    for (const where of ["private", "room"] as const) {
      const t = await turn(where, { text: `Add ${url}` });
      expect(names(await listProject(t))).toEqual(["here.pdf"]);
      expect(answer(await listMine(t))).toEqual([409, "file_conversation"]);
      expect(answer(await listProject(t, other))).toEqual([409, "file_conversation"]);
      expect(answer(await importLink(t, url))).toEqual([409, "file_conversation"]);
      expect(answer(await importLink(t, url, reading("private", other)))).toEqual([409, "file_conversation"]);
      expect(answer(await add(t, here, reading("private", other)))).toEqual([409, "file_conversation"]);
      for (const file of [mine, there]) {
        expect((await t.call("file.get", { file_id: file.file_id })).status).toBe(404);
        expect((await add(t, file, reading("private"))).status).toBe(404);
      }
    }
    const alone = await turn("private");
    expect((await propose(alone, mine)).status).toBe(404);
    expect((await propose(alone, there)).status).toBe(404);
    expect(answer(await propose(alone, there, undefined, other))).toEqual([409, "file_conversation"]);
    expect([await count("file_ingests"), await count("file_uses"), await count("proposals")]).toEqual(before);
  });

  it("keeps an Agent that is bound to one Project out of every other", async () => {
    await addAs(person, documents());
    const t = await turn("private"), bound = randomUUID();
    await rows("INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at) VALUES ($1, $2, $3, 'Bound', 'active', now(), now())", [bound, world.space, person]);
    await rows("UPDATE agents SET access_project_id = $2 WHERE id = (SELECT agent_id FROM runs WHERE id = $1)", [t.id, bound]);
    expect((await listProject(t)).status).not.toBe(200);
  });

  it("is refused in every turn that is not the person's own direct one", async () => {
    const file = await addAs(person, reading("private")), url = `${upstream.baseUrl}/a.pdf`;
    const before = [await count("file_ingests"), await count("file_uses"), await count("proposals")];
    const all = async (t: Turn, place: "mine" | "project") => [
      await (place === "mine" ? listMine(t) : listProject(t)), await t.call("file.get", { file_id: file.file_id }),
      await importLink(t, url, place === "mine" ? READING : reading("private")), await add(t, file, documents()), await propose(t, file),
    ];
    const changes = [
      "UPDATE runs SET trigger_origin = 'automation' WHERE id = $1",
      "UPDATE runs SET trigger_origin = 'system' WHERE id = $1",
      "UPDATE runs SET instructed_by_agent_id = agent_id WHERE id = $1",
    ];
    for (const [where, place] of [["assistant", "mine"], ["private", "project"]] as const) for (const change of changes) {
      const t = await turn(where, { text: `Add ${url}` });
      await rows(change, [t.id]);
      for (const refused of await all(t, place)) {
        expect([403, 404], refused.body).toContain(refused.status);
        expect(refused.body).not.toContain("paper.pdf");
      }
    }
    // A WeChat reply is no Web turn of the personal Assistant.
    const wechat = await turn("assistant", { text: `Add ${url}` });
    await rows("UPDATE runs SET model_override_json = model_override_json || '{\"wechat_reply\":true}'::jsonb WHERE id = $1", [wechat.id]);
    expect(answer(await listMine(wechat))).toEqual([409, "file_conversation"]);
    expect([await count("file_ingests"), await count("file_uses"), await count("proposals")]).toEqual(before);
  });

  it("offers a delegated Agent none of the actions, and the personal Assistant those of its own Reading", () => {
    const offered = (scope: Parameters<typeof conversationToolGrantInput>[0]) => conversationToolGrantInput(scope).scenario_tool_allowance.filter((id) => id.startsWith("file."));
    const five = ["file.list", "file.get", "file.import", "file.add", "file.share.propose"];
    expect(offered({ project_id: "p", room_id: "r" })).toEqual(five);
    expect(offered({ project_id: "p", direct_chat: true })).toEqual(five);
    expect(offered({ project_id: "p", room_id: "r", delegated: true })).toEqual([]);
    expect(offered({ personalAssistant: true, direct_chat: true })).toEqual(["file.list", "file.get", "file.import"]);
    expect(offered({ direct_chat: true })).toEqual([]);
  });

  it("lets somebody who only reads the Project see its files, and change nothing", async () => {
    const file = await addAs(person, reading(), "shared.pdf"), url = `${upstream.baseUrl}/a.pdf`;
    const own = await addAs(viewer, READING);
    const t = await turn("private", { user: viewer, text: `Add ${url}` });
    expect(names(await listProject(t))).toEqual(["shared.pdf"]);
    const before = await count("file_uses");
    // As for the person in the app, a Project they may not write to is no place that is known.
    for (const refused of [await importLink(t, url, reading("private")), await add(t, file, reading("private")), await propose(t, own)]) {
      expect(refused.status, refused.body).toBe(404);
    }
    expect(answer(await propose(t, file))).toEqual([403, "file_share_not_yours"]);
    expect([await count("file_uses"), await count("proposals")]).toEqual([before, 0]);
    expect(await rows("SELECT id FROM file_ingests WHERE kind = 'link'")).toEqual([]);
  });
});

describe("what a conversation may be told", () => {
  it("names in a shared conversation only what every reader of the Project can open", async () => {
    const shared = await addAs(person, reading(), "for-all.pdf"), secret = await addAs(person, reading("private"), "secret-plan.pdf");
    const room = await turn("room"), alone = await turn("private");
    expect(names(await listProject(alone))).toEqual(["for-all.pdf", "secret-plan.pdf"]);
    const listed = await listProject(room);
    expect(names(listed)).toEqual(["for-all.pdf"]);
    for (const refused of [listed, await t404(room, secret), await add(room, secret, reading("private")), await propose(room, secret)]) expect(refused.body).not.toContain("secret");
    expect((await room.call("file.get", { file_id: shared.file_id })).status).toBe(200);
    // Not even a Room that only this person reads today: its history is shown to whoever joins.
    expect(names(await listProject(await turn("room", { readers: [person] })))).toEqual(["for-all.pdf"]);
    // The same in a Project that nobody else reads yet, where "everybody" can open a private file.
    const own = randomUUID();
    await rows("INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at) VALUES ($1, $2, $3, 'Own', 'active', now(), now())", [own, world.space, person]);
    const early = await addAs(person, reading("private", own), "secret-start.pdf");
    const room2 = await turn("room", { project: own, readers: [person] });
    expect(names(await listProject(room2, own))).toEqual([]);
    expect((await t404(room2, early)).body).not.toContain("secret");
    expect((await add(room2, early, { kind: "project_document", project_id: own })).status).toBe(404);
    expect(names(await listProject(await turn("private", { project: own }), own))).toEqual(["secret-start.pdf"]);
  });
  const t404 = async (t: Turn, file: FileReceipt) => {
    const got = await t.call("file.get", { file_id: file.file_id });
    expect(got.status).toBe(404);
    return got;
  };

  it("names a file by the places everybody can open, not by the person's own private one", async () => {
    const shared = await addAs(person, reading("private"), "shared-name.pdf");
    world.as(person);
    expect((await world.act("file.add", { file_id: shared.file_id, target: reading() })).status).toBe(200);
    await rows("UPDATE source_items SET title = 'My private title' WHERE visibility = 'private' AND id IN (SELECT source_item_id FROM file_uses WHERE file_id = $1)", [shared.file_id]);
    const room = await turn("room"), listed = await listProject(room), got = await room.call("file.get", { file_id: shared.file_id });
    expect(names(listed)).toEqual(["shared-name.pdf"]);
    expect(got.data.uses).toHaveLength(1);
    expect(listed.body + got.body).not.toContain("My private title");
    expect((await (await turn("private")).call("file.get", { file_id: shared.file_id })).data.uses).toHaveLength(2);
  });

  it("answers nothing and changes nothing while the Space keeps its content from models, a replayed receipt included", async () => {
    const url = `${upstream.baseUrl}/a.pdf`, file = await addAs(person, reading("private"), "secret-plan.pdf"), doc = await addAs(person, reading(), "for-all.pdf");
    const t = await turn("private", { text: `Add ${url}` }), keys = { import: randomUUID(), add: randomUUID(), propose: randomUUID() };
    const calls = () => [
      () => importLink(t, url, reading("private"), undefined, keys.import), () => add(t, doc, reading(), keys.add), () => propose(t, file, keys.propose),
    ];
    for (const call of calls()) expect((await call()).status).toBe(200);
    // The same call again is answered from its receipt.
    const [uses, ingests, proposals] = [await count("file_uses"), await count("file_ingests"), await count("proposals")];
    for (const call of calls()) expect((await call()).status).toBe(200);

    await updateSpaceRetrievalSettings(database.pool, world.space, { external_egress_enabled: false });
    for (const call of [...calls(), () => listProject(t), () => t.call("file.get", { file_id: file.file_id }),
      () => importLink(t, url, reading("private")), () => add(t, doc, reading("private")), () => propose(t, file)]) {
      const refused = await call();
      expect(answer(refused), refused.body).toEqual([409, "file_model_withheld"]);
      expect(refused.body).not.toMatch(/secret-plan|for-all|upload_id|proposal_id|open_path/);
    }
    expect([await count("file_uses"), await count("file_ingests"), await count("proposals")]).toEqual([uses, ingests, proposals]);

    // The person's own Space keeps its Reading in the same way.
    await updateSpaceRetrievalSettings(database.pool, home, { external_egress_enabled: false });
    expect(answer(await listMine(await turn("assistant")))).toEqual([409, "file_model_withheld"]);
  });
});

describe("writing for the person", () => {
  it("adds nothing once the conversation has read sensitive or other people's restricted material", async () => {
    const file = await addAs(person, reading("private")), doc = await addAs(person, documents()), url = `${upstream.baseUrl}/a.pdf`;
    const before = [await count("file_ingests"), await count("file_uses")];
    for (const kind of ["sensitive", "foreign"] as const) {
      const t = await turn("private", { text: `Add ${url}` }), assistant = await turn("assistant", { text: `Add ${url}` });
      await taint(t, kind);
      await taint(assistant, kind);
      for (const refused of [await importLink(t, url, reading("private")), await add(t, doc, reading()), await propose(t, file), await importLink(assistant, url),
        // Before anything is said of what the call names.
        await importArtifact(t, randomUUID(), reading("private")), await add(t, { file_id: randomUUID() } as FileReceipt, reading("private"))]) {
        expect(answer(refused), refused.body).toEqual([409, "file_restricted_context"]);
      }
      expect((await listProject(t)).status).toBe(200);
    }
    expect([await count("file_ingests"), await count("file_uses"), await count("proposals")]).toEqual([...before, 0]);
  });

  it("fetches an address only as the person wrote it, and takes a title only from their words", async () => {
    const url = `${upstream.baseUrl}/paper.pdf?v=2`, t = await turn("assistant", { text: `Save ${url} please, call it Tide pools.` });
    for (const composed of [`${upstream.baseUrl}/paper.pdf`, `${upstream.baseUrl}/paper.pdf?v=3`, `${upstream.baseUrl}/leak?of=secrets`, "https://example.org/paper.pdf"]) {
      expect(answer(await importLink(t, composed))).toEqual([422, "file_address_not_given"]);
    }
    expect(answer(await importLink(t, url, READING, "Something the Agent made up"))).toEqual([422, "file_title_not_given"]);
    expect(await count("file_ingests")).toBe(0);
    expect(upstream.requests).toHaveLength(0);
    const begun = await importLink(t, url, READING, "Tide pools");
    expect(begun.status, begun.body).toBe(200);
    expect((await work(begun.data.upload_id)).state).toBe("committed");
    expect(names(await listMine(t))).toEqual(["Tide pools"]);
    // An earlier message's address is not the current one's.
    expect(answer(await importLink(await turn("assistant", { text: "Do it again" }), url))).toEqual([422, "file_address_not_given"]);
  });

  it("fetches the address of a Source item that is read in this place, for those who read the item", async () => {
    const mine = `${upstream.baseUrl}/mine.pdf`, theirs = `${upstream.baseUrl}/theirs.pdf`, shared = `${upstream.baseUrl}/shared.pdf`, own = `${upstream.baseUrl}/own.pdf`;
    await item(person, mine);
    await item(colleague, theirs);
    await item(colleague, shared, { visibility: "space_shared" });
    await item(person, own, { space: home, project: null });
    const alone = await turn("private"), room = await turn("room");
    expect((await importLink(alone, mine, reading("private"))).status).toBe(200);
    expect((await importLink(alone, shared, reading())).status).toBe(200);
    // Everybody in the Project would learn of the address through the file.
    expect(answer(await importLink(alone, mine, reading()))).toEqual([409, "file_share_needs_confirmation"]);
    for (const refused of [await importLink(alone, theirs, reading("private")), await importLink(alone, own, reading("private")),
      await importLink(alone, `${mine}?more=1`, reading("private")), await importLink(room, mine, reading("private")), await importLink(room, theirs, reading("private"))]) {
      expect(answer(refused), refused.body).toEqual([422, "file_address_not_given"]);
    }
    expect((await importLink(room, shared, reading())).status).toBe(200);
    expect((await importLink(await turn("assistant"), own)).status).toBe(200);
    expect(answer(await importLink(await turn("assistant"), mine))).toEqual([422, "file_address_not_given"]);
  });

  it("imports an Artifact of the Project where its readers read it already, and leaves telling more people to the person", async () => {
    const secret = await output(person), known = await output(person, { visibility: "space_shared" }), loose = await output(person, { project: null });
    const t = await turn("private");
    expect(answer(await importArtifact(t, secret, reading()))).toEqual([409, "file_share_needs_confirmation"]);
    expect((await importArtifact(t, loose, reading("private"))).status).toBe(404);
    expect(await count("file_ingests")).toBe(0);
    const begun = await importArtifact(t, known, reading());
    expect(begun.status, begun.body).toBe(200);
    // The Artifact is narrowed before the job places it: what the person could decide themselves, the Agent's import may not.
    await rows("UPDATE artifacts SET visibility = 'private' WHERE id = $1", [known]);
    expect((await work(begun.data.upload_id)).state).toBe("failed");
    expect(await count("file_uses")).toBe(0);
    const own = await importArtifact(t, secret, reading("private"));
    expect((await work(own.data.upload_id)).state).toBe("committed");
  });

  it("adds a file where nobody new sees it, and nothing further", async () => {
    const doc = await addAs(person, reading()), secret = await addAs(person, reading("private"), "secret-plan.pdf"), theirs = await addAs(colleague, reading(), "theirs.pdf");
    const t = await turn("private");
    const covered = await add(t, doc, documents());
    expect(covered.status, covered.body).toBe(200);
    // Somebody else's document too: everybody can open it already.
    expect((await add(t, theirs, reading("private"))).status).toBe(200);
    expect(answer(await add(t, secret, reading()))).toEqual([409, "file_share_needs_confirmation"]);
    expect(await places(secret)).toBe(1);
    // A document of the Project starts as the person's own, so it shows the file to nobody.
    expect((await add(t, secret, documents())).status).toBe(200);
    expect(names(await listProject(await turn("private", { user: viewer })))).not.toContain("secret-plan.pdf");
    // A file that a colleague showed to this person only is not theirs to pass on.
    const lent = await addAs(colleague, reading("private"), "lent.pdf");
    for (const [type, sql] of [["source_item", "SELECT source_item_id AS id FROM file_uses WHERE file_id = $1"],
      ["source_snapshot", "SELECT s.id FROM source_snapshots s JOIN file_uses u ON u.source_item_id = s.source_item_id WHERE u.file_id = $1"],
      ["artifact", "SELECT s.artifact_id AS id FROM source_snapshots s JOIN file_uses u ON u.source_item_id = s.source_item_id WHERE u.file_id = $1"]] as const) {
      const table = { source_item: "source_items", source_snapshot: "source_snapshots", artifact: "artifacts" }[type];
      for (const { id } of await rows(sql, [lent.file_id])) {
        await rows(`UPDATE ${table} SET visibility = 'selected_users' WHERE id = $1`, [id]);
        await rows(`INSERT INTO content_access_grants (id, space_id, resource_type, resource_id, grantee_user_id, granted_by_user_id, access_level, created_at, updated_at)
          VALUES ($1, $2, $3, $4, $5, $6, 'full', now(), now())`, [randomUUID(), world.space, type, id, person, colleague]);
      }
    }
    expect((await t.call("file.get", { file_id: lent.file_id })).status).toBe(200);
    expect(answer(await add(t, lent, reading()))).toEqual([403, "file_share_not_yours"]);
    expect(answer(await propose(t, lent))).toEqual([403, "file_share_not_yours"]);
    expect(await places(lent)).toBe(1);
  });

  it("writes at most five times for a Project in one turn, also when two calls arrive together", async () => {
    const files = [];
    for (let each = 0; each <= FILE_WRITES_PER_TURN; each++) files.push(await addAs(person, documents(), `f${each}.pdf`));
    const secret = await addAs(person, reading("private")), t = await turn("private"), key = randomUUID();
    // A refused call is no write, and neither is the same call again.
    expect((await add(t, secret, reading())).status).toBe(409);
    for (const file of files.slice(0, 3)) expect((await add(t, file, reading("private"), file === files[0] ? key : undefined)).status).toBe(200);
    expect((await add(t, files[0]!, reading("private"), key)).status).toBe(200);
    expect((await propose(t, secret)).status).toBe(200);
    const last = await Promise.all(files.slice(3, 5).map((file) => add(t, file, reading("private"))));
    expect(last.map(answer).sort()).toEqual([[200, undefined], [429, "file_turn_limit"]]);
    expect(answer(await importArtifact(t, await output(person), reading("private")))).toEqual([429, "file_turn_limit"]);
    expect((await listProject(t)).status).toBe(200);
    expect((await add(await turn("private"), files[5]!, reading("private"))).status).toBe(200);
  });
});

describe("what somebody could learn later", () => {
  /** A Project that only the person reads today. Whoever joins it later reads what is shared in it. */
  async function ownProject(): Promise<string> {
    const id = randomUUID();
    await rows("INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at) VALUES ($1, $2, $3, $4, 'active', now(), now())", [id, world.space, person, `Own ${id}`]);
    return id;
  }
  const join = (project: string, user: string) => rows(
    "INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, $4, 'viewer', 'active', now(), now())", [randomUUID(), world.space, project, user]);
  const readsIn = async (user: string, project: string) => {
    world.as(user);
    try { return (await world.ask("file.list", { scope: { project_id: project } })).data.files.map((file: { title: string }) => file.title); } finally { world.as(world.owner); }
  };

  it("imports no private Artifact into what is shared, also while nobody else reads the Project", async () => {
    const own = await ownProject(), secret = await output(person, { project: own }), open = await output(person, { project: own, visibility: "space_shared" });
    const t = await turn("private", { project: own });
    expect(answer(await importArtifact(t, secret, reading("space_shared", own)))).toEqual([409, "file_share_needs_confirmation"]);
    expect(await count("file_ingests")).toBe(0);
    // One that is narrowed before the job places it is judged again, by the same rule.
    const begun = await importArtifact(t, open, reading("space_shared", own));
    expect(begun.status, begun.body).toBe(200);
    await rows("UPDATE artifacts SET visibility = 'private' WHERE id = $1", [open]);
    expect((await work(begun.data.upload_id)).state).toBe("failed");
    await join(own, colleague);
    expect(await readsIn(colleague, own)).toEqual([]);
  });

  it("knows no private Artifact in a shared conversation, whatever its state", async () => {
    const secret = await output(person), locked = await output(person), empty = await output(person), known = await output(person, { visibility: "space_shared" });
    await rows("UPDATE artifacts SET exportable = false WHERE id = $1", [locked]);
    await rows("UPDATE artifacts SET storage_path = NULL WHERE id = $1", [empty]);
    const file = await addAs(person, documents()), own = await ownProject(), lone = await output(person, { project: own });
    const room = await turn("room"), solo = await turn("room", { project: own, readers: [person] });
    const unknown = await importArtifact(room, randomUUID(), reading("private"));
    expect(unknown.status).toBe(404);
    for (const artifact of [secret, locked, empty, file.use.id]) for (const target of [reading("private"), reading(), documents()]) {
      const refused = await importArtifact(room, artifact, target);
      expect([refused.status, refused.code], refused.body).toEqual([404, unknown.code]);
    }
    expect((await importArtifact(solo, lone, reading("private", own))).status).toBe(404);
    expect(await rows("SELECT id FROM file_ingests WHERE kind = 'run_output'")).toEqual([]);
    // What everybody can open is known. Narrowed before its job runs, it is known no longer.
    const begun = await importArtifact(room, known, reading("private"));
    expect(begun.status, begun.body).toBe(200);
    await rows("UPDATE artifacts SET visibility = 'private' WHERE id = $1", [known]);
    expect((await work(begun.data.upload_id)).state).toBe("failed");
  });

  it("takes the address of a private item neither in a shared conversation nor into what is shared", async () => {
    const own = await ownProject(), secret = `${upstream.baseUrl}/secret.pdf?token=1`, linked = `${upstream.baseUrl}/linked.pdf?token=2`, open = `${upstream.baseUrl}/open.pdf`;
    await item(person, secret, { project: own });
    await item(person, open, { project: own, visibility: "space_shared" });
    // Shared with the Space, but in this Project only by the person's own private link.
    const elsewhere = await item(person, linked, { project: null, visibility: "space_shared" });
    await rows("INSERT INTO source_item_private_project_links (id, space_id, project_id, source_item_id, user_id, created_at) VALUES ($1, $2, $3, $4, $5, now())", [randomUUID(), world.space, own, elsewhere, person]);
    const room = await turn("room", { project: own, readers: [person] }), alone = await turn("private", { project: own });
    for (const address of [secret, linked]) {
      for (const target of [reading("private", own), reading("space_shared", own)]) expect(answer(await importLink(room, address, target))).toEqual([422, "file_address_not_given"]);
      expect(answer(await importLink(alone, address, reading("space_shared", own)))).toEqual([409, "file_share_needs_confirmation"]);
    }
    expect(await count("file_ingests")).toBe(0);
    expect((await importLink(alone, secret, reading("private", own))).status).toBe(200);
    expect((await importLink(room, open, reading("space_shared", own))).status).toBe(200);
  });

  it("does not tell the address a file came from to whom the file is shared with", async () => {
    const url = `${upstream.baseUrl}/paper.pdf?token=private`, t = await turn("private", { text: `Fetch ${url}` });
    const begun = await importLink(t, url, reading("private"));
    expect((await work(begun.data.upload_id)).state).toBe("committed");
    const [file] = (await listProject(t)).data.files as (FileReceipt & { origin: { url: string } })[];
    expect(file!.origin.url).toBe(url);
    const proposal = (await propose(t, file!)).data.proposal_id as string;
    expect((await decide(person, proposal)).status).toBe(200);
    const room = await turn("room"), listed = await listProject(room);
    expect(listed.data.files).toHaveLength(1);
    const got = await room.call("file.get", { file_id: listed.data.files[0].file_id });
    expect(got.status).toBe(200);
    expect(listed.body + got.body).not.toContain("token=private");
    // Nor in the app, to a colleague. The person still finds it at their own file, which a later version of theirs stays with.
    world.as(colleague);
    const theirs = (await world.ask("file.list", { scope: { project_id: world.project } })).data;
    expect([theirs.files.length, JSON.stringify(theirs).includes("token=private")]).toEqual([1, false]);
    world.as(person);
    expect((await world.ask("file.get", { file_id: file!.file_id })).data.origin.url).toBe(url);
    world.as(world.owner);
  });

  it("gives a place in a list that tells nothing, and takes it back only for the same list", async () => {
    const secret = await addAs(person, reading("private"), "secret-plan.pdf"), own = await ownProject();
    // More files than one page looks at, all newer than the secret one, none of which the Room may name.
    await rows(
      `WITH made AS (INSERT INTO files (id, space_id, holder_user_id, project_id, created_by_user_id, created_at, updated_at)
         SELECT gen_random_uuid()::text, space_id, NULL, project_id, created_by_user_id, created_at - n * interval '1 minute', now() FROM files, generate_series(1, 1000) n WHERE id = $1 RETURNING id, created_at)
       INSERT INTO file_versions (id, space_id, file_id, ordinal, blob_id, file_name, charged_user_id, origin_kind, created_by_user_id, created_at)
         SELECT gen_random_uuid()::text, v.space_id, made.id, 1, v.blob_id, 'filler.pdf', v.charged_user_id, v.origin_kind, v.created_by_user_id, made.created_at FROM made, file_versions v WHERE v.file_id = $1`, [secret.file_id]);
    const room = await turn("room"), listed = await listProject(room), cursor = listed.data.next_cursor as string;
    expect([listed.data.files, typeof cursor]).toEqual([[], "string"]);
    const told = `${cursor}\n${Buffer.from(cursor, "base64url").toString("latin1")}`;
    for (const { id } of await rows("SELECT id FROM files WHERE project_id = $1", [world.project])) expect(told).not.toContain(id);
    expect(told).not.toMatch(/\d{4}-\d\d-\d\d/);
    // The same place twice does not look the same, and says nothing by its length.
    expect((await listProject(room)).data.next_cursor).not.toBe(cursor);
    const go = (t: Turn, project: string, at = cursor) => t.call("file.list", { scope: { project_id: project }, cursor: at });
    expect((await go(room, world.project)).status).toBe(200);
    const flipped = Buffer.from(cursor, "base64url");
    flipped[flipped.length - 1]! ^= 1;
    const narrower = await room.call("file.list", { scope: { project_id: world.project }, q: "plan", cursor });
    for (const refused of [await go(room, world.project, flipped.toString("base64url")), await go(await turn("private", { project: own }), own), await go(await turn("private", { user: colleague }), world.project),
      // Nor in the person's own conversation, for another search, or in another spelling.
      await go(await turn("private"), world.project), narrower, await go(room, world.project, `${cursor.slice(0, 20)}!${cursor.slice(20)}`)]) {
      expect(answer(refused), refused.body).toEqual([422, "file_list_cursor"]);
    }
  });

  it("shows a receipt again after the turn has made its last write", async () => {
    const url = `${upstream.baseUrl}/a.pdf`, secret = await addAs(person, reading("private")), open = await addAs(person, reading()), undone = randomUUID(), docs: FileReceipt[] = [];
    for (let each = 0; each < FILE_WRITES_PER_TURN - 2; each++) docs.push(await addAs(person, documents(), `d${each}.pdf`));
    const t = await turn("private", { text: `Add ${url}` }), keys = [randomUUID(), randomUUID(), randomUUID()] as const;
    const calls = [() => importLink(t, url, reading("private"), undefined, keys[0]), () => propose(t, secret, keys[1]), () => add(t, docs[0]!, reading("private"), keys[2])];
    const first = [];
    for (const call of calls) first.push(await call());
    expect(answer(await propose(t, open, undone))).toEqual([409, "file_share_not_needed"]);
    for (const doc of docs.slice(1)) expect((await add(t, doc, reading("private"))).status).toBe(200);
    expect(answer(await add(t, secret, documents()))).toEqual([429, "file_turn_limit"]);
    // So is the refusal of an earlier call: it is what happened then.
    expect(answer(await propose(t, open, undone))).toEqual([409, "file_share_not_needed"]);
    const before = [await count("file_ingests"), await count("proposals"), await count("file_uses")];
    for (const [index, call] of calls.entries()) {
      const again = await call();
      expect(again.status, again.body).toBe(200);
      expect(again.data).toMatchObject(first[index]!.data);
    }
    expect([await count("file_ingests"), await count("proposals"), await count("file_uses")]).toEqual(before);
  });

  /** Lets the person read what a connection of theirs delivers; nobody who joins a Project gets it with that. */
  const connection = () => seedSourceConnection(database.pool, { spaceId: world.space, ownerUserId: person });

  it("takes for shared only what nothing but the Project keeps from anybody: not what is shared in summary, nor what a connection delivered", async () => {
    const own = await ownProject(), feed = await connection(), shared = reading("space_shared", own);
    const room = await turn("room", { project: own, readers: [person] }), alone = await turn("private", { project: own });
    const gate: Record<string, (item: string) => Promise<unknown>> = {
      item_summary: (id) => rows("UPDATE source_items SET access_level = 'summary' WHERE id = $1", [id]),
      capture_summary: (id) => rows("UPDATE source_snapshots SET access_level = 'summary' WHERE source_item_id = $1", [id]),
      original_summary: (id) => rows("UPDATE artifacts SET access_level = 'summary' WHERE id IN (SELECT artifact_id FROM source_snapshots WHERE source_item_id = $1)", [id]),
      item_connection: (id) => rows("UPDATE source_items SET connection_id = $2 WHERE id = $1", [id, feed]),
      original_folder: async (id) => rows("UPDATE artifacts SET project_folder_id = $2 WHERE id IN (SELECT artifact_id FROM source_snapshots WHERE source_item_id = $1)", [id, await folderOf(await ownProject())]),
      // A copy of its own original opens it for nobody. The person still reads it at an item of theirs alone, and nobody else reads the Project yet.
      self_reference: async (id) => {
        const [{ artifact_id: original }] = await rows("SELECT artifact_id FROM source_snapshots WHERE source_item_id = $1", [id]), theirs = await item(person, `https://example.org/${id}`, { project: null });
        await rows(`INSERT INTO source_snapshots SELECT (jsonb_populate_record(capture, jsonb_build_object('id', gen_random_uuid(), 'source_item_id', $2::text, 'visibility', 'private', 'project_id', null, 'owner_user_id', $3::text))).* FROM source_snapshots capture WHERE source_item_id = $1`, [id, theirs, person]);
        await rows("UPDATE source_items SET source_object_type = 'artifact', source_object_id = $2 WHERE id = $1", [id, original]);
      },
      capture_connection: (id) => rows("UPDATE source_snapshots SET connection_id = $2 WHERE source_item_id = $1", [id, feed]),
    };
    for (const [name, narrow] of Object.entries(gate)) {
      const file = await addAs(person, shared, `${name}.pdf`);
      expect((await room.call("file.get", { file_id: file.file_id })).status, name).toBe(200);
      await narrow(file.use.id);
      // The person reads it still, so only the rule for later joiners tells the answers apart.
      expect((await alone.call("file.get", { file_id: file.file_id })).status, name).toBe(200);
      expect((await room.call("file.get", { file_id: file.file_id })).status, name).toBe(404);
      expect(names(await listProject(room, own)), name).toEqual([]);
      expect(answer(await add(alone, file, shared)), name).toEqual([409, "file_share_needs_confirmation"]);
      expect((await propose(await turn("private", { project: own }), file, undefined, own)).status, name).toBe(200);
    }
    // The person's own addition is their decision: it makes a place that is shared for good beside the narrower one.
    const next = await ownProject(), there = reading("space_shared", next), file = await addAs(person, there, "own.pdf");
    await gate.item_summary!(file.use.id);
    world.as(person);
    const added = await world.act("file.add", { file_id: file.file_id, target: there });
    world.as(world.owner);
    expect([added.status, added.data.use.id === file.use.id]).toEqual([200, false]);
    await join(next, colleague);
    expect(await readsIn(colleague, next)).toEqual(["own.pdf"]);
  });

  /** A folder of the Project. */
  async function folderOf(project: string): Promise<string> {
    const id = randomUUID();
    await rows("INSERT INTO project_folders (id, space_id, project_id, name, kind, status, protected, system_managed, created_at, updated_at) VALUES ($1, $2, $3, 'Folder', 'code', 'active', false, false, now(), now())", [id, world.space, project]);
    return id;
  }

  it("holds a document of the Project to every gate of an Artifact, and to the Project of its folder", async () => {
    const own = await ownProject(), elsewhere = await ownProject(), target: FileTarget = { kind: "project_document", project_id: own };
    const room = await turn("room", { project: own, readers: [person] }), alone = await turn("private", { project: own });
    const metadata = (id: string, value: object) => rows("UPDATE artifacts SET metadata_json = $2 WHERE id = $1", [id, JSON.stringify(value)]);
    const gates: Record<string, (document: string) => Promise<unknown>> = {
      folder: async (id) => rows("UPDATE artifacts SET project_folder_id = $2 WHERE id = $1", [id, await folderOf(elsewhere)]),
      room: (id) => rows("UPDATE artifacts SET run_id = $2 WHERE id = $1", [id, room.id]),
      history: (id) => metadata(id, { reading_history_refs: [] }),
      analysis: (id) => metadata(id, { reading_role: "analysis" }),
      lineage: async (id) => rows("UPDATE source_items SET summary_artifact_id = $2 WHERE id = $1", [await item(person, `https://example.org/${id}`, { project: own }), id]),
    };
    const files: Record<string, FileReceipt> = {};
    for (const name of Object.keys(gates)) files[name] = await addAs(person, target, `${name}.pdf`);
    await rows("UPDATE artifacts SET visibility = 'space_shared' WHERE project_id = $1", [own]);
    // A folder of the same Project changes nothing.
    await rows("UPDATE artifacts SET project_folder_id = $2 WHERE project_id = $1", [own, await folderOf(own)]);
    expect(names(await listProject(room, own))).toEqual(Object.keys(gates).map((name) => `${name}.pdf`).sort());
    for (const [name, close] of Object.entries(gates)) {
      const file = files[name]!;
      await close(file.use.id);
      expect((await alone.call("file.get", { file_id: file.file_id })).status, name).toBe(200);
      expect((await room.call("file.get", { file_id: file.file_id })).status, name).toBe(404);
      expect(answer(await add(alone, file, reading("space_shared", own))), name).toEqual([409, "file_share_needs_confirmation"]);
      expect((await propose(await turn("private", { project: own }), file, undefined, own)).status, name).toBe(200);
    }
    expect(names(await listProject(room, own))).toEqual([]);
  });

  it("holds the original of an item to every further gate of an Artifact, but not to being an original", async () => {
    const own = await ownProject(), room = await turn("room", { project: own, readers: [person] }), alone = await turn("private", { project: own });
    const metadata = (id: string, value: object) => rows("UPDATE artifacts SET metadata_json = $2 WHERE id = $1", [id, JSON.stringify(value)]);
    const named = async (column: "summary_artifact_id" | "extracted_artifact_id", id: string) =>
      rows(`UPDATE source_items SET ${column} = $2 WHERE id = $1`, [await item(person, `https://example.org/${id}`, { project: own }), id]);
    const gates: Record<string, (original: string) => Promise<unknown>> = {
      room: (id) => rows("UPDATE artifacts SET run_id = $2 WHERE id = $1", [id, room.id]),
      analysis: (id) => metadata(id, { reading_role: "analysis" }),
      history: (id) => metadata(id, { reading_history_refs: [] }),
      lineage: (id) => named("summary_artifact_id", id),
      text: (id) => named("extracted_artifact_id", id),
    };
    for (const [name, close] of Object.entries(gates)) {
      const file = await addAs(person, reading("space_shared", own), `${name}.pdf`);
      expect((await room.call("file.get", { file_id: file.file_id })).status, name).toBe(200);
      await close((await rows("SELECT raw_artifact_id FROM source_items WHERE id = $1", [file.use.id]))[0].raw_artifact_id);
      expect((await alone.call("file.get", { file_id: file.file_id })).status, name).toBe(200);
      expect((await room.call("file.get", { file_id: file.file_id })).status, name).toBe(404);
      expect(names(await listProject(room, own)), name).toEqual([]);
    }
  });

  it("tells a shared conversation of no Artifact that is the text of a Source", async () => {
    const own = await ownProject(), shared = reading("space_shared", own), room = await turn("room", { project: own, readers: [person] });
    const text = async (address: string) => ({ source: await item(person, address, { project: own, visibility: "space_shared" }), artifact: await output(person, { project: own, visibility: "space_shared" }) });
    const typed = await text("https://example.org/typed"), extracted = await text("https://example.org/extracted"), captured = await text("https://example.org/captured"), raw = await text("https://example.org/raw");
    await rows("UPDATE source_items SET raw_artifact_id = $2 WHERE id = $1", [raw.source, raw.artifact]);
    await rows("UPDATE artifacts SET artifact_type = 'source_reader_document' WHERE id = $1", [typed.artifact]);
    for (const { source, artifact } of [typed, extracted]) await rows("UPDATE source_items SET extracted_artifact_id = $2 WHERE id = $1", [source, artifact]);
    await rows(`INSERT INTO source_snapshots (id, space_id, project_id, source_item_id, snapshot_type, artifact_id, content_hash, capture_method, trust_level, metadata_json, captured_at, created_at, updated_at, owner_user_id, visibility, access_level)
      VALUES ($1, $2, $3, $4, 'extracted', $5, 'x', 'manual', 'normal', '{}', now(), now(), now(), $6, 'space_shared', 'full')`, [randomUUID(), world.space, own, captured.source, captured.artifact, person]);
    // None has a stored file, which is nothing to tell either.
    await rows("UPDATE artifacts SET storage_path = NULL WHERE id = ANY($1)", [[typed.artifact, extracted.artifact, captured.artifact, raw.artifact]]);
    for (const [name, { artifact }] of Object.entries({ typed, extracted, captured, raw })) expect((await importArtifact(room, artifact, shared)).status, name).toBe(404);
  });

  it("holds an Artifact and an address to the same rule", async () => {
    const own = await ownProject(), feed = await connection(), shared = reading("space_shared", own);
    const room = await turn("room", { project: own, readers: [person] }), alone = await turn("private", { project: own });
    const summary = await output(person, { project: own, visibility: "space_shared" }), restated = await output(person, { project: own, visibility: "space_shared" });
    const spoken = await output(person, { project: own, visibility: "space_shared" });
    await rows("UPDATE artifacts SET access_level = 'summary' WHERE id = $1", [summary]);
    await rows("UPDATE artifacts SET run_id = $2 WHERE id = $1", [spoken, room.id]);
    const source = await item(person, "https://example.org/restated", { project: own });
    await rows("UPDATE source_items SET summary_artifact_id = $2 WHERE id = $1", [source, restated]);
    for (const [name, artifact] of Object.entries({ summary, restated, spoken })) {
      expect((await importArtifact(room, artifact, shared)).status, name).toBe(404);
      expect(answer(await importArtifact(alone, artifact, shared)), name).toEqual([409, "file_share_needs_confirmation"]);
    }
    const level = `${upstream.baseUrl}/level.pdf`, delivered = `${upstream.baseUrl}/delivered.pdf`, elsewhere = `${upstream.baseUrl}/elsewhere.pdf`;
    await rows("UPDATE source_items SET access_level = 'summary' WHERE id = $1", [await item(person, level, { project: own, visibility: "space_shared" })]);
    await rows("UPDATE source_items SET connection_id = $2 WHERE id = $1", [await item(person, delivered, { project: own, visibility: "space_shared" }), feed]);
    const other = await ownProject(), moved = await item(person, elsewhere, { project: other, visibility: "space_shared" });
    await rows(`INSERT INTO project_corpus_items (id, space_id, project_id, source_item_id, status, created_at, updated_at) VALUES ($1, $2, $3, $4, 'active', now(), now())`, [randomUUID(), world.space, own, moved]);
    for (const address of [level, delivered, elsewhere]) {
      expect(answer(await importLink(room, address, shared)), address).toEqual([422, "file_address_not_given"]);
      expect(answer(await importLink(alone, address, shared)), address).toEqual([409, "file_share_needs_confirmation"]);
    }
    expect(await count("file_ingests")).toBe(0);
  });

  it("asks the person before a private file becomes one that people who join can read, and the card then shares it", async () => {
    const own = await ownProject(), secret = await addAs(person, reading("private", own), "secret-start.pdf"), t = await turn("private", { project: own });
    expect(answer(await add(t, secret, reading("space_shared", own)))).toEqual([409, "file_share_needs_confirmation"]);
    expect(await places(secret)).toBe(1);
    const drafted = await propose(t, secret, undefined, own);
    expect(drafted.status, drafted.body).toBe(200);
    expect((await decide(person, drafted.data.proposal_id)).status).toBe(200);
    await join(own, colleague);
    expect(await readsIn(colleague, own)).toEqual(["secret-start.pdf"]);
    // Shared now, so an addition shows it to nobody new and there is nothing left to ask.
    expect((await add(t, secret, reading("space_shared", own))).status).toBe(200);
    expect(answer(await propose(t, secret, undefined, own))).toEqual([409, "file_share_not_needed"]);
  });

  it("says what the conversation has read, also when that came while the write waited, and keeps no such answer", async () => {
    const url = `${upstream.baseUrl}/a.pdf`, secret = await addAs(person, reading("private")), full = await turn("private", { text: `Add ${url}` }), fresh = await turn("private", { text: `Add ${url}` });
    for (let each = 0; each < FILE_WRITES_PER_TURN; each++) expect((await add(full, await addAs(person, documents(), `d${each}.pdf`), reading("private"))).status).toBe(200);
    /** The Run reads restricted material after the call was let in and before it writes. */
    const meanwhile = async (t: Turn, call: () => ReturnType<Turn["call"]>) => {
      const holder = await database.pool.connect();
      try {
        await holder.query("BEGIN");
        const { rows: [{ pid }] } = await holder.query("SELECT pg_backend_pid() AS pid");
        await holder.query("SELECT 1 FROM space_memberships WHERE space_id = $1 AND user_id = $2 FOR UPDATE", [world.space, person]);
        const racing = startRacing(call());
        await waitForBlockedBy(database.pool, pid, { settled: racing.settled });
        expect(racing.settled()).toBe(false);
        await taint(t, "sensitive");
        await holder.query("COMMIT");
        return await racing.outcome;
      } finally { await rollBackAndRelease(holder); await rows("UPDATE runs SET context_taint_json = NULL WHERE id = $1", [t.id]); }
    };
    const calls = (t: Turn, keys: string[]) => [() => importLink(t, url, reading("private"), undefined, keys[0]), () => propose(t, secret, keys[1])];
    for (const call of calls(full, [randomUUID(), randomUUID()])) expect(answer(await meanwhile(full, call))).toEqual([409, "file_restricted_context"]);
    for (const call of calls(fresh, [randomUUID(), randomUUID()])) {
      expect(answer(await meanwhile(fresh, call))).toEqual([409, "file_restricted_context"]);
      expect((await call()).status).toBe(200);
    }
  });

  it("commits no write once the Space's setting is being changed", async () => {
    const url = `${upstream.baseUrl}/a.pdf`, doc = await addAs(person, documents()), secret = await addAs(person, reading("private"));
    const t = await turn("private", { text: `Add ${url}` }), keys = [randomUUID(), randomUUID(), randomUUID()];
    const calls = [() => importLink(t, url, reading("private"), undefined, keys[0]), () => add(t, doc, reading("private"), keys[1]), () => propose(t, secret, keys[2])];
    const before = [await count("file_ingests"), await count("proposals"), await count("file_uses")];
    const admin = await database.pool.connect();
    try {
      // The setting's own writer, which holds its lock and has not committed yet: every check of the call still reads "on".
      await admin.query("BEGIN");
      await updateSpaceRetrievalSettings(admin, world.space, { external_egress_enabled: false });
      for (const call of calls) {
        const held = await call();
        expect(held.status, held.body).toBe(503);
      }
      expect([await count("file_ingests"), await count("proposals"), await count("file_uses")]).toEqual(before);
      await admin.query("COMMIT");
    } finally { admin.release(); }
    for (const call of calls) expect(answer(await call())).toEqual([409, "file_model_withheld"]);
    // Nothing was kept under the keys: the same calls go through once the setting is on again.
    await updateSpaceRetrievalSettings(database.pool, world.space, { external_egress_enabled: true });
    for (const call of calls) expect((await call()).status).toBe(200);
  });
});

describe("the last step of a write", () => {
  it("refuses without keeping the refusal, and does not tell somebody who left the Space that it has a setting", async () => {
    const t = await turn("private"), actor = {
      principal: { kind: "agent" }, run_id: t.id, space_id: t.space, on_behalf_of_user_id: person,
    } as unknown as OperationActor;
    const confirm = () => withTransaction(database.pool, (tx) => agentFileTurns.confirm(tx, actor)).then(() => null, (error: unknown) => error);
    expect(await confirm()).toBeNull();
    await updateSpaceRetrievalSettings(database.pool, world.space, { external_egress_enabled: false });
    const withheld = await confirm() as OperationError;
    expect([withheld.httpStatus, withheld.body("r").error.metadata]).toEqual([409, { code: "file_model_withheld" }]);
    // The executor keeps an `OperationBusinessError` under the idempotency key, and nothing else.
    expect(withheld).toBeInstanceOf(OperationError);
    expect(withheld).not.toBeInstanceOf(OperationBusinessError);
    await rows("UPDATE space_memberships SET status = 'removed' WHERE space_id = $1 AND user_id = $2", [world.space, person]);
    expect((await confirm() as OperationError).httpStatus).toBe(404);
  });
});

describe("asking the person to share", () => {
  /** A file that only the person reads in the Project, and the card an Agent drafted for it. */
  async function drafted() {
    const file = await addAs(person, reading("private"), "secret-plan.pdf"), t = await turn("private", { text: "Share the plan with the team" });
    const answered = await propose(t, file);
    expect(answered.status, answered.body).toBe(200);
    return { file, t, proposal: answered.data.proposal_id as string };
  }
  const opens = async (user: string, file: FileReceipt) => { world.as(user); try { return (await world.ask("file.get", { file_id: file.file_id })).status; } finally { world.as(world.owner); } };

  it("drafts a private card for the person alone, with nothing shared yet", async () => {
    const { file, t, proposal } = await drafted();
    const [row] = await rows("SELECT owner_user_id, visibility, status, project_id, created_by_agent_id, created_by_run_id, payload_json, title, summary FROM proposals WHERE id = $1", [proposal]);
    expect(row).toMatchObject({
      owner_user_id: person, visibility: "private", status: "pending", project_id: null, created_by_run_id: t.id,
      payload_json: { file_id: file.file_id, version_id: file.version_id, project_id: world.project, title: "secret-plan.pdf", file_name: "secret-plan.pdf" },
    });
    // Only the payload names the file: the title goes to lists and notices.
    expect(`${row.title} ${row.summary}`).not.toContain("secret");
    expect([await places(file), await opens(colleague, file)]).toEqual([1, 404]);
    // The card stands under the reply of that turn, for the person alone; no shared copy of the reply keeps it.
    const cards = await loadProjectChatActionPreviews(database.pool, world.space, t.id);
    expect(cards).toEqual([expect.objectContaining({ action_id: "file.share.propose", proposal_id: proposal, status: "proposed", decidable_by_user_id: person })]);
    expect(JSON.stringify(cards)).not.toContain("secret");
    expect([actionPreviewsForViewer(cards, person).length, actionPreviewsForViewer(cards, world.owner).length, sharedActionPreviews(cards).length]).toEqual([1, 0, 0]);
  });

  it("asks first who reads the conversation, then whether the file is the person's, then whether there is anything to share", async () => {
    const secret = await addAs(person, reading("private")), theirs = await addAs(colleague, reading("private")), doc = await addAs(person, reading());
    const room = await turn("room"), t = await turn("private");
    // Whatever the file, even one that does not exist, a shared conversation gets the same answer.
    for (const file of [secret, theirs, doc, { file_id: randomUUID() } as FileReceipt]) expect(answer(await propose(room, file))).toEqual([409, "file_share_private_conversation"]);
    expect((await propose(t, theirs)).status).toBe(404);
    expect(answer(await propose(t, doc))).toEqual([409, "file_share_not_needed"]);
    expect(await count("proposals")).toBe(0);
  });

  it("shows and lets decide the card to nobody but its owner, whoever oversees the Space", async () => {
    const { file, t, proposal } = await drafted();
    const mine = await view(person, proposal);
    expect(mine.one).toMatchObject({ status: 200, body: { proposal_type: "file_share", file_share: { title: "secret-plan.pdf", file_name: "secret-plan.pdf" } } });
    expect(mine.listed).toBe(true);
    await rows("UPDATE space_memberships SET role = 'admin' WHERE space_id = $1 AND user_id = $2", [world.space, colleague]);
    for (const user of [world.owner, colleague, viewer]) {
      const seen = await view(user, proposal);
      expect([seen.one.status, seen.listed, seen.oversight]).toEqual([404, false, 404]);
      for (const decision of ["accept", "reject"] as const) expect((await decide(user, proposal, decision)).status).toBeGreaterThanOrEqual(403);
    }
    // Not the Agent either, in the very turn that drafted it, nor anything that decides in the person's name.
    const pending = await t.call("proposal.list_pending", {});
    expect([pending.status, pending.body.includes(proposal)]).toEqual([200, false]);
    for (const decision of ["accept", "reject"]) {
      const answered = await t.call("proposal.decide", { proposal_id: proposal, decision });
      expect(answered.body).toContain("has nothing awaiting a decision");
    }
    await expect(PgProposalApplyService.fromConfig(world.config).accept(proposal, { spaceId: world.space, userId: person })).rejects.toMatchObject({ statusCode: 404 });
    expect([await stateOf(proposal), await places(file)]).toEqual(["pending", 1]);
  });

  it("shares the file as the person once they accept", async () => {
    const { file, proposal } = await drafted(), accepted = await decide(person, proposal);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body).toMatchObject({ proposal: { status: "accepted" }, result_type: "file_share", result: { applied: true, project_id: world.project, file_id: file.file_id } });
    expect([await places(file), await opens(colleague, file), await opens(viewer, file)]).toEqual([2, 200, 200]);
    expect(await rows("SELECT DISTINCT visibility, owner_user_id FROM source_items WHERE project_id = $1 AND visibility = 'space_shared'", [world.project])).toEqual([{ visibility: "space_shared", owner_user_id: person }]);
  });

  it("shares nothing when the person says no", async () => {
    const { file, proposal } = await drafted();
    expect((await decide(person, proposal, "reject")).status).toBe(200);
    expect([await stateOf(proposal), await places(file)]).toEqual(["rejected", 1]);
  });

  it("refuses an accepted card after the person lost a right to it, and leaves the card", async () => {
    const losses = [
      () => rows("UPDATE project_members SET role = 'viewer' WHERE project_id = $1 AND user_id = $2", [world.project, person]),
      () => rows("UPDATE project_members SET status = 'revoked' WHERE project_id = $1 AND user_id = $2", [world.project, person]),
      (file: FileReceipt) => rows("UPDATE source_items SET owner_user_id = $2 WHERE id = $1", [file.use.id, colleague]),
    ];
    for (const lose of losses) {
      const { file, proposal } = await drafted(), before = await places(file);
      await lose(file);
      const refused = await decide(person, proposal);
      expect([refused.status, JSON.stringify(refused.body)]).toEqual([409, expect.stringContaining("file_share_right_lost")]);
      expect([await stateOf(proposal), await places(file)]).toEqual(["pending", before]);
      await rows("UPDATE project_members SET role = 'member', status = 'active' WHERE project_id = $1 AND user_id = $2", [world.project, person]);
    }
  });

  it("says when accepting may work later, keeps nothing of that answer, and never shares a file of another Project", async () => {
    const { file, proposal } = await drafted(), verified = (at: string) => rows(`UPDATE file_blobs SET verified_at = ${at} WHERE id = (SELECT blob_id FROM file_versions WHERE id = $1)`, [file.version_id]);
    await verified("NULL");
    const later = await decide(person, proposal);
    expect([later.status, JSON.stringify(later.body)]).toEqual([503, expect.stringContaining("file_content_unverified")]);
    await verified("now()");
    const other = randomUUID();
    await rows("INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at) VALUES ($1, $2, $3, 'Other', 'active', now(), now())", [other, world.space, person]);
    await rows("UPDATE files SET project_id = $2 WHERE id = $1", [file.file_id, other]);
    const moved = await decide(person, proposal);
    expect([moved.status, JSON.stringify(moved.body)]).toEqual([409, expect.stringContaining("file_share_right_lost")]);
    expect([await stateOf(proposal), await places(file)]).toEqual(["pending", 1]);
    await rows("UPDATE files SET project_id = $2 WHERE id = $1", [file.file_id, world.project]);
    expect((await decide(person, proposal)).status).toBe(200);
    expect(await opens(colleague, file)).toBe(200);
  });

  it("puts the card aside when a newer version has arrived", async () => {
    const { file, proposal } = await drafted();
    world.as(person);
    await world.add(pdf("a second version"), { target: reading("private"), resolution: { kind: "new_version", use: file.use } });
    const accepted = await decide(person, proposal);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body).toMatchObject({ proposal: { status: "superseded" }, result: { applied: false, reason: "newer_version" } });
    expect([await stateOf(proposal), await places(file), await opens(colleague, file)]).toEqual(["superseded", 1, 404]);
  });

  it("shares nothing when the file went to the recycle bin", async () => {
    const { file, proposal } = await drafted();
    world.as(person);
    expect((await world.act("file.use.remove", { use: file.use })).status).toBe(200);
    expect((await decide(person, proposal)).status).toBe(409);
    expect([await stateOf(proposal), await places(file)]).toEqual(["pending", 0]);
  });
});
