# Notes 升级兼容与端到端验收

首轮从 `a67abca0a` 开始，结果对应私有基线 `3fc184f05`。历史结果与本次运行分开记录，见 [Notes 验收基线](NOTES_ACCEPTANCE_BASELINE.md)。本次使用 Node 24.22.2、Playwright Chromium 和仓库共享的 PG18/pgvector 测试容器。依赖缓存离线安装缺包，改用锁文件一致的本机已安装依赖，并在工作树重新构建所需包。测试使用隔离数据和本机环回服务。

## 首轮修复

- 项目 Backlinks 和 Relations 复用 Notes 页已授权的放置清单，使用固定项目根目录及其可见子目录判定项目内笔记。项目内链接保留 Project Notes 路径及原锚点，其他可读笔记保留 canonical 全局路径。路由解析在显示链接时进行，落地仍执行正常读权限检查。临时聚焦单个子文件夹不会扩大搜索范围，也不会把同项目其他可见文件夹的笔记判为全局。清单尚未加载或读取失败时可用 canonical 链接。
- ProseMirror 对外部拖放和粘贴共用文本解析。向代码块拖入文本会设置纯文本标志，却不经过粘贴回调清理。粘贴事件开始时现在先清除拖放遗留标志，本次解析仍可选择纯文本。修复用拖放事件与随后带 `SourceURL` 的 CF_HTML 剪贴板事件覆盖。
- 高亮跟随稳定块 ID。验证实际载入已重排段落、切换阅读模式和刷新后高亮，未修改装饰绘制实现。

## 首轮证据

| 层次 | 实际检查 | 状态与覆盖边界 |
| --- | --- | --- |
| 真实登录 Chromium + 真 PostgreSQL | Rainver 密码登录页面，两个测试账号分别使用独立 Chromium 上下文。1440 px 项目所有者从项目列表打开目标，实点 Backlinks、按 Enter 操作 Relations，验证块移到第二段后只高亮原块。从全局 Backlinks 回跳验证 canonical 路径和高亮，使用另一合法 Space 的请求头读取该 Space 之外的目标得到 404。390 px 项目只读成员走项目回跳，变更来源笔记可见性后重新打开图验证节点消失，按 Enter 打开保留的全局链接并高亮。 | 1 项通过。使用真实 Cookie、Fastify 和 PG。登录与读取无 API 拦截，账户和权限准备及段落重排由测试夹具在隔离库执行。宽度与角色未做四格交叉组合。 |
| 共享真 PostgreSQL | Note 写入／对象操作、旧笔记首写补 ID 及旧历史、最新与固定引用、反链同段去重／不同段独立、当前访问及 Source 权限、Query 权限、Reader 来源对象、捕获确认与权限拒绝。 | 8 个文件 89 项通过；服务端测试与真实浏览器单项独立记账。另跑账号会话、放置、跨项目共享撤权、控制操作和反链，5 个 PG 文件 80 项通过，其中反链 4 项与前组重叠。夹具输出含既有的索引失败分支日志及耗时告警，退出成功。 |
| 模拟 API 的 Chromium | D 从 Knowledge 父入口和 Project 导航进入，验证 1440／390 px 的列表、搜索、回跳 URL、外部 fallback、图键盘链接及重开、阅读模式和刷新高亮。D 还覆盖草稿、冲突、回执丢失、历史恢复、拖放后 CF_HTML、块嵌入和撤权刷新。O 覆盖正文引用、Wiki 反查、已保存 Table Query、复制粘贴、实时嵌入和撤权。 | D 6 项、O 2 项通过。D 使用英文桌面／窄屏；O 使用英文深色 1280 px、中文浅色 390 px。 |
| 模拟 API 的 Chromium，独立旅程 | Reader 摘录保存到项目笔记，1280／390 px。Room 对话引用，1280／390 px。Today 私有捕获 → 确认归档 → 项目 Pulse 周复盘，1024／390 px，Europe/London。 | 分别 2、2、2 项通过。真实账号完整摘录链路、真实账号端到端捕获到周复盘尚未运行。 |
| Web／文档 | Web TypeScript 和生产构建、编辑器／Backlinks／Project Notes／Query／Today 定向单测、文档路由检查。 | Web、Server 类型检查与 Web 生产构建通过。修正原反链测试的 UUID 数组类型与图节点 ID 的比较。6 个定向文件 31 项通过，文档检查 8 项通过。 |
| 实机、系统与发布 | 原生输入法候选窗、系统剪贴板实际网页、触屏拖放、系统返回、安全区、PWA 安装／离线冷启动、发布 CI。 | 未测。390 px 是 Chromium 窄屏，D 开启触摸模拟；其余 390 px 结果按各自夹具记账。未发布。 |

查看了项目导航窄屏、项目 Relations 桌面和窄屏，以及中文浅色 Query 截图。可见项目入口、图与关系列表、邻近控件。模拟项目 Pulse 的无关请求会呈现夹具的 unavailable 提示。完整双主题双语视觉矩阵未完成。

首轮结束时，真实账号浏览器尚缺同一浏览器切换账号、真实双会话编辑冲突、浏览器里撤销成员资格、Reader 摘录 → 引用 → 回跳、跨模块其他引用入口、固定 Query 在数据变动和撤权后的组合，以及 Today → Pulse 全链路。上述项目的分模块证据以表为准。实机、发布 CI 和协调者安排的独立审查也仍待完成。验收不依赖 cando-os。

## 基于 `3fc184f05` 的复审补验

以下旅程使用同一工作树的生产 Web 构建、英文 Chromium、真实密码登录、Fastify 模块路由和隔离 PG18/pgvector。浏览器未拦截 API。新增场景使用 1440 px，原有项目回跳用例继续覆盖所有者 1440 px 和只读成员 390 px。

| 场景 | 操作与可观察结果 |
| --- | --- |
| 临时聚焦文件夹 | 从项目笔记树聚焦 A，确认兄弟 B 从树中消失。打开 Backlinks，点击 B 中引用段落的链接，断言项目 URL、块锚点和正文高亮。手工建立的 EntityLink 在 Backlinks 和 Links 两个方向都实点并断言项目 URL。修复了 Links 出站链接原先直接打开全局 Notes 的问题。 |
| 浏览器返回 | 从项目引用段落执行 `goBack()` 后，等待 URL 恢复到原项目笔记，再打开 Relations。 |
| 同浏览器切换账号 | 所有者在头像菜单添加只读账号并切换。访问原私有笔记时，读取请求返回 404，界面出现找不到笔记提示。切回所有者后可再次读取原题名。 |
| 两个登录会话 | 同一账号的两个独立 Chromium 上下文打开同一版本。第一份编辑保存后，第二会话的真实更新返回 409。界面可查看最新正文，本地草稿仍在；合并保存后，第一会话刷新可见合并正文。 |
| Reader 摘录 | 夹具预置一篇有保留正文的项目材料。浏览器通过 DOM Range 选中段落，保存到 Project Notes，在阅读模式点击 Source 返回原文，再从 Citing notes 打开同一篇摘录并验证原块高亮。 |
| Today → Pulse | 从 Today 私存一条捕获。数据库确认记录处于个人 Space 且为 private。进入项目本周复盘并选择捕获，在确认框中检查归档笔记尚未创建。确认后实点共享笔记，核对正文、项目路由和数据库中的原捕获关联、项目归属及 space_shared 可见性。时区为 Europe/London。 |

本轮定向结果：真实登录 Chromium 6/6 通过，Notes 草稿与块引用模拟 API Chromium 6/6 通过，Web 单测 4 个文件 59/59 通过，Web 类型检查和生产构建通过。账号、反链、来源对象、捕获归档 4 个 PG 文件 62/62 通过，另有文档检查 8/8 通过。真实登录组耗时约 95 秒，其中双会话用例约 66 秒，包含本机回环地址触发登录限流后的等待。测试保留真实限流，耗时告警为 advisory。

撤权证据有三个层次。夹具用 SQL 将来源笔记改为 private，成员身份保持有效。只读成员在浏览器重开 Relations，看到来源节点消失，仍可打开其他获准节点。跨 Space 的 404 来自带真实 Cookie 和指定 Space 请求头的 HTTP GET。通过成员管理 UI 或其写接口撤销项目成员资格仍待验。

这些旅程运行在本机 Linux 无头 Chromium，使用测试账号和合成材料。实机输入法、系统剪贴板、触屏手势、系统返回与安全区、PWA 安装及离线冷启动均未执行。其他跨模块引用和固定 Query 的变更与撤权组合仍待真实账号验收。本轮只保存私有工作树，未触发发布 CI。仓库常规 CI 安装 Chromium；本报告的真实登录 Notes 配置须显式运行。Claude 复审由协调者安排。

## 复跑

按 [COMMANDS](../.agent/COMMANDS.md) 安装锁定依赖。Playwright Core 不随依赖下载 Chromium；从仓库根执行 `pnpm --dir apps/web exec playwright-core install chromium`，或将 `CHROMIUM_EXECUTABLE` 指向可运行的本机 Chromium。本轮使用已有的 Playwright 1.57 对应的无头 Chromium 143（revision 1200）。浏览器需要系统动态库、可监听的环回地址和本工作树的 Web 构建。构建 `protocol`、`reader-document`、`outbound-guard`、`folder-read` 与 Web。使用支持 PG18/pgvector 的共享 Testcontainers，`REQUIRE_TEST_POSTGRES=true` 使容器不可用时显式失败。

```bash
pnpm --filter @rainver/protocol --filter @rainver/reader-document --filter @rainver/outbound-guard --filter @rainver/folder-read build
pnpm --filter @rainver/agent-cli build
pnpm --dir server run typecheck
pnpm --dir apps/web run typecheck
pnpm --dir apps/web run build
```

从 `server` 运行：

```bash
REQUIRE_TEST_POSTGRES=true node node_modules/vitest/vitest.mjs run --config vitest.notes-browser.config.ts
REQUIRE_TEST_POSTGRES=true node node_modules/vitest/vitest.mjs run test/noteWriterDb.test.ts test/noteObjectOperationsDb.test.ts test/noteBlockBacklinksDb.test.ts test/sourceObjectOperationsDb.test.ts test/noteBlockReferencesDb.test.ts test/noteQueriesDb.test.ts test/noteSourceBarriersDb.test.ts test/captureFilingDb.test.ts
REQUIRE_TEST_POSTGRES=true node node_modules/vitest/vitest.mjs run test/agentGuides.test.ts test/authBrowserAccountsDb.test.ts test/knowledgeNotePlacementDb.test.ts test/noteControlOperationsDb.test.ts test/noteCrossProjectShareDb.test.ts test/noteBlockBacklinksDb.test.ts
```

从 `apps/web` 运行：

```bash
env -u LAYOUT_BASE_URL node --test --test-concurrency=1 src/__tests__/notes-drafts.browser.mjs src/__tests__/note-objects.browser.mjs
env -u LAYOUT_BASE_URL node --test --test-name-pattern='Reader selection saves a Project Note' src/__tests__/reader-journeys.browser.mjs
env -u LAYOUT_BASE_URL node --test --test-name-pattern='Room conversation exposes Notes citations|Today and Pulse weekly review keep sharing explicit' src/__tests__/project-collaboration.browser.mjs
node node_modules/vitest/vitest.mjs run src/modules/today/__tests__/TodayQuickNote.test.tsx src/modules/projects/notes/__tests__/ProjectNotesPage.test.tsx src/modules/knowledge/__tests__/NoteBlockBacklinks.test.tsx src/modules/knowledge/__tests__/NoteEditor.mount.test.tsx src/components/editor/__tests__/NoteQuery.test.tsx src/components/editor/__tests__/TiptapEditorAdapter.test.tsx
```

仅复跑本轮时，构建 Web 后使用上述真实登录配置，并在各自包目录运行以下定向检查：

```bash
# server
REQUIRE_TEST_POSTGRES=true node node_modules/vitest/vitest.mjs run test/agentGuides.test.ts test/authBrowserAccountsDb.test.ts test/noteBlockBacklinksDb.test.ts test/sourceObjectOperationsDb.test.ts test/captureFilingDb.test.ts

# apps/web
node node_modules/vitest/vitest.mjs run src/modules/knowledge/__tests__/knowledge-routes.test.tsx src/modules/projects/notes/__tests__/ProjectNotesPage.test.tsx src/modules/knowledge/__tests__/NoteBlockBacklinks.test.tsx src/modules/knowledge/__tests__/NoteEditor.mount.test.tsx
env -u LAYOUT_BASE_URL node --test --test-concurrency=1 src/__tests__/notes-drafts.browser.mjs
```

可将 `NOTES_SCREENSHOTS`、`NOTES_GRAPH_SHOTS`、`NOTE_QUERY_SCREENSHOTS` 指向仓库外已有目录。结构说明见 [Knowledge Base](../.agent/modules/knowledge-base.md)，实库登录夹具见 [Notes browser](../server/test/notesBrowser.browser.ts)。
