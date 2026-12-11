import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CustomSourcePipelineNextPage } from "@rainver/protocol";
import { excerptHead } from "../../text.js";
import { bodyOnly, extractTagText, resolveUrl, stripTags, type CustomSourcePipelineItem } from "./customSources/customSourceHtmlExtract.js";
import type { GuardedResponse } from "./outboundUrlSafety.js";

interface SnapshotContext {
  filesRoot: string;
  filesWritten: number;
  limits: { max_files: number };
  warnings: string[];
}

export function resolveNextPageUrl(
  nextPage: CustomSourcePipelineNextPage,
  currentUrl: string | null,
  currentHtml: string,
  pageIndex: number,
): string | null {
  if (nextPage.mode === "query_param") {
    if (!currentUrl) return null;
    try {
      const url = new URL(currentUrl);
      url.searchParams.set(nextPage.param, String(nextPage.start_page + pageIndex - 1));
      return url.toString();
    } catch {
      return null;
    }
  }
  const match =
    currentHtml.match(/<(?:a|link)[^>]*rel=["']next["'][^>]*href=["']([^"']+)["']/i) ??
    currentHtml.match(/<(?:a|link)[^>]*href=["']([^"']+)["'][^>]*rel=["']next["']/i);
  if (!match) return null;
  return resolveUrl(match[1] ?? null, currentUrl);
}

async function writeSnapshot(ctx: SnapshotContext, data: Uint8Array | string, extension: string): Promise<string> {
  const fileName = `${createHash("sha256").update(data).digest("hex")}.${extension}`;
  await writeFile(join(ctx.filesRoot, fileName), data);
  ctx.filesWritten++;
  return fileName;
}

export async function storeFollowedPage(ctx: SnapshotContext, item: CustomSourcePipelineItem, text: string) {
  const title = extractTagText(text, "title");
  if (title) item.title = excerptHead(title, 512);
  const excerpt = excerptHead(stripTags(bodyOnly(text)), 4000);
  if (excerpt) item.excerpt = excerpt;
  if (ctx.filesWritten >= ctx.limits.max_files) {
    ctx.warnings.push(`follow_link: ${item.source_uri} snapshot skipped, max_files reached`);
    return;
  }
  const path = await writeSnapshot(ctx, text, "html");
  item.snapshots.push({ snapshot_type: "raw_html", file_path: path, mime_type: "text/html" });
}

const MIME_EXTENSIONS: Record<string, string> = {
  "application/pdf": "pdf",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "text/html": "html",
  "text/plain": "txt",
  "application/json": "json",
};

export async function storeDownloadedAsset(ctx: SnapshotContext, item: CustomSourcePipelineItem, response: GuardedResponse, allowlist?: string[] | null) {
  if (!response.ok) {
    ctx.warnings.push(`download_asset: ${item.source_uri} returned HTTP ${response.status}`);
    return false;
  }
  const mimeType = (response.headers.get("content-type") ?? "application/octet-stream").split(";")[0]!.trim();
  if (allowlist?.length && !allowlist.includes(mimeType)) {
    ctx.warnings.push(`download_asset: ${item.source_uri} mime type ${mimeType} not in mime_allowlist`);
    return false;
  }
  if (response.truncated) {
    ctx.warnings.push(`download_asset: ${item.source_uri} exceeded max_download_bytes, skipped`);
    return false;
  }
  const extension = Object.hasOwn(MIME_EXTENSIONS, mimeType) ? MIME_EXTENSIONS[mimeType]! : "bin";
  const path = await writeSnapshot(ctx, response.bytes, extension);
  item.snapshots.push({ snapshot_type: "download", file_path: path, mime_type: mimeType });
  return true;
}
