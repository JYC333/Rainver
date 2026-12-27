import { personalAggregatedRetrievalRegistry } from "../crossSpaceRetrieval/service.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { contentRowDecision } from "../access/contentRowAccess.js";
import { ContentAccessAuditService } from "../contentAccess/audit.js";
import { CrossSpaceRetrievalService, recordContentEgress } from "../crossSpaceRetrieval/requestService.js";
import { readSpaceRetrievalSettings } from "../retrieval/settings.js";
import { externalConversation, readExternalConversationReply } from "../rooms/externalConversation.js";
import { HttpError, type Queryable, withQueryableTransaction } from "../routeUtils/common.js";
import { PgSessionRepository } from "../sessions/repository.js";
import { personalAssistantSpace } from "../agents/personalAssistant.js";
import { readWechatPersonalReply } from "./wechatPersonalReply.js";
import { MAX_OUTBOUND_TEXT_BYTES } from "./ilink.js";

const limit = 8;
const id = z.string().uuid();
const refId = z.string().min(1).max(36);
const historyRef = z.object({ id: refId, space_id: refId, room_id: refId.nullable() }).strict();
const personalReplyPointer = z.object({ kind: z.literal("personal_reply") }).strict();
const release = z.object({ state: z.enum(["offered", "confirmed"]), digest: z.string().regex(/^[a-f0-9]{64}$/u) });
const receiptFields = { preview: z.literal(true).optional(), release: release.optional() };
const lookupSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("materials"), ids: z.array(id).max(limit), ...receiptFields }).strict(),
  z.object({ kind: z.literal("history"), sessions: z.array(historyRef).max(limit), ...receiptFields }).strict(),
]);
export type WechatLookup = z.infer<typeof lookupSchema>;

const noChineseExport = /(?:不(?:允许|可以|能|要|得|可)?|禁止|勿|别)\s*(?:(?:把|将)[^。！？\n]{0,100}?)?(?:外发|外传|发(?:送)?(?:到|给)?微信|发出|传出|(?:在|通过)?微信[^。！？\n]{0,100}?(?:外发|发送|显示))|(?:仅(?:在|限)|只(?:在|能在))\s*Rainver/iu;
const noEnglishExport = /\b(?:do not|don['’]t|never|no)\s+(?:send|share|export|forward|disclose|external sharing|show[^.?!\n]{0,100}(?:on|in) WeChat)\b|\b(?:Rainver only|only (?:in|on) Rainver|link only)\b/iu;
export const wechatLookupInternalOnly = (text: string) => noChineseExport.test(text) || noEnglishExport.test(text);
export const WECHAT_LOOKUP_CONFIRMATION = "确认把查找结果发到微信";

export function wechatLookupIntent(text: string) {
  const zh = /^(?:请\s*)?(?:帮我\s*)?(?:(?:在\s*)?(?:Rainver|所有空间|各个空间|跨空间)\s*(?:里|内)?\s*)?(?:查找|搜一下|搜索|找一下|找|查看|读一下|读|打开)\s*(?:一下\s*)?(历史对话|聊天记录|旧对话|资料|材料|文档|笔记)\s*(?:[：:]\s*)?(.+?)\s*[？?。！!]*$/iu.exec(text.trim());
  const en = /^(?:please )?(?:find|search for|look up|read|open) (?:my |Rainver )?(conversation history|chat history|old conversation|materials?|documents?|notes?)[: ]+(.+?)[?!.]*$/iu.exec(text.trim());
  const match = zh ?? en;
  if (!match) return null;
  const query = match[2]!.trim().replace(/^[「『“"]|[」』”"]$/gu, "").trim();
  if (!query) return null;
  const kind = /^(?:历史对话|聊天记录|旧对话|conversation history|chat history|old conversation)$/iu.test(match[1]!)
    ? "history" : "materials";
  return { kind, query } as const;
}

export async function createPersonalLookupPointers(db: Queryable, userId: string, intent: { kind: WechatLookup["kind"]; query: string }, auditSearch = false): Promise<WechatLookup> {
  if (intent.kind === "history") {
    return { kind: "history", preview: intent.query ? true : undefined, sessions: await new PgSessionRepository(db).findOwnHistory(userId, intent.query, limit) };
  }
  const result = await new CrossSpaceRetrievalService(db, auditSearch).search({ userId, query: intent.query, maxResults: limit });
  return { kind: "materials", preview: true, ids: result.items.map(item => item.pointer.pointer_id) };
}

export async function resolvePersonalLookupPointers(db: Queryable, userId: string, raw: unknown) {
  const parsed = lookupSchema.safeParse(raw);
  if (!parsed.success) throw new HttpError(404, "WeChat result unavailable");
  const lookup = parsed.data;
  if (lookup.kind === "materials") {
    const { items } = await new CrossSpaceRetrievalService(db).resolve(userId, lookup.ids);
    return items.map(item => ({ title: item.title ?? null, space: item.space_name, text: item.snippet ?? "" }));
  }

  const repo = new PgSessionRepository(db);
  const items = [];
  for (const ref of lookup.sessions) {
    const space = (await db.query<{ name: string }>(
      `SELECT s.name FROM spaces s JOIN space_memberships m ON m.space_id=s.id
       WHERE s.id=$1 AND m.user_id=$2 AND m.status='active' FOR SHARE OF s,m`, [ref.space_id, userId],
    )).rows[0];
    if (!space) continue;
    const session = ref.room_id
      ? await repo.getRoomConversation(ref.space_id, userId, ref.id, ref.room_id)
      : await repo.getSession(ref.space_id, userId, ref.id);
    if (!session) continue;
    const messages = ref.room_id
      ? await repo.listRoomMessages(ref.space_id, userId, ref.room_id, ref.id, 10, 0)
      : await repo.listMessages(ref.space_id, userId, ref.id, 10, 0);
    if (!messages) continue;
    items.push({
      title: session.title ?? null,
      space: space.name,
      text: messages.map(message => message.content.slice(0, 4000)).join("\n\n"),
    });
  }
  return items;
}

export async function confirmWechatLookup(db: Queryable, userId: string, generation: string, receiptId: string): Promise<WechatLookup | null> {
  const prior = (await db.query<{ lookup_pointers: unknown; status: string; current: boolean }>(
    `SELECT p.lookup_pointers,p.status,p.created_at > now()-interval '2 minutes' AS current
       FROM wechat_room_inputs p JOIN wechat_room_inputs i ON i.id=$3
      WHERE p.user_id=$1 AND p.generation=$2 AND (p.created_at,p.id)<(i.created_at,i.id)
      ORDER BY p.created_at DESC,p.id DESC LIMIT 1`,
    [userId, generation, receiptId],
  )).rows[0];
  if (!prior?.current || prior.status !== "accepted") return null;
  const lookup = lookupSchema.safeParse(prior.lookup_pointers);
  return lookup.success && lookup.data.release?.state === "offered"
    ? { ...lookup.data, release: { ...lookup.data.release, state: "confirmed" } } : null;
}

function wechatResultUrl(frontendUrl: string, receiptId: string) {
  const url = new URL("/connectors", frontendUrl);
  url.searchParams.set("wechatResult", receiptId);
  return url.href;
}

export function wechatResultLink(frontendUrl: string, receiptId: string) {
  return `Rainver\n\n请在 Rainver 查看结果。\n${wechatResultUrl(frontendUrl, receiptId)}`;
}

export function wechatLookupDisclosure(frontendUrl: string, receiptId: string) {
  return `Rainver\n\n继续会把符合条件的短结果发到微信。启用了外发通知的团队空间会收到仅含来源指针的通知。回复“${WECHAT_LOOKUP_CONFIRMATION}”同意这次外发。\n\n${wechatResultUrl(frontendUrl, receiptId)}`;
}

type ReleaseItem = {
  spaceId: string;
  title: string | null;
  text: string;
  type: "note" | "knowledge_item" | "conversation";
  id: string;
  level: "summary" | "full";
  messageId?: string;
  roomId?: string;
};

async function materialPreviews(db: Queryable, userId: string, ids: string[]): Promise<ReleaseItem[] | null> {
  const { items } = await new CrossSpaceRetrievalService(db, false).resolve(userId, ids);
  if (items.length !== ids.length) return null;
  const previews: ReleaseItem[] = [];
  for (const { pointer, title, snippet } of items) {
    const { space_id: spaceId, resource_type: type, id } = pointer;
    if (type !== "knowledge_item" && type !== "note") return null;
    const canonical = await personalAggregatedRetrievalRegistry(db).adapterFor(type)?.loadCanonical(db, spaceId, type, id);
    if (!canonical || canonical.sourceConnectionIds.length) return null;
    // Connected and imported content needs its own destination-specific release
    // authority. A provider processing consent cannot authorize a WeChat copy.
    if ((await db.query(
      "SELECT 1 FROM provenance_links WHERE space_id=$1 AND target_type=$2 AND target_id=$3 LIMIT 1",
      [spaceId, type === "note" ? "note" : "knowledge", id],
    )).rowCount) return null;
    const level = await contentRowDecision(db, { spaceId, userId }, "space_object", id, { includeOversight: false });
    if (level !== "full" && level !== "summary") return null;
    const root = (await db.query<{ summary: string | null }>(
      "SELECT summary FROM space_objects WHERE space_id=$1 AND id=$2", [spaceId, id],
    )).rows[0];
    if (!root) return null;
    const body = snippet?.trim();
    const storedSummary = root.summary?.trim();
    // The ontology also uses summary for an automatically stored body prefix.
    // A summary grant admits that projection. Full reads of long bodies only
    // use a distinct summary; a truncated body prefix does not qualify.
    const summary = storedSummary && (level === "summary" || !body?.startsWith(storedSummary)) ? storedSummary : null;
    const text = summary || (level === "full" ? body : null);
    if (!text || text === title || Buffer.byteLength(text) > 600) return null;
    previews.push({ spaceId, title, text, type, id, level: summary ? "summary" : level });
  }
  return previews;
}

async function historyPreviews(db: Queryable, userId: string, generation: string, refs: z.infer<typeof historyRef>[]): Promise<ReleaseItem[] | null> {
  const previews: ReleaseItem[] = [];
  const repo = new PgSessionRepository(db);
  for (const ref of refs) {
    let text: string | undefined;
    let title: string | null;
    let messageId: string;
    if (ref.room_id) {
      const target = await externalConversation(db, userId, ref.id, true);
      if (!target || target.space_id !== ref.space_id || target.room_id !== ref.room_id) return null;
      const prior = (await db.query<{ queued_message_id: string }>(
        `SELECT i.queued_message_id FROM wechat_room_inputs i
           JOIN room_queued_messages q ON q.id=i.queued_message_id AND q.session_id=$3
          WHERE i.user_id=$1 AND i.generation=$2 AND i.status='accepted'
          ORDER BY i.created_at DESC,i.id DESC LIMIT 1`, [userId, generation, ref.id],
      )).rows[0];
      if (!prior) return null;
      const reply = await readExternalConversationReply(db, userId, target, prior.queued_message_id);
      if (reply.status !== "ready" || !reply.message_id) return null;
      text = reply.text;
      messageId = reply.message_id;
      title = null; // The proven reply already contains the conversation title.
    } else {
      const source = await db.query(
        `SELECT id FROM sessions
          WHERE space_id=$1 AND user_id=$2 AND id=$3 AND room_id IS NULL
            AND project_id IS NULL AND project_folder_id IS NULL FOR SHARE`,
        [ref.space_id, userId, ref.id],
      );
      if (!source.rowCount || ref.space_id !== await personalAssistantSpace(db, userId)) return null;
      const session = await repo.getSession(ref.space_id, userId, ref.id);
      if (!session) return null;
      const messages = await repo.listMessages(ref.space_id, userId, ref.id, 1, 0);
      const message = messages?.[0];
      if (message?.role !== "user" || message.user_id !== userId) return null;
      text = message.content.trim();
      title = session.title ?? null;
      messageId = message.id;
    }
    if (!text || Buffer.byteLength(text) > 600) return null;
    previews.push({
      spaceId: ref.space_id, title, text, type: "conversation", id: ref.id, level: "full",
      messageId, ...(ref.room_id ? { roomId: ref.room_id } : {}),
    });
  }
  return previews;
}

export async function prepareWechatLookupRelease(db: Queryable, userId: string, generation: string, raw: unknown, frontendUrl: string, receiptId: string) {
  const parsed = lookupSchema.safeParse(raw);
  if (!parsed.success || !parsed.data.preview) return null;
  const lookup = parsed.data;
  const items = lookup.kind === "materials"
    ? await materialPreviews(db, userId, lookup.ids)
    : await historyPreviews(db, userId, generation, lookup.sessions);
  if (!items?.length) return null;
  const spaces: Array<{ id: string; notify: boolean }> = [];
  const personalSpaceId = await personalAssistantSpace(db, userId);
  if (!personalSpaceId) return null;
  for (const id of [...new Set(items.map(item => item.spaceId))].sort()) {
    await db.query("SELECT pg_advisory_xact_lock_shared(hashtext($1))", [`runtime-egress-settings:${id}`]);
    const space = (await db.query<{ type: string; egress_notifications_enabled: boolean }>(
      `SELECT s.type,s.egress_notifications_enabled FROM spaces s JOIN space_memberships m ON m.space_id=s.id
         WHERE s.id=$1 AND m.user_id=$2 AND m.status='active' FOR SHARE OF s,m`, [id, userId],
    )).rows[0];
    if (!space || !((space.type === "personal" && id === personalSpaceId)
      || space.type === "team")
      || !(await readSpaceRetrievalSettings(db, id)).externalEgressEnabled) return null;
    if (space.type === "team") spaces.push({ id, notify: space.egress_notifications_enabled });
  }
  const resultUrl = wechatResultUrl(frontendUrl, receiptId);
  const excerpts = items.map(item => {
    const space = `/spaces/${encodeURIComponent(item.spaceId)}`;
    const id = encodeURIComponent(item.id);
    const original = item.type !== "conversation"
      ? new URL(`${space}/knowledge/${item.type === "note" ? "notes" : "wiki"}/${id}`, resultUrl)
      : item.roomId ? new URL(`${space}/rooms/${encodeURIComponent(item.roomId)}?conversation=${id}`, resultUrl) : null;
    return [item.title, item.text, original?.href ?? resultUrl].filter(Boolean).join("\n");
  });
  const text = `Rainver\n\n${excerpts.join("\n\n")}`;
  if (Buffer.byteLength(text) > MAX_OUTBOUND_TEXT_BYTES) return null;
  const digest = createHash("sha256").update(JSON.stringify({ items, spaces })).digest("hex");
  if (lookup.release?.state === "confirmed" && lookup.release.digest !== digest) return null;
  const needsConfirmation = spaces.length > 0 && lookup.release?.state !== "confirmed";
  return { lookup, text, digest, needsConfirmation, items, spaces, personalSpaceId };
}

export async function auditWechatLookupRelease(db: Queryable, userId: string, receiptId: string, plan: NonNullable<Awaited<ReturnType<typeof prepareWechatLookupRelease>>>) {
  const audit = new ContentAccessAuditService(db);
  for (const item of plan.items) {
    if (item.type === "conversation") continue;
    await audit.recordReads({
      spaceId: item.spaceId, resourceType: "space_object", resourceIds: [item.id], viewerUserId: userId,
      accessType: "explicit_read", reason: `WeChat lookup ${item.level} release`,
    });
  }
  for (const space of plan.spaces) {
    await recordContentEgress(db, {
      sourceSpaceId: space.id, actorUserId: userId, personalSpaceId: plan.personalSpaceId,
      target: { wechatReceiptId: receiptId }, notify: space.notify,
      sourcePointers: plan.items.filter(item => item.spaceId === space.id).map(item => ({ resource_type: item.type, id: item.id })),
    });
  }
}

export async function readWechatResult(db: Queryable, userId: string, receiptId: string) {
  return withQueryableTransaction(db, async tx => {
    const receipt = (await tx.query<{ lookup_pointers: unknown; personal_run_id: string | null }>(
      `SELECT i.lookup_pointers,i.personal_run_id FROM wechat_room_inputs i
         JOIN personal_notification_connectors c ON c.user_id=i.user_id
           AND c.channel='wechat' AND c.generation=i.generation AND c.ready
         JOIN users u ON u.id=i.user_id AND u.status='active'
        WHERE i.id=$1 AND i.user_id=$2 AND i.status IN ('attempted','accepted','failed')
        FOR SHARE OF c,u`, [receiptId, userId],
    )).rows[0];
    if (!receipt?.lookup_pointers) throw new HttpError(404, "WeChat result unavailable");
    if (!personalReplyPointer.safeParse(receipt.lookup_pointers).success) {
      return { items: await resolvePersonalLookupPointers(tx, userId, receipt.lookup_pointers) };
    }
    if (receipt.personal_run_id) {
      const space = await personalAssistantSpace(tx, userId);
      const answer = space && await readWechatPersonalReply(tx, space, userId, receipt.personal_run_id);
      if (answer && answer.status === "ready" && "content" in answer && answer.content) {
        return { items: [{ title: null, space: null, text: answer.content }] };
      }
    }
    throw new HttpError(404, "WeChat result unavailable");
  });
}
