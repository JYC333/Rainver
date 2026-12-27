import { z } from "zod";

const date = z.string().date();
const safeUrl = z.string().max(2048).refine(value => {
  if (/[\x00-\x20\x7f]/.test(value)) return false;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
});
const dimension = z.number().int().positive().max(16000);
const column = z.number().int().positive().max(100);
const media = { fileId: z.string().uuid(), noteId: z.string().min(1).max(36), spaceId: z.string().min(1).max(36) };
const block = { blockId: z.string().min(1).max(256).nullish() };

export const richNoteAttrs: Readonly<Record<string, z.ZodType>> = Object.freeze({
  taskList: z.object(block).strict(),
  taskItem: z.object({ ...block, checked: z.boolean().optional(), dueOn: date.nullish() }).strict(),
  table: z.object(block).strict(),
  tableRow: z.object({}).strict(),
  tableHeader: z.object({ colspan: column.optional(), rowspan: column.optional(), colwidth: z.array(dimension).max(100).nullish(), align: z.enum(["left", "center", "right", "justify"]).nullish() }).strict(),
  tableCell: z.object({ colspan: column.optional(), rowspan: column.optional(), colwidth: z.array(dimension).max(100).nullish(), align: z.enum(["left", "center", "right", "justify"]).nullish() }).strict(),
  image: z.object({ ...block, ...media, src: z.null().optional(), alt: z.string().max(4000).nullish(), title: z.string().max(4000).nullish(), width: dimension.nullish(), height: dimension.nullish() }).strict(),
  noteAttachment: z.object({ ...block, ...media, name: z.string().min(1).max(512), size: z.number().int().nonnegative().max(6 * 1024 * 1024) }).strict(),
  details: z.object({ ...block, open: z.boolean().optional() }).strict(),
  detailsSummary: z.object({}).strict(),
  detailsContent: z.object({}).strict(),
  inlineMath: z.object({ latex: z.string().max(4000) }).strict(),
  blockMath: z.object({ ...block, latex: z.string().max(4000) }).strict(),
  noteCallout: z.object({ ...block, tone: z.enum(["info", "success", "warning", "danger"]).optional() }).strict(),
  noteTaskLink: z.object({ taskId: z.string().min(1).max(36), spaceId: z.string().min(1).max(36) }).strict(),
  noteDate: z.object({ date }).strict(),
  noteBookmark: z.object({ ...block, href: safeUrl, title: z.string().max(512).nullish(), description: z.string().max(2048).nullish() }).strict(),
});
