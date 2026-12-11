import { listReadableSpaces } from "../access/readableSpaces.js";
import { listReadableProjects } from "../projects/readableProjects.js";
import { briefReadableByAll } from "../projects/briefReadability.js";
import { contentReadSql } from "../access/contentAccessSql.js";
import { externalConversation, listExternalConversations } from "../rooms/index.js";
import type { Queryable } from "../routeUtils/common.js";

export interface WechatRoomChoices {
  sessions?: string[];
  notifications?: string[];
  spaces?: string[];
  projects?: string[];
  unfinished?: boolean;
  task?: { textRef: string; projects: string[] };
  receiptId: string;
  expiresAt: number | null;
}

export type WechatIntent = { kind: "conversations" }
  | { kind: "projects" | "spaces" | "open_menu"; query?: string }
  | { kind: "space_projects"; query: string }
  | { kind: "task_create" | "project_request"; query: string }
  | { kind: "switch"; query: string; project: boolean; inferred?: boolean }
  | { kind: "task_progress"; query: string; unfinished?: boolean };

function isWechatGenericNavigation(text: string) {
  return /^(?:请\s*)?(?:帮我|我想|带我)?\s*(?:切换到|切到|进入|打开)\s*(?:下一步|上一步|下一阶段|下一页)[？?。！!]*$/u.test(text.trim());
}

function personalIntent(text: string): WechatIntent | null {
  const value = text.replace(/[？?。！!]+$/u, "").trim();
  if (/^(?:请\s*)?(?:列出(?:我能访问的|所有)?(?:空间|spaces?)|我(?:有|能访问|可以查看)哪些空间|我有哪些\s*spaces?|(?:list|show)(?: me)?(?: my| all)? spaces)$/iu.test(value)) {
    return { kind: "spaces" };
  }
  const spaceProjects = /^(?:请\s*)?(?:查看|列出|看看)?\s*(.+?)\s*(?:空间|space)\s*(?:里|内|的)?\s*(?:有哪些项目|项目列表|项目)$|^(?:list|show)(?: me)? projects (?:in|for) (?:space )?(.+)$/iu.exec(value);
  if (spaceProjects) return { kind: "space_projects", query: (spaceProjects[1] ?? spaceProjects[2] ?? "").trim() };
  const request = /^(?:请\s*)?(?:交给|发给)\s*项目\s*([^：:\n]{1,160})\s*[:：]\s*\S/u.exec(value)
    ?? /^(?:please )?send to project ([^:\n]{1,160}):\s*\S/iu.exec(value);
  if (request) return { kind: "project_request", query: request[1]!.trim() };
  const create = /^(?:请\s*)?(?:帮我\s*)?在\s*(.{1,100}?)\s*(?:[里中内]\s*|\s+)(?:新建|创建|添加|建|加)(?:一个|一项|个|项)?(?:项目)?任务\s*[:：]\s*\S/u.exec(value);
  if (create) return { kind: "task_create", query: create[1]!.trim() };
  if (/^(?:请\s*)?(?:帮我\s*)?(?:查一下|看看|看一下)?(?:我(?:现在|目前)?(?:还有|有|能访问|可以看)哪些项目|有哪些项目(?:是我能访问的)?|我的项目有哪些|我有什么项目|我可以查看哪些项目)(?:呢|吗)?$|^(?:what projects (?:can i (?:see|access)|do i have)|show (?:me )?(?:all )?(?:my )?projects)$/iu.test(value)) {
    return { kind: "projects" };
  }
  if (/^(?:请\s*)?(?:帮我\s*)?(?:查一下|看看|看一下)?(?:我(?:现在)?(?:有|能进入|可以进入|可以打开)哪些(?:项目)?(?:对话|房间)|有哪些(?:项目)?(?:对话|房间)(?:可以进入)?)(?:呢|吗)?$|^(?:which (?:rooms|conversations) can i (?:open|enter|access)|show (?:me )?(?:my )?(?:rooms|conversations))$/iu.test(value)) {
    return { kind: "conversations" };
  }
  const progress = /^(?:请\s*)?(?:帮我\s*)?(?:查一下|看一下|看看|查看|我想知道|我想了解|想知道)?\s*(.*?)\s*(?:项目)?(?:的)?任务(?:进度(?:怎么样|如何)?|完成情况|做得怎么样)(?:了|呢)?$/u.exec(value)
    ?? /^(?:please )?(?:show (?:me )?|check |what(?:'s| is) (?:the )?)?(?:the )?task progress(?: (?:in|for|on) (?:project )?(.+))?$/iu.exec(value);
  const unfinished = /^(.+?)\s*(?:还有|有哪些)(?:哪些)?任务没做完$/u.exec(value);
  if (unfinished) return { kind: "task_progress", query: unfinished[1]!.trim(), unfinished: true };
  const shortProgress = /^(.+?)\s*进度如何$/u.exec(value);
  if (shortProgress) return { kind: "task_progress", query: shortProgress[1]!.trim() };
  if (progress) return { kind: "task_progress", query: (progress[1] ?? "").trim() };
  const named = /^(?:请\s*)?(?:帮我|我想|带我)?\s*(?:切换到|切到|进入|打开)\s*(?:(项目|对话|房间)[\s：:]+)?(.+?)(?:的)?(项目|对话|房间)?$/u.exec(value);
  // For unmarked names, match only actual destination names. Otherwise let
  // ordinary personal chat handle expressions such as “进入下一步”.
  if (named && !isWechatGenericNavigation(text)) return { kind: "switch", query: named[2]!, project: (named[1] ?? named[3]) === "项目", inferred: !named[1] && !named[3] };
  return null;
}

function navigationIntent(text: string): WechatIntent | null {
  if (/^(?:列出|看看|查看|显示)(?:我(?:的|能访问的))?(?:所有)?项目[吗？?。！!]*$|^list (?:my )?projects[?!.]*$/iu.test(text)) {
    return { kind: "projects" };
  }
  if (/^(?:列出|看看|查看|显示)(?:我(?:的|能访问的))?(?:所有)?(?:对话|房间)[吗？?。！!]*$|^list (?:my )?(?:rooms|conversations)[?!.]*$/iu.test(text)) {
    return { kind: "conversations" };
  }
  const match = /^(?:请)?(?:切换到|切到|进入|打开)\s*(项目|对话|房间)(?:[\s：:]+(.*))?$|^(?:switch to|open|go to) (project|conversation|room)(?:[ :]+(.*))?$/iu.exec(text);
  if (!match) return null;
  const target = match[1] ?? match[3];
  const query = (match[2] ?? match[4] ?? "").trim();
  return query ? { kind: "switch", query, project: target === "项目" || target?.toLowerCase() === "project" }
    : { kind: "conversations" };
}

type Option = Awaited<ReturnType<typeof listExternalConversations>>[number];
const compactName = (value: string) => {
  const characters = Array.from(value.replace(/\s+/gu, " "));
  return characters.length > 32 ? characters.slice(0, 31).join("") + "…" : characters.join("");
};
const label = (option: Option) => [option.space_name, option.project_title, option.room_title, option.conversation_title ?? "未命名对话"]
  .map(compactName).join(" · ");
export async function describeWechatRoute(db: Queryable, userId: string, session: string | null) {
  if (!session) return { text: "当前在微信个人对话中。" };
  const target = await externalConversation(db, userId, session);
  return target
    ? { text: `当前对话为 ${label(target)}。`, sessions: [session] }
    : { text: "当前目标无法在微信查看。请回 Rainver 查看，或发送 /home 返回个人对话。" };
}

const normalized = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{Z}\s]/gu, "");

// Rank only authorized candidates. A typo never selects a destination by itself.
function matchMenu<T>(items: T[], query: string, names: (item: T) => string[]): T[] {
  const key = normalized(query);
  if (!query) return items;
  if (!key) return [];
  const terms = query.split(/\s+/u).map(normalized).filter(Boolean);
  return items.flatMap(item => {
    const keys = names(item).map(normalized);
    if (keys.includes(key)) return [{ item, rank: 0 }];
    if (terms.every(term => keys.some(name => name.includes(term)))) return [{ item, rank: 1 }];
    if (key.length >= 3 && keys.some(name => oneEditAway(key, name))) return [{ item, rank: 2 }];
    return [];
  }).sort((a, b) => a.rank - b.rank).map(({ item }) => item);
}

function oneEditAway(query: string, name: string) {
  if (Math.abs(query.length - name.length) > 1) return false;
  const shortest = Math.min(query.length, name.length);
  let index = 0;
  while (index < shortest && query[index] === name[index]) index++;
  if (query.length === name.length) {
    return query.slice(index + 1) === name.slice(index + 1)
      || (query[index] === name[index + 1] && query[index + 1] === name[index]
        && query.slice(index + 2) === name.slice(index + 2));
  }
  return query.length < name.length
    ? query.slice(index) === name.slice(index + 1)
    : query.slice(index + 1) === name.slice(index);
}

export function wechatChoiceNumber(text: string) {
  const value = text.normalize("NFKC").trim();
  const chinese = "一二三四五六七八九十".indexOf(value);
  if (value.length === 1 && chinese >= 0) return chinese + 1;
  return /^[1-9][0-9]*$/u.test(value) ? Number(value) : 0;
}

export async function canDeliverWechatSpaces(db: Queryable, userId: string, ids: string[]) {
  return ids.length === 0 || (await listReadableSpaces(db, userId, ids)).length === ids.length;
}

export interface WechatTaskProgress {
  projectId: string;
  counts: Array<{ status: string; total: number }>;
  unfinished?: string[];
  overview?: { goal: string | null; recent: string[]; path: string };
  focused?: boolean;
}

const statusLabels: Record<string, string> = {
  inbox: "收件箱", ready: "待开始", in_progress: "进行中", waiting_for_review: "待审核",
  blocked: "受阻", done: "已完成", cancelled: "已取消",
};

async function readWechatTaskProgress(db: Queryable, userId: string, projects: Project[]): Promise<WechatTaskProgress[]> {
  if (!projects.length) return [];
  const rows = (await db.query<WechatTaskProgress["counts"][number] & { project_id: string }>(
    `SELECT t.project_id,t.status,count(*)::int AS total FROM tasks t
       JOIN unnest($1::varchar[],$2::varchar[]) AS project(id,space_id)
         ON project.id=t.project_id AND project.space_id=t.space_id
       WHERE t.deleted_at IS NULL AND ${contentReadSql("task", "t", "$3", { includeOversight: false })}
       GROUP BY t.project_id,t.status ORDER BY t.status`,
    [projects.map(project => project.id), projects.map(project => project.space_id), userId],
  )).rows;
  return projects.map(project => ({
    projectId: project.id,
    counts: rows.filter(row => row.project_id === project.id).map(({ status, total }) => ({ status, total })),
  }));
}

export type Navigation = { taskTargets?: Array<{ sessionId: string; projectId: string }>; reply: string; choices: Pick<WechatRoomChoices, "sessions" | "spaces" | "projects" | "unfinished" | "notifications"> | null; selected?: string; focusProject?: string | null; sessions?: string[]; spaces?: string[]; projects?: string[]; taskProgress?: WechatTaskProgress[] };

const projectLabel = (project: { space_name: string; name: string }) =>
  `${compactName(project.space_name)} · ${compactName(project.name)}`;

type Project = Awaited<ReturnType<typeof listReadableProjects>>[number];
const PROJECT_LIMIT = 30;

export async function canDeliverWechatProjects(db: Queryable, userId: string, projectIds: string[], snapshots: WechatTaskProgress[]) {
  const projects = projectIds.length ? await listReadableProjects(db, userId, projectIds) : [];
  if (projects.length !== projectIds.length) return false;
  if (!snapshots.length) return true;
  if (snapshots.length !== projects.length) return false;
  const current = await refreshWechatTaskProgress(db, userId, snapshots);
  return Boolean(current?.taskProgress?.every(project =>
    JSON.stringify(project) === JSON.stringify(snapshots.find(snapshot => snapshot.projectId === project.projectId))));
}

const projectOverflow = "还有更多项目，可以用更具体的名称缩小范围。";

async function renderTaskProgress(db: Queryable, userId: string, matches: Project[], unfinished = false, overview = false, focused = false): Promise<Navigation> {
  const shown = matches.slice(0, PROJECT_LIMIT);
  const progress = await readWechatTaskProgress(db, userId, shown);
  if (unfinished || overview) await addUnfinishedTasks(db, userId, progress);
  if (overview) {
    for (const snapshot of progress) {
      const project = shown.find(project => project.id === snapshot.projectId)!;
      const [brief, recent] = await Promise.all([
        db.query<{ id: string; goal: string | null }>(
          `SELECT b.id, b.goal FROM projects p JOIN project_brief_versions b
             ON b.id=p.active_brief_version_id AND b.project_id=p.id AND b.space_id=p.space_id
           WHERE p.id=$1 AND p.space_id=$2 AND b.status='published'`, [project.id, project.space_id]),
        db.query<{ title: string }>(
          `SELECT t.title FROM tasks t WHERE t.project_id=$1 AND t.space_id=$2
             AND t.deleted_at IS NULL AND t.status='done' AND t.completed_at IS NOT NULL
             AND ${contentReadSql("task", "t", "$3", { includeOversight: false })}
           ORDER BY t.completed_at DESC,t.id LIMIT 2`, [project.id, project.space_id, userId]),
      ]);
      // The goal restates the Brief's citations: shown only while this person reads its Source lineage.
      const briefRow = brief.rows[0];
      const goal = briefRow?.goal?.trim() && await briefReadableByAll(db, project.space_id, briefRow.id, [userId]) ? briefRow.goal.trim() : null;
      snapshot.overview = { goal: goal ? compactName(goal) : null, recent: recent.rows.map(row => row.title),
        path: `/spaces/${encodeURIComponent(project.space_id)}/projects/${encodeURIComponent(project.id)}` };
    }
  }
  const lines = progress.map((snapshot, index) => {
    if (focused) snapshot.focused = true;
    const name = projectLabel(shown[index]!);
    const titles = snapshot.unfinished;
    const counts = snapshot.counts.map(({ status, total }) => `${statusLabels[status] ?? status} ${total}`);
    const tasks = titles && (titles.slice(0, overview ? 2 : 10).map(compactName).join("、") || "没有可查看的未完成任务");
    if (snapshot.overview) {
      const { goal, recent } = snapshot.overview;
      return [`当前查看：${name}`, `目标：${goal ?? "暂无已发布的项目目标"}`,
        `最近完成：${recent.map(compactName).join("、") || "暂无可查看的完成记录"}`,
        `任务进度：${counts.join("，") || "没有可查看的任务"}`, `待处理：${tasks}`].join("\n");
    }
    if (focused) return `当前查看：${name}\n${name}：${tasks ?? (counts.join("，") || "没有可查看的任务")}\n可以直接发送：\n总结这个项目\n还有哪些任务没做完\n打开项目对话`;
    if (titles) return `${name}：${tasks}${titles.length > 10 ? "（仅显示前 10 项）" : ""}`;
    return `${name}：${counts.join("，") || "没有可查看的任务"}`;
  });
  if (shown.length < matches.length) lines.push(projectOverflow);
  return { reply: lines.join("\n") || "没有找到可在微信查看任务进度的项目，请回 Rainver 查看。",
    choices: null, projects: shown.map(project => project.id), taskProgress: progress };
}

export async function refreshWechatTaskProgress(db: Queryable, userId: string, snapshots: WechatTaskProgress[]) {
  const projects = await listReadableProjects(db, userId, snapshots.map(snapshot => snapshot.projectId));
  if (projects.length !== snapshots.length) return null;
  return renderTaskProgress(db, userId, projects, Boolean(snapshots[0]?.unfinished), Boolean(snapshots[0]?.overview), snapshots[0]?.focused);
}

async function addUnfinishedTasks(db: Queryable, userId: string, projects: Array<Pick<WechatTaskProgress, "projectId" | "unfinished">>) {
  for (const project of projects) {
    const rows = (await db.query<{ title: string }>(
      `SELECT t.title FROM tasks t JOIN projects p ON p.id=t.project_id AND p.space_id=t.space_id
         WHERE p.id=$1 AND t.deleted_at IS NULL AND t.status NOT IN ('done','cancelled')
           AND ${contentReadSql("task", "t", "$2", { includeOversight: false })}
         ORDER BY t.created_at,t.id LIMIT 11`, [project.projectId, userId],
    )).rows;
    project.unfinished = rows.map(row => row.title);
  }
}

function matchProjects(projects: Project[], query: string) {
  const key = normalized(query);
  const exact = projects.filter(project => [project.name, `${project.space_name} · ${project.name}`].some(name => normalized(name) === key));
  return key ? (exact.length ? exact : projects.filter(project => normalized(project.name).includes(key))) : projects;
}

async function personalTaskMatches(db: Queryable, userId: string, query: string, spaceId: string | null = null) {
  return matchProjects(await listReadableProjects(db, userId, null, query ? null : PROJECT_LIMIT + 1, spaceId), query);
}

/**
 * The person's readable Projects matching `query`, each with its first unfinished Tasks. `spaceId` confines them to
 * one Space before they are matched, ordered and cut, so no other Space's Project takes a place among them (the Web
 * personal Assistant model's own read of the Personal Space). Each row names its Space by id, from the Project read
 * itself — its source is never inferred from the Space's name.
 */
export async function readPersonalTasks(db: Queryable, userId: string, query: string, spaceId: string | null = null) {
  const matches = (await personalTaskMatches(db, userId, query, spaceId)).slice(0, PROJECT_LIMIT);
  const progress = matches.map(project => ({ projectId: project.id, unfinished: [] as string[] }));
  await addUnfinishedTasks(db, userId, progress);
  return matches.map((project, index) => ({
    title: project.name, space: project.space_name, space_id: project.space_id,
    text: (progress[index]?.unfinished ?? []).slice(0, 10).join("\n"),
  }));
}

async function personalTaskProgress(db: Queryable, userId: string, query: string, unfinished = false): Promise<Navigation> {
  const matches = await personalTaskMatches(db, userId, query);
  if (query && matches.length > 1) {
    const shown = matches.slice(0, 10);
    const ids = shown.map(project => project.id);
    return { reply: ["找到多个项目，请在两分钟内用下一条消息回复编号。", ...shown.map((project, index) => `${index + 1}. ${projectLabel(project)}`),
      ...(shown.length < matches.length ? [projectOverflow] : [])].join("\n"), choices: { projects: ids, unfinished }, projects: ids };
  }
  return renderTaskProgress(db, userId, matches, unfinished);
}

const MENU_LIMIT = 10;
const CHOOSE_NEXT = "请在两分钟内用下一条消息回复编号。";

async function renderProjectList(db: Queryable, userId: string, query = "", space?: { id: string; name: string }): Promise<Navigation> {
  const projects = matchMenu(await listReadableProjects(db, userId, null, query ? null : MENU_LIMIT + 1, space?.id),
    query, project => [project.name, `${project.space_name} · ${project.name}`, project.space_name]);
  const shown = projects.slice(0, MENU_LIMIT);
  const ids = shown.map(project => project.id);
  return {
    reply: shown.length ? [`选择项目查看任务进度。${CHOOSE_NEXT}`,
      ...shown.map((project, index) => `${index + 1}. ${projectLabel(project)}`),
      ...(shown.length < projects.length ? [projectOverflow] : [])].join("\n")
      : "没有找到可在微信查看的项目。可以换个关键词，或回 Rainver 查看。",
    choices: ids.length ? { projects: ids } : null, projects: ids, spaces: space ? [space.id] : undefined,
  };
}

export async function resolveWechatNavigation(db: Queryable, userId: string, text: string, choices: WechatRoomChoices | null, personal = false, explicitIntent?: WechatIntent, focusProject?: string): Promise<Navigation | null> {
  const value = text.trim();
  const intent = explicitIntent ?? (value.length <= 240 ? navigationIntent(value) ?? (personal ? personalIntent(value) : null) : null);
  // A menu grants selection only after delivery and within its expiry window.
  const number = wechatChoiceNumber(text);
  const offered = choices?.expiresAt && choices.expiresAt > Date.now() && number > 0 ? choices : null;
  if (personal && number && choices && !offered) {
    return { reply: "菜单尚未送达或已过期，请发 /projects 或 /open 重新选择。", choices: null };
  }
  const chosen = offered?.sessions?.[number - 1];
  const chosenProject = personal ? offered?.projects?.[number - 1] : undefined;
  const chosenSpace = personal ? offered?.spaces?.[number - 1] : undefined;
  const scoped = personal && focusProject && !chosen && !chosenProject && !chosenSpace
    ? focusedProjectAction(value, intent) : null;
  if (scoped && focusProject) {
    const projects = await listReadableProjects(db, userId, [focusProject]);
    if (!projects.length) return { reply: "当前项目已不可查看，请用 /projects 重新选择。", choices: null, focusProject: null };
    if (scoped === "where") return { reply: `当前在微信个人对话中。\n当前查看：${projectLabel(projects[0]!)}。`, choices: null, projects: [focusProject] };
    if (scoped === "rooms") return renderConversationChoices(await listExternalConversations(db, userId, [focusProject], true));
    return renderTaskProgress(db, userId, projects, scoped === "unfinished", scoped === "overview");
  }
  if (!intent && !chosen && !chosenProject && !chosenSpace) return personal && offered
    ? { reply: "这个编号不在菜单中，请发 /projects 或 /open 重新选择。", choices: null } : null;
  if (chosenSpace) {
    const [space] = await listReadableSpaces(db, userId, [chosenSpace]);
    return space ? renderProjectList(db, userId, "", space) : { reply: "这个空间已不可在微信查看，请回 Rainver 查看。", choices: null };
  }
  if (intent?.kind === "spaces") {
    const spaces = matchMenu(await listReadableSpaces(db, userId, null, intent.query ? null : MENU_LIMIT + 1),
      intent.query ?? "", space => [space.name]);
    const shown = spaces.slice(0, MENU_LIMIT);
    const ids = shown.map(space => space.id);
    const lines = shown.map((space, index) => `${index + 1}. ${compactName(space.name)}`);
    if (shown.length < spaces.length) lines.push("还有更多空间，可以用 /spaces 加关键词筛选。");
    return { reply: ids.length ? ["选择空间查看项目。", CHOOSE_NEXT, ...lines].join("\n")
      : "没有找到可在微信查看的空间，请回 Rainver 查看。", choices: ids.length ? { spaces: ids } : null, spaces: ids };
  }
  if (intent?.kind === "space_projects") {
    const key = normalized(intent.query);
    const spaces = key ? await listReadableSpaces(db, userId) : [];
    const exact = spaces.filter(space => normalized(space.name) === key);
    const matches = exact.length ? exact : spaces.filter(space => normalized(space.name).includes(key));
    if (!matches.length) return { reply: "没有找到可在微信查看的空间，请回 Rainver 查看。", choices: null };
    if (matches.length === 1) return renderProjectList(db, userId, "", matches[0]);
    const shown = matches.slice(0, 10);
    const ids = shown.map(space => space.id);
    return { reply: ["找到多个空间，请在两分钟内用下一条消息回复编号。",
      ...shown.map((space, index) => `${index + 1}. ${compactName(space.name)}`),
      ...(matches.length > shown.length ? ["还有更多空间，请提供更具体的名称。"] : [])].join("\n"),
      choices: { spaces: ids }, spaces: ids };
  }
  if (chosenProject) {
    const projects = await listReadableProjects(db, userId, [chosenProject]);
    return { ...await renderTaskProgress(db, userId, projects, offered?.unfinished, false, true), focusProject: projects[0]?.id ?? null };
  }
  if (intent?.kind === "task_create" || intent?.kind === "project_request") {
    if (!normalized(intent.query)) return { reply: "请说明要把请求交给哪个项目。", choices: null };
    const projects = matchProjects(await listReadableProjects(db, userId), intent.query);
    const matches = projects.length ? (await listExternalConversations(db, userId, projects.map(project => project.id))) : [];
    const shown = matches.slice(0, 10);
    if (!shown.length) return { reply: "没有找到目标项目中可用且已授权的对话，请在 Rainver 检查项目和对话。", choices: null };
    return { reply: ["请选择接收请求的项目对话。送达后两分钟内，用下一条消息回复编号，确认发送你的原文。",
      ...shown.map((option, index) => `${index + 1}. ${label(option)}`),
      ...(matches.length > shown.length ? ["还有更多对话，请用更具体的项目名称缩小范围。"] : [])].join("\n"),
      choices: null, sessions: shown.map(option => option.session_id), projects: [...new Set(shown.map(option => option.project_id))],
      taskTargets: shown.map(option => ({ sessionId: option.session_id, projectId: option.project_id })) };
  }
  if (intent?.kind === "task_progress") return personalTaskProgress(db, userId, intent.query, intent.unfinished);
  if (intent?.kind === "projects") return renderProjectList(db, userId, intent.query);
  if (chosen) {
    const selected = await externalConversation(db, userId, chosen);
    return selected ? { selected: selected.session_id, reply: `已切换到 ${label(selected)}。`, choices: null, sessions: [selected.session_id] }
      : { reply: "这个编号对应的对话已不可用，请重新列出对话或回 Rainver 查看。", choices: null };
  }
  const options = await listExternalConversations(db, userId, null, intent?.kind === "open_menu");
  let matches = options;
  if (intent?.kind === "open_menu") {
    matches = matchMenu(options, intent.query ?? "",
      option => [option.project_title, option.room_title, option.conversation_title ?? "", label(option)]);
  }
  if (intent?.kind === "switch") {
    const query = normalized(intent.query);
    const names = (option: Option) => {
      const projectNames = [option.project_title, `${option.space_name} · ${option.project_title}`];
      const conversationNames = [option.room_title, option.conversation_title ?? "", label(option)];
      return (intent.inferred ? [...projectNames, ...conversationNames] : intent.project ? projectNames : conversationNames).map(normalized);
    };
    const exact = options.filter(option => names(option).includes(query));
    matches = exact.length || intent.inferred ? exact
      : options.filter(option => query && names(option).some(name => name.includes(query)));
    if (intent.inferred && !matches.length) return null;
    if (query && exact.length === 1) {
      const selected = exact[0]!;
      return { selected: selected.session_id, reply: `已切换到 ${label(selected)}。`, choices: null, sessions: [selected.session_id] };
    }
  }
  return renderConversationChoices(matches);
}

function renderConversationChoices(matches: Option[]): Navigation {
  const shown = matches.slice(0, 10);
  return { reply: shown.length
    ? ["请在两分钟内用下一条消息回复编号，确认切换对话。", ...shown.map((option, index) => `${index + 1}. ${label(option)}`),
        ...(matches.length > shown.length ? ["还有更多对话，可以用更具体的名称缩小范围。"] : [])].join("\n")
    : "没有找到可从微信进入的对话，请回 Rainver 查看。", choices: shown.length ? { sessions: shown.map(option => option.session_id) } : null, sessions: shown.map(option => option.session_id) };
}


function focusedProjectAction(text: string, intent: WechatIntent | null) {
  if (text === "/where") return "where";
  if ((intent?.kind === "open_menu" && !intent.query) || /^(?:打开|查看)(?:这个|当前)?项目对话[。！!]?$/u.test(text)) return "rooms";
  if (text === "/tasks" || (intent?.kind === "task_progress" && !intent.query)) return "progress";
  const value = text.replace(/[？?。！!]+$/u, "").split(/[？?。！!]/u).at(-1)?.trim() ?? "";
  if (/^(?:请|帮我|可以|能不能|现在|先|再|给我|说说|看一下|看下|看看|查看|\s)*(?:总结|概括|概览)(?:一下|下)?(?:这个|当前|本)?项目(?:的(?:进度|现状|情况))?(?:了)?(?:吗|么|吧|呢)?$/u.test(value)
    || /^summari[sz]e (?:this|the current) project$/iu.test(value)) return "overview";
  if (/^(?:(?:这个|当前|本)项目)?(?:还)?有(?:哪些|什么)(?:未完成的?任务|任务(?:还)?没(?:做|完成|做完))(?:呢|吗)?$/u.test(value)
    || (intent?.kind === "task_progress" && intent.unfinished && /^(?:这个|当前|本)项目$/u.test(intent.query))) return "unfinished";
  if (intent?.kind === "task_progress" && /^(?:这个|当前|本)项目$/u.test(intent.query)) return "progress";
  return null;
}
