import type { Queryable } from "../routeUtils/common.js";
import { pmBlockText } from "../knowledge/noteDocument.js";
import type { NoteWriteScope } from "../knowledge/noteWriter.js";
import { pm } from "./method/betterNotesMethod.js";
import { blockIdOf, headingLevel, listWorkDocuments } from "./documents.js";
import { ENTRY_COLUMNS, KIND_LABELS, publicSource, type WorkDocEntryRow } from "./entries.js";
import { untouchedSystemBlocks } from "./navigation.js";

type Block = Record<string, unknown>;

/** One line on where a passage came from. Which entry gave which paragraph is kept on the document (`system_blocks_json`), not in the text. */
export function sourceLine(entries: readonly WorkDocEntryRow[]): Block {
  const kinds = [...new Set(entries.map(entry => KIND_LABELS[entry.kind]))].join("、");
  const dates = [...new Set(entries.map(entry => publicSource(entry).occurred_at.slice(0, 10)))].sort();
  const when = dates.length > 1 ? `${dates[0]} 至 ${dates[dates.length - 1]}` : dates[0] ?? "";
  const origins = [entries.some(entry => entry.source_kind === "conversation" && entry.source_session_id) && "项目会话", entries.some(entry => entry.source_kind === "conversation" && !entry.source_session_id) && "任务执行",
    entries.some(entry => entry.source_kind === "backfill") && "历史会话补录", entries.some(entry => entry.source_kind === "shared") && "成员确认共享"].filter(Boolean).join("、");
  return pm.paragraph(`来源：${origins} · ${when} · ${kinds}（${entries.length} 条记录，可在项目笔记中通过 AI 文件夹菜单的“AI 整理记录”追溯）`);
}

async function entriesById(db: Queryable, spaceId: string, projectId: string, ids: readonly string[]): Promise<WorkDocEntryRow[]> {
  return (await db.query<WorkDocEntryRow>(
    `SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e WHERE e.space_id=$1 AND e.project_id=$2 AND e.audience='project' AND e.id=ANY($3::varchar[]) ORDER BY e.source_occurred_at, e.id`, [spaceId, projectId, [...ids]],
  )).rows;
}

/**
 * Says once per section where its passages came from. Each organisation adds a
 * line after what it wrote; where several stand in one section they become one
 * at its end, covering the same records. A line anyone changed is theirs and
 * stays, and one whose passage no longer names its records is left as it is.
 */
export async function tidySources(scope: NoteWriteScope, input: { spaceId: string; projectId: string; runId: string | null; noteIds: readonly string[] }): Promise<void> {
  const docs = (await listWorkDocuments(scope.db, input.spaceId, input.projectId, "all")).filter(doc => input.noteIds.includes(doc.note_id));
  for (const doc of docs) {
    const content = (doc.content_json.content as Block[] | undefined) ?? [];
    const isLine = (block: Block) => block.type === "paragraph" && /^来源：(?!人工确认)/u.test(pmBlockText(block));
    const sections: Block[][] = [[]];
    for (const block of content) { if ((headingLevel(block) ?? 9) <= 2) sections.push([]); sections.at(-1)!.push(block); }
    const several = sections.filter(section => section.filter(isLine).length > 1);
    if (!several.length) continue;
    const ours = await untouchedSystemBlocks(scope.db, input.spaceId, doc.note_id, several.flat().filter(isLine));
    let changed = false;
    const next: Block[] = [];
    for (const section of sections) {
      const lines = section.filter(block => isLine(block) && ours.has(blockIdOf(block) ?? ""));
      const ids = [...new Set(section.flatMap(block => doc.system_blocks_json[blockIdOf(block) ?? ""]?.entry_ids ?? []))];
      const entries = lines.length > 1 ? await entriesById(scope.db, input.spaceId, input.projectId, ids) : [];
      if (lines.length < 2 || !entries.length) { next.push(...section); continue; }
      changed = true;
      // Same line, same identity: the last one is rewritten where the section ends, the others go.
      const rest = section.filter(block => !lines.includes(block));
      next.push(...rest, { ...sourceLine(entries), attrs: lines.at(-1)!.attrs });
    }
    if (!changed) continue;
    const result = await scope.write({
      spaceId: input.spaceId, noteId: doc.note_id, expectVersion: doc.version, source: "ai_work_docs", runId: input.runId, userId: null, diff: { work_docs: { sources: "merged" } },
      content: { kind: "doc", doc: { ...doc.content_json, type: "doc", content: next } },
    });
    if (result.outcome !== "written") throw new Error("Work document changed while it was locked");
  }
}
