import { randomUUID } from "node:crypto";
import type { NoteType } from "@rainver/protocol";
import type { Queryable } from "../modules/routeUtils/common.js";

const catalog: readonly [string, string, string, readonly [string, string, string, NoteType["properties"][number]["kind"]][]][] = [
  ["concept", "Concept", "概念", [["definition", "Definition", "定义", "text"], ["source", "Source", "来源", "url"]]],
  ["idea", "Idea", "想法", [["next-step", "Next step", "下一步", "text"], ["tested", "Tested", "已验证", "checkbox"]]],
  ["meeting", "Meeting", "会议", [["date", "Date", "日期", "date"], ["attendees", "Attendees", "参与者", "text"]]],
  ["research", "Research", "研究", [["question", "Question", "研究问题", "text"], ["source", "Source", "来源", "url"]]],
  ["book", "Book", "书", [["author", "Author", "作者", "text"], ["rating", "Rating", "评分", "number"]]],
  ["film", "Film", "电影", [["director", "Director", "导演", "text"], ["watched", "Watched on", "观看日期", "date"]]],
  ["person", "Person", "人物", [["organization", "Organization", "机构", "text"], ["website", "Website", "网站", "url"]]],
];

export async function seedNoteTypes(db: Queryable, spaceId: string) {
  const records = catalog.map(([builtin, name, name_zh, fields]) => ({
    id: randomUUID(), builtin, name, name_zh,
    properties: fields.map(([id, label, label_zh, kind]) => ({ id: builtin + "-" + id, label, label_zh, kind, show: "always" })),
  }));
  await db.query(`INSERT INTO note_types(id,space_id,builtin,name,name_zh,properties)
    SELECT id,$1,builtin,name,name_zh,properties
      FROM jsonb_to_recordset($2::jsonb) AS seed(id varchar,builtin varchar,name varchar,name_zh varchar,properties jsonb)
    ON CONFLICT (space_id,builtin) DO NOTHING`, [spaceId, JSON.stringify(records)]);
}
