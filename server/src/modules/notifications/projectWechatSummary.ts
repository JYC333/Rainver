import { authorizeVersion, visibleResult } from "../informationDigest/briefing/authorization.js";
import { sourceEgressAllowed } from "../informationDigest/briefing/execution.js";
import { projectBriefingScope } from "../informationDigest/briefing/projectScope.js";
import { PgBriefingRepository } from "../informationDigest/briefing/repository.js";
import { PgInformationDigestRepository } from "../informationDigest/repository.js";
import { readSpaceRetrievalSettings } from "../retrieval/settings.js";
import type { Queryable } from "../routeUtils/common.js";
import { MAX_OUTBOUND_TEXT_BYTES } from "./ilink.js";

const destination = { destination: "external_provider" } as const;

function compact(text: string, limit: number): string {
  const chars = Array.from(text.replace(/[\s\u0000]+/gu, " ").trim());
  return chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : chars.join("");
}

/** Resolve the original event, using live access. The queue carries no preview content. */
export async function projectWechatSummary(
  db: Queryable, frontendUrl: string, delivery: { space_id: string; project_id: string; event_key: string }, userId: string,
): Promise<string | undefined> {
  const { space_id: spaceId, project_id: projectId, event_key: eventKey } = delivery;
  const briefing = /^briefing:([^:]+):([1-9][0-9]*)$/u.exec(eventKey);
  const daily = /^daily-digest:([^:]+)$/u.exec(eventKey);
  if (!briefing && !daily) return undefined;
  if (!(await readSpaceRetrievalSettings(db, spaceId)).externalEgressEnabled) return undefined;

  const lines: string[] = [];
  let query = "tab=digest";
  if (briefing) {
    const repo = new PgBriefingRepository(db);
    const row = await repo.get(spaceId, briefing[1]!);
    if (row?.project_id !== projectId || row.scope_type !== "project" || row.status !== "ready"
      || row.comparison !== "delta" || row.version !== Number(briefing[2]) || !row.result_json) return undefined;
    const scope = projectBriefingScope(spaceId, projectId);
    const authority = await authorizeVersion(db, scope, row, await repo.inputs(row.id), { egress: destination });
    const visible = visibleResult(row.result_json as Parameters<typeof visibleResult>[0], authority.allowed);
    for (const item of visible.highlights.filter(item => item.novelty === "new" || item.novelty === "update").slice(0, 2)) {
      lines.push(`• ${compact(item.title, 60)}：${compact(item.what_changed, 100)}`);
    }
  } else if (daily) {
    const digest = await new PgInformationDigestRepository(db).get(spaceId, daily[1]!, userId);
    if (digest?.project_id !== projectId || digest.digest_type !== "project" || (digest.status !== "ready" && digest.status !== "empty")
      || digest.generation_kind !== "scheduled") return undefined;
    for (const item of digest.items) {
      if (item.connection_id && !await sourceEgressAllowed(db, spaceId, item.connection_id, destination)) continue;
      const title = compact(item.title, 60);
      if (!title) continue;
      const summary = compact(item.summary ?? "", 100);
      lines.push(summary ? `• ${title}：${summary}` : `• ${title}`);
      if (lines.length === 2) break;
    }
    if (digest.status === "empty") lines.push("本期简报没有收录新条目。");
    query = `tab=overview&date=${encodeURIComponent(digest.digest_date)}`;
  }
  if (!lines.length) lines.push("本次没有可在微信展示的摘要，可在 Rainver 查看详情。");
  const project = await db.query<{ name: string }>(
    "SELECT name FROM projects WHERE id=$1 AND space_id=$2 AND deleted_at IS NULL", [projectId, spaceId],
  );
  if (!project.rows[0]) return undefined;
  const url = new URL(`/spaces/${encodeURIComponent(spaceId)}/projects/${encodeURIComponent(projectId)}/sources?${query}`, frontendUrl);
  const text = [`Rainver · ${compact(project.rows[0].name, 48)} · ${briefing ? "项目简报更新" : "项目每日简报"}`, ...lines,
    `查看完整简报：${url.href}`].join("\n");
  return Buffer.byteLength(text) <= MAX_OUTBOUND_TEXT_BYTES ? text : undefined;
}
