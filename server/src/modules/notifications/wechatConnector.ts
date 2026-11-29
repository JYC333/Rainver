import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { WechatBindingChallenge, WechatBindingProgress, WechatConnectorState } from "@rainver/protocol";
import { tryWithSessionBoundAdvisoryLock } from "../../db/advisoryLock.js";
import type { ServerConfig } from "../../config.js";
import {
  decryptModelProviderApiKeySecretRefV1,
  encryptModelProviderApiKeySecretRefV1,
  loadOrCreateModelProviderApiKeyMasterKey,
} from "../providers/secretRefCrypto.js";
import { HttpError, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { withdrawQueuedExternalInputs } from "../rooms/index.js";
import { ILINK_ORIGIN, ILinkClient, ILinkError, ilinkOrigin, wechatSecretSchema, type WechatInboundText } from "./ilink.js";

const challengeSchema = z.object({ qr: z.string(), origin: z.string() });
export const wechatReceiveLock = (userId: string) => `wechat-receive:${userId}`;
export const wechatDeliveryLock = (userId: string) => `wechat-delivery:${userId}`;
export async function lockWechatDelivery(db: Queryable, userId: string): Promise<void> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", [wechatDeliveryLock(userId)]);
}

export async function retireWechatInputs(db: Queryable, userId: string): Promise<void> {
  const retired = await db.query<{ queued_message_id: string | null }>(
    `UPDATE wechat_room_inputs SET status='skipped', reply_context_ref=NULL, inbound_text_ref=NULL, system_reply=NULL
       WHERE user_id=$1 AND (status='pending' OR (status='skipped' AND EXISTS (
         SELECT 1 FROM room_queued_messages queued
          WHERE queued.id=wechat_room_inputs.queued_message_id AND queued.status='queued'
       ))) RETURNING queued_message_id`, [userId],
  );
  await withdrawQueuedExternalInputs(db, userId,
    retired.rows.flatMap(input => input.queued_message_id ? [input.queued_message_id] : []));
}

export interface WechatRoute {
  room_session_id: string;
  room_route_revision: string;
}

interface RoomInbound {
  persist(tx: Queryable, generation: string, route: WechatRoute | null, texts: WechatInboundText[]): Promise<void>;
}

const activeChallenge = "expires_at > now()";

export class WechatConnector {
  constructor(private readonly db: Queryable, private readonly config: ServerConfig, private readonly ilink = new ILinkClient()) {}

  private async seal(userId: string, binding: string, value: unknown): Promise<string> {
    const key = await loadOrCreateModelProviderApiKeyMasterKey(this.config.rainverHome);
    return encryptModelProviderApiKeySecretRefV1(JSON.stringify({ userId, binding, value }), key);
  }

  private async open<T>(ref: string, userId: string, binding: string, schema: z.ZodType<T>): Promise<T> {
    const key = await loadOrCreateModelProviderApiKeyMasterKey(this.config.rainverHome);
    const stored = JSON.parse(decryptModelProviderApiKeySecretRefV1(ref, key));
    if (stored.userId !== userId || stored.binding !== binding) throw new Error("WeChat credential binding mismatch");
    return schema.parse(stored.value);
  }

  async state(userId: string): Promise<WechatConnectorState> {
    const result = await this.db.query<{ ready: boolean }>(
      "SELECT ready FROM personal_notification_connectors WHERE user_id=$1 AND channel='wechat'", [userId],
    );
    const row = result.rows[0];
    return { status: row ? row.ready ? "connected" : "awaiting_message" : "disconnected" };
  }

  async start(userId: string): Promise<WechatBindingChallenge> {
    const id = randomUUID();
    const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
    await this.db.query(
      `INSERT INTO notification_connector_challenges (user_id,id,expires_at)
       VALUES ($1,$2,$3) ON CONFLICT (user_id) DO UPDATE
       SET id=excluded.id, expires_at=excluded.expires_at, secret_ref=NULL`,
      [userId, id, expiresAt],
    );
    try {
      const qr = await this.ilink.start();
      const secretRef = await this.seal(userId, id, { qr: qr.qrcode, origin: ILINK_ORIGIN });
      const saved = await this.db.query(
        `UPDATE notification_connector_challenges SET secret_ref=$3 WHERE user_id=$1 AND id=$2 AND ${activeChallenge}`,
        [userId, id, secretRef],
      );
      if (!saved.rowCount) throw new HttpError(409, "WeChat binding was replaced or cancelled");
      return { id, qr_content: qr.qrcode_img_content, expires_at: expiresAt };
    } catch (error) {
      await this.db.query("DELETE FROM notification_connector_challenges WHERE user_id=$1 AND id=$2", [userId, id]);
      throw error;
    }
  }

  async poll(userId: string, id: string, pin?: string): Promise<WechatBindingProgress> {
    const result = await this.db.query<{ secret_ref: string }>(
      `SELECT secret_ref FROM notification_connector_challenges
       WHERE user_id=$1 AND id=$2 AND ${activeChallenge} AND secret_ref IS NOT NULL`, [userId, id],
    );
    const row = result.rows[0];
    if (!row) return { status: "expired" };
    const challenge = await this.open(row.secret_ref, userId, id, challengeSchema);
    const progress = await this.ilink.poll(challenge.origin, challenge.qr, pin);
    if (progress.status.includes("need_verifycode")) return { status: "pin_required" };
    switch (progress.status) {
      case "wait": return { status: "waiting" };
      case "scaned": return { status: "scanned" };
      case "scaned_but_redirect": {
        if (!progress.redirect_host) throw new ILinkError();
        const origin = ilinkOrigin(`https://${progress.redirect_host}`);
        const ref = await this.seal(userId, id, { ...challenge, origin });
        await this.db.query(
          "UPDATE notification_connector_challenges SET secret_ref=$3 WHERE user_id=$1 AND id=$2 AND secret_ref=$4",
          [userId, id, ref, row.secret_ref],
        );
        return { status: "scanned" };
      }
      case "confirmed": {
        if (!progress.bot_token || !progress.ilink_user_id) throw new ILinkError();
        const ref = await this.seal(userId, id, {
          origin: ilinkOrigin(progress.baseurl || challenge.origin),
          token: progress.bot_token,
          recipient: progress.ilink_user_id,
        });
        return withQueryableTransaction(this.db, async tx => {
          await lockWechatDelivery(tx, userId);
          const claim = await tx.query(
            `DELETE FROM notification_connector_challenges WHERE user_id=$1 AND id=$2 AND ${activeChallenge} AND secret_ref=$3`,
            [userId, id, row.secret_ref],
          );
          if (!claim.rowCount) return { status: "expired" };
          await tx.query(
            `INSERT INTO personal_notification_connectors (user_id,channel,generation,secret_ref)
             VALUES ($1,'wechat',$2,$3) ON CONFLICT (user_id,channel) DO UPDATE
             SET generation=excluded.generation, secret_ref=excluded.secret_ref, ready=false,
                 room_session_id=NULL, room_route_revision=NULL, room_polled_at=NULL, room_choices=NULL`,
            [userId, id, ref],
          );
          await retireWechatInputs(tx, userId);
          return { status: "awaiting_message" };
        });
      }
      case "binded_redirect":
      case "expired":
      case "verify_code_blocked":
        await this.db.query("DELETE FROM notification_connector_challenges WHERE user_id=$1 AND id=$2 AND secret_ref=$3",
          [userId, id, row.secret_ref]);
        return { status: progress.status === "binded_redirect" ? "already_bound" : "expired" };
      default: throw new ILinkError();
    }
  }

  async cancel(userId: string, id: string): Promise<WechatConnectorState> {
    await this.db.query("DELETE FROM notification_connector_challenges WHERE user_id=$1 AND id=$2", [userId, id]);
    return this.state(userId);
  }

  async disconnect(userId: string): Promise<WechatConnectorState> {
    await withQueryableTransaction(this.db, async tx => {
      await lockWechatDelivery(tx, userId);
      await tx.query("DELETE FROM notification_connector_challenges WHERE user_id=$1", [userId]);
      await tx.query("DELETE FROM personal_notification_connectors WHERE user_id=$1 AND channel='wechat'", [userId]);
      await retireWechatInputs(tx, userId);
    });
    return { status: "disconnected" };
  }

  async refreshContext(userId: string, inbound?: RoomInbound, background = false): Promise<WechatConnectorState> {
    await tryWithSessionBoundAdvisoryLock(this.db, wechatReceiveLock(userId), async (db, signal) => {
      const row = (await db.query<{
        generation: string; secret_ref: string; ready: boolean;
        room_session_id: string | null; room_route_revision: string | null;
      }>(
        `SELECT generation,secret_ref,ready,room_session_id,room_route_revision
           FROM personal_notification_connectors WHERE user_id=$1 AND channel='wechat'`, [userId],
      )).rows[0];
      if (!row) return;
      const route = row.room_session_id && row.room_route_revision
        ? { room_session_id: row.room_session_id, room_route_revision: row.room_route_revision }
        : null;
      if (route && !inbound) throw new Error("Configured WeChat Room must persist inbound messages");
      if (background) {
        await db.query(`UPDATE personal_notification_connectors SET room_polled_at=now()
          WHERE user_id=$1 AND channel='wechat' AND generation=$2`,
        [userId, row.generation]);
      }
      const secret = await this.open(row.secret_ref, userId, row.generation, wechatSecretSchema);
      let received;
      try {
        received = await this.ilink.receive(secret, signal);
      } catch (error) {
        if (!(error instanceof ILinkError && error.sessionExpired)) throw error;
        await this.invalidateGeneration(userId, row.generation, db);
        return;
      }
      const { next, texts } = received;
      if (!texts.length && next.context === secret.context && next.cursor === secret.cursor) return;
      const ref = await this.seal(userId, row.generation, next);
      const saved = await withQueryableTransaction(db, async tx => {
        await lockWechatDelivery(tx, userId);
        const updated = await tx.query<{ room_session_id: string | null; room_route_revision: string | null }>(
          `UPDATE personal_notification_connectors SET secret_ref=$4, ready=$5
             WHERE user_id=$1 AND channel='wechat' AND generation=$2 AND secret_ref=$3
             RETURNING room_session_id,room_route_revision`,
          [userId, row.generation, row.secret_ref, ref, Boolean(next.context)],
        );
        const current = updated.rows[0];
        if (!current) return false;
        // Consume the old poll's cursor and dedupe its batch, but only the
        // exact route captured at poll start may receive its messages.
        const sameRoute = current.room_route_revision === row.room_route_revision
          && current.room_session_id === row.room_session_id;
        if (texts.length) await inbound?.persist(tx, row.generation, sameRoute ? route : null, texts);
        return true;
      });
      if (saved && !secret.context && next.context) {
        await this.confirmActivation(db, userId, row.generation, next, signal);
      }
    });
    return this.state(userId);
  }

  private async confirmActivation(db: Queryable, userId: string, generation: string,
    secret: z.infer<typeof wechatSecretSchema>, signal: AbortSignal): Promise<void> {
    const active = await db.query(
      "SELECT 1 FROM personal_notification_connectors WHERE user_id=$1 AND channel='wechat' AND generation=$2",
      [userId, generation],
    );
    if (!active.rowCount) return;
    try {
      await this.ilink.send(secret, `activation-${generation}`, "已连接 Rainver。现在可以开始个人对话，也可以在微信里查看和切换项目对话。", signal);
    } catch (error) {
      // An ambiguous response may already have reached the phone. Do not resend.
      if (error instanceof ILinkError && error.sessionExpired) await this.invalidateGeneration(userId, generation, db);
    }
  }

  async sealReplyContext(userId: string, inputId: string, context: string): Promise<string> {
    return this.seal(userId, inputId, context);
  }

  async openInboundText(userId: string, inputId: string, ref: string): Promise<string> {
    return this.open(ref, userId, inputId, z.string().min(1));
  }

  async deliverRoomReply(db: Queryable, userId: string, generation: string, secretRef: string, inputId: string, contextRef: string, text: string, signal: AbortSignal, beforePart: () => Promise<void>): Promise<void> {
    const secret = await this.open(secretRef, userId, generation, wechatSecretSchema);
    const context = await this.open(contextRef, userId, inputId, z.string().min(1));
    signal.throwIfAborted();
    try {
      await this.ilink.send({ ...secret, context }, inputId, text, signal, beforePart);
    } catch (error) {
      if (error instanceof ILinkError && error.sessionExpired) await this.invalidateGeneration(userId, generation, db, true);
      throw error;
    }
  }

  async deliver(userId: string, generation: string, secretRef: string, id: string, db: Queryable, signal: AbortSignal, text?: string): Promise<void> {
    const secret = await this.open(secretRef, userId, generation, wechatSecretSchema);
    try {
      await this.ilink.send(secret, id, text, signal);
    } catch (error) {
      if (error instanceof ILinkError && error.sessionExpired) {
        await this.invalidateGeneration(userId, generation, db, true);
      }
      throw error;
    }
  }

  private async invalidateGeneration(userId: string, generation: string, db = this.db, deliveryLockHeld = false): Promise<void> {
    await withQueryableTransaction(db, async tx => {
      if (!deliveryLockHeld) await lockWechatDelivery(tx, userId);
      const deleted = await tx.query(
        "DELETE FROM personal_notification_connectors WHERE user_id=$1 AND channel='wechat' AND generation=$2",
        [userId, generation],
      );
      if (deleted.rowCount) await retireWechatInputs(tx, userId);
    });
  }
}
