import { withLegacyNoteItemIds } from "@rainver/reader-document";
import { describe, expect, it } from "vitest";
import { lostInRewording } from "../src/modules/projectWorkDocs/reword.js";
import { resolveDocument } from "../src/modules/projectWorkDocs/documentRefs.js";
import {
  allocateDocument, nextDeprecatedSlot, nextGroupNumber, parseWorkDocTitle, readRequestedTitle, REQUIRED_DOCUMENTS, REQUIRED_SLOTS, slotGroup, slotKind, titleUnits,
  type ExistingDocument,
} from "../src/modules/projectWorkDocs/method/betterNotesMethod.js";
import { blockHash, exportFileName, pmToMarkdown, readingPosition } from "../src/modules/projectWorkDocs/documents.js";
import { currentPosition } from "../src/modules/projectWorkDocs/state.js";
import { taskCitations, taskIdOf } from "../src/modules/projectWorkDocs/taskReferences.js";
import { entryDedupeKey } from "../src/modules/projectWorkDocs/entries.js";

const ok = (title: string) => {
  const parsed = parseWorkDocTitle(title);
  if (!parsed.ok) throw new Error(`${title}: ${parsed.reason}`);
  return parsed;
};
const doc = (slot_code: string, title: string, status: ExistingDocument["status"] = "active"): ExistingDocument =>
  ({ slot_code, title, group_number: /^[1-8]\d$/.test(slot_code) ? Number(slot_code[0]) : null, status });

describe("better-notes naming", () => {
  it("accepts NN. 短词：说明 and dated parallel titles, normalizing the colon", () => {
    expect(ok("10. 检索：召回与排序方案总览").normalized).toBe("10. 检索：召回与排序方案总览");
    expect(ok("11. 检索:候选召回的实验记录").normalized).toBe("11. 检索：候选召回的实验记录");
    expect(ok("12. 检索 V2：候选召回的实验记录")).toMatchObject({ slot: "12", version: 2, shortWord: "检索" });
    expect(ok("251203-评审：第一轮评审意见汇总")).toMatchObject({ form: "parallel", date: "251203" });
    // A proper noun counts as one unit and may be a single short word.
    expect(ok("13. API：「Rainver」对外接口约定")).toMatchObject({ shortWord: "API" });
  });

  it.each([
    ["10. 检：召回与排序方案总览", "short_word_single_char"],
    ["10. 检索：召回", "description_too_short"],
    ["10. 检索：这是一个非常非常非常非常长的说明文字超过十五", "description_too_long"],
    ["10. 检索：召回与排序方案🚀", "emoji"],
    ["检索：召回与排序方案总览", "format"],
    ["251340-评审：第一轮评审意见汇总", "invalid_date"],
    [`10. 检索：${"a ".repeat(60)}`, "too_long"],
  ])("refuses %s (%s)", (title, reason) => {
    expect(parseWorkDocTitle(title)).toEqual({ ok: false, reason });
  });

  it("counts CJK characters and Latin words as units", () => {
    expect(titleUnits("召回与排序")).toBe(5);
    expect(titleUnits("recall and ranking")).toBe(3);
    expect(titleUnits("《数据治理》方案")).toBe(3);
  });

  it("ships the four required documents, each titled by the rules and with its header sections", () => {
    expect(new Set(REQUIRED_SLOTS)).toEqual(new Set(["00", "01", "02", "90"]));
    for (const required of REQUIRED_DOCUMENTS) {
      expect(ok(required.title).slot).toBe(required.slot);
      const markdown = pmToMarkdown({ type: "doc", content: required.blocks() }, () => null);
      expect(markdown).toContain("定位");
      expect(markdown).toContain("使用方式");
    }
    const top = REQUIRED_DOCUMENTS.find(item => item.slot === "00")!;
    const text = pmToMarkdown({ type: "doc", content: top.blocks() }, () => null);
    for (const section of ["文档索引", "组谱与依赖", "当前接续点"]) expect(text).toContain(section);
  });
});

describe("where work stands, as shown before the document is opened", () => {
  const LIMIT = 1200;
  type Node = Record<string, unknown>;
  const words = (text: string, ...marks: Node[]): Node => ({ type: "text", text, ...(marks.length ? { marks } : {}) });
  const p = (...content: Array<string | Node>): Node => ({ type: "paragraph", content: content.map(item => typeof item === "string" ? words(item) : item) });
  const shown = (...blocks: Node[]) => currentPosition({
    note_id: "n0", updated_at: "2026-12-01T00:00:00.000Z",
    content_json: { type: "doc", content: [{ type: "heading", attrs: { level: 2 }, content: [words("当前接续点")] }, ...blocks] },
  })!;

  it("counts the separators: what fits exactly is whole, one more character leaves out the earliest paragraph", () => {
    const fits = shown(p("甲".repeat(598)), p("乙".repeat(600)));
    expect(fits).toMatchObject({ text: `${"甲".repeat(598)}\n\n${"乙".repeat(600)}`, truncated: false });
    expect(fits.text).toHaveLength(LIMIT);
    expect(shown(p("甲".repeat(599)), p("乙".repeat(600)))).toMatchObject({ text: "乙".repeat(600), truncated: true });
    const many = shown(...Array.from({ length: 900 }, (_, n) => p(String(n % 10))));
    expect(many.truncated).toBe(true);
    expect(many.text.length).toBeLessThanOrEqual(LIMIT);
    expect(many.text.length).toBeGreaterThan(LIMIT - 3);
  });

  it("keeps the latest sentences of one long paragraph", () => {
    const { text, truncated } = shown(p(`${Array.from({ length: 200 }, (_, n) => `第${n}步已经做完。`).join("")}下一步：灰度到 5%。`));
    expect(truncated).toBe(true);
    expect(text.length).toBeLessThanOrEqual(LIMIT);
    expect(text.length).toBeGreaterThan(LIMIT - 20);
    expect(text).toMatch(/^…第\d+步已经做完。[\s\S]*下一步：灰度到 5%。$/u);
  });

  it.each([["a surrogate pair", "😀"], ["a joined emoji", "👩‍👩‍👧"], ["a combining mark", "e\u0301"]])("never cuts inside %s", (_, character) => {
    for (const pad of ["", "x", "xy", "xyz"]) {
      const { text, truncated } = shown(p(character.repeat(1300) + pad));
      expect(truncated).toBe(true);
      expect(text.length).toBeLessThanOrEqual(LIMIT);
      const kept = text.slice(1, text.length - pad.length);
      expect(kept).toBe(character.repeat(kept.length / character.length));
      expect(kept.length).toBeGreaterThan(LIMIT - 20);
    }
  });

  it("keeps links, emphasis, list items and their numbers whole", () => {
    const link = { type: "link", attrs: { href: "/tasks/t1" } };
    expect(shown(p("旧".repeat(1300), words("上线检查", link), "通过后继续。")).text).toMatch(/^…旧+\[上线检查\]\(\/tasks\/t1\)通过后继续。$/u);
    const linked = shown(p(words("长".repeat(1300), link))).text;
    expect(linked).toMatch(/^\[…长+\]\(\/tasks\/t1\)$/u);
    expect(linked).toHaveLength(LIMIT);
    expect(shown(p(words("粗".repeat(1300), { type: "bold" }))).text).toMatch(/^\*\*…粗+\*\*$/u);
    expect(shown(p(words("地址过长", { type: "link", attrs: { href: `https://example.invalid/${"a".repeat(1300)}` } }))).text).toBe("地址过长");
    const items = Array.from({ length: 100 }, (_, n) => ({ type: "listItem", content: [p(`第${n + 1}项：${"事".repeat(20)}。`)] }));
    const list = shown({ type: "orderedList", content: items });
    expect(list.truncated).toBe(true);
    expect(list.text.length).toBeLessThanOrEqual(LIMIT);
    const lines = list.text.split("\n");
    expect(lines.at(-1)).toBe(`100. 第100项：${"事".repeat(20)}。`);
    for (const line of lines) expect(line).toMatch(/^(\d+)\. 第\1项：事{20}。$/u);
    const code = shown({ type: "codeBlock", content: [words("line\n".repeat(400))] }).text;
    expect(code).toMatch(/^```\n…[\s\S]*\n```$/);
    expect(code.length).toBeLessThanOrEqual(LIMIT);
  });
});

describe("Task addresses", () => {
  const id = "3f1c2b7e-0000-4000-8000-000000000001";
  it.each([
    `/tasks/${id}`, `/tasks/${id}/`, `/projects/p1/tasks/${id}`, `/spaces/s1/tasks/${id}`, `/spaces/s1/projects/p1/tasks/${id}`,
    `/spaces/%731/projects/p%31/tasks/${id}`, `/projects/p1/tasks/${id}?from=board`, `/tasks/${id}#comments`,
  ])("reads %s as this Project's Task", href => { expect(taskIdOf(href, "s1", "p1")).toBe(id); });
  it.each([
    "/tasks/%", "/tasks/abc%FE", "/tasks/%00", `/tasks/${id}%00`, "/tasks/%2F", "/tasks/", `/tasks/${"a".repeat(37)}`, `/tasks/${id}/more`,
    `/spaces/%/tasks/${id}`, `/spaces/%/projects/p1/tasks/${id}`, `/projects/%E0%A4%A/tasks/${id}`, `/spaces//tasks/${id}`,
    `/spaces/s2/tasks/${id}`, `/projects/p2/tasks/${id}`, `/spaces/s1/projects/p2/tasks/${id}`, `/spaces/s2/projects/p1/tasks/${id}`,
    `https://example.test/tasks/${id}`, "",
  ])("names no Task by %s", href => { expect(taskIdOf(href, "s1", "p1")).toBeNull(); });
  it("one broken link hides no other in the same paragraph", () => {
    const text = (label: string, href: string) => ({ type: "text", text: label, marks: [{ type: "link", attrs: { href } }] });
    expect(taskCitations([{ type: "paragraph", content: [text("bad", "/tasks/%"), text("good", `/tasks/${id}`), text("other", `/spaces/s2/tasks/${id}`)] }], "s1", "p1")).toEqual([{ id, label: "good" }]);
  });
});

describe("better-notes structure", () => {
  const base = [doc("00", "00. 顶层：项目索引与阅读协议"), doc("01", "01. 背景：项目起因与目标"), doc("02", "02. 边界：范围约束与不做事项"), doc("90", "90. 复盘：全局复盘与教训")];

  const place = (title: string, existing: ExistingDocument[], group: number | null = 1, options: { lead?: boolean; usable?: (doc: ExistingDocument) => boolean } = {}) => {
    const result = allocateDocument(readRequestedTitle(title, "检索"), { existing, usable: options.usable ?? (() => true), group, lead: options.lead });
    return result.kind === "new" ? result.title.normalized : `= ${result.doc.title}`;
  };

  it("numbers groups 1 to 8 and opens none after them, whatever an earlier release numbered further", () => {
    const group = (number: number) => ({ number, title: "阶段", status: "closed" as const });
    expect([[], [group(1)], [group(1), group(8)], [group(10)], [group(99)]].map(nextGroupNumber)).toEqual([1, 2, null, null, null]);
    expect([slotKind("100"), slotKind("109"), slotGroup("109"), slotKind("90"), slotKind("95"), slotKind("094")]).toEqual(["group_lead", "group_detail", 10, "global_retro", "deprecated", null]);
    expect(ok("100. 运营：上线后的运营总览")).toMatchObject({ slot: "100", number: 100 });
    // Read after group 8 and its parallel pieces, before the retrospectives.
    const order = [["89", 8], ["P", 8], ["100", 10], ["109", 10], ["P", 10], ["110", 11], ["90", null]].map(([slot, number]) => readingPosition(slot as string, number as number | null)!);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("corrects any wished title into a valid one", () => {
    for (const [wish, expected] of [
      ["30. 教🚀：教训", "11. 检索：教训的记录与结论"],
      ["召回与排序方案总览", "11. 检索：召回与排序方案总览"],
      ["评测:指标", "11. 评测：指标的记录与结论"],
      ["评测：这是一个非常非常非常非常长的说明文字超过十五", "11. 评测：这是一个非常非常非常非常长的说"],
      ["", "11. 检索：相关事实与结论"],
    ] as const) {
      expect(place(wish, base)).toBe(expected);
      ok(expected);
    }
    for (const odd of ["：：：", "99999", "10. ", "x".repeat(300), `${"word ".repeat(60)}: ${"word ".repeat(60)}`, "《很长的专名》：《另一个专名》", "评测\n：换行\n说明文字"]) {
      expect(parseWorkDocTitle(place(odd, base))).toMatchObject({ ok: true });
    }
  });

  it("keeps the name a person gives a new document, in or out of the format", () => {
    const named = (name: string) => allocateDocument(readRequestedTitle(name, "接续", true), { existing: base, usable: () => true, group: 1 });
    for (const [name, title] of [
      ["Rollout record 1", "11. Rollout record 1：相关事实与结论"], ["评测", "11. 评测：相关事实与结论"], ["Q3: plan", "11. Q3 plan：相关事实与结论"],
      ["Retrieval evaluation set and how it was sampled", "11. Retrieval evaluation set and how it was sampled：相关事实与结论"], ["召回：基线方案的选择", "11. 召回：基线方案的选择"],
    ] as const) {
      expect(named(name)).toMatchObject({ kind: "new", title: { normalized: title } });
      ok(title);
    }
  });

  it("assigns numbers itself: the asked one when free, else the first free one, and repeats a number only when all nine are taken", () => {
    const existing = [...base, doc("10", "10. 检索：召回与排序方案总览"), doc("11", "11. 召回：候选召回的实验记录")];
    expect(place("13. 排序：重排模型的实验记录", existing)).toBe("13. 排序：重排模型的实验记录");
    expect(place("11. 排序：重排模型的实验记录", existing)).toBe("12. 排序：重排模型的实验记录");
    // The group has one lead: a second one is the same document.
    expect(place("10. 总览：检索阶段的总体说明", existing)).toBe("= 10. 检索：召回与排序方案总览");
    const full = [...existing, ...Array.from({ length: 8 }, (_, i) => doc(`1${i + 2}`, `1${i + 2}. 细节：第${i + 2}篇细节记录`))];
    expect(place("排序：重排模型的实验记录", full)).toBe("11. 排序：重排模型的实验记录");
  });

  it("the same document is continued, its next version follows it, and one that may not be written is neither named nor overwritten", () => {
    const existing = [...base, doc("11", "11. 召回：候选召回的实验记录")];
    expect(place("12. 召回：候选召回的实验记录", existing)).toBe("= 11. 召回：候选召回的实验记录");
    expect(place("召回 V2：候选召回的第二轮记录", existing)).toBe("11. 召回 V2：候选召回的第二轮记录");
    // A version out of order takes the next one.
    const second = [...existing, doc("11", "11. 召回 V2：候选召回的第二轮记录")];
    expect(place("召回 V5：候选召回的第三轮记录", second)).toBe("11. 召回 V3：候选召回的第三轮记录");
    expect(place("召回：候选召回的实验记录", existing, 1, { usable: () => false })).toBe("12. 召回：候选召回的实验记录");
    expect(place("251203-评审：第一轮评审意见汇总", existing)).toBe("251203-评审：第一轮评审意见汇总");
    expect(place("91. 流程：交付流程的复盘", base, null)).toBe("91. 流程：交付流程的复盘");
  });

  it("deprecation takes the next 95+ number and never runs out", () => {
    expect(nextDeprecatedSlot(base)).toBe("95");
    const old = (slot: string) => doc(slot, `${slot}. 旧案：早期检索方案存档`, "deprecated");
    expect(nextDeprecatedSlot([...base, old("95")])).toBe("96");
    expect(nextDeprecatedSlot(["95", "96", "97", "98", "99"].map(old))).toBe("95");
  });
});

describe("Markdown export and dedupe", () => {
  it("writes headings, lists and links; a rewrite makes note links relative", () => {
    const content = { type: "doc", content: [
      { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "文档索引" }] },
      { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "01. 背景", marks: [{ type: "link", attrs: { href: "/spaces/s1/knowledge/notes/n1" } }] }] }] }] },
      { type: "paragraph", content: [{ type: "text", text: "加粗", marks: [{ type: "bold" }] }] },
    ] };
    const markdown = pmToMarkdown(content, href => href.endsWith("/n1") ? "./01-背景.md" : null);
    expect(markdown).toBe("## 文档索引\n\n- [01. 背景](./01-背景.md)\n\n**加粗**");
  });

  it("names export files by slot and words, without path characters, unique", () => {
    const used = new Set<string>();
    expect(exportFileName("10. 检索：召回/排序方案总览", used)).toBe("10-检索-召回-排序方案总览.md");
    expect(exportFileName("10. 检索：召回/排序方案总览", used)).toBe("10-检索-召回-排序方案总览-2.md");
    expect(exportFileName("../../etc/passwd", used)).not.toContain("/");
  });

  it("dedupes the same words of one kind, per audience and private owner", () => {
    const base = { projectId: "p", kind: "decision", summary: "采用 BM25 作为召回基线。" };
    const project = entryDedupeKey({ ...base, audience: "project", ownerUserId: "u1" });
    // Case, width and spacing are the same words; digits, punctuation, detail and topic are not.
    expect(entryDedupeKey({ ...base, summary: "  采用 ｂｍ25   作为召回基线。", audience: "project", ownerUserId: "u2" })).toBe(project);
    expect(entryDedupeKey({ ...base, summary: "采用 BM26 作为召回基线。", audience: "project", ownerUserId: "u1" })).not.toBe(project);
    expect(entryDedupeKey({ ...base, summary: "采用 BM25 作为召回基线？", audience: "project", ownerUserId: "u1" })).not.toBe(project);
    expect(entryDedupeKey({ ...base, detail: "依据：语料短。", audience: "project", ownerUserId: "u1" })).not.toBe(project);
    expect(entryDedupeKey({ ...base, topic: "排序", audience: "project", ownerUserId: "u1" })).not.toBe(project);
    expect(entryDedupeKey({ ...base, audience: "private", ownerUserId: "u1" })).not.toBe(entryDedupeKey({ ...base, audience: "private", ownerUserId: "u2" }));
    expect(entryDedupeKey({ ...base, kind: "rejected", audience: "project", ownerUserId: "u1" })).not.toBe(project);
  });

});

describe("conversation tool allowance", () => {
  it("offers capture and read-back only to conversations in a Project", async () => {
    const { conversationToolGrantInput } = await import("../src/modules/systemActions/scenarioToolAllowance.js");
    expect(conversationToolGrantInput({ project_id: "p", direct_chat: true }).scenario_tool_allowance).toEqual(expect.arrayContaining(["project.work_docs.capture", "project.work_docs.read"]));
    expect(conversationToolGrantInput({ room_id: "r", project_id: "p" }).scenario_tool_allowance).toEqual(expect.arrayContaining(["project.work_docs.capture", "project.work_docs.read"]));
    expect(conversationToolGrantInput({ direct_chat: true }).scenario_tool_allowance).not.toContain("project.work_docs.capture");
  });

  it("gives a direct Project chat the same capture and continuation rule the Room standing context carries", async () => {
    const { workSkillPromptPointer } = await import("../src/modules/skills/workSkill.js");
    const { PROJECT_WORK_DOCS_POLICY } = await import("../src/modules/systemActions/conversationPolicy.js");
    expect(workSkillPromptPointer("/skill.md", { deliverOutputs: false, conversation: true, workDocs: true })).toContain(PROJECT_WORK_DOCS_POLICY);
    expect(workSkillPromptPointer("/skill.md", { deliverOutputs: false, conversation: true })).not.toContain(PROJECT_WORK_DOCS_POLICY);
  });

  it("divides Tasks from documents the same way in the conversation, the organiser and the read-back protocol", async () => {
    const { PROJECT_WORK_DOCS_POLICY, PLAN_ACTION_POLICY } = await import("../src/modules/systemActions/conversationPolicy.js");
    const { methodPromptRules, READING_PROTOCOL } = await import("../src/modules/projectWorkDocs/method/betterNotesMethod.js");
    // Both reads on resume, both writes for a mixed message, neither for the other's content.
    for (const rule of ["task.list", "project.work_docs.read", "capture nothing", "do both in this turn, each once", "is not a Task", "project.work_docs.edit", "without a preview", "project.work_docs.settle", "never make a Task or a notice of it", "project.work_docs.confidential"]) expect(PROJECT_WORK_DOCS_POLICY).toContain(rule);
    expect(PLAN_ACTION_POLICY).toContain("it does not start, run or delegate it");
    expect(methodPromptRules()).toContain("skip");
    expect(READING_PROTOCOL.join("")).toContain("以项目任务为准");
  });
});

it("keeps the Work Doc block hash when a legacy list gains item addresses recursively", () => {
  const nested = { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph" }] }] };
  const list = { type: "bulletList", attrs: { blockId: "list" }, content: [
    { type: "listItem", content: [{ type: "paragraph" }, nested] },
  ] };
  const numbered = withLegacyNoteItemIds({ type: "doc", content: [list] });
  expect(numbered.content[0]).not.toEqual(list);
  expect(blockHash(numbered.content[0]!)).toBe(blockHash(list));
});

it("exports list-owned rich blocks and prefixes every quoted line", () => {
  const text = (value: string) => ({ type: "text", text: value });
  const paragraph = (value: string) => ({ type: "paragraph", content: [text(value)] });
  const doc = { type: "doc", content: [{ type: "blockquote", content: [{ type: "bulletList", content: [
    { type: "listItem", content: [paragraph("Agenda"),
      { type: "noteCallout", attrs: { tone: "info" }, content: [paragraph("Remember")] },
      { type: "blockMath", attrs: { latex: "x^2" } },
      { type: "codeBlock", content: [text("first\nsecond")] },
      { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [
        { type: "paragraph", content: [{ ...text("Cell"), marks: [{ type: "bold" }] }] },
      ] }] }] },
    ] },
  ] }] }] };
  const markdown = pmToMarkdown(doc, () => null);
  expect(markdown.split("\n").every(line => line.startsWith("> "))).toBe(true);
  expect(markdown).toContain(">   > [!INFO]\n>   > Remember");
  expect(markdown).toContain(">   $$\n>   x^2\n>   $$");
  expect(markdown).toContain(">   ```\n>   first\n>   second\n>   ```");
  expect(markdown).toContain(">   <tr><td><strong>Cell</strong></td></tr>");
});

describe("rewording a person's own words", () => {
  const p = (...lines: string[]) => lines.map(text => ({ type: "paragraph", content: [{ type: "text", text }] }));
  const lost = (was: string, ...now: string[]) => lostInRewording(p(was), p(...now)).length > 0;

  it.each([
    ["the permission and the prohibition change places", "允许内部使用；不得对外共享", "不得内部使用；允许对外共享"],
    ["the same inside one sentence", "允许内部使用，不得对外共享。", "不得内部使用，允许对外共享。"],
    ["each condition gets the other's duty", "如果失败，必须回滚；如果成功，必须发布。", "如果成功，必须回滚；如果失败，必须发布。"],
    ["a condition is left out", "如果失败，必须回滚。", "必须回滚。"],
    ["an exception is dropped", "可以外发，客户名单除外。", "可以外发，客户名单照发。"],
    ["who does it to whom is turned round", "允许甲方访问乙方。", "允许乙方访问甲方。"],
    ["a comparison is turned round", "BM25 优于向量检索。", "向量检索优于 BM25。"],
    ["before becomes after", "发布前验收。", "发布后验收。"],
    ["more becomes less", "延迟低于 5 毫秒。", "延迟高于 5 毫秒。"],
    ["a doubt becomes a fact", "大概需要三周。", "需要三周。"],
    ["a duty becomes a choice", "每次必须审核。", "每次可以审核。"],
    ["it is stopped", "内部使用这套评测。", "停止内部使用这套评测。"],
    ["a number is only a part of another", "保留 12 条基线。", "保留 120 条基线。"],
    ["a name is only a part of another", "服务用 go 写。", "服务用 google 写。"],
    ["a question becomes a statement", "预算 10 万？", "预算 10 万。"],
    ["a question becomes a statement, half width", "预算 10 万?", "预算 10 万"],
    ["a statement becomes a question", "预算 10 万。", "预算 10 万？"],
    ["the question goes to the other sentence", "预算 10 万？工期三周。", "预算 10 万。工期三周？"],
    ["somebody more is allowed", "只允许甲读取", "只允许甲和乙读取"],
    ["somebody more is allowed, listed", "只允许甲读取。", "只允许甲、乙读取。"],
    ["somebody more is allowed in a clause beside it", "只允许甲读取。", "只允许甲读取，乙也可以。"],
    ["somebody more is allowed in a sentence after it", "只允许甲读取。", "只允许甲读取。乙同样读取。"],
    ["somebody more is named without a word of leave", "甲负责审核。", "甲负责审核，以及乙。"],
    ["the condition is made wider", "如果失败，必须回滚。", "如果失败或超时，必须回滚。"],
    ["a condition is put before a duty", "必须保留 3 条基线。", "评测时必须保留 3 条基线作为对照。"],
    ["a duty is joined to more", "如果失败，必须回滚。", "发布按灰度进行，如果失败，必须回滚，并记录原因。"],
    ["an exception is added", "不得对外共享。", "不得对外共享。客户除外。"],
    ["somebody more is allowed in English", "Only Alice may read it.", "Only Alice and Bob may read it."],
    ["the same in a sentence after it", "Only Alice may read it.", "Only Alice may read it. Bob reads it as well."],
    ["a condition is made wider in English", "Publish if approved.", "Publish if approved or requested."],
    ["a question in English becomes a statement", "Budget is 10?", "Budget is 10."],
    ["an English doubt is dropped", "It might take 3 weeks. Alice owns it.", "It takes 3 weeks. Alice owns it."],
    ["what comes after two steps comes after one", "The manager must approve. The owner must countersign. After that, publish.", "The manager must approve. After that, publish. The owner must countersign."],
    ["the same in Chinese", "经理必须批准。业主必须会签。之后发布。", "经理必须批准。之后发布。业主必须会签。"],
    ["two steps nobody called steps change places", "甲审核方案。乙发布方案。", "乙发布方案。甲审核方案。"],
    ["two duties change places", "必须保留日志。必须通知客户。", "必须通知客户。必须保留日志。"],
    ["first and then change places", "先导出数据。再清空旧表。", "再清空旧表。先导出数据。"],
    ["a sentence comes between one and what points at it", "评测用旧数据集。它由定小组维护。", "评测用旧数据集。排序用新数据集。它由定小组维护。"],
    ["something is put before what points back", "因此用 BM25。", "召回延迟是 5 毫秒。因此用 BM25。"],
    ["a label in front says what the passage did not", "因此用 BM25。", "延迟达标：因此用 BM25。"],
    ["a condition and its consequence are parted", "如果评测失败。必须回滚。必须通知客户。", "如果评测失败。必须通知客户。必须回滚。"],
    ["what is said twice is said once", "预算 10 万。工期三周。预算 10 万。", "预算 10 万。工期三周。"],
    ["what is said once is said twice", "预算 10 万。工期三周。", "预算 10 万。工期三周。预算 10 万。"],
    ["a duty said twice is said once", "必须保留日志。必须保留日志。", "必须保留日志。"],
    ["a step is put before the first, as if a label", "先审批。再会签。最后发布。", "审批。先审批。再会签。最后发布。"],
    ["a step is put before the first behind a colon", "先审批。再会签。最后发布。", "审批：先审批。再会签。最后发布。"],
    ["a step is put after the last", "先审批。再会签。最后发布。", "先审批。再会签。最后发布。会签。"],
    ["a step is put between two", "先审批。再会签。最后发布。", "先审批。再会签。会签。最后发布。"],
    ["a step is left out", "先审批。再会签。最后发布。", "先审批。最后发布。"],
    ["a step is done by more", "先审批。再会签。最后发布。", "经理先审批。再会签。最后发布。"],
    ["a step is put before the first in English", "Approve first. Then countersign. Finally publish.", "Approve. Approve first. Then countersign. Finally publish."],
    ["the same behind a colon", "Approve first. Then countersign. Finally publish.", "Approve: approve first. Then countersign. Finally publish."],
    ["a step is put after the last in English", "Approve first. Then countersign. Finally publish.", "Approve first. Then countersign. Finally publish. Countersign."],
    ["a step is put between two in English", "Approve first. Then countersign. Finally publish.", "Approve first. Then countersign. Countersign. Finally publish."],
    ["a step is left out in English", "Approve first. Then countersign. Finally publish.", "Approve first. Finally publish."],
    ["a step is done by more in English", "Approve first. Then countersign.", "Alice and Bob approve first. Then countersign."],
    ["a label is a verb nobody listed", "先灰度百分之五。", "灰度：先灰度百分之五。"],
    ["more is added in the sentence of a step", "先灰度百分之五。", "先灰度百分之五，再观察两天。"],
    ["something is added after steps in their order", "甲审核方案。乙发布方案。", "甲审核方案。乙发布方案。缓存用 Redis。"],
    ["a word without a colon stands before a plain passage that a step now follows", "召回用 BM25。", "召回。召回用 BM25。之后发布。"],
    ["a step stands before a plain passage", "召回用 BM25。", "审批：召回用 BM25。"],
  ])("keeps the original when %s", (_name, was, now) => expect(lost(was, now)).toBe(true));

  it("keeps the order of a numbered list, whatever its lines say", () => {
    const list = (type: string, ...items: string[]) => [{ type, content: items.map(value => ({ type: "listItem", content: p(value) })) }];
    expect(lostInRewording(list("orderedList", "召回用 BM25", "排序用交叉编码器"), list("orderedList", "排序用交叉编码器", "召回用 BM25"))).not.toEqual([]);
    expect(lostInRewording(list("orderedList", "召回用 BM25", "排序用交叉编码器"), list("orderedList", "召回用 BM25", "排序用交叉编码器", "缓存用 Redis"))).not.toEqual([]);
    expect(lostInRewording(list("bulletList", "召回用 BM25", "排序用交叉编码器"), list("bulletList", "排序用交叉编码器", "召回用 BM25"))).toEqual([]);
  });

  it.each([
    ["it holds one step more", "先审批。再会签。最后发布。", ["先审批。再会签。最后发布。", "来源：会签。"]],
    ["it turns the steps round", "先审批。再会签。最后发布。", ["先审批。再会签。最后发布。", "来源：改为直接发布。"]],
    ["it stands before the steps", "先审批。再会签。", ["来源：审批。", "先审批。再会签。"]],
    ["it looks like the server's own", "先审批。再会签。", ["先审批。再会签。", "来源：项目会话 · 2026-12-20 · 决定（1 条记录）"]],
    ["it is the last sentence of a paragraph", "先审批。再会签。", ["先审批。再会签。来源：会签。"]],
    ["it is said in English", "Approve first. Then publish.", ["Approve first. Then publish.", "Source: countersign."]],
    ["it follows a plain passage", "召回用 BM25。", ["召回用 BM25。", "来源：改为直接发布。"]],
    ["a date is only in it", "9 月 3 日验收。", ["已验收。", "来源：确认 · 9 月 3 日验收。"]],
    ["a conclusion is only in it", "用 BM25。", ["召回定了。", "来源：用 BM25。"]],
    ["a whole plain sentence is only in it", "召回用 BM25。预算 10 万。", ["召回用 BM25。", "来源：预算 10 万。"]],
    ["the same behind a half-width colon", "召回用 BM25。预算 10 万。", ["召回用 BM25。", "来源: 预算 10 万。"]],
    ["the same in English", "Recall uses BM25. Budget is 10.", ["Recall uses BM25.", "Source: Budget is 10."]],
    ["a number follows its colon", "召回用 BM25。", ["召回用 BM25。", "来源：2026年会签。"]],
    ["a number follows its half-width colon", "召回用 BM25。", ["召回用 BM25。", "来源:2026年会签。"]],
    ["a full-width number follows it", "召回用 BM25。", ["召回用 BM25。", "来源：２０２６年会签。"]],
    ["spaces stand around the colon", "召回用 BM25。", ["召回用 BM25。", "来源 ： 2026年会签。"]],
    ["it is numbered", "召回用 BM25。", ["召回用 BM25。", "来源 2：2026年会签。"]],
    ["it is in brackets", "召回用 BM25。", ["召回用 BM25。", "（来源）：2026年会签。"]],
    ["it says which in brackets", "召回用 BM25。", ["召回用 BM25。", "来源（评审会）：2026年会签。"]],
    ["a number follows it in English", "Recall uses BM25.", ["Recall uses BM25.", "Source:2026 countersign."]],
    ["the same in full width", "Recall uses BM25.", ["Recall uses BM25.", "Sources：2026 countersign."]],
    ["it is said within the sentence", "召回用 BM25。", ["召回用 BM25，来源:2026年会签。"]],
    ["a number is only in it", "召回用 BM25。2026 年预算 10 万。", ["召回用 BM25。", "来源：2026 年预算 10 万。"]],
    ["the same within a sentence", "召回用 BM25。2026 年预算 10 万。", ["召回用 BM25，来源：2026 年预算 10 万。"]],
    ["the same number is only in it in English", "Recall uses BM25. 10 is the budget.", ["Recall uses BM25.", "Source:10 is the budget."]],
    ["it follows steps", "先审批。再会签。", ["先审批。再会签。", "来源：2026年会签。"]],
    ["the paragraph before it has no full stop", "Recall uses BM25", ["Recall uses BM25", "Source:2026 countersign."]],
    ["the same after a blank line", "Recall uses BM25", ["Recall uses BM25", "", "  Sources: 2026 countersign."]],
    ["the same in Chinese", "召回用 BM25", ["召回用 BM25", "来源:2026年会签。"]],
    ["its number stands a line below it", "召回用 BM25。", ["召回用 BM25。", "来源", "2：2026年会签。"]],
    ["it is numbered in English", "Recall uses BM25", ["Recall uses BM25", "Source 2: countersign."]],
    ["it is numbered right before a number", "Recall uses BM25", ["Recall uses BM25", "Source 2:2026 countersign."]],
  ])("takes nothing the new text gives as a source, and passes over none of it, when %s", (_name, was, now) => expect(lost(was, ...now)).toBe(true));

  it("keeps a source a person named as they named it", () => {
    expect(lost("召回用 BM25。来源：评审记录。", "召回就用 BM25。来源：评审记录。")).toBe(false);
    expect(lost("召回用 BM25。来源：评审记录。", "召回就用 BM25。")).toBe(true);
    expect(lost("召回用 BM25。来源：评审记录。", "召回就用 BM25。来源：会议记录。")).toBe(true);
    expect(lost("来源数据保留三份。", "来源数据就保留三份。")).toBe(false);
    expect(lost("召回用 BM25。来源：2026年评审。", "召回就用 BM25。来源:２０２６年评审。")).toBe(false);
    expect(lost("召回用 BM25，来源：2026年评审。", "召回就用 BM25，来源：2026年评审。")).toBe(false);
    expect(lost("召回用 BM25。来源：2026年评审。", "召回就用 BM25。来源：2025年评审。")).toBe(true);
    expect(lost("Recall uses BM25. Source:2026 workshop.", "Recall uses the BM25. Source: 2026 workshop.")).toBe(false);
    expect(lost("Recall uses BM25\nSource:2026 workshop.", "Recall uses the BM25\nSource: 2026 workshop.")).toBe(false);
    expect(lost("The data source: 3 tables.", "The data source: the 3 tables.")).toBe(false);
  });

  describe("a source broken into lines", () => {
    const text = (value: string) => ({ type: "text", text: value }), item = (value: string) => ({ type: "listItem", content: p(value) });
    /** Lines, as each kind of block has them. */
    const kinds: Array<[string, (...lines: string[]) => Array<Record<string, unknown>>]> = [
      ["paragraphs", p],
      ["items of a list", (...lines) => [{ type: "bulletList", content: lines.map(item) }]],
      ["hard breaks", (...lines) => [{ type: "paragraph", content: lines.flatMap((line, i) => i ? [{ type: "hardBreak" }, text(line)] : [text(line)]) }]],
      ["hard breaks within an item", (...lines) => [{ type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: lines.flatMap((line, i) => i ? [{ type: "hardBreak" }, text(line)] : [text(line)]) }] }] }]],
      ...["\n", "\r\n", " \n\n  ", "\u2028", "\u2029"].map(end => [`${JSON.stringify(end)} in the text`, (...lines: string[]) => p(lines.join(end))] as [string, (...lines: string[]) => Array<Record<string, unknown>>]),
    ];
    /** These parts with a line's end at every choice of the places between them. */
    const broken = (...parts: string[]) => Array.from({ length: 2 ** (parts.length - 1) }, (_, at) => parts.reduce<string[]>((lines, part, i) => i && !(at & (1 << (i - 1))) ? [...lines.slice(0, -1), lines.at(-1)! + part] : [...lines, part], []));
    const chinese = [["来源", "：", "2026年会签。"], ["来源", ":", "2026年会签。"], ["来源", "（评审会）", "：", "2026年会签。"], ["来源（评审", "会）", "：会签。"], ["（来源", "）", "：", "会签。"], ["来源", " 2", "：", "2026年会签。"]];
    const english = [["Source", ":", "2026 countersign."], ["Sources", " (workshop)", ":", "2026 countersign."], ["Source", " 2", ":", "countersign."]];

    it.each(kinds)("is found wherever %s break it, and only as a source", (_kind, lines) => {
      for (const [said, all] of [["召回用 BM25。", chinese], ["召回用 BM25", chinese], ["Recall uses BM25.", english], ["Recall uses BM25", english]] as const) for (const parts of all) for (const source of broken(...parts)) {
        const lost = lostInRewording(lines(said), lines(said, ...source));
        expect(lost.some(item => /^(?:来源|source)(?:，|$)/u.test(item)), JSON.stringify(source)).toBe(true);
        // The same lines under another word are one more thing said behind a plain passage, which may be: it is the source that is refused.
        const other = source.map(line => line.replace("来源", "备注").replace(/Sources?/u, "Remark"));
        expect(lostInRewording(lines(said), lines(said, ...other)), JSON.stringify(other)).toEqual([]);
      }
    });

    it.each(kinds)("is the same source wherever %s break it, and none with something else in it", (_kind, lines) => {
      const was = lines("召回用 BM25。", "来源（评审会）：2026年评审。"), plain = lines("召回用 BM25。", "来源：评审记录。");
      for (const source of broken("来源", "（评审会）", "：", "2026年评审。")) {
        expect(lostInRewording(was, lines("召回就用 BM25。", ...source)), JSON.stringify(source)).toEqual([]);
        expect(lostInRewording(lines("召回用 BM25。", ...source), was), JSON.stringify(source)).toEqual([]);
      }
      for (const source of broken("来源", "（评审会）", "：", "2025年评审。")) expect(lostInRewording(was, lines("召回就用 BM25。", ...source)), JSON.stringify(source)).not.toEqual([]);
      for (const source of broken("来源", "：", "评审记录。")) expect(lostInRewording(plain, lines("召回就用 BM25。", ...source)), JSON.stringify(source)).toEqual([]);
      // What is put behind the label takes the place of what the passage named, however the lines fall.
      expect(lostInRewording(lines("召回用 BM25。", "来源：", "评审记录。"), lines("召回用 BM25。", "来源：", "缓存用 Redis。", "评审记录。"))).not.toEqual([]);
    });

    it("leaves plain lines and the numbers in them as they are", () => {
      for (const [, lines] of kinds) {
        expect(lostInRewording(lines("来源数据保留三份。", "例会 10:30 开。"), lines("例会就 10:30 开。", "来源数据保留三份。"))).toEqual([]);
        expect(lostInRewording(lines("来源数据保留三份。", "例会 10:30 开。"), lines("例会 10:45 开。", "来源数据保留三份。"))).not.toEqual([]);
        expect(lostInRewording(lines("The data source: 3 tables.", "Budget is 10."), lines("Budget is 10.", "The data source: 3 tables."))).toEqual([]);
        expect(lostInRewording(lines("召回用 BM25。", "来源 10:30 评审。"), lines("召回就用 BM25。", "来源 10:", "30 评审。"))).not.toEqual([]);
      }
    });
  });

  it("reads a hard break as the end of a line", () => {
    const rows = (...lines: string[]) => [{ type: "paragraph", content: lines.flatMap((line, i) => [...(i ? [{ type: "hardBreak" }] : []), { type: "text", text: line }]) }];
    expect(lostInRewording(rows("召回用 BM25", "排序用交叉编码器"), p("召回用 BM25。排序就用交叉编码器。"))).toEqual([]);
    expect(lostInRewording(rows("Recall uses BM25", "Budget is 10"), rows("Budget is 10", "Recall uses BM25"))).toEqual([]);
    expect(lostInRewording(rows("Recall uses BM25", "Budget is 10"), rows("Recall uses BM25", "Budget is 12"))).not.toEqual([]);
  });

  it("leaves the numbers beside a source label as they are", () => {
    for (const [was, now] of [["来源 10:30 评审。", "来源 10: 30 评审。"], ["来源 10:30 评审。", "来源 10 : 30 评审。"], ["来源 10：30 评审。", "来源 10： 30 评审。"], ["来源 10: 30 评审。", "来源 10:30 评审。"], ["来源 10:30 评审。", "来源 10:45 评审。"], ["来源：10:30 评审。", "来源：10: 30 评审。"], ["Source 10:30 workshop.", "Source 10: 30 workshop."]] as const) {
      expect(lost(was, now), `${was} → ${now}`).toBe(true);
      expect(lost(`召回用 BM25。${was}`, `召回就用 BM25。${now}`), `${was} → ${now}`).toBe(true);
      expect(lost(`召回用 BM25。${was}`, `召回就用 BM25。${was}`), was).toBe(false);
    }
    expect(lost("来源 10:30 评审。", "来源 １０：３０ 评审。")).toBe(false);
  });

  it("still reads a colon or comma inside a number as part of it", () => {
    expect(lost("例会 10:30 开。预算 1,200 元。", "预算 1,200 元。例会就 10:30 开。")).toBe(false);
    expect(lost("例会 10:30 开。", "例会 10:45 开。")).toBe(true);
    expect(lost("The data source: 3 tables. Budget is 10.", "Budget is 10. The data source: 3 tables.")).toBe(false);
  });

  it("neither strikes a step out nor brings back one that was", () => {
    const step = (text: string, strike = false) => [{ type: "paragraph", content: [{ type: "text", text, ...(strike ? { marks: [{ type: "strike" }] } : {}) }] }];
    expect(lostInRewording(step("先审批。"), step("先审批。", true))).not.toEqual([]);
    expect(lostInRewording(step("先审批。", true), step("先审批。"))).not.toEqual([]);
    expect(lostInRewording(step("先审批。", true), step("先审批。", true))).toEqual([]);
  });

  it.each([
    ["something is added after it", "召回用 BM25。", "召回用 BM25，已在 9 月验收。"],
    ["another sentence is added to a plain one", "召回用 BM25。", "召回用 BM25。只有评测通过才发布。"],
    ["a question stays one", "预算 10 万？工期三周。", "预算是 10 万？工期三周。"],
    ["a permission is said again in the same words", "只允许甲读取；不得对外共享。", "只允许甲读取。不得对外共享。"],
    ["the same in English", "Only Alice may read it. Bob writes the report.", "Only Alice may read. Bob writes the report."],
    ["only filler changes", "召回的基线是 BM25。", "召回基线就是 BM25。"],
    ["plain statements change places", "召回用 BM25。预算 10 万。工期三周。", "工期三周。召回用 BM25。预算 10 万。"],
    ["the same in English", "Recall uses BM25. Budget is 10.", "Budget is 10. Recall uses BM25."],
    ["plain statements are joined in one", "召回用 BM25。预算 10 万。工期三周。", "预算 10 万，工期三周，召回用 BM25。"],
    ["steps are cut into sentences another way", "经理必须批准；业主必须会签。之后发布。", "经理必须批准。业主必须会签；之后发布。"],
    ["a label naming what it is about stands in front of a plain passage", "召回用 BM25。", "召回：召回用 BM25，发布前再比较。"],
    ["steps are said again as they were", "先审批。再会签。最后发布。", "先审批；再会签；最后发布。"],
    ["the same in English", "Approve first. Then countersign. Finally publish.", "Approve first; then countersign; finally publish."],
  ])("rewords when %s", (_name, was, now) => expect(lost(was, now)).toBe(false));
});

describe("exactly the document named", () => {
  const doc = (slot_code: string, title: string, over: object = {}) => ({ note_id: `n-${title}`, slot_code, title, group_number: 1, status: "active" as const, collection_id: null as string | null, ...over });
  const plain = doc("11", "11. 召回：召回基线方案选择"), second = doc("11", "11. 召回 V2：召回基线方案选择"), dated = doc("P", "260312-召回：召回基线方案选择");
  const wish = (title: string, existing = [plain, second, dated]) => allocateDocument(readRequestedTitle(title, "记录", true), { existing, usable: () => true, group: 1 });

  it("a version, a numbered document and a dated one are each only themselves, whatever order they are stored in", () => {
    for (const existing of [[plain, second, dated], [dated, second, plain]]) {
      expect(wish("11. 召回 V2：召回基线方案选择", existing)).toMatchObject({ kind: "existing", doc: second });
      expect(wish("11. 召回：召回基线方案选择", existing)).toMatchObject({ kind: "existing", doc: plain });
      expect(wish("260312-召回：召回基线方案选择", existing)).toMatchObject({ kind: "existing", doc: dated });
    }
    expect(wish("召回：召回基线方案选择", [dated])).toMatchObject({ kind: "new", title: { form: "numbered", slot: "11" } });
    expect(wish("260313-召回：召回基线方案选择")).toMatchObject({ kind: "new", title: { form: "parallel", date: "260313" } });
    expect(wish("11. 召回 V3：召回基线方案选择")).toMatchObject({ kind: "new", title: { slot: "11", version: 3 } });
    expect(wish("11. 召回 V2：召回基线方案选择", [plain])).toMatchObject({ kind: "new", title: { slot: "11", version: 2 } });
  });

  it("knows only real days", () => {
    for (const day of ["260231", "250229", "260431", "261301", "260100"]) expect(parseWorkDocTitle(`${day}-召回：召回基线方案选择`)).toEqual({ ok: false, reason: "invalid_date" });
    for (const day of ["240229", "260228", "261231"]) expect(parseWorkDocTitle(`${day}-召回：召回基线方案选择`)).toMatchObject({ ok: true, date: day });
  });

  it("an id does not reach past the directory named with it", () => {
    const other = doc("11", "11. 合同：合同条款与价格", { collection_id: "c1" });
    expect(resolveDocument([plain, other], other.note_id, null)).toEqual({ problem: "document_elsewhere", candidates: [other] });
    expect(resolveDocument([plain, other], plain.note_id, "c1")).toEqual({ problem: "document_elsewhere", candidates: [plain] });
    expect(resolveDocument([plain, other], "n-unknown", "c1")).toEqual({ problem: "document_not_found", candidates: [] });
    expect(resolveDocument([plain, other], other.note_id, "c1")).toEqual({ doc: other });
    expect(resolveDocument([plain, other], other.note_id)).toEqual({ doc: other });
  });

  describe("an earlier one that gave its place away", () => {
    const old = doc("00", "00. 顶层：旧版索引与阅读协议", { group_number: null, superseded: true }), now = doc("00", "00. 总纲：项目目标与依赖关系", { group_number: null });
    const lead = doc("10", "10. 召回：召回一组的综述", { superseded: true }), present = doc("10", "10. 统领：本组的综述与导读");
    const elsewhere = doc("12", "12. 索引：旧版索引与阅读协议的说明", { collection_id: "c1" }), similar = doc("13", "13. 记录：00. 顶层：旧版索引与阅读协议 的变更");
    const all = [old, now, lead, present, elsewhere, similar];

    it("is only reached by its id", () => {
      for (const directory of [undefined, null]) {
        expect(resolveDocument(all, old.note_id, directory)).toEqual({ doc: old });
        for (const name of [old.title, "顶层", "00 顶层", "00顶层", "旧版索引与阅读协议", "顶层：旧版索引与阅读协议"]) expect(resolveDocument(all, name, directory), name).toMatchObject({ problem: "document_superseded", candidates: [now, old] });
        for (const name of [lead.title, "召回", "召回一组"]) expect(resolveDocument(all, name, directory), name).toMatchObject({ problem: "document_superseded", candidates: [present, lead] });
        for (const name of ["00", now.title, "总纲"]) expect(resolveDocument(all, name, directory), name).toEqual({ doc: now });
        for (const name of ["10", present.title, "统领"]) expect(resolveDocument(all, name, directory), name).toEqual({ doc: present });
      }
    });

    it("does not stand in for the present one while that is away", () => {
      const without = [old, lead, elsewhere, similar];
      for (const name of ["00", old.title, "顶层"]) expect(resolveDocument(without, name), name).toMatchObject({ problem: "document_superseded", candidates: [old] });
      for (const name of ["10", lead.title]) expect(resolveDocument(without, name), name).toMatchObject({ problem: "document_superseded", candidates: [lead] });
      expect(resolveDocument(without, now.title)).toMatchObject({ problem: "document_not_found" });
      expect(resolveDocument(without, old.note_id)).toEqual({ doc: old });
    });

    it("of another directory is not looked for among the like ones here, and one name of both is the present one's", () => {
      const theirs = doc("00", "00. 顶层：蓝鲸谈判的索引", { collection_id: "c1", superseded: true }), after = doc("00", "00. 总纲：蓝鲸谈判的目标", { collection_id: "c1" }), near = doc("14", "14. 摘录：00. 顶层：蓝鲸谈判的索引 摘录");
      expect(resolveDocument([now, near, theirs, after], theirs.title)).toMatchObject({ problem: "document_superseded", candidates: [after, theirs] });
      expect(resolveDocument([now, near, theirs, after], "00", "c1")).toEqual({ doc: after });
      const same = doc("00", theirs.title, { collection_id: "c1" });
      expect(resolveDocument([now, theirs, { ...same, note_id: "same" }], theirs.title)).toMatchObject({ doc: { note_id: "same" } });
    });

    it("a present one called exactly that, in whatever directory, comes before what is only like it", () => {
      const whale = doc("00", "00. 顶层：蓝鲸项目的旧索引", { group_number: null, superseded: true }), exact = doc("11", "11. 蓝鲸：谈判目标与底线", { collection_id: "c1" }), like = doc("12", "12. 记录：蓝鲸来信的摘录");
      for (const docs of [[whale, now, exact], [whale, now, like, exact], [exact, like, now, whale]]) {
        for (const name of ["蓝鲸", "11 蓝鲸", exact.title]) expect(resolveDocument(docs, name), name).toEqual({ doc: exact });
        expect(resolveDocument(docs, "蓝鲸", "c1")).toEqual({ doc: exact });
        // Its own name still means the earlier one, and is looked for nowhere else.
        expect(resolveDocument(docs, whale.title)).toMatchObject({ problem: "document_superseded", candidates: [now, whale] });
      }
      // Where the main documents are named, only they are looked through.
      expect(resolveDocument([whale, now, exact], "蓝鲸", null)).toMatchObject({ problem: "document_superseded", candidates: [now, whale] });
      expect(resolveDocument([whale, now, like, exact], "蓝鲸", null)).toEqual({ doc: like });
      // One called so in the main documents is the one; two elsewhere are nobody's to choose between.
      const here = doc("13", "13. 蓝鲸：主目录里的说明"), other = { ...exact, note_id: "n-other", collection_id: "c2" };
      expect(resolveDocument([whale, now, exact, here], "蓝鲸")).toEqual({ doc: here });
      expect(resolveDocument([whale, now, like, exact, other], "蓝鲸")).toEqual({ problem: "document_ambiguous", candidates: [exact, other] });
      // An earlier one called exactly that is not passed over for another directory's; one no longer in use is no answer before a like one in use.
      const short = doc("00", "00. 蓝鲸：旧版的项目总览", { group_number: null, superseded: true });
      expect(resolveDocument([short, now, exact], "蓝鲸")).toMatchObject({ problem: "document_superseded", candidates: [now, short] });
      expect(resolveDocument([now, like, { ...exact, status: "deprecated" as const }], "蓝鲸")).toEqual({ doc: like });
    });

    it("a whole title is that document's, whichever other has it as a part of its own", () => {
      const quoting = doc("13", `13. 记录：${old.title}`), later = { ...quoting, collection_id: "c1", note_id: "n-later" };
      for (const docs of [[old, now, quoting], [quoting, now, old]]) for (const directory of [undefined, null]) {
        for (const name of [old.title, "00 顶层 旧版索引与阅读协议", "顶层：旧版索引与阅读协议"]) expect(resolveDocument(docs, name, directory), name).toMatchObject({ problem: "document_superseded", candidates: [now, old] });
        for (const name of [quoting.title, `记录：${old.title}`, "13", "记录", quoting.note_id]) expect(resolveDocument(docs, name, directory), name).toEqual({ doc: quoting });
        expect(resolveDocument(docs, old.note_id, directory)).toEqual({ doc: old });
      }
      expect(resolveDocument([old, quoting], old.title)).toMatchObject({ problem: "document_superseded", candidates: [old] });
      expect(resolveDocument([old, now, later], old.title)).toMatchObject({ problem: "document_superseded", candidates: [now, old] });
      // In the directory named there is no earlier one of that name: there it is the present one's own part.
      expect(resolveDocument([old, now, later], old.title, "c1")).toEqual({ doc: later });

      // The other way round: an earlier one's part is no other document's whole title.
      const present = doc("11", "11. 召回：召回基线方案选择"), earlier = doc("00", `00. 记录：${present.title}`, { group_number: null, superseded: true }), away = { ...present, collection_id: "c1" };
      for (const target of [present, away]) for (const name of [present.title, "召回：召回基线方案选择"]) expect(resolveDocument([earlier, now, target], name), name).toEqual({ doc: target });
      // A present one's whole title elsewhere comes before a main document's part, and two of one title stay nobody's to choose.
      expect(resolveDocument([doc("14", `14. 摘录：${present.title}`), away], present.title)).toEqual({ doc: away });
      expect(resolveDocument([earlier, now, present, { ...present, note_id: "n-twin" }], present.title)).toMatchObject({ problem: "document_ambiguous" });
      expect(resolveDocument([now, doc("14", "14. 摘录：蓝鲸谈判的要点"), doc("15", "15. 纪要：蓝鲸谈判的要点")], "蓝鲸谈判的要点")).toMatchObject({ problem: "document_ambiguous" });
    });

    it("two present ones of one number stay nobody's to choose between", () => {
      const twin = { ...now, note_id: "twin" };
      expect(resolveDocument([old, now, twin], "00")).toMatchObject({ problem: "document_ambiguous", candidates: [now, twin] });
      expect(resolveDocument([old, now, twin], now.title)).toMatchObject({ problem: "document_ambiguous" });
    });
  });
});
