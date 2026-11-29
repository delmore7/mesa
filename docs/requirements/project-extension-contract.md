# 项目扩展契约（提案 · 2026-11-16）

> 回答一个问题：**安装态（npm 二进制、看不到源码）下，客户能不能扩展 modu？扩展点有哪些？契约是什么？**
>
> **状态（2026-11-28，L160/L179/L180）**：C1–C4 已实现；本轮补齐契约静默缺口（`with→ctx.args`、插件步骤
> 不再接受 `into`、`patch.decision` 同步 `$decision`）、插件按应用隔离、`modu test` 接加载器、
> 目录化启用清单 `.modu/extensions/<scope>/`、MCP `script_write` 与端到端门禁；
> **L179** 清单 `permissions` 声明 + 权限码⊆iam 对账；**L180** 多应用同名插件隔离进 verify:multi-app；
> §C1.1 固化 SlotHandler 可用面。
> **B5-S1/S2（2026-11-29）**：清单增 `trust`（信任档位）/ `capabilities`（能力声明，closed 词表 +
> 源码使用对账）/ `dependencies`（依赖声明，无环 ADP，`resolveExtensionOrder` 单一判定，per-app 隔离）；
> §5「不做插件依赖管理」注记自此收窄为「不做代码/包依赖管理」。
> **B5 退出（2026-11-29）**：三个真实插件跑通（mesa-pro 仓的 plugin-kit：流程节点 / 数据源面派生 / 物料面），
> 宿主 API 冻结（`PLUGIN_API_VERSION` = `PLUGIN_HOST_API_VERSION` = 1；变更走 platform-stability §6.4 弃用窗口）。
> **B5-S3/S4（2026-11-29）**：`hostApi` 双向握手；signed 档签名校验落地（`<清单>.sig` 信封同 pack +
> project.json `trustKeys`）；清单生命周期 CLI `modu extension`（list/enable/disable/install/uninstall/
> sign/verify：单一写者 + 备份 + 审计 + install 后态复核回滚）；弃用窗口与「可预检收紧」三条件进
> platform-stability.md §6.4；门禁 `verify:extension-cli`。
>
> 结论先说：**接口和沙箱已经有了，缺的是「加载」这一环。** 项目脚本目前只能被浏览器侧加载
> （组件），服务端从不加载 `.modu/scripts/*.js`，所以 `{ plugin: … }` 在 `serve` 里必然
> `PLUGIN_NOT_FOUND`；`modu check` 也没在读脚本目录（那条 warning 实际从未触发）。
> 本提案补的就是这两个连接件，并明确**平台级扩展（新 kind / 新物料 / 新算子）不开放**。

## 1. 现状（事实，带位置）

| 能力 | 现状 | 位置 |
|---|---|---|
| 插件函数契约 | `SlotHandler = (ctx) => SlotResult`；`SlotResult = { patch?: {derived,decision,events}, errors? }` | `packages/core/src/logic/types.ts:455-473` |
| 沙箱上下文 | 只有 `input / entity? / params / derived / decision? / call(integrationId,args)`；**无 uow / fetch / emit** | 同上；断言在 `scripts/verify-logic.ts:383` |
| 注册表 | 进程内 `Map<string, SlotHandler>`；同名重复抛错 | `logic/command.ts:52-67` |
| 命令插槽引用 | `{ "plugin": "<name>" }`；未注册 → `PLUGIN_NOT_FOUND` | `logic/command.ts:793-810` |
| 三条项目注册口子 | `registerProjectRoute` / `registerProjectMiddleware` / `registerProjectScript`（命名唯一，重复抛错） | `programmability/registry.ts:24 / 56 / 80` |
| 浏览器侧脚本加载 | `GET /__modu/scripts/<name>.js`（文件名白名单 `^[a-z0-9_-]+\.m?js$`）→ workbench 动态 import | `modu-server/src/hub.ts:380-387` |
| 校验 | 未注册插件是 **warning** `PLUGIN_UNREGISTERED`，且 `options.plugins` **从未被传入**，等于没校验 | `logic/validate.ts:595` |
| 数据源 kind | 静态注册表（一种 kind 一段平台代码），**不是 SPI** | `packages/core/src/datasources/kinds.ts:1-10` |
| 服务端加载项目脚本 | ✅ 已实现（2026-11-16，M0）：`modu-server/src/pluginFiles.ts` + 启动期注册 + fail-closed | `verify:programmability` P6/P7/P8 |
| `modu test` 跑含插件步骤的命令 | ✅ 已接（2026-11-20，L160）：两个 CLI 入口都在跑用例前 `attachProjectPlugins`（与 serve 同一 `loadProjectPlugins`）；加载失败进 `loadErrors`，不破坏 `--json` 契约 | `scripts/dsl-test/project.ts` |

也就是说：**契约已经按「闭源也要能扩展」设计过，落地只差最后一段管子。**

## 2. 契约方案

### C1 项目脚本是唯一扩展载体

`.modu/scripts/<name>.js`（或 `.mjs`），文件名 `^[a-z0-9_-]+$`，**与 hub 现用白名单同一条正则**。
一个文件只能是一个角色，用静态字段声明，宿主读文件头即可判断（不执行代码）：

```js
// ① UI 组件（缺省，兼容现有文件）
export default function TrendBoard({ params }) { /* 返回 ReactElement */ }

// ② 服务端步骤（命令插槽里的 { plugin: name }）
export const surface = "server";
export const pluginApi = 1;            // 可选；缺省 1
export default async function (ctx) {
  // ctx 只有 input/entity/params/derived/decision/args/call，见 §1
  // args = 步骤 with 解析后的显式入参（{"with":{"itemId":"$input.itemId"}} → ctx.args.itemId）
  return { patch: { derived: { total: Number(ctx.args.itemId ?? ctx.input) * 2 } } };
}
```

- **只认 JS**：`.js` / `.mjs`（不转译 TS）。`pluginApi` 是 ABI 版本，升级需要项目改。
- **名字 = 文件名**：`^[a-z0-9_-]+$`，**点号不合法**（`special-metering.js` ✅，`proj-b.special-metering.js` ❌）。
- 插件产出只有 `patch.derived` / `patch.decision` / `patch.events`；**插件步骤没有 `into`**
  （写了 → `PLUGIN_INTO_UNSUPPORTED`，之前是静默忽略）。要具名绑定用 compute 的 `expr`/`rule`。

**为什么用字段而不是分目录**：hub 端点路径已经固定为 `/__modu/scripts/<name>.js`，分目录要同时改端点、
发布内联（`dist/__modu/scripts/`）和现有项目文件；加一个静态标记是最小改动。
**为什么不合并成一个文件干两件事**：`export default` 只有一个，组件与 SlotHandler 的入参/返回值完全不同，
硬合并只会得到「两边都不像」的类型。

#### C1.1 SlotHandler 可用面（API 契约，单一事实源：`@modu/contracts` `SlotHandlerCtx`）

插件能拿到什么、拿不到什么，以 contracts 类型为准（`packages/contracts/src/logic/types.ts#SlotHandlerCtx`），
这里只是人读摘要。**上下文只给这七样；要新字段就是改 ABI（`pluginApi` 升版），不是悄悄加**：

| ctx 字段 | 给什么 | 约束 |
|---|---|---|
| `input` / `entity?` / `params` / `derived` / `decision?` | 命令管线当前状态（只读） | 改状态只能经返回的 `patch` |
| `args` | 步骤 `with` 解析后的显式入参（缺省 `{}`） | 与 input/derived 键不撞名 |
| `db?`（`PluginProjectDb`） | 受控项目库 | **仅 afterCommit 插槽由宿主注入**；其它阶段为 undefined——插件端判空；事务内 db 缺省 fail-closed（白名单 + 单语句） |
| `call(integrationId, args)` | 唯一受控 I/O 口 | 集成 id 必须在白名单；**事务内一律 `CALL_IN_TRANSACTION` 拒绝**；beforeLoad/enrich 只允许 `effect=read` |

**拿不到的（刻意的，不是遗漏）**：`store` / `notify` / `outbox` / `fetch` / `process` 封装都不在 ctx 里——
通知走 outbox 的命令回调、跨进程 I/O 走 `ctx.call` 白名单集成。插件返回值同样只有三样：
`patch.derived` / `patch.decision` / `patch.events`（+ `errors`）；插件步骤没有 `into`。

### C2 服务端加载（本提案的主体）

`modu serve` 启动期、装载 commands 之前：

1. 扫 `<项目>/.modu/scripts/` 顶层，按白名单正则取文件；
2. 读文件头，只有声明了 `surface = "server"` 的才 `await import()`；
3. `export const pluginApi` 必须等于宿主支持的版本（当前 1），否则 `PLUGIN_API_MISMATCH`；
4. `registerLogicPlugin(<文件名去扩展名>, mod.default)`——名字就是文件名，**不认 `export const name`**
   （少一个可漂移的真相源，也和 `{ plugin: "<文件名>" }` 的写法一致）；
5. **fail-closed**：任一文件加载失败 → 打印文件名 + 错误首行，**拒绝启动**。
   理由：非法 spec 启动即拒收是本项目既有纪律（铁律 4）；让坏插件活到第一次命令执行才 500，
   比启动失败贵得多（夜间调度里更难查）。

约束与代价（写死，不许绕）：

- **插件表按应用隔离（L160）**：`CommandService.create` 每应用加载一份，注入该应用的
  `createCommandExecutor({ plugins })`；A 应用的命令**解析不到** B 应用的插件。
  进程级注册表（`registerLogicPlugin`）只作为测试/无项目宿主的回落，生产不再使用。
- **进程内权限不隔离**：插件代码仍能 `import("node:fs")`、读 `process.env`、起子进程。
  多应用/多客户共用一个 serve 进程时，这是**部署级**决定，不是命令级隔离能解决的（见 §C6）。
  纪律：多租户共进程时禁用 T1 插件，改用进程外适配器。
- **不做热更新**：改脚本/清单要重启，和 `.modu/commands.json` 一致（清单与脚本一起加载）。
- 加载是**顺序**的；任一文件失败 → 拒绝启动（不是「跳过坏的继续跑」）。

### C2b 启用清单：`.modu/extensions/`（目录化，L160）

```
.modu/extensions/
  generic/lab-core.json          # 平台通用（跨项目可复用）
  business/lab-idgen.json        # 业务强相关（随项目）
```

- **目录存在 = 权威**：只有清单 `plugins` 里列出的 server 脚本才加载；目录里未声明的
  server 脚本**拒绝启动**（`PLUGIN_NOT_DECLARED`）。**目录不存在 = legacy**：加载全部
  server 脚本（兼容存量项目），`/health` 会标 `mode:"legacy"`。
- 目录为空是有效状态（「我明确关掉了全部」），不回落到全开。
- scope 就是一级子目录名（约定 `generic` / `business`，也允许自由命名），用于归属与观测，
  **不是权限边界**。

```jsonc
// .modu/extensions/business/lab-idgen.json
{
  "version": 1,
  "id": "lab.idgen",          // 清单身份，跨 scope 唯一
  "enabled": true,
  "plugins": ["idgen"],       // 声明本清单管理的插件（= .modu/scripts/idgen.js）
  "api": 1,                   // 期望 pluginApi；与脚本声明不符 → PLUGIN_API_MISMATCH
  "note": "实验室编号生成（业务强相关）"
}
```

- `enabled:false` = 明确关闭：脚本可以留着不加载；命令引用它 → check 报 `PLUGIN_DISABLED`
  （与「文件没声明 surface」是两种修法，不混成一条提示）。
- 一个插件只允许被一个清单声明；清单 id / 插件名重复都是错误。
- **`permissions`（L179）**：插件名 → 该插件需要的权限码数组。声明进**既有清单**而不是另设
  `plugin.json`——清单已经是治理面（开/关/api 期望/归属），再加一个 per-plugin 文件会形成两个
  可漂移的真相源。语义：声明≠授权；`verify:check` 把声明的码纳入与 iam `rolePermissions` 的
  同一对账（命令/菜单/插件同一 `covered()` 口径），**声明的码没有任何角色被授予 → 红**
  （真实 casbin 会 403，DSL 权限桩发现不了）。结构：键必须 ⊆ 本清单 `plugins`，值必须是非空
  字符串数组，违反 → `PLUGIN_MANIFEST_INVALID`。静态暴露在 `analyzeProjectPlugins().permissions`
  （check / serve / `modu test` 单一判定源）。
- **`trust`（S1 信任档位）**：`pack`（声明式配置/物料/DSL）< `external`（进程外服务）< `signed`（签名进程内）
  三档封闭词表（[architecture.md §7.3](../../../mesa-doc/architecture.md) 信任三档；实现常量
  `MANIFEST_TRUST_TIERS`）。结构一致性在 check 期 fail-closed：pack/external 档**不携带进程内插件**
  （`plugins` 必须为空），带 `plugins` 必须显式 `signed`。**签名加密校验已落地（S3c）**：enabled 且
  `signed` 的清单必须有 `<清单>.sig`（信封同 pack：Ed25519，覆盖清单 + 其全部脚本），且能用
  project.json `trustKeys` 验过——无 .sig → `PLUGIN_TRUST_UNSIGNED`；无钥可验 → `PLUGIN_TRUST_UNVERIFIED`；
  验不过 → `PLUGIN_TRUST_INVALID`，全部 fail-closed。判定单一源：analyzeProjectPlugins（check / serve /
  `modu test`）与 `modu extension verify` 同一把尺（`extensionSignature.ts`）；签发/验签命令见「写入通道」。
  `trustKeys` 是**应用级**「这个项目信谁的签」配置（raw 32 字节 Ed25519 公钥 base64 数组，与 auth/features
  同层）；公钥是运维配置，私钥永不进项目目录。
- **`capabilities`（S1 能力声明）**：本清单插件使用的宿主能力，封闭词表 `db`（ctx.db，仅 afterCommit 注入）/
  `call`（ctx.call 集成白名单）（实现常量 `MANIFEST_CAPABILITIES`）。声明 ↔ 源码使用对账（文本级
  `ctx.db` / `ctx.call(`）：**用了没声明 → error `PLUGIN_CAPABILITY_UNDECLARED`；声明了没用 → error
  `PLUGIN_CAPABILITY_UNUSED`**。对账是治理面（同 permissions 口径），解构/别名写法会漏报——漏报时
  宿主运行期断言（`CALL_IN_TRANSACTION` 等）仍是真实边界。静态暴露在 `analyzeProjectPlugins().capabilities`。
- **`hostApi`（S3 双向握手）**：本清单需要的宿主 API 版本（缺省 1）。两个版本轴分开：`api` 是脚本 ABI 轴
  （pluginApi），`hostApi` 是宿主面轴（清单契约 + ctx 可用面 + 生命周期）。与宿主
  `PLUGIN_HOST_API_VERSION` 不符 → **error `PLUGIN_HOST_API_MISMATCH`**（fail-closed：宿主先升级，
  或清单调低声明）。旧清单不带此字段 = 需要 1，天然兼容。
- **`dependencies`（S2 依赖声明）**：本清单依赖的其他清单 id 数组。判定单一实现：`modu-server/src/extensionDeps.ts`
  的 `resolveExtensionOrder`（Kahn 拓扑 + 环路径点名，纯函数确定性输出），check / serve / `modu test` 共用。
  规则：只能引用**同一应用**已声明的清单 id（跨应用引用 → `PLUGIN_DEP_MISSING`，verify:multi-app §8 钉死）；
  enabled 清单不能依赖 enabled:false 清单（`PLUGIN_DEP_DISABLED`）；依赖图必须无环
  （`PLUGIN_DEP_CYCLE`，消息点名环路径）。**只做清单级声明与校验，不做代码/包管理**——npm 依赖仍由项目
  自己的 `package.json` 管理（见 §5 反转注记）。
- 清单是**治理/运维**手段（谁负责、开没开、api 期望），不是沙箱；
  文件怎么写、能不能跑仍由项目作者权限决定。
- **写入通道（base CLI `modu extension`，S3b，应用侧唯一合法入口铁律 10）**：
  - `list`：清单级只读视图（id/scope/enabled/api/hostApi/trust/capabilities/dependencies/plugins 与结构 problems）。
  - `enable/disable <id>`：**翻转后态校验**（依赖关系、空插件、命令引用、signed 签名）不过不写盘；
    无变化不写不审；写盘走 writeAtomic（`.modu/.backup/extension/` 自动备份）。
  - `install <staging目录>`：staging = `manifest.json` + `scripts/*.js`；结构校验与目录扫描同一把尺
    （`validateExtensionManifestObject`）；id 冲突拒（`--replace` 即升级）、插件名冲突拒（`--replace` 也不放）、
    脚本缺 `surface:"server"` 拒；**后态经 analyzeProjectPlugins 复核，新增问题一律回滚**——唯一例外是
    signed 清单的「缺 .sig / 无钥可验」（由随后的 `modu extension sign` 修复，安装器不代签），
    `PLUGIN_TRUST_INVALID` 仍回滚。
  - `uninstall <id>`：命令引用 / 被其它启用清单依赖即拒；独占脚本与 `.sig` 一并移除（各带备份）；
    `--keep-scripts` 保留脚本。
  - `sign <id> --key <私钥pem>`：生成 `<清单>.sig`（信封同 pack）；私钥不落盘、不进审计。
  - `verify <id>`：验签（`--public-key` / `--public-key-file` / project.json `trustKeys` 三来源）。
  - 审计：写动作落 `.modu/audit/admin.jsonl`（`action: extension.install|upgrade|enable|disable|uninstall|sign`，
    `entity: "extension"`）；actor = `--actor ?? MODU_ACTOR ?? "cli"`。
  - 门禁：`verify:extension-cli`（生命周期 + 签名的黑盒契约，30 断言）。
  - （MESA Pro 的 MCP `script_write` / `extension_write` 维持 not-ported——清单写入走本 CLI/allowlist 路径。）
- **发布/数据包边界**：pack v1 **不携带** `.modu/scripts` / `.modu/extensions`——
  声明 `contributions.scripts|extensions|plugins` 会得到 `PACK_PLUGIN_UNSUPPORTED`。
  插件随项目目录（或镜像）部署；要跨项目复用代码，走 T2 进程外适配器（`rest` / `Embed`）。

### C2c 热更新：重新评估结论（L162，维持「不热更新」）

`commands.json` 等配置可以热重建（重跑 validate → 换执行器），但**插件代码不建议热替换**：

1. **模块身份**：ESM `import()` 有缓存，替换需要 cache-busting URL；同一插件的旧实例可能仍被
   在途命令持有，新实例与旧实例的状态（模块级变量）会分叉，出现「同一条命令两套行为」。
2. **失败半径**：热替换一个坏插件时，当前实现的选择只有「继续跑旧代码」或「整个应用重启」。
   后者与直接重启 serve 等价，前者不省事；没有安全的中间态。
3. **审计与重放**：命令审计记录的是规则集版本，不含插件代码 hash。热替换会让「同一 runId
   的上下文」在时间轴上对应两段代码，回放/对账失去确定性。
4. **收益有限**：插件改动频率远低于配置；重启一次是秒级，而热替换要引入模块版本、在途命令
   排空、失败回滚三件复杂事。

**结论**：保持「改脚本/清单 → 重启 serve」。要做开发态便利，另开「dev-only 自动重启」立项
（监听 `.modu/scripts|extensions` 触发**整应用句柄重启**，不做模块热替换），并先改本节。
`MODU_CONFIG_WATCH=0` 仍只影响配置文件热重建，不影响插件。
- **可观测**：`GET /health` 的 `pluginDetails`（app/name/api/scope/manifest/file）与 `pluginMode`
  （`manifest|legacy`）；`GET /api/apps` 每个应用带 `plugins` 详情。插件执行失败时响应/审计只留
  人话 message，**栈进服务端日志**（runId + slot 位置）。
- **改动生效**：脚本与清单都不热更新；`.modu/commands.json` 等配置热重载时，若引用了
  未声明/被关/缺文件的插件，预检会拒收（`PLUGIN_*`），旧配置继续服务。

### C3 校验口径

`modu check` 增加一段：读 `.modu/scripts/` 的文件名集合，作为「已注册插件」传给校验器
（`options.plugins`，参数已经存在，只是没人传）。

| 情形 | 判定 |
|---|---|
| `{ plugin: X }` 且存在 `.modu/scripts/X.js`、清单已启用 | 通过 |
| `{ plugin: X }` 且不存在对应文件 | **error `PLUGIN_REF_MISSING`** |
| 文件存在但没声明 `surface = "server"` | warning `PLUGIN_SURFACE_UI`（可能是把组件文件当服务端插件写） |
| 文件存在、清单里 `enabled:false` | **error `PLUGIN_DISABLED`**（启用清单存在时它是权威） |
| server 脚本未在清单声明 | **error `PLUGIN_NOT_DECLARED`** |
| 清单声明的插件缺文件 / 是 UI 文件 | **error `PLUGIN_FILE_MISSING` / `PLUGIN_SURFACE_UI`** |
| 清单 `api` 与脚本 `pluginApi` 不一致，或宿主不支该版本 | **error `PLUGIN_API_MISMATCH`** |
| 插件步骤写了 `into` | **error `PLUGIN_INTO_UNSUPPORTED`** |
| 清单形状坏、重复 id/插件、未知键、scope 非法 | **error `PLUGIN_MANIFEST_INVALID`** |
| 清单 `permissions` 键不在 `plugins` 里 / 值不是非空码数组 | **error `PLUGIN_MANIFEST_INVALID`** |
| 清单 `permissions` 声明的码没有任何角色授予 | **verify:check 红（L179 对账；`modu check` 不读 iam 语义，见 C3 注）** |
| 清单 `trust` 值不在三档词表；pack/external 档带 `plugins`；signed 档无插件 | **error `PLUGIN_MANIFEST_INVALID`** |
| 清单 `capabilities` 词不在封闭词表 / 非空数组约束 / 无插件却声明 | **error `PLUGIN_MANIFEST_INVALID`** |
| 插件源码使用宿主能力但清单未声明 / 声明了源码未使用 | **error `PLUGIN_CAPABILITY_UNDECLARED` / `PLUGIN_CAPABILITY_UNUSED`** |
| 清单 `dependencies` 非清单 id 数组 / 含自身 | **error `PLUGIN_MANIFEST_INVALID`** |
| 清单 `hostApi` 高于宿主 `PLUGIN_HOST_API_VERSION` | **error `PLUGIN_HOST_API_MISMATCH`** |
| enabled 且 `trust:"signed"` 的清单缺 `<清单>.sig` | **error `PLUGIN_TRUST_UNSIGNED`** |
| signed 清单存在但 project.json 未配置 `trustKeys` | **error `PLUGIN_TRUST_UNVERIFIED`** |
| signed 清单签名验证失败（文件集 / 哈希 / 公钥不符） | **error `PLUGIN_TRUST_INVALID`** |
| 清单 `dependencies` 引用不存在的清单 id（含跨应用引用） | **error `PLUGIN_DEP_MISSING`** |
| enabled 清单依赖 enabled:false 清单 | **error `PLUGIN_DEP_DISABLED`** |
| 清单依赖成环 | **error `PLUGIN_DEP_CYCLE`（点名环路径）** |

`modu check` 与 serve 启动、`modu test` 共用同一份静态分析（`analyzeProjectPlugins`），
不执行脚本。「check 绿的包 serve 起不来」属于同一类事故。

**不执行项目代码**：check 只做静态读取（文件名 + 文件头正则）。执行用户代码的校验器不是校验器，是运行器。

### C4 错误码

| 码 | 时机 | 含义 |
|---|---|---|
| `PLUGIN_NOT_FOUND` | 运行期 | 插槽引用的名字没有注册 |
| `PLUGIN_LOAD_FAILED` | 启动期 | `.modu/scripts/<name>.js` import 抛错 |
| `PLUGIN_API_MISMATCH` | 启动期 / check | `pluginApi` 与宿主或清单声明不符 |
| `PLUGIN_FAILED` | 运行期 | 插件函数自身抛错（审计带槽位耗时；错误 message 进审计） |
| `PLUGIN_MANIFEST_INVALID` | 启动期 / check | 启用清单形状/重复/未知键/scope 非法 |
| `PLUGIN_NOT_DECLARED` | 启动期 / check | 清单存在，但 server 脚本没被任何清单声明 |
| `PLUGIN_FILE_MISSING` | 启动期 / check | 清单声明的插件没有对应脚本文件 |
| `PLUGIN_DISABLED` | check | 命令引用了清单里 `enabled:false` 的插件 |
| `PLUGIN_INTO_UNSUPPORTED` | check | 插件步骤写了 `into`（插件用 patch 回填） |
| `PLUGIN_CAPABILITY_UNDECLARED` | 启动期 / check | 插件源码使用宿主能力（ctx.db / ctx.call）但清单 `capabilities` 未声明（S1） |
| `PLUGIN_CAPABILITY_UNUSED` | 启动期 / check | 清单 `capabilities` 声明了插件源码未使用的能力（S1） |
| `PLUGIN_DEP_MISSING` | 启动期 / check | 清单 `dependencies` 引用不存在的清单 id，含跨应用引用（S2） |
| `PLUGIN_DEP_DISABLED` | 启动期 / check | enabled 清单依赖 enabled:false 的清单（S2） |
| `PLUGIN_DEP_CYCLE` | 启动期 / check | 清单依赖成环（ADP；消息点名环路径）（S2） |
| `PLUGIN_HOST_API_MISMATCH` | 启动期 / check | 清单 `hostApi` 声明的宿主 API 版本与宿主不符（S3 双向握手） |
| `PLUGIN_TRUST_UNSIGNED` | 启动期 / check | enabled 且 `trust:"signed"` 的清单缺 `<清单>.sig`（S3c） |
| `PLUGIN_TRUST_UNVERIFIED` | 启动期 / check | signed 清单存在但 project.json 无 `trustKeys`（无钥可验，fail-closed）（S3c） |
| `PLUGIN_TRUST_INVALID` | 启动期 / check | signed 清单签名验证失败：文件集 / 哈希 / 公钥不符（S3c） |

### C5 平台级扩展：**进程内不开放，进程外开放**

初版把这一节写成「不开放」是错的，至少不完整。准确的分层是三层，**T2 今天就能用**，只是没写成契约：

| 层 | 载体 | 谁维护 | 内核是否变 | 今天可用？ |
|---|---|---|---|---|
| **T1 进程内** | `.modu/scripts/<name>.js`（`surface:"server"`）+ `.modu/extensions/` 启用清单 | 项目 | 只跑代码，不改内核 | ✅ 已上线（L160 补契约/隔离/清单） |
| **T2 进程外** | ① REST 数据源（现有 `rest` kind）② Embed 物料（现有 `Embed`） | 项目/伙伴 | **零改动** | ✅ 已上线；契约见 [external-adapter-contract.md](external-adapter-contract.md) |
| **T3 内核** | 新 kind / 新算子 / 新物料实现 | 平台 | 改 | 平台发版 |

#### T2-① 协议适配器 = 一个 REST 服务（现有 `rest` kind 就是契约）

`packages/core/src/datasources/kinds.ts:95` 的 `rest` kind 已经把契约定完了，客户只要让适配器满足它：

- `GET {baseUrl}{pathPrefix?}/{resource}?<分页参数>` → 数据行 + 总数
- `GET {baseUrl}{pathPrefix?}/{resource}/{id}` → 单行
- 分页参数名三选一：`page/pageSize`、`page/page_size`、`skip/limit`（配置项，不是约定）
- 响应形态四选一：`{data,total}` / DRF `{count,next,previous,results}` / FastAPI `{items,total}` / 裸数组（`x-total-count`）
- 认证三选一：匿名 / `apiKeyRef`（环境变量引用，**禁明文**）/ `tokenEndpoint`（**同源**；这是唯一允许的非 GET 请求，且只用于认证）

于是 OPC UA / MQTT / 专有 SDK 的接法固定为：**写一个小服务把协议翻成上面这几种形状之一** →
在 `datasources.json` 里声明成 `rest` 数据源。内核一行不改，只读门禁照旧（dataProvider 只发 GET）。

**为什么这是稳定性的来源而不是妥协**：内核只认「HTTP + 四种 JSON 形状」这种最笨的边界；协议怎么变、
多少个客户、要不要重连握手，全在客户那个进程里。代价是多一个服务要部署、跨进程一跳延迟；
换来的是内核不需要为每种协议发一次版。

#### T2-② 复杂 UI = iframe + 受控消息（现有 `Embed` 物料）

`packages/core/src/spec/materials/embed.tsx` + `micro/embedHost.ts` 已有完整协议：

- 宿主 → 子：`oct-modu-host:token`（仅 `auth:"modu-session"`，且 `targetOrigin` = 事件来源，**绝不用 `*`**）
- 子 → 宿主：`oct-modu-embed:ready`（握手）、`oct-modu-embed:height`（高度，120–4000）
- origin 逐字校验：`allowDomains` 白名单外的事件一个都不消费
- 页面里就是一个物料：`{ "type": "Embed", "props": { src, allowDomains, auth, height } }`

所以「新物料」里真正需要新 React 组件的那部分（图表库、专业编辑器、地图、三维）**不必进化到内核**：
把它做成独立页面，用 `Embed` 嵌。需要调后端就走它自己的接口（跨域或经项目侧代理）。

#### T3 什么时候必须动内核

只剩两件：**新的 MBEL 算子**（表达式必须同步，跨进程做不到）和**平台内置物料/kind 的默认实现**。
前者优先用 `.modu/logic/functions.json` 的 UDF 覆盖；UDF 也表达不了的，挪到命令层（`ctx.call` 异步取数、
插件算），规则层只读结果。后者按 `docs/requirements/materials.md` / `datasources.md` 提平台需求。

**并且 T3 仍然只有一条窄口**：新 kind 只是「再加一个 provider 实现」，不是「开放 SPI 让项目自带实现」。
内核里永远只有平台写的那几个 kind——这是「稳定」的定义。

### C6 边界诚实声明（必须公开，否则「闭源安全」是假象）

- `SlotHandler` 是**进程内代码**，不是安全沙箱。上下文只给那几个字段，但脚本本身可以
  `import("node:fs")`、可以起子进程——防的是**误用**，不是**恶意**。
- 因此项目脚本与 `.modu/commands.json` 同属「项目作者权限」：进 git、走评审、随发布内联。
  **不接受来自不可信第三方的脚本**，也不要把插件市场当默认能力。
- 真要隔离，唯一的正路是「插件跑在独立进程/容器，通过受控 HTTP 回来」——那是项目侧网关的形态（C5），
  不是平台内嵌脚本。本次不做。

## 3. 落地清单（最小改动）

| 文件 | 改动 | 估行 |
|---|---|---|
| `modu-server/src/pluginLoader.ts` | 新文件：扫目录、读 `surface`/`pluginApi`、import、注册、错误码 | ~90 |
| `modu-server/src/main.ts` | 启动期调用一次（在装载 commands 之前） | ~6 |
| `packages/core/src/logic/validate.ts` | `PLUGIN_UNREGISTERED` warning → `PLUGIN_REF_MISSING` error；加 `PLUGIN_SURFACE_UI` | ~10 |
| `modu-server/src/check.ts` | 读 `.modu/scripts/` 文件名集合，传给校验器 | ~12 |
| `modu-docs` / `npm/cli/README.md` | 「扩展」一节：写脚本、声明 surface、重启、check 行为、C6 诚实声明 | 文档 |

## 4. 验收

1. **正向**：临时项目放 `.modu/scripts/double.js`（`surface="server"`）→ `modu check` 通过 →
   `serve` 起来 → 命令 `{ "plugin": "double" }` 跑通，落库结果 = 入参 × 2。
2. **反向**：
   - 只写 `{ plugin: "double" }` 不放文件 → `check` 非零退出并点名 `double`；
   - 文件 `export default` 但没写 `surface` → check 给 `PLUGIN_SURFACE_UI` 提示，不加载；
   - 文件里 `throw new Error("boom")` → serve **拒绝启动**并打印文件名（不是等调度才发现）；
   - `pluginApi = 2` → `PLUGIN_API_MISMATCH`。
3. **测试链**：同一个 `pluginLoader` 也接进 `modu test`，否则含 `{plugin}` 步骤的用例根本跑不了（见 §1 末行）。
4. **回归**：`verify:programmability`、`verify:logic`（断言 11a 沙箱字段集）、`verify:hub`（脚本端点）、
   `verify:check` 全绿；trend 加一个真插件跑一遍夜间命令（无付费口）。

## 5. 明确不做

热更新、插件市场、进程级沙箱、kind/物料 SPI、跨应用插件共享、**插件代码/包依赖管理**（npm 依赖仍由项目
自己在 `package.json` 里装，随项目打包）。

> **反转注记（B5-S1/S2，2026-11-29）**：本节原文「不做插件依赖管理」自 S2 起收窄为「不做代码/包依赖管理」：
> 清单级 `dependencies` 声明 + 无环校验（ADP）已落地（[extension-model.md §6](../../../mesa-doc/extension-model.md)
> 缺口 3）——声明与校验是治理面，不装包、不解析 node_modules、不做版本协商；宿主生命周期与签名档位
> 随 B5-S3 另行落地。

## 6. 一句话

**项目扩展 = `.modu/scripts/<name>.js`（进程内）或 `rest` 适配器 / `Embed` 页（进程外）；平台扩展 = 只由平台改内核。**

内核稳定的前提不是「少开扩展点」，而是**扩展点都在进程外、协议都很笨**：HTTP JSON 与 postMessage 十年不会变，而 kind SPI / 插件 ABI / 物料注册表每次内核升级都要跟。
接口和沙箱早就有了，这次只是把它接上电。
