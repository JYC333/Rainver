import type { WechatIntent } from "./wechatNavigation.js";

export const WECHAT_QUERY_MAX_LENGTH = 160;
export const WECHAT_QUERY_TOO_LONG = `查询最多 ${WECHAT_QUERY_MAX_LENGTH} 个字符，请缩短后重试。`;

export function wechatHelp(inRoom: boolean) {
  const global = [
    "/help — 查看当前可用指令",
    "/where — 查看当前对话",
    "/home — 返回微信个人对话",
  ];
  return inRoom ? ["当前在项目对话中。", ...global, "发送 /home 后可使用个人对话指令。"].join("\n")
    : ["当前在微信个人对话中。", ...global,
      "/spaces [关键词] — 选空间，查看其中的项目",
      "/projects [关键词] — 选项目，查看任务进度",
      "/rooms — 列出可进入的对话",
      "/open [关键词] — 选对话并进入",
      "/tasks [关键词] — 选择要看任务的项目",
      "/find [关键词] — 查找资料；例如 /find 实验笔记",
      "/notifications — 查看近期项目通知",
      "/history [关键词] — 查看最近对话或查找历史",
    ].join("\n");
}

type PersonalCommand = { reply: string } | { navigation: WechatIntent }
  | { lookup: { kind: "materials" | "history"; query: string } };

export function wechatPersonalCommand(text: string): PersonalCommand | null {
  text = text.trimStart();
  const [command = ""] = text.split(/\s/u, 1);
  const query = text.slice(command.length).trim();
  if (query.length > WECHAT_QUERY_MAX_LENGTH && ["/spaces", "/projects", "/open", "/tasks", "/find", "/history"].includes(command)) {
    return { reply: WECHAT_QUERY_TOO_LONG };
  }
  switch (command) {
    case "/spaces": return { navigation: { kind: "spaces", query } };
    case "/projects": return { navigation: { kind: "projects", query } };
    case "/rooms": return query ? null : { navigation: { kind: "conversations" } };
    case "/open": return { navigation: { kind: "open_menu", query } };
    case "/tasks": return { navigation: { kind: "projects", query } };
    case "/find": return query ? { lookup: { kind: "materials", query } } : { reply: "你想找什么资料？发送 /find 加关键词，例如 /find 实验笔记。也可以说「查找资料：实验笔记」。" };
    case "/history": return { lookup: { kind: "history", query } };
    default: return null;
  }
}
