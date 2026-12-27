import { randomUUID } from "node:crypto";
import type { PdfAnchor } from "@rainver/protocol";
import { pdfQuoteOf } from "@rainver/reader-document";
import type { FileWorld } from "./fileWorld.js";

/** Anchors, and the calls of a person who marks a PDF, over the Reader's own routes. */

const box: PdfAnchor["parts"][number]["page_box"] = { view: [0, 0, 600, 800], rotate: 0, user_unit: 1 };
const source = { engine: "pdfjs", version: "5.4.0", normalizer: "pdf_page_text_v1" } as const;
type Part = PdfAnchor["parts"][number];
export const part = (page: number, more: Partial<Part> = {}): Part =>
  ({ page_index: page, page_label: String(page + 1), page_box: box, rects: [], text_range: null, near_offset: null, ...more });

/** With `on`, the text of its page, it is the anchor that the reader makes for these words there. */
export function textAnchor(exact = "some words", { page = 0, y = 700, on, start = on?.indexOf(exact) ?? 10 }: { page?: number; y?: number; on?: string; start?: number } = {}): PdfAnchor {
  return {
    format: "pdf_anchor", schema_version: 1, target: "text",
    parts: [part(page, { rects: [[50, y, 200, y + 12]], text_range: { start, end: start + exact.length } })],
    quote: on === undefined ? { exact, prefix: "before ", suffix: " after" } : pdfQuoteOf([{ text: on, start, end: start + exact.length }]), text_source: source,
  };
}
/** A highlight that goes on at the top of the next page. */
export function overPages(first: string, second: string, page = 0): PdfAnchor {
  const anchor = textAnchor(first, { page, start: 900, y: 40 });
  return {
    ...anchor, quote: { ...anchor.quote!, exact: `${first}\n${second}` },
    parts: [anchor.parts[0]!, part(page + 1, { rects: [[50, 760, 200, 772]], text_range: { start: 0, end: second.length } })],
  };
}
export const areaAnchor = (page = 0, y = 300): PdfAnchor => ({
  format: "pdf_anchor", schema_version: 1, target: "area", parts: [part(page, { rects: [[100, y, 300, y + 100]], near_offset: 40 })], quote: null, text_source: null,
});
export const pageAnchor = (page = 0): PdfAnchor =>
  ({ format: "pdf_anchor", schema_version: 1, target: "page", parts: [part(page)], quote: null, text_source: null });

export type Answer = { status: number; body: any; code: string | undefined };

export function annotating(world: () => FileWorld) {
  const call = async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, payload?: object, key: string = randomUUID()): Promise<Answer> => {
    const response = await world().app.inject({ method, url: path.startsWith("/api") ? path : `/api/v1/reader${path}`,
      ...(payload ? { payload } : {}), ...(method === "GET" ? {} : { headers: { "idempotency-key": key } }) });
    const body = response.body ? response.json() : null;
    return { status: response.statusCode, body, code: body?.error?.metadata?.code ?? body?.code };
  };
  const create = (version: string, anchor: PdfAnchor, more: object = {}, key?: string) => call("POST", "/annotations", {
    document_type: "file_version", document_id: version,
    annotation_type: { text: "highlight", area: "area", page: "bookmark" }[anchor.target], anchor, ...more,
  }, key);
  return {
    call, create,
    /** Creates it and returns its id. */
    async mark(version: string, anchor = textAnchor(), more: object = {}): Promise<string> {
      const made = await create(version, anchor, more);
      if (made.status !== 201) throw new Error(JSON.stringify(made));
      return made.body.data.annotation_id;
    },
    list: (version: string, query = "") => call("GET", `/file-versions/${version}/annotations${query}`),
    detail: (version: string, id: string) => call("GET", `/file-versions/${version}/annotations/${id}`),
    change: (id: string, change: object, key?: string) => call("PATCH", `/annotations/${id}`, change, key),
    policy: (id: string, visibility: string, project: string | null, more: object = {}) => world().act("content.access.update",
      { resource_type: "reader_annotation", resource_id: id, visibility, access_level: "full", project_id: project, grants: [], ...more }),
    disclose: (id: string) => world().act("content.demotion.disclose", { resource_type: "reader_annotation", resource_id: id, target_visibility: "private" }),
  };
}

/** Lets a person read the Project. */
export const joinProject = (world: FileWorld, userId: string) => world.db.query(
  "INSERT INTO project_members (id, space_id, project_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, $4, 'viewer', 'active', now(), now())",
  [randomUUID(), world.space, world.project, userId]);
