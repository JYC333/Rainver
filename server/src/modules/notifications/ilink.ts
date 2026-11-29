import { randomBytes } from "node:crypto";
import { z } from "zod";

export const ILINK_ORIGIN = "https://ilinkai.weixin.qq.com";
const CHANNEL_VERSION = "3.0.1";
export const MAX_OUTBOUND_TEXT_BYTES = 2_000;
const MAX_OUTBOUND_TEXT_PARTS = 4;
const OUTBOUND_TEXT_TRUNCATED = "\n\n请在 Rainver 查看完整回复。";
const wireString = z.string().min(1).max(8192);

export function ilinkOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new ILinkError(); }
  if (url.protocol !== "https:" || !/^(?:[a-z0-9-]+\.)*ilinkai\.weixin\.qq\.com$/.test(url.hostname)
      || url.username || url.password || url.port || url.pathname !== "/" || url.search || url.hash) {
    throw new ILinkError();
  }
  return url.origin;
}

export const wechatSecretSchema = z.object({
  origin: z.string().transform(ilinkOrigin),
  token: wireString,
  recipient: wireString,
  context: wireString.optional(),
  cursor: z.string().max(65536).optional(),
});
export type WechatSecret = z.infer<typeof wechatSecretSchema>;

const qrSchema = z.object({ qrcode: wireString, qrcode_img_content: wireString });
const statusSchema = z.object({
  status: z.string().max(128),
  bot_token: wireString.optional(),
  ilink_user_id: wireString.optional(),
  baseurl: wireString.optional(),
  redirect_host: wireString.optional(),
});
const resultSchema = z.object({ ret: z.number().optional(), errcode: z.number().optional() });
const updatesSchema = resultSchema.extend({
  get_updates_buf: z.string().max(65536).optional(),
  msgs: z.array(z.unknown()).optional(),
});
const inboundMessageSchema = z.object({
  from_user_id: wireString.optional(),
  group_id: z.string().nullish(),
  message_id: z.string().regex(/^[1-9]\d{0,19}$/).optional(),
  delete_time_ms: z.number().optional(),
  message_state: z.number().optional(),
  item_list: z.unknown(),
  message_type: z.number().optional(),
  context_token: wireString.optional(),
});
const textItems = z.array(z.object({
  type: z.literal(1),
  text_item: z.object({ text: z.string() }),
  ref_msg: z.null().optional(),
  is_completed: z.literal(true).optional(),
}));

export interface WechatInboundText {
  id: string;
  context: string;
  text: string;
}

export class ILinkError extends Error {
  constructor(readonly sessionExpired = false, readonly timedOut = false) {
    super("WeChat iLink request failed");
  }
}

function checkResult(result: z.infer<typeof resultSchema>): void {
  if ((result.ret ?? 0) !== 0 || (result.errcode ?? 0) !== 0) {
    throw new ILinkError(result.ret === -14 || result.errcode === -14);
  }
}

export class ILinkClient {
  constructor(private readonly transport: typeof fetch = fetch) {}

  private async call<T>(schema: z.ZodType<T>, origin: string, path: string, timeout: number,
    body?: Record<string, unknown>, token?: string, signal?: AbortSignal): Promise<T> {
    const deadline = AbortSignal.timeout(timeout);
    try {
      const headers: Record<string, string> = { "iLink-App-Id": "bot", "iLink-App-ClientVersion": "196609" };
      if (body) {
        headers["Content-Type"] = "application/json";
        headers.AuthorizationType = "ilink_bot_token";
        headers["X-WECHAT-UIN"] = Buffer.from(String(randomBytes(4).readUInt32BE())).toString("base64");
      }
      if (token) headers.Authorization = `Bearer ${token}`;
      const response = await this.transport(`${ilinkOrigin(origin)}/ilink/bot/${path}`, {
        method: body ? "POST" : "GET",
        headers,
        body: body ? JSON.stringify(token ? { ...body, base_info: { channel_version: CHANNEL_VERSION, bot_agent: "Rainver" } } : body) : undefined,
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new ILinkError(response.status === 401);
      }
      const reader = response.body?.getReader();
      if (!reader) throw new ILinkError();
      const chunks: Buffer[] = [];
      let bytes = 0;
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > 512 * 1024) {
          await reader.cancel();
          throw new ILinkError();
        }
        chunks.push(Buffer.from(chunk.value));
      }
      // iLink IDs are uint64. Node's reviver exposes the original token before
      // IEEE-754 rounding can collapse distinct messages onto the same key.
      const json = JSON.parse(Buffer.concat(chunks).toString("utf8"),
        (key, value, context?: { source?: string }) =>
          key === "message_id" && typeof value === "number" ? context?.source : value);
      return schema.parse(json);
    } catch (error) {
      // Upstream values (including secrets in parse failures) never reach logs or the API.
      if (error instanceof ILinkError) throw error;
      throw new ILinkError(false, deadline.aborted && !signal?.aborted);
    }
  }

  start() {
    return this.call(qrSchema, ILINK_ORIGIN, "get_bot_qrcode?bot_type=3", 10_000, { local_token_list: [] });
  }

  poll(origin: string, qr: string, pin?: string) {
    const query = new URLSearchParams({ qrcode: qr });
    if (pin) query.set("verify_code", pin);
    return this.call(statusSchema, origin, `get_qrcode_status?${query}`, 37_000);
  }

  async receive(secret: WechatSecret, signal?: AbortSignal): Promise<{
    next: WechatSecret;
    texts: WechatInboundText[];
  }> {
    const response = await this.call(updatesSchema, secret.origin, "getupdates", 37_000,
      { get_updates_buf: secret.cursor ?? "" }, secret.token, signal).catch(error => {
      if (error instanceof ILinkError && error.timedOut) return null;
      throw error;
    });
    if (!response) return { next: secret, texts: [] };
    checkResult(response);
    let context = secret.context;
    const texts: WechatInboundText[] = [];
    for (const raw of response.msgs ?? []) {
      const parsed = inboundMessageSchema.safeParse(raw);
      if (!parsed.success) continue;
      const message = parsed.data;
      if (message.message_type !== 1 || message.group_id || message.delete_time_ms
        || message.from_user_id !== secret.recipient || !message.context_token) continue;
      context = message.context_token;
      if (!message.message_id || (message.message_state !== undefined
        && message.message_state !== 0 && message.message_state !== 2)) continue;
      const items = textItems.safeParse(message.item_list);
      if (!items.success) continue;
      const text = items.data.map(item => item.text_item.text).join("\n");
      if (text.trim() && text.length <= 32_000 && !text.includes("\0")) {
        texts.push({ id: message.message_id, context, text });
      }
    }
    return { next: { ...secret, context, cursor: response.get_updates_buf || secret.cursor }, texts };
  }

  async send(secret: WechatSecret, deliveryId: string, text = "Rainver 有一条新的项目通知，请打开 Rainver 收件箱查看。", signal?: AbortSignal, beforePart?: () => Promise<void>): Promise<void> {
    if (!secret.context) throw new ILinkError();
    const parts = outboundTextParts(text);
    for (const [index, part] of parts.entries()) {
      signal?.throwIfAborted();
      await beforePart?.();
      const result = await this.call(resultSchema, secret.origin, "sendmessage", 10_000, {
        msg: {
          from_user_id: "",
          to_user_id: secret.recipient,
          client_id: `rainver-${deliveryId}${index ? `-${index + 1}` : ""}`,
          message_type: 2,
          message_state: 2,
          context_token: secret.context,
          item_list: [{ type: 1, text_item: { text: part } }],
        },
      }, secret.token, signal);
      // An absent ret is accepted. A rejection stops the remaining parts.
      checkResult(result);
    }
  }
}

function outboundTextParts(text: string): string[] {
  const bytes = Buffer.from(text, "utf8");
  const parts: string[] = [];
  let start = 0;
  while (bytes.length - start > MAX_OUTBOUND_TEXT_BYTES) {
    const last = parts.length === MAX_OUTBOUND_TEXT_PARTS - 1;
    const suffix = last ? OUTBOUND_TEXT_TRUNCATED : "";
    let end = start + MAX_OUTBOUND_TEXT_BYTES - Buffer.byteLength(suffix);
    // The first excluded byte must begin a complete UTF-8 code point.
    while ((bytes[end]! & 0xc0) === 0x80) end--;
    parts.push(bytes.subarray(start, end).toString("utf8") + suffix);
    if (last) return parts;
    start = end;
  }
  parts.push(bytes.subarray(start).toString("utf8"));
  return parts;
}
