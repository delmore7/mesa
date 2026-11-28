# 评估：单进程多应用 + 命令落真实业务表（req-20261101-multi-app）

> 状态：🟡 **有条件接受**（accepted-with-conditions，2026-11-01）
> 评估方：modu 平台侧 · 被评估提案：[multi-app-and-real-tables.md](multi-app-and-real-tables.md)
> 关联：[app-integration-boundary.md](app-integration-boundary.md)（铁律 10）· [server-runtime.md](server-runtime.md) · [business-logic.md](business-logic.md) · [project-model-and-programmability.md](project-model-and-programmability.md)

## 0. 结论（一句话）

**能力方向正确、实现质量达标、门禁实测全绿；接受进入平台，但先记账一次流程违规，并附 2 条准入条件 + 4 条跟进项。**

逐节：**6 项直接接受、2 项有条件接受**（补门禁后转正）；`§5` 四个遗留问题已给出裁决（见 §4）。

---

## 1. 流程裁决（提案 §0 自述的越界）

**事实**：应用侧（trend）直接改了 `modu-server` / `packages/core` / `scripts`，未经 `submit_requirement` 前置，
违反 [铁律 10](../../AGENTS.md)「应用侧只经二进制 + MCP 交互；改平台只能提案」。

**裁决**：

1. **定性**：已发生的流程违规，记录在案（本文件即记录）。**不追溯回滚**——改动是平台级能力、
   已通过门禁、且回滚成本高于收益；但「违规」这一事实不因结果好而抹掉。
2. **不奖励先斩后奏**：本次按「有条件接受」处理，不是「默认接受」。条件未满足前，`§2.2` 与 `§2.6`
   只能算「候选能力」，不得对外宣称已并入平台。
3. **后续硬约束**（新增到 AGENTS.md §八）：
   - 平台侧改动必须能追溯到**提案 id**（`Proposal: req-…`）或平台自提需求；
   - 应用侧再次直接改 modu 仓库 → 该提案冻结 + 改动回滚，不再走「事后补正」通道；
   - 提案状态只追加（`proposed → accepted-with-conditions → accepted / rejected`），不删除。

---

## 2. 逐节裁决（提案 §2）

| 节 | 内容 | 裁决 | 说明 |
|---|---|---|---|
| §2.1 | 两个模块级单例改实例级（`integrationRunner` / `ProjectDatabase`） | ✅ **接受** | 默认回落全局，单应用行为不变；这是多应用的正确装配位（不是复制代码） |
| §2.2 | `CommandSlots.onReject`（拒绝留痕，独立事务） | 🟡 **有条件接受** | 语义正确（回滚后独立事务、失败不翻转主结论、dryRun 跳过）；但**没有任何门禁**（见 §3.4），补 `verify:logic` 后转正 |
| §2.3 | server 多应用注册表（清单解析 + 校验 + 全有或全无启动） | ✅ **接受** | 校验覆盖 id/绝对路径/project.json/目录重复/dataDir 重复；「不半启动」是对的 |
| §2.4 | 路由 `/api/app/<id>/…` + 按应用解析 + apiKey 空 header 修复 | ✅ **接受** | 单应用旧路径兼容；跨应用 `COMMAND_NOT_FOUND`；顺手修的「解析不到 apiKey 就静默发空 header」是真实隐患 |
| §2.5 | 命令写真实业务表（双库分离 + 只写已知列 + 两段提交） | ✅ **接受**（附注释义务） | 解决了「命令 ok、页面不变」的根因；两段提交的非原子性必须写进文档（见 §3.6） |
| §2.6 | 逻辑文件支持信封形态，两都不是则启动失败 | 🟡 **有条件接受** | breaking change 方向正确（静默丢弃更糟），但**缺预检**：`modu check --project` 不校验信封（见 §3.5），补上后转正 |
| §2.7 | 多应用启动器 + 两个 verify | ✅ **接受** | 端口占用即拒绝、密钥只收 `*_FILE`、state 丢失时 `lsof` 兜底回收，纪律与窄例外 4 一致 |
| §2.8 | 边界白名单增 `models/types.ts`、`models/migrate.ts` | ✅ **接受** | 两者零第三方依赖，白名单注释写清了理由；`check:boundaries --strict` 实测 0 违规 |

---

## 3. 评估方独立复核（提案没写、但必须处理的）

### 3.1 凭据隔离只有「结构」，没有「配置」（重要）

`createHttpRunner(env)` 与 `CommandService.env` 已经做到**按应用实例化**，但 `startApps()` 给每个应用传的是
**同一个 `process.env`**（`modu-server/src/apps.ts`）。后果：

- 不会再有「后启动的应用覆盖前一个」的串扰（这一点修好了，✅）；
- 但两个应用读同一个 `tokenRef` 时会拿到**同一个值**，做不到「A 用 A 的 token、B 用 B 的」；
- 提案 §3 硬边界 2 的措辞「按应用 env 解析」目前只兑现了一半。

**建议（P1）**：`apps.json` 每项支持 `envFile`/`env`（值只允许 `*_FILE` 引用），启动器读文件注入；
或按 `MODU_APP_ENV_<APPID>_<KEY>` 前缀覆盖。**不阻塞本次接受**（单应用不受影响），但必须在多应用文档里
写明「当前多应用共用进程 env」。

### 3.2 JWT 密钥共用（安全）

`jwt` 的 secret 取 `MODU_JWT_SECRET`，`startApps` 传同一 env → **所有应用共用一个签名密钥**。
一个应用的 token 在另一个应用能被验签成功；虽然 actor 会到各自 IAM 里解析（多半解析不到而 403），
但「验签通过」本身就已经越过了应用边界。

**建议（P1）**：每应用独立 secret（`MODU_JWT_SECRET_<APPID>`，缺省用 `HMAC(master, appId)` 派生），
并在 `/health` 里只报「是否独立密钥」不报值。

### 3.3 `/api/apps` 与 `/health` 无鉴权且暴露绝对路径（低危但要说清）

两个端点直接返回 `dir`（绝对路径）、命令/调度数量。服务只绑 `127.0.0.1`，本地场景可接受；
但浏览器同源策略挡不住**同机其它进程**，且没有 Origin 校验。

**建议（P2）**：`/api/apps` 去掉 `dir`（只留 id），或加 `X-Modu-Admin` 头（值由启动时打印的临时 token 提供，
与 hub 的 publish token 同一模式）；至少在部署文档写明「本地管理面，不对外」。

### 3.4 `onReject` 没有任何门禁（准入条件，P0）

`verify:logic` 里 **0 条** onReject 断言（全仓 grep 只命中 formal/replay 的注释）。一个进了内核的
命令插槽语义，没有反向断言就等于没有约束。**必须补**（补完 §2.2 转正）：

1. 拒绝时 `onReject` 的 insert 落库，且主业务写入**确实已回滚**（两件事都验，不能只验前者）；
2. `onReject` 里出现 `call` / `expr` / `plugin` → `ON_REJECT_NOT_PERSIST`（校验期拒绝）；
3. `dryRun` 时 `onReject` **零写入**（历史重放不得产生证据行）；
4. `onReject` 自身失败 → 主结论仍是 `DECISION_REJECTED`，只多一条 `ON_REJECT_FAILED` 审计；
5. `$decision.reason` 在 `onReject` 可解析（`bindings.decision` 已在 decide 后写入，实测可用，要固化成断言）。

### 3.5 信封载入的 breaking change 没有预检（准入条件，P0）

`modu check --project` 目前只校验 `project.json`（manifest/auth 档位），**不读** `rules/machines/commands/
integrations`。也就是说：项目能通过 `modu check`，却在 `serve` 启动时因信封非法直接退出——排障成本转移给了运行时。

**必须补**：`modu check --project` 增加「逻辑四键的形态校验」（裸数组或 `{version,<kind>:[]}`，两者都不是 → 报错，
与启动同一判定）；`verify:dsl` 或 `verify:runtime` 加一条「非法信封被 CLI 拒绝」的断言。

### 3.6 两段提交的非原子性必须写进文档（P1）

`commitSplit()` 先业务表、后骨架表。业务成功、骨架失败时：数据已落、台账/审计/outbox 没写，命令报错。
这是 PGlite 无跨库事务的硬限制，不是实现缺陷，但**不能只活在代码注释里**：

- 在 [server-runtime.md](server-runtime.md) 增加「双库提交」小节：顺序、已知窗口、失败表现、如何核对
  （对账 SQL：`modu_app.*` 与 `modu_cmd_entity`/`modu_audit` 的行数差）；
- 上真 PG（`MODU_PG_DSN`）后合并回单事务，作为该能力的验收条件。

### 3.7 `seeds` 未进服务端 + `DataProxy` 不支持 `pglite`（闭环缺口，P1）

现状：命令写服务端 `modu_app.*`，页面读浏览器 PGlite（seeds 只经 hub 下发）。两边数据不同源，
「写成功但界面不变」会以另一种形式回来（服务端有行、页面没有）。

**裁决**：接受为**下一迭代**能力，约束三条：

1. seeds 导入必须**幂等**（表空才铺，与浏览器同一语义），且只写 `modu_app.*`；
2. `DataProxy` 增加 `pglite` **只读**通道（读自己的项目库，不出网；写仍只走命令管道，铁律 2 不变）；
3. 页面切数据源是**项目配置**（`.modu/datasources.json`），不改内核。

**交付（2026-11-12，随在途批次落地，本段为回填）**：三条全部兑现。其中第 2 条超出「只读」裁决——
铁律 2 v2.11 追认 proxy 为可写自有存储通道（写全部过服务端写网关），pglite 数据源走同一代理通道。
证据锚点：

1. seeds 幂等导入服务端：`modu-server/src/seedImport.ts#applySeeds`（logicService 启动时调用；
   只首次铺底 + 可刷新表指纹重灌 + 列白名单校验 + 外键拓扑排序，`verify:seeds` 守护，另见 L29）；
2. DataProxy pglite 通道：`modu-server/src/dataProxy.ts`（kind=pglite 或无 baseUrl 的 proxy
   直查/直写服务端项目库，读侧 casbin + 数据范围、写侧写网关照常生效）；
3. 浏览器不再持有项目库：`packages/core/src/pglite/factory.ts#pgliteFactory`（服务端模式装配代理
   provider，idb:// 通道已删——shop 案例缺口 G10 关闭）。

读写同源闭环的选型意义沉淀于 [local-prototype.md](local-prototype.md)。

### 3.8 启动器用 `node cli.ts` 而不是二进制（说明性）

`scripts/modu-apps.mjs` 固定 `spawn(process.execPath, [modu-server/src/cli.ts, …])`。这符合
铁律 10 的「开发态等价入口」，但**交付态**应当优先用 `modu-<platform>` 二进制。
建议（P2）：支持 `MODU_BIN` 覆盖，缺省才回落到 node 入口。

---

## 4. 对提案 §5 四个遗留问题的裁决

### 4.1 `onReject` 抽象层级 → **选 A（保持命令级）**

理由：① 框架不预设业务 schema 是纲领（铁律 5 的同一逻辑）；② `$decision.reason` 已可引用，
命令里写 3~5 个字段的映射成本远低于「猜错一个 `cost_ledger` 标准形状」的迁移成本；
③ 只有一个真实应用时做 B 属于推测性抽象。

**但要求**：把「`onReject` 可用 `$decision.reason/value`」写进 [business-logic.md](business-logic.md) §3.4，
并在 §3.4 的门禁里固化；**不**新增 `cost_ledger` 之类标准业务表。

### 4.2 跨库无原子性 → **文档明示**（见 §3.6），不因此阻断接受

### 4.3 rules 方言（195 处 `Function … is not defined`）→ **选 B（改写成 MBEL），不是 A**

- **A 不可接受**：`sell_clear` / `is_fresh` / `cn_scope` 是**业务语义**，注册进 MBEL 内核 =
  内核认识业务（违反铁律 5），且每个函数都要进内核版本，等于把趋势动物的规则钉进平台。
- **B 是正确归属**：规则内容属于应用侧（`.modu/rules.json` 随项目走），改写成 MBEL 是应用侧工作；
  平台侧只需保证「未知函数 → 校验错误」（**现在的 195 个错误是正确行为，不是平台 bug**）。
- **可选的 C（未来）**：若出现**第三个**项目重复同样需求，再立「项目级函数注册表」提案——
  纯函数、无 I/O、声明式、进校验链（不能是任意 JS）；那是平台能力，不是本次范围。
- **不阻塞**：在规则改写完成前，trend 的规则不参与运行是**已知且正确**的状态（页面别的部分照常）。

### 4.4 seeds 灌服务端库 → **接受为 P1**（见 §3.7）

---

## 5. 复跑验收（评估日实测）

| 套件 | 提案称 | 评估复跑 | 结论 |
|---|---|---|---|
| `verify:multi-app` | 24 | **24 项通过** | ✅ 真表互不串（`payload` 各归各） |
| `verify:apps` | 30 | **30 项通过** | ✅ 兜底回收后端口释放 |
| `verify:runtime` | 37 | **37 项通过** | ✅ |
| `verify:logic` | 91 | **91 项通过** | ✅（但 onReject 0 条，见 §3.4） |
| `verify:model` | 31 | **31 项通过** | ✅ |
| `verify:hub` | 21 | 本评估未复跑（与本次改动无交集） | — |
| `check:boundaries --strict` | 0 | **0 违规** | ✅ |
| `tsc -p modu-server` | 0 | **0 错误** | ✅ |
| 全仓 `typecheck` | — | **0 错误** | ✅ |

---

## 6. 准入条件与跟进项（谁做、什么算完成）

| 级别 | 项 | 完成标准 |
|---|---|---|
| **P0（准入）** | `onReject` 门禁 | `verify:logic` 新增 5 条断言（§3.4），全绿后 §2.2 转 `accepted` |
| **P0（准入）** | 信封预检 | `modu check --project` 校验逻辑四键形态 + 一条 CLI 断言（§3.5），全绿后 §2.6 转 `accepted` |
| P1 | 双库提交文档 | server-runtime.md 增「双库提交」小节（§3.6） |
| P1 | 多应用 env / JWT 隔离 | `apps.json` 支持 `envFile`；JWT secret 按应用派生（§3.1/§3.2） |
| P1 | seeds → 服务端 + `pglite` 只读代理 | 幂等导入 + `DataProxy` 只读 + 项目切数据源（§3.7） |
| P2 | 管理面收敛 | `/api/apps` 去绝对路径或加 admin token（§3.3） |
| P2 | 启动器二进制 | 支持 `MODU_BIN`（§3.8） |

---

## 7. 回复提案 §7 的四个问题

1. **§2 是否接受？** 6 项直接接受、2 项有条件接受（§2.2、§2.6 需补门禁）；其余按 §3 跟进项处理。
2. **§5.1 选 A 还是 B？** **A**，并补「`$decision.reason` 可用」文档与断言（§4.1）。
3. **§5.3 选 A 还是 B？** **B**；A 违反铁律 5。195 个校验错误是**正确行为**；改写完成前规则不生效是预期状态（§4.3）。
4. **§2.6 的 breaking change 是否接受？** **接受方向，但必须先有 `modu check --project` 预检**；
   没有预检就上线，等于把启动失败留给运行时（§3.5）。
