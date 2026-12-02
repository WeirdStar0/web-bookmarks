# Web Bookmarks 项目分析报告（2026-10-09）

> **本文档是当前有效结论**，记录 2026-10-09 时点的代码状态、实测数据与本轮落地的修复。
> 历史快照见 [`project-analysis.md`](project-analysis.md)（2026-09-01 初稿，含 2026-09-16 / 2026-10-02 复核），该文档自述"不是现状文档"，本文不修改其历史记录。
> 所有数字均为本轮实测；需要复核时请运行第 7 节列出的命令。

分析日期：2026-10-09 · 版本 v1.1.0 · 基线 `d02236a`（分支 `chore/pepper-verification`）· 测试 **166 个用例全部通过**

---

## 1. 总体结论

工程质量明显高于同类个人项目：约束下沉到数据库、密码四级迁移、限流 fail-closed、扩展权限最小化，且每处折中都在源码里写明原因。**这些设计经本轮实测确认真实生效**（见 3.1）。

但本项目最大的问题不在代码，而在**验证层的可信度**：

> **测试套件不执行 SQL。** 我把 `INIT_SQL` 里的目录深度上限从 **12 改成 5**，154 个用例**全部照常通过**。

`tests/helpers.ts` 的 `MockD1Database` 不是 SQL 引擎，而是对归一化 SQL 文本的字符串分发器（94 个 `startsWith`/`includes` 分支），底层是 JS 数组。整个文件**没有任何 `RAISE` 记号**，即不解释触发器。项目最引以为傲的数据库层不变量，此前**由应用层断言，而非由数据库验证**。

本轮据此落地了 8 项修复（第 5 节），其中第 1 项直接补上了这个缺口，并已用**变异测试证明新门禁真的会失败**（8/8 变异全部被捕获）。

---

## 2. 规模与技术栈

| 维度 | 数据 |
|---|---|
| 运行时 | Cloudflare Workers + D1(SQLite) + KV + Hono + TypeScript |
| 前端 | Alpine.js（**CSP 构建版**）+ 原生 JS + Tailwind，无前端框架 |
| 代码量 | src 6542 / tests 6877 / extension 4253 / scripts 2689 / migrations 374 / docs 676 = **21411 行** |
| 测试 | Vitest + 手写 `MockD1Database`（877 行），**166 个用例**，74 个 suite 文件，单文件聚合入口 |
| 国际化 | 主应用 11 语言 × 109 叶键；扩展 11 语言 × 61 键 |
| 数据库 | 3 表 + 15 触发器 + 14 索引 + 13 条迁移 |

架构分层与历史文档一致：

```
客户端   主站 SPA(Alpine CSP) · MV3 扩展(popup-only, 无 service worker) · Netscape 导入导出
   ↓
中间件   csrf → CORS/Origin白名单 → secureHeaders → init → rateLimit → auth
   ↓
路由     auth · folders · bookmarks · trash · data · importExport
   ↓
数据     D1: 3 表 + 15 触发器 + 14 索引 + 13 条迁移账本
```

---

## 3. 实测验证结果

### 3.1 数据库不变量真实生效（用真实 SQLite 引擎实测）

本轮用 Node 内置 `node:sqlite`（在仓库固定的 Node 22.13.0 上无需 flag 即可用）加载 `schema.sql` / `INIT_SQL` / 迁移链，逐条验证：

| 不变量 | 实测结果 |
|---|---|
| 同级活动目录名唯一（含根级 `parent_id IS NULL`） | 正确拦截；`COALESCE(parent_id, 0)` 写法是**必要且正确**的 |
| 不同父级下可同名 | 正确放行 |
| 目录移入回收站后释放其名称 | 正确（部分索引 `WHERE is_deleted = 0` 生效） |
| 深度上限 12 | 第 13 层准确 ABORT，与应用层 `MAX_FOLDER_DEPTH` 一致 |
| 环路（自引用 / 祖先移入后代） | 正确 ABORT |
| 软删除级联到子孙目录**及其中书签** | **正确**（`recursive_triggers=0` 下仍成立，因目录与书签各有一个触发器） |
| 活动行必须引用活动父级 | 正确拦截 4 种写入路径 |
| 幂等键唯一 / 多个 NULL 允许 | 正确 |
| `updated_at` 触发器 | 正确刷新 |

### 3.2 迁移链与运行时基线零漂移

按对象类型双向比对，并用真实引擎加载：

| 来源 | 表 | 索引 | 触发器 |
|---|---|---|---|
| `migrations/001–013` | 3 | 14 | 15 |
| `src/db/schema.ts` `INIT_SQL` | 3（+`d1_migrations`） | 14 | 15 |
| `schema.sql` | 3（+`d1_migrations`） | 14 | 15 |

- 索引名、索引定义（表/列/unique/partial）、触发器名、**触发器归一化后主体**、列名集合**全部一致**。
- 唯一结构差异：`d1_migrations` 只存在于 `INIT_SQL` 与 `schema.sql`（设计使然，wrangler 拥有该账本）。
- **一处惰性差异**：`bookmarks` 表的**物理列顺序**不同（迁移链经 `ALTER TABLE ADD COLUMN` 追加 `client_request_id` 与 `sort_order`，`INIT_SQL` 是初始声明顺序）。列名集合相同，且 `src/routes/columns.ts` 显式列出所有读取列，因此对运行无影响 —— 已在门禁中作为 note 报告，不作失败。
- 4 个触发器主体此前"看起来不同"，实测差异**纯粹是空白字符**（`not exists (` vs `not exists (`），归一化后一致。

### 3.3 密码体系与前端安全

- v4 pepper 的硬不变量在代码中真实成立：懒升级目标恒为 `max(stored, configured)`，绝不降级；v4 绝不回写 v3；pepper 畸形时**写入路径 fail-closed 抛错**。
- 前端**零 `x-html`**，全部经 `x-text` 渲染；`safeBookmarkUrl` 仅放行 http(s)；CSP 无 `unsafe-eval`。
- 扩展**零安装期 host 权限**，且门禁会在有人添加时让构建失败。独立从 manifest `key` 推导扩展 ID = `ohebclnkjaeaklaajjllncngkmjkknao`，与 `wrangler.toml` 的 `ALLOWED_EXTENSION_ORIGINS` **完全匹配**。

---

## 4. 本轮确认的缺陷

### 4.1 测试层（最重要）

| # | 缺陷 | 证据 |
|---|---|---|
| T1 | **测试不执行 SQL**：深度上限 12→5，166 个用例全通过 | 变异实验 |
| T2 | **mock 分支遮蔽**：`/api/search` 的文件夹 LIKE 过滤分支是死代码 | `helpers.ts:329` 先于 `:368` 匹配 |
| T3 | **mock 分支遮蔽**：书签 `created_at DESC` 分支是死代码，实际走 ASC | `helpers.ts:337` 先于 `:391` |
| T4 | **LIKE 大小写不符**：mock 用 `String.includes`（区分大小写），真实 SQLite LIKE 对 ASCII 不敏感 | `github` 匹配 `GitHub Repos`，mock 不匹配 |
| T5 | **排序比较器不符**：8 处 `localeCompare` vs SQLite BINARY | mock `[apple,Mango,Zebra]` vs SQLite `[Mango,Zebra,apple]` |
| T6 | **batch 无事务**：mock 纯循环无回滚，真实 D1 batch 原子 | 真实 SQLite 实测第三条失败时前两条回滚 |

### 4.2 扩展与 i18n

| # | 缺陷 | 影响 |
|---|---|---|
| E1 | `language` 键在 11 语言中缺 6 个 | en/es/ja/ko/**zh_CN**/zh_TW 用户看到英文 "Language" 标签 |
| E2 | 过期品牌名 `GlobalFavorites` 残留在 5 语言 | popup 标题栏与商店列表显示旧名 |
| E3 | 门禁单向校验（只查缺失、不查多余） | 上述两个缺陷都无法被发现 |
| E4 | `networkError` 键在 11 个语言中全是死键 | 冗余 |
| E5 | Firefox `strict_min_version: 109.0` | `optional_host_permissions` 需 Firefox **128**（MDN browser-compat-data 实测），109–127 上扩展永久无法申请 host 权限 |
| E6 | 构建产物与源 `_locales` 无一致性校验 | 陈旧产物可静默发布 |

### 4.3 安全与工程

| # | 缺陷 | 影响 |
|---|---|---|
| S1 | **用户名枚举时序旁路** | `verifyStoredPassword` 被 `username === dbUser` 门控；实测 PBKDF2@25k ≈ **4.05 ms** vs 无派生 **0.002 ms**（≈2400×） |
| B1 | 生成物无漂移守卫 | `lint`/`tsc` 读生成物而非 `src/client/**`；CI 无 `git diff --exit-code` |
| B2 | `build_app_asset.js` 用 `join(',\n\n')` | 片段末尾若是 `//` 注释，连接逗号被吞进注释，报出与真正原因无关的 SyntaxError |
| B3 | `@cloudflare/vitest-pool-workers` 声明并安装但**全仓库零引用**（无任何 vitest 配置文件） | 误导性死依赖，锁文件 813 行 |

---

## 5. 本轮落地的修复

### 5.1 新增 `scripts/check_schema_integrity.js`（真实引擎的 schema 真值门禁）

**这是本轮最高杠杆的改动。** 它把三份独立维护的 schema 来源放进真实 SQLite 引擎比对，并实测业务不变量：

- **A. 结构一致性**：迁移链（以生产实际路径为基准）vs `INIT_SQL` vs `schema.sql` —— 表、列名集合、索引名与定义（含 unique/partial）、触发器名与归一化主体。
- **B. 行为一致性**：7 组不变量场景在三个来源上分别执行，**既要求符合预期，也要求三者互相一致**。深度上限直接读取 `src/routes/folders.ts` 的 `MAX_FOLDER_DEPTH`，因此触发器和应用常量无法各自漂移。
- 纯本地，无网络、无 Cloudflare 凭据，可进 `npm run check`。
- 含**正向对照**（如"目录恢复后书签可恢复"必须成功），避免"拒绝一切"的触发器蒙混过关。

**门禁自身经过变异测试：8/8 变异全部被捕获**，包括我最初用来暴露问题的那个（只改 `INIT_SQL` 的深度上限）。

### 5.2 新增 `scripts/check_generated_assets.js`（生成物漂移门禁）

重新生成三个前端资产并与已提交内容**逐字节**比对，比对后**恢复原内容**（绝不静默修复、绝不留脏工作区）。

关键细节：该门禁**必须排在 `npm run build` 之前**，否则构建会先刷新文件、比对变成自我比较而永远通过。我最初把顺序写反，实测发现 `npm run check` 无法捕获漂移，已修正，并在脚本内加了**顺序守卫**（若未来有人调换顺序会直接报错，而不是静默退化成 no-op）。CI 另加 `git diff --exit-code` 作为第二道防线。

### 5.3 修正 `MockD1Database`（T2–T5）

- 重排分发顺序：`/api/search` 与 `/api/data` 共享前缀，现在由具体分支（LIKE / folder 范围 / ORDER BY 方向）先行判断，两个死分支恢复可达。
- 新增 `sqliteLikeToRegExp()`：正确实现 `%`、`_`、`ESCAPE`，并做 **ASCII 大小写不敏感**匹配，替代 `String.includes`。
- 新增 `compareBinary()`：按 SQLite BINARY 语义比较，替换 8 处 `localeCompare`。
- 删除两个已成死代码的旧分支。

### 5.4 新增 `tests/suites/searchfidelity.suite.ts` + `tests/suites/logintiming.suite.ts`

- **searchfidelity（8 例）**：锁定修正后的搜索语义（过滤、大小写、DESC 排序、三字段匹配、排除已删除），并直接单测 `sqliteLikeToRegExp` / `compareBinary` / `likeTermFromPattern` 的 SQLite 语义。
- **logintiming（4 例）**：**用派生次数而非墙钟时间**判定时序旁路（CI 里测时间必然 flaky）。通过插桩 `crypto.subtle.deriveBits`，断言"错误用户名"与"错误密码"的派生次数**完全相同**，并覆盖关键回归风险：**验证无条件执行后，不得仅凭密码就通过认证**。

两个 suite 都验证过"能抓住原始缺陷"：重新引入 bug 后，searchfidelity 精确失败 3 例，logintiming 精确失败 1 例。

### 5.5 强化 `scripts/check_extension.js`（E1–E6）

- **双向词条比对**：以全部语言的并集为基准，缺失与多余**都**报错（原实现只查缺失）。
- **引用键可达性**：扫描 `popup.html` 的 `data-i18n*`、`popup.js` 的 `getMessage('…')`、manifest 的 `__MSG_…__`，任何引用但无处定义的键直接失败。
- **死键检测**：定义了却无人引用的键失败（据此移除 `networkError`）。
- **品牌一致性**：`extName` 必须与默认语言完全一致。
- **产物一致性**：三个浏览器产物的 `_locales` 必须与源目录逐字节相同。
- **Firefox 版本兼容**：按 manifest 实际使用的键（`optional_host_permissions` → 128、`action` MV3 → 109）校验 `strict_min_version`，并给出可执行的修复提示。

**同样经过变异测试：6/6 变异全部被捕获。**

### 5.6 修复用户名枚举（S1）

`src/routes/auth.ts`：把 `verifyStoredPassword` 提到用户名判断**之前**无条件执行，之后再用 `username === dbUser && verdict.ok` 合并结论。

选择"对真实存储哈希验证"而非"准备一个 dummy 哈希"，是为了让代价**由构造保证一致**：工作因子就是存储哈希自己声明的那个，不存在 dummy 哈希与配置因子或历史哈希迭代数各自漂移的可能。

### 5.7 其他

- **E5**：Firefox `strict_min_version` 109.0 → **128.0**（依据 MDN browser-compat-data 实测，非推断）。
- **B2**：`build_app_asset.js` 对以 `//` 注释结尾的片段补一个换行，让连接逗号独占一行；并对装配结果给出**指明片段的错误信息**。已验证对现有片段**输出逐字节不变**（无 churn）。
- **B3**：移除 `@cloudflare/vitest-pool-workers`（锁文件 −737 行）。其本可承担的"真实引擎验证"职责已由 5.1 的 `node:sqlite` 门禁覆盖，且后者无需 workerd。
- **文档**：`README.md` / `README.en.md` 更新 `npm run check` 的完整步骤，并明确说明 mock 不执行 SQL、数据库层由 `check:schema` 独立验证。

---

## 6. 验证记录

| 检查项 | 命令 | 结果 |
|---|---|---|
| 全量质量门 | `npm run check` | **exit 0** |
| 测试 | `npx vitest run` | **166 个用例全部通过**（+12 于基线的 154） |
| 类型检查 | `npx tsc --noEmit` | 0 错误 |
| Schema 真值门禁 | `npm run check:schema` | 通过（13 迁移 / 3 表 / 14 索引 / 15 触发器，三来源一致） |
| 生成物漂移门禁 | `npm run check:assets` | 通过（3 个 bundle 与全新构建逐字节一致） |
| 扩展门禁 | `npm run check:extension` | 通过（11 语言 + 3 浏览器产物） |
| 依赖树 | `npm ls --depth=0` | 干净，无 extraneous |

**门禁有效性验证（变异测试）**

| 门禁 | 变异数 | 捕获 |
|---|---|---|
| `check_schema_integrity.js` | 8 | **8/8** |
| `check_generated_assets.js` | 4 | **4/4**（含"恢复工作区"契约） |
| `check_extension.js` | 6 | **6/6** |

**回归测试有效性验证**：重新引入 T2/T3 后 searchfidelity 失败 3 例；重新引入 S1 后 logintiming 失败 1 例；两处均恢复后全绿。

**未验证项（诚实声明）**：Playwright E2E 未在本机执行（需 `wrangler dev` + 真实 D1，本地无 Cloudflare 凭据）；CI 上的 `browser-smoke` job 与远端 `verify:remote-*` 命令同样未在本轮执行。它们的行为按源码与配置推断，未实测。

---

## 7. 复核命令

```bash
npm run check              # 全量门禁（含新增的 check:assets / check:schema）
npx vitest run             # 仅测试
node scripts/check_schema_integrity.js   # 真实引擎验证 schema 三来源一致 + 不变量
node scripts/check_generated_assets.js   # 生成物漂移
node scripts/check_extension.js          # 扩展与 i18n 门禁
npm ls --depth=0           # 依赖树
```

需要 Cloudflare 凭据、**不在** `npm run check` 内：`npm run verify:remote-migrations`、`npm run verify:remote-pepper`。

---

## 8. 仍未结项

| 优先级 | 问题 | 说明 |
|---|---|---|
| 中 | **mock 仍不执行 SQL** | 已缓解而非消除：数据库不变量现由 `check:schema` 在真实引擎上验证，但 `MockD1Database` 仍无法验证触发器、约束、排序规则。彻底解是改用 `@cloudflare/vitest-pool-workers` + workerd（本轮移除了该依赖，因为它此前完全未被使用；若要做需先写 `vitest.config.ts`）。 |
| 中 | `db.batch()` 原子性未被测试 | mock 无事务回滚。改密+会话吊销同批次这一保证仍建立在未测试的假设上。 |
| 中 | 导入跨多个 `db.batch()`，非整体事务 | 有 `WHERE NOT EXISTS` 去重守卫兜底，重导入会收敛；仍缺"撤销上次导入"。 |
| 低 | 限流非原子 | KV get-then-put 竞态，属倍数放大而非无限绕过；已有注释承认。可选加固见历史文档 6.5。 |
| 低 | `GET /api/trash` 零覆盖 | 服务端路由无测试。 |
| 低 | `FOLDER_EXISTS`/409 分支在测试中零命中 | mock 从不抛该错误，分支不可达。 |
| 低 | 前端缺陷（历史文档 §5） | `checkAuth` 非 401 失败打回登录页、`goToTrash()` 未处理拒绝、取消导入后重选同文件无效、`no-scrollbar` 未定义、`isLoading` 可能卡住。**本轮未修**。 |
| 低 | 环路导致子树从 UI 消失时无提示 | 可提供孤儿目录诊断视图。 |

---

## 9. 环境备注

- **wrangler 必须在仓库根目录执行**。仓库锁定 4.56.0；在仓库外执行 `npx wrangler` 会现下载最新版，既读不到 `wrangler.toml`，也失去与配置注释所述行为的一致性。
- `.nvmrc` 固定 Node 22.13.0；本轮门禁在 Node 25.0.0 上执行通过，并已确认 `node:sqlite` 在 **22.13.0 上无需 flag**（`npx node@22.13.0` 实测），故新门禁在 CI 目标版本上可用。
- 生产同时服务 `bookmark.weirdstarfun.com` 与 `web-bookmarks.weirdstar.workers.dev`；`wrangler.toml` 无 `routes`，自定义域在 Dashboard 侧配置。
- 前端资产（`src/templates/*Asset.ts`）为生成物但已提交入库，服务于一键部署；`predev`/`pretest`/`predeploy` 自动重生成。**注意 `pretest` 会重新生成资产**，这正是"测试无法发现提交物漂移"的原因，也是 `check:assets` 必须排在构建之前的理由。
