# Rainver Notes 验收基线

功能测试基线为 `830b2107b`。仅新增验收文档的提交 `4e7d195d5` 记录了基于该功能版本的历史结果：8 条 Notes Chromium、71 条 Web 测试和 8 条文档检查通过。下表按仓库夹具追溯覆盖范围。其他模块证据按各自的提交和环境记账。实施依据见 [Knowledge Base](../.agent/modules/knowledge-base.md)、[Pulse 周复盘](../.agent/architecture/PROJECT_WORK.md#weekly-review-on-pulse)、[移动端](../.agent/modules/mobile-client.md)和[测试策略](../.agent/architecture/TESTING_STRATEGY.md)。

## 入口与已测范围

宽度均为 Chromium CSS 视口宽度。全局入口为 **Knowledge → Notes**，路由 `/spaces/:spaceId/knowledge/notes`。项目入口为 **Projects → 项目 → Notes**，路由 `/spaces/:spaceId/projects/:projectId/notes`。夹具可直接打开详情深链接；最终人工验收还要亲自从父入口进入，检查空态、列表、搜索范围、编辑器、返回和刷新。

| 场景 | 已测证据 | 待测或已知差距 |
| --- | --- | --- |
| 写作、搜索、草稿与冲突 | 模拟 API，D 的 4 条用例覆盖全局／项目详情各 1440、390 px。覆盖搜索、会话恢复、冲突合并、历史恢复与自动保存。桌面模拟写后回读失败，窄屏模拟丢回执；SPA 跨 Space 未发草稿隔离及额外并发冲突分支只在全局 1440 px。PG 有版本和写入证据（P1）。 | 真实账号并发写、登出／切换账号、跨 Space 和旧数据的整链路待测。项目父入口仍需人工核对固定根目录与项目范围。 |
| 输入与阅读 | 模拟 API，D 的同 4 条用例覆盖插入、合成事件、Chromium 剪贴板、合成 HTML 来源元数据、阅读切换和目录定位。 | 实机原生输入法候选窗、触屏、系统剪贴板和实际网页来源、系统返回与安全区待测。 |
| 论文摘录 → 正文引用 → 段落回跳 | 模拟 API，R 从 Reader 选区保存到 Project Note，1280、390 px，属于先前 Reader 回归。O 的 2 条用例从全局 Notes 深链接验证 `@` 引用、移动段落、改标题和反链高亮，1280、390 px。PG 有摘录校验、来源撤权和反链证据（P2）。 | Reader 摘录到回跳的真实账号连续流程待测。项目 Notes 内回跳保持项目上下文的目标尚未满足，见下节。最终复跑要核对同段重复引用、不同段引用及旧笔记首次保存分配块 ID。 |
| 实时／固定块引用与 Query | 模拟 API，D 另有 2 条全局 Notes 用例，1440、390 px，验证实时与固定版本、打开来源、剪贴板和重验。O 的同 2 条全局用例验证 Table Query 保存、复制粘贴、实时嵌入及撤权刷新。PG 有固定和实时块访问、Query 求值、Source 门禁证据（P3）。 | 项目入口组合、List/Table 与固定 Query 在真实数据变动及撤权后的浏览器表现待整链路验证。 |
| 跨模块引用与局部图 | 模拟 API，D 的 4 条写作用例均覆盖 Relations 局部图，断言画布可见且宽度大于 180 px、关系列表展开与收起、点击段落链接后打开全局 Notes 并高亮。O 验证 Wiki → Citing notes → 全局段落；C 单独验证 Room 对话引用入口，1280、390 px。PG 有反链、局部图和权限重验的分模块证据（P2，含 `26f0ca677`）。 | 局部图的键盘链接导航、撤权后重开及各模块到正文的真实账号连续流程待测，覆盖 Reader/Sources、Inquiry、Wiki、任务、对话和文件。 |
| Today → Pulse | 单独的模拟 API 回归 W，1024×800、390×800，Europe/London。Today 私存 → 项目 Pulse 本周复盘，覆盖确认前不共享、失败重试及终态拒绝、任务筛选、项目笔记、Updates 定位。Today 草稿跨午夜及失败恢复有 Web 单测（T）；PG 有 Capture Filing、Source 与项目写权限、复盘 Query 证据（P4，`afac7c987`，随后 `830b2107b` 更新 Web）。 | 真实账号私有捕获 → 确认归档 → 共享笔记和原捕获出处待测；用无写权限成员验证界面及服务端拒绝，并在真实数据中核对本地周界和原始 Updates/任务。 |

8 条 Notes Chromium 的构成为 D 的 4 条写作场景（每条都含局部图）和 2 条块引用场景，加 O 的 2 条全局对象场景。只有 D 的写作场景跑了全局／项目 × 桌面／窄屏四种组合。R、C、W 各自有独立命令和入口。PG 证据来自共享真实 PostgreSQL 测试夹具，验证分模块服务端行为；整套真实登录、多账号、真实 PG 后端的浏览器验收仍待跑。390 px 是窄屏模拟。实机、真实登录、PWA 安装和离线冷启动均待测。离线壳、登录与产品数据联网、会话草稿和跨设备同步应分别记录。

## 项目上下文与 canonical 回跳

原目标是从项目 Notes 发起时，点反链仍留在项目 Notes 并定位原段落。当前 Backlinks 使用 `/spaces/:spaceId/knowledge/notes/:noteId#note-block-…`，从项目 Notes 点开也会到全局 Knowledge Notes。D 的两个项目用例点击的是 Relations 的段落链接，断言落地到全局 canonical 路由（夹具为 `/knowledge/notes/note-2#note-block-first`）并显示段落高亮。Backlinks 面板的点击证据来自 O 的全局用例，验证 canonical 链接及目标段落高亮。最终验收须从项目详情实点 Backlinks 并记录落地 URL、父入口和高亮。两条路径的现有证据均指向全局路由，项目父入口与项目范围的保留目标仍未满足。见 [D](../apps/web/src/__tests__/notes-drafts.browser.mjs)、[反链组件](../apps/web/src/modules/knowledge/NoteBlockBacklinks.tsx)、[组件断言](../apps/web/src/modules/knowledge/__tests__/NoteBlockBacklinks.test.tsx)和 [O](../apps/web/src/__tests__/note-objects.browser.mjs)。

## cando-os 证据边界

前轮 cando-os 直接访问失败，未取得可操作的现场产品证据。历史导入材料只支持识别曾记录的工作流并提供验收场景线索；本仓库没有可复跑的 cando-os 验收夹具。当前线上界面、交互等价性、登录、安装与离线行为均未验证。Rainver 的验收以自身入口、数据模型和权限规则为准。

## 复跑索引

在仓库根使用 Node 24 和已安装的工作区依赖。浏览器命令使用本地构建和 Chromium，路由拦截模拟 API，夹具不需要真实登录。Chrome 路径可用 `CHROMIUM_EXECUTABLE` 指定。环境准备和共享 PG 前置条件见 [COMMANDS](../.agent/COMMANDS.md)。

```bash
pnpm --filter @rainver/protocol --filter @rainver/reader-document build
pnpm --dir apps/web exec playwright-core install chromium
pnpm --dir apps/web run build
cd apps/web
env -u LAYOUT_BASE_URL node --test --test-concurrency=1 src/__tests__/notes-drafts.browser.mjs src/__tests__/note-objects.browser.mjs
env -u LAYOUT_BASE_URL node --test --test-name-pattern='Reader selection saves a Project Note' src/__tests__/reader-journeys.browser.mjs
env -u LAYOUT_BASE_URL node --test --test-name-pattern='Room conversation exposes Notes citations' src/__tests__/project-collaboration.browser.mjs
env -u LAYOUT_BASE_URL node --test --test-name-pattern='Today and Pulse weekly review keep sharing explicit' src/__tests__/project-collaboration.browser.mjs
node node_modules/vitest/vitest.mjs run src/modules/today/__tests__/TodayQuickNote.test.tsx src/modules/projects/notes/__tests__/ProjectNotesPage.test.tsx src/modules/knowledge/__tests__/NoteBlockBacklinks.test.tsx src/components/editor/__tests__/NoteQuery.test.tsx
```

D [Notes 草稿和块引用](../apps/web/src/__tests__/notes-drafts.browser.mjs) · O [Notes 对象](../apps/web/src/__tests__/note-objects.browser.mjs) · R [Reader](../apps/web/src/__tests__/reader-journeys.browser.mjs) · C、W [项目协作](../apps/web/src/__tests__/project-collaboration.browser.mjs) · T [Today 单测](../apps/web/src/modules/today/__tests__/TodayQuickNote.test.tsx)。Web 定向命令用于复跑相关断言，`4e7d195d5` 的 71 条历史运行只保留了汇总计数，不能从中还原完整命令。

以下命令从仓库根进入 `server` 后执行。开启 `REQUIRE_TEST_POSTGRES` 避免数据库不可用时把跳过误作通过。

```bash
cd server
# P1
REQUIRE_TEST_POSTGRES=true node node_modules/vitest/vitest.mjs run test/noteWriterDb.test.ts test/noteObjectOperationsDb.test.ts
# P2
REQUIRE_TEST_POSTGRES=true node node_modules/vitest/vitest.mjs run test/noteBlockBacklinksDb.test.ts test/sourceObjectOperationsDb.test.ts
# P3
REQUIRE_TEST_POSTGRES=true node node_modules/vitest/vitest.mjs run test/noteBlockReferencesDb.test.ts test/noteQueriesDb.test.ts test/noteSourceBarriersDb.test.ts
# P4
REQUIRE_TEST_POSTGRES=true node node_modules/vitest/vitest.mjs run test/captureFilingDb.test.ts test/noteQueriesDb.test.ts
node node_modules/vitest/vitest.mjs run test/agentGuides.test.ts
```

P1 [写入](../server/test/noteWriterDb.test.ts)和[对象操作](../server/test/noteObjectOperationsDb.test.ts) · P2 [反链／图](../server/test/noteBlockBacklinksDb.test.ts)和[来源对象](../server/test/sourceObjectOperationsDb.test.ts) · P3 [块引用](../server/test/noteBlockReferencesDb.test.ts)、[查询](../server/test/noteQueriesDb.test.ts)和[Source 门禁](../server/test/noteSourceBarriersDb.test.ts) · P4 [捕获归档](../server/test/captureFilingDb.test.ts)和[查询](../server/test/noteQueriesDb.test.ts) · [文档路由检查](../server/test/agentGuides.test.ts)。

## 最终验收记录

以桌面 1440 px 和手机窄屏 390 px 从两个 Notes 父入口分别验收适用场景，Today → Pulse 走独立入口。准备含 Reader 材料、Inquiry、两篇可编辑笔记和一篇旧笔记的测试项目，另备另一 Space 及一位权限可撤销的成员。每格记录版本、入口与落地 URL、设备／实际视口、账号角色、API/数据库环境、复跑命令或手工步骤和通过／失败／未测证据。安装、离线冷启动和实机各自留证。项目回跳差距仍应显式记录，待复审后纳入最终验收判定。

本基线中的项目回跳差距及待测项保留为历史记录。后续私有版本的修复、结果和复跑命令见 [Notes 升级兼容与端到端验收](NOTES_UPGRADE_ACCEPTANCE.md)。
