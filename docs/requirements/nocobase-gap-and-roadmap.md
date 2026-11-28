# 对标 NocoBase 的能力差距与实现方案（2026-11-16）

> 参照面：NocoBase 文档的六个体系——[插件中心](https://nocode.docs.nocobase.com/cn/plugins)、
> [数据可视化](https://nocode.docs.nocobase.com/cn/data-visualization)、
> [通知管理](https://nocode.docs.nocobase.com/cn/notification-manager)、
> [系统设置](https://nocode.docs.nocobase.com/cn/system-management/system-settings)、
> [模板打印](https://nocode.docs.nocobase.com/cn/template-print)、[使用指南](https://nocode.docs.nocobase.com/cn/guide/)。
>
> 本文只回答两件事：**差距在哪**、**怎么补**。不讨论「谁更好」——两者定位不同：
> NocoBase 是「插件市场 + 商业版分档」的全家桶；modu 是「配置即应用 + 进程外扩展」的主干。

## 1. 一句话结论

**骨架对齐、周边有缺口。** 数据建模、页面、权限、命令、状态机、审计、备份这些「主干」modu 都有且更收敛；
差的是**周边运营能力**（通知、打印、可视化深度、系统设置、插件市场）与**数据源/字段类型的宽度**。
其中一半可以用**配置 + 进程外服务**补齐，不必进内核；真正需要内核的只有「更多图表类型」和「更多字段类型」。

## 2. 已经对齐的（别重复造）

| NocoBase 体系 | modu 对应物 | 状态 |
|---|---|---|
| 数据表 / 字段 / 关系 / 乐观锁 | `models.json`（10 种列类型 + relations + version） | ✅ |
| 数据源管理 | `datasources.json`（postgrest / rest / pglite / jsondir / mock / proxy） | ✅ 数量少但够用（见 §3） |
| 页面搭建 / 区块 | `PageSpec v2` + ~60 个物料（DataTable/Form/EditableTable/Calendar/Steps/Timeline/Chart/Embed/Upload/Export/Import…） | ✅ |
| 权限（角色 / 资源 / 操作 / 字段） | `iam.json` 五档 dataScope + `fieldPolicies`（read/write/hidden） | ✅ |
| 操作前/后事件 | `commands.json` 六插槽 + `integrations.afterCommit` | ✅ 更严格（写通道唯一） |
| 审批/状态流转 | `machines.json` FSM + 流转命令 | ✅ 但无可视化编排（见 §5.5） |
| 审计 | 配置审计（只增不改）+ `integration_call_log` + `modu_app.*` 审计表 | ✅ |
| 备份恢复 | `modu backup / restore`（PGlite dump / DSN） | ✅ 无定时（可挂 schedule） |
| 版本/迁移 | git + `change set` + `env promote` | ✅ 比 UI 快照更适合工程化 |
| Webhook | `POST /api/hooks/<name>` | ✅ |
| 附件上传 | `Upload` 物料 + `.modu/attachments/`（本地） | ⚠️ 无对象存储、无文件管理器 |
| 自动编码 | `logic/numbering.ts`（`persist.kind="sequence"`） | ✅ |
| OIDC 登录 | `MODU_OIDC_ISSUER` | ✅ 仅 OIDC |

## 3. 差距矩阵（按「补它的代价」分档）

### 档 A：配置级就能补（0 行内核）

| 差距 | NocoBase 做法 | modu 方案 |
|---|---|---|
| **通知管理**（渠道 + 日志 + 站内信） | 通知插件：渠道配置、发送日志、站内信/SMTP | 见 §5.2：`models` 建三张表 + `commands` 下发 + `integrations` 发外部 + 页面看信 |
| **模板打印**（Word/Excel/PPT → PDF） | 模板打印插件（依赖 LibreOffice） | 见 §5.4：`integrations` 调外部渲染服务；modu 只负责取数与回写文件 |
| **系统设置**（标题/LOGO/语言） | 系统设置页 | `theme.json` + `project.json.title` 已有；补 `theme.brand.logo` 与语言开关 |
| **定时备份** | 备份管理器（定时） | `schedules.json` 加一条 `modu backup` 包装的命令（或 cron 调 CLI） |
| **导入/导出** | 导入导出记录插件（Excel） | `ExportButton` / `ImportButton` 已有；补「按当前筛选导出」与模板导入 |
| **字段掩码** | 掩码组件 | `fieldPolicies: hidden` 已有；缺「部分掩码」（如手机号中间四位），逻辑层可做 |

### 档 B：进程外可补（写服务，不改内核）

| 差距 | NocoBase 做法 | modu 方案 |
|---|---|---|
| **更多数据源类型**（MySQL/Oracle/SQLServer/ClickHouse/Doris/FDW/SQL 表） | 每种一个数据源插件 | **暂缓（仅记录）**。需要时用 `rest` 适配器桥接（见 [external-adapter-contract.md](external-adapter-contract.md)）；不追 kind 数量 |
| **复杂可视化/地图/甘特/看板** | 图表插件 + 地图/甘特/看板块 | **改为内建物料（T3）**，不用 iframe、不加新依赖：看板 = antd `Card` + 原生 HTML5 拖拽；甘特 = antd + CSS Grid；地图 = 既有 `echarts` 的 `geo/map` + 内置 GeoJSON（离线可跑）。详见 §5.1 |
| **对象存储（S3/OSS/COS）** | 文件管理器插件 | **未接入，方案已定**：见 [attachment-storage.md](attachment-storage.md)。S3 协议 + Silo 为默认部署镜像，`MODU_ATTACH_DRIVER=local\|s3`（默认 local 保持零依赖） |
| **打印/邮件/短信渠道** | 通知/打印插件 | 统一走 `integrations`（HTTP）+ 渠道服务 |

### 档 C：需要内核（T3）

| 差距 | 说明 | 代价 |
|---|---|---|
| **图表类型** | `Chart` 物料只有 5 种（line/bar/pie/gauge/sparkline），NocoBase 有十几种 + 地图/甘特/看板 | 小：扩 `chart.ts` 的 enum + 映射（ECharts 已在依赖里） |
| **字段类型** | modu 10 种；NocoBase 有公式/自动编码/掩码/加密/签名/附件/行政区划/Markdown/多对多数组 | 中：公式字段要「存储还是派生」先定口径；加密/签名要密钥与组件 |
| **2FA / LDAP / SAML / CAS / 短信** | 认证插件族 | **暂缓（仅记录）**：OIDC 已有；SAML/CAS 可先走反向代理，2FA 要动登录流程，等客户明确要求 |

### 档 D：明确不追

| 能力 | 为什么不追 |
|---|---|
| **插件中心（运行时安装/启用/禁用）** | 与「内核稳定 + 闭源」冲突：运行时装代码 = 任意代码 + 版本矩阵失控。替代：T1 进程内脚本、T2 进程外服务（见 [project-extension-contract.md](project-extension-contract.md)） |
| **AI 员工 / 知识库** | 属于「AI 应用」不是「低代码平台」；modu 的 AI 入口是 MCP（`modu mcp`），让外部 agent 来写 spec |
| **集群 / 多节点** | **形态不同**：modu 是单进程 + 数据目录单活锁，多实例靠 `MODU_APPS` 起多应用；分布式锁/队列不是当前形态要解决的问题 |
| **多空间 / 多工作区** | **形态不同**：modu 的隔离单位是「项目 = 目录」，多空间是逻辑分租，直接多应用更干净 |
| **可视化工作流编排（BPM）** | **不自研**：已有 workflow studio 做流程编排，modu 按 [workflow-binding.md](workflow-binding.md) 集成（数据与页面在 modu，流程引擎在它那边） |
| **商业版分档** | 产品策略不同，与本仓无关 |

## 4. 差距的本质（一句话）

NocoBase 的强项是**周边插件的宽度**（每个能力一个插件，市场可逛）；
modu 的强项是**主干约束的深度**（写通道唯一、命令事务、权限五档、配置可 diff）。
所以 modu 不该去追「插件数量」，而该让**周边能力用配置和进程外服务长出来**——这正是档 A / 档 B 的设计。

## 5. 五个专题的实现方案

### 5.1 数据可视化

- 现状：`Chart` 物料 5 种（line/bar/pie/gauge/sparkline）；`DataStat` / `TrendStat` 数字卡；`Embed` 可嵌外部图表。
- 差距：缺散点/雷达/漏斗/热力/地图/甘特/看板；缺「图表筛选器联动」（NocoBase 的 Filter 区块合并查询）。
- 方案（两期）：
  1. **不等待内核**：`FilterBar` 已能驱动 `DataTable` 的资源查询；把同一个筛选块的查询条件传给 `Chart` 的 `query`（若 Chart 已支持 `filter` 参数则只需文档化）。看板/甘特/地图走下面的内建物料（M7），不是 Embed。
  2. **内核小改（T3，~1 周）**：`chart.ts` 的 `type` enum 扩到 10+，映射到 ECharts option；加 `filterBinding` 让图表吃页面筛选器。
- 验收：同一份 `snapshot` 数据，页面筛选器切换后折线图与表格同步变化。

**看板 / 甘特 / 地图：内建，不用 iframe，不加新库**

> 原则修正：**复杂 UI 优先内建物料**；`Embed` 只留给「第三方专业工具」（BI 平台、CAD、地图瓦片服务），
> 不作为「我做不了就嵌一下」的兜底。

| 物料 | 实现 | 依赖 | 关键设计 |
|---|---|---|---|
| `Kanban` 看板 | antd `Card` + 原生 HTML5 拖拽（`draggable` / `dragover` / `drop`）+ 乐观更新 | **0 新依赖** | 列 = 某个枚举/字典字段的分组；拖拽落库走 `commands.update`（不是页面直写）；列宽/泳道可选 |
| `Gantt` 甘特 | antd + CSS Grid 自绘（日/周/月三档刻度） | **0 新依赖** | 行 = 任务，条 = 起止日期；拖拽改期同样走命令；依赖箭头 v1 不做（等真需求） |
| `MapChart` 地图 | 复用既有 `echarts` 的 `geo` / `map` 系列 + 内置 GeoJSON（中国省/市） | **0 新依赖** | 离线可用，不依赖高德/Google key；只做区域分布/热力/散点，不做街道级瓦片（那才需要地图服务） |

三者的共同纪律：**渲染物料只管画与交互，落库一律走命令**（同 §5.1 的「页面 `$expr` 只是展示」）。
`echarts` 注册只需在 `chart.tsx` 里多注册 `ScatterChart` / `MapChart` / `GeoComponent` 与 `registerMap`，
仍然是一个文件。

### 5.2 通知管理（纯配置，不碰内核）

- 现状：无通知中心、无 SMTP。Webhook（`/api/hooks/<name>`）与 `integrations` 可对外发请求。
- 方案：**用 modu 自己的 DSL 把通知做成一个业务域**（这就是「配置即应用」的最好证明）：
  - 表（`models.json`）：`notification`（id/recipient_id/channel/title/body/status/sent_at/read_at/ref_resource/ref_id）、`notification_channel`（id/kind/smtp_host/... 凭据只存引用名）；
  - 写用例（`commands.json`）：`notify.send`（校验 → 去重 → 落 notification(pending) → `integrations` 发 HTTP/SMTP 网关 → 回写 status/failed_reason）；
  - 触发：`rules.json` 判条件 + `schedules.json` 扫 pending 重试 + `afterCommit` 在业务命令后置发；
  - 页面：`DataList`（我的消息）+ `Badge` 未读数 + `DataTable`（渠道与日志）。
- 代价：**0 行内核**，约 2–3 天（含页面）；唯一外部依赖是「发邮件/发短信的网关」（`integrations` 指向它）。
- 验收：造一条测试通知 → 落表 pending → 网关收到 → status=sent；网关失败 → failed_reason 落库且定时重试。

### 5.3 系统设置

- 现状：`project.json.title`、`theme.json`（brand tokens）、`system.json`（系统管理差异）。
- 差距：缺「系统名称/LOGO 上传/语言切换」的**统一入口**；文档站是多语言，但**应用 UI 文案是中文硬编码**。
- 方案：
  - 名称/LOGO：`theme.brand` 已支持 name，补 logo（URL 或上传到 `.modu/attachments/`）→ 页面在 `#/system` 下加「外观」分区（`system.json` 声明新页）。
  - 语言：**先做「外壳语言」**（登录页/菜单/系统管理文案），需要 i18n 词典 → 内核小改（T3）；**不做**业务页面字段级多语言（那是数据模型问题）。
- 验收：改标题与 LOGO 后刷新即生效；语言切换只影响外壳文案，不谎称业务数据也翻译了。

### 5.4 模板打印

- 现状：`ExportButton` 导数据；无模板渲染。
- 方案（进程外，与 NocoBase 同构但不内置 LibreOffice）：
  - 客户/实施侧跑一个打印服务（`docxtemplater` + `libreoffice --headless` 或 `gotenberg`），暴露 `POST /render`；
  - modu 侧：`commands.json` 的 `print.render`（取数 → 组装 payload → `integrations` 调渲染 → 回写文件到附件 → 返回下载 URL）；
  - 页面：`Buttons` 加「打印」，`Embed` 预览 PDF；
  - 模板管理：放外部服务或 `.modu/templates/*.docx`（附件目录太重，建议外部）。
- 为什么不内置：docx 渲染要 LibreOffice/字体/版式，塞进单文件二进制会让「零依赖起站」破产。
- 验收：一张报价单 → 点打印 → 服务端渲染 → 浏览器下载 PDF，数据与页面一致。

### 5.5 插件系统 / 工作流

- 插件系统：**不做运行时安装**。三层替代已定（T1 进程内脚本 / T2 进程外服务 / T3 平台）。
  补一件：`.modu/extensions/<scope>/*.json` 目录清单声明「本项目启用了哪些脚本」（名字 + api + 说明；`generic` / `business` 分目录），
  让 `modu check` 能校验 `{plugin}` 引用与启用清单一致（与 §C3 同源）。
- 工作流：不追 NocoBase 的节点编排器。modu 的等价物是 **命令管道 + 状态机 + 调度 + hooks**：
  - 「操作后/前事件」→ `commands` 插槽 + `afterCommit`；
  - 「并行/循环/子流程」→ 多条命令 + `schedules`（当前没有 DAG 依赖，见 pending-schedule-dependency 提案）；
  - 「人工节点」→ `machines.json` 的等待态 + 页面按钮；
  - 「审批」→ 状态机 + 权限 + 通知（§5.2）。
  - 若客户要**可视化流程设计器**，这是另一个产品（BPM 引擎），建议外挂引擎 + modu 做数据与页面（workflow-binding 已有先例）。

## 6. 从插件系统落地：能力 → 扩展层 → 交付物

对标 NocoBase 时不新开「第四种扩展方式」：每个能力先落到 [project-extension-contract.md](project-extension-contract.md)
的三层里，落不进去的才考虑动内核。**先配置 → 再 T2 进程外 → 再 T1 项目脚本 → 最后 T3 内核。**

| 能力 | 落层 | 为什么是这一层 | 交付物 |
|---|---|---|---|
| 通知管理（渠道/日志/站内信） | **纯配置 + feature module** | 表+命令+页面就能表达，正好是「配置即应用」的自证；但要**出生即 feature**（可整包关掉） | `models` 3 表 · `commands.notify.send` · `schedules` 重试 · `DataList` 页面 · `defineFeature("notify")` |
| 模板打印 | **T2 + feature module** | 渲染在进程外，但「模板/按钮/菜单/权限」是平台能力，需要可整包开关 | 渲染服务契约 · `commands.print.render` · `defineFeature("print")` · 按钮 + 预览 |
| 对象存储（Silo） | **T2（部署形态）+ 内核 1 处驱动** | 协议是 S3（进程外服务），但附件读写是内核既有端点，需要 `local\|s3` 两档驱动 | [attachment-storage.md](attachment-storage.md)：驱动 + compose + migrate |
| 更多图表类型 | **T3 内核** | 表达式/渲染都在壳里，进程外做不到「同一页面内联图表」 | `chart.ts` enum 扩 + ECharts 映射（已在依赖里） |
| 字段类型（公式/附件/掩码） | **T3 内核** | 列类型是库表与迁移的事 | `models/types.ts` 扩类型 + 迁移 + 页面控件 |
| 看板/甘特/地图 | **T3（内建物料）** | 用户明确不占用外部嵌入页；三者都能用 antd / echarts 家族实现，**零新依赖** | `Kanban` / `Gantt` / `MapChart` 三个物料 + 契约 |
| 更多数据源 | **T2**（暂缓） | `rest` 适配器已能桥接；直连 kind 等到有客户明确要求 | 适配器样例（暂缓） |
| 项目内特殊步骤 | **T1** | 命令插槽的 SlotHandler 就是为此设计 | `pluginLoader.ts` + `check` 硬校验 |
| 可视化 BPM 编排 | **集成** | 已有 workflow studio，不自研 | workflow-binding 落地 |
| 插件市场 / 多空间 / 集群 / 2FA 全家桶 | **不做** | 与「单进程 + 项目=目录 + 内核稳定」冲突 | — |

> 表中出现 `feature module` 的能力，其「可拔插」不由 T1/T2/T3 决定，而由 build/start/project 三级开关决定——
> 契约见 [platform-feature-modules.md](platform-feature-modules.md)。

**一句话**：插件系统不是「再做一个 NocoBase 插件中心」，而是**把每个对标能力按代价放到正确的层**，
让内核只在「图表类型 / 字段类型」两处变。这也解释了为什么 Silo 是「部署形态 + 一处驱动」而不是一个插件。

## 7. 排期

### 7.1 里程碑

| # | 里程碑 | 内容 | 落层 | 估时 | 依赖 |
|---|---|---|---|---|---|
| **M0** | 插件系统通电 | `pluginLoader.ts`（扫 `.modu/scripts`、`surface:"server"`、fail-closed）· `modu check` 的 `PLUGIN_REF_MISSING` · `.modu/extensions/<scope>/*.json` 启用清单（目录化） · `check-boundaries` R6/R7（契约禁第三方、库只许在物料白名单） | T1 + 门禁 | 1 周 | — |
| **M1** | 对象存储（Silo） | `AttachmentStore` 两驱动 + `s3Store`（手写 SigV4）· `MODU_ATTACH_DRIVER` · `/health` 状态 · compose 加 silo 服务 + 建桶 · `modu attachments migrate`（📋 规划中） | T2 + 驱动 | 1.5 周 | — |
| **M2** | 通知管理 | 三表（notification/channel/pref）· `notify.send`（去重/重试）· `schedules` 扫 pending · 我的消息页 + 未读角标 · 渠道日志页 | 纯配置 | 1.5 周 | M0 的 `schedules` 体验（可并行） |
| **M3** | 模板打印 | 渲染服务契约（`POST /render`）· `print.render` 命令 · 附件回写 · 打印按钮 + Embed 预览 · 样例模板 | T2 | 1 周 | M1（附件落对象存储） |
| **M4** | 可视化增强 | 第一阶段：筛选器 → 图表 `filter` 串联（文档化 + 样例）；第二阶段：`chart.ts` type 扩到 10+ | 配置 → T3 | 0.5 + 1 周 | M0 |
| **M5** | 物料依赖收口 | kit 收口（antd 直连只剩 kit）· `chartAdapter.ts` · 双 kit 切换演练（不实际换库）· 物料画廊截图回归 | 门禁 + 重构 | 1 周 | M4 |
| **M6** | 系统设置 | 名称/LOGO（`theme.brand` 补 logo）· 外壳语言开关（只做壳文案） | 配置 + T3 小改 | 0.5 周 | — |
| **M7** | 业务物料三件套 | `Kanban`（antd Card + 原生拖拽）· `Gantt`（antd + CSS Grid）· `MapChart`（echarts geo + 内置 GeoJSON）· 三个契约 + 拖拽落库走命令 · 物料画廊截图 | T3（内建，零新依赖） | 1.5–2 周 | M4（chart 的 echarts 注册与适配） |

### 7.2 并行与关键路径

```
平台轨： M0 ──┬─ M4 ──┬─ M5
              │        └─ M7（看板/甘特/地图）
              └─ M6
应用轨： M2（可立即开始）
集成轨： M1 ── M3
```

- **关键路径是 M0**：它决定「插件系统」能不能叫系统；不做 M0，后面所有 T1 都是纸上能力。
- **M2 不依赖任何人**：纯配置，平台侧只要 `models/commands/schedules` 稳定，今天就能开工——建议先做，用来验证「配置即应用」。
- **M3 依赖 M1**：打印产物要落附件，先有对象存储才通。
- **M7 依赖 M4 的 echarts 注册**：M4 把 `chart.tsx` 的注册表与 `chartAdapter` 抽好，M7 才不必碰两次同一个文件。
- 三条轨并行时 **4.5–5 周**（串行 8–8.5 周）；若 M7 只做看板+甘特（地图等 GeoJSON 数据准备），可压到 4 周。

### 7.3 每期退出标准

| 里程碑 | 做完的判据（缺一不可） |
|---|---|
| M0 | 放一个 `surface="server"` 的脚本 → `check` 通过 → 命令插槽跑通；删文件 → `check` 报 `PLUGIN_REF_MISSING`；`check-boundaries` 两条新规则全绿 |
| M1 | Silo 起 → 上传对象在 `mcli ls` 可见 → 下载字节一致 → 删除对象消失；凭据错 fail-closed；`local` 驱动回归全绿 |
| M2 | 造一条通知 → pending → 渠道收到 → sent；渠道失败 → failed_reason + 定时重试；未读数正确 |
| M3 | 一张报价单 → 点打印 → 渲染服务产出 PDF → 落对象存储 → 浏览器下载；数据与页面一致 |
| M4 | 同一份数据，页面筛选器切换时表格与折线同步变化；10 种图表都能配出来 |
| M5 | `grep "from \"antd\"" spec/materials/*.tsx` 只剩 kit；截图 diff 无回归 |
| M6 | 改标题/LOGO 刷新即生效；语言开关只影响壳文案（不谎称业务数据翻译） |
| M7 | 看板拖拽后 `commands.update` 落库（刷新保持）· 甘特改期同样落库 · 地图按省份上色且离线（断网仍渲染）· 三者都不引新依赖（`git diff package.json` 无 UI 库新增） |

### 7.4 明确不排期

集群、多空间、插件市场、BPM 设计器、2FA/SAML/LDAP/CAS 全家桶、更多数据库 kind、AI 员工——
理由见 §3 档 D 与 §5.5。

## 8. 与既有提案的关系

- 进程内扩展（SlotHandler 加载）：[project-extension-contract.md](project-extension-contract.md)
- 进程外对接（REST 适配器 / Embed）：[external-adapter-contract.md](external-adapter-contract.md)
- 本方案里档 A 的所有项都不依赖上面两个提案就能做；档 B 依赖外部服务；档 C 才动内核。

## 9. 前端物料依赖与「整体升级替换」方案

> 问题：企业级/可视化物料都建在开源库上（antd / ECharts / refine）。**这些库以后整体升级或替换，怎么办？**
> 答案：契约层已经库无关，缺的是「实现层收口」。收口后替换只改 2 个文件，不改任何项目 spec。

### 9.1 实际依赖清单

| 库 | 版本 | 用在哪 | 替换成本 |
|---|---|---|---|
| `antd` | ^5.29.3 | 10 个物料文件 + `kit.tsx` | 中（组件面大，但都在物料层） |
| `@ant-design/icons` | — | 3 个物料文件 + kit | 低 |
| `echarts` | ^6.1.0 | `chart.tsx`（**动态 import、不透传 option**） | 低（已隔离） |
| `@refinedev/core` | ^5.0.12 | `data.tsx` / `dataSource.tsx`（`useTable`/`useForm` 等） | **高**：它同时是数据协议 |
| `dayjs` | — | `kit.tsx` 日期格式化 | 低 |
| （M7 新增物料） | — | `Kanban` / `Gantt` 只用 antd + 原生拖拽/CSS Grid；`MapChart` 复用 `echarts` geo + 内置 GeoJSON | **0 新增** |

### 9.2 三层边界现状

| 层 | 现状 | 判断 |
|---|---|---|
| 契约 `spec/contracts/**` | 只 import `zod` 与本地；props 是纯 JSON 词汇 | ✅ 干净——**没有库类型泄漏** |
| 实现 `spec/materials/**` | 26 文件，10 个直连 antd；`chart.tsx` 是唯一正面样本（动态 import、只认自家词表） | ⚠️ 未收口 |
| kit `materials/kit.tsx`（980 行） | 共享组件，但自己也 import antd + dayjs | ⚠️ 是「共享」不是「隔离层」 |

结论：**契约干净、实现未收口**。今天整体换库要改 10 个文件；收口后只改 `kit.tsx` 与一个 chart adapter。

### 9.3 三步走

**P0 护栏（0.5 天，改现有 `scripts/check-boundaries.mjs`，不新建门禁）**

- `R6`：`spec/contracts/**` 只允许 `zod` + 本地 import —— 禁止 antd/echarts/refine 渗入契约
- `R7`：`antd|@ant-design/*|echarts|@refinedev/*|dayjs` 只允许出现在白名单目录：
  `spec/materials/**`、`components/**`、`app/**`
- 为什么先做：**替换窗口会被「有人把 antd 类型塞进契约」悄悄关掉**。这条门禁让契约永远库无关，
  比任何重构都便宜，而且今天就能全绿（契约层本来就干净）。

**P1 收口（约 3–5 天，按物料推进）**

- 物料层的 antd 直连收进 `kit.tsx`（它本来就是干这个的，只是没收完）
- `chart.tsx` 抽出 `chartAdapter.ts`：`{ toOption(props), mount(el, option) }`，把 echarts 锁在一个文件
- 验收：`grep "from \"antd\"" spec/materials/*.tsx` 只剩 `kit.tsx` 一处

**P2 整库切换（发版级动作，1–2 周/库）**

- 用新库写第二套 `kit.next.tsx`，实现同一批 `defineMaterial` 契约（契约不变 → 项目 spec 不变）
- 构建期常量选择：`MODU_MATERIALS_KIT=next`，物料层零改动
- 视觉回归：Playwright 打开**物料画廊**逐物料截图，与旧 kit 对比（现有 playwright 可复用）
- 顺序：icons → echarts → antd；**refine 最后**

### 9.4 refine 是特例：换它不改页面

refine 既是 UI hooks 又是数据协议。对它的策略不是「替换物料」，而是**新增 datasource factory**：
`datasources/factories.ts` 已有 `registerProviderFactory`，新数据层实现同一份 `DataProvider` 契约，
按数据源切换。页面与物料完全不动。

### 9.5 版本升级窗口

- **minor**：随发版走；跑物料画廊截图 diff + `verify:hub` / `verify:authoring`
- **major**（antd 6 / echarts 7 / refine 6）：先在 `kit.next` 上验证，再合并；分两步「先升 kit、再升物料」
- 不做**运行时物料替换**：物料是壳产物的一部分，与「内核稳定」冲突（见 §3 档 D）

### 9.6 这一步的产出

1. `check-boundaries.mjs` 增加 R6/R7（今天可做，全绿）
2. 一张「物料 → 库」影响面表（本文 §9.1 + 各文件直连清单，收口时逐条打勾）
3. 一个新库接入的验收清单（截图 diff + 契约不变 + spec 不改）

