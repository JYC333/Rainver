/**
 * `information.follow.propose` and its owner-only card (`information_follow`): the person asks their own Web personal
 * Assistant, in one sentence, to follow something or to change a topic, and confirms it on a card only they see.
 *
 * Drafting (the person's own personal Assistant turn, `libraryLinkReader`, while its launch is current):
 * - the duplicate check reads all of the person's personal topics of this Space (`existingTopics`, not a ranked top
 *   few). Only an equivalent one (same normalized request) is reused without asking: already followed (and not paused)
 *   → nothing is drafted (`information_follow_already_following`), or `information_follow_frequency_differs` when it is
 *   checked less often than asked (its results are not passed off as meeting the request; `schedule.update` changes it);
 *   otherwise a `reuse` card. A merely similar topic is only a hint: the `create` card names it (`similar_here`, at most
 *   20 shown and the rest counted; the whole set is bound by the server-only `similar_here_digest`) and says accepting
 *   adds a separate topic; the person may instead choose it (`use_goal_id`, copied from `information.center.read show
 *   follows`, a `reuse` card with `reuse_basis: chosen`). Their titles stay on the owner's card: the model result only
 *   carries `similar_here_count` and how to choose. Matches in other Spaces are only counted on the card, never named to the Agent or copied;
 * - `goal_id` adjusts a topic the person manages in this Space (personal scope), through the topic's own conversation;
 * - the executor is chosen and bound now, and shown on the card: for a new topic the person's own active Agent with an
 *   enabled runtime configuration (default first, never the managed Assistant, which cannot run a topic's planning or
 *   collection); for a reused or adjusted topic the topic's own Agent. None usable: nothing is drafted
 *   (`information_follow_executor_required`) and the Agent is told how the person sets one up;
 * - a frequency the card would not apply (an adjusted topic, or a reused one already followed or paused) is carried as
 *   `requested_interval_seconds` and shown with the way to change it (`schedule.update`), never silently dropped. A
 *   reused topic that is paused is only kept: the card says it stays paused and how to resume it, and promises no
 *   frequency, budget or schedule (`informationFollowCardStarts`);
 * - asking again in this conversation shows the same pending card (`proposal_card_placements`), never a second one.
 *
 * Accepting (`registerInformationFollowApplier`, the owner deciding on their own card), serialized per person and Space
 * (`information-follow:<space>:<person>` transaction lock) so cards drafted in different conversations, or one after
 * another, are judged against what the earlier acceptance committed:
 * - the bound executor is re-checked as it is; an unavailable one refuses (`information_follow_executor_unavailable`)
 *   and no other Agent is chosen; a changed runtime configuration behind the same ids (the card's server-only
 *   `executor_binding` digest) refuses (`information_follow_executor_changed`); a card drafted before executors or their
 *   configuration were bound is outdated;
 * - create: an equivalent personal topic (same Space, same normalized request) accepted first is reused when its
 *   executor is the card's: already followed → nothing new (`already_following`), paused → left paused, otherwise
 *   followed with the card's limits. A similar set that is no longer the one drafted (whole set by digest, e.g. a new
 *   one appeared), or an equivalent one under another executor, refuses as outdated (`information_follow_card_outdated`):
 *   no fuzzy merge and no widened executor; similar topics the card was drafted with stay as they are. Otherwise
 *   `SourceGoalConversation.beginIn` with the confirmed follow, keyed by the card;
 * - reuse: the matching topic is followed with the card's limits when it has no confirmed follow yet; a paused or already
 *   followed topic is left as it is (never resumed behind the person's back, never scheduled twice). A card that only
 *   kept the topic (drafted followed or paused) never starts a follow: when the topic is by then neither followed nor
 *   paused it refuses as outdated;
 * - adjust: the request is sent as the owner's message to the topic's own conversation (`sendIn`), which re-plans it;
 *   a new plan still waits for the owner's confirmation on the topic page.
 * Post-commit: a follow that activated a plan runs the goal's own `afterFollow` (`informationFollowAfterCommit`).
 */
import { createHash, createHmac, hkdfSync } from "node:crypto";
import {
  INFORMATION_FOLLOW_PROPOSAL, InformationFollowProposalPayloadSchema, InformationFollowProposeInputSchema,
  SourceGoalBudgetSchema, informationFollowCardStarts, type InformationFollowExecutor, type InformationFollowProposalPayload, type InformationFollowSimilarTopic, type OperationActor, type SystemActionId,
} from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { lockActivePerson } from "../access/activePerson.js";
import { launchReads } from "../agents/personalAccountRead.js";
import { stableJsonStringify } from "../evolution/hash.js";
import { loadOrCreateModelProviderApiKeyMasterKey } from "../providers/secretRefCrypto.js";
import type { ProposalApplierRegistry } from "../proposals/applierRegistry.js";
import { insertProposalRow } from "../proposals/reviewPackets.js";
import { dbPool, HttpError, withQueryableTransaction, type Pool, type Queryable } from "../routeUtils/common.js";
import type { AgentRunRecord, RunRecord } from "../runs/repository.js";
import { runToolRequest } from "../runs/runToolRequest.js";
import type { SystemActionExecutor } from "../systemActions/gateway.js";
import { hidden, OperationRefusal } from "../systemActions/operations/errors.js";
import { SourceGoalConversation } from "../sources/goals/conversation.js";
import { requireNativeCollector } from "../sources/goals/nativeSafety.js";
import { libraryLinkReader } from "../sources/libraryLinks/turn.js";
import { readSimilar, topicSimilarity, topicTokens } from "./readModel.js";
import { readableGoal } from "./repository.js";

const TOOL = "information.follow.propose";
const DAY = 86_400;
/**
 * A personal topic of this Space this close to a new request is named on the card as similar: a hint the person decides
 * on (a separate topic, or `use_goal_id`), never taken as the same topic. Only an equivalent request (same normalized
 * text) is reused without asking.
 */
const SIMILAR_SCORE = 0.6;

type Refusal = "information_personal_assistant_required" | "information_follow_not_adjustable" | "information_follow_already_following" | "information_follow_executor_required"
  | "information_follow_not_reusable" | "information_follow_frequency_differs";
const refusal = (error: Refusal, message: string) => ({ modelResult: { ok: false as const, error, message }, summary: { tool_name: TOOL, ok: false, error } });
const normalized = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

const RESUME = "resume it on the topic page (Information → My follows) or by asking the Assistant";
const every = (seconds: number) => seconds % DAY === 0
  ? `every ${seconds / DAY === 1 ? "day" : `${seconds / DAY} days`}`
  : `every ${Math.round(seconds / 3600) === 1 ? "hour" : `${Math.round(seconds / 3600)} hours`}`;

/**
 * What the person reads on their card before deciding (also the Proposal's stored summary and the fallback where the
 * localized card details cannot be shown). The conditions come first and the request last, so a long request is the
 * only part ever shortened.
 */
export function informationFollowCardSummary(payload: InformationFollowProposalPayload): string {
  const limits = `checked ${every(payload.interval_seconds)}, at most ${payload.requests_per_run} searches per check and ${payload.items_per_source} items per Source`;
  const topic = payload.topic_title ? `"${payload.topic_title}"` : "your matching topic";
  const similar = payload.similar_here ?? [];
  const total = Math.max(payload.similar_here_count ?? 0, similar.length);
  const named = similar.slice(0, 3).map(t => `"${(t.title ?? "untitled").slice(0, 80)}"`).join(", ") + (total > 3 ? ` and ${total - 3} more` : "");
  const chosen = payload.mode === "reuse" && payload.reuse_basis === "chosen"
    ? `You chose to use ${topic} and its results instead of a separate new topic; it keeps looking for what it already describes, not this request's wording (ask to adjust it to change that). `
    : "";
  const what = payload.mode === "adjust"
    ? `Change ${topic}: accepting sends the request below to the topic's own conversation, which plans the change; you confirm the new plan on the topic page before collection changes.`
    : payload.mode === "reuse"
      ? payload.current_interval_seconds
        ? `You already follow ${topic} here: accepting adds nothing new and schedules nothing twice.${payload.goal_status === "paused" ? ` It is paused and stays paused: accepting does not resume it; ${RESUME}.` : ""}`
        : payload.goal_status === "paused"
          ? `You already have ${topic} here, paused and not followed: accepting keeps it as it is instead of adding a second topic. It stays paused, nothing is scheduled and no frequency or budget is set; to have it run, ${RESUME}, then ask again to follow it.`
          : `You already have ${topic} here: accepting follows it (${limits}) instead of adding a second topic.`
      : similar.length
        ? `Follow a new personal topic, separate from your similar topic(s) here (${named}): accepting adds an independent topic with its own schedule and results, and those stay as they are. To use one of them and its results instead, decline and ask the Assistant to use it. A plan is prepared, its first collection runs, and it is then ${limits}.`
        : `Follow a new personal topic: a plan is prepared, its first collection runs, and it is then ${limits}.`;
  const executor = payload.executor
    ? ` Run by your Agent "${payload.executor.agent_name}" (${payload.executor.profile_name}${payload.executor.model_name ? `, ${payload.executor.model_name}` : ""}); no other Agent is used.`
    : "";
  const frequency = payload.requested_interval_seconds
    ? ` You asked for checks ${every(payload.requested_interval_seconds)}: this card does not change the frequency${payload.current_interval_seconds ? ` (it stays ${every(payload.current_interval_seconds)})` : ""}; ask the Assistant to change the schedule, or change it on the topic page.`
    : payload.mode === "adjust" ? " Its frequency stays as it is." : "";
  const elsewhere = payload.similar_elsewhere ? ` ${payload.similar_elsewhere} similar topic(s) in your other Spaces stay as they are.` : "";
  const fixed = `${chosen}${what}${executor}${frequency}${elsewhere} Only you see it: results appear under Information and on the topic page, nothing is shared with a Project or anyone else. Pause, resume or delete it any time there or by asking. Nothing happens until you accept.`;
  const room = Math.max(40, 2000 - fixed.length - 14);
  const request = payload.request.length > room ? `${payload.request.slice(0, room - 1)}…` : payload.request;
  return `${fixed} Request: "${request}"`.slice(0, 2000);
}

/** A display row of the person's own Agent and runtime configuration that may plan and collect for a topic. */
type ExecutorRow = { agent_id: string; agent_name: string; runtime_profile_id: string; profile_name: string; model_name: string | null };
const EXECUTOR_SQL = `SELECT a.id AS agent_id,a.name AS agent_name,p.id AS runtime_profile_id,p.name AS profile_name,p.model_name
  FROM agents a JOIN agent_runtime_profiles p ON p.agent_id=a.id AND p.space_id=a.space_id
 WHERE a.space_id=$1 AND a.owner_user_id=$2 AND a.status='active' AND a.agent_kind<>'system_assistant' AND p.enabled=true`;

/** Native search when the configuration can collect itself, else an API binding. */
async function searchPath(db: Queryable, profileId: string): Promise<"agent" | "api"> {
  try { await requireNativeCollector(db, profileId); return "agent"; } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return "api";
  }
}

/**
 * A keyed digest of the runtime configuration a card's executor runs with: everything that decides what runs and where
 * (model, provider, runtime, backend, host, workspace, configuration and policy), keyed with the instance's master key
 * (HKDF, as personal account selectors are) so it names nothing and cannot be enumerated. Stored only in the card's
 * server-side payload; never on the card read or in a model result. Null: no such configuration.
 */
async function executorBinding(db: Queryable, config: ServerConfig, spaceId: string, executor: Pick<InformationFollowExecutor, "agent_id" | "runtime_profile_id">): Promise<string | null> {
  const row = (await db.query(
    `SELECT p.agent_id,p.id,p.runtime_key,p.backend_mode,p.model_provider_id,p.model_name,p.execution_host_id,p.workspace_location_id,
            p.workspace_mode,p.runtime_installation,p.runtime_config_json,p.runtime_policy_json
       FROM agent_runtime_profiles p WHERE p.space_id=$1 AND p.agent_id=$2 AND p.id=$3`, [spaceId, executor.agent_id, executor.runtime_profile_id])).rows[0];
  if (!row) return null;
  const masterKey = await loadOrCreateModelProviderApiKeyMasterKey(config.rainverHome);
  const key = Buffer.from(hkdfSync("sha256", masterKey, Buffer.alloc(0), "information-follow-executor-v1", 32));
  return createHmac("sha256", key).update(stableJsonStringify(row), "utf8").digest("hex");
}

/**
 * The executor a new topic is bound to when drafted: the person's own active Agent with an enabled Profile here,
 * default first, never the managed Assistant (it runs only through a Room conversation, so a planning Run bound to it
 * could never start). None: null.
 */
async function draftExecutor(db: Queryable, spaceId: string, userId: string): Promise<InformationFollowExecutor | null> {
  const row = (await db.query<ExecutorRow>(`${EXECUTOR_SQL} ORDER BY p.is_default DESC,a.created_at,a.id,p.id LIMIT 1`, [spaceId, userId])).rows[0];
  return row ? { ...row, search_path: await searchPath(db, row.runtime_profile_id) } : null;
}

/** A topic's own executor, when it is still the person's usable Agent and Profile; else null. */
async function goalExecutor(db: Queryable, spaceId: string, userId: string, goal: { agent_id: string | null; runtime_profile_id: string | null; search_path: string | null }) {
  if (!goal.agent_id || !goal.runtime_profile_id) return null;
  const row = (await db.query<ExecutorRow>(`${EXECUTOR_SQL} AND a.id=$3 AND p.id=$4`, [spaceId, userId, goal.agent_id, goal.runtime_profile_id])).rows[0];
  return row ? { ...row, search_path: goal.search_path === "api" ? "api" as const : "agent" as const } : null;
}

/** The goal fields the card is judged by. `lock`: held until the decision commits. */
async function goalState(db: Queryable, goalId: string, lock = false) {
  return (await db.query<{ agent_id: string | null; runtime_profile_id: string | null; search_path: string | null; status: string; interval_seconds: number | null; followed: boolean; title: string | null }>(
    `SELECT g.agent_id,g.runtime_profile_id,g.compatibility_json->>'search_path' AS search_path,g.status,
            (g.follow_json->>'interval_seconds')::int AS interval_seconds,g.follow_json IS NOT NULL AS followed,
            left(COALESCE(NULLIF(v.plan_json->>'title',''),g.intent_json->>'intent'),200) AS title
       FROM source_goals g LEFT JOIN source_goal_versions v ON v.id=g.active_version_id AND v.goal_id=g.id
      WHERE g.id=$1${lock ? " FOR UPDATE OF g" : ""}`, [goalId])).rows[0];
}

const SETUP_REQUIRED = "The person has no Agent of their own here that can plan and collect for a topic: the managed personal Assistant cannot run a topic's planning or collection. Nothing was drafted. Tell them to add their own Agent with an enabled runtime configuration (model) under Agents → New Agent, or enable one on an existing Agent, then ask again. Information → Follow something new needs the same.";

export async function proposeInformationFollow(config: ServerConfig, run: RunRecord, rawInput: unknown, idempotencyKey: string | null) {
  const input = InformationFollowProposeInputSchema.parse(rawInput);
  const caller = runToolRequest();
  const pool = dbPool(config);
  const person = caller?.launchId && !caller.signal?.aborted ? await libraryLinkReader(pool, run) : null;
  if (!person || !caller) return refusal("information_personal_assistant_required", "Following is set up only in the person's own personal Assistant conversation. Say so, and that they can ask there or use Information → Follow something new in the app.");
  const space = run.space_id;
  // Similar topics in the person's other Spaces are only counted on the card; this Space is judged in the transaction.
  const similar = input.goal_id || input.use_goal_id ? { matches: [] } : await readSimilar(pool, config, person, input.request);
  return withQueryableTransaction(pool, async tx => {
    await lockActivePerson(tx, space, person);
    if (await launchReads(tx, run as AgentRunRecord, caller, true) === null) throw new HttpError(403, "The follow launch is no longer authorized.");
    if (idempotencyKey) {
      const replay = (await tx.query<{ id: string; status: string; payload_json: InformationFollowProposalPayload }>(
        `SELECT p.id,p.status,p.payload_json FROM proposals p WHERE p.space_id=$1 AND p.created_by_run_id=$2 AND p.proposal_type=$3 AND p.action_idempotency_key=$4
         UNION ALL SELECT p.id,p.status,p.payload_json FROM proposal_card_placements pl JOIN proposals p ON p.id=pl.proposal_id AND p.space_id=pl.space_id
          WHERE pl.space_id=$1 AND pl.run_id=$2 AND pl.tool_call_id=$4 AND p.proposal_type=$3 LIMIT 1`,
        [space, run.id, INFORMATION_FOLLOW_PROPOSAL, idempotencyKey])).rows[0];
      if (replay) return accepted(replay.id, replay.status, replay.payload_json.mode, replay.payload_json);
    }

    let mode: InformationFollowProposalPayload["mode"] = "create";
    let goal: { id: string; status: string } | null = null;
    let basis: "equivalent" | "chosen" | null = null;
    let similarHere: InformationFollowSimilarTopic[] = [];
    const requested = input.interval_hours ? input.interval_hours * 3600 : null;
    const ownTopic = async (goalId: string) => {
      const found = await readableGoal(tx, person, { space_id: space, goal_id: goalId }, true);
      return found && found.owner_user_id === person && found.project_id === null && found.status !== "deleted" ? found : null;
    };
    if (input.goal_id && input.use_goal_id) {
      return refusal("information_follow_not_reusable", "Pass goal_id to change a topic, or use_goal_id to use an existing topic instead of a new one, not both.");
    }
    if (input.goal_id) {
      const found = await readableGoal(tx, person, { space_id: space, goal_id: input.goal_id }, true);
      if (!found || found.owner_user_id !== person || found.project_id !== null || found.status === "deleted") {
        return refusal("information_follow_not_adjustable", "Only a personal topic the person manages in this conversation's Space can be changed here. Copy goal_id from information.center.read show follows (managed_by_you true, scope personal, this space_id); a Project topic is changed on its page by its manager.");
      }
      mode = "adjust";
      goal = { id: found.id, status: found.status };
    } else {
      // Reused without asking only when equivalent (same normalized request, whatever the similarity ranking); a topic the
      // person explicitly chose; otherwise similar topics are only named on the card.
      let found: Awaited<ReturnType<typeof ownTopic>> = null;
      if (input.use_goal_id) {
        found = await ownTopic(input.use_goal_id);
        if (!found) {
          return refusal("information_follow_not_reusable", "use_goal_id must be a personal topic the person manages in this conversation's Space (copy it from information.center.read show follows). Nothing was drafted.");
        }
        basis = "chosen";
      } else {
        const existing = await existingTopics(tx, space, person, input.request);
        found = existing.equivalent ? await ownTopic(existing.equivalent) : null;
        if (found) basis = "equivalent";
        else similarHere = existing.similar;
      }
      if (found) {
        const state = await goalState(tx, found.id);
        if (state?.followed && found.status !== "paused") {
          // Its results are reused only when it is checked at least as often as asked; a slower topic is not passed off
          // as covering the request, and no second schedule is drafted: its own schedule is changed instead.
          if (requested && state.interval_seconds && state.interval_seconds > requested) {
            return refusal("information_follow_frequency_differs", `The person already follows this topic here, but it is checked ${every(state.interval_seconds)}, less often than the ${every(requested)} they asked for, so its results do not meet that and nothing was drafted or scheduled twice. Tell them so; if they want it checked more often, after they agree use schedule.update (category source_goal, its goal_id from information.center.read show follows).`);
          }
          return refusal("information_follow_already_following", "The person already follows this topic in this Space, so nothing new was drafted and nothing is scheduled twice. Tell them it is under Information → My follows; to change how often it runs use schedule.update (category source_goal, its goal_id from information.center.read show follows), to change what it looks for call this tool again with its goal_id.");
        }
        mode = "reuse";
        goal = { id: found.id, status: found.status };
      }
    }
    const state = goal ? await goalState(tx, goal.id) : null;
    const executor = state ? await goalExecutor(tx, space, person, state) : await draftExecutor(tx, space, person);
    if (!executor) {
      return refusal("information_follow_executor_required", state
        ? "The topic's own Agent or its runtime configuration is no longer usable, so nothing was drafted and no other Agent is put in its place. Tell the person to open the topic page (Information → My follows) and choose an Agent there, or enable that Agent's configuration under Agents, then ask again."
        : SETUP_REQUIRED);
    }
    const elsewhere = similar.matches.filter(match => match.space_id !== space).length;
    const budget = SourceGoalBudgetSchema.parse({});
    const current = state?.followed ? state.interval_seconds : null;
    // The card applies a frequency only when it starts a follow: a new topic, or a reused one neither followed nor paused.
    const applies = informationFollowCardStarts({ mode, goal_status: goal?.status ?? null, current_interval_seconds: current });
    const payload = InformationFollowProposalPayloadSchema.parse({
      proposal_type: INFORMATION_FOLLOW_PROPOSAL, action_id: TOOL, mode, request: input.request.trim(), goal_id: goal?.id ?? null,
      goal_status: goal?.status ?? null, interval_seconds: applies ? requested ?? DAY : current ?? requested ?? DAY,
      requests_per_run: budget.requests_per_run, items_per_source: budget.items_per_source, similar_elsewhere: elsewhere,
      executor, topic_title: state?.title ?? null, current_interval_seconds: current,
      requested_interval_seconds: !applies && requested && requested !== current ? requested : null,
      reuse_basis: mode === "reuse" ? basis : null,
      // The card names at most 20; the whole set is bound by its digest, so acceptance and re-placement judge all of it.
      ...(mode === "create" && similarHere.length
        ? { similar_here: similarHere.slice(0, 20), similar_here_count: similarHere.length, similar_here_digest: similarDigest(similarHere) }
        : {}),
      executor_binding: await executorBinding(tx, config, space, executor),
    });

    // The same request again in this conversation shows the card already there.
    if (run.session_id) {
      const pending = (await tx.query<{ id: string; status: string; payload_json: InformationFollowProposalPayload; created_by_run_id: string }>(
        `SELECT p.id,p.status,p.payload_json,p.created_by_run_id FROM proposals p JOIN runs r ON r.id=p.created_by_run_id AND r.space_id=p.space_id
          WHERE p.space_id=$1 AND p.owner_user_id=$2 AND p.proposal_type=$3 AND p.visibility='private' AND p.status='pending'
            AND (p.expires_at IS NULL OR p.expires_at>now()) AND r.session_id=$4 ORDER BY p.created_at DESC,p.id LIMIT 50`,
        [space, person, INFORMATION_FOLLOW_PROPOSAL, run.session_id])).rows
        .find(row => row.payload_json.mode === payload.mode && row.payload_json.goal_id === payload.goal_id
          && normalized(row.payload_json.request) === normalized(payload.request) && row.payload_json.interval_seconds === payload.interval_seconds
          && (row.payload_json.requested_interval_seconds ?? null) === (payload.requested_interval_seconds ?? null)
          && (row.payload_json.goal_status ?? null) === (payload.goal_status ?? null)
          && (row.payload_json.current_interval_seconds ?? null) === (payload.current_interval_seconds ?? null)
          && row.payload_json.executor?.agent_id === executor.agent_id && row.payload_json.executor?.runtime_profile_id === executor.runtime_profile_id
          // A card drafted for another runtime configuration, or with other similar topics, is never shown again.
          && !!payload.executor_binding && row.payload_json.executor_binding === payload.executor_binding
          && (row.payload_json.reuse_basis ?? null) === (payload.reuse_basis ?? null)
          && (row.payload_json.similar_here_digest ?? null) === (payload.similar_here_digest ?? null)
          && (row.payload_json.similar_here?.length ?? 0) === (payload.similar_here?.length ?? 0));
      if (pending) {
        if (pending.created_by_run_id !== run.id) {
          await tx.query(`INSERT INTO proposal_card_placements (proposal_id,space_id,run_id,tool_call_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
            [pending.id, space, run.id, idempotencyKey]);
        }
        return accepted(pending.id, pending.status, pending.payload_json.mode, payload);
      }
    }
    const proposal = await insertProposalRow(tx, {
      spaceId: space, proposalType: INFORMATION_FOLLOW_PROPOSAL,
      title: mode === "adjust" ? "Change a followed topic" : applies ? "Follow a topic" : "Keep an existing topic", summary: informationFollowCardSummary(payload),
      rationale: "Drafted from the person's request in their own personal Assistant conversation. Only they can accept it.",
      payload: payload as unknown as Record<string, unknown>,
      createdByUserId: null, createdByAgentId: run.agent_id, createdByRunId: run.id, ownerUserId: person,
      visibility: "private", riskLevel: "medium", projectId: null, actionIdempotencyKey: idempotencyKey,
    });
    return accepted(proposal.id, proposal.status, mode, payload);
  });
}

function accepted(proposalId: string, status: string, mode: InformationFollowProposalPayload["mode"], payload?: InformationFollowProposalPayload) {
  const kept = payload?.mode === "reuse" && payload.goal_status === "paused"
    ? " It is paused: accepting keeps it paused, starts nothing and sets no frequency or budget. Tell the person so, and that to have it run they resume it on the topic page (Information → My follows) or ask you (schedule.set_status), then ask again to follow it if it is not followed."
    : "";
  // Similar topics' titles stay on the person's own card; the model only learns that there are some and how to pick one
  // through its own authorized read.
  const similarCount = mode === "create" ? Math.max(payload?.similar_here_count ?? 0, payload?.similar_here?.length ?? 0) : 0;
  const what = mode === "adjust" ? "The topic is not changed yet."
    : mode === "reuse" ? `${payload?.reuse_basis === "chosen" ? "The topic they chose is used instead of a separate one" : "The same topic they already have is reused"}: nothing is scheduled twice.${kept}`
      : similarCount
        ? "Nothing is followed yet. Their card names similar topics of theirs here (only they see which), not the same: accepting adds a separate topic and leaves those as they are. Tell them to check the card; if they would rather use one of them and its results, read information.center.read show follows, copy the goal_id of the topic they name, and call this tool again with it as use_goal_id."
        : "Nothing is followed yet.";
  const frequency = payload?.requested_interval_seconds
    ? ` The card does not change how often the topic runs; tell the person so, and if they still want checks ${every(payload.requested_interval_seconds)}, use schedule.update (category source_goal) after they accept.`
    : "";
  return {
    modelResult: {
      ok: true as const, proposal_id: proposalId, status, mode, ...(similarCount ? { similar_here_count: similarCount } : {}),
      next_step: `${what}${frequency} The person accepts or declines the card in this conversation; only they see it, with the Agent that will run it. After they accept, read information.center.read show follows to report the topic's state and first results, and use monitoring.status.list and schedule.set_status / schedule.run_now / schedule.update to pause, resume, run once or change frequency. Do not claim anything is followed before that.`,
    },
    // Run evidence stays content-free.
    summary: { tool_name: TOOL, ok: true },
  };
}

const refused = (code: string, detail: string) => new OperationRefusal(409, "informationCenter", detail, { code });

/**
 * The card's bound executor as it is now, held until the decision commits: still the person's active Agent (not the
 * managed Assistant) with that enabled Profile and, for native search, still able to collect. Otherwise refused; no
 * other Agent or search path is put in its place.
 */
async function requireBoundExecutor(db: Queryable, config: ServerConfig, spaceId: string, userId: string, executor: InformationFollowExecutor, binding: string | null | undefined) {
  if (!binding) throw outdated("This card was drafted before its Agent's runtime configuration was bound to it.");
  const row = (await db.query(`${EXECUTOR_SQL} AND a.id=$3 AND p.id=$4 FOR SHARE OF a,p`, [spaceId, userId, executor.agent_id, executor.runtime_profile_id])).rows[0];
  if (!row || (executor.search_path === "agent" && await searchPath(db, executor.runtime_profile_id) !== "agent")) {
    throw refused("information_follow_executor_unavailable", `The Agent this card names ("${executor.agent_name}", ${executor.profile_name}) can no longer collect here. Nothing was changed and no other Agent was chosen. Set it up again under Agents, or ask for a new card.`);
  }
  // Same Agent and Profile ids are not enough: the configuration behind them (model, provider, runtime, host) must be
  // the one the card was drafted with, or the card would start something it does not show.
  if (await executorBinding(db, config, spaceId, executor) !== binding) {
    throw refused("information_follow_executor_changed", `The runtime configuration of the Agent this card names ("${executor.agent_name}", ${executor.profile_name}) changed after the card was drafted (for example its model, provider, runtime or host), so the card no longer shows what would run. Nothing was changed. Ask again for a new card.`);
  }
}

const outdated = (detail: string) => refused("information_follow_card_outdated", `${detail} Nothing was changed. Ask again for a new card.`);
const sameExecutor = (state: { agent_id: string | null; runtime_profile_id: string | null }, executor: InformationFollowExecutor) =>
  state.agent_id === executor.agent_id && state.runtime_profile_id === executor.runtime_profile_id;

/** A stable digest of a whole similar-topic set (ids only, order-free). Server-only. */
const similarDigest = (topics: InformationFollowSimilarTopic[]) =>
  createHash("sha256").update(`information-follow-similar-v1\n${topics.map(t => t.goal_id).sort().join("\n")}`, "utf8").digest("hex");

/**
 * The person's own personal topics of this Space a new request would repeat, read when drafting and again at
 * acceptance (all of them, not a ranked top few): `equivalent` names the same normalized request (one accepted first,
 * from any conversation); `similar` only resembles it and is never treated as the same topic.
 */
async function existingTopics(db: Queryable, spaceId: string, userId: string, request: string): Promise<{ equivalent: string | null; similar: InformationFollowSimilarTopic[] }> {
  const rows = (await db.query<{ id: string; intent: string | null; title: string | null; summary: string | null }>(
    `SELECT g.id,g.intent_json->>'intent' AS intent,v.plan_json->>'title' AS title,v.plan_json->>'summary' AS summary
       FROM source_goals g LEFT JOIN source_goal_versions v ON v.id=g.active_version_id AND v.goal_id=g.id
      WHERE g.space_id=$1 AND g.owner_user_id=$2 AND g.project_id IS NULL AND g.status<>'deleted'
      ORDER BY g.created_at,g.id`, [spaceId, userId])).rows;
  const needle = topicTokens(request);
  const wanted = normalized(request);
  return {
    equivalent: rows.find(row => normalized(row.intent ?? "") === wanted)?.id ?? null,
    similar: rows
      .filter(row => normalized(row.intent ?? "") !== wanted && topicSimilarity(needle, topicTokens([row.title, row.summary, row.intent].filter(Boolean).join(" "))) >= SIMILAR_SCORE)
      .map(row => ({ goal_id: row.id, title: (row.title || row.intent || "").slice(0, 200) || null })),
  };
}

export function registerInformationFollowApplier(registry: ProposalApplierRegistry): void {
  registry.register(INFORMATION_FOLLOW_PROPOSAL, async ({ db, config, proposal, userId, ownerCardDecision }) => {
    const payload = InformationFollowProposalPayloadSchema.parse(proposal.payload_json);
    // Only the owner, deciding on their own card (never an Agent carrying the decision).
    if (!ownerCardDecision || !proposal.owner_user_id || proposal.owner_user_id !== userId || proposal.visibility !== "private") throw hidden();
    const identity = { spaceId: proposal.space_id, userId };
    await lockActivePerson(db, identity.spaceId, userId);
    // One follow decision per person and Space at a time: a card accepted in another conversation commits first and
    // is seen below (each statement reads what committed before it).
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`information-follow:${identity.spaceId}:${userId}`]);
    const executor = payload.executor;
    if (!executor) throw outdated("This card was drafted before the Agent that runs it was shown on it.");
    const key = `information-follow:${proposal.id}`;
    const conversation = new SourceGoalConversation(db as unknown as Pool, config);
    const follow = { interval_seconds: payload.interval_seconds, requests_per_run: payload.requests_per_run, items_per_source: payload.items_per_source };
    const result = (mode: "created" | "reused" | "adjusted" | "already_following", goalId: string, extra: Record<string, unknown> = {}) =>
      ({ result_type: "information_follow" as const, result: { mode, goal_id: goalId, space_id: identity.spaceId, ...extra } });

    /**
     * Follows an existing topic of the card's executor, or leaves it as it is when followed or paused. A card that only
     * kept the topic (drafted followed or paused) never starts a follow, whatever the topic's state is now.
     */
    const followExisting = async (goalId: string) => {
      const state = await goalState(db, goalId, true);
      if (!state || !sameExecutor(state, executor)) throw outdated("The topic is now run by a different Agent than this card shows.");
      const paused = state.status === "paused";
      if (state.followed) {
        const requested = payload.requested_interval_seconds ?? payload.interval_seconds;
        return result("already_following", goalId, { activated_version_id: null, frequency_unchanged: state.interval_seconds !== requested, interval_seconds: state.interval_seconds, paused });
      }
      if (paused) return result("reused", goalId, { activated_version_id: null, paused: true });
      if (!informationFollowCardStarts(payload)) {
        throw outdated("This card only kept the topic as it was (followed or paused) and never starts following; the topic is now neither, so accepting it does not start a schedule.");
      }
      await requireBoundExecutor(db, config, identity.spaceId, userId, executor, payload.executor_binding);
      const { SourceGoalService } = await import("../sources/goals/service.js");
      const { SourceGoalExecutor } = await import("../sources/goals/execution.js");
      const service = new SourceGoalService(db as unknown as Pool, config, new SourceGoalExecutor(db as unknown as Pool, config));
      const out = await service.followLocked(db, identity, goalId, { idempotency_key: key, ...follow }) as { follow?: { activated_version_id?: string | null } | null };
      return result("reused", goalId, { activated_version_id: out.follow?.activated_version_id ?? null });
    };

    if (payload.mode === "create") {
      const existing = await existingTopics(db, identity.spaceId, userId, payload.request);
      if (existing.equivalent) return followExisting(existing.equivalent);
      // The similar topics the card was drafted with (the whole set, by digest, not only the ones it shows) were the
      // person's to weigh; any change is reviewed on a new card. A card drafted before the digest that named some is outdated.
      const drafted = payload.similar_here_digest ?? (payload.similar_here?.length ? "undigested" : null);
      if ((existing.similar.length ? similarDigest(existing.similar) : null) !== drafted) {
        throw outdated("Your similar topics here changed after this card was drafted (for example a new one appeared), so it is not merged into one and a separate topic is not added without a card drafted against them.");
      }
      await requireBoundExecutor(db, config, identity.spaceId, userId, executor, payload.executor_binding);
      const out = await conversation.beginIn(db, identity, {
        intent: payload.request, idempotency_key: key, agent_id: executor.agent_id, runtime_profile_id: executor.runtime_profile_id, search_path: executor.search_path, follow,
      });
      return result("created", out.goalId, { activated_version_id: out.followed?.follow?.activated_version_id ?? null });
    }
    const goal = payload.goal_id ? await readableGoal(db, userId, { space_id: identity.spaceId, goal_id: payload.goal_id }, true) : null;
    if (!goal || goal.owner_user_id !== userId || goal.project_id !== null || goal.status === "deleted") {
      throw refused("information_follow_card_outdated", "That topic is no longer yours to change here. Ask again for a new card.");
    }
    if (payload.mode === "adjust") {
      const state = await goalState(db, goal.id, true);
      if (!state || !sameExecutor(state, executor)) throw outdated("The topic is now run by a different Agent than this card shows.");
      await requireBoundExecutor(db, config, identity.spaceId, userId, executor, payload.executor_binding);
      const sent = await conversation.sendIn(db, identity, goal.id, { content: payload.request, idempotency_key: key, agent_id: executor.agent_id, runtime_profile_id: executor.runtime_profile_id });
      return result("adjusted", goal.id, { run_id: sent.run_id, frequency_unchanged: payload.requested_interval_seconds != null });
    }
    // Reuse: follow the matching topic when it has no confirmed follow; a paused or followed one is left as it is.
    return followExisting(goal.id);
  });
}

/** After an accepted card commits: the goal's own post-follow step when its follow activated a plan. Rebuildable. */
export async function informationFollowAfterCommit(config: ServerConfig, output: { result_type?: unknown; result?: unknown } | null, actor: OperationActor): Promise<void> {
  if (output?.result_type !== INFORMATION_FOLLOW_PROPOSAL) return;
  const result = output.result as { goal_id?: string; space_id?: string; activated_version_id?: string | null } | undefined;
  if (!result?.goal_id || !result.space_id || !result.activated_version_id || !actor.on_behalf_of_user_id) return;
  const pool = dbPool(config);
  await new SourceGoalConversation(pool, config).afterBegin({ spaceId: result.space_id, userId: actor.on_behalf_of_user_id }, {
    spaceId: result.space_id, goalId: result.goal_id,
    followed: { activated: true, follow: { activated_version_id: result.activated_version_id } as never },
  });
}

export function registerInformationFollowTool(executors: Map<SystemActionId, SystemActionExecutor>, config: ServerConfig, run: RunRecord): void {
  executors.set(TOOL as SystemActionId, async (input, context) => proposeInformationFollow(config, run, input, context.idempotency_key ?? null));
}
