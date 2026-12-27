import { describe, expect, it } from "vitest";
import { noteRecallTopicTerms } from "../src/modules/agents/noteRecallTerms.js";
import { fitRecallRead, planRecallPassage, recallUnits, type RecallPassagePlan } from "../src/modules/agents/noteRecallPassage.js";

// Synthetic text only. Evidence is scored per excerpt, never across a join.
const BUDGET = 800;
const MAX = 3;
const zhFiller = "展厅本周完成设备清点，维护时间另行通知。".repeat(55);
const enFiller = "Weekly facilities log: badge readers serviced and the loading dock swept. ".repeat(16);

function plan(text: string, question: string): RecallPassagePlan {
  return planRecallPassage(text, noteRecallTopicTerms(question), BUDGET, MAX);
}
function excerptTexts(text: string, result: RecallPassagePlan) {
  return result.excerpts.map(range => text.slice(range.start, range.end));
}
/** Every phrase must lie inside a single excerpt. */
function missing(text: string, result: RecallPassagePlan, evidence: string[]) {
  const parts = excerptTexts(text, result);
  return evidence.filter(phrase => !parts.some(part => part.includes(phrase)));
}
function expectWellFormed(text: string, result: RecallPassagePlan) {
  expect(result.excerpts.length).toBeGreaterThan(0);
  expect(result.excerpts.length).toBeLessThanOrEqual(MAX);
  expect(result.primary).toBeLessThan(result.excerpts.length);
  let total = 0;
  let previousEnd = -1;
  for (const { start, end } of result.excerpts) {
    expect(start).toBeGreaterThan(previousEnd);
    expect(end).toBeGreaterThanOrEqual(start);
    expect(end).toBeLessThanOrEqual(text.length);
    total += end - start;
    previousEnd = end;
  }
  expect(total).toBeLessThanOrEqual(BUDGET);
}

describe("automatic Note recall topic terms", () => {
  it("drops question and discourse words and keeps generic follow-ups empty", () => {
    expect(noteRecallTopicTerms("为什么讨论中希望给导览和收藏独立页面？")).not.toContain("为什么");
    for (const followUp of ["好的，继续", "继续按你刚才的方案修改", "确认，开始吧", "Sounds good, proceed.", "Why was it?"]) {
      expect(noteRecallTopicTerms(followUp)).toEqual([]);
    }
  });

  it("puts identifier-like words first, then longer words, in question order", () => {
    expect(noteRecallTopicTerms("checklist for the OrchidRelay handover in Zone7")).toEqual(
      ["orchidrelay", "zone7", "checklist", "handover"]);
    expect(noteRecallTopicTerms("a b " + Array.from({ length: 20 }, (_, i) => "topicword" + String.fromCharCode(97 + i)).join(" ")))
      .toHaveLength(12);
  });
});

describe("automatic Note recall passage plan", () => {
  it("prefers the paragraph covering more of the topic over a lone generic word", () => {
    const text = "导览和收藏保留独立页面，方便访客在断网时单独使用。两者共享展品档案，避免产生两份互不相通的历史。\n\n"
      + zhFiller + "\n\n讨论记录：为什么要更换照明？希望减少耗电。";
    const result = plan(text, "为什么讨论中希望给导览和收藏独立页面，却又担心过早拆成独立应用？");
    expectWellFormed(text, result);
    expect(result.matched).toBe(true);
    expect(result.excerpts[result.primary]!.start).toBe(0);
    expect(missing(text, result, ["断网时单独使用", "避免产生两份互不相通的历史"])).toEqual([]);
  });

  it("brings evidence split across a long Note in separate excerpts", () => {
    const text = "AmberSignal 现行规则为按批次放行。" + zhFiller + "AmberSignal 限制仅适用于团体票。";
    const result = plan(text, "AmberSignal");
    expectWellFormed(text, result);
    expect(result.excerpts.length).toBe(2);
    expect(missing(text, result, ["按批次放行", "仅适用于团体票"])).toEqual([]);
    for (const part of excerptTexts(text, result)) expect(part.toLowerCase()).toContain("ambersignal");
  });

  it("keeps a decision and its applicability condition together in another domain", () => {
    const text = "Decision: invoices keep the write-through cache because auditors require immediate consistency.\n\n"
      + enFiller + "\n\nThe write-through rule applies only while invoice traffic stays below ten thousand per hour.";
    const result = plan(text, "Why do invoices stay on write-through caching, and under what limit does that rule hold?");
    expectWellFormed(text, result);
    expect(missing(text, result, ["auditors require immediate consistency", "below ten thousand per hour"])).toEqual([]);
  });

  it("keeps a short paragraph whole around a lone hit", () => {
    const text = "CedarAtlas 已选定展签原文。接下来整理双语导览，保留展柜号与原文的对应关系。";
    const result = plan(text, "CedarAtlas");
    expect(result.excerpts).toEqual([{ start: 0, end: text.length }]);
  });

  // Context growth follows what the hit depends on, never the remaining budget.
  const delivered = (text: string, result: RecallPassagePlan) => excerptTexts(text, result).join("");
  const zhNoise = "仓库照明已检修，清洁排班另见公告。".repeat(40);
  const enNoise = "Routine log: printers restocked and the lobby plants watered. ".repeat(14);

  it("leaves unrelated text around a hit out of the excerpt", () => {
    const hit = "HeronLedger 的对账在每月五号前完成。";
    const text = zhNoise + hit + zhNoise;
    const result = plan(text, "HeronLedger 什么时候对账？");
    expectWellFormed(text, result);
    expect(excerptTexts(text, result)).toEqual([hit]);
    expect(delivered(text, result)).not.toContain("仓库照明");
  });

  it("keeps the sentence a hit refers back to, and nothing before it", () => {
    const antecedent = "The archive moves to cold storage after ninety days. ";
    const hit = "This keeps the KestrelVault index small.";
    const text = enNoise + antecedent + hit + " " + enNoise;
    const result = plan(text, "Why is the KestrelVault index small?");
    expectWellFormed(text, result);
    expect(missing(text, result, ["moves to cold storage after ninety days", hit])).toEqual([]);
    expect(delivered(text, result)).not.toContain("Routine log");
  });

  it("keeps a following reason, limit and next step across a paragraph break", () => {
    const text = zhNoise + "\n\nPineBeacon 每周一凌晨重启。\n原因是缓存会缓慢膨胀。仅限主馆服务器执行。接下来改为按内存阈值触发。"
      + zhNoise + "\n\nUnrelated: PineBeacon 的外壳颜色为灰色。";
    const result = plan(text, "PineBeacon 为什么要重启？");
    expectWellFormed(text, result);
    expect(missing(text, result, ["缓存会缓慢膨胀", "仅限主馆服务器", "按内存阈值触发"])).toEqual([]);
    expect(delivered(text, result)).not.toContain("仓库照明");
  });

  it("keeps the heading above a hit and the body after its lead-in", () => {
    const text = "## 发布窗口\nHarborLark 只能在以下时段发布：\n周二和周四晚上十点以后。\n\n" + zhNoise;
    const result = plan(text, "HarborLark 什么时候发布？");
    expectWellFormed(text, result);
    expect(excerptTexts(text, result)).toEqual(["## 发布窗口\nHarborLark 只能在以下时段发布：\n周二和周四晚上十点以后。"]);
  });

  it("keeps a neighbouring sentence that also holds the topic", () => {
    const text = enNoise + "QuillFerry boarding opens at gate four. Late QuillFerry passengers use the side ramp. " + enNoise;
    const result = plan(text, "QuillFerry boarding");
    expectWellFormed(text, result);
    expect(missing(text, result, ["opens at gate four", "use the side ramp"])).toEqual([]);
    expect(delivered(text, result)).not.toContain("Routine log");
  });

  it("keeps adjacent paragraphs on the same subject together, in either order, and nothing unrelated", () => {
    const rule = "AmberSignal 按批次放行。", limit = "AmberSignal 仅适用于团体票。";
    const exact = planRecallPassage(rule + "\n\n" + limit, ["ambersignal"], BUDGET, MAX);
    expect(excerptTexts(rule + "\n\n" + limit, exact)).toEqual([rule + "\n\n" + limit]);
    for (const [first, second] of [[rule, limit], [limit, rule]]) {
      const text = zhNoise + "\n\n" + first + "\n\n" + second + "\n\n" + zhNoise;
      const result = plan(text, "AmberSignal");
      expectWellFormed(text, result);
      expect(excerptTexts(text, result)).toEqual([first + "\n\n" + second]);
      expect(delivered(text, result)).not.toContain("仓库照明");
    }
  });

  it("keeps a limit that opens by naming its subject, even when the name is not a topic term", () => {
    const text = enNoise + "\n\nAmberSignal releases group tickets in batches.\n\nAmberSignal only applies to school groups.\n\n"
      + "AmberSignal kiosks are painted grey.\n\n" + enNoise;
    const result = plan(text, "How are group tickets released?");
    expectWellFormed(text, result);
    expect(missing(text, result, ["releases group tickets in batches", "only applies to school groups"])).toEqual([]);
    expect(delivered(text, result)).not.toContain("painted grey");
    expect(delivered(text, result)).not.toContain("Routine log");
    // A shared article is not a subject's name: "The only …" after "The …" is not a limit.
    const plain = enNoise + "\n\nThe ferry tickets are sold in batches.\n\nThe only lift is out of order.\n\n" + enNoise;
    expect(delivered(plain, plan(plain, "ferry tickets"))).not.toContain("lift is out of order");
  });

  it("does not chain a word every paragraph shares across the Note", () => {
    const text = Array.from({ length: 12 }, (_, i) => `Lantern entry ${i} was filed.`).join("\n\n");
    const result = plan(text, "lantern");
    expectWellFormed(text, result);
    expect(delivered(text, result).match(/Lantern entry/g)!.length).toBeLessThanOrEqual(MAX);
  });

  it("falls back to the opening window when the body holds no term", () => {
    const text = "x".repeat(2000);
    expect(plan(text, "NothingHere")).toEqual({ excerpts: [{ start: 0, end: BUDGET }], primary: 0, matched: false,
      seed: { start: 0, end: BUDGET } });
    expect(plan("", "NothingHere")).toEqual({ excerpts: [{ start: 0, end: 0 }], primary: 0, matched: false, seed: { start: 0, end: 0 } });
  });

  it("never splits a surrogate pair or exceeds the budget on long unpunctuated text", () => {
    const text = "😀".repeat(700) + " KiteHarbor " + "😀".repeat(700);
    const result = plan(text, "KiteHarbor");
    expectWellFormed(text, result);
    for (const { start, end } of result.excerpts) {
      for (const at of [start, end]) {
        if (at > 0 && at < text.length) expect(text.charCodeAt(at) >= 0xdc00 && text.charCodeAt(at) <= 0xdfff).toBe(false);
      }
    }
    expect(excerptTexts(text, result).join("")).toContain("KiteHarbor");
    for (const unit of recallUnits(text)) expect(unit.end - unit.start).toBeLessThanOrEqual(241);
  });

  it("stays within the budget and excerpt count for many scattered hits", () => {
    const text = Array.from({ length: 40 }, (_, i) => `Note ${i}: RiverGauge reading ${i}. ` + "Unrelated remark here. ".repeat(i % 5))
      .join("\n");
    const result = plan(text, "RiverGauge reading");
    expectWellFormed(text, result);
    expect(result.excerpts.length).toBeLessThanOrEqual(MAX);
  });

  it.each([
    ["a Latin identifier", "KiteHarbor", "kiteharbor"],
    ["a Han term", "数据库迁移窗口", "数据库迁移窗口"],
  ])("finds %s on an unpunctuated run wherever a hard cut would fall, past the opening window", (_, term, lower) => {
    const run = "展厅设备清点维护时间另行通知".repeat(200);
    for (let k = 4; k <= 6; k += 1) {
      for (let back = 1; back < term.length; back += 1) {
        const at = 240 * k - back;
        const text = run.slice(0, at) + term + run.slice(at, 3000);
        const result = planRecallPassage(text, [lower], BUDGET, MAX);
        expectWellFormed(text, result);
        expect(result.matched).toBe(true);
        expect(text.slice(result.seed.start, result.seed.end)).toContain(term);
        expect(text.slice(result.excerpts[result.primary]!.start, result.excerpts[result.primary]!.end)).toContain(term);
      }
    }
  });

  it("never hard-cuts inside a combining sequence or a joined emoji", () => {
    const decomposed = "e\u0301".repeat(400);
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}".repeat(150);
    for (const text of [decomposed, "x" + decomposed, family, "x" + family, "xx" + family, "xxx" + family]) {
      for (const { start, end } of recallUnits(text, ["zz"])) {
        for (const at of [start, end]) {
          if (at <= 0 || at >= text.length) continue;
          expect(/^[\p{M}\u200d\udc00-\udfff]/u.test(text.slice(at, at + 1))).toBe(false);
          expect(text.charCodeAt(at - 1)).not.toBe(0x200d);
        }
      }
    }
  });
});

describe("automatic Note recall read span", () => {
  const two: RecallPassagePlan = { excerpts: [{ start: 0, end: 100 }, { start: 2000, end: 2300 }], primary: 1, matched: true,
    seed: { start: 2000, end: 2100 } };

  it("keeps every excerpt when the gate releases the whole span", () => {
    expect(fitRecallRead(two, 8000, (offset, limit) => offset + limit)).toEqual([
      { start: 0, end: 100, primary: false }, { start: 2000, end: 2300, primary: true }]);
  });

  it("drops a secondary the gate would end the read before, never the primary", () => {
    // Block spans run out at 1200: a read from 0 would release the secondary alone.
    const gate = (offset: number, limit: number) => Math.min(offset + limit, offset < 1200 ? 1200 : offset + limit);
    expect(fitRecallRead(two, 8000, gate)).toEqual([{ start: 2000, end: 2300, primary: true }]);
    const first: RecallPassagePlan = { ...two, primary: 0, seed: { start: 0, end: 50 } };
    expect(fitRecallRead(first, 8000, gate)).toEqual([{ start: 0, end: 100, primary: true }]);
    expect(fitRecallRead(two, 1000, (offset, limit) => offset + limit)).toEqual([{ start: 2000, end: 2300, primary: true }]);
  });

  it("ends a cut primary where the gate does, starting at its best unit when the cut would lose it", () => {
    const late: RecallPassagePlan = { excerpts: [{ start: 500, end: 1300 }], primary: 0, matched: true, seed: { start: 900, end: 1000 } };
    expect(fitRecallRead(late, 8000, offset => offset + 300)).toEqual([{ start: 900, end: 1200, primary: true }]);
    expect(fitRecallRead(late, 8000, offset => offset + 600)).toEqual([{ start: 500, end: 1100, primary: true }]);
  });
});
