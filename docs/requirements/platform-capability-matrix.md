# 平台能力矩阵与排期（自省）

> 状态：✅ **48/49 条达成（✅48 / 🟡0 / ❌1：MCP 已迁 MESA Pro）**（2026-11-05 追平；2026-11-28 补「工作流引擎内化」一行，见 §0 与 §8）· **本文件是矩阵的唯一人读形态，与 [`platform/capabilities.json`](../../platform/capabilities.json) 必须逐行一致**
> 门禁：`npm run verify:positioning`（主张 ↔ 代码证据）+ `npm run verify:docs`（本文件 ↔ JSON 双源一致）+ `npm run verify:perf`（性能基线）
> 定位依据：[AGENTS.md](../../AGENTS.md)（三层两端）与 [requirements/README.md](README.md) 的分层表。

## 0. 为什么要这张表

应用侧能发现平台不足（trend 的 S5 就是这样暴露的），但那是**被动**的：应用踩到坑，平台才知道。
平台必须能**自省**：把「定位说要有的能力」写成可核对的主张，逐条绑定证据（文件 / 门禁 / MCP 工具），
任何一条主张与证据对不上，CI 就红。门禁覆盖 ≠ 定位覆盖——`verify:all` 曾经还引用着已删除的 `verify:editor`，
就是「门禁很多、没人核对定位」的典型。

> **2026-11-05 升级：证据必须带符号锚点。** 此前 `verify:positioning` 只 `existsSync` 证据文件，
> 于是「DSN 模式用 `for update skip locked` 认领」这类主张可以指向一个**真实存在**的文件，同时全仓
> 找不到那句 SQL——文件存在 ≠ 主张为真。现在 JSON 的 `evidence.files` 支持 `路径#标识符`，
> 门禁会去文件里搜这个标识符（含 `/` 或空格按子串、其余按整词），并且**每条已实现/部分实现的主张
> 至少要有一条带锚点的文件证据**，缺锚点直接算漂移。
> **本表格的证据列只列文件名，锚点以 [`platform/capabilities.json`](../../platform/capabilities.json) 为准**
> （`verify:docs` D1 逐行核的是「主张 / 状态 / 排期」三列；证据列不做双源比对，避免同一实现写两处、
> 只更新一处）。

## 1. 矩阵

| 能力 | 状态 | 证据 | 缺口 | 排期 |
|---|---|---|---|---|
| **L1 平台骨架** | | | | |
| 用户/角色/组织/数据权限 + 权限码判定 | ✅ | `packages/core/src/iam/model.ts`<br>`packages/core/src/iam/projectFile.ts`<br>`verify:iam`<br>`verify:scope` | 无 | done |
| 认证档位 none/password/org + JWT + OIDC 门控 | ✅ | `modu-server/src/jwtAuth.ts`<br>`verify:iam`<br>`verify:runtime` | 无 | done |
| 命令审计（run/actor/来源/耗时/错误） | ✅ | `modu-server/src/store.ts`<br>`modu-server/src/main.ts`<br>`verify:runtime`<br>`verify:observability` | 无（过滤 command/actor/status/source/since/until + limit/offset/total + traceId 串联；导出 `GET /api/logic/audit/export` 支持 csv/jsonl——同一套过滤 + RFC4180 转义 + 防公式注入 + 封顶 5000 行（`x-modu-truncated`）；UI 无独立审计页——headless 走 `GET /api/logic/audit`；归档策略归外部） | P1 |
| 参数表（改阈值不发版） | ✅ | `modu-server/src/runtime.ts`<br>`verify:runtime` | 无 | done |
| 项目自带系统管理骨架（用户/角色/菜单/字典） | ✅ | `verify:system`<br>`verify:system:browser` | 无 | done |
| **L2 逻辑运行时** | | | | |
| 规则/状态机/命令/集成 + 三态 MBEL | ✅ | `packages/core/src/logic/command.ts`<br>`verify:logic` | 无 | done |
| 项目插件与启用清单：机制已迁 Mesa Pro（base 只保留扩展宿主接缝 extensionHost，缺省 none） | ✅ | `modu-server/src/extensionHost.ts`<br>`docs/requirements/edition-split.md`<br>`verify:logic`<br>`verify:check` | 插件加载/签名/权限清单在 Mesa Pro（S11 版次拆分）；base 未声明扩展宿主时 PLUGIN_UNSUPPORTED_IN_EDITION；T1 属进程内可信代码（非沙箱）；清单 permissions ≠ 授权 | done |
| 命令批量求值（读表→逐行→写，同事务） | ✅ | `docs/requirements/batch-steps.md`<br>`verify:logic` | prev 已支持（`batch.prev`：按 matchBy 键各取上一份历史 → `$prev`，单次查询、`shapeKey` 投影与当日行同源）；无 join/分块进度 | done |
| 调度（cron/时区/连续失败停摆/错过窗口补跑/外部告警） | ✅ | `modu-server/src/runtime.ts`<br>`modu-server/src/logicService.ts`<br>`modu-server/src/runLock.ts`<br>`verify:runtime`<br>`verify:instance-lock` | 无（cron 5 段 + IANA 时区 + 连续失败停摆 + `catchUp` 补跑（默认关、上限 60）+ `MODU_ALERT_WEBHOOK` 外部告警；**单机多进程/共享卷单活**：调度文件锁 `MODU_SCHEDULER_LOCK`（原子创建 + 心跳租约 `MODU_LOCK_TTL_MS` + 陈旧接管 + 失锁即停调度；`/health.observability.schedulerLeader` 可见）；**跨主机**多实例仍需外部编排单活或真分布式锁（Redis / PG advisory lock）） | P1 |
| outbox 至少一次投递（退避/死信） | ✅ | `modu-server/src/runtime.ts`<br>`modu-server/src/logicService.ts`<br>`verify:runtime` | 无（消费者按需配 MODU_OUTBOX_WEBHOOK；afterCommit 产生的事件不进 outbox——执行器既有语义；死信推 `outbox.dead_letter` 告警到 `MODU_ALERT_WEBHOOK`，推送失败不影响投递/死信标记，普通失败与 `skipped_no_consumer` 不告警） | P0 |
| 历史重放 dryRun（零持久化） | ✅ | `modu-server/src/main.ts`<br>`verify:runtime` | 无 | done |
| **L3 外部集成** | | | | |
| http/app 集成 + 服务身份 + traceId | ✅ | `modu-server/src/peerApps.ts`<br>`verify:peers`<br>`verify:apps` | 无出站重试策略配置（仅调用级） | done |
| **数据层** | | | | |
| 数据代理（读写网关/字段裁剪/行级/租户） | ✅ | `modu-server/src/dataProxy.ts`<br>`verify:runtime`<br>`verify:provider` | 无 | done |
| 模型 DSL → modu_app 真表迁移 | ✅ | `packages/core/src/models/migrate.ts`<br>`modu-server/src/seedImport.ts`<br>`verify:model`<br>`verify:seeds` | 破坏性变更只提示不执行（需人工 SQL）。种子铺底按外键拓扑序（父先于子）、非刷新表幂等不覆盖人工事实、可刷新表按指纹重灌，只写 `modu_app.*` | done |
| 只读项目发现：模型 / 数据源声明 / 静态 IAM / spec 清单与详情（不做网络 introspection） | ✅ | `modu-server/src/resourceCli.ts`<br>`modu-server/src/specApplyCli.ts`<br>`verify:contract-cli` | 不做网络 introspection；连接器执行/凭据在 MESA Pro；只读发现不写配置 | done |
| 数据源类型（postgrest/rest/mock/proxy/pglite/jsondir） | ✅ | `packages/core/src/datasources/operations.ts`<br>`modu-server/src/dataProxy.ts`<br>`verify:credential`<br>`verify:runtime` | 无（统一超时 `timeoutMs`/`MODU_DS_TIMEOUT_MS`、健康检查 ok/degraded/down/unknown + `GET /api/datasources/health`；连接池属真 PG DSN 侧，PGlite 单进程无池概念。新增 kind 仍要改代码注册——那是铁律 9 刻意的设计） | P1 |
| 关联数据读（embed 二级批量解析，按目标资源各自授权） | ✅ | `modu-server/src/dataProxy.ts`<br>`packages/core/src/datasources/proxyProvider.ts`<br>`packages/core/src/components/ValueCell.tsx`<br>`verify:embed` | 无（消费 models.json 的 relations，不生成 join：主表查完 → 每目标一条 `where id = any(…)` → 服务端拼回。闸门：深度 1、关联目标 ≤4、单批 FK id ≤1000、主表 >2000 行拒答 `EMBED_TOO_MANY_ROWS`（>2000 的 embed 不是慢，是拒答）。**跨表过滤/排序做不到**（按部门名筛主表）是这条路线的固有代价。目标资源对当前 actor 无权限/被数据范围挡住时标 `__permission_denied`/`__scope_denied`/`__fk_missing`，绝不静默补值，也不允许「不过滤」） | P0 |
| 服务端聚合与真实总数（group by/sum 白名单下推 + count 三口径） | ✅ | `modu-server/src/pgliteQuery.ts`<br>`modu-server/src/dataProxy.ts`<br>`packages/core/src/spec/materials/dataSource.tsx`<br>`verify:agg`<br>`verify:datastat:browser` | 无（函数名只从 `AGGREGATES` 白名单常量取：sum/avg/min/max/count，自由文本报 `AGG_FUNC`；嵌套聚合、跨表聚合、having 不做。金额一律字符串往返、不过 JS double（decimal/numeric 口径）。总数口径是查询控制键 `?count=exact / planned / estimated` 三口径，**不是** PostgREST 的 `Prefer` 头——`/api/data` 只转发 query 收不到请求头；转发外部上游时才换成标准 `Prefer: count=`。planned/estimated 走 `pg_class.reltuples`，未 analyze 时总数位回星号（拿不到统计量就不编数字）——**这句只适用于自有库通道**：外部通道把口径换成 `Prefer` 交上游，上游回什么显示什么，实测 5 行的表在 planned/estimated 下回 `0-0/850`（roadmap §9 的 P2-5，已登记未修）） | P0 |
| **编排（headless）** | | | | |
| PageSpec v2 + 物料 + 渲染器 | ✅ | `packages/core/src/spec/catalog.ts`<br>`verify:authoring`<br>`verify:surfaces` | 无 WYSIWYG 编辑器（headless 后接受） | done |
| 表单字段约束（min/max/step/precision/pattern/maxLength/unit/currency/format/requiredIf/visibleIf） | ✅ | `packages/core/src/spec/contracts/data.ts`<br>`packages/core/src/spec/materials/data.tsx`<br>`verify:authoring`<br>`verify:check` | 无（**只做 UX 预检**：服务端命令的 `validate`/`decide` 槽仍是唯一裁判，闸门参数继续由服务端从库重算并覆盖请求体——「前端校验过了所以后端跳过」不成立。联动（`requiredIf`/`visibleIf`）的值环境只有本表单字段，写 `rules` 会被 `validateSpec` 拒绝（业务判断不得进页面，铁律 4）；字段 `strict()` 校验，未知键不静默丢弃。不做表单编排/分步/区块联动/字段级权限渲染——那是外部引擎（铁律 8）；`precision` 是输入口径，列的 `scale` 由服务端裁决） | P0 |
| MCP 编排/管理通道（已迁 MESA Pro） | ❌ | — | base 不再提供 MCP 工具面；MCP 在 mesa-pro（mesa-mcp），base 只保留 contracts + modu CLI | done |
| spec 预览（hub 可打开 URL） | ✅ | `packages/core/src/pages/spec-host/index.tsx`<br>`verify:hub` | 无（base 提供 spec host/hub；MCP `preview_spec` 在 mesa-pro） | P2 |
| AI 生成链路（提取/校验/diff/SSE） | ✅ | `verify:ai` | 无 studio 对话入口（headless 后经 MCP/外部 LLM） | done |
| 工程骨架创建与凭据纪律 | ✅ | `verify:workspace` | 无 GUI 工作区 | done |
| 外壳菜单/面包屑/主题 token | ✅ | `verify:shell`<br>`verify:theme` | 无 | done |
| **多应用与分发** | | | | |
| 多应用隔离/路由/服务身份 | ✅ | `modu-server/src/apps.ts`<br>`verify:apps`<br>`verify:multi-app` | 无 | done |
| 工作流引擎内化（vendored 收编 + 可插拔部署 + 回路门禁） | ✅ | `workflow-server/VENDORED.md`<br>`scripts/verify-workflow.mjs`<br>`verify:workflow` | 无事件面缺口（2026-11-29 J4-3 落地：instance.completed / instance.failed 出进程走 outbox 信封，hook 收敛为主、reconcile 兜底巡检）；M3 融合批次（身份 DI / 回调 localHandler / persistence 并轨）与版次归属按证据另行拍板（L182） | done |
| 前端绑定 serve + CORS + appId 路由 | ✅ | `packages/core/src/server/config.ts`<br>`verify:binding` | 无 | done |
| 应用注册/发现/热加载 | ✅ | `modu-server/src/apps.ts`<br>`modu-server/src/main.ts`<br>`verify:apps`<br>`verify:apps-reload` | 无（重载只重启变化的；坏清单拒绝且不动现有应用；三种触发：`POST /api/apps/reload` / `SIGHUP` / 清单监视；无 GUI 管理页——headless 走 API） | P1 |
| 本地 hub（静态站 + 只读配置） | ✅ | `verify:hub` | 无 | done |
| 发布打包（内联/只读/无 sourcemap） | ✅ | `verify:release` | 无 | done |
| **运维与可观测** | | | | |
| 健康与运行信息（/health） | ✅ | `modu-server/src/main.ts`<br>`modu-server/src/metrics.ts`<br>`verify:server`<br>`verify:ratelimit`<br>`verify:logs`<br>`verify:observability` | 无（schedules/outbox 积压 + metrics：uptime/requests/4xx/5xx/commands/路由分布/lastErrorAt；outbox 积压细分 pending/deadLettered + `skippedNoConsumer` + `oldestPendingAgeSeconds`（年龄，无积压时 null）；`GET /metrics` 输出 Prometheus text v0.0.4（up/uptime/version/requests/errors/commands/schedules/outbox/datasource health，route 用模板路径）——历史曲线与长期存储交给外部采集器） | P1 |
| 结构化日志/轮转 | ✅ | `modu-server/src/logger.ts`<br>`modu-server/src/main.ts`<br>`verify:logs` | 无（json/text 双形态同字段、requestId/traceId 贯穿、authorization/body 脱敏、级别过滤、软轮转；外部 sink（`MODU_LOG_SINK` = `http:<url>` 推送或 `file:<path>` 追加）：有界队列满丢最旧、端点失败不阻塞不抛错、关服前 flush；归档/检索/保留策略仍归采集器） | P1 |
| 备份/恢复 | ✅ | `modu-server/src/backup.ts`<br>`modu-server/src/backupCli.ts`<br>`verify:backup` | 无（`modu backup` / `modu restore`：库级快照 + 清单，默认拒绝覆盖、`--force` 先自动备份；多实例共享同一 PG 时走 DSN 侧备份策略）。**2026-11-03 补**：本命令备的是**数据目录**，不是「有没有 `.backup/` 目录」——trend 事故当时 `.backup/` 里只有 DSL 配置备份，库级快照一份都没有，坏目录最后是靠 `pg_resetwal` + PGlite 逐表导出救回，不在本命令的能力圈内（见 [deployment.md](deployment.md) 的恢复六步） | P1 |
| **安全** | | | | |
| 凭据引用（env/文件，不进配置，运行态库不进版本库） | ✅ | `packages/core/src/datasources/operations.ts`<br>`modu-server/src/secretStore.ts`<br>`verify:credential`<br>`verify:workspace` | 无（凭据后端可插拔：`MODU_SECRET_BACKEND=env`（默认，行为不变）/`file`（`<REF>_FILE` 约定或 `MODU_SECRET_FILE_DIR`）/`http:<baseUrl>`（Vault/KMS 兼容：Bearer token 只从 env 读、值不进错误/日志、TTL 缓存、失败不缓存、结构化错误码）；轮换/撤销仍由外部系统 + TTL 生效；三条链路（逻辑集成 `tokenRef` / 数据源代理 `tokenRef` / 应用间**出站** `tokenRef`）统一走凭据后端，入站 `inbound.tokenRef` 仍 env（同步匹配路径）） | done |
| 登录限流/防爆破 | ✅ | `modu-server/src/loginGuard.ts`<br>`modu-server/src/rateLimitStore.ts`<br>`modu-server/src/main.ts`<br>`verify:ratelimit`<br>`verify:instance-lock` | 无（内存 Map 有界 4096 条（超限按最久未活动淘汰）+ 15 分钟失败窗口衰减 + 30s 限频惰性清理、锁过期即清条目；`MODU_RATELIMIT_STORE=file:<path>` 时文件后端**跨进程累计**（临时文件 rename 原子替换 + 按 mtime 重载；写失败降级内存），缺省仍是内存单进程语义——跨主机共享仍需 Redis 等外部存储） | P0 |
| **工程与自省** | | | | |
| 107 条 verify:* 门禁（78 条进 verify:all，29 条按需重跑；2026-11-28 增 verify:workflow，2026-11-29 增 verify:storage-single / verify:analytics / verify:harness / verify:workflow-native，2026-12-03 把 verify:audit-sink 补进 verify:all，2026-12-04 增 verify:memory-pg，2026-12-05 增 verify:runtime-host，2026-12-19 增 verify:attach-preview / verify:attach-preview-browser / verify:package；插件语义门禁随 S11 迁 mesa-pro CI）+ 纯二进制 npm 分发 | ✅ | `package.json`<br>`verify:logic`<br>`verify:check`<br>`verify:admin`<br>`verify:docker`<br>`verify:npm`<br>`verify:edition-build`（版次冻结转按需） | 门禁覆盖 ≠ 定位覆盖（本矩阵补这一层） | done |
| 平台自省：定位能力矩阵 ↔ 代码/门禁/工具证据 | ✅ | `platform/capabilities.json`<br>`scripts/verify-positioning.mjs`<br>`verify:positioning` | 证据核到**符号层**（`路径#标识符`，文件里搜不到即红；已实现/部分实现主张必须至少有一条锚点证据，2026-11-05 升级）。仍不核：主张描述的**行为是否完整成立**（锚点只证明标识符存在）、断言条数、「有门禁但无主张」（当前剩 8 条，全是 trend 项目级门禁，平台侧已无未认领门禁；只警示不失败）。本表 ↔ JSON 一致性由 `verify:docs` 核对 | P0 |
| 文档-代码一致性检查 | ✅ | `docs/README.md`<br>`scripts/verify-docs.mjs`<br>`verify:docs` | 无（覆盖：矩阵↔JSON 双源一致 / 退役门禁引用 / 相对链接可达 / 索引登记；不核对散文语义） | P0 |
| 能力目录与零代码缺口台账 | ✅ | `platform/catalog.json`<br>`platform/gaps.json`<br>`verify:gaps` | 无（74 条能力类型状态 + 40 条缺口；MCP `list_capabilities` 消费；不判断主张描述的完整行为，行为仍由 `verify:*` 测试守） | P0 |
| 数据包（validate/show/list/plan/apply/upgrade/rollback/disable/enable/remove；lock/审计/merge/依赖/requires/sealed/minPlatform；recipe 配方：kind:recipe + plugins pin/recipes 组合/gates 门禁 + pack recipes 图校验） | ✅ | `packages/core/src/pack/packOps.ts`<br>`scripts/verify-pack.mjs`<br>`verify:pack` | 无（生命周期 + lockfile + 审计；新类型执行代码仍属二进制发版） | done |
| 容量/性能基线（启动、查询、批处理、并发与聚合容量口径） | ✅ | `scripts/verify-perf.mjs`<br>`platform/perf-baseline.json`<br>`verify:perf` | 无（指标/断言**条数以门禁输出为准**，本表不再固定数字以免漂移——现覆盖冷启动/迁移/单命令/批量写/batch 20000 行读取/过滤/审计 traceId 查/分页 + 并发读 1/5/20/50 路 P95/embed 2000 行×4 目标/10 万行 group by+sum/全表 sum+count/count 三口径增量/深翻页/HTTP lane 六项/读写混合，另含不计时断言（错误率、embed 闸门触发点、返回形态、字段裁剪的快照读取次数不随行数增长）。硬阈值 + `max(2.5x, 基线+25ms)` 回归容忍。边界：单机 PGlite；1–5 节无并发，6 节是**进程内**并发（不含 Fastify 与网络）。只回答「同一台机器能扛多大、有没有退化」，不是生产 QPS，也不含真实用户数口径。数字见 [deployment.md](deployment.md) 容量口径） | P2 |
| DSL 测试工件三层 + modu test runner | ✅ | `verify:dsl` | 无 | done |
| TLA+/PBT/语义语料形式化保障 | ✅ | `verify:formal` | 需要 Java（TLC），CI 需显式安装 | done |
| 一页一目录结构约束 | ✅ | `verify:layout` | 无 | done |
| 可编程边界（路由/中间件/脚本注册唯一性） | ✅ | `verify:programmability` | 无 | done |
| **部署** | | | | |
| 原生镜像 parity（TS ↔ Rust） | ✅ | `verify:native` | 无 | done |
| 三平台单文件二进制 | ✅ | `verify:binary` | 跨平台产物需在对应平台构建（本机仅 darwin） | done |
| **变更治理与评审** | | | | |
| 驾驶舱评审与 ChangeSet 治理（提案 → 批准/退回 → 应用 → 回滚 → 环境晋升） | ✅ | `packages/core/src/pages/cockpit/frame.tsx`<br>`modu-server/src/cockpitServer.ts`<br>`modu-server/src/changeApply.ts`<br>`verify:changeset`<br>`verify:env` | 矩阵编辑链路（`permissionGrants` → 候选 iam 拼装）无门禁直接断言；sidecar 不设账号，远程 cockpit 需另立项 | done |

## 2. 排期（截至 2026-11-01 的实际状态）

| 阶段 | 内容 | 状态 |
|---|---|---|
| **P0** | ① `OutboxWorker` 挂载（投递/退避/死信 + 死信告警 `outbox.dead_letter`）② 调度 cron + 时区 + 连续失败停摆 ③ `/health` 暴露 schedules/outbox 积压（含 skippedNoConsumer/oldestPendingAgeSeconds）④ 登录限流（内存有界 + 失败窗口衰减）⑤ `verify:positioning` + 修复 `verify:all` | ✅ 完成 |
| **P1** | 审计查询（过滤/分页/traceId）· 备份恢复（`modu backup`/`modu restore`）· 文档一致性（`verify:docs`）· 性能基线（`verify:perf`）· 应用热加载（`verify:apps-reload`）· 结构化日志与 metrics（`verify:logs`）· 数据源超时与健康检查 · 调度补跑与外部告警 | ✅ 完成 |
| **P2** | 预览（MCP `preview_spec`） | ✅ 完成 |
| **P0（2026-11-02 三期）** | ① 关系读 embed（服务端二级批量解析 + 两条越权断言先红后绿）② 服务端聚合 + 真实总数 + `decimal` 字符串往返 + 删客户端求和 ③ 表单字段约束（UX 预检，服务端仍裁决）④ 容量口径实测与文档收口 | ✅ 完成（新增 3 条主张，边界见 §8） |

**结论：矩阵 47 条主张全部转 ✅（🟡0 / ❌0）。** 这不代表「平台完备」——
第 4 节把每条剩余的**真实边界**逐条写清楚了，那些是设计取舍与本轮范围之外的东西，
不是「还没做的事」。

## 3. 自省机制（本轮落地）

两道门禁，分工明确——**JSON 是主张的机器可读源，矩阵文档是人读的那份，两者必须一致**：

```
platform/capabilities.json          ← 主张（claim / status / evidence / gap / phase）
        │
scripts/verify-positioning.mjs      ← ① 主张 ↔ 代码证据（JSON 自洽）
        │                              ├─ 正向：已实现/部分实现必须有证据；missing 必须写 gap
        │                              ├─ 反向 A：有 verify:* 门禁却无能力主张 → 列为盲区
        │                              ├─ 反向 B：门禁不在 verify:all 里且无豁免原因 → 判失败
        │                              ├─ 反向 C：某条铁律没有任何「非 missing」主张兜着 → 判失败
        │                              │   （铁律是最高约束；没人兜 = 违反了也没人发现）
        │                              │   （不在 verify:all = 平时不跑；豁免必须写清外部依赖）
        │                              └─ 漂移：证据文件/门禁/MCP 工具不存在 → 退出码 1
        │
docs/requirements/platform-capability-matrix.md   ← 人读的那份（本文件）
        │
scripts/verify-docs.mjs             ← ② 文档 ↔ 代码（跨源一致）
        │                              D1 矩阵表格行 ↔ JSON：claim 集合 / 状态 ✅🟡❌ / 排期 phase
        │                              D2 无退役门禁：`npm run verify:<不存在>` 零容忍；
        │                                 散文提及须存在于 package.json 或在 retired-gates.json 登记
        │                              D3 相对链接可达
        │                              D4 docs/ 下每份文档都登记在索引里
        └─ platform/retired-gates.json ← 退役门禁台账（gate / replacedBy / retiredAt / reason）
```

用法：`npm run verify:positioning`、`npm run verify:docs`（都支持 `--json` 供 CI）；两者均已并入 `verify:all`。

**为什么是两道而不是一道**：`verify:positioning` 只证明「JSON 里说的话有代码撑腰」。
它不看矩阵文档——于是曾经出现过 JSON 已是 ❌2 条、矩阵文档还写着「❌ 5 条」、
`E.positioning` 一边 ✅ 一边 ❌，而门禁全绿。**只核对一侧的一致性检查，本身就会失明。**

### 3.1 三侧合起来才自洽（第二侧补完后发现的第三侧）

补完文档侧之后，同一个问题又往上出现了一次：

| 侧 | 问题 | 谁回答 |
|---|---|---|
| 主张 → 证据 | 「JSON 里说的话有没有代码撑腰」 | `verify:positioning` 正向 |
| 门禁 → 主张 | 「有没有门禁在测却说不清它守哪条定位」 | `verify:positioning` 反向 A |
| **铁律 → 主张** | **「纲领要求的十条铁律，有没有主张/门禁兜着」** | `verify:positioning` 反向 C |

第三侧是最容易漏的：`AGENTS.md §三` 是**仓库最高约束**，但在本轮之前，
40 条主张里**没有一条声明自己对应哪条铁律**。也就是说——某条铁律若被悄悄破掉，
「矩阵全绿」不会有任何反应。**这不是「门禁没被主张覆盖」，而是「纲领没被门禁覆盖」**，
是原始缺口往上退了一层的形态。

现在每条主张用 `rules: [1..10]` 声明它兜着哪几条铁律（18/43 条主张共同覆盖全部 10 条），
且 `verify:positioning` 会：
① 拒绝非法/不存在的铁律编号（拼错编号会让「有人兜着」变成假象）；
② 铁律出现在 AGENTS.md 但无任何主张引用 → 判失败；
③ 只被 `missing` 主张引用 → 同样判失败（missing 正是缺口本身，不能拿来兜底）。
铁律清单**从 AGENTS.md 现读**而非硬编码：新增第 11 条铁律时若不补主张，门禁立刻红。

## 4. 当前状态（按 JSON 实时口径：✅ 48 / 🟡 0 / ❌ 1）

> 本节由 `verify:docs` 的 D1 断言与 `platform/capabilities.json` 对齐；改状态请两边同时改。

本轮之前有 5 条硬缺口（outbox 未挂载 / 无备份恢复 / 无登录限流 / 无性能基线 / 无自省机制）
与 8 条部分实现。现在全部转 ✅。**「全部 ✅」必须配上「边界在哪」才有意义**，
所以下面不是庆祝，是逐条说明**现在到底覆盖到什么程度、什么情况下不管用**。

### 每条能力的真实边界（不是待办，是设计取舍）

| 能力 | 已经覆盖 | 明确不管 |
|---|---|---|
| **L2.outbox** | 至少一次、指数退避、死信、死信 `outbox.dead_letter` 告警（`MODU_ALERT_WEBHOOK`，推送失败不影响投递/死信标记）；`MODU_OUTBOX_WEBHOOK` 或集成 `events` 订阅 | `afterCommit` 产生的事件不进 outbox（执行器既有语义）；无消费者时标 `skipped_no_consumer`（配置事实，不算失败，也不告警） |
| **L2.schedule** | cron 5 段、IANA 时区、连续失败停摆、`catchUp` 补跑（默认关、上限 60）、`MODU_ALERT_WEBHOOK` 外部告警；**单机多进程/共享卷单活**：调度文件锁 `MODU_SCHEDULER_LOCK`（原子创建/心跳租约/陈旧接管/失锁即停），`/health.observability.schedulerLeader` 回答「本实例是否在跑调度」 | **跨主机**多实例：文件锁不防网络分区，需外部编排单活（K8s replicas=1 / leader election）或真分布式锁（Redis / PG advisory lock）——本仓库不引入依赖，接口在 `runLock.ts` |
| **L2.batch** | 读表→逐行 shape/steps/persist 同事务、`reset` 同事务重跑、`@latest`、`batch.prev`（按 matchBy 键各取「严格早于当日」的最近一条 → `$prev`；一次查询读全，`shapeKey` 投影与当日行同源） | 无 join（多表关联）；无分块进度（单事务读完，上限 20000 行）；不跨应用 |
| **L1.audit** | traceId 全链路、8 类过滤、分页 + total、`GET /api/logic/audit`、导出 `GET /api/logic/audit/export`（csv/jsonl + 同一套过滤 + RFC4180 转义 + 防公式注入，封顶 5000 行 + `x-modu-truncated`） | 无独立审计 UI（headless：走 API）；归档策略归外部（导出只是「把当前审计表拿走」，不做长期归档） |
| **O.backup** | `modu backup`/`modu restore` 库级快照 + 清单、默认拒绝覆盖、`--force` 先自动备份、软轮转 | 多实例共享**真 PG** 时应走 DSN 侧备份（`pg_dump`），本命令只覆盖 PGlite dataDir；**坏 dataDir 不自愈**——两份进程重叠写过同一份簇之后的 WAL 损坏要靠 `pg_resetwal` + PGlite 逐表导出（[deployment.md](deployment.md) 的恢复六步），本命令只在恢复完成后负责出快照 |
| **O.logs** | json/text 双形态同字段、requestId/traceId 贯穿、authorization/body 脱敏、级别过滤、软轮转；外部 sink（`MODU_LOG_SINK` = `http:<url>` 推送或 `file:<path>` 追加；有界队列满丢最旧并计数；失败不重试、不阻塞、不抛错；`flushLogSink()` 关服前最多等 `MODU_LOG_SINK_FLUSH_MS`） | 只负责「推出去」：归档/检索/保留策略归采集器；http sink 无重试与磁盘缓冲（进程崩溃时队列内未发条数会丢）；file sink 不做跨进程互斥 |
| **O.health** | schedules/outbox 积压（outbox 细分 pending/deadLettered/skippedNoConsumer/oldestPendingAgeSeconds）+ metrics（uptime/requests/4xx/5xx/commands/路由分布/lastErrorAt）+ `GET /metrics`（Prometheus text v0.0.4：up/uptime/version/requests/errors/commands/schedules/outbox/datasource health，route 用模板路径） | 无历史曲线——`/health` 与 `/metrics` 都只给**当前态**，趋势/长期存储交给外部 Prometheus 等采集器 |
| **D.datasources** | 统一超时、健康检查（ok/degraded/down/unknown）、`GET /api/datasources/health` | 新增 kind 仍要改代码注册（铁律 9 的刻意设计）；连接池属真 PG DSN 侧 |
| **M.registry** | 只重启变化的、坏清单不动手、`POST /api/apps/reload` + SIGHUP + 清单监视 | 无 GUI 管理页（headless 走 API）；重载不做跨应用事务（做不到，也没必要） |
| **H.preview** | MCP `preview_spec`：校验前置（非法不给 URL）→ 起 hub → 返回 `#/pages/<id>` | 无独立可视化编排工作台（headless 后接受）；不做热重载（改完刷新页面） |
| **S.secrets** | 凭据只存引用名、运行态库不进版本库（`.gitignore` + `verify:workspace` 守）；后端可插拔 `MODU_SECRET_BACKEND`：`env`（默认，行为零变化）/`file`（`<REF>_FILE` 或 `MODU_SECRET_FILE_DIR`）/`http:<baseUrl>`（Vault/KMS 兼容 `GET /v1/secret?name=`，Bearer token 只从 env 读、值不进错误/日志、`MODU_SECRET_CACHE_TTL_MS` 缓存、失败不缓存、结构化错误码） | 轮换/撤销生命周期仍归外部系统（进程内缓存 + TTL 生效）；覆盖三条链路（逻辑集成 `tokenRef` / 数据源代理 `tokenRef` / 应用间**出站** `tokenRef`）统一走凭据后端；入站 `inbound.tokenRef` 仍 env（同步匹配路径） |
| **S.ratelimit** | 同 username+IP 连败 5 次锁 60s、成功清零、用户隔离、429 + retryAfterSeconds；内存 Map 有界 4096 条 + 15 分钟失败窗口衰减 + 惰性清理；`MODU_RATELIMIT_STORE=file:<path>` 时文件后端**跨进程累计**（原子替换 + mtime 重载，写失败降级内存），单机多进程/共享卷即生效 | 跨主机共享存储（Redis 等）仍未接；文件后端并发「读-改-写」最后写赢，极端并发下可能少计（方向是宁可少计、不误拒） |
| **E.perf** | 计时指标硬阈值（条数以门禁输出为准，不在此固定数字以免漂移）+ `max(2.5x, 基线+25ms)` 回归容忍，含 batch 20000 行真实读取、并发读 1/5/20/50 路、10 万行 embed/聚合/计数（数字见 [deployment.md](deployment.md) 容量口径） | 单机 PGlite；1–5 节无并发、6 节是**进程内**并发——不含 Fastify 与网络，也不含读写混合、真 PG、多实例、真实用户数。**超出实测范围 = 未验证区域，不是已知不可用** |
| **D.embed** | relations 元数据驱动的二批量解析（深度 1、目标 ≤4、FK 单批 ≤1000、主表 >2000 行拒答）；embed 目标**走自己的**字段权限与数据范围；连接键本身被裁剪时判「无权限」而不是「目标不存在」；`关系(*)` = **该 actor 直接读目标表能看到的列集合**（P1-2 已修，2026-11-03） | 跨表过滤/排序做不到（按部门名筛主表）；不做嵌套 embed；无目标资源权限码时是「标 `__permission_denied`」而不是「悄悄给值」；`rel(*,列)` 混写判 400（不静默丢 `*`） |
| **D.aggregate** | `AGGREGATES` 白名单（sum/avg/min/max/count，按**自有属性**判定）+ `group by` 下推；`?count=` 三口径与 `content-range` 真实总数（路由层已写回头 + CORS `expose-headers` + provider 读头，F2 已合上）；**`DataStat` 指标卡**已删客户端 `reduce` 改下推；hidden 列不参与聚合与分组（P1-1 已修，2026-11-03） | 嵌套聚合、having、跨表聚合不做；`estimated/planned` 依赖 `pg_class.reltuples`，未 analyze 回星号；`exact` 是**独立 count 查询**（10 万行 P50 多付 **4.8ms**，`verify:perf` 台账；早期写的 3.8ms 已作废）；**`DataTable` 没有表尾合计**（物料层从未有过汇总行，见 §8 偏差）；聚合只在本机项目库通道，外部上游**转发前拒 422**（P1-3 已修）；hidden 列被 `where`/`order` 点名同样**在分派前拒 403 并点名列**（两条通道同闸门，外部通道上游零命中；2026-11-03 方案 A） |
| **H.formConstraints** | 11 个可选键进 `validateSpec` 单源（CLI 校验 / CI 门禁 / 运行时渲染同一份 zod）；`strict()` 拒绝未知键；联动条件只读 `$form` | 只到**字段级输入约束**：表单编排/分步/区块联动/字段级权限渲染归外部引擎；前端预检不是裁判，服务端 `validate`/`decide` 仍从库重算闸门参数 |
| **E.docs** | 矩阵↔JSON 双源一致 / 退役门禁 / 相对链接 / 索引登记 | 不核对散文语义（「这句话还对不对」仍需人判断） |
| **E.positioning** | 47 条主张 ↔ 文件/门禁/MCP 工具，漂移即红；**文件证据带符号锚点**（`路径#标识符`，在文件里搜不到即红），且已实现/部分实现的主张必须有至少一条锚点证据（2026-11-05 升级） | 锚点只证明「这个标识符在这份文件里」，不证明「主张描述的行为完整成立」——语义仍要靠门禁断言与 review；证据充分性不由本门禁裁决 |

### 本轮新增的 4 道门禁

| 门禁 | 抓什么 | 为什么必须单独存在 |
|---|---|---|
| `verify:positioning` | 主张 ↔ 代码证据（JSON 自洽） | 门禁覆盖 ≠ 定位覆盖 |
| `verify:docs` | 矩阵文档 ↔ JSON 双源一致 + 退役门禁 + 链接 + 索引 | **只核对一侧的一致性检查本身会失明**（真实发生过：JSON 已是 ❌2、文档还写着 ❌5，门禁全绿） |
| `verify:backup` | 备份只读性 / 恢复真回数据 / 破坏性边界 / 坏文件 | 「以为有备份」比「没有备份」更致命 |
| `verify:perf` | 18 项耗时指标（含并发读、embed、10 万行聚合/计数）+ 8 项不计时断言 + 回归容忍 | 「突然慢了三倍」在没有参照物时只能靠感觉；闸门触发点这类**不是耗时**的检查不能混进毫秒台账 |
| `verify:apps-reload` | 只重启变化的 / 坏清单不动手 / 来源校验 | 「热加载」最容易做成事故放大器 |
| `verify:logs` | requestId 贯穿 / 脱敏 / 双形态同字段 / 软轮转 | 日志的失败模式全是静默的 |

## 5. P0 验收证据（2026-11-01）

P0 收口（outbox 死信告警 / 调度 / `/health` 积压 / 登录限流加固 / 自省门禁）的验收口径**只认仓库真实输出**，
下面是命令与结论；断言明细以脚本输出为准，本文不贴长日志（避免文档与门禁二次漂移）。

```bash
# 仓库根目录执行
npm run verify:runtime      # 255 项通过、0 失败（含 5d 节 integration → slot 与 5c 节 outbox 死信告警）
npm run verify:ratelimit    # 23 项通过、0 失败（含内存有界 / 失败窗口衰减 / 锁过期清理）
npm run verify:server       # 13 项通过、0 失败（源码态 ↔ 产物态行为等价，/health 等价）
npm run verify:positioning  # 40 条能力主张、零漂移（✅40 / 🟡0 / ❌0）——2026-11-01 当日口径；现 43 条见 §8
```

结论：

- **outbox 死信告警**：事件进死信时先落库、再 fire-and-forget POST `outbox.dead_letter` 到 `MODU_ALERT_WEBHOOK`
  （`{kind,source,eventId,eventName,attempts,error,at}`，不带 payload）；推送失败不影响投递与死信标记；
  普通失败与 `skipped_no_consumer` 不告警（避免告警风暴）。
- **登录限流加固**：5 连败锁 60s 的既有语义不变，新增 4096 条内存上界（最久未活动淘汰）、15 分钟失败窗口衰减、
  30s 限频惰性清理、锁过期即清条目；仍是单进程语义（多实例需共享存储）。
- **`/health` 可观测**：`observability.outbox` = `pending` / `deadLettered` / `skippedNoConsumer` /
  `oldestPendingAgeSeconds`（最早待投递事件年龄，无积压时 null），由 `verify:ratelimit` 的 /health 断言覆盖。
- **自省**：本文件与 [`platform/capabilities.json`](../../platform/capabilities.json) 的双源一致由
  `npm run verify:docs` 守护（本轮同样全绿）。

## 6. 本轮新增：可观测导出（2026-11-01）

矩阵 §4 原先写着 L1.audit「无导出/归档策略」、O.health「无历史曲线与 Prometheus 导出」——本轮把其中
**能在仓库内补的那一半**补上了，并把「明确不管的那一半」写清楚：

| 新增 | 形态 | 明确不管 |
|---|---|---|
| `GET /metrics` | Prometheus text exposition v0.0.4（当前态：up/uptime/version/requests/errors/commands/schedules/outbox/datasource health；route 用**模板路径**，label 基数有界且不泄露凭据/URL/绝对路径） | 历史曲线、告警规则、长期存储——交给外部采集器（Prometheus 等） |
| `GET /api/logic/audit/export?format=csv\|jsonl` | 与 `GET /api/logic/audit` **同一套过滤**（traceId/runId/command/actor/status/source/since/until）；CSV 按 RFC4180 转义 + `= + - @` 前缀防公式注入；封顶 5000 行 + `x-modu-truncated` / `x-modu-total` / `x-modu-export-rows` | 归档策略、长期留存——归外部；导出只给「当前审计表」的行 |
| `verify:observability` | 新门禁：纯函数（族名/转义/空 group/数值纪律）+ 临时项目随机 loopback 端口起本机 serve 端到端（/metrics、审计导出 jsonl/csv、未知 format 400、封顶 5000 行 + truncated），零外网，已并入 `verify:all` | — |

边界口径不变：**归档策略**与**历史曲线/长期存储**仍归外部——本仓库只回答「当前态怎么被采集器/对账人拿走」。

## 7. 本轮新增：多实例运行件（2026-11-01）

矩阵 §4 原先写着 L2.schedule「**无分布式调度锁**——多实例需外部编排保证单活」、
S.ratelimit「内存单进程语义——多实例需换共享存储」。这两条在**单机多进程/共享卷**范围内
是可以现在就做对的（平台项目库是进程内 PGlite，跨主机共享库仍需外部 PG，不在本轮范围）：

| 新增 | 形态 | 明确不管 |
|---|---|---|
| `modu-server/src/runLock.ts` | 零依赖文件锁：`open(path,"wx")` 原子创建 + `{token,pid,startedAt,heartbeatAt}` 心跳租约（`MODU_LOCK_TTL_MS`，缺省 30s）+ 陈旧锁 rename 原子接管 + **token 不匹配绝不删锁**（不误删别人的锁） | 跨主机（不防网络分区）；NFS 的 `O_EXCL`/`rename` 语义依赖服务端实现 |
| 调度单活装配 | `MODU_SCHEDULER_LOCK`：缺省 `<项目>/.modu/scheduler.lock`、`off` 显式不加锁、其他值当路径；**只有 leader 才 `scheduler.start()`**，非 leader 仍可读调度清单；失锁 → 立刻停调度；`/health.observability.schedulerLeader` 暴露当前态 | Scheduler 类本身不含锁逻辑（保持纯调度）；跨主机单活仍需外部编排 |
| 登录限流可插拔存储 | `MODU_RATELIMIT_STORE=file:<path>` → `FileRateLimitStore`（`{version:1,entries}` + 临时文件 rename 原子替换 + 按 mtime 重载，写失败降级内存）；缺省内存行为零变化；窗口衰减/4096 上界/惰性清理对两种后端同一套策略 | 跨主机共享存储（Redis 等）；文件后端并发写「最后写赢」，极端并发可能少计 |
| `verify:instance-lock` | 新门禁（84 项）：runLock 单元语义 + `startSchedulerWithLock` 装配层（第二个实例不 start、失锁即停、off 语义、干净释放可接手）+ 子进程跨进程限流累计 + **两个真实 serve 共享同一把锁文件**（各自独立 PGlite，故不双开同一 dataDir）实测 `/health.schedulerLeader` + **数据目录独占锁**（同目录第二个 serve 拒绝启动 / SIGKILL 后 pid 探活接管 / 跨主机拒绝 / DSN 跳过） | 为什么不能「两个 CommandService 指向同一项目目录」：PGlite 同 dataDir 双开会抢锁，故用不同项目目录 + 同一把锁文件模拟共享卷 |
| `modu-server/src/dataLock.ts`（2026-11-04） | 数据目录独占锁：`<dataDir>.lock`（缺省 `<项目>/.modu/.data.lock`）+ `{token,pid,hostname,startedAt}` + **pid 探活**判陈旧（不用 TTL：`kill -9` 后可立即接管）+ 跨主机一律拒绝 + `MODU_DATA_LOCK=off` 可关；同一条判据供 `modu restore` 拒绝「serve 在跑还去 rmSync 数据目录」 | 跨主机判活（pid 只在同机有意义）；pid 被复用时倾向**误拒**而非误放（误放会写坏库） |

## 8. 本轮新增：关系读 / 服务端聚合 / 字段约束 / 容量口径（2026-11-02）

规划出处：[relations-aggregation-forms-roadmap.md](relations-aggregation-forms-roadmap.md)（三期 6 周，方案 A/B/C + 产能第 1 项）。
矩阵新增 **3 条主张**（`D.embed` / `D.aggregate` / `H.formConstraints`），40 → **43 条，全部 ✅**；
新增 **2 道门禁**（`verify:embed`、`verify:agg`），均已并入 `verify:all`。

| 新增 | 形态 | 明确不管 |
|---|---|---|
| 关系读 embed（`D.embed`） | `select=id,name,dept(name)` → 主表查完收集 FK，每关联目标**一条** `where id = any($n)`，服务端拼回。消费 `models.json` 的 `relations`（此前零消费）；目标资源**各自**过字段权限与数据范围 | 不生成 join、不嵌套（深度 1）、跨表过滤/排序做不到；>2000 行主表 embed 直接拒答 |
| 服务端聚合 + 真实总数（`D.aggregate`） | `select=dept(group),amount(sum)` + `group=`，函数名只从 `AGGREGATES` 白名单取（按**自有属性**判，原型键不放行）；`?count=exact\|planned\|estimated` → `content-range` 真总数；**`DataStat` 指标卡**改为下推，删掉它自己的客户端 `reduce`；hidden 列不参与聚合与分组（P1-1 已修） | 嵌套聚合 / having / 跨表聚合；`estimated` 依赖 analyze，缺统计量回星号；**`DataTable` 从来没有表尾合计**（见下方偏差登记）；聚合只在本机项目库通道，外部上游**转发前拒 422**（不是透传给上游猜） |
| `decimal` 类型（`D.models` 侧，非新主张） | 列类型加 `decimal(precision,scale)` → `numeric(p,s)`，值**一律字符串往返**不过 JS double | `number → decimal` 是破坏性变更：非 safe 迁移步骤不自动应用，需人工写 SQL + 事前 `modu backup`（`modu model migrate` 不会执行它） |
| 表单字段约束（`H.formConstraints`） | 11 个可选键（min/max/step/precision/pattern/maxLength/unit/currency/format/requiredIf/visibleIf）全进 `validateSpec` 单源；`DataForm` 生成预检规则，联动条件值环境只有本表单字段 | 不是表单引擎（编排/分步/字段级权限归外部 workflow）；不是裁判（服务端 `validate`/`decide` 仍从库重算闸门参数） |
| 容量口径（`E.perf` 扩容） | 第 6 节 10 万行项目库：并发读 1/5/20/50 路、embed 2000 行×4、group by/sum、`count` 三口径增量、深翻页；数字写进 [deployment.md](deployment.md) 容量口径 | **进程内测**（不含 Fastify/网络）；无读写混合、无真 PG、无多实例、无真实用户数口径 |

### 与规划的偏差（如实登记，不改规划原文的结论）

| 规划写法 | 实际落地 | 为什么 |
|---|---|---|
| §5.1「读路径处理 `Prefer: count=`」 | 入站口径是查询控制键 `?count=`；转发给外部 PostgREST 上游时才换成标准 `Prefer: count=` | hub 的 `/api/data` 路由**只转发 query，收不到请求头**（`modu-server/src/main.ts` 的读代理调用）。写成 `Prefer` 会让文档描述一个当前 transport 层根本传不进来的入口 |
| §5.1「refine 读 `Content-Range` 填 total」 | ✅ **已通**（2026-11-02 收口 F2）：`/api/data` 路由把代理的 `contentRange` 写回响应头（没问总数时**不补**），CORS `expose-headers` 一并加，provider 读头填 `total` | 原登记为计划外缺口 F2（任务卡白名单不含路由层）。合上它同时补了**端到端**断言：真实 `serve` 进程请求一页 → 断言响应头带总数——现有 agg 门禁只在代理层测，测不到路由层，这正是它当初漏掉 F2 的原因 |
| §6.1「8 可选键」 | 11 个 | 规划正文那条表本身就列了 11 项（unit/currency/format 各算一项）；「8」是同一文档内的口径不一致，按契约实读为准 |
| §4.2「另加简写 `?embed=dept:name,owner:name`」 | **未实现**：只认 PostgREST 形态 `select=关系(列…)` | 简写与 `select=` 是同一件事的两个入口，等于两份真相；`select=` 已经能表达全部 embed 语义。要加简写请先说清它能省掉什么 `select=` 做不到的东西 |
| §8 产能第 1 项「5000 行主表 + 4 关联的 embed P95」 | 测出的是 **2000 行**的 P95 + 闸门触发点（2000 通过 / 2001 拒答） | 5000 行 embed 被 D 的闸门判死，那个指标**不存在**；文档写清上限比给一个测不出来的数字有用 |
| §5.3「`DataStat` 与 `DataTable` 表尾合计改为下推」 | **只有 `DataStat`**：`DataTable` 从来就没有表尾合计/汇总行（全仓 `summary`/`footer` 在物料层 0 命中，`git diff` 只有 `dataSource.tsx` 那一处 `reduce` 被删）。结论补记在 [G 卡](../../platform/tasks/G-materials-sum-pushdown.md) §「落地结果」 | 规划把「统计卡」和「表尾合计」当成同一个既有能力写，实际后者不存在。**不做不等于删了**；要表尾合计得先立物料卡（当前没有这张卡，所以它不在任何一期的账上），不能记在本期名下 |
| §5.2「hidden 列不参与聚合」 | ✅ **成立**（2026-11-03 修 P1-1）：聚合与分组的**源列**在生成 SQL 前逐个 `fieldPolicyFor`，命中 hidden 直接 403 并点名这一列，拒绝发生在计数之前 | 修复前的实测：`sum`/`max`/`min`/`count` 与分组值照样回传（`31.1` / `20` / `0.6` / `3` / east `11.1` west `20`）——字段策略只在出口按**精确列名**裁剪，而聚合出口把键改名成 `列_函数`，裁不到。门禁 `verify:agg` §2b ㉞–㊥（修复前 5 条红）。**同一列被 `where`/`order` 探测这条路也已关掉**（2026-11-03，roadmap 方案 A）：客户端点名的过滤键与排序列在分派前逐个 `fieldPolicyFor`，命中 hidden → 403 点名（`HIDDEN_FIELD_FILTER`/`HIDDEN_FIELD_ORDER`），两条通道同闸门、外部通道**转发前**拒。出口裁剪挡不住它的实测：`order=amount:desc` 回 `qty` = 4,2,1,1,1（看不见金额，却拿到按金额排好的全序）。门禁 `verify:agg` §2c ㊩–㊵ + §8 H19b–H19d + `verify:runtime` §4 六条 |
| §4.2「`关系(*)` = 全部列」 | ✅ **成立**（2026-11-03 修 P1-2）：`rel(*)` 回「该 actor 直接读那张表能看到的列集合」，与不写 embed 时同口径；混写 `rel(*,列)` 判 400 而不是静默丢 `*` | 修复前 `*` 在解析端归一成 `columns: undefined`（与「没写列」共用取值），投影只剩主键，出口又把「没显式请求的主键」删掉 → 空对象。门禁 `verify:embed` §2b ㉗–㉞。**没有**改成代理展开模型全列去 `select`：那等于代理替目标宣布哪些列能给 |
| §5.2「聚合是数据读参数」 | 只在**本机项目库通道**成立，且边界现在是**说出口的**：外部上游的聚合形态在**转发前**拒 422 `AGGREGATE_UNSUPPORTED_UPSTREAM`（2026-11-03 修 P1-3，与 `cursor` 同一条纪律），`group` 仍在转发前删除 | 修复前 `select=列(函数)` 原样透传，由上游给出它自己的错误文案；`DataStat` 无条件发这句形态，界面显示「取数失败」（不是显示 0——评审报告这句是错的）。门禁：`verify:runtime` §4 真实 loopback 上游三条 + `verify:agg` §9 H26–H28 + `verify:datastat:browser`（发布物 + 真实 chromium：那两张卡各显示什么）。**已实测**（`scripts/eval-postgrest-upstream.mjs`，PostgREST 14.16）：上游把 `列(函数)` 读成**关系展开**并回 400 PGRST200；它自己的顶层聚合 `列.sum()` 默认关（PGRST123），开开关后回 `[{"sum":131.0}]` 且结果列名与自有库通道不同——见 roadmap §9「P1-3 补录」，含由此登记的 P2-5（外部口径的 planned/estimated 回离谱数字） |
| （修复过程中带出，非规划提出）白名单判定用 `in` | ✅ **已收紧**（2026-11-03，登记为 roadmap §9.7 **P1-4**）：`AGGREGATES`/`OPERATORS` 都改按**自有属性**判定 | `fn in AGGREGATES` 连原型链一起放行，`amount(toString)` 把 `Object.prototype.toString` 拼进 SQL 投影位（`select function toString() { [native code] }("amount") …`），失败形态是 500 语法错而不是 400；不是注入（拼的是固定原生码），但「白名单」名不副实。门禁 `verify:agg` §3 ㊦–㊨ |
