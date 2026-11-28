# P0 状态

更新时间：2026-10-25
范围：`workflow-server` / `workflow-workbench` / `workflow-studio`

## 已完成

### 1. 边界与契约

- `docs/boundary.md`：开源运行期 / 闭源设计期、`admin-lite` 范围、12 条不做清单。
- `contracts/openapi.yaml`：OpenAPI 3.1，覆盖身份、定义/版本/发布、表单、字典、目录、
  实例/任务/时间线/动作、工作台、表达式、Provider、审计、健康检查。
- `contracts/schemas/`：定义、表单、表达式三份 JSON Schema 2020-12；带图/表单/
  表达式的语义校验脚本。
- `contracts:check` 与 `contracts:lint` 均通过。

### 2. 三仓与 CI

- `workflow-server`：Apache-2.0 + DCO，contracts / conformance / api 三个 CI job。
- `workflow-workbench`：Apache-2.0 + DCO，test / build / hygiene。
- `workflow-studio`：proprietary，test / build / validate（本地）/ no-source-map 检查。

### 3. 对拍

- `conformance/`：30 个语义场景（expense 12、leave 9、procurement 9），覆盖通过、
  驳回、撤回、取消、校验、去重、并行会签、字段回写、视图。
- Oracle 运行结果：30 scenarios / 236 checks / 14 deviations / 0 harness errors。
- 已知差异记录在 `conformance/README.md` 与
  `conformance/observations/oracle/deviations.md`：非审批人放行、驳回不终止、
  任意节点转交、完成后撤回、去重、未知字段。
- 对拍适配器只走 `/wf` HTTP，不复制旧代码。

### 4. 后端可运行切片

- NestJS + Fastify，Kysely + PostgreSQL（PGlite 可用于本地验证）。
- 首个 migration 覆盖租户、用户、组织、角色、权限、ACL/字段策略、Provider、
  定义/表单/字典、实例/任务/审批/抄送/事件/评论/附件/定时器、outbox、幂等、
  审计、通知、设置。
- 已实现：`/healthz`、`/readyz`、`/v1/me`、`/v1/me/permissions`、
  定义/表单/字典读取、实例启动（幂等键）、实例列表/详情/表单/任务/时间线/抄送、
  同意/驳回/撤回/取消、任务收件箱、工作台计数、表达式校验/求值。
- 实例启动固定定义版本/表单版本；审批人快照落入任务；行锁 + 事件序列；
  outbox 写入；审计写入；`DB_POOL_MAX=1` 支持 PGlite。
- Verify：

```bash
npm run build
DATABASE_URL=... npm run db:migrate
DATABASE_URL=... npm run db:seed
DATABASE_URL=... PORT=8080 AUTO_MIGRATE=false SEED_DEMO=false npm run api:start
npm run api:smoke
```

`api:smoke` 全绿：start → manager approve → finance approve → completed，
时间线包含 started/approved/completed。

### 5. 工作台 spike

- Vue 3 + Vite + TS，响应式 PC/H5 布局（桌面侧栏、移动底部 Tab）。
- 工作台汇总、待办/我发起/抄送/完成、搜索、实例详情、时间线、表单渲染、
  同意/驳回操作。
- `packages/form-runtime`：JSON Schema + `x-wf` + `uiSchema` 渲染；
  必填/枚举/范围/日期/数组校验；字段权限；安全规则表达式。
- 已接入真实 API 截图：`docs/screenshots/desktop-home.png`、
  `instance-detail.png`、`mobile-home.png`。
- Mock 模式可用于无后端演示。

### 6. 设计器 spike

- Vue Flow 画布、节点面板、连线、选中/删除、撤销/重做、导入/导出。
- 审批/抄送/条件/结束节点；审批人来源、审批方式、同人/无人策略、意见必填、
  驳回目标、操作权限、字段权限。
- 合同校验、稳定序列化（去除 `ui`）、无 source map。
- 截图：`docs/screenshots/designer.png`、`designer-selected.png`。

## P1 新增（2026-10-25 下午）

- 定义/表单草稿 API：创建、派生版本、更新（If-Match）、删除、校验、发布、
  弃用/归档；发布时固定表单版本。
- 目录接口：用户搜索/按 ID 批量、角色、组织单位。
- 表达式接口切换到 MBEL wasm worker（100ms 超时、哨兵归一化、预算错误）。
- 新增动作：转交、加签、减签、撤回审批、催办（限流）、评论。
- 权限种子补齐：definition.write、form.write、directory.read、instance.comment/urge。
- 已手工验证：authoring 全流程、转交、加签/减签、撤回审批、评论、催办 429。
- HTTP REST Provider 适配器（字段映射、缓存、超时、重试、熔断、
  Basic/Bearer/apiKey、可选 orgUnitTree）与 7 个单测；Provider 管理 API、
  运行时切换与组织树已完成。
- 工作台 P0 缺口关闭：字典/人员标签、人员搜索选择器、缓存与失效、原始值提交不变。
- 表单设计器预览：抽屉按当前分组渲染控件，支持文本/数字/日期/下拉/单选/
  多选/人员/附件占位，不提交数据。
- 通知渠道：`/v1/admin/notification-channels` CRUD/测试；支持 Webhook、飞书、
  企业微信、钉钉、Email gateway；按渠道类型生成 payload，经 outbox 异步 POST；
  支持事件筛选与 `{{instance.title}}` 等模板变量。已验证五种 payload 格式。
- 工作台通知中心：`GET /v1/notifications` 聚合待办与未读抄送；工作台铃铛打开
  抽屉，点击跳转实例，抄送项自动标记已读。已验证桌面/移动布局。
- 工作台嵌入：`<workflow-workbench>` Web Component 包裹 iframe，postMessage 下发
  Token/API Base；`?embed=1` 隐藏侧栏与登录门，加载后回传 ready/error；已做桌面
  与 390px 移动端验收。
- 设计器 P1：240×76 飞书式节点卡、连线 “+” 插入、dagre 自动布局并 fitView、
  JSON 预览、校验抽屉、API 设置、保存草稿（已发布则自动升 patch 新建草稿）与发布。
- Provider 管理 API：`/v1/admin/providers` 读写/连通性测试；DirectoryService 按
  user/role/orgUnit 配置切换 local/http/hybrid，支持 failOpen；token 主体始终优先
  本地解析，避免 Provider 故障锁死管理员。
- Outbox worker：500ms–2s 轮询、webhook 投递、退避重试、最多 5 次；管理端
  `/v1/admin/outbox` 查看/手动 drain。已验证 43 条事件全部 sent。
- integration：HTTP/Webhook/Event 三种渠道，经 outbox 异步投递；实例停在集成节点，
  成功后由 worker 续跑；`fail` 终止实例、`skip` 继续、`retry` 按配置重试；生产默认
  禁止私网 endpoint。已验证成功、跳过、失败三种路径。
- 嵌套 parallel：分支记录 `parent_branch_id`；内层 join 完成后恢复父分支继续推进，
  `findJoin` 跳过内层并行块定位外层 join。已验证内外两层 all join。
- parallel/join：`workflow_instance_branches` + `workflow_tasks.branch_id`；fork 为每个
  出线建分支，join all 等待全部、join any 首个到达后取消其余分支任务；驳回/撤回/
  取消会清理分支。已验证 all/any/分支驳回。
- 审批定时器：任务创建/转交/加签/顺序下一人时写入 `workflow_timers`；worker
  支持 remind 重排、escalate 转交与 autoApprove/autoReject（复用现有
  approve/reject 事务路径，以处理人身份执行并写“超时自动…”意见）。已验证
  自动通过/自动驳回。

## 未完成（P1/P4/P5）

| 项 | 计划 |
| --- | --- |
| 定义/表单草稿 API | 已完成 |
| MBEL wasm 适配器、错误归一化、worker 超时 | 已完成（浏览器回退仍待 P4） |
| HTTP Provider、运行时切换、缓存/重试/超时/熔断/组织树 | 已完成 |
| 转交/加签/减签/撤回审批/催办/评论 | 已完成 |
| parallel / join（all/any、分支表、任务隔离） | 已完成 |
| integration 节点（http/webhook/event、onError、outbox 异步续跑） | 已完成 |
| 嵌套 parallel（parent_branch_id 恢复父分支） | 已完成 |
| outbox worker（webhook/退避/重试） | 已完成 |
| 定时器 remind / escalate（按角色/发起人/表单字段） | 已完成 |
| 定时器 autoApprove / autoReject | 已完成 |
| 站内通知中心（待办 + 未读抄送） | 已完成 |
| 运营指标看板 | 已完成 |
| 通知渠道：Webhook / Feishu / WeCom / DingTalk / Email gateway | 已完成 |
| 表单附件上传/下载（本地存储 + 校验和） | 已完成 |
| 附件对象存储（`ATTACHMENT_STORAGE=local` 或 `s3`，Silo/MinIO/S3 兼容；`storage_kind` 迁移回退） | 已完成，Silo 实测上传/下载/列表/删除 |
| 附件管理（按实例列表、删除、`/readyz` 存储探活；PC/H5 附件卡片） | 已完成 |
| 发起页按大类分组流程库（两级 `category` 路径、计数、搜索穿透折叠；PC 分栏卡 / H5 手风琴） | 已完成，两端实测 |
| `GET /v1/definitions?category=` 子树过滤 + 列表批量取版本（消除 N+1） | 已完成，smoke 覆盖 |
| Provider 管理 API / 运行时切换 | 已完成 |
| Docker 独立部署（API + PostgreSQL + Workbench） | 已完成，镜像/容器已实测 |
| `admin-lite`（Provider/通知渠道/运行时队列） | 已完成 |
| 审计查询 API + admin UI | 已完成 |
| 审计归档（N 天前 → 归档表） | 已完成 |
| Web Component / iframe 嵌入、响应式 H5 | 已完成 |
| 独立 H5 / 离线 app shell（manifest + service worker） | 已完成 |
| 表单设计器（首版） | 已完成 |
| 版本 diff | 已完成 |
| 发布检查向导 | 已完成 |
| 模拟运行（路径预演） | 已完成 |
| OIDC/JWKS 验签（issuer/audience/算法白名单） | 已完成 |
| 多租户 RLS（app role + tenant context） | 已完成 |
| OIDC 可配置 tenant/role claim 映射 | 已完成 |

## 已知风险

- MBEL Node 24 适配器已完成；浏览器回退与跨运行时一致性测试在 P4。
- 审批动作与 assignee 解析目前共用事务连接，PGlite 需 `DB_POOL_MAX=1`；
  真实 PostgreSQL 可用默认连接池。
- 工作台已接入字典/人员标签与缓存；时间线摘要仍是服务端英文文本，待 i18n。
- 流程设计器与表单设计器均已接通保存/发布；版本 diff 与路径模拟均已完成。
- RLS 只覆盖 HTTP 请求事务；outbox/timer worker 以 owner 连接跨租户扫描，是设计边界。
- `RLS_ENABLED=true` 需要 `workflow_app` 角色；若迁移用户无 `CREATEROLE`，需先手工建角色再迁移。


## 本轮验证（2026-10-25）

| 检查 | 结果 |
| --- | --- |
| `workflow-server` build | 通过 |
| contracts check / lint / conformance check | 通过（30 场景） |
| provider 单测 | 7/7 |
| MBEL 适配器单测 | 7/7 |
| `api:smoke` | 通过（start → approve → complete） |
| authoring 手工链路 | form 发布 → definition 发布 → 启动 → 审批 → 新版本 → 发布 |
| actions 手工链路 | 转交、加签、减签、撤回审批、评论、催办限流 |
| 工作台 build / test / check | 通过（22/22） |
| 设计器 build / test / validate / check | 通过（42/42，contract 6/6，无 source map） |
| 设计器保存/发布 | 已发布版本保存会新建 patch 草稿，发布为显式动作 |
| Provider 管理/运行时切换 | local↔HTTP 切换、连通性测试、token 主体本地优先 |
| Outbox | 手动 drain 9/9、worker 自动 43/43 sent，重复 smoke 稳定 |
| Timers | remind 重排 + escalate；any 模式升级后仅剩 1 个待办 |
| Timer auto decisions | autoApprove → completed、autoReject → rejected |
| Parallel/join | all 等待两分支、any 首个到达取消其余、分支驳回终止实例 |
| 嵌套 parallel | 外层 fork→主管/内层 fork→财务+人事；三层审批后 completed |
| Integration | HTTP 成功续跑；skip 继续完成；fail 终止为 failed |
| 组织纵深受派人 | initiatorLeader/orgUnitLeader（org_units.leader_id），u3 发起 → 研发部负责人陈强接单 |
| 实例挂起/恢复 | suspend 冻结定时器 + 阻断动作，resume 恢复；再挂起 409 |
| 实例草稿 | PUT/GET/DELETE /v1/instance-drafts；发起带 draftId 自动消费 |
| 运行中版本迁移 | 9.9.9 → 1.0.0 实测 200；同版本 409 SAME_VERSION |
| 批量终止 | 2 ids → 1 ok / 1 failed，逐条结果 |
| 定时/Webhook 触发器 | worker 实际点火创建实例；webhook 公开路由 + HMAC 验签 |
| 集成响应回写 | responseMapping {field, pointer} → instance.data |
| 节点级指标 | /v1/admin/metrics/nodes：pending/overdue/acted/avg/max |
| 实例归档 | 终态实例连同子表原子迁入 *_archive 镜像表 |
| 前向环/并行条件设计期拦截 | FORWARD_CYCLE / CONDITIONAL_PARALLEL_BRANCH 实测 422 |
| 条件失败非静默 | condition-failed 实例事件 + default 边续跑（实测） |
| 僵死租约回收 | 陈旧 processing 行被 drain 自动放回 pending（实测） |
| 迁移 | 全新 PGlite 上 001–013 均成功（含嵌套 parallel、RLS、附件 storage_kind、幂等 completed_at、outbox dead、businessKey 按 definition 部分唯一索引） |
| PGlite 连接稳定性 | 连接超时 + 事务内 Provider 配置读同一执行器，修复挂起 |
| 表单设计器 | 加载 expense-form、加字段、JSON 预览、保存 1.0.1 草稿、发布成功 |
| 表单预览 | 抽屉渲染 7 个字段，控件可交互，不提交数据 |
| 版本 diff | 4 个历史版本；改名节点显示 1 处变化 |
| 模拟运行 | 样例表单 → 开始 → 主管审批，停在审批节点 |
| 连线标签 | 条件边显示 `form.amount > 1000`，默认边显示“默认” |
| 条件校验 | 按表单生成样例（7 字段）→ 表达式有效，类型 boolean |
| 明细列表 | 设计器默认 4 列；运行时 3 行提交后数据完整 |
| 默认布局 | 无坐标/导入时按纵向排列；与自动布局坐标一致 |
| 流程分类库 | 财务类/报销管理 2 个流程；新建差旅报销挂载成功 |
| 移动端明细 | 390px 下 2 行明细渲染为 2 张“报销明细 N”嵌套表单卡片 |
| 发布检查 | 4 项检查全绿；确认发布 `expense-approval@1.0.4` |
| 设计器角色选择 | 真实目录返回 6 个角色，财务审批回填 finance |
| 工作台通知 | 待办/抄送聚合、红点、抽屉、跳转、移动端均正常 |
| Admin lite | 4 个 Provider、通知渠道创建/删除、运行时统计均可操作 |
| 审计 | 50 条；action 过滤、CSV/JSON 导出均正常 |
| 运营指标 | 实例 115、待办 13、定义 46、14 天序列正常；CSV/JSON 导出成功 |
| 备份恢复 | Compose dump/restore 一致；定时备份容器生成 116KB dump |
| 审计归档 | 插入 200 天前事件后归档 1 条，live 表保留 audit.archive |
| 部署 | Compose 一键启动成功；容器 smoke 全通过；同源登录成功 |
| OIDC/JWKS | RS256 验签、issuer/audience、错误签名拒绝、HS256 回归均通过 |
| OIDC claim 映射 | finance 角色 claim 使 audit.read 生效；无 claim 时不生效 |
| 通知渠道 | 5 种 payload 格式正确；task-created/approved/completed 均投递 |
| Provider 熔断 | 阈值 1 触发快速失败，250ms 后恢复成功 |
| API 限流 | `RATE_LIMIT_MAX=5` 时第 6 次请求返回 429，`/healthz` 不受限 |
| 多租户 RLS | `RLS_ENABLED=true` smoke 通过；tenant1=150、tenant2=0 |
| 组织树 | `/v1/directory/org-units/tree` 返回“示例公司→研发/财务/人事” |
| 组织树 UI | 设置页 4 个节点；根部门成员 5 人 |
| 人员部门筛选 | 研发部过滤后仅显示陈强、张三 |
| 附件 | 上传/下载通过；u2 访问非参与实例附件返回 404 |
| 工作台嵌入 | Web Component + iframe，postMessage 下发 Token，ready 后渲染待办 |
| H5 离线壳 | SW 缓存 index/assets，断网 reload 仍渲染登录/壳，API 请求不缓存 |
| 视觉验收 | 工作台 `instance-detail.png`，流程 `designer-layout.png`，表单 `form-designer.png` |


## P3 新增（2026-11-15，全量实现批次）

- **studio 序列化修复（P0）**：单行文本 `widget:"text"`→契约 `input`；`readOnly`→小写 `readonly`；person 字段落契约 `person` 对象（multiple/scope/roles）；单/多选跟随 multiple 语义；严格保留 minLength/maxLength/minimum/maximum/integer/maxItems/layout columns/settings/required 原序——**官方示例 form-expense.json 现可无损往返设计器**（validate 门新增 form lane：Ajv form schema + gate fixture + 官方示例往返 + 无 legacy 键检查），validate 步骤进 studio CI（`CONTRACT_SERVER_REPO` 变量启用）。e2e 新增契约门表单（input/readonly/detailTable/formula 直发真实服务端）。
- **inspector 补齐（P1）**：抄送人多条编辑（修复 recipients[0] 覆盖丢人）、审批人来源 9 种全量（含 initiatorLeader/orgUnitLeader/expression）、超时四动作 UI、集成节点 headers/body/responseMapping UI、claimPool 开关。
- **workbench（P1/P2）**：H5 开发环境一键登录（对齐 PC AuthGate）；PC 实例详情接 suspend/resume/迁移/草稿删除/抄送列表；服务端 `allowedActions` 下发 suspend/resume/migrate（openapi ActionKind 同步）；AdminView 新增触发器面板（启停/删除）与节点耗时指标面板。
- **引擎四特性（P3）**（migration 015_subprocess_claim_pool）：
  1. 表达式受派人 `assignee.source=expression`（MBEL；失败 `ASSIGNEE_EXPRESSION_FAILED`）；
  2. 消息等待节点 `message` + `POST /v1/instances/{id}/messages`（同名匹配 + data 合并；`MESSAGE_NOT_EXPECTED`）；
  3. 子流程节点 `subprocess`（父子实例链、input/outputField、终态传播、深度 8 层护栏）；
  4. 任务认领池 `approvalConfig.claimPool`（candidate_group、claim/unclaim、行动作自动认领、todo 列表/工作台计数按候选组匹配）。
- **conformance 扩容**：30→46 场景 8 套件，新增 capability（挂起/迁移/终止语义）、message、assignee、subprocess、claimpool 五套件；oracle 适配器对 contract-only 套件显式抛 harness error。
- **契约**：openapi 110→113 operations（messages/claim/unclaim）+ ActionKind += suspend/resume/migrate；definition schema 新增 expression 受派人、message/subprocess 节点、claimPool 配置。
- **双轨 client 收敛评估**：`workflow-workbench/docs/client-convergence.md`（110 op vs 64 方法，建议分三阶段收敛）。
- **待办（本批不做）**：决策表、业务日历、代理委托规则、中间定时/SLA、OTel、事件子流程、包容分支、全局消息路由；workbench packages/sdk 空壳收敛（见评估文档）；H5 admin 面/通知中心。


## 复评上调批次（2026-11-15 晚，migration 016_calendar_delegation）

- **业务日历轻量版**：`settings.businessCalendar` 开启后 dueAt 按工作日推进（`addIsoDurationWorkdays` 纯函数 + engine 单测；租户覆盖表 `/v1/admin/calendar` GET/PUT，权限 workflow.calendar.read/write）。
- **businessKey 反查 + 全局消息路由**：`GET /v1/instances?businessKey=` 精确过滤；`POST /v1/messages/{message} {businessKey, data?}` 按 businessKey 定位等待实例（integration-readiness §3.5 闭环）。
- **包容分支**：fork 出边条件求值、仅激活真分支、join(all) 等待激活分支；设计期拦截 `CONDITIONAL_PARALLEL_BRANCH` 改为警告 `INCLUSIVE_NO_GUARANTEED_BRANCH`；运行时零激活 `INCLUSIVE_NO_ACTIVE_BRANCH`。
- **代理委托规则**：`/v1/me/delegations` 自助 CRUD；任务创建时改派（单跳/禁自委托/定义可限定）；PC 设置页委托面板。
- **定时消息节点**：message 节点 `timeoutAfter` 到点 worker 自动投递（payload deliver-message；外部投递即取消节点定时器）；businessCalendar 开启时按工作日。
- 契约：SDK 113→119 ops；conformance 46→50 场景 10 套件；smoke 增 businessKey 反查/全局路由/定时投递断言。
