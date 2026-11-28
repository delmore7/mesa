# 本地 Mock 数据做软件原型：可行性与落地路径

> 状态：✅ **定稿（2026-11-12）**——三条本地数据路径全部已落地，读写同源闭环已兑现（交付段见
> [multi-app-and-real-tables-evaluation.md](multi-app-and-real-tables-evaluation.md) §3.7）。本文档是**选型指南**，
> 不是待办清单；数据源 kind 的完整契约见 [datasources.md](datasources.md)。

## 目标

回答一个问题：**能否不接任何外部数据源，用 modu 快速搭出一个可演示的软件原型？**
并给出按原型类型选数据路径的依据、各自的边界，以及「演示闭环会不会露馅」的判定。

## 现状：三条本地数据路径（全部已落地）

| 路径 | kind | 能力 | 边界 | 证据锚点 |
|---|---|---|---|---|
| 内置 Mock | `mock` | 内存实现、零网络、会话级可增删改（写门禁天然放行） | 表结构**硬编码**（demo.orders / demo.customers / demo.tickets），不可经配置扩展 | `packages/core/src/datasources/mock/tables.ts#MOCK_TABLES`、`packages/core/src/datasources/operations.ts#WRITABLE_DATA_SOURCE_KINDS` |
| 项目自有库 | `pglite` | 领域全链：models.json 声明表 → 校验/diff/迁移 → seeds 灌样例数据；命令可写 | 需起 serve（浏览器侧经代理读写服务端项目库，不再持有浏览器副本） | `packages/core/src/pglite/factory.ts#pgliteFactory`、`modu-server/src/seedImport.ts#applySeeds` |
| 本地 JSON 文件 | `jsondir` | 外部脚本/git 产出 JSON 进项目目录，一个文件 = 一个资源；hub/发布模式经只读白名单端点分发 | **恒只读**（不进写门禁白名单），无翻页/过滤语义 | `packages/core/src/jsondir/adapter.ts`、[datasources.md](datasources.md) §3.5 |

### 读写同源闭环（原型演示可信的前提）

历史上存在「读写分家」缺口：seeds 只下发进浏览器 PGlite，命令写服务端 `modu_app.*`，
两库不同源——「提交表单 → 列表出现新记录」这种最小闭环在原型里会露馅（写进服务端库、页面读浏览器副本看不到）。

该缺口已按 §3.7 裁决兑现为闭环：

1. **seeds 幂等导入服务端**：serve 启动时把 `.modu/seeds/*.json` 铺进服务端项目库——只首次铺底（人工事实不被覆盖）、
   参考表在种子文件里显式声明 `{ "refresh": true, "rows": [...] }` 才按指纹「变则重灌」（默认只首次铺底，绝不按表名删数据）、
   列名白名单校验、按外键拓扑排序（`modu-server/src/seedImport.ts#applySeeds`，`verify:seeds` 守护）；
2. **页面读写走服务端同源通道**：服务端模式下浏览器不再持有项目库，pglite 数据源经数据代理直查/直写
   `modu_app.*`——页面读到的就是命令写进去的行（`packages/core/src/pglite/factory.ts#pgliteFactory`、
   `modu-server/src/dataProxy.ts`）；写侧仍过服务端写网关（铁律 2 v2.11 追认 proxy 可写）；
3. **数据源切换是项目配置**：`.modu/datasources.json` 声明 kind 即生效，内核零改动（铁律 9）。

### P0 原型模板（零开发，照抄即跑）

[examples/leave](../../examples/leave/README.md) 就是现成模板：`.modu/datasources.json` 只有一条 pglite 记录
（自述「本案例不接任何外部数据源」），models.json 声明领域表 + `.modu/seeds/` 灌样例数据，
hub + serve 双进程用 `npm run apps -- add/start` 编排。复制目录、改 models/seeds/pages 即成新原型。

### 交付给非技术干系人（P2）

纯展示型原型可走 `npm run project:build` 出静态产物整目录部署（jsondir 数据拷进发布产物）；
带命令的原型保留 serve——命令管道是唯一写通道，静态化即失去。

## 选型：按原型类型路由（不是单选）

| 原型类型 | 路径 | 理由 |
|---|---|---|
| 纯 UI/物料演示（看交互、验编排） | mock，hub 即开 | 零配置、不起 serve；代价是只有三张固定示例表，**演示不了自定义业务域** |
| 领域原型（自定义表 + 命令/规则/状态机全链） | pglite + models.json + seeds + serve | leave/lab-compliance 的既有形态；从零起页的提速引擎是 MCP 出口的 AI 生成（PageSpec v2 走与手工编排同一道「校验 → diff → 应用」闸门，提案制，`spec_apply` 需显式 `--allow-apply`，见 [ai-authoring.md](ai-authoring.md)） |
| 报表/静态数据看板 | jsondir | 外部脚本吐 JSON 进项目目录，发布产物自带数据，无需 serve |

## 差距与刻意取舍

1. **mock 表不可配置扩展——刻意不修**：新增 mock 表要改内核代码，违背「新增 kind 不改内核」的扩展哲学；
   但 pglite + seeds 已覆盖「自定义领域数据」需求，修 mock 是重复建设。mock 定位=物料层演示。
2. **jsondir 恒只读**：文件由外部工具/git 管理，modu 只消费（铁律 2）；要可写就走 pglite。
3. **AI 生成入口只剩 MCP**：studio 对话页已随 headless 收敛删除，人机对话式起页暂无 UI；
   agent 走 MCP 写 spec 是现行唯一提速通道。
4. **mock 会话级**：内存实现不持久化，刷新即回初始态——物料演示够用，别当领域数据用。

## 验收标准

- mock 路径：不起 serve、零配置，打开 hub 即见示例表与页面编排；
- pglite 路径：照抄 leave 形态，serve 启动日志出现「种子已铺底」，页面读到种子行；
- 写链路演示：提交表单/执行命令后列表立刻可见新记录（读写同源保证，不是两个库对不上）；
- 静态交付：`npm run project:build` 产物部署后看板数据完整（jsondir 经白名单端点分发）。
