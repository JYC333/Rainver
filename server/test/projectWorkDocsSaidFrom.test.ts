import { describe, expect, it } from "vitest";
import { apartFromMail, saidIn, specifics, takesUp } from "../src/modules/projectWorkDocs/saidFrom.js";

describe("what words tell of where they come from", () => {
  it.each([
    ["预算18万", ["180000"]], ["预算十八万", ["180000"]], ["预算 180,000 元", ["180000"]], ["报 18w", ["180000"]], ["$20k", ["20000"]],
    ["降三成", ["30%"]], ["百分之三十", ["30%"]], ["9 月 3 日交付", ["9月", "3日"]], ["2026-09-03 交付", ["9月", "3日"]], ["分三期付", ["3期"]],
    ["2026 年", []], ["BM25 和 v2.1、gpt-4", []], ["验收标准改成三轮", []], ["11、12 篇", []], ["十分重要，千万别忘，万一出错", []], ["用 API 更新项目文档", []],
  ])("reads the amounts and dates of %s", (text, found) => expect([...specifics(text)].sort()).toEqual([...found].sort()));

  it.each([
    ["谈判不低于三百八十万。", "底价是 380 万"], ["给 Acme 的条件先不变", "Acme 要换供应商"], ["最低成交价别往外说", "最低成交价还没定"], ["那就换人吧", "换人"],
  ])("%s takes up %s", (text, other) => expect(takesUp(text, other)).toBe(true));

  it.each([
    ["项目文档需要补充目录", "底价 380 万，项目文档也要更新"], ["2026 年的计划下周定", "2026 年底价 380 万"], ["API 先出初稿", "用 API 查到对方的底价"], ["验收人选定小组轮值。", "底价是 380 万"],
    ["服务用 go 写", "google 在谈收购"],
  ])("%s does not take up %s", (text, other) => expect(takesUp(text, other)).toBe(false));

  it("a sentence after a confidential mail stands by itself unless it passes something on or states what nobody had", () => {
    const mail = { before: ["评测集先取 200 条。"], replies: ["对方希望九月底前换掉检索供应商。"] };
    for (const held of ["预算18万。", "预算十八万。", "对方只肯分两期。", "信里提到要换人。", "九月底前换掉检索供应商就行。", "交付定在 9 月。"]) expect(apartFromMail(held, mail), held).toBe(false);
    for (const free of ["评测集改取 200 条。", "验收人选定小组轮值。", "用 API 更新项目文档。", "2026 年的路线图下周再排。", "召回改用 BM25。", "邮件解析模块拆成两步。"]) expect(apartFromMail(free, mail), free).toBe(true);
  });

  it("a name is found only as itself", () => {
    expect(saidIn("服务用 go 写。", ["服务用 google 写。"])).toBe(false);
    expect(saidIn("服务用 go 写。", ["我们决定服务用 Go 写，先这样。"])).toBe(true);
  });
});
