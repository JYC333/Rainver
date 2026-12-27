/** What the organising model answers in tests: the whole current contract (v7), from the fields a test cares about. */
export const organiserOperation = (over: object): object => {
  const { suggestion, type, ...rest } = over as { suggestion?: unknown; type?: string; markdown?: unknown };
  return {
    type: type === "suggest" ? "update" : type ?? "append", entry_ids: [], document_id: null, block_ids: [], collection_id: null, new_document_title: null, new_document_stage: null, new_document_group: null,
    new_document_positioning: null, new_document_usage: null, section: null, markdown: suggestion ?? null, question: null, affects_next: false, dropped_task_ids: [], confidence: 0.96,
    ...Object.fromEntries(Object.entries(rest).filter(([key, value]) => key !== "markdown" || value != null)),
  };
};
export const organiserAnswer = (over: { operations: object[] } & Record<string, unknown>): Record<string, unknown> =>
  ({ group_change: null, gists: [], refreshed: [], document_changes: [], new_collection: null, ...over, operations: over.operations.map(organiserOperation),
    group_summaries: ((over.group_summaries ?? []) as object[]).map(item => ({ collection_id: null, ...item })) });
/** Work going on to a next group: every one of the four conditions said to hold, with what shows it. */
export const groupChange = (over: object): object => {
  const shown = (evidence: string) => ({ met: true, evidence });
  return { collection_id: null, kind: "advance", title: "灰度发布", basis: "process", mode: "summarise", depends_on: [1], closes: 1, reason: "验收已通过。", entry_ids: [], confidence: 0.97,
    closing: { core_conclusions: shown("召回与排序的核心结论已写明。"), open_questions: shown("剩余未决不阻碍发布。"), next_depends: shown("发布依赖召回方案的验收结果。"), lead_ready: shown("10 已汇总这一组，可以接手。") }, ...over };
};
