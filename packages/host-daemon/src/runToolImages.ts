import { randomUUID } from "node:crypto";
import { BROWSER_PAGE_ACTION, BrowserCaptureFileSchema, BrowserPageResultSchema, rasterImageMime } from "@rainver/protocol";
import type { PrivateBridgeFiles } from "@rainver/agent-cli/local-bridge";
import type { ToolResponse } from "@rainver/agent-cli/tool-request";

/** Captures kept per Run; older ones are deleted so a long Run does not accumulate page images. */
const KEPT_CAPTURES = 8;

/**
 * Host side of `run_tool_image_files`: a captured browser image is written as a private file in this Run's
 * tool bridge directory, and the response names that file instead of carrying the bytes. The file name keeps
 * the action id, so a later file-read tool call that names it is reduced like the action itself before any
 * event log persists it. Files are removed when the bridge closes at the end of the Run. Any response that
 * carries an image it cannot save is replaced by a refusal; the bytes never reach command output.
 */
export function runToolImageFiles(): (response: ToolResponse, files: PrivateBridgeFiles) => Promise<ToolResponse> {
  const kept: string[] = [];
  return async (response, files) => {
    if (!response.text.includes('"image"')) return response;
    let body: { tool?: unknown; data?: unknown } & Record<string, unknown>;
    try { body = JSON.parse(response.text); } catch { return response; }
    const data = body?.data as { status?: unknown } | undefined;
    if (body?.tool !== BROWSER_PAGE_ACTION || data?.status !== "image") return response;
    const refused = { ...body, data: { status: "capture_refused", reason: "capture_failed" } };
    const parsed = BrowserPageResultSchema.safeParse(data);
    if (!parsed.success || parsed.data.status !== "image") return { status: response.status, text: JSON.stringify(refused) };
    const { image, masked, capture_id } = parsed.data;
    const bytes = Buffer.from(image.data, "base64");
    if (bytes.toString("base64") !== image.data || rasterImageMime(bytes) !== image.mime_type) {
      return { status: response.status, text: JSON.stringify(refused) };
    }
    let path: string;
    try {
      path = await files.save(`browser-page-use-capture-${randomUUID()}.${image.mime_type === "image/png" ? "png" : "jpg"}`, bytes);
    } catch {
      return { status: response.status, text: JSON.stringify(refused) };
    }
    kept.push(path);
    while (kept.length > KEPT_CAPTURES) await files.remove(kept.shift()!);
    const image_file = BrowserCaptureFileSchema.parse({ path, mime_type: image.mime_type, width: image.width, height: image.height });
    return { status: response.status, text: JSON.stringify({ ...body, data: { status: "image", image_file, masked, capture_id } }) };
  };
}
