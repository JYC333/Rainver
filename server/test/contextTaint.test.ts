import { describe, expect, it } from "vitest";
import { BROWSER_PAGE_READ } from "@rainver/protocol";
import {
  buildRunContextTaintSummary,
  outputVisibilityForTaint,
  hasEgressRestrictedPluginRead,
  hasProjectBoundRead,
  hasSensitivePluginRead,
  holdsRestrictedOrdinarySource,
  isRoomReplyBaseline,
  parseRecordedSourceFacts,
  parseRunContextTaint,
  protectiveRunContextTaint,
  sourceOwnersOf,
  ORDINARY_SOURCE_OWNERS_VERSION,
} from "../src/modules/runs/contextTaint.js";
import { retrievalContextSourceAttribution } from "../src/modules/runtimeContext/productionAcquisition.js";

describe("run context taint", () => {
  it("records the narrowest visibility and distinct non-instructing owners", () => {
    expect(buildRunContextTaintSummary({
      instructingUserId: "user-a",
      runVisibility: "space_shared",
      items: [
        { ownerUserId: "user-a", visibility: "selected_users" },
        { ownerUserId: "user-b", visibility: "private" },
        { ownerUserId: "user-b", visibility: "private" },
        { ownerUserId: "user-c", visibility: "space_shared" },
      ],
    })).toMatchObject({
      narrowest_visibility: "private",
      input_owner_user_ids: ["user-a", "user-b", "user-c"],
      non_instructing_owner_user_ids: ["user-b"],
    });
  });

  it("records every owner of private source content as a source fact, the instructing person included, but not the turn's framing", () => {
    expect(buildRunContextTaintSummary({
      instructingUserId: "user-a",
      runVisibility: "private",
      items: [
        { ownerUserId: "user-a", visibility: "private", turnFraming: true },
        { ownerUserId: "user-a", visibility: "private" },
        { ownerUserId: "user-b", visibility: "private", turnFraming: true },
        { ownerUserId: "user-c", visibility: "private", pluginReadOwner: true },
        { ownerUserId: "user-d", visibility: "space_shared" },
      ],
    })).toMatchObject({
      non_instructing_owner_user_ids: ["user-b", "user-c"],
      ordinary_owner_user_ids: ["user-b"],
      // Framing is only ever the instructing person's own turn: another owner's item counts whatever it claims.
      ordinary_source_owner_user_ids: ["user-a", "user-b"],
    });
    expect(buildRunContextTaintSummary({
      instructingUserId: "user-a", runVisibility: "private", items: [{ ownerUserId: "user-a", visibility: "private", turnFraming: true }],
    }).ordinary_source_owner_user_ids).toEqual([]);
  });

  it("reads a summary written before source owners were recorded conservatively", () => {
    const legacy = (extra: Record<string, unknown>) => parseRunContextTaint({
      schema_version: 1, narrowest_visibility: "private", input_owner_user_ids: ["user-a", "user-b"],
      non_instructing_owner_user_ids: ["user-b"], ordinary_owner_user_ids: [], personal_memory_grant_ids: [], ...extra,
    })!;
    // The instructing person owned some input, which may have been their private content.
    expect(sourceOwnersOf(legacy({}), "user-a")).toEqual(["user-a"]);
    // Without that field either, every non-instructing owner counts too.
    expect(sourceOwnersOf(legacy({ ordinary_owner_user_ids: undefined }), "user-a")).toEqual(["user-a", "user-b"]);
    // Only a proven Room turn baseline whose instructing person the history shows attached nothing, or no input of
    // theirs, leaves them out: an older baseline took a message's images and file snapshots for its framing.
    const baseline = legacy({ room_reply_baseline_only: true, non_instructing_owner_user_ids: [] });
    expect(sourceOwnersOf(baseline, "user-a", false)).toEqual([]);
    expect(sourceOwnersOf(baseline, "user-a", true)).toEqual(["user-a"]);
    expect(sourceOwnersOf(baseline, "user-a")).toEqual(["user-a"]);
    // A summary carrying a malformed owner list is incomplete, so it never proves a baseline: the instructing person
    // counts whatever the history says, and a rewrite cannot record it as one.
    for (const field of ["ordinary_source_owner_user_ids", "ordinary_owner_user_ids"]) {
      const broken = { ...baseline, [field]: [42] };
      expect(isRoomReplyBaseline(broken), field).toBe(false);
      const parsed = parseRunContextTaint(broken)!;
      expect(parsed.room_reply_baseline_only, field).toBe(false);
      expect(sourceOwnersOf(parsed, "user-a", false), field).toEqual(["user-a"]);
    }
    expect(sourceOwnersOf(legacy({}), "user-c", false)).toEqual([]);
    // A recorded field is taken as written only when marked with the current classification, and never beside a
    // missing or malformed older field.
    const marked = { ordinary_source_owner_user_ids: [], ordinary_source_owners_version: ORDINARY_SOURCE_OWNERS_VERSION };
    expect(sourceOwnersOf(legacy(marked), "user-a")).toEqual([]);
    expect(sourceOwnersOf(legacy({ ...marked, ordinary_owner_user_ids: "x" }), "user-a")).toEqual(["user-a", "user-b"]);
    // Unmarked, its empty list cannot prove the instructing person attached nothing: the trusted history decides,
    // and an unknown history counts them.
    expect(sourceOwnersOf(legacy({ ordinary_source_owner_user_ids: [] }), "user-a", false)).toEqual([]);
    expect(sourceOwnersOf(legacy({ ordinary_source_owner_user_ids: [] }), "user-a", true)).toEqual(["user-a"]);
    expect(sourceOwnersOf(legacy({ ordinary_source_owner_user_ids: [] }), "user-a")).toEqual(["user-a"]);
    expect(sourceOwnersOf(legacy({ ordinary_source_owner_user_ids: [], ordinary_source_owners_version: 1 }), "user-a")).toEqual(["user-a"]);
  });

  it("never reads a malformed base owner list as empty: the whole summary does not parse, so protections read it conservatively", () => {
    const valid = {
      schema_version: 1, narrowest_visibility: "private", input_owner_user_ids: ["user-a"],
      non_instructing_owner_user_ids: ["user-b"], ordinary_owner_user_ids: ["user-b"], personal_memory_grant_ids: ["grant-1"],
    };
    expect(parseRunContextTaint(valid)).not.toBeNull();
    for (const field of ["input_owner_user_ids", "non_instructing_owner_user_ids", "personal_memory_grant_ids"]) {
      for (const bad of [[42], [""], "user-b", null, {}]) {
        expect(parseRunContextTaint({ ...valid, [field]: bad }), `${field}=${JSON.stringify(bad)}`).toBeNull();
        expect(protectiveRunContextTaint({ ...valid, [field]: bad }, "object")).toMatchObject({
          narrowest_visibility: "private", plugin_reads: [{ data_class: "sensitive", owner_user_id: null }],
        });
      }
    }
    // A list the first schema already lacked stays the legacy empty reading.
    const { personal_memory_grant_ids: _absent, ...withoutGrants } = valid;
    expect(parseRunContextTaint(withoutGrants)).toMatchObject({ personal_memory_grant_ids: [] });
  });

  it("never lets a recorded source-owner list drop an ordinary owner the summary also records", () => {
    const taint = parseRunContextTaint({
      schema_version: 1, narrowest_visibility: "private", input_owner_user_ids: ["user-a", "user-b"],
      non_instructing_owner_user_ids: ["user-b"], ordinary_owner_user_ids: ["user-b"], personal_memory_grant_ids: [],
      ordinary_source_owner_user_ids: ["user-a"],
    })!;
    expect(sourceOwnersOf(taint, "user-a")).toEqual(["user-a", "user-b"]);
    // A malformed source-owner list is never taken as written: the summary is read as one from before that field.
    expect(sourceOwnersOf(parseRunContextTaint({ ...taint, ordinary_source_owner_user_ids: [42] })!, "user-a")).toEqual(["user-a", "user-b"]);
  });

  it("restricts outward gates on another person's personal plugin read, an unknown owner, a grant or another owner's content", () => {
    const base = parseRunContextTaint({
      schema_version: 1, narrowest_visibility: "private", input_owner_user_ids: ["user-a"],
      non_instructing_owner_user_ids: [], ordinary_owner_user_ids: [], personal_memory_grant_ids: [],
    })!;
    const read = (owner: string | null, dataClass: "personal" | "sensitive" = "personal") =>
      ({ ...base, plugin_reads: [{ plugin_id: "plugin-x", data_class: dataClass, owner_user_id: owner }] });
    expect(holdsRestrictedOrdinarySource(null, "user-a")).toBe(false);
    expect(holdsRestrictedOrdinarySource(base, "user-a")).toBe(false);
    expect(holdsRestrictedOrdinarySource(read("user-a"), "user-a")).toBe(false);
    expect(holdsRestrictedOrdinarySource(read("user-b"), "user-a")).toBe(true);
    expect(holdsRestrictedOrdinarySource(read(null), "user-a")).toBe(true);
    expect(holdsRestrictedOrdinarySource(read("user-a"), null)).toBe(true);
    // Sensitive reads have their own gates.
    expect(holdsRestrictedOrdinarySource(read("user-b", "sensitive"), "user-a")).toBe(false);
    expect(holdsRestrictedOrdinarySource({ ...base, personal_memory_grant_ids: ["grant-1"] }, "user-a")).toBe(true);
    expect(holdsRestrictedOrdinarySource({ ...base, non_instructing_owner_user_ids: ["user-b"] }, "user-a")).toBe(true);
  });

  it("reads a copy's recorded source facts strictly, never a malformed record as none", () => {
    const record = {
      ordinary_source_owner_user_ids: ["user-b", "user-a", "user-b"], personal_memory_grant_ids: ["grant-1"],
      personal_reads: [{ plugin_id: "plugin-x", owner_user_id: null }, { plugin_id: "plugin-x", owner_user_id: "user-b" }],
    };
    expect(parseRecordedSourceFacts(record)).toEqual({
      ordinaryOwnerUserIds: ["user-a", "user-b"], personalMemoryGrantIds: ["grant-1"],
      personalReads: expect.arrayContaining([
        { plugin_id: "plugin-x", data_class: "personal", owner_user_id: null },
        { plugin_id: "plugin-x", data_class: "personal", owner_user_id: "user-b" },
      ]),
    });
    for (const malformed of [
      null, [], "facts",
      { ...record, ordinary_source_owner_user_ids: undefined },
      { ...record, personal_memory_grant_ids: [""] },
      { ...record, personal_reads: {} },
      { ...record, personal_reads: [{ plugin_id: "", owner_user_id: null }] },
      { ...record, personal_reads: [{ plugin_id: "plugin-x" }] },
      { ...record, ordinary_source_owner_user_ids: Array.from({ length: 101 }, (_, i) => `user-${i}`) },
    ]) expect(parseRecordedSourceFacts(malformed), JSON.stringify(malformed)?.slice(0, 80)).toBeNull();
  });

  it("defaults cross-owner output to selected users and clamps same-owner output", () => {
    const crossOwner = buildRunContextTaintSummary({
      instructingUserId: "user-a",
      runVisibility: "space_shared",
      items: [{ ownerUserId: "user-b", visibility: "private" }],
    });
    expect(outputVisibilityForTaint({
      requestedVisibility: "space_shared", runVisibility: "space_shared", taint: crossOwner,
    })).toBe("selected_users");
    expect(outputVisibilityForTaint({
      requestedVisibility: "space_shared",
      runVisibility: "space_shared",
      taint: { ...crossOwner, non_instructing_owner_user_ids: [] },
    })).toBe("private");
  });

  it("rejects malformed persisted summaries", () => {
    expect(parseRunContextTaint({ schema_version: 2, narrowest_visibility: "private" })).toBeNull();
  });

  it("reads an unparsable stored taint conservatively for the Run's protections, and only SQL NULL as untainted", () => {
    for (const [value, type] of [[null, "null"], [[], "array"], ["x", "string"], [{ schema_version: 2, narrowest_visibility: "private" }, "object"]] as const) {
      const taint = protectiveRunContextTaint(value, type);
      expect(taint?.narrowest_visibility, type).toBe("private");
      expect(hasProjectBoundRead(taint, ["core:gmail"]), type).toBe(true);
    }
    expect(protectiveRunContextTaint(null, null)).toBeNull();
    expect(protectiveRunContextTaint(undefined, undefined)).toBeNull();
    const valid = { schema_version: 1, narrowest_visibility: "space_shared" };
    expect(protectiveRunContextTaint(valid, "object")).toEqual(parseRunContextTaint(valid));
  });

  it("never reads malformed plugin read metadata as no reads", () => {
    const base = { schema_version: 1, narrowest_visibility: "private" };
    const unknown = [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: null }];
    for (const pluginReads of [{ plugin_id: "core:gmail" }, ["core:gmail"], [{ plugin_id: "core:gmail", data_class: "secret" }], [{ plugin_id: 7, data_class: "sensitive" }], null]) {
      const parsed = parseRunContextTaint({ ...base, plugin_reads: pluginReads });
      expect(parsed?.plugin_reads, JSON.stringify(pluginReads)).toEqual(unknown);
      expect(hasProjectBoundRead(parsed, ["core:gmail"])).toBe(true);
    }
    // Valid entries are kept as they are, alongside the unknown one an invalid sibling becomes.
    expect(parseRunContextTaint({ ...base, plugin_reads: [{ plugin_id: "plugin_x", data_class: "personal", owner_user_id: "u1" }, "junk"] })?.plugin_reads)
      .toEqual([...unknown, { plugin_id: "plugin_x", data_class: "personal", owner_user_id: "u1" }]);
    expect(parseRunContextTaint({ ...base, plugin_reads: [] })?.plugin_reads).toBeUndefined();
  });

  it("keeps browser-page provenance without restricting outward operations by itself", () => {
    const base = { schema_version: 1, narrowest_visibility: "private" };
    const browser = { plugin_id: BROWSER_PAGE_READ, data_class: "sensitive", owner_user_id: "u1" };
    const gmail = { plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: "u1" };
    const browserOnly = parseRunContextTaint({ ...base, plugin_reads: [browser] });
    expect(hasSensitivePluginRead(browserOnly)).toBe(true);
    expect(hasEgressRestrictedPluginRead(browserOnly)).toBe(false);
    expect(hasEgressRestrictedPluginRead(parseRunContextTaint({ ...base, plugin_reads: [browser, gmail] }))).toBe(true);
    expect(hasEgressRestrictedPluginRead(parseRunContextTaint({ ...base, plugin_reads: [browser, null] }))).toBe(true);
  });

  it("attributes retrieval taint from the canonical source, not the instructing user", () => {
    expect(retrievalContextSourceAttribution({
      ownerUserId: "user-b",
      visibility: "private",
    })).toEqual({ ownerUserId: "user-b", visibility: "private" });
    expect(retrievalContextSourceAttribution({
      ownerUserId: "user-b",
      visibility: "not-a-visibility",
    })).toEqual({ ownerUserId: "user-b", visibility: "private" });
  });
});
