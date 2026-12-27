import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { listRoleDefinitions } from "../src/modules/agentRoles/catalog.js";
import {
  SYSTEM_DATA_PACKS, dataPackContentSha256, dataPackDefect, dataPackDeliveryVersion, renderDataPack, systemDataPack,
  type SystemDataPack,
} from "../src/modules/dataPacks/catalog.js";
import { BUILTIN_SKILL_PACKAGES, roleSystemSkillPackage } from "../src/modules/skills/builtinSkillCatalog.js";
import { MAX_ROLE_SYSTEM_SKILLS, declaredRoleSystemResources } from "../src/modules/runtimeContext/roleSystemResources.js";

const CATALOG = fileURLToPath(new URL("../../catalog", import.meta.url));

describe("system Data Packs", () => {
  it("ships only valid packs whose content matches the pinned content hash", () => {
    const ids = new Set<string>();
    for (const pack of SYSTEM_DATA_PACKS) {
      // A content change needs a new content_version and this hash.
      expect({ id: pack.id, defect: dataPackDefect(pack), sha256: dataPackContentSha256(pack.content) })
        .toEqual({ id: pack.id, defect: null, sha256: pack.content_sha256 });
      expect(ids.has(pack.id)).toBe(false);
      ids.add(pack.id);
    }
  });

  it("delivers a pack only to a listed consumer Role and never with altered content", () => {
    const pack = SYSTEM_DATA_PACKS[0]!;
    expect(systemDataPack(pack.id, pack.consumers[0])).toBe(pack);
    expect(systemDataPack(pack.id, "research_reader")).toBeNull();
    expect(systemDataPack(pack.id, null)).toBeNull();
    expect(systemDataPack("unknown_pack", pack.consumers[0])).toBeNull();
    const altered: SystemDataPack = { ...pack, content: `${pack.content}\nextra` };
    expect(systemDataPack(pack.id, pack.consumers[0], [altered])).toBeNull();
    expect(dataPackDeliveryVersion(pack)).toBe(`${pack.content_version}+sha256:${pack.content_sha256}`);
    expect(renderDataPack(pack).split("\n")[0]).toBe(`[Rainver Data Pack: ${pack.id} @ ${pack.content_version}]`);
  });

  it("covers recruitment and funding, school and department entry points, and regional terms", () => {
    const content = systemDataPack("phd_opportunity_sources", "phd_application.assistant")!.content;
    expect(content).toContain("## 1. Recruitment and funding entry points");
    expect(content).toContain("## 2. School and department entry points");
    expect(content).toContain("## 3. Regional position and funding terms");
  });
});

describe("PhD opportunity evidence rules", () => {
  const skill = Buffer.from(roleSystemSkillPackage("phd-opportunity-discovery", "phd_application.assistant")!.files[0]!.content_base64, "base64").toString("utf8");

  it("ships recurring-scope guidance alongside the deadline-condition rules", () => {
    expect(skill).toContain("version: 1.2.1");
    expect(skill).toContain("project.reading.read_public");
    expect(skill).toContain("plugin.phd_application.opportunity_schedule.draft");
    expect(skill).toContain("named public topics, regions or source priorities with clear bounds");
    expect(skill).toContain("No minimum number of turns is required.");
    // An official no-fixed-date statement confirms the deadline condition; silence does not.
    expect(skill).toContain("**an official no-fixed-date statement**");
    expect(skill).toContain("This is a confirmed deadline condition");
    expect(skill).toContain("**not stated**: the official page gives neither. The deadline is missing");
    expect(skill).toContain("never infer a rolling deadline from silence");
    expect(skill).toMatch(/Partly verified.*including a deadline that is not stated/);
    // Leads and the Data Pack never verify; a missing or withdrawn pack is not replaced by an earlier copy.
    expect(skill).toContain("An aggregator, a social-media post, a third-party cache, the Data Pack or your own memory is not verification.");
    expect(skill).toContain("[Rainver Data Pack: phd_opportunity_sources unavailable]");
    expect(skill).toContain("Do not use a copy from earlier in the conversation.");
  });

  it("requires a save receipt and keeps private facts out of a shared opportunity batch", () => {
    expect(skill).toMatch(/save the batch by default with .*opportunity_search.save.*unless the person requests conversation-only results/);
    expect(skill).toContain("search limited, coverage incomplete, and completed");
    expect(skill).toContain("original_evidence.ref");
    expect(skill).toContain("Keep credentials, personal eligibility facts, contact details, correspondence, private URLs and private source contents out of shared batch records.");
    expect(skill).toContain("Do not present a link or a saved count without a successful receipt.");
    expect(skill).toMatch(/If the action is unavailable, refused or fails, give the findings and source evidence in the reply/);
    expect(skill).toMatch(/ask which applies unless the person explicitly specified an exception for this search/);
  });

  it("states the same deadline and missing-pack rules in the Role", async () => {
    const role = (await listRoleDefinitions(CATALOG)).find(({ doc }) => doc.key === "phd_application.assistant")!.doc;
    const prompt = String(role.system_prompt);
    expect(prompt).toContain("explicit statement that there is no fixed date (such as \"open until filled\")");
    expect(prompt).toContain("never infer \"open until filled\" from silence");
    expect(prompt).toContain("Aggregators, social media, the Data Pack and your own memory are leads, never verification.");
    expect(prompt).toContain("this turn says the pack is unavailable, do not use an earlier copy");
  });
});

describe("Role system resource declarations", () => {
  it("parses only string id lists and ignores anything else", () => {
    expect(declaredRoleSystemResources(null)).toEqual({ skills: [], data_packs: [] });
    expect(declaredRoleSystemResources({ system_resources: "x" })).toEqual({ skills: [], data_packs: [] });
    expect(declaredRoleSystemResources({ system_resources: { skills: ["a", "a", 3, " "], data_packs: ["p"] } }))
      .toEqual({ skills: ["a"], data_packs: ["p"] });
  });

  it("declares at most four Role system Skills, which ride beside four explicit selections", () => {
    const skills = ["a", "b", "c", "d", "e", "f"];
    expect(declaredRoleSystemResources({ system_resources: { skills } }).skills).toEqual(skills.slice(0, MAX_ROLE_SYSTEM_SKILLS));
    expect(MAX_ROLE_SYSTEM_SKILLS).toBe(4);
  });

  it("admits a builtin Skill only for the Roles it lists", () => {
    expect(roleSystemSkillPackage("phd-opportunity-discovery", "phd_application.assistant")?.key).toBe("phd-opportunity-discovery");
    expect(roleSystemSkillPackage("phd-opportunity-discovery", "research_reader")).toBeNull();
    expect(roleSystemSkillPackage("unknown", "phd_application.assistant")).toBeNull();
  });

  it("keeps every catalog Role declaration and every resource allowlist in agreement", async () => {
    const roles = new Map((await listRoleDefinitions(CATALOG)).map(({ doc }) => [String(doc.key), doc]));
    for (const [key, doc] of roles) {
      const declared = declaredRoleSystemResources((doc.context_policy as Record<string, unknown> | undefined) ?? null);
      for (const skill of declared.skills) expect({ key, skill, shipped: Boolean(roleSystemSkillPackage(skill, key)) }).toEqual({ key, skill, shipped: true });
      for (const pack of declared.data_packs) expect({ key, pack, shipped: Boolean(systemDataPack(pack, key)) }).toEqual({ key, pack, shipped: true });
    }
    for (const pkg of BUILTIN_SKILL_PACKAGES) for (const role of pkg.agent_roles ?? []) expect(roles.has(role)).toBe(true);
    for (const pack of SYSTEM_DATA_PACKS) for (const role of pack.consumers) expect(roles.has(role)).toBe(true);
    const phd = roles.get("phd_application.assistant")!;
    expect(phd.version).toBe("v1");
    expect(declaredRoleSystemResources(phd.context_policy)).toEqual({
      skills: ["phd-opportunity-discovery"], data_packs: ["phd_opportunity_sources"],
    });
    for (const heading of ["Identity", "Goals", "Responsibilities", "Inputs", "Task routing", "Evidence", "Permissions", "Delivery", "Degradation"]) {
      expect(String(phd.system_prompt)).toContain(`## ${heading}\n`);
    }
  });
});
