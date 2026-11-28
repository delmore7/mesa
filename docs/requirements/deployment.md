# 部署形态与产物保护（deployment）

> 状态：🟡 部分实现 —— 基线层 + 单文件二进制（原生）已落地（2026-10-30）；跨平台产物与核心层下沉见差距。
> 上游文档：[AGENTS.md](../../AGENTS.md)（铁律与验证）；本文件只补充部署与产物保护这一个主题。

## 目标

modu 以**私有化交付**形态进入客户内网时：

1. 交付物是**跨平台可分发的产物**，打包机/交付机不需要源码仓库之外的第三方仓库在场；
2. 平台自身逻辑（非客户数据）**难以被逆向阅读**；
3. 不牺牲铁律 4：项目 spec（`.modu/`）保持明文、可校验、可 diff——它们是客户的数据，不是被保护对象。

## 威胁模型（先分清防什么）

| 资产 | 可保护程度 | 手段 |
|---|---|---|
| studio / workbench 前端 | **不可保护**：发给浏览器的代码就是送给对方的 | minify + 不出 sourcemap 为基线；不追加投入 |
| server 逻辑（命令管道、生成内核、权限下推） | **可做得很难**，主战场 | 基线层 → 核心层（见下） |
| 项目 spec / `.modu/` 配置 | **不保护**（铁律 4：可校验可 diff 是功能） | 明文 JSON 保持 |
| 商业授权 | 反编译防「看逻辑」，防不了「拷着用」 | license/激活机制（📋 未实施） |

## 项目插件（T1）的部署纪律（2026-11-20，L160）

- **插件是进程内代码，不是沙箱**：`.modu/scripts/` 里 `surface:"server"` 的脚本由 serve 启动期
  `import()` 执行，能读 `process.env`、`import("node:fs")`、起子进程。能写这些文件的人 =
  能拿到该 serve 进程权限的同一类人。**不接受来自不可信第三方的脚本。**
- **多应用共进程**：命令解析按应用隔离（每个 `CommandService` 一份插件表，A 的命令解析不到 B 的插件），
  但**进程权限不隔离**——A 的插件仍能读 B 的项目目录/环境变量。多客户/多租户共享一个 serve 时
  禁用 T1 插件，改用进程外适配器（`rest` 数据源 / `Embed` 页）；或一应用一进程。
- **启用清单**：`.modu/extensions/<scope>/<manifest>.json` 目录形态（`generic` 通用 / `business`
  业务强相关）。目录存在即权威：未声明的 server 脚本拒绝启动；`enabled:false` 明确关闭。
  目录不存在 = legacy（加载全部 server 脚本，`/health.pluginMode` 可见）。
- **生效方式**：脚本与清单不热更新，改完重启 serve；`/health.pluginDetails` 与 `/api/apps`
  可核对「这次到底加载了哪些代码」。
- **写入通道**：MCP `script_write`（原子写 + 备份 + 审计 + 路径锁死 `.modu/scripts/`）。
  手工编辑仅限有仓库写权限的项目开发者；应用侧 agent 不走文件系统直写（铁律 10）。

## 分层决策（2026-10-30 拍板）

| 层 | 手段 | 覆盖范围 | 状态 |
|---|---|---|---|
| **基线层** | esbuild bundle + minify + 无 sourcemap | 全部代码（默认层） | ✅ server 已落地（`build:server` + `verify:server`）；两端前端随既有构建 |
| **基线层·交付形态** | bun compile 单文件二进制（SEA 兜底） | server + hub | ✅ 已落地（`build:binary` + `verify:binary`，见坑 4；`modu` 可执行文件含 serve/hub 子命令）；跨平台包需外网打包机 |
| **核心层（过渡）** | ~~V8 字节码（bytenode 类）~~ | — | **❌ 弃用（2026-10-31）**：bytenode 属 V8 生态，与 bun 交付形态（JavaScriptCore）不相容，bun 自带 `--bytecode` 明确不防逆向；候选代码仅两块，不值得为过渡维护双工具链。资源直接投目标态 |
| **核心层（目标态）** | 下沉 Rust（napi-rs 挂进 Node；将来若做桌面壳则进 Tauri） | 核心模块清单（见下） | 🟡 首块已下沉（2026-10-31）：data_scope filter builder → `packages/native`，parity 门禁 `verify:native` 1675 项全绿；生产切换带 TS 兜底（绑定缺席 / `MODU_NATIVE=off` 回退 core 语义源，见坑 6）；生成内核下沉待做 |

**核心模块候选清单**（哪些代码值得进核心层，逐一评定后再动）：

1. schema→PageSpec **生成内核**（平台核心价值，最值得下沉）——✅ 已下沉（2026-10-31）：`grow.rs`（generator + fingerprint + resourceStore auto* 启发式），FNV-1a 指纹与 JSON 键序逐字节对齐（serde_json `preserve_order`），菜单组排序用 ICU zh 域内近似（已知边界见 docs/deploy.md §8）；
2. **data_scope filter builder**（铁律 7 的数据权限下推，验收标准是 PG/REST/Mock 产出一致）——✅ 已下沉（2026-10-31）：`lib.rs`，Rust 实现与 TS 语义源同语料逐例深度相等；**server 已生产切换**（auth.ts 授权器经 `nativeKernel.ts` 走 `@modu/native`，verify:scope 33 项矩阵回归绿；绑定缺席或 `MODU_NATIVE=off` 时回退 core 的 TS 语义源，逐例相等由 verify:native 守护——见坑 6）；
3. MBEL 表达式内核——已是 wasm（vendor 产物），评估其在 wasm 层面是否已足够。

## 三坑与处置（✅ 已填）

### 坑 1 · PGlite 资产定位

PGlite 在压缩 chunk 里用 `new URL('./pglite.wasm', import.meta.url)` **运行时**定位 wasm/data，
esbuild 不会改写这种动态引用 → 打包后相对解析落在 dist/，资产必须**同名**在场。

处置（`modu-server/build.mjs`）：把 `pglite.wasm` / `pglite.data` / `initdb.wasm` 从 node_modules
显式复制到 dist 根；MBEL vendor wasm 复制到 `dist/mbel-vendor/`，`logicService` 产物态按
`import.meta.url` 相邻目录定位（遵守 §12.3：不得写 `new URL(*.wasm)` 字面量，用 `path.join`）。
core mbel 的 `?url` seam 会被 esbuild 另发一份 hash 名资产，属冗余产物，无害。

### 坑 2 · 仓库外依赖（已收编，去 workflow 命名）

`@workflow/persistence` / `@workflow/providers` 原以 `file:../../workflow/...` 引用，打包机需要两个仓库在场。

处置：收编为 `packages/persistence`（`@modu/persistence`）、`packages/providers`（`@modu/providers`）：

- src-only ESM（与 `@modu/core` 同构：exports 指向 `./src/index.ts`，Node 24 直跑 + esbuild 内联）；
- 相对 import 加 `.ts` 扩展名；**参数属性改写为显式字段**（Node 原生 TS 只接受可擦除语法，共 3 处）；
- 对 `@workflow/engine` 的 type-only 依赖以 `engine-types.ts` **全文快照**本地化，包自此自洽；
  **engine 运行时不随迁**（铁律 8：workflow 是外部系统）；
- 上游 Apache-2.0，来源与修订记录写在各包 `index.ts` 头注；升级上游以 diff 回灌；
- 收编包 tsconfig 放宽 `noUnusedLocals/noUnusedParameters`（上游代码本就带未使用参数，保持最小改动）。

### 坑 3 · 发布物变异（verify:server 守护）

server 原来没有 build 步骤，引入 bundle 意味着「产物 ≠ 源码」。处置：`npm run verify:server`
（= `build:server` + 冒烟），断言 13 项：

1. **产物形态**：dist/modu-server.mjs 存在、≥0.5MB、无 sourcemap、MBEL vendor 与 PGlite wasm 随产物分发；
2. **可启动**：产物以 `MODU_PROJECT_DIR=examples/water-quality` 启动——启动即证明 PGlite 迁移、
   MBEL wasm 加载、逻辑 spec 校验全在产物内完成；
3. **行为等价**：/health、/api/logic/bundle、audit、outbox、未知命令 POST 在源码态与产物态响应一致
   （UUID/ISO 时间戳/durationMs/slotTimings 归一后比较）；
4. **独立分发**：dist 整体复制到仓库外临时目录仍可启动并响应（证明不依赖 node_modules）。

零网络：只打本机回环；不触发带真实外联的命令（`measurement.create` 会调 erp/flow 集成），未知命令在执行器层短路。

### 坑 4 · bun 单文件二进制的资产内嵌（P2，2026-10-30）

`bun build --compile` 收进单文件二进制时，PGlite/MBEL 的 wasm 是运行时动态定位的，
必须随二进制内嵌。**bun 1.3.14 实测**（探针验证）：

- ❌ CLI `--asset <file>` 与 `Bun.build compile.assets`：**静默不嵌入**（构建成功、`Bun.embeddedFiles` 为空），
  与官方文档不符——不要用；
- ✅ **可靠通道是 import attribute**：生成包装入口 `modu-embed-<target>.mjs`（按目标平台各生成一份，
  L164 起原生的 `.node` 也按平台分别内嵌，见坑 6），对每个资产写
  `import "./pglite.wasm" with { type: "file" }`，配合 `--asset-naming "[name].[ext]"` 保留原名；
  内嵌文件按原名落在虚拟根 `/$bunfs/root/`，`readFileSync`/`existsSync` 可直达，
  **运行时 `new URL('./pglite.wasm', import.meta.url)` 的相对解析正好命中**（探针证实）——
  PGlite 与 MBEL 的既有定位逻辑零改动即通；
- ❌ 「附加条目」方式（`bun build entry extra.wasm`）：资产按 `--asset-naming` 默认 hash 改名 +
  多入口命名冲突，破坏相对定位，不要用；
- MBEL 对应新增第三候选：虚拟根下的 `mbel-0.5.0.wasm`（与入口同目录，logicService `injectMbelKernel`）。

产物：`dist/bin/modu-darwin-arm64`（86.4 MB = bun 运行时 ~60MB + bundle + wasm/data + 内嵌 workbench 壳），
门禁 `npm run verify:binary`：三平台产物文件头校验（Mach-O/ELF/PE）+ 内嵌 JS 的 sourcemap 卫生
+ 内嵌绑定平台一致性（逐平台 `.node` 字节判定，L164）+ 原生单文件启动 + 行为抽查
（/health 命令清单、/api/logic/bundle、未知命令 422）。

**跨平台边界（诚实声明）**：bun 交叉编译 linux/windows 需先从 bun CDN 下载目标平台运行时；
受限网络环境下 `build:binary all` 会失败（本机 2026-11-20 实测三个目标全部构建成功——bun 运行时
下载可用时即可，此前曾因 bun.sh 直连不可达只能出原生产物）。因此 `build:binary` 默认只出**原生**
目标（本机闭环、零外网依赖）；`build:binary all` 须在具备外网的打包机执行；verify:binary 对跨平台
产物「在场才校验文件头，缺席如实声明」（不算失败也不静默）——但**在场**的产物要做绑定平台一致性
与内嵌 JS 卫生断言（见坑 6）。
linux/windows 产物的运行时行为验证需在目标平台补测。
补充（L164）：跨平台产物**不内嵌异平台原生绑定**（见坑 6）——win32 产物运行期走 TS 兜底内核；
真要原生内核，得先在目标平台构建该平台 `index.node` 再重建产物。

### 坑 5 · napi-rs 下沉首块的工程事实（2026-10-31）

构建管线（刻意不用 @napi-rs/cli）：`packages/native/rust`（cdylib，`cargo build --release`）→
`build.mjs` 改名复制为 `<platform>-<arch>/index.node` → `index.js` 按 platform/arch createRequire 加载。
cargo 直连 crates.io 可达（与 bun CDN 不同，无需镜像）；产物 strip + LTO。

**napi v3 的两个序列化坑**（下沉后续模块时都会撞）：

1. **对象字段的 `Option<…>` 拒收 JS `null`**（顶层函数参数不受影响）——`orgIds: null` 会报
   ArrayExpected。输入侧手工解析（Value → 显式 null 分支），输出侧手工构造 JSON（json! 的
   Option::None → null 与 serde 语义一致）；
2. **对象字段的 `Option<…>` 输出省键而非 null**——TS 侧 `{orgIds: null}` 的形状必须手工保证，
   否则 parity 深度比较直接失败。

这也是 parity 语料要覆盖「null / 缺键 / 空串真值 / 数字字段强转」这些边角的原因：
语料第一条原则是**与 TS 语义源逐分支同构**，包括 TS 契约里「调用方必须显式提供 orgField/ownerField
（无默认值，只有 tenantField 有 `??`）」这类约定。

### 坑 6 · 跨平台产物里内嵌了构建机的原生绑定（2026-11-20，L164）

**现象**：`npm/windows-x64/modu-windows-x64.exe`（0.1.12 发布包）在 Windows 上一启动即退，
`@modu/native 原生绑定缺失（win32-x64）——先跑 npm run build:native；…`。

**根因**：`build.binary.mjs` 内嵌绑定时取的是 `process.platform-process.arch`（**构建机**），
不是 `--target`。macOS 上 `build:binary all` 出来的 windows exe 里装着 `darwin-arm64/index.node`
（Mach-O，1 974 400 字节原样命中）；Linux 打包机上是 ELF。外壳文件头仍是 PE，只查文件头的
`verify:binary` 因此判绿；运行期 `require("./index.node")` 必然失败，而 `packages/native/index.js`
在模块求值时 `throw` → 整个 `serve` 起不来（连不用 license、不用原生内核的路径一起死）。
排查时注意：exe 里那些 `7f 45 4c 46` 多数是 **bun 运行时的 ELF 魔数比较指令**（`81 38 7f 45 4c 46`），
不是内嵌的 ELF 模块——判据要用「各平台 `.node` 全文子串」而不是魔数扫描。

**处置**（两条独立措施，缺一不可）：

1. **按目标平台内嵌**：`writeModuWrapper(target)` 只内嵌 `dist/<target.platform>-<target.arch>/index.node`；
   该平台没有产物就不内嵌（构建日志如实说明），**绝不拿构建机的顶替**。
2. **运行期可回退**：`modu-server/src/nativeKernel.ts` 是 `@modu/native` 的唯一装配点——
   `await import()` 失败（缺绑定/格式不符/依赖库缺失）或 `MODU_NATIVE=off` 时回退 core 的 TS 语义源，
   启动日志打印用的是哪一个。license 是唯一没有 TS 实现的项（Ed25519）：无原生内核时只告警，
   `MODU_LICENSE_STRICT=1` 下拒启（与原「无效即拒启」的语义一致）。

**门禁**：`verify:server` 的产物态实例固定带 `MODU_NATIVE=off` 启动——跨平台产物的运行形态被常态化
对拍，整段行为等价断言因此也是「TS 兜底 ≡ native 镜像」；`verify:binary` 断言每个产物**未内嵌
异平台绑定**（逐平台 `.node` 全文子串判定，只查文件头抓不到这个病）。

**未解决**：win32 的 PE 原生绑定仍未产（需该平台/交叉工具链的 cargo 产物）；本修复让 win32 产物
**能跑**（TS 内核），不是**有原生内核**。目标平台运行时实测仍是缺口（见验收标准）。

## 容量口径（2026-11-02 实测，含 HTTP 层）

> 数据来源：`npm run verify:perf` 第 6 节（进程内直调 `DataProxy.read`）+ 第 7 节（真实 `serve` 子进程），
> 全部数字来自**同一次运行**，落盘在 [`platform/perf-baseline.json`](../../platform/perf-baseline.json)
> （`recordedAt` 2026-11-02）。机器：**Apple M5 Pro · darwin arm64 · Node v24.16.0**。
> **本节只写实测到的数字。** 没测的一律写进「未验证区域」，不做推测。

### 口径：两节各测什么

| 节 | 路径 | 含 Fastify / 序列化 / 网络？ |
|---|---|---|
| 第 6 节 | 进程内直调 `DataProxy.read()`（授权 → 数据范围 → SQL → 字段策略 → 留痕） | ❌ 不含 |
| 第 7 节 | `spawn` 真实 `serve`，打 `http://127.0.0.1:<随机端口>` 的 `/api/data`、`/api/cmd/<id>` | ✅ 含（但 loopback，无外网 RTT、无 TLS） |

PGlite 是**单写者单连接**，瓶颈在队列排队，所以两节的差值就是传输层的钱（见下表对照）。
两节回答的都是「同一台机器、一个进程能扛多大」，不是「生产环境能扛多少 QPS」。

### 并发读（10 万行表，每请求 50 行）

| 并发路数 | 进程内 P50 / P95 | 进程内吞吐 | HTTP P50 / P95 | HTTP 吞吐 | 错误率 |
|---|---|---|---|---|---|
| 1 路 | 0.4 / 0.8ms | 1632 req/s | 1.1 / 3.1ms | — | 0/20、0/30 |
| 5 路 | 1.6 / 2.4ms | 2841 req/s | — | — | 0/50 |
| 20 路 | 6.8 / 7.6ms | 2979 req/s | 4.4 / 31.5ms | 1805 req/s | 0/200 |
| 50 路 | 16.1 / 18.8ms | 3048 req/s | 6.7 / 79.6ms | 2221 req/s | 0/500 |

形状读法：**P95 随并发上涨、吞吐在 ~3k req/s（进程内）/ ~2.2k req/s（HTTP）封顶**。
那是单连接队列饱和的形状，不是 CPU 打满——加进程才是加吞吐（但同 dataDir 双开 PGlite 会死锁，见「单写者假设」）。
HTTP 层每请求多付约 0.7–1ms（单路），高并发下 P95 明显比进程内贵：Fastify 之外还有 socket 与序列化，
**队列没空**的时候壳的钱才被看见。700 次 HTTP 请求零失败。

### 关联读（embed）

| 场景 | 进程内 P50 / P95 | HTTP P50 / P95 | 响应体 |
|---|---|---|---|
| 主表 2000 行 × 4 个关联目标（每目标取 2 列） | 14.5 / 16.4ms | 19.0 / 32.3ms | 372KB |

**这里的上限是闸门，不是性能。** 主表返回 >2000 行时服务端直接 `EMBED_TOO_MANY_ROWS` 拒答，
实测触发点：**2000 通过 / 2001 拒绝 / 5000 拒绝**。所以规划里「5000 行主表 + 4 关联的 P95」
这个指标**测不出来**——那种问法在设计上不存在。正确用法是先分页或加过滤把主表压到 ≤2000 行再 embed。
同族另两道闸：关联目标 ≤4（`EMBED_TOO_MANY_RELATIONS`）、单批 FK id ≤1000（`EMBED_BATCH_TOO_LARGE`）。
372KB 这个数要一起看：关系展开在服务端算完，但字节是 HTTP 这层付的——**embed 越宽，序列化越贵**（P95 比进程内贵一倍）。

### 聚合、总数与翻页（10 万行）

| 查询 | 实测 |
|---|---|
| `group by` 100 组 + `sum` + `count`（回 100 行） | 23.5ms |
| 全表 `sum` + `count`（回 1 行） | 10.1ms |
| 列表 50 行，**不计数** | P50 0.43ms |
| 同上 + `?count=exact` | P50 5.22ms（**增量 4.8ms**）；HTTP 上 P95 10.9ms |
| 同上 + `?count=estimated` | P50 0.47ms（增量 ≈0ms）；未 `analyze` 时总数位回 `0-49/*` |
| `offset 50000` + `?count=exact` | P50 19.9ms |
| **同一深度的下一页**：`offset 50050` vs `cursor=<上一页尾行>` | P50 19.0ms ↔ **11.7ms**（同一批行，两笔钱） |

四条能落成决策的结论：

1. **真实总数可以默认开**：10 万行上 `count=exact` 多付 4.8ms，相对一次页面请求可忽略。
2. **贵的是 offset，不是 count**：翻到中点 19.9ms vs 首页不计数 0.43ms，钱花在偏移扫描上。
3. **键集分页已落地并同表对照**：同一个深度、同一批行，游标版 11.7ms vs offset 版 19.0ms，
   而且游标的钱**与深度无关**（谓词是「键严格在后」，不是「扫掉前 N 行」）。深翻页请走 `cursor`，
   语法与三态语义见 [dsl-guide §3.4](../dsl-guide.md) 与 [server-runtime §3](server-runtime.md)。
4. **`estimated` 在没 `analyze` 时给不出数**（回星号）。这是诚实不是失败，但默认开它就得接受星号。

聚合结果里的金额始终是**字符串**（`730185.00` / 全表 `73036774.50`），没有过 JS double（任务 H 的口径）。

### 写入与命令（HTTP 层）

| 场景 | 实测 |
|---|---|
| 批量写 1000 行/事务 | 92ms（≈10867 行/秒） |
| 单命令固定开销（事务 + 审计 + outbox，进程内 200 次均值） | 0.3ms |
| 命令并发：20 路 × 10 次真执行（每次含事务 + 审计 + 一行真插） | P50 18.3ms / P95 36.0ms，**956 req/s**，0/200 失败 |
| 读写混合：5 路写持续灌，20 路读同时打 | 读 P50 11.9ms / P95 24.2ms（纯读 20 路是 4.4/31.5ms），写 156 req/s，读零失败 |
| batch 读上限 20000 行 | 34.8ms（+ 等值过滤命中 200 行时 1.8ms） |
| 冷启动（建库 + wasm 就绪）/ 全部迁移 SQL | 827.3ms / 3.8ms |

两条要点：

- **命令并发不丢写**：20 路 × 10 次跑完后按 `count=exact` 数回来，落库行数正好 200。
  「200 次 200 行」这条断言比延迟数字重要——单写者队列下丢一次写是最贵的失败。
- **写会挤占读，但只挤占队列、不丢请求**：混合负载下读的 P50 从 4.4ms 涨到 11.9ms（写每路 40 次、
  合计 156 req/s 持续进来）。P95 反而没恶化（31.5 → 24.2ms）——单连接串行下「长尾」本来就是排队，
  加写不会造出更长的尾。**结论：写多时读会变慢，但不会因为并发而报错。**

### 长跑（泄漏嗅探，不是内存承诺）

`serve` 子进程常驻 RSS 约 **880–1050MB**（PGlite 的 wasm 与库文件都在进程里，机器有关）。
500 次读 + 期间 200 次命令写入之后 RSS **+31MB**（门禁里的宽松上界 90MB，越界即红）。
这条只回答「有没有每请求留一个对象的直线泄漏」，**不回答**「能跑多少天」——那需要真实负载形状，见未验证区域。

### 未验证区域（超出该口径 = 未知，不是已知不可用）

本轮**没测**因而**没有承诺**的：

- 真 PG / 外部 PostgREST 上游（PGlite 之外的通道口径未压测）；
- **多进程共享同一 dataDir**：这是禁止项而非上限（[runLock.ts:6](../../modu-server/src/runLock.ts#L6)
  「一个项目目录只有一个 serve 进程」、[apps.ts:57](../../modu-server/src/apps.ts#L57) 同 dataDir 双开 PGlite 会死锁）；
  边界与外部编排接口见下一节；
- 100 万行以上的表、embed 目标 >1000 行、embed 深度 >1；
- 外网 RTT / TLS 终结 / 反向代理那一层（本轮全程 loopback）；
- 以「天」为单位的长跑（本轮只嗅探了 500 次请求量级的 RSS 增量）；
- **真实用户数口径**（「部门级可用」等于多少人同时点）——本轮给不出，**不要替它编一个**。

上表之外的任何配置都属于**未验证区域**：不等于跑不动，也不等于跑得动，只等于「我们手上没有数字」。
要扩大承诺，就扩 `scripts/verify-perf.mjs`（第 6 节进程内 / 第 7 节 HTTP）并重录基线
（**换机器必须重录**——CPU 型号写在 `perf-baseline.json.environment` 里，基线与机器不匹配时那些毫秒数没有意义）。

### 单写者假设：本轮只测出上限，没有解除

`runLock.ts` 与 PGlite 的单写者约束原样保留。上面的并发数字是**一个进程内**的排队形状，
不是「平台支持多写者」。横向扩展仍属 [roadmap §11 第 8 项](relations-aggregation-forms-roadmap.md)的明确不做。

**假设覆盖到哪（三条，各有归属）**

| 覆盖什么 | 靠什么保证 | 失效时的表现 |
|---|---|---|
| 数据写 | PGlite 单连接、单写者：一个 dataDir 归一个进程 | 队列排队 = 延迟上涨；**不会**丢请求（§7 混合负载实测） |
| 数据目录独占 | `.modu/.data.lock`（`dataLock.ts`，2026-11-04）：第二个 `serve` 指向同一 dataDir 就**拒绝启动** | 退出码 1 + 日志给出持锁 pid / 锁路径 / 三步走；不会静默双写 |
| 调度 | `.modu/scheduler.lock` 文件锁（`runLock.ts`）：同一项目只有一个 leader | 未持锁的实例**不启动调度**，但 `/health` 等只读信息照常可用 |
| 命令幂等与「单飞」标记 | 进程内状态（`Scheduler.running`、幂等键） | 只在**本进程**可见——两个进程互相看不见，拦不住双跑 |

**假设不覆盖到哪（诚实的缺口，不是待办）**

- **`pid` 探活只能判同机**：锁记录带 `hostname`，不同主机一律当「仍在持有」拒绝启动——
  共享卷上的 pid 无法判活，猜错的代价是坏库。跨主机多实例必须改用真 PG。
- **`pid` 复用会误拒**：持锁进程死后 pid 被系统复用给无关进程时，探活为真 → 拒绝启动。
  这里刻意选「误拒」而不是「误放」（误放会写坏库），日志里给了锁路径与解除办法。
- **跨主机共享卷（NFS 等）**：`O_EXCL` 的原子性依赖服务端实现，文件锁不能当分布式锁用，也不防网络分区
  （[runLock.ts:12-19](../../modu-server/src/runLock.ts#L12)）。

**这两个锁为什么不能合并成一个**（`dataLock.ts` 文件头有完整推导）：

| | `scheduler.lock` | `.data.lock` |
|---|---|---|
| 目的 | 少跑一份：避免重复写库/重复付费探测 | 不把 PGlite 数据目录写坏 |
| 拿不到时 | **降级**：不跑调度，服务照起 | **拒绝启动** |
| 陈旧判据 | 心跳 TTL（30s 租约，`ttl/3` 续租） | **pid 存活探测** |

用 TTL 判启动互斥不对：持锁进程活得好好的，凭什么每 30 秒要证明一次？而 `kill -9` 之后重启
要白等 30 秒租约才敢起——对启动是死等。

**部署必须满足的前提（外部编排，平台不引入依赖）**

1. 一个项目目录 = 一个 `serve` 进程：K8s 用 `StatefulSet` + `replicas: 1` + RWO 卷；systemd 单实例；
   滚动发布用 **`Recreate`**。
   2026-11-04 起 `.modu/.data.lock` 会把「新旧并存」从**静默双写**变成**新进程拒绝启动**（退出码 1），
   所以配 `RollingUpdate` 的表现是「新 pod CrashLoop 到老 pod 退出」——能看见，但仍然是错的编排；
   正确做法还是 `Recreate`。（注意：拒绝启动依赖同机 pid 探活，跨节点共享卷不适用。）
2. 要读扩展就**切目录**，不要共享：按应用/租户把项目目录分开，每个目录一个进程——
   共享同一个 PGlite dataDir 换不来吞吐，只会换来损坏。
3. 真需要多进程写同一个库 → 走真 PG 通道，单写者假设随之消失（本期**未压测**，见未验证区域）。

### 真 PG 模式（2026-11-03，N 卡 R1）

PGlite 崩溃的根因是**多写者**，不是引擎质量。切 PG 之后上面那张表的头两行不再成立：

| 原假设 | PG 下 |
|---|---|
| 一个 dataDir 归一个进程 | 连接池，写者数量由 PG 管；`StatefulSet + replicas:1 + RWO` 不必再作为硬约束 |
| 审计与业务写不同事务（两个 PGlite 实例） | 同库不同 schema（`public` + `modu_app`），**同事务**：persist 中途失败三者一起回滚 |
| 备份按 dataDir 快照 | `pg_dump` / restore |

配置方式（两种，二选一）：

| 形态 | 变量 | 说明 |
|---|---|---|
| 单应用 | `MODU_PG_DSN` | 一个进程一个应用，裸 DSN 合法 |
| 多应用 | `MODU_PG_DSN_TEMPLATE` | **必须**含 `{app}`，按应用派生库名，如 `postgres://u:p@h:5432/modu_{app}` |

**多应用 + 裸 DSN 会拒绝启动**，理由不是风格：`modu_cmd_entity` 的主键是 `(resource, id)`、没有 app 维度，
`modu_audit_log` 也没有 app 列，`resource` 还是裸表名。两个应用撞上同名 resource 就**静默互相覆盖**——
不报错，只是数据对不上。模板里 `{app}` 也必须落在库名段（只写在 `?application_name=` 里同样共库，会被拦下）。

门禁：`npm run verify:dsn`（纯函数；含「{app} 不在库名段」的撞库判定）。

### 存量 PGlite 数据搬到真 PG（2026-11-05 收编，N 卡 R1 的收尾）

切 `MODU_PG_DSN` 之后，平台只做两件事：在**空** PG 上建结构、灌 `.modu/seeds/`。
**存量业务数据不会自动过去**——它们还躺在 `<项目>/.modu/.data/{app,system}` 这两份 PGlite 簇里。
`modu backup`/`restore` 帮不上：那是**库级文件快照**，恢复目标仍是 PGlite 目录，不是 PG。

```bash
npm run migrate:pg-data -- --project /abs/项目目录 [--only schema.table] [--dry-run] [--force] [--json]
# 目标库连接只有一个来源：环境变量 MODU_PG_DSN（或 --dsn-env 指定别的变量名）
```

| 开关 | 语义 |
|---|---|
| `--project` | **必填**，绝对路径且含 `.modu/project.json`；缺项目文件直接拒（路径写错=搬错库） |
| `--dry-run` | 只出计划：逐表列「源行数 / 目标行数 / 会否清空」，**一条写语句都不发** |
| `--force` | 允许清空**已有行**的目标表。缺省即拒绝（`TARGET_NOT_EMPTY`），整轮不执行 |
| `--only` | 可重复，只搬指定表（`schema.table`）；用于单表重跑或排错。**外键 caveat**：清空父表时若计划外的子表仍在引用它，PG 会直接拒绝（脚本刻意不用 `cascade`，见纪律 4），此时把依赖表一起加进 `--only` |
| `--json` | 机器可读的计划/结果（逐表 `srcCount`/`dstCount`/`targetExists`），给脚本与门禁用 |

六条纪律（门禁 `npm run verify:migrate-pg` 逐条守住）：

1. **先停 `serve` 再跑**：PGlite 单写者，脚本以只读方式打开 dataDir；同目录还有进程在写就会读到撕裂的簇。
   判据复用 `dataLock.ts`（与 `modu restore` 同一把锁、同一口径：只读探测，不参与获取）。
2. **DSN 只从环境变量来，日志只打脱敏串**（`user:***@host`）；命令行不接受 DSN——argv 会进 shell 历史和 `ps`。
3. **默认不是「直接开搬」**：`--dry-run` 出计划、缺省遇非空目标表即整体拒绝，`--force` 是唯一放行口。
   这与 `modu restore` 的「默认拒绝覆盖 + `--force` 安全网」同一口径。
4. **一个 dataDir 一个事务**：`begin → 一条 truncate 列出计划内全部表 → 逐表批量 insert → setval 修自增序列 →
   提交前逐表核对行数 → commit`。任一环节出错**整轮回滚**，目标库保持原样，重跑即可（幂等：每次都先清空再灌）。
   互相引用的表必须**同一条 truncate** 才清得掉，所以不能一表一事务。
5. **行数核对放在提交前**（同一事务读得到自己的写），不符即回滚 + 报错，不是打一行警告——半搬的库比空库危险。
   **绝不用 `truncate … cascade`**：cascade 会连带清空计划外的表，那是静默丢数据；计划外的依赖者由 PG 自己拒绝。
6. **`json`/`jsonb` 列先 `JSON.stringify` 再传参**，否则驱动把对象折成 `[object Object]`；行值一律走 `$n` 占位符，
   绝不拼进 SQL（源库里有一行含 `'); drop table …` 也必须原样落到目标库）。

**边界（不做的事）**：表级全量对拷，不做增量同步、不做双写过渡；目标 PG 里没有的表**跳过并如实打印**
（结构由平台迁移负责，脚本不建表，避免变成第二个 DDL 通道）；不搬 `.modu/*.json` 配置（那是 git 与
`modu env create` 的事）；不碰附件目录（`.modu/.data/attachments/` 是文件，不是行）。

**为什么这套东西要有门禁**：脚本曾在个人工作目录里裸跑过一次（硬编码两个人的绝对路径、未入库、无断言），
表现成「只有作者知道它存在、别人照着文档切 PG 之后数据静默留在了 PGlite 里」。
`verify:migrate-pg` 用**真 PGlite 源 ↔ 真 PGlite 目标**跑一遍端到端（`memory://` 隔离，零外网），
外加一个记录型假目标来断言语句顺序与回滚；真实 `pg` 通道只在设了 `MODU_PG_DSN` 时才验证，否则如实打印跳过。

### 环境分层：uat 与生产（2026-11-03，N 卡 §4.0）

「要有个 UAT 能看能测」与「不做发布端点」并不冲突：环境是**部署形态**，发布端点是**写配置的 HTTP API**。
本阶段只做前者，晋升走 CLI。

- **两个环境 = 两个应用条目**：独立 `id`（如 `trend` / `trend-uat`）、独立库（模板自然派生）、独立端口。
- **目录必须分开**：`apps.ts` 明确禁止两个应用指向同一个项目目录，`scheduler.lock` 也落在
  `<projectDir>/.modu/`——同目录双实例会抢锁、定时任务双跑。所以 `modu env create uat` 派生一份
  配置副本（只复制 `.modu/*.json`，不复制 `.data/` / `.backup/` / `proposals/`）。
- **晋升按 ChangeSet 粒度**：`modu env promote uat` 回写已批准的变更，不做整目录覆盖
  （否则 UAT 里的临时试验会顺手进生产）。
- **不隔离什么**（写在这里免得被当成万能 staging）：
  1. **账号**——`iam.json` 由标准管理页直接写当前实例，只有 `.modu/.backup/` 前置备份与审计兜底；
     要门禁就得让账号变更也走 UAT 实例 + 人工 promote。
  2. **数据**——不自动同步生产数据；UAT 初始数据 = `.modu/seeds/` + 手工，要真实数据用 `modu backup`/`restore`。
  3. **代码**——两边跑同一份壳与运行时版本，环境隔离的是配置。


**接口留在这里（本期不实现）**

`runLock.ts` 的锁获取是可替换的单点：把 `acquireFileLock` 换成 Redis / etcd / PG advisory lock 的实现，
装配层 `startSchedulerWithLock` 不用改。换实现必须保住现有三条纪律——**token 只认自己的**（释放/心跳
绝不误删别人的锁）、**心跳 = 续租，续租失败立刻停调度**（继续跑就是双跑）、**接管用 `rename`**
（`unlink` + `create` 有 TOCTOU，两个实例可能双双自认 leader）。
明确不做：平台内置分布式共识、跨主机 leader election、多写者合并。

**门禁归属**：锁的获取/心跳/接管/失锁停调度由 `npm run verify:instance-lock` 守住；
`verify:perf` 只测单进程形态。两个进程共享 dataDir 属禁止项，不设门禁、不设数字。

### 禁止项踩中了一次：2026-11-02 夜，trend 的项目库变成打不开的目录

上面那句「第二个 `serve` 打开同一个 dataDir 时没有进程级拒绝……只会静默双写」不是假想风险了——
2026-11-02 晚在真实项目上发生过一次，代价是**整份业务表**（配置一行没丢，库差点没了）。
四行证据都还在应用侧的 `.modu/` 里，可复核（时间是原始文件时间，不是推算）：

| UTC | 证据 | 来源 |
|---|---|---|
| 12:55:49 | 旧 serve 的最后一条请求，随后打出「收到 SIGTERM，正在关停 1 个应用…」 | 应用侧 `.modu/.serve.log` |
| 12:59:42 | **新** serve（pid 55452）已 `listening` 并开始正常回请求 | 同上 |
| **13:00:48** | 该簇 `global/pg_control` 的最后写入时刻；恢复期 `pg_controldata` 读出「database system was shut down at 2026-11-02 13:00:48 UTC」 | `ls -lT` + `pg_controldata` |
| 13:04:46–13:07:03 | pid 55452 **仍在正常回请求**；坏目录里 `pg_wal/…007` 最后修改 13:14:42，而这个进程从未登记过自己的 shutdown | `.serve.log` + `ls -lT pg_wal` |

⇒ 13:00:48 有一份实例把这份簇**干净关闭**了，另一份从 12:59:42 起就在写它、一直写到 13:14:42。
**一份簇不可能既「已 shut down」又「正在被写」**——这就是两个写者重叠约 66 秒的直接证据。
起因是应用侧的重启脚本 `kill` 之后 `sleep 2` 就 spawn 新实例。

**坏的形状与原先那句预测不同**：[apps.ts:57](../../modu-server/src/apps.ts#L57) 写的
「PGlite 同目录双开会死锁」讲的是**同一进程内**两个应用指向同一 dataDir（配置校验期就报 problem，
那道守卫仍然有效、仍然必要）。**跨进程**双开实测不是卡住：新起的实例在 open 期直接
`[modu-server] 启动失败： Aborted()`，而已经写坏的 WAL 不会随进程退出复原——
下一次打开报 `LOG: invalid record length at 0/7370C58: expected at least 24, got 0`，
即 checkpoint LSN 落在一段**全零**的 WAL 上：两份实例各自维护写入位置、往同一个 WAL 段落字节，
后完成 shutdown 的那一份把 `pg_control` 写成自己的口径，于是恢复时必读的那条 checkpoint 记录
从来没被任何一份写过。**PGlite 不自愈，也不拒绝第二次 open**：它的 `postmaster.pid` 第一行是写死的
`-42`、第二行是 `/pglite/data`，既不标识 OS 进程也不互斥——跨进程互斥只能平台自己做（见上面「接口留在这里」）。

**关停时长不可预测，所以任何固定 sleep 都不安全**（这条决定编排怎么写）：同一台机器上，
目录健康且空闲的实例从 SIGTERM 到「端口 + dataDir 句柄全释放」实测 ≤1 秒；事故那晚实测约 68 秒
（它当时在跑调度内的命令）。trend 侧已把 `scripts/serve.sh` 改成**按端口与数据目录两路找持有者、
轮询到句柄真的释放才起新实例，150 秒不放手就拒绝启动**（宁可起不来，也不双写）。

### 坏 dataDir 的恢复路径（2026-11-03 实测可用，六步）

平台侧要能说出这条路，否则「单写者假设」失效时用户只有重装一条路。步骤与实测到的坑：

| 步 | 做什么 | 实测要点 |
|---|---|---|
| 0 | 坏目录整份复制保留，别原地改 | 任何一步失败都要能退回原样；本次保留为 `.modu/.data/app-corrupt-20261103T0944` |
| 1 | `docker run postgres:18 … pg_controldata <dir>` | 读 checkpoint / REDO / 簇版本。**不能**用本机原生 PG 起这份簇：PGlite 0.5.13 内嵌 PostgreSQL 18.6 编译时**未开** `USE_FLOAT8_BYVAL`（`pg_controldata` 里 `Maximum data alignment: 8`、`Float8 argument passing: by reference`），macOS 原生 PG 是开的，直接 serve 报「database files are incompatible with server」 |
| 2 | 同一镜像里跑 `pg_resetwal` | 三个拒绝：容器内以 root 跑要 `--user 999:999`；目录里还有 `postmaster.pid` 时拒绝（先移走）；**必须带 `-f`** |
| 3 | `pg_resetwal -f <dir>` | 之后 `pg_controldata` 的 checkpoint 变成 `0/9000028`，`Float8 … by reference` **保持原样**（resetwal 不改编译口径，所以随后仍只有 PGlite 能开这份簇） |
| 4 | 用 **PGlite 自己**重新打开该目录，逐表导出 JSON | 只有它能读自己编译口径的簇；本次 25 张表导出到 `.modu/.backup/rescue-20261103/modu_app/*.json` |
| 5 | 切目录 → 起 serve → 立刻 `modu backup` | `mv app app-corrupt-<时间戳>` + `cp -a <恢复目录> app`；快照落 `.modu/.backup/modu-2026-11-03_01-47-12.modubak`（12.7 MB + 清单） |

**丢了什么**：WAL 尾部未 checkpoint 的事务。恢复后 live 库逐表行数与第 4 步导出**完全一致**
（`snapshot` 127 / `verdict` 4080 / `trade` 4 / `position` 3 / `instrument` 24 / `cost_ledger` 160），
本次没有二次丢失——**但这是损坏点恰好落在最后一个 checkpoint 之后，不是这条路径的保证。**

**`modu backup` 的口径由此改了一句**：事故前该项目的 `.modu/.backup/` 里只有 DSL 配置备份
（`rules.json-*` / `commands.json-*`），**库级快照一次都没跑过**——唯一那份 `.modubak` 是恢复之后产的。
配置的备份可以从 git 复原，业务表不行，所以 `O.backup` 那条主张的边界要按数据目录写，
不按「有没有 `.backup/` 目录」写（见 [platform-capability-matrix.md](platform-capability-matrix.md) 的 O.backup 行）。

**登记为欠账**：第二个进程跨进程 open 同一 dataDir 时应 **fail-fast 拒绝并说清是谁持有**
（把「禁止项」变成拦得住的事），已登记在
[roadmap §9 第 9 项](relations-aggregation-forms-roadmap.md)。解除单写者假设本身仍是 §11 的明确不做。

## 验收标准

- [x] `npm run verify:server` 全绿（26 项；产物态固定 MODU_NATIVE=off，兼作 TS 兜底 ≡ native 对拍，L164）
- [x] `npm run verify:binary` 全绿（60 项，三平台产物齐全时；原生 darwin-arm64 实测启动 + hub/MCP 子命令）
- [x] `npm run verify:native` 全绿（1698 项 parity；核心层首块下沉）
- [x] `npm run verify:hub` 全绿（15 项；hub 并入 modu 可执行后）
- [x] `npm run check:boundaries` 0 违规
- [x] 全仓 `npm run typecheck` 0 错误
- [x] 打包机不再需要 `~/workspace/workflow` 仓库（仓库内已无 `file:` 依赖）
- [ ] 三平台二进制包出齐（linux-x64 / win-x64：需具备外网的打包机跑 `build:binary all`；`.node` 的三平台 cargo 产物同批）+ 目标平台运行时实测
      （L164 后：win32 产物不再内嵌异平台绑定、运行期 TS 兜底**能跑**，但**原生内核仍缺**，目标平台实测仍待做）
- [ ] 核心层下沉完成：server 生产切换走 native（auth.ts 经 nativeKernel 接 @modu/native，带 TS 兜底）+ 生成内核下沉（📋）

## 差距与后续路线

> **推进顺序（2026-10-31 拍板）：② hub 合并 → ⑤ 核心层 Rust 下沉 → ① 三平台包 → ③ license；
> ④ V8 字节码过渡层弃用（理由见分层决策表）。**

1. **单文件二进制**：✅ 选型 2026-10-30 拍板——**bun compile 起步、Node SEA 兜底**（bun 1.3.14 已在本机
   验证全链路，内嵌资产通道见坑 4）。剩：三平台包出齐（需外网打包机）+ linux/win 目标平台实测。
2. **hub 合并**：✅ 2026-10-31 落地——`modu` 单一可执行文件（`dist/modu.mjs` / `dist/bin/modu-<platform>`），
   子命令 `serve`（服务端命令管道，缺省）/ `hub`（本地运行 hub）；`scripts/modu-hub.mjs` 并入
   `modu-server/src/hub.ts`，安全纪律（窄例外 4）原样保留，`verify:hub` / `verify:logic`（hub MIME 静态断言）
   / `verify:server` / `verify:binary` 全部随迁。
3. **license/激活**：✅ 离线基线落地（2026-10-31）——Ed25519（`license.rs`：generate/sign/verify 三入口，
   私钥只在签发侧）；server 启动钩子（`MODU_LICENSE_FILE` + `MODU_LICENSE_PUBLIC_KEY[_FILE]`，
   `MODU_LICENSE_STRICT=1` 拒启、缺省告警）；操作流程见 [deploy.md](../deploy.md) §5。在线激活/吊销 📋。
   操作指南：[deploy.md](../deploy.md)。
4. **核心层下沉**：✅ 首批完成（2026-10-31）——data_scope filter builder（含 **server 生产切换**）+
   生成内核（grow.rs）+ license 校验。napi-rs `.node` 已随 dist 与 bun 二进制双通道分发
   （dist 复制 + `$bunfs` import attribute 内嵌）。剩余：三平台 `.node` 交叉产物（随三平台包同批）。

## 与既有决策的关系

- [studio-scope.md](studio-scope.md) §1a（Electron 取舍）：本文件不改它——桌面壳仍以「分发判据出现」为前提；
  若将来做壳，壳只是 WorkspacePort 的 desktop 适配器，加载同一份 studio 产物。
- [backend-reuse-and-permission.md](backend-reuse-and-permission.md) 方案 B 的「复用其包」自收编起指向
  仓库内 `@modu/persistence` / `@modu/providers`。
- 铁律 1/4/6 不受影响：产物只是**运行形态**，配置仍只存 modu 自有存储，spec 仍是明文可 diff 产物。
