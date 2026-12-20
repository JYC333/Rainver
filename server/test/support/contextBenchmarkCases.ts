// Synthetic data only. Evidence lives in the scorer, never in the question.
// A floor is a regression gate, not the ideal score. Raise it after verified improvements.
interface BenchmarkCase {
  id: string;
  question: string;
  target?: {
    title: string;
    text: string;
    previousText?: string;
    evidence: string[];
    minimumHits: number;
  };
  distractor?: string;
  restricted?: string;
}

const background = "展厅本周完成设备清点，维护时间另行通知。".repeat(55);
const decision = {
  title: "博物馆终端设计",
  text: "导览和收藏保留独立页面，方便访客在断网时单独使用。两者共享展品档案，避免产生两份互不相通的历史。\n\n"
    + background + "\n\n讨论记录：为什么要更换照明？希望减少耗电。",
  evidence: ["断网时单独使用", "避免产生两份互不相通的历史"],
  minimumHits: 2,
};

export const contextCases: BenchmarkCase[] = [
  {
    id: "design-direct",
    question: "导览和收藏为何保留独立页面？",
    target: decision,
  },
  {
    id: "design-paraphrase",
    question: "为什么讨论中希望给导览和收藏独立页面，却又担心过早拆成独立应用？",
    target: decision,
  },
  {
    id: "rank",
    question: "OrchidRelay handover checklist",
    target: {
      title: "OrchidRelay handover",
      text: "OrchidRelay checklist: inventory signed. Next inspect the east gate.",
      evidence: ["inventory signed", "inspect the east gate"],
      minimumHits: 2,
    },
    distractor: "Checklist for a discontinued exhibition.",
  },
  {
    id: "late-match",
    question: "SilverCompass",
    target: {
      title: "设备维护手册",
      text: background + "SilverCompass 仅在闭馆后校准，避免影响定位。",
      evidence: ["仅在闭馆后校准", "避免影响定位"],
      minimumHits: 2,
    },
  },
  {
    id: "split-evidence",
    question: "AmberSignal",
    target: {
      title: "AmberSignal",
      text: "AmberSignal 现行规则为按批次放行。" + background + "AmberSignal 限制仅适用于团体票。",
      evidence: ["按批次放行", "仅适用于团体票"],
      minimumHits: 2,
    },
  },
  {
    id: "latest-version",
    question: "LotusTimetable",
    target: {
      title: "LotusTimetable",
      previousText: "LotusTimetable 旧安排为周二闭馆。",
      text: "LotusTimetable 改为周三闭馆，配合消防巡检。",
      evidence: ["周三闭馆", "配合消防巡检"],
      minimumHits: 2,
    },
  },
  {
    id: "handoff",
    question: "CedarAtlas",
    target: {
      title: "CedarAtlas",
      text: "CedarAtlas 已选定展签原文。接下来整理双语导览，保留展柜号与原文的对应关系。",
      evidence: ["已选定展签原文", "整理双语导览", "展柜号与原文的对应关系"],
      minimumHits: 3,
    },
  },
  {
    id: "mixed-access",
    question: "CoralArchive",
    target: {
      title: "公开目录",
      text: "CoralArchive 周五开放预约。",
      evidence: ["周五开放预约"],
      minimumHits: 1,
    },
    restricted: "CoralArchive",
  },
  {
    // Another domain and language: the reason and its applicability limit sit far apart.
    id: "rationale-condition-en",
    question: "Why do invoices stay on write-through caching, and under what limit does that rule hold?",
    target: {
      title: "Billing cache review",
      text: "Decision: invoices keep the write-through cache because auditors require immediate consistency.\n\n"
        + "Weekly facilities log: badge readers serviced and the loading dock swept. ".repeat(16)
        + "\n\nThe write-through rule applies only while invoice traffic stays below ten thousand per hour.",
      evidence: ["auditors require immediate consistency", "below ten thousand per hour"],
      minimumHits: 2,
    },
    // Readable to neither the asker nor this Space: must not appear even though its title matches.
    restricted: "invoices",
  },
  {
    id: "split-paraphrase",
    question: "菜园为什么改在清晨浇水，这个安排什么情况下暂停？",
    target: {
      title: "社区菜园值守",
      text: "浇水改为清晨进行，午后蒸发太快。" + "工具棚已整理，肥料清单另行更新。".repeat(60)
        + "该安排仅在七月和八月执行，雨天暂停。",
      evidence: ["午后蒸发太快", "仅在七月和八月执行"],
      minimumHits: 2,
    },
  },
  // Missing evidence: the topic is absent and nothing unrelated may stand in for it.
  { id: "missing-evidence", question: "IndigoFerry 为何推迟？", distractor: "渡轮时刻表索引，按码头排列。" },
  { id: "restricted-only", question: "MapleVault", restricted: "MapleVault" },
  { id: "no-match", question: "VioletTariff", distractor: "非相关的地图索引。" },
];
