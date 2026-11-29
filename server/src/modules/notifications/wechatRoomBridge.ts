import { randomUUID } from "node:crypto";
import type { ServerConfig } from "../../config.js";
import { tryWithSessionBoundAdvisoryLock } from "../../db/advisoryLock.js";
import {
  enqueueExternalConversationText, externalConversation,
  lockRoomConversationQueue, readExternalConversationReply, withdrawQueuedExternalInputs,
} from "../rooms/index.js";
import { HttpError, type Queryable, withQueryableTransaction } from "../routeUtils/common.js";
import { ChatTurnError } from "../agents/chatOperations.js";
import { ConversationSessionConfigError } from "../sessions/sessionConfig.js";
import { ConversationInputError } from "../sessions/conversationInputService.js";
import { RunCreateValidationError } from "../runs/repository.js";
import { ConversationBackendError } from "../sessions/conversationBackendRepository.js";
import { ConversationTurnInProgressError } from "../sessions/conversationRuntimeSessionRepository.js";
import { WECHAT_MODEL_UNAVAILABLE } from "../runs/wechatReplyStatus.js";
import { ILinkClient, MAX_OUTBOUND_TEXT_BYTES, type WechatInboundText } from "./ilink.js";
import { WechatConnector, wechatDeliveryLock, type WechatRoute } from "./wechatConnector.js";
import { canDeliverWechatProjects, canDeliverWechatSpaces, describeWechatRoute, refreshWechatTaskProgress, resolveWechatNavigation, wechatChoiceNumber, type Navigation, type WechatRoomChoices, type WechatTaskProgress } from "./wechatNavigation.js";
import { queuePersonalWechatText, type StoredWechatReplyModel, wechatPersonalSpace } from "./wechatPersonalChat.js";
import { readWechatPersonalReply } from "./wechatPersonalReply.js";
import {
  auditWechatLookupRelease, confirmWechatLookup, createWechatLookup, prepareWechatLookupRelease,
  wechatLookupDisclosure, wechatLookupIntent, wechatLookupInternalOnly, wechatResultLink, WECHAT_LOOKUP_CONFIRMATION,
  type WechatLookup,
} from "./wechatLookup.js";
import { wechatHelp, wechatPersonalCommand, WECHAT_QUERY_MAX_LENGTH, WECHAT_QUERY_TOO_LONG } from "./wechatCommands.js";
import { listWechatNotificationDeliveries, renderWechatNotificationFollowup, wechatNotificationQuestion } from "./wechatNotificationFollowup.js";
import { parseWechatIntent } from "./wechatIntent.js";

interface SystemReply {
  text: string;
  sessions?: string[];
  projects?: string[];
  spaces?: string[];
  offersChoices?: boolean;
  notifications?: string[];
  taskProgress?: WechatTaskProgress[];
}

async function canDeliverNavigation(db: Queryable, userId: string, system: SystemReply) {
  const permitted = await Promise.all((system.sessions ?? []).map(session => externalConversation(db, userId, session)));
  return permitted.every(Boolean)
    && await canDeliverWechatSpaces(db, userId, system.spaces ?? [])
    && await canDeliverWechatProjects(db, userId, system.projects ?? [], system.taskProgress ?? []);
}

async function resolvePersonalLookup(tx: Queryable, userId: string, original: string,
  intent: Parameters<typeof createWechatLookup>[2]): Promise<
    { lookup: WechatLookup; reply?: never } | { lookup?: never; reply: SystemReply }
  > {
  if (intent.query.length > WECHAT_QUERY_MAX_LENGTH) return { reply: { text: WECHAT_QUERY_TOO_LONG } };
  if (wechatLookupInternalOnly(original)) return { reply: { text: "请在 Rainver 内查找和查看内容。" } };

  await tx.query("SAVEPOINT wechat_lookup");
  try {
    const lookup = await createWechatLookup(tx, userId, intent);
    await tx.query("RELEASE SAVEPOINT wechat_lookup");
    return { lookup };
  } catch (error) {
    await tx.query("ROLLBACK TO SAVEPOINT wechat_lookup");
    await tx.query("RELEASE SAVEPOINT wechat_lookup");
    if (!(error instanceof HttpError) || ![404, 409].includes(error.statusCode)) throw error;
    return { reply: { text: "暂时无法查找，请重新查询或回 Rainver 查看。" } };
  }
}

interface PendingReply {
  id: string;
  user_id: string;
  generation: string;
  queued_message_id: string | null;
  reply_context_ref: string | null;
  expired: boolean;
  system_reply: string | null;
  lookup_pointers: unknown;
  personal_run_id: string | null;
  inbound_text_ref: string | null;
}

export class WechatRoomBridge {
  private readonly connector: WechatConnector;

  constructor(private readonly db: Queryable, private readonly config: ServerConfig, ilink?: ILinkClient) {
    this.connector = new WechatConnector(db, config, ilink);
  }

  receive(userId: string, background = false) {
    return this.connector.refreshContext(userId, {
      persist: (tx, generation, route, texts) => this.persist(tx, userId, generation, route, texts),
    }, background);
  }

  private async navigationReply(tx: Queryable, userId: string, generation: string, id: string,
    currentSession: string | null, command: Navigation, original: string) {
    const selected = command.selected ?? currentSession;
    const offer = command.taskTargets ? {
      sessions: command.taskTargets.map(target => target.sessionId),
      task: { textRef: await this.connector.sealReplyContext(userId, `task:${generation}:${id}`, original), projects: command.taskTargets.map(target => target.projectId) },
    } : command.choices;
    const choices = offer ? { ...offer, receiptId: id, expiresAt: null } : null;
    await tx.query(
      `UPDATE personal_notification_connectors SET room_session_id=$2::varchar,
         room_route_revision=CASE WHEN room_session_id IS NOT DISTINCT FROM $2::varchar THEN room_route_revision ELSE $3 END,
         room_choices=NULLIF(COALESCE($4::jsonb, '{}'::jsonb) ||
           CASE WHEN $2::varchar IS NOT NULL OR $6::boolean
             THEN jsonb_strip_nulls(jsonb_build_object('focusProject', $7::varchar))
             ELSE jsonb_strip_nulls(jsonb_build_object('focusProject', room_choices->'focusProject'))
           END, '{}'::jsonb)
         WHERE user_id=$1 AND channel='wechat' AND generation=$5`,
      [userId, selected, selected ? randomUUID() : null, choices ? JSON.stringify(choices) : null, generation, command.focusProject !== undefined, command.focusProject ?? null],
    );
    const reply: SystemReply = { text: command.reply, sessions: command.sessions, projects: command.projects, spaces: command.spaces, taskProgress: command.taskProgress,
      ...(choices ? { offersChoices: true } : {}) };
    return { reply, choices, selected };
  }

  private async authorizedQueue(tx: Queryable, userId: string, session: string, getText: () => Promise<string>,
    projectId?: string): Promise<string | null> {
    const candidate = await externalConversation(tx, userId, session);
    if (!candidate) return null;
    await lockRoomConversationQueue(tx, candidate.space_id, candidate.session_id);
    // Confirmations fence the Room roster, and audience owners until the queue is durable.
    const target = await externalConversation(tx, userId, session, Boolean(projectId));
    if (!target || (projectId && (target.project_id !== projectId
      || !await canDeliverWechatProjects(tx, userId, [projectId], [])))) return null;
    return (await enqueueExternalConversationText(tx, userId, target, await getText())).id;
  }

  private async persist(tx: Queryable, userId: string, generation: string, route: WechatRoute | null, texts: WechatInboundText[]) {
    let selected = route?.room_session_id ?? null;
    const active = await tx.query(
      "SELECT 1 FROM users WHERE id=$1 AND status='active'", [userId],
    );
    if (!active.rowCount) return;
    const state = (await tx.query<{ room_choices: (WechatRoomChoices & { focusProject?: string }) | null }>(
      "SELECT room_choices FROM personal_notification_connectors WHERE user_id=$1 AND channel='wechat'", [userId],
    )).rows[0]?.room_choices ?? null;
    let choices = state?.receiptId ? state : null;
    let focusProject = state?.focusProject;
    const saveRoute = async () => {
      await tx.query(
        `UPDATE personal_notification_connectors SET room_session_id=$2,room_route_revision=$3,room_choices=$4::jsonb
           WHERE user_id=$1 AND channel='wechat' AND generation=$5`,
        [userId, selected, selected ? randomUUID() : null, choices || focusProject ? JSON.stringify({ ...choices, focusProject }) : null, generation],
      );
    };
    for (const message of texts) {
      const id = randomUUID();
      const inserted = await tx.query(
        `INSERT INTO wechat_room_inputs (id,user_id,generation,vendor_message_id,route_revision,created_at)
           VALUES ($1,$2,$3,$4,$3,clock_timestamp())
           ON CONFLICT (user_id,generation,vendor_message_id) DO NOTHING`,
        [id, userId, generation, message.id],
      );
      if (!inserted.rowCount) continue;
      const context = await this.connector.sealReplyContext(userId, id, message.context);
      let reply: SystemReply | null = null;
      let queuedId: string | null = null;
      let inboundRef: string | null = null;
      let lookup: WechatLookup | null = null;
      if (message.text === "/home") {
        selected = null;
        focusProject = undefined;
        choices = null;
        await saveRoute();
        reply = { text: "已返回微信个人对话。" };
      } else if (message.text === "/help" || message.text === "/where") {
        if (choices) {
          choices = null;
          await saveRoute();
        }
        if (message.text === "/help") reply = { text: wechatHelp(selected !== null) };
        else {
          const focused = !selected && focusProject
            ? await resolveWechatNavigation(tx, userId, "/where", null, true, undefined, false, focusProject) : null;
          reply = focused ? { text: focused.reply, projects: focused.projects } : await describeWechatRoute(tx, userId, selected);
          if (focused?.focusProject === null) {
            focusProject = undefined;
            await saveRoute();
          }
        }
      } else {
        const slash = message.text.trimStart().startsWith("/");
        const personalCommand = selected === null && slash ? wechatPersonalCommand(message.text) : null;
        const commandReply = personalCommand && "reply" in personalCommand ? personalCommand.reply : null;
        const confirmation = selected === null && message.text.trim() === WECHAT_LOOKUP_CONFIRMATION;
        const number = wechatChoiceNumber(message.text);
        const taskOffer = !selected && choices?.task ? choices : null;
        const taskSession = taskOffer?.expiresAt && taskOffer.expiresAt > Date.now()
          ? taskOffer.sessions?.[number - 1] : undefined;
        const lookupIntent = personalCommand && "lookup" in personalCommand ? personalCommand.lookup
          : selected === null && !slash ? wechatLookupIntent(message.text) : null;
        const navigation = personalCommand && "navigation" in personalCommand ? personalCommand.navigation : undefined;
        const notificationQuestion = !selected ? wechatNotificationQuestion(message.text) : null;
        const notificationChoice = !selected && number ? choices?.notifications : undefined;
        const noticeOfferValid = choices?.expiresAt && choices.expiresAt > Date.now();
        const notificationIds = notificationChoice
          ? (noticeOfferValid ? notificationChoice.slice(number - 1, number) : [])
          : notificationQuestion ? (await listWechatNotificationDeliveries(tx, userId, generation, null,
            notificationQuestion === "implicit" ? id : undefined)).map(row => row.id) : [];
        const followup = notificationChoice || (notificationQuestion && (notificationQuestion !== "implicit" || notificationIds.length));
        const command = !followup && !confirmation && !lookupIntent && !(taskOffer && number) && (!slash || navigation)
          ? await resolveWechatNavigation(tx, userId, message.text, taskOffer ? null : choices, selected === null, navigation, false, focusProject) : null;
        const hadChoices = choices !== null;
        choices = null;
        if (followup) {
          const menu = notificationIds.length > 1 && notificationQuestion !== "latest";
          const ids = menu ? notificationIds : notificationIds.slice(0, 1);
          if (menu) {
            const nav = { reply: "", choices: { notifications: ids } };
            ({ reply, choices } = await this.navigationReply(tx, userId, generation, id, selected, nav, message.text));
          } else if (hadChoices) await saveRoute();
          reply = ids.length ? { text: "", notifications: ids, ...(menu ? { offersChoices: true } : {}) }
            : { text: notificationChoice ? "通知编号已失效，请发 /notifications 重新查看。"
              : "没有找到当前微信绑定下可查看的项目通知。" };
        } else if (confirmation) {
          if (hadChoices) await saveRoute();
          lookup = await confirmWechatLookup(tx, userId, generation, id);
          if (!lookup) reply = { text: "查找确认已失效，请重新查询。" };
        } else if (taskOffer && number) {
          await saveRoute();
          const task = taskOffer.task!;
          const project = task.projects[number - 1];
          const delivered = taskSession && project && (await tx.query(
            `SELECT 1 FROM wechat_room_inputs WHERE id=$1 AND user_id=$2 AND generation=$3 AND status='accepted'`,
            [taskOffer.receiptId, userId, generation],
          )).rowCount;
          if (delivered && taskSession && project) {
            queuedId = await this.authorizedQueue(tx, userId, taskSession,
              () => this.connector.openInboundText(userId, `task:${generation}:${taskOffer.receiptId}`, task.textRef), project);
          }
          if (!queuedId) reply = { text: "确认编号已失效，或目标项目对话已不可用。请重新发送项目请求。" };
        } else if (command) {
          ({ reply, choices, selected } = await this.navigationReply(tx, userId, generation, id, selected, command, message.text));
          if (selected || command.focusProject !== undefined) focusProject = selected ? undefined : command.focusProject ?? undefined;
        } else {
          if (hadChoices) await saveRoute();
          if (lookupIntent) {
            const result = await resolvePersonalLookup(tx, userId, message.text, lookupIntent);
            lookup = result.lookup ?? null;
            reply = result.reply ?? null;
          } else if (commandReply) {
            reply = { text: commandReply };
          } else if (selected) {
            queuedId = await this.authorizedQueue(tx, userId, selected, async () => message.text);
            if (!queuedId) {
              selected = null;
              await saveRoute();
              reply = { text: "该对话已无法在微信继续。请回 Rainver 查看，或在微信个人对话里重新提问。" };
            }
          } else {
            inboundRef = await this.connector.sealReplyContext(userId, id, message.text);
          }
        }
      }
      await tx.query(
        `UPDATE wechat_room_inputs SET queued_message_id=$2,reply_context_ref=$3,system_reply=$4,inbound_text_ref=$5,lookup_pointers=$6
           WHERE id=$1`,
        [id, queuedId, context, reply ? JSON.stringify(reply) : null, inboundRef, lookup ? JSON.stringify(lookup) : null],
      );
    }
  }

  async receiveDue(): Promise<void> {
    const users = (await this.db.query<{ user_id: string }>(
      `SELECT c.user_id FROM personal_notification_connectors c JOIN users u ON u.id=c.user_id
        WHERE c.channel='wechat' AND u.status='active' ORDER BY c.room_polled_at NULLS FIRST, c.user_id LIMIT 8`,
    )).rows;
    const results = await Promise.allSettled(users.map(({ user_id }) => this.receive(user_id, true)));
    const failures = results.filter(result => result.status === "rejected").length;
    if (failures) throw new Error(`WeChat receive failed for ${failures} binding(s)`);
  }

  async deliverPending(): Promise<void> {
    const inputs = (await this.db.query<{ user_id: string; ids: string[] }>(
      `SELECT user_id,array_agg(id ORDER BY lane, created_at, id) AS ids
         FROM (
           SELECT DISTINCT ON (user_id, lane) id,user_id,lane,next_check_at,created_at
             FROM (
               SELECT id,user_id,next_check_at,created_at,CASE WHEN system_reply IS NOT NULL OR lookup_pointers IS NOT NULL THEN 0
                 WHEN queued_message_id IS NOT NULL THEN 1 ELSE 2 END AS lane
                 FROM wechat_room_inputs WHERE status='pending'
             ) pending
             ORDER BY user_id, lane, created_at, id
         ) oldest WHERE next_check_at <= now()
         GROUP BY user_id ORDER BY min(next_check_at), user_id LIMIT 8`,
    )).rows;
    const results = await Promise.allSettled(inputs.map(async ({ user_id, ids }) => {
      for (const id of ids) await this.deliver(user_id, id);
    }));
    const failures = results.filter(result => result.status === "rejected").length;
    if (failures) throw new Error(`WeChat reply processing failed for ${failures} binding(s)`);
  }

  private async deliver(userId: string, inputId: string): Promise<void> {
    await tryWithSessionBoundAdvisoryLock(this.db, wechatDeliveryLock(userId), async (db, signal) => {
      const delivery = await withQueryableTransaction(db, async tx => {
        const input = (await tx.query<PendingReply>(
          `SELECT id,user_id,generation,queued_message_id,reply_context_ref,system_reply,lookup_pointers,personal_run_id,inbound_text_ref,
                  created_at <= now() - interval '15 minutes' AS expired
             FROM wechat_room_inputs WHERE id=$1 AND user_id=$2 AND status='pending' AND next_check_at<=now()`,
          [inputId, userId],
        )).rows[0];
        if (!input) return null;
        const binding = (await tx.query<{ secret_ref: string; home_reply_model: StoredWechatReplyModel }>(
          `SELECT c.secret_ref,c.home_reply_model FROM personal_notification_connectors c
             JOIN users u ON u.id=c.user_id AND u.status='active'
            WHERE c.user_id=$1 AND c.channel='wechat' AND c.ready AND c.generation=$2`,
          [input.user_id, input.generation],
        )).rows[0];
        let sourceSession: string | null = null;
        let authorizedNavigation: SystemReply | null = null;
        let personalSourceText: string | null = null;
        let opensPersonalResult = false;
        let roomSourceText: string | null = null;
        let lookupPlan: Awaited<ReturnType<typeof prepareWechatLookupRelease>> = null;
        let reply: { status: "waiting" | "skipped" } | { status: "ready"; text: string } = { status: "skipped" };
        if (binding && !input.expired && input.reply_context_ref) {
          if (input.lookup_pointers) {
            const link = wechatResultLink(this.config.frontendUrl, input.id);
            await tx.query("SAVEPOINT wechat_lookup_release");
            try {
              lookupPlan = await prepareWechatLookupRelease(tx, userId, input.generation, input.lookup_pointers, this.config.frontendUrl, input.id);
              await tx.query("RELEASE SAVEPOINT wechat_lookup_release");
            } catch (error) {
              await tx.query("ROLLBACK TO SAVEPOINT wechat_lookup_release");
              await tx.query("RELEASE SAVEPOINT wechat_lookup_release");
              if (!(error instanceof HttpError) || ![403, 404, 409].includes(error.statusCode)) throw error;
            }
            reply = { status: "ready", text: lookupPlan?.needsConfirmation
              ? wechatLookupDisclosure(this.config.frontendUrl, input.id) : lookupPlan?.text ?? link };
          } else if (input.system_reply) {
            const system = JSON.parse(input.system_reply) as SystemReply;
            const offerCurrent = !system.offersChoices || Boolean((await tx.query(
              `SELECT 1 FROM personal_notification_connectors
                WHERE user_id=$1 AND channel='wechat' AND generation=$2 AND room_choices->>'receiptId'=$3`,
              [userId, input.generation, input.id],
            )).rowCount);
            if (offerCurrent) {
              if (system.notifications?.length) {
                const preview = await renderWechatNotificationFollowup(tx, this.config.frontendUrl, userId, input.generation,
                  system.notifications, Boolean(system.offersChoices));
                if (preview) authorizedNavigation = { ...system, text: preview };
              } else if (system.taskProgress?.length) {
                const fresh = await refreshWechatTaskProgress(tx, userId, system.taskProgress);
                if (fresh) {
                  const suffix = system.text.endsWith("还有更多项目，可以用更具体的名称缩小范围。")
                    ? system.text.slice(system.text.lastIndexOf("\n")) : "";
                  const path = fresh.taskProgress?.[0]?.overview?.path;
                  const link = path ? `\n\n在 Rainver 查看项目：${new URL(path, this.config.frontendUrl).href}` : "";
                  authorizedNavigation = { ...system, text: fresh.reply + suffix + link, taskProgress: fresh.taskProgress };
                }
              } else if (await canDeliverNavigation(tx, userId, system)) authorizedNavigation = system;
            }
            const text = authorizedNavigation?.text ?? (offerCurrent
              ? "访问权限或来源数据已变化，请重新查询或回 Rainver 查看。"
              : "对话选择已失效，请重新列出对话。");
            reply = { status: "ready", text: `Rainver\n\n${text}` };
          }
          else if (input.queued_message_id) {
            const source = (await tx.query<{ session_id: string }>(
              "SELECT session_id FROM room_queued_messages WHERE id=$1 AND user_id=$2", [input.queued_message_id, input.user_id],
            )).rows[0];
            const target = source && await externalConversation(tx, input.user_id, source.session_id);
            if (target) {
              sourceSession = target.session_id;
              reply = await readExternalConversationReply(tx, input.user_id, target, input.queued_message_id);
              if (reply.status === "ready") {
                roomSourceText = reply.text;
                if (Buffer.byteLength(reply.text) > MAX_OUTBOUND_TEXT_BYTES) {
                  const path = `/spaces/${encodeURIComponent(target.space_id)}/rooms/${encodeURIComponent(target.room_id)}`;
                  const url = new URL(path, this.config.frontendUrl);
                  url.searchParams.set("conversation", target.session_id);
                  reply = { status: "ready", text: `Rainver\n\n请在 Rainver 查看完整回复。\n${url.href}` };
                }
              }
            } else if (target) {
              reply = { status: "ready", text: "Rainver\n\n这段对话的内容只能在 Rainver 查看。" };
            }
          } else if (input.personal_run_id) {
            const spaceId = await wechatPersonalSpace(tx, input.user_id);
            if (spaceId) {
              const personal = await readWechatPersonalReply(tx, spaceId, input.user_id, input.personal_run_id);
              reply = personal;
              if (personal.status === "ready" && "content" in personal && personal.content && input.inbound_text_ref) {
                const original = await this.connector.openInboundText(userId, input.id, input.inbound_text_ref);
                const intent = parseWechatIntent(personal.content, original);
                if (intent !== undefined) {
                  personalSourceText = personal.text;
                  const current = intent && (await tx.query(
                    `SELECT 1 FROM personal_notification_connectors c
                      WHERE c.user_id=$1 AND c.channel='wechat' AND c.generation=$2 AND c.room_session_id IS NULL
                        AND NOT EXISTS (SELECT 1 FROM wechat_room_inputs newer
                          JOIN wechat_room_inputs source ON source.id=$3
                          WHERE newer.user_id=c.user_id AND newer.generation=c.generation
                            AND (newer.created_at,newer.id)>(source.created_at,source.id))`,
                    [userId, input.generation, input.id],
                  )).rowCount;
                  if (intent?.kind === "materials" || intent?.kind === "history") {
                    const result = current ? await resolvePersonalLookup(tx, userId, original, intent)
                      : { reply: { text: "查找请求已失效，请重新查询。" } };
                    if (result.lookup) {
                      await tx.query(
                        "UPDATE wechat_room_inputs SET lookup_pointers=$2,inbound_text_ref=NULL WHERE id=$1",
                        [input.id, JSON.stringify(result.lookup)],
                      );
                      return null;
                    }
                    reply = { status: "ready", text: `Rainver\n\n${result.reply.text}` };
                  } else {
                    const command = current && intent ? await resolveWechatNavigation(tx, userId, original, null, true, intent, true) : null;
                    if (command) {
                      ({ reply: authorizedNavigation } = await this.navigationReply(tx, userId, input.generation, input.id, null, command, original));
                      reply = { status: "ready", text: `Rainver\n\n${authorizedNavigation.text}` };
                    } else {
                      reply = { status: "ready", text: "Rainver\n\n未能识别可用的个人导航请求。请重新发送，或使用明确的导航短句。" };
                    }
                  }
                }
              }
              if (reply === personal && personal.status === "ready" && "content" in personal
                && Buffer.byteLength(personal.text) > MAX_OUTBOUND_TEXT_BYTES) {
                personalSourceText = personal.text;
                opensPersonalResult = true;
                reply = { status: "ready", text: wechatResultLink(this.config.frontendUrl, input.id) };
              }
            }
          } else if (input.inbound_text_ref) {
            const message = await this.connector.openInboundText(input.user_id, input.id, input.inbound_text_ref);
            await tx.query("SAVEPOINT wechat_personal_turn");
            try {
              const run = await queuePersonalWechatText(tx, this.config, input.user_id, message, binding.home_reply_model);
              if (run) {
                await tx.query("UPDATE wechat_room_inputs SET personal_run_id=$2 WHERE id=$1", [input.id, run.run_id]);
                reply = { status: "waiting" };
              }
              await tx.query("RELEASE SAVEPOINT wechat_personal_turn");
            } catch (error) {
              await tx.query("ROLLBACK TO SAVEPOINT wechat_personal_turn");
              await tx.query("RELEASE SAVEPOINT wechat_personal_turn");
              if (error instanceof ConversationTurnInProgressError) reply = { status: "waiting" };
              else if (!(error instanceof HttpError || error instanceof ChatTurnError || error instanceof ConversationBackendError
                || error instanceof ConversationSessionConfigError || error instanceof ConversationInputError
                || error instanceof RunCreateValidationError)) throw error;
            }
            if (reply.status === "skipped") reply = { status: "ready", text: `Rainver\n\n${WECHAT_MODEL_UNAVAILABLE}` };
          }
        }
        if (reply.status === "waiting") {
          await tx.query(
            `UPDATE wechat_room_inputs SET next_check_at=now()+interval '5 seconds'
              WHERE id=$1 AND status='pending'`, [input.id],
          );
          return null;
        }
        const claimed = await tx.query(
          `UPDATE wechat_room_inputs SET status=$2,reply_context_ref=NULL,inbound_text_ref=NULL,system_reply=NULL,
             lookup_pointers=COALESCE($3::jsonb,lookup_pointers)
           WHERE id=$1 AND status='pending'`,
          [input.id, reply.status === "ready" ? "attempted" : "skipped",
            opensPersonalResult ? JSON.stringify({ kind: "personal_reply" }) : lookupPlan?.needsConfirmation
              ? JSON.stringify({ ...lookupPlan.lookup, release: { state: "offered", digest: lookupPlan.digest } }) : null],
        );
        if (claimed.rowCount && input.expired && input.queued_message_id) {
          await withdrawQueuedExternalInputs(tx, input.user_id, [input.queued_message_id]);
        }
        return claimed.rowCount && binding && reply.status === "ready" ? {
          secretRef: binding.secret_ref, text: reply.text, input, sourceSession, authorizedNavigation,
          personalSourceText, roomSourceText, lookupPlan,
        } : null;
      });
      if (!delivery) return;
      const { input } = delivery;
      const plan = delivery.lookupPlan;
      let status = "accepted";
      const send = async (tx: Queryable) => {
        let preflightPassed = false;
        try {
          await this.connector.deliverRoomReply(tx, input.user_id, input.generation, delivery.secretRef,
            input.id, input.reply_context_ref!, delivery.text, signal, async () => {
              const active = await tx.query(
                `SELECT 1 FROM personal_notification_connectors c JOIN users u ON u.id=c.user_id AND u.status='active'
                   WHERE c.user_id=$1 AND c.channel='wechat' AND c.generation=$2 AND c.ready`
                   + (plan ? " FOR SHARE OF c,u" : ""),
                [userId, input.generation],
              );
              const source = delivery.sourceSession && await externalConversation(tx, userId, delivery.sourceSession);
              if (!active.rowCount || (delivery.sourceSession && !source)
                || (delivery.authorizedNavigation && !await canDeliverNavigation(tx, userId, delivery.authorizedNavigation))) {
                throw new Error("WeChat reply authority changed");
              }
              const notice = delivery.authorizedNavigation;
              if (notice?.notifications?.length && await renderWechatNotificationFollowup(tx, this.config.frontendUrl,
                userId, input.generation, notice.notifications, Boolean(notice.offersChoices)) !== notice.text) {
                throw new Error("WeChat notification authority changed");
              }
              if (plan) {
                const current = await prepareWechatLookupRelease(tx, userId, input.generation, input.lookup_pointers,
                  this.config.frontendUrl, input.id);
                if (!current || current.digest !== plan.digest || current.text !== plan.text
                  || current.needsConfirmation !== plan.needsConfirmation) throw new Error("WeChat lookup release changed");
                if (!current.needsConfirmation) await auditWechatLookupRelease(tx, userId, input.id, current);
              }
              if (source && input.queued_message_id) {
                const current = await readExternalConversationReply(tx, userId, source, input.queued_message_id);
                if (current.status !== "ready" || current.text !== delivery.roomSourceText) {
                  throw new Error("WeChat Room reply authority changed");
                }
              }
              if (input.personal_run_id && !input.lookup_pointers) {
                const spaceId = await wechatPersonalSpace(tx, userId);
                const current = spaceId && await readWechatPersonalReply(tx, spaceId, userId, input.personal_run_id);
                if (!current || current.status !== "ready" || current.text !== (delivery.personalSourceText ?? delivery.text)) {
                  throw new Error("WeChat personal reply authority changed");
                }
              }
              preflightPassed = true;
            });
        } catch (error) {
          if (plan && !preflightPassed) throw error;
          // iLink may already have accepted the message. Never replay a claimed send.
          status = "failed";
        }
      };
      // Lookup content fits in one part. Hold its release closure through the
      // physical attempt so permission edits cannot land between check and send.
      try {
        if (plan) await withQueryableTransaction(db, send);
        else await send(db);
      } catch {
        // Roll back failed lookup authorization SQL before settling the claim.
        status = "failed";
      }
      await withQueryableTransaction(db, async tx => {
        await tx.query("UPDATE wechat_room_inputs SET status=$2 WHERE id=$1 AND status='attempted'", [input.id, status]);
        if (status === "accepted" && delivery.authorizedNavigation?.offersChoices) {
          await tx.query(
            `UPDATE personal_notification_connectors
                SET room_choices=jsonb_set(room_choices,'{expiresAt}',to_jsonb($4::bigint))
              WHERE user_id=$1 AND channel='wechat' AND generation=$2 AND room_choices->>'receiptId'=$3`,
            [userId, input.generation, input.id, Date.now() + 120_000],
          );
        } else {
          await tx.query(
            `UPDATE personal_notification_connectors SET room_choices=NULLIF(jsonb_strip_nulls(jsonb_build_object('focusProject', room_choices->'focusProject')), '{}'::jsonb)
               WHERE user_id=$1 AND channel='wechat' AND generation=$2 AND room_choices->>'receiptId'=$3`,
            [userId, input.generation, input.id],
          );
        }
      });
    });
  }
}
