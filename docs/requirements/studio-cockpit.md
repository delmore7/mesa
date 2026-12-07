> **迁移提示（2026-11-28）**：cockpit UI 已迁 MESA Pro；base 删除了 `modu-cockpit` 包与 `pages/cockpit/**`，只保留 `modu cockpit --api-only` 数据 sidecar、ChangeSet/提案端点与 contracts。本文是设计与迁移前行为记录。

# Studio 驾驶舱与变更治理（C 路径）

> 状态：✅ **已实现**（2026-11-02 定稿；2026-11-03 落地 N 卡 R2-B / R3，实现落点见 §8.1）
> 结论：**旧 studio 不复活**；新增 `modu-cockpit` 只读驾驶舱——项目总览 · 变更评审 · 权限矩阵 · 发布检查。
> 配置的**写入**仍只走 headless 通道（MCP / `modu admin iam` / 文件 + 校验）；驾驶舱只读 + 提交提案。
> 关联：[iam.md](iam.md)（授权唯一源）· [system-skeleton.md](system-skeleton.md)（账号降级）·
> [headless-studio.md](headless-studio.md)（旧 studio 删除记录）· [app-integration-boundary.md](app-integration-boundary.md)（通道边界）·
> [AGENTS.md](../../AGENTS.md) 2.2 / 2.3（v2.6）

---

## 0. 目标 / 现状 / 差距 / 验收

**目标**：实施人员不读 JSON、不写 MBEL，也能推进一个项目——
看见当前状态、审阅 Agent 的变更、对权限矩阵做有边界的调整、在发布前拿到明确结论。
同时保证：**授权只有一个真相，变更只有一条路径。**

**现状（2026-11-02）**

| 件 | 现状 | 结论 |
|---|---|---|
| 业务运行端 | workbench 单壳，业务页面/系统页 | 保持不动 |
| 配置写入 | MCP stdio + `modu admin iam` + 文件 + `modu check` | 保持为唯一写通道 |
| PageSpec / 物料 / 渲染器 | 已有，MCP 可应用 | 可复用为驾驶舱预览 |
| MBEL / 规则 / 状态机 / DSL 测试 | 已有，CLI/MCP 可跑 | 可复用为规则只读与测试结果 |
| IAM 判定 | `iamStore` + server casbin + data_scope 已打通 | 授权唯一执行链 |
| 提案 | `submit_spec` / `submit_requirement` 落文件，**无状态机** | 需要 ChangeSet 收口 |
| 写入备份 | logic 有；spec/menu/datasource 没有 | ~~需要统一补齐~~ → **已补齐**（N 卡 R2-B B4，见下方追平） |
| 系统骨架账号 | 有 `modu_sys_user` / `modu_sys_role`，但不参与登录/授权判定 | 与 IAM 重复，需要收敛 |
| 权限矩阵 UI | 旧 studio 删除后无入口 | 以只读视图回归驾驶舱 |

**差距**

1. 没有面向实施人员的**评审面**：Agent 的提案只有文件，没有可读 diff、批准/退回与回滚入口。
2. 没有**统一变更集**：页面、规则、菜单、数据源、IAM 各自写各自的，无法整体审阅、整体回滚。
3. 没有**权限矩阵视图**：矩阵数据在 IAM 里已经存在，但人看不到、也无法安全地产生变更。
4. 账号有两套：IAM 账号能登录并参与判定，系统骨架账号只存在于 PGlite，二者不互通。
5. 写入通道的备份/审计不一致：`logic_apply` 有备份，`spec_apply` / `menu_replace` / `datasource_upsert` 没有。
6. 产品语义缺口（本阶段不承诺）：模型→标准页生成器、规则自然语言句子层、发布版本/环境/备注、用例级覆盖率。

> **⚠️ 追平（2026-11-05，全量声明-实现审计）**——上表与本清单是**定稿时的快照**，其中两条已经不再是现状：
>
> - **差距 5（备份不一致）已关闭**：MCP 侧新增统一的写前备份 `backupBefore()`（`scripts/modu-mcp.mjs`），
>   由 `writeProjectJson()`（spec / menu / datasource 等 `.modu/*.json` 直写）、`logic_apply`、
>   `spec_apply` 三条路径调用，落点 `.modu/.backup/<kind>/<时间戳>-<文件名>`；ChangeSet 应用器另有
>   `backupTarget()`（`modu-server/src/changeApply.ts`）同款落点。§5.3-2 的「当前缺，P1 补」与
>   §6.2 的「P1 起必须补」均已成实现。
> - **差距 4（两套账号）半关闭**：**迁移工具已交付**——`modu admin iam migrate`
>   （`modu-server/src/iamMigrateCli.ts` → `packages/core/src/system/iamMigrate.ts` 的
>   `planAccountMigration()`），冲突逐条报不猜、二次执行幂等，由 `npm run verify:iam-migrate` 守。
>   **未收口的是落地动作**：`packages/core/src/pages/system/{users,roles}` 两页仍在（v2.6 ⑤ 只读保留，
>   判定链不读它们），且每个存量项目仍需**各自执行一次**迁移才真正只剩一套账号。
>   即「工具做了、页面未下线、迁移未逐项目执行」。
> - **验收标准 7 的门禁覆盖有缺口**：ChangeSet 侧备份由 `npm run verify:changeset` 断言，IAM 侧由
>   `npm run verify:admin` 断言；**MCP 直写（`spec_apply` / `menu_replace` / `datasource_upsert`）的
>   写前备份目前没有任何门禁**（`scripts/verify-mcp.mjs` 无 `.backup` 命中）。已登记在
>   [docs/README.md §5](../README.md) 滞后清单。

**验收标准（实现时逐条断言）**

| # | 断言 |
|---|---|
| 1 | 驾驶舱可以读项目总览、页面树、规则/测试结果、权限矩阵、发布检查；**没有任何直接写 `.modu/*.json` 的请求** |
| 2 | 驾驶舱提交的是 ChangeSet 提案；提案端点只写 `.modu/proposals/` 与审计，不写配置 |
| 3 | 一个混合变更集（页面 + 规则 + 权限）可以提交、批准、应用、回滚；审计可按 `changeSetId` 聚合 |
| 4 | 权限矩阵完全由 IAM `rolePermissions` 派生；不存在第二套授权存储 |
| 5 | 系统骨架不再授予权限；旧账号迁移一次完成，迁移后 IAM 登录可用 |
| 6 | workbench 产物不含驾驶舱页面；驾驶舱产物不含业务页面/业务数据 |
| 7 | 所有应用类写入都有前置备份；失败时停在可解释状态，不产生半截配置 |

---

## 1. 统一决策（先看这一页）

| # | 决策 | 内容 | 理由 |
|---|---|---|---|
| D1 | **Studio 形态** | 旧 `modu-studio` 不复活；新增 `modu-cockpit`（产品名「Studio 驾驶舱」） | 旧 studio 的问题是「全量配置台 + 视觉不成立」；驾驶舱只做评审，不重造编辑器 |
| D2 | **写通道** | 配置写入仍只走 MCP / `modu admin iam` / 文件；驾驶舱只读 + 提案 | 保持铁律 4 的「校验 → diff → 应用」与铁律 10 的单一交付路径 |
| D3 | **授权唯一源** | 权限矩阵只存 IAM（项目模式 = `.modu/iam.json` 的 `rolePermissions`） | 这是 shell / server / data_scope 唯一消费的判定链 |
| D4 | **系统骨架降级** | 保留菜单/字典等业务配置；用户/角色不再承载授权，P2 并入 IAM | 两套账号必然漂移；实施人员也会分不清给谁授权 |
| D5 | **变更治理** | 所有编排变更收口为 ChangeSet v1：提案 → 审批 → 应用 → 回滚 | 现有提案没有状态机，直接写又没有统一备份 |
| D6 | **驾驶舱边界** | 只读 + 有限草稿 + 提案；不做数据源凭据编辑、不做直写、不做发布端点 | 把「人看的」和「机器写的」分开，避免第二套配置真相 |

**D6 的两处补充（2026-11-03，见 AGENTS 2.3 v2.7）**

- **平台管理页不进页面编排**。用户/角色/菜单/字典/配置审计五页留在骨架 React（不 spec 化），
  因此驾驶舱的页面树**不列这五页**；权限矩阵里它们仍可授权，标注「可授权、不可编排」。
  原因见 [N 卡](../../platform/tasks/N-cockpit-workbench-pg.md) §2.1：这五页的不变式是跨表命令式的，
  `resource.*` 表达不了，硬塞进声明式 spec 等于把 service 换个地方写。
- **「不做发布端点」不等于「不做环境」**。环境是部署形态（第二个应用条目 + 独立库 + 独立端口，
  `modu env create` 派生目录），发布端点是 HTTP 写配置的 API（仍然不做）。
  变更晋升走 CLI：`modu env promote`，驾驶舱自始至终不写生产目录。
  因此 D2「驾驶舱只读 + 提案」不变，变的只是提案应用之后**先落 UAT 再晋升**这条路径。


---

## 2. 为什么是 C，而不是 A / B

| 方案 | 内容 | 判断 |
|---|---|---|
| A · 纯只读 + 提案 | 驾驶舱只展示，所有修改由 Agent 执行 | 安全，但实施人员无法对权限矩阵、页面文案做**有边界的微调**，每次都要开 Agent 会话 |
| B · 恢复完整 studio + 编排 API | 重新做可写配置台 + 浏览器写 API | 工作量最大，且会把刚删掉的旧 studio 问题原样带回来；与 headless 收敛方向冲突 |
| **C · 只读驾驶舱 + 有限草稿 + 提案** | 浏览器内可改页面草稿、权限勾选、需求描述；提交为 ChangeSet，由 MCP/CLI 执行 | 最小的人类工作面；执行仍走 headless，回滚与审计有统一入口 |

C 的关键不是「让浏览器能写」，而是**让人的判断进入变更流程**：
- Agent 产出 spec/规则/迁移；
- 实施人员在驾驶舱看 diff、改边界、批准或退回；
- 应用与回滚由 CLI/MCP 完成，审计落同一条 `changeSetId`。

---

## 3. Studio 驾驶舱形态

### 3.1 定位与包

| 项 | 决定 |
|---|---|
| 包名 | `modu-cockpit`（新包；不复用 `modu-studio`，避免历史包袱与门禁误判） |
| surface id | `cockpit`（构建期常量；不设第三个业务端） |
| 访问 | **本机回环 `127.0.0.1` + Origin 校验；无账号体系**（v2.8）。`super_admin` / `modu.studio.access` 只用于平台配置入口与未来远程形态。**Pro 入口（`mesa-cockpit`）另加启动令牌与写动作二次确认**（2026-12-07，见 §3.6） |
| 部署 | 本地由 hub 静态服务或独立 dev server；**只绑 127.0.0.1**，不对公网暴露；远程形态另立项做真实鉴权（OIDC/token + TLS） |
| 业务端入口 | `modu cockpit --project <目录> --workbench <hub 地址>`（或 `MODU_WORKBENCH_URL`）：只作为「打开业务端」链接，**不做任何请求**；不配则不显示入口 |
| 数据来源 | 项目目录只读（hub `/__modu/config`）+ MCP sidecar 只读端点 + 提案文件 |

### 3.2 页面清单

| 页面 | 能力 | 允许的写动作 |
|---|---|---|
| 项目总览 | `modu check` 结果、未审变更、发布检查、数据源连通性（只读） | 无 |
| 变更评审 | ChangeSet 列表、语义 diff、批准/退回、应用状态、回滚入口 | 只写提案状态（approve/reject），不应用 |
| 页面 | 页面树、只读预览、**有界设计器**（结构树 + 属性面板 + 物料增删/排序 + workbench 实时预览） | 生成/更新 **page ChangeSet**（草稿只在内存，不落盘） |
| 数据与模型 | 模型字段、索引、关系、迁移 diff（只读）；自然语言描述变更 | 生成模型变更提案 |
| 业务规则 | 规则/状态机/命令列表、DSL 测试结果、覆盖率（只读） | 生成规则/测试变更提案 |
| 权限矩阵 | IAM 角色 × 权限对象 × 数据范围（只读） | 生成候选 `iam.json` 提案 |
| 发布 | 发布前检查、版本与备注（只读）、上一版本回滚说明 | 无（构建由 Agent/CLI 执行） |

> **实现状态（2026-11-04 复核）**：六面只读 + 权限矩阵勾选（提案）+ 发布检查 + 环境晋升已落地。
> **页面面的有界设计器已落地**（结构树/属性面板/物料增删排序/workbench 预览/提交 page ChangeSet）；
> **模型/规则两面的草稿提案仍未实现**。变更评审的语义 diff 目前是 item 的 `diff` 字符串 +
> `after` JSON（无回滚按钮，回滚走 CLI）。本表是目标清单与现状的混合，缺口逐行标注。

### 3.3 明确不做

- **不做**数据源凭据录入/测试面板（凭据只在服务端 env；MCP 已有 `datasource_*`）。
- **不做完整 WYSIWYG / 自由画布**：页面设计器只覆盖业务可理解的属性（标题、文本、列、筛选、动作绑定）
  与默认插槽的子元素增删/排序；不做绝对定位、自由拖拽、任意 CSS、组件代码编辑。
  物料树/JSON 仍收进「技术视图」只读。
- **不做**浏览器直写 `.modu/*.json`；不做发布端点；不做任意 shell。
- **不做**第二套账号/角色；驾驶舱只消费 IAM。
- **不做**模型→标准页的「一键生成」承诺（当前只有通用页；生成器是 P3 候选，见 §9）。

### 3.4 有界页面设计器（P1，2026-11-04）

**入口**：页面树 →「设计」→ `#/design/<pageId>`（cockpit 内，不增加 workbench 作者入口）。

**布局**：左结构树 / 中 workbench 预览 / 右属性面板 + 物料面板；顶部显示 dirty 状态、
重置、刷新预览、提交提案。

**编辑能力（第一版）**：

- 选中元素 → 属性面板按**物料 catalog 的 JSON Schema** 生成字段（字符串/数字/布尔/枚举/JSON 兜底）；
  字段来自契约，不硬编码。
- 物料面板 → 添加子元素到选中元素（或根）；结构树支持上移/下移/删除。
- 默认插槽 `children` 支持；具名 `slots` 第一版只读（属性面板提示）。
- 草稿只在浏览器内存；刷新/离开即丢。

**预览**：cockpit 不装载低码运行时。iframe 指向 workbench 的**独立预览入口**
`preview.html?page=<pageId>&previewOrigin=<cockpit origin>`（不加载鉴权/菜单/项目配置；
⚠️ B2 起升级为「只读配置 + 只读数据通道」，见 §3.5）；
workbench 校验 `event.origin` 与 `previewOrigin` 完全一致后，用真实 `SpecRenderer` 渲染草稿。
预览不落盘、不发命令、不执行写动作。

**提交**：生成 `ChangeSet`（`kind: "page"`，`target: ".modu/specs/<id>.json"`，
`beforeHash` 取 sidecar 给的摘要，`after` 是完整草稿，`diff` 是人可读摘要），
走现有「变更评审 → 批准 → CLI apply」。**驾驶舱不写 `.modu/specs`。**

**边界**：不做自由画布/绝对定位/任意 CSS/组件代码编辑；不做模型/规则设计器；
不新增写端点（仅 `POST /api/changes` 与 decision 两条）。
B2 补齐「真实数据预览 + 新建页面」，见 §3.5。

### 3.5 B2：真实数据预览 + 新建页面（2026-11-05）

**真实数据预览**（预览从「空 provider」升级为「能取真数就取」）：

- preview.html 启动时解析配置端点：URL `?hub=/?server=/?project=`（`resolveConfigEndpoint`）
  → 缺省回退 hub 注入的 `window.__MODU_SERVER_URL__`（多应用用 `__MODU_APP_ID__` 拼
  `/api/app/<id>/__modu/config`），**只读** `GET /__modu/config` 拉项目配置。
- 水合子集：datasources / models / resources / specs / theme（复用 bootstrap 同款 hydrate）；
  **不水合 iam 与 menus**——预览不登录、无菜单壳。水合到数据源 → `registerAllProviderFactories()`
  → `toRefineProviders()` 渲染真实数据（proxy 通道，只发 GET）；失败/无配置回退空 provider。
- 预览内 chip 明示数据模式：实时数据 / 数据通道未认证（预览不登录）/ 未连接数据通道（仅布局）。
- **不变式**：`runCommand` 不传（`command.invoke` 零副作用——命令可能写库，预览绝不执行）；
  `isWritableDataSource={() => false}`；postMessage origin 校验原样；预览不发任何非 GET。

**新建页面**：

- 入口：页面树头部「新建页面」→ `#/design/+new`（`+` 不在 pageId 字符集 `[A-Za-z0-9._-]` 内，
  与已有页面的 `#/design/<id>` 天然无碰撞）。
- 草稿 = 最小合法 spec（stack 根 + 契约默认 props）；页面 id 在设计器内校验
  `/^[A-Za-z0-9][A-Za-z0-9._-]*$/`，并经 sidecar `GET /api/cockpit/page/<id>` 查重
  （200=已占用禁止提交，404=可用）。
- 提交仍是 `kind: "page"` 的 ChangeSet，`beforeHash: null`、`target: ".modu/specs/<id>.json"`；
  服务端零改动——applier/promote 对新建文件的语义是既有能力（created 标记、回滚删文件）。
- **不联动菜单**：menus.json 是整文件覆盖语义，两个提案并发改菜单会互相顶掉；挂菜单走
  既有 headless 通道（MCP `menu_replace` / 手改 + `modu check`），cockpit 总览对 unlinked
  页面有提醒。
- apply 侧仍不做 spec 校验（CORE_SERVER_SAFE 白名单禁止 server bundle 引 zod/catalog）；
  门禁在设计器 `validateSpec`（提交前阻断）+ `modu check --project`（交付态）。

---

### 3.6 Pro 入口的鉴权（2026-12-07，批 1）

base 的 sidecar 只做「回环 + Origin + JSON + 体积」四道门，源码里也明说不做身份验证 -
那是给开发调试留的形态。给最终用户用的 `mesa-cockpit` 入口另加三层，理由是它新增了
**用本机 ed25519 私钥签名并出网**的动作：签出去的 issue 进平台私有仓就撤不回来，
比「写本地提案文件」敏感一个量级。

| 层 | 机制 | 挡住什么 |
|---|---|---|
| 会话令牌 | 启动生成 32 字节随机令牌，写 `~/.config/mesa/cockpit/<port>.token`（0600），打印带 `#t=` 的链接；`/api/*` 一律要 `Authorization: Bearer` | 其他网页、同机其他 OS 用户、局域网 |
| Origin | 与 base 同一判据：缺失放行，非回环 403，不允许 `*` | 有令牌但被别的页面驱动的请求 |
| 二次确认 | `POST /api/pro/proposals/:id/submit` 必须带 `confirm` 且严格等于路径 id；同 id 60 秒内只签一次 | 误触与跨站通配提交 |

**不做**：Cookie 会话、持久登录、第二套账号。要「多人共用一台机器、审批能追到人」才需要
IAM 登录（复用 `authStore.verifyPassword`），那是升级档，不是默认。

**也不是审核入口**。这一层只保护「把本地提案签出去」这个动作，来源是 `proposal-intake.md`
§10 P1 计划里的「驾驶舱『提交到平台』按钮 + 出站队列」，不是新增计划。提案被受理、被实现、
被关闭，全部发生在 `mesa-intake` 的 issue 上：relay 解析评论里的 `accepted` 与
`delivered in <版本>`，关闭与重开也由它回写 `upstream.state`。驾驶舱不提供 approve / reject /
评论 / 关单，那些动作的写者只有 GitHub 与平台维护者。

**诚实边界**：防不住同机同用户下的其他进程 - 那些进程本来就能读 `.modu` 与
`~/.config/mesa/keys`。本机单用户工具到这里就是上限，不要在上面堆假的身份可信。

写入口只到提案，端点清单：

| 端点 | 动作 | 落到哪 |
|---|---|---|
| `GET /api/proposals` | 台账只读（gaps + requirements 一份表，叠 outbox 排队状态） | 不落盘 |
| `POST /api/pro/proposals/:id/submit` | 签名并投递（`modu gap submit <id> --yes --json`） | 提案的 `upstream` + `.modu/audit/admin.jsonl` |
| `POST /api/pro/queue/flush` | 重试出站队列（`modu gap flush --yes --json`） | 同上 |

审计记 `action: cockpit.submit` / `cockpit.flush`，`actor: cockpit:<令牌哈希前 8 位>`，
失败也记（`result: rejected` / `queued` / `delivered` 加 `reason` 码）。
`--json` 下 `modu gap submit` 的五处前置失败也已统一输出 `{ok:false,error,message}` -
否则驾驶舱分不清「找不到提案」与「spawn 失败」，会把业务拒绝报成系统故障。

---

## 4. 权限：IAM 是唯一授权源

### 4.1 判定链（为什么只能放 IAM）

```
workbench shell / runtime
  → iamStore.can() / canCode() / scopeFilterOf()   ← 浏览器 UX
  → modu-server auth.ts                            ← casbin + data_scope（唯一执行）
  → .modu/iam.json 的 users / roles / rolePermissions
```

- 页面级菜单可见性：`can(obj, "read")` / `canCode(code)`；
- 系统页：`modu.system.*` 码；
- 数据行：`rolePermissions.dataScope` 下推；
- `auth: none/password/org` 三档只在 `iamStore` 三个 accessor 短路，判定链本身不改。

**系统骨架角色没有权限码**（只有 `dataScope`），系统页自身也用 IAM 码判定。
因此矩阵放系统骨架 = 一张不会生效的表。

### 4.2 矩阵是视图，不是新存储

矩阵的数据结构就是现有的 `rolePermissions`：

```jsonc
{ "roleId": "r_manager",
  "permissionCode": "modu.resource.demo.orders.read",
  "dataScope": "own_org_subtree",
  "scopeOrgIds": [] }
```

驾驶舱只做投影：行 = 角色，列 = 权限对象，单元格 = 有/无 + 数据范围。
**不新增矩阵表、不把矩阵写进系统骨架 PGlite。**

### 4.3 权限对象：三类，不混成一张「页面 × 动作」表

| 对象 | 权限码 | 含义 | 当前可授予 |
|---|---|---|---|
| 页面 | `modu.page.<pageId>.read` | 能不能看到这个页面 | ✅ |
| 资源 | `modu.resource.<schema.table>.read` / `.update` | 列表/详情读、编辑表单写 | ✅ |
| 系统页 | `modu.system.<user/role/menu/dict>.read` / `.write` | 项目骨架页的查看/维护 | ✅ |
| 删除 | — | 写网关开放前不产生独立码 | ❌（不要在 UI 画假列） |

配置类码（`modu.studio.access`、`super_admin`）**不进业务矩阵**；它们单独放在「平台准入」区域，
避免实施人员误把配置权授给业务角色。

### 4.4 数据范围挂在「角色 × 权限码」上

- 五档：`self` / `own_org` / `own_org_subtree` / `tenant` / `custom`；
- 同一角色可以「看订单一览全部、看客户只看本部门」；
- `custom` 需要 `scopeOrgIds`，组织树来自 IAM `orgs`；
- `password` 档强制全量（无组织语义）；`none` 档全放行；矩阵 UI 必须显示当前档位并禁用无意义的范围选择。

### 4.5 系统骨架与账号：从「双轨」收敛为「一轨」

| 维度 | 目标（v2.6） |
|---|---|
| 账号 | IAM `users` 是唯一账号源；登录、会话、审计 actor 都用它 |
| 角色 | IAM `roles` 是唯一授权角色；系统骨架角色降级为「岗位标签」（展示/筛选），不带权限码 |
| 组织 | IAM `orgs` / `user.orgId`；系统骨架只保留 `orgCode` 文本引用，不再自成组织树 |
| 菜单 | 系统骨架 `modu_sys_menu` 保留（系统页导航覆盖）；业务菜单仍在 `.modu/menus.json` |
| 字典 | 系统骨架保留（业务枚举） |
| 口令 | `.modu/iam.json` 永不承载摘要；服务端 `modu_auth_credential`（scrypt）或浏览器本地键 |

**迁移（P2）**：
1. 导出 `modu_sys_user` / `modu_sys_role` / `modu_sys_user_role`；
2. 按 username 合并到 `.modu/iam.json`（冲突以人工清单确认，不自动覆盖）；
3. `modu admin iam validate/set` 校验 → 备份 → 原子写；
4. 旧表保留**只读一版**，系统骨架用户/角色页下线；
5. 验收：IAM 登录可用、旧账号可映射、系统骨架页面仍按 `modu.system.*` 码工作。

> 这一步会修订 AGENTS.md 2.3 v2.4 的「两套账号不互相同步」；v2.6 的口径是
> **授权归 IAM，业务资料归系统骨架，账号只留一套**。详见 [system-skeleton.md](system-skeleton.md)。

### 4.6 矩阵的编辑路径（不新增写 API）

```
驾驶舱勾选/取消 → 生成候选 iam.json（含完整 before/after）
  → 写入 ChangeSet 提案
  → 人批准
  → Agent/CLI: modu admin iam set --file <candidate> --dry-run
  → 确认摘要后: modu admin iam set --file <candidate>
  → 校验 + 备份 + 原子写 + 审计
```

`modu admin iam set` 已有：引用完整性校验、`super_admin` 兜底、变更摘要、`.modu/.backup/` 备份、
`.modu/audit/admin.jsonl` 审计。驾驶舱不直接调它，只产生候选文件与提案。

---

## 5. 变更集（ChangeSet v1）

### 5.1 信封

落点：`<项目>/.modu/proposals/changes/<id>.json`（随项目走，git 可跟踪）。

```jsonc
{
  "version": 1,
  "id": "cs-20261102-orders-permission",
  "title": "采购订单：增加采购经理审批权限",
  "author": { "kind": "agent|human", "id": "qoder|alice" },
  "createdAt": "2026-11-02T09:00:00.000Z",
  "status": "submitted",            // draft | submitted | approved | rejected | applied | rolled_back | failed
  "items": [
    {
      "kind": "page",                // page | logic | menu | datasource | model | theme | iam | schedule
      "target": ".modu/specs/orders.json",
      "beforeHash": "sha256:...",    // 应用前校验，防并发覆盖
      "after": { /* 完整候选内容或 specPath */ },
      "diff": "…"                    // 人可读语义 diff；可由 core diff 生成
    }
  ],
  "decision": { "by": "alice", "at": "…", "note": "同意，演示环境先跑" },
  "apply":    { "by": "qoder", "at": "…", "channel": "mcp|cli", "result": "ok" },
  "rollback": { "by": "alice", "at": "…", "reason": "…" }
}
```

### 5.2 生命周期

| 状态 | 谁触发 | 允许的下一步 |
|---|---|---|
| `draft` | 驾驶舱/Agent | 提交 |
| `submitted` | 提案端点 | 批准 / 退回 |
| `approved` | 人（驾驶舱） | 应用 / 取消 |
| `rejected` | 人 | 关闭（可新建提案） |
| `applied` | MCP/CLI 应用器 | 回滚 |
| `rolled_back` | 应用器 | 关闭 |
| `failed` | 应用器 | 人工修复后重试或回滚 |

**状态只追加不删除**；每次状态变更都追加审计，不覆盖历史。

### 5.3 应用语义（跨文件）

1. **预检**：所有 item 先走各自的校验器（PageSpec / logic / menu / datasource / model / IAM / theme）；
2. **备份**：每个目标文件先落 `.modu/.backup/<kind>/<timestamp>-<name>`（✅ 已实现：`changeApply.ts` 的 `backupTarget()`；新增文件无备份属正常）；
3. **顺序应用**：按 item 顺序写；每项校验 `beforeHash`，不一致即停；
4. **失败回滚**：已应用项从备份恢复；恢复失败的项标 `failed` 并保留现场，不假装成功；
5. **审计**：所有条目带同一个 `changeSetId`，落 `audit/mcp.jsonl` / `audit/admin.jsonl`；
6. **不跨库事务**：这是文件级 best-effort，不承诺数据库式原子性；文档与 UI 必须如实说明。

### 5.4 通道与职责

| 动作 | 通道 | 是否写配置 |
|---|---|---|
| 读项目/提案 | MCP sidecar 只读 GET · hub 只读配置 | 否 |
| 提交 ChangeSet | 驾驶舱 → 本机提案端点（只写 `.modu/proposals/` + 审计） | 否 |
| 批准/退回 | 驾驶舱 → 同一提案端点（只改提案状态 + 审计） | 否 |
| 应用 | Agent/人 → MCP 工具或 `modu` CLI（校验 + 备份 + 写 + 审计） | 是 |
| 回滚 | Agent/人 → 同一应用器（从备份恢复 + 审计） | 是 |

---

## 6. 提案端点与边界

### 6.1 唯一新增写端点（提案专用）

MCP sidecar（`scripts/modu-mcp.mjs`，默认只绑 `127.0.0.1`）增加：

- `POST /changes`：提交 ChangeSet；
- `POST /changes/:id/decision`：批准/退回（只改提案状态）。

硬约束（违反任一条即越界）：

1. 只写 `<绑定项目>/.modu/proposals/changes/` 与 `<绑定项目>/.modu/audit/`；
2. 不写任何 `.modu/*.json` 配置、不调用应用器、不执行 shell；
3. 校验 `Origin`（不允许 `*`）、仅本机、请求体上限、ChangeSet 信封与 item kind 白名单；
4. 路径不接受任意参数；项目目录来自 `MODU_PROJECT_DIR`；
5. 每次请求（含被拒）落审计，不含凭据；
6. 除这两个端点外，不新增任何**配置**写端点（配置写入仍走 stdio 工具）。

> 提案出口是另一条契约，不是上面第 6 条的例外。`proposal-intake.md`（归档仓
> `docs/requirements/proposal-intake.md`）§10 的 P1 计划原文列了「驾驶舱『提交到平台』按钮 +
> 出站队列」，§14 落地记录把它记为「未做」。所以 Pro 的 `mesa-cockpit` 有两个出口端点
> （`POST /api/pro/proposals/:id/submit`、`POST /api/pro/queue/flush`）：只写提案文件的
> `upstream` 与 `.modu/audit/`，不碰任何配置，鉴权与二次确认见 §3.6。
> **它们不是审核端点**：平台提案的审核事实源是 `mesa-intake` 的 issue（评论写 `accepted` /
> `delivered in <版本>`、关闭重开由 relay 解析），驾驶舱不做 approve / reject / 评论 / 关单。

### 6.2 与现有通道的关系

- `spec_apply` / `logic_apply` / `menu_replace` / `datasource_upsert` 保留为**工程直写**，且已补齐
  前置备份 + `changeSetId` 可选入参（N 卡 R2-B；落点与审计见 §0 的追平说明）；生产路径优先用 ChangeSet。
- `modu admin iam set` 保留为 IAM 唯一写入口。
- 驾驶舱**不持有**数据源凭据，不调用 `datasource_test` 之外的任何数据源操作；测试走只读探测。

---

## 7. 分期计划

> 参考工作量按**单人**估算，含门禁与文档；实际以排期为准。

| 阶段 | 内容 | 产出 | 退出标准 | 参考 |
|---|---|---|---|---|
| **P0** | 决策与契约 | 本文 + AGENTS v2.6 + IAM/系统骨架/边界文档同步；ChangeSet 信封定稿 | 文档一致；无代码改动 | 已完成（本次） |
| **P1** | 只读驾驶舱 + 变更评审 | `modu-cockpit` 包；总览/评审/页面/规则/权限/发布只读页；提案端点；spec/menu/datasource 备份补齐 | 驾驶舱零直写；混合 ChangeSet 可提交/批准/退回；应用仍走 MCP/CLI | 3–4 周 |
| **P2** | 权限矩阵 + 账号统一 | IAM 矩阵只读视图；候选 `iam.json` 提案；`modu admin iam set` 集成；系统骨架账号迁移；用户/角色页下线 | 矩阵无第二存储；账号只留一套；迁移可回退 | 2–3 周 |
| **P3** | 可选增强 | 发布版本/环境/备注；PageSpec 草稿编辑；模型→标准页生成器；规则自然语言句子层；用例级覆盖率 | 每项单独评审，不打包承诺 | 2 周+ |

**排序理由**：P1 先解决「人能审」，P2 再解决「授权只有一个真相」；P2 依赖 P1 的提案端点与评审 UI，
但不依赖 P3 的任何产品语义。账号迁移放在 P2 末，避免与矩阵 UI 同时切换。

> **各阶段实际落点（2026-11-05 核对）**：P1 ✅（`modu-cockpit` 包 + 六面只读 + 提案端点 + 备份补齐）；
> P2 **部分**——矩阵只读视图、候选 `iam.json` 提案、`modu admin iam set` / `iamWrite` 集成已落，
> 账号收敛**工具**已交付（`modu admin iam migrate` + `verify:iam-migrate`）；未做的是
> 「旧用户/角色页下线」与「逐项目实际执行迁移」（旧表按 v2.6 ⑤ 只读保留，判定链已不读它们）；
> P3 除「发布版本/环境/备注」（`modu release` / `modu env`）与「PageSpec 有界草稿编辑」（v2.9/v2.10 B2）
> 外未做，模型→标准页生成器、规则自然语言句子层、用例级覆盖率仍属未承诺项。

---

## 8. 验收与门禁（已落地）

> 四个主题合并进一道门禁：`npm run verify:changeset`（已注册进 `verify:all`；断言条数以脚本输出为准，不在文档里固定数字）。
> 它不起 Fastify、不碰 MBEL wasm——sidecar 是原生 `node:http`，所以本机 Node 22 也能跑出结论。

| 门禁主题 | 断言 | 落在哪 |
|---|---|---|
| 驾驶舱 | 产物不含业务页面（静态判据：入口不 import `App.tsx`/`spec-host`/command 执行器）；提案端点只写 `proposals/` 与 `audit/`；Origin 白名单（拒跨源）；POST 必须 `application/json`；请求体上限；六面齐全；台账端点只读且坏文件/同 id 冲突进 `problems` | `scripts/verify-changeset.ts` §6/§7 |
| 驾驶舱 Pro 入口 | 无令牌/错令牌同响应 401；非回环 Origin 即使令牌正确也 403；提交缺 `confirm` 或值与 id 不符 400；非法 id 不起子进程；同 id 冷却只签一次；入队回 200 且 `queued` 可见；业务拒绝 422 不掩盖；超时 504 提示先核对 | `mesa-pro/test/cockpit-ui.test.mjs`（13 项） |
| 变更集 | 信封校验（id/target 越界/重复 target/beforeHash 格式/状态与 decision 矛盾）；状态机非法迁移被拒并给出允许动作；混合变更预检（beforeHash 不符 → 一项都不写）；备份落在 `.modu/.backup/<kind>/`；回滚保护（应用后被改过 → 拒绝）；**beforeHash=null 新建语义（apply 建、rollback 删）**；审计可按 `changeSetId` 聚合 | 同文件 §1/§2/§3/§5 |
| 新建页面 + 预览（B2） | `+new`/`+draft` 标记不在 pageId 字符集；target 由输入 id 组装；设计器只产出 `kind:"page"`；预览宿主保持写门禁/无命令通道/origin 校验；预览 boot 只发 GET、不水合 iam、无配置回退空 provider | 同文件 §6 |
| IAM 矩阵 | 平台五页在矩阵里且 `orchestratable: false`、不在页面树；矩阵行可产出候选 `iam.json` 提案（勾选 → 提案 → CLI 应用）；快照里的 `iamHash` 与应用器算的一致 | 同文件 §6 + `pages/cockpit/permissions.tsx` |
| 环境晋升 | 按已应用提案粒度；prod 侧 `beforeHash` 不符则跳过并报因；写前备份；**新文件晋升（prod 侧创建、backup null）**；审计带 `env` 与 `changeSetId`；拒绝 prod 作为目标 | 同文件 §8 |
| 账号迁移 | 旧账号映射；冲突清单；IAM 登录；旧表只读；幂等 | `npm run verify:iam-migrate`（条数以脚本输出为准） |
| 端隔离（产物级） | 两个产物互不包含：cockpit 装不出 workbench 的配置/管理面与命令执行器，workbench 装不出驾驶舱的六面与变更评审 | `npm run verify:surfaces`（37 项，第 6/7 段） |

### 8.1 实现落点（2026-11-03）

| 件 | 文件 | 说明 |
|---|---|---|
| ChangeSet v1 信封与状态机 | `packages/core/src/proposal/changeSet.ts` | 纯函数；`CHANGE_TRANSITIONS` 是唯一状态机；`advance()` 不碰磁盘 |
| `--target` 解析 | `packages/core/src/proposal/target.ts` | `prod` 是内置目标；登记了同名环境视为冲突而不是二选一 |
| 六面视图类型 | `packages/core/src/cockpit/types.ts` | 前后端契约：后端少给字段会编译报错，而不是页面显示空表 |
| 六面数据装配 | `modu-server/src/cockpitData.ts` | 只读项目目录；坏文件进 `problems` 不静默丢弃；凭据只报「引用是否存在」 |
| 发布检查六项 | `modu-server/src/cockpitRelease.ts` | 配置校验 / 迁移 / 未审变更 / 规则用例 / 权限覆盖 / 只读保护 |
| 提案落盘 | `modu-server/src/proposalStore.ts` | 不覆盖已有提案（409）；原子写；先落盘后审计 |
| 提案台账（只读） | `modu-server/src/proposalLedger.ts` | gaps + requirements 一份表；叠 `outbox.json` 的排队状态；坏文件与同 id 冲突进 `problems` 不静默跳过 |
| 提案端点（两条） | `modu-server/src/proposalApi.ts` | 纯函数 handler；被拒也落审计；不接受 `body.by` 冒充 |
| sidecar | `modu-server/src/cockpitServer.ts` + `cockpitCli.ts` | 只绑 `127.0.0.1`；`modu cockpit` 起；dev 期由 `vite-plugins/cockpitApi.ts` 同源挂载同一 handler |
| 应用器 / 回滚 | `modu-server/src/changeApply.ts` + `changeCli.ts` | 预检 → 备份 → 顺序写 → 失败回滚；回滚记录落 `.modu/proposals/.applied/` |
| 环境晋升 | `modu-server/src/envPromote.ts` | `modu env promote <env>`；按 ChangeSet 粒度；prod 侧并发保护 |
| 版本记录 | `modu-server/src/releaseCli.ts` | `modu release note`；发布检查有 `fail` 时默认拒绝（`--force` 才能压） |
| 驾驶舱前端 | `modu-cockpit/`（壳）+ `packages/core/src/pages/cockpit/`（七面） | 不装载低码运行时；权限矩阵勾选产出提案 |
| 驾驶舱 Pro 入口 + 鉴权 | `mesa-pro/src/cockpit/ui-server.mjs` + `cli.mjs` | 令牌 + Origin + `confirm` 三层（§3.6）；提交走异步 `spawn` 不阻塞 UI；`actor` 取令牌哈希前 8 位 |

### 8.2 与原计划的三处差异（执行期改判）

| # | 原计划 | 实际 | 理由 |
|---|---|---|---|
| 1 | 提案端点挂在「MCP sidecar」 | 挂在 `modu cockpit` 起的独立 sidecar（也是 `node:http`，同样只绑回环） | MCP 是 stdio 协议，加 HTTP 端点会把「工具通道」和「浏览器通道」搅在一起；两者审的都是同一份 `proposals/` |
| 2 | 六面里的「权限矩阵只读」 | 矩阵可勾选，但**产物是提案**（不是配置） | R3 C1 的要求；勾选落盘仍是 `modu change apply`，驾驶舱不写 `iam.json` |
| 3 | 提案状态机 `approved --cancel--> ?`（未定义） | 取消回到 `draft` | 删除提案等于销毁「有人要改这件事」的证据，与「只追加不删除」冲突 |

---

## 9. 风险与未决项

| 风险/未决 | 影响 | 处理 |
|---|---|---|
| 跨文件应用不是真事务 | 中途失败可能留下部分变更 | ✅ 已落：预检（beforeHash）+ 备份（`.modu/.backup/<kind>/`）+ 失败回滚 + `failed` 状态；UI 明示「不承诺原子」 |
| 旧项目账号迁移冲突 | 同名不同人、角色口径不一致 | 生成冲突清单人工确认；不自动覆盖；旧表只读一版 |
| 驾驶舱范围蔓延回旧 studio | 重新长出全量编辑器 | ✅ 已落机械判据：入口不 import `App.tsx`/`spec-host`/命令执行器（`verify:changeset` §6）+ 两个构建产物互不包含（`verify:surfaces` §7）；编辑只走提案评审 |
| 模型→标准页生成器缺失 | 「一键生成 CRUD」只是通用页 | 不承诺；P3 单独立项，先定生成契约 |
| 规则自然语言句子层缺失 | 实施人员仍要面对结构化规则 | 驾驶舱只读 + 需求描述；句子层 P3 评估 |
| 发布版本/环境/备注缺失 | 发布检查只能看当前态 | ✅ 已解：`modu release note` 写 `.modu/releases.json`（检查未过默认拒绝）；环境与晋升见任务卡 §4.0 |
| 主题字体/排版 token 不足 | 暖纸底/宋体只能接近 | 单独扩展 ThemeSpec，不混进本次 |
| IAM 与系统骨架迁移期间双写 | 两套数据再次漂移 | 迁移窗口只读旧表；禁止双写；一次性切换 |

---

## 10. 文档关系

| 文档 | 角色 |
|---|---|
| [AGENTS.md](../../AGENTS.md) 2.2 / 2.3 | 规范性口径：cockpit 是只读评审面；授权唯一源 IAM；窄例外 5 |
| [iam.md](iam.md) | 权限模型与矩阵视图的权威说明（§3.7 / §6.4） |
| [system-skeleton.md](system-skeleton.md) | 系统骨架降级与账号迁移 |
| [headless-studio.md](headless-studio.md) | 旧 studio 删除的历史记录；本文不推翻其减法结论 |
| [app-integration-boundary.md](app-integration-boundary.md) | MCP/CLI 通道与提案端点边界 |
| [page-editor-v2.md](page-editor-v2.md) | PageSpec 契约；驾驶舱复用其校验与渲染，不新造编排模型 |
| [business-logic.md](business-logic.md) | 规则/状态机/命令；驾驶舱只读与提案，不改内核 |
