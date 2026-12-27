import type { ServerConfig } from "../../src/config.js";
import { openAuthorized } from "../../src/modules/files/index.js";
import type { Queryable } from "../../src/modules/routeUtils/common.js";
import type { OpenedPdf } from "../../src/modules/sources/originalFiles.js";

/** The whole of a PDF that a reader was admitted to. */
export async function openedBytes(config: ServerConfig, db: Queryable, opened: OpenedPdf): Promise<Buffer> {
  const file = "outside" in opened ? { ...opened.outside, byteSize: opened.outside.size } : await openAuthorized(config, db, opened.authorized);
  const chunks: Buffer[] = [];
  for await (const chunk of await file.read(0, file.byteSize - 1) as AsyncIterable<Buffer>) chunks.push(chunk);
  return Buffer.concat(chunks);
}
