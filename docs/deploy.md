# MESA 部署指南（deploy）

> 定位：**操作手册**——交付物清单、构建矩阵、安装步骤、运行形态、license 流程、升级与排查。
> 需求与决策（威胁模型/分层/坑记录）见 [deployment.md](requirements/deployment.md)；纲领见 [AGENTS.md](../AGENTS.md)。
>
> **命名口径（0.8.0 起）**：基础版对外发布统一为 MESA——npm 包 `mesa-platform` + 三平台包、主命令 `mesa`、环境变量 `MESA_*`。
> 文档中旧段落里的 `modu-platform`、`modu` 命令、`MODU_*` 环境变量与 `.modu/` 项目目录均为历史/内部兼容标识。
> 新版本 `mesa-platform` 只提供 `mesa` 命令（不再提供 `modu` 别名），旧 `modu-platform*` 包停止发新版本；
> 环境变量请写 `MESA_*`（`MODU_*` 仍被兼容读取，`MESA_*` 优先），新部署与新脚本统一按 `mesa` 口径书写。

---

## 1. 交付物总览

| 交付物 | 路径 | 形态 | 适用 |
|---|---|---|---|
| **bundle 产物** | `modu-server/dist/`（modu.mjs + wasm/data/绑定/casbin vendor） | 目录，Node 24 直跑 | 有 Node 环境的客户机；与二进制同源（行为等价由 `verify:server` 守护） |
| **单文件二进制** | `modu-server/dist/bin/mesa-<platform>` + `modu-mcp-<platform>` | 双产物单文件（内嵌 PGlite/MBEL wasm、Rust 原生绑定、casbin；modu-mcp 含 MCP stdio 服务，无原生绑定依赖） | 私有化交付首选；mesa：`serve` / `hub` 子命令；modu-mcp：外部 agent 接入 |
| **原生内核** | `packages/native/<platform>-<arch>/index.node` | .node（数据范围 + 生成内核；license 签发/校验助手，规范校验已迁 contracts） | 二进制内已内嵌；独立分发仅调试用 |
| **workbench 前端** | `modu-workbench/dist/` | 静态目录（hub serve / 反代） | 随项目运行；**不含 sourcemap**（L146：map 是完整源码，永不出网——构建关闭 + 静态层 `isStaticBlocked` 双保险） |
| **驾驶舱前端** | `modu-cockpit/dist/` | 静态目录（`modu cockpit --dist` 单进程起，只绑 127.0.0.1） | 实施者本机评审用；不是客户交付物 |
| **项目目录** | `<project>/.modu/` | 明文 JSON（铁律 4：可校验可 diff） | 客户数据，**不混淆不加密** |

## 2. 构建矩阵（打包机要求）

打包机需要：**Node ≥ 24**（原生 TS）、**Rust toolchain（cargo，crates.io 直连可达）**、**bun**（单文件二进制）。
跨平台二进制（linux/windows）需 bun CDN 可达（受限网络见 §8）。

```bash
npm install                      # workspace 链接
npm run build:native             # cargo build --release → packages/native/<platform>-<arch>/index.node
npm run build:server             # esbuild bundle+minify → modu-server/dist（含全部资产与绑定）
npm run build:binary             # bun compile 双产物 → dist/bin/mesa-<platform> + modu-mcp-<platform>（原生目标）
npm run build:binary all         # 三平台（需外网：bun 交叉编译要先下载目标运行时）
npm run build:cockpit            # 驾驶舱前端 dist（可选，仅评审用）
npm run build:workbench          # workbench 前端 dist
```

### 2.0 版次（edition）：社区版物理不含企业码（2026-11-18，见 docs/requirements/editions.md）

> ⚠️ **版次机制已冻结（2026-11-18）**：缺省 enterprise、永不构建社区版；本节命令仅作 licensing 预留，
> 改 seam/常量/版次机制时手动跑 `verify:edition-build`（已转按需）。未启用期间禁止把 `dist-community` 对外交付。

缺省不设 `MODU_EDITION` = **enterprise**，产物与历史完全一致。社区版按序构建（产物落 `*-community` 目录，不 clobber 上面的标准产物）：

```bash
MODU_EDITION=community npm run build:workbench   # → modu-workbench/dist-community
MODU_EDITION=community npm run build:server      # → modu-server/dist-community
MODU_EDITION=community npm run build:binary      # 同上两步后打包 → dist/bin/modu-<platform>（--edition community）
```

社区版裁掉的实现（system 管理面/ai/企业声明，拍板与边界见 editions.md §2/§3）由 `verify:edition-build` 守护：
两版自包含构建 + strings 实现标记断言 + serve 冒烟（`/health.edition`、登录、`FEATURE_DISABLED` 拒绝）。
`modu-mcp` 不裁；npm 包分版待商业发布立项。

## 2.1 终端浏览器要求（`business-logic.md` §12.1 要求「写入部署要求」的那张表）

MBEL 依赖 **JS String Builtins** 提案（`builtins: ["js-string"]`），这是硬门槛：内核是 wasm，
没有它内核加载不起来，**不是性能差异而是不可用**。

| 环境 | 最低版本 | 状态 |
|---|---|---|
| Chrome / Edge | 130+ | 交付前用 `verify:browser` 实测内核加载 |
| Firefox | 134+ | 同上 |
| Safari | 18.4+ | 同上 |
| Node（服务端/打包机） | 24 | 已实测（`verify:logic` 每轮都跑真 wasm） |
| Deno | 2.9.6+ | 上游 spike 已实测，非交付形态 |

两条纪律：

1. **不做 JS 降级**。静默降级就是 `business-logic.md` §3.2.0 那个「条件恒为真」事故的翻版——
   一条算子在某台机器上有效、在另一台上恒真，是实施现场最难查的问题。
2. **启动即检测、失败即明说**：内核加载失败要给出「版本不足」的可读错误，不许退化成空白页或
   「取数失败」。客户机的浏览器版本是交付前置条件，写进验收清单（§7）。

## 3. 运行形态（三种，行为一致）

```bash
# A. 源码态（开发）
npm run dev:server                                   # = modu serve（Node 24 原生 TS）
node modu-server/src/cli.ts hub --project ../my-shop # hub

# B. 产物态（有 Node 24 的客户机）
node modu-server/dist/modu.mjs                       # serve（缺省子命令）
node modu-server/dist/modu.mjs hub --project ../my-shop

# C. 二进制态（推荐交付形态，零依赖）
./mesa-darwin-arm64 serve                            # 服务端命令管道 + 数据代理 + 认证
./mesa-darwin-arm64 hub --project ../my-shop --dist /opt/mesa/workbench-dist
```

| 子命令 | 端口（缺省） | 职责 |
|---|---|---|
| `serve` | 5190（`VITE_PORT_SERVER`） | 命令管道（`POST /api/cmd/:name` 唯一写控制器）· 认证（JWT）· 数据代理（权限/ACL/字段/租户/范围下推）· 参数表 · 导入 · 重放 |
| `hub` | 3300（`--port` / `MODU_HUB_PORT`） | 静态 serve workbench 产物 + 只读 `GET /__modu/config`（窄例外 4：只绑 127.0.0.1、Origin 校验、无写端点） |

### 3.0 项目打包（`mesa package`）

类似 `mvn package`：把当前 MESA 项目打成**纯净部署包**，缺省落到 `<项目>/target/`，产物本身就是一个可直接运行的项目目录。

```bash
mesa package                       # 在项目目录里：打包到 ./target/
mesa package --project examples/shop [--out <目录>] [--json]
mesa serve --project target        # 部署机上直接跑（先 mesa check 已通过）
mesa hub --project target --port 3300
```

- **只带运行期需要的配置**：`.modu/` 下的配置、specs、seeds、templates、scripts、connectors、extensions、logic 等，以及 `datasources.json` 里 `jsondir` 声明的相对数据文件。
- **不带开发期/运行态垃圾**：`.modu/.data`、`.backup`、`.release`、`.secrets`、`audit`、`attachments`、`logs`、`mcp`、`proposals`、`tests`、`workitems`、`verify-logs`、`ai.json`、`demo-login.json`、`apps.json`、`envs.json`、`releases.json`、锁文件，以及项目根下的 README/文档、`packs/`、`.git`、`node_modules`、`target/` 等。sourcemap（`*.map`）一律不进包。
- **打包前自检**：复用 `mesa check --project` 的同一套校验；有 error 直接拒绝打包（铁律 4）。
- **纯净重置**：每次打包先清空输出目录，避免上一次的残留混进部署包。`--out` 不能是项目目录或其父目录。
- 产物附带 `mesa-package.json`（项目 id/标题/时间/版本/文件数），方便部署时核对。

### 3.1 MCP 接入（外部 agent）

**MCP 本体在 MESA Pro**（`mesa-mcp`，stdio JSON-RPC）——2026-11-28 起 base 不再产出 `modu-mcp-<platform>`
双二进制；base 的 `modu mcp` 只做指路（退出 1，提示安装 MESA Pro）。客户端配置用 `mesa-mcp`：

```jsonc
// MESA Pro（mesa-mcp；npm i -g mesa-pro 或私有产物安装后同名命令可用）
{ "command": "mesa-mcp",
  "env": { "MODU_PROJECT_DIR": "/opt/modu/projects/my-shop" } }

// 仓库态调试：直接跑 mesa-pro 检出里的 MCP 入口
{ "command": "node",
  "args": ["/path/to/mesa-pro/src/mcp/cli.mjs"],
  "env": { "MODU_PROJECT_DIR": "/opt/modu/projects/my-shop" } }
```

> 旧配置里的 `modu-mcp-windows-x64.exe` / `modu-mcp-linux-x64`（base 并排二进制）**已不存在**，
> 指向它只会启动失败；改用上面的 `mesa-mcp`。

| 开关 | 作用 |
|---|---|
| `MODU_PROJECT_DIR` | 绑定项目目录（也可从 cwd 向上找 `.modu/project.json` 自动命中） |
| `--allow-apply` / `MODU_MCP_ALLOW_APPLY=1` | 显式开启 `spec_apply` 直写（缺省提案制，铁律 4）；二进制态直接跟在命令后 |
| `MODU_MCP_HTTP_PORT` | 只读提案 sidecar 端口（缺省 3218，仅绑 127.0.0.1、Origin 校验）；`modu mcp --http-port <n>` 等价 |

**载体能力边界**：`project_build` / `project_serve` / `preview_spec` 是**仓库态限定**工具——
二进制/npm 态会明确拒绝（不假成功），运行用 `modu hub --project <目录>`、发布打包用仓库态
`npm run project:build`。`project_create` 的「拒绝平台仓库内部」护栏只在仓库态生效。
详见 [cli-surface.md §14.1](requirements/cli-surface.md)。二进制态敲 `modu mcp` 会被指路到 MESA Pro 的 `mesa-mcp`（退出 1）。

## 4. 客户内网安装（私有化交付步骤）

1. **交付包**（打包含）：`modu-<platform>` 单二进制（或 `dist/` 目录）、`modu-workbench/dist/`、项目目录 `<project>/`、本指南；MCP 能力随 MESA Pro 的 `mesa-mcp` 单独交付。
2. **目录布局**（示例，linux）：

```
/opt/modu/
├── bin/mesa-linux-x64          # 单文件二进制
├── workbench-dist/             # workbench 前端
├── projects/my-shop/           # 项目目录（.modu/ 明文 spec）
├── licenses/my-shop.license    # license 文件（§5）
└── keys/my-shop.pub            # 公钥（base64，32 字节）
```

3. **启动**（systemd 示例）：

```ini
[Service]
WorkingDirectory=/opt/modu
Environment=VITE_PORT_SERVER=5190
Environment=MESA_PROJECT_DIR=/opt/mesa/projects/my-shop
Environment=MESA_LICENSE_FILE=/opt/mesa/licenses/my-shop.license
Environment=MESA_LICENSE_PUBLIC_KEY_FILE=/opt/mesa/keys/my-shop.pub
ExecStart=/opt/mesa/bin/mesa-linux-x64 serve
Restart=on-failure
```

> 公钥也可用 `MODU_LICENSE_PUBLIC_KEY`（base64 串）直接内联；`*_FILE` 变体适合密钥管理制度。

4. **运行期网络承诺**：server/hub 只绑 `127.0.0.1`，运行期零外网（集成调用按项目 spec 显式声明，凭据走引用名 + 服务端 env 解析，永不下发前端）。
5. **防火墙**：hub 是本机服务，不对公网暴露；多机部署经反代（server 5190 按 IAM 鉴权暴露）。

## 5. license（离线基线，Ed25519）

### 5.1 密钥对（签发侧，操作员本机一次性）

```bash
node -e 'import("@modu/native").then(n => console.log(n.licenseKeypairGenerate()))'
# → { publicKey: "…base64…", privateKey: "…base64…" }
# privateKey 存签发侧保险库；publicKey 随交付包进服务端配置。私钥永不进仓库/交付物。
```

### 5.2 签发

```bash
node -e 'import("@modu/native").then(n =>
  console.log(n.licenseSign(
    JSON.stringify({ customer: "客户名称", issuedAt: new Date().toISOString(), expiresAt: "2027-12-31T00:00:00.000Z" }),
    process.argv[1]
  ))
)' "$PRIVATE_KEY" > my-shop.license
```

载荷形状：`{ customer, issuedAt, expiresAt? }`——`expiresAt` 为 RFC3339（`new Date().toISOString()` 同构），缺省视为不过期；后续可扩展 `features`。

### 5.3 服务端校验

- 设 `MODU_LICENSE_FILE` 即启用：启动时验签（形状 → 签名 → 过期三道），结果打印到启动日志；
- `MODU_LICENSE_STRICT=1`：无效 license **拒绝启动**（缺省只告警，便于本地开发）；
- 公钥：`MODU_LICENSE_PUBLIC_KEY`（base64 串）或 `MODU_LICENSE_PUBLIC_KEY_FILE`。

### 5.4 续期/轮换

签新 license 文件 → 替换 `MODU_LICENSE_FILE` 指向 → 重启。换密钥对 = 换公钥配置 + 全量重签。

## 6. 升级

1. 新二进制/产物替换（`modu-<platform>` / `modu-mcp-<platform>` 单文件整体替换即可）；
2. spec 兼容由铁律 4 保证（明文 JSON + `npm run modu:validate` 校验；升级前跑 `npm run modu -- test <项目目录> --report`）；
3. 数据无迁移负担：命令数据在项目自有库（PGlite，随项目目录），schema 变更走 core 迁移；
4. 回滚 = 换回旧二进制（license/项目目录与二进制解耦）。

### 6.1 IAM 授权数据源（`file` | `db`）· 卷与新鲜度

授权数据源在 `<项目>/.modu/project.json` 二选一（[iam-dual-source.md](requirements/iam-dual-source.md)）：

```jsonc
{
  "iam": {
    "source": "db",              // "file"（缺省，行为与旧版完全一致）| "db"
    "dsnRef": "MODU_IAM_DSN",    // 可选：env 引用名；缺省用本地骨架库 .modu/.data/system
    "pollMs": 1000               // 可选：db 模式轮询间隔（毫秒，下限 250）
  }
}
```

| 关注点 | `source=file`（缺省） | `source=db` |
|---|---|---|
| 授权落点 | `.modu/iam.json`（配置进镜像） | 骨架库 `modu_iam_state`（数据进卷；DSN 时在外部库） |
| 更新方式 | 改文件即热生效（statSync 即时） | 端点/CLI 写库后：同进程即时；**跨进程 CLI（DSN）秒级（= pollMs）** |
| 容器升级 | iam.json 随镜像走 → 升级会覆盖授权变更 | 授权随 `.data` 卷存活 → 升级不丢 |
| CLI 改授权 | serve 运行中也可以（写文件） | **serve 运行中本地 dataDir 被锁拒绝**（PGlite 单写者）→ 先停 serve，或 `--dsn` 指向外部库 |
| 备份 | 写前 `.modu/.backup/iam-*.json` | 同左（格式完全一致，可人工回执） |

运维要点：

1. **切到 db 是一次性动作**：`project.json` 加 `iam.source=db` 后，首次启动若无表且有 `iam.json`，
   会把文件**校验通过后**导入为种子（日志 + 审计 `iam.bootstrap.db`）；文件保留但运行期不再读。
   表已存在（哪怕为空）时**不会**自动导入——用 `modu admin iam migrate --into db` 显式迁移。
2. **防漂移**：`source=db` 且 `iam.json` 仍存在时，启动日志与 `modu check` 都会警告「运行期未使用」。
   两份并存只认 source 声明的那份，没有合并语义。
3. **容器卷建议**：`source=db` 且用容器时，`.modu/.data` 必须是**具名卷**（见 §10.2）——
   授权与口令同库同备份策略；`.modu/iam.json` 可以继续随镜像存在（作为一次性的种子/回滚参考），
   但不要再把它当作运行期授权去手改。
4. **DSN 纪律**：`dsnRef` 只写**环境变量名**，值从运行环境注入（`MODU_IAM_DSN=postgres://…`），
   project.json 进 git 不带密钥。跨进程写库（CLI 带 `--dsn`）的生效窗口是轮询间隔，排障时不要误判为「没生效」。
5. **`MODU_IAM_SOURCE=file|db`** 只是排障用的一次性覆盖（与 `MODU_HUB_SERVER` 同语义），不进部署主线。
6. 回退到文件模式：`modu admin iam migrate --from db --out <路径>` 导出 → 改 `iam.source=file` → 重启 serve。
   口令不随迁移：迁移后逐个 `modu admin credential set --project <目录> --username <用户名>`。

## 7. 交付前验证清单（打包机上全绿）

| 门禁 | 断言 |
|---|---|
| `npm run verify:native` | TS 语义源 ↔ Rust 原生镜像逐例相等（数据范围 + 生成内核 + license） |
| `npm run verify:server` | bundle 可启动/与源码行为等价/无 sourcemap/独立于 node_modules |
| `npm run verify:binary` | 三平台文件头 + 原生单文件启动（serve/hub）/行为抽查 |
| `npm run verify:scope` / `verify:runtime` | 数据范围五档矩阵 / server 运行时全链路 |
| `npm run verify:logic` / `verify:dsl` / `check:boundaries` | 业务契约 / DSL 用例 / 架构边界 |

## 8. 已知边界（诚实声明）

1. **跨平台二进制**：bun 交叉编译需先从 bun CDN 下载目标运行时——受限网络打包机不可用；linux/windows 产物须在具备外网的打包机出（`build:binary all`），且**运行时行为需在目标平台实测**（文件头校验已自动化）。
2. **`.node` 三平台产物**：与三平台二进制同批出（cargo 交叉/目标机构建）。
3. **菜单组排序**：ICU zh collation 用「含汉字者在前 + 同类码点序」近似；两个互不相同的纯汉字组名之间按拼音与按码点可能不同（真实域 group = ASCII schema 名 + "系统管理"，无此输入）。
4. **license 为离线基线**：在线激活/吊销列表 📋；严格模式（拒启）需显式开启。
5. **casbin 双通道**：Node 走 CJS vendor（lib/esm 有 AwaitLock 互操作缺陷）；bun 二进制走 esbuild alias 内联的 CJS 副本——两条通道行为一致（verify:scope/verify:binary 双向覆盖）。
6. **二进制不是加密容器（L146 阶段 2 实测结论）**：JS 产物的字节码化在本版本**不提供提取保护**——bun 1.3.14 `--bytecode`（缺省 cjs 因顶层 await 报 `Unexpected .`；`--format=esm` 可编译且功能完好，已实测 serve/登录全链通）但**明文源码与字节码共存**：最小样本（一个 `console.log`）编译后 `strings` 仍命中，完整 bundle 的明文特征串计数与不加 bytecode 完全相同。因此**构建不加 `--bytecode`**（只有体积 +23% 与潜在启动开销，无保护收益）。诚实口径：**确定性的攻击者仍可从二进制提取 JS 产物并逆向**；提高门槛的手段已用尽——生产 sourcemap 关闭（§1a）+ 静态层拒 map（§1b）+ vendor map 剥离。真正需要保护的是数据范围过滤与生成内核，**住在 Rust**（`@modu/native`，verify:native 守 parity）；license 验签用的是公钥、不是机密，其规范实现已迁 contracts（Node crypto），native 只保留签发/校验助手；IAM/审计/迁移属业务编排，明确不再下沉（收益/成本不称）。bun 未来版本若 bytecode 真正剥离源码，重跑本实验（`bun build dist/modu-embed.mjs --compile --bytecode --format=esm …`）再评估。
7. **sourcemap 出网双保险**：构建关生产 map（workbench/cockpit `build.sourcemap:false`）+ 静态层 `isStaticBlocked` 拒绝（hub `resolveStatic` 与 serve 形态 A 同一条判定，verify:hub 用诱饵文件断言 404）。线上排障靠日志与 chunk 级定位，不需要 map。

## 9. 故障排查

| 症状 | 根因与处置 |
|---|---|
| `@modu/native 原生绑定缺失` | 先 `npm run build:native`；产物内缺 `<platform>-<arch>/index.node` → 重跑 `build:server` |
| `license 无效：签名验证失败` | 公钥与签发私钥不配对 → 核对 `MODU_LICENSE_PUBLIC_KEY` |
| `license 无效：license 已过期` | 换发新 license（§5.2）或临时去掉 STRICT（不推荐） |
| 端口占用 | 启动即失败并带可操作提示（绝不顺延端口——AGENTS.md 端口纪律）；换 `VITE_PORT_SERVER` / `--port` |
| 系统管理页一直转圈（hub 形态） | hub 静态服务 `.wasm` 必须回 `application/wasm`（已内置）；若自建反代需显式配 MIME |
| `MODU_AUTH_DISABLED=1` 警告 | 认证逃生口开着——仅限本地开发/测试，交付环境必须关闭 |
| 二进制启动报 `Cannot find package` | 交付包不完整：单文件应零依赖；出现该错说明用的是旧产物 → 重跑 `build:binary` |
| 容器起来了、页面打不开（连接被拒） | 容器内绑了 `127.0.0.1`（容器回环宿主不可达）→ 确认 `MODU_BIND_HOST=0.0.0.0`；或宿主端口没发布 |
| 容器里页面能开、数据与命令全失败 | hub 与 serve 跨源且没白名单 → 补 `MODU_CORS_ORIGINS=http://127.0.0.1:<hub 宿主端口>`；再查 `MODU_HUB_SERVER` 是否误写成容器端口 5190 |
| 容器启动即 `EACCES`/`permission denied`（`.modu/.data`） | 卷属主不是 `node`：用**具名卷**（首次挂载继承镜像属主），别用宿主目录绑定挂载；非要绑定时加 `user: "${UID}:${GID}"` |
| 页面打不开 / 每个请求 500，日志 `请求处理失败 … connect failed: Connection refused` | 常驻进程继承了编辑器/Agent 注入的 fs shim（`NODE_OPTIONS=--require …node-language-shim.cjs`），文件读被转发给一个只活在单次会话里的 broker，会话结束即断。`npm run apps -- stop/start --only <app>` 启动器已剥离该注入（`scripts/lib/agent-env.mjs`）；自行 `node cli.ts hub` 时手工剥：`env -u NODE_OPTIONS -u CODEBUDDY_BROKERED_FS_HOOK_ENABLED node …` |
| 服务莫名消失（进程不在了、curl 返回 502 `upstream connect failed`） | 先 `lsof -nP -iTCP -sTCP:LISTEN` 看端口有没有人听——**别只看 curl 状态码**，本机若有 `HTTP_PROXY` 会替访问回 502，看起来像「服务在但不健康」。请求处理异常已由 hub 兜底成 500（不再打死进程），仍消失则查 `logs/<app>-hub.log` 末尾 stack |

## 10. Docker 容器发布（hub + serve 合一）

> 定位：**容器形态**的构建与运行。它与 §3 的三种运行形态**行为等价**——同一份 `dist/modu.mjs`，
> 只是换了进程外壳；配置怎么读、数据落哪、认证怎么走都不变。

### 10.1 为什么是一个镜像两个角色

`serve`（命令管道 / 认证 / 数据代理）与 `hub`（workbench 静态壳 + 只读配置端点）本来就是
**同一个产物的两个子命令**。拆两个镜像只会让「版本对齐」多一处出错机会：hub 用的壳与 serve
用的服务端一旦不同批，最常见的事故是「页面是新的、接口是旧的」而两边都自认为正常。

镜像里的角色由 `MODU_ROLE`（或第一个参数）选：

| 角色 | 命令 | 容器端口 | 作用 |
|---|---|---|---|
| serve（缺省） | `docker run … serve` | 5190 | 命令管道 / JWT / 数据代理 / 参数表 / 重放 |
| hub | `docker run … hub` | 3300 | 静态壳 + `GET /__modu/config`（只读） |
| 其余子命令 | `docker run … check --project /opt/modu/app` | — | 透传 `check` / `backup` / `restore` / `admin` / `release` … |

### 10.2 镜像内布局与三个卷

```
/opt/modu/
├── server/                     # modu-server/dist（modu.mjs + wasm + 原生绑定 + casbin）
├── modu-workbench/dist/        # hub 的默认静态目录（布局对齐源码态，hub 免 --dist）
└── app/                        # 应用层叠进来的项目目录（MODU_PROJECT_DIR）
    └── .modu/                  # 配置：随镜像走（可 diff、可回滚）
        ├── .data/              # ← 卷：PGlite（system + app 两套集群）
        ├── attachments/        # ← 卷：附件上传（mode:server）
        └── audit/              # ← 卷：审计 jsonl
```

**配置进镜像、数据进卷**是刻意的分工：`.modu/*.json` 是明文规范（铁律 4），进镜像才能按 tag
回滚；而 `.data` / `attachments` / `audit` 是有状态数据，挂卷才能在换镜像时不丢。

> `project.json#iam.source=db` 时，IAM 授权（`modu_iam_state`）也在 `.data` 卷里——
> 这正是 db 模式的动机：换镜像/升级不丢授权变更（见 §6.1）。

### 10.3 构建

```bash
docker build -t modu:0.1.0 .                    # 基础镜像（首次慢：npm ci + cargo 编原生绑定）
docker build -f docker/app.Dockerfile \
  --build-arg MODU_BASE_IMAGE=modu:0.1.0 \
  --build-arg APP_ID=shop \
  -t modu-app-shop:0.1.0 <构建上下文>            # 应用镜像（上下文由下面的脚本组装，别手搓）
```

镜像**架构跟随构建平台**（arm64 机器出 arm64 镜像）。要 cross-build：

```bash
docker buildx build --platform linux/amd64 -t modu:0.1.0 .
```

受限网络（docker.io / crates.io 不可达）用构建参数换镜像站，Dockerfile 不用改：

```bash
docker build \
  --build-arg NODE_IMAGE=docker.m.daocloud.io/library/node:24-bookworm-slim \
  --build-arg RUST_IMAGE=docker.m.daocloud.io/library/rust:1-bookworm \
  -t modu:0.1.0 .
```

> 镜像里**没有** `# syntax=docker/dockerfile:1.7` 这类 frontend 引用：那行会让 BuildKit 先去
> pull 一个 frontend 镜像，在只有内网镜像站的打包机上直接构建失败。本文件用到的语法内置前端全支持。

### 10.4 应用侧自动发布（推荐路径）

不要手写 `docker build`：构建上下文必须**排除** `.modu/.data`（本机数据，可能几百 MB 且是别人的）
与 `.secrets/`（凭据），手工复制一定漏。走脚本：

```bash
npm run docker -- build   --project examples/shop     # 基础镜像（缺则先建）+ 应用镜像
npm run docker -- compose --project examples/shop     # 生成 <项目>/.modu/.release/docker/compose.yml
npm run docker -- up      --project examples/shop     # 上面两步 + docker compose up -d
npm run docker -- ps|logs|down --project examples/shop
npm run docker -- examples --only shop,leave          # examples 下批量出镜像
```

发布静态包时顺带出镜像：

```bash
npm run project:build -- --project examples/shop --docker
```

> 两条路径的产物**不通用**：`project:build` 的 `dist/` 把配置内联进 HTML，是「不需要进程」的形态；
> 容器跑的是 hub/serve 进程，读的是项目目录。混用会得到「容器起来了但读的是旧配置」这种最难查的错。

### 10.5 运行与端口纪律

```bash
# 单应用（脚本生成的 compose 就是这个形状）
docker compose -f examples/shop/.modu/.release/docker/compose.yml up -d   # hub :3300 / serve :5190

# examples 全量（每个示例 hub 331x / serve 521x，互不打架）
npm run docker:examples -- build shop
docker compose -f examples/docker-compose.yml --profile shop up -d        # http://127.0.0.1:3310
docker compose -f examples/docker-compose.yml --profile shop down -v
```

| 环境变量 | 缺省（镜像内） | 说明 |
|---|---|---|
| `MODU_BIND_HOST` | `0.0.0.0` | **只在容器里放开**；裸机缺省仍是 `127.0.0.1`（见下） |
| `MODU_PROJECT_DIR` | `/opt/modu/app` | 应用层叠进来的项目目录（hub 也用它，免 `--project`） |
| `VITE_PORT_SERVER` | `5190` | serve 端口 |
| `MODU_HUB_PORT` | `3300` | hub 端口 |
| `MODU_HUB_SERVER` | 空 | 注入前端的 serve 地址，**必须写宿主映射端口**（例 `http://127.0.0.1:5210`） |
| `MODU_CORS_ORIGINS` | 空 | hub 与 serve 不同源时必须填 `http://127.0.0.1:<hub 宿主端口>` |
| `MODU_JWT_SECRET` | 空 | **生产必填**：不给则每次重启换进程内随机密钥，令牌全部失效、多副本之间也不互通 |
| `MODU_LICENSE_FILE` / `MODU_LICENSE_PUBLIC_KEY_FILE` | 空 | 凭证文件挂卷只读进容器，别打进镜像 |
| `MODU_AUDIT_SINK` | 有库时 `both` | 管理审计（附件 / IAM）落点：`file` 只写 `.modu/audit/admin.jsonl`、`db` 只写 `modu_sys_audit`、`both` 双写（`eventId` 对账）；`db`/`both` 无库句柄会拒绝而不是静默降级 |

**绑定纪律**（AGENTS.md 窄例外 4 ① 的容器条款）：容器内**必须**绑 `0.0.0.0`——容器里的回环
是容器自己的命名空间，宿主连不上，这是「容器起来了但页面打不开」的头号原因。放开边界的办法
不是「小心一点」，而是**宿主侧端口发布只写 `127.0.0.1`**：

```yaml
ports:
  - "127.0.0.1:3310:3300"     # ✅ 只有本机能连
  - "3310:3300"               # ❌ 等价于 0.0.0.0:3310，同网段都能进（verify:docker S5 会拦）
```

要对外，就让外部流量经反代打到 **serve**（按 IAM 鉴权），hub 保持本机访问：hub 的 Origin 校验
只认本机来源（窄例外 4 ③），把 hub 直接挂到公网域名下会被 403 挡掉——这是刻意的，不是配置漏项。
裸机设 `MODU_BIND_HOST=0.0.0.0` 仍是越界——服务端会在启动日志里告警。

### 10.6 升级、回滚与备份

```bash
docker compose -f … up -d --pull always        # 换新 tag 重建（卷不动，数据保留）
docker compose -f … down                       # 只停容器，卷保留
docker compose -f … down -v                    # ⚠ 连数据卷一起删（相当于删库）
docker run --rm -v modu-app-shop-data:/data … modu:0.1.0 backup --project /opt/modu/app --out /data/backup
```

回滚 = 换回旧 tag 的镜像；`.modu/*.json` 随镜像一起回滚，数据卷不回滚（升级前先 `backup`，见 §6 第 3 条）。

**模型结构变更（指向存量业务库前必读）**

`serve` 启动时会对 `.modu/models.json` 自动应用 safe 迁移（只增不减；drop / rename /
改类型永不自动执行）。对已有业务数据的库，启动期还会：

1. 先做**数据预检**：枚举外值 / 唯一索引重复值会让该步骤降级为 manual（不执行、不阻塞启动）；
2. 有结构变更且库非空时，先把项目库备份到 `.modu/.backup/modu-before-migrate-*.modubak`；
   备份失败则不执行本次变更（`MODU_MIGRATE_BACKUP=off` 可显式关闭自动备份）。

发布窗内的推荐动作：

```bash
modu backup --project /opt/modu/app                    # 1. 显式备份（卷/路径按部署）
modu model migrate --project /opt/modu/app --json      # 2. 维护窗内执行（会真实应用 safe 步骤）
# 3. 看输出：applied = 自动执行条数，manual = 破坏性/预检降级的 SQL（不会执行）
#    想预演就先对库副本执行——model migrate 没有 --dry，不会只报告不改库
# 4. 起服务后看日志：迁移前自动备份路径 + 预检降级原因
```

注意 `modu migrate` 是 **PageSpec 页面迁移**，不是 DDL 执行器；模型建表/加列用
`modu model migrate`。种子里的参考表重灌也需要显式声明
`{ "refresh": true, "rows": [ ... ] }`，默认只首次铺底、绝不覆盖已有数据。

大表（百万行级）在 DSN 模式下会自动走低锁 DDL：索引 `CONCURRENTLY`、枚举约束
`NOT VALID` + `VALIDATE`。PGlite 是单写者，没有并发写可阻塞，仍用普通语句。

### 10.7 门禁

```bash
npm run verify:docker                          # 静态断言（秒级，不需要 docker）
MODU_DOCKER_BUILD=1 npm run verify:docker      # 追加：真建镜像 + compose 起停 + hub/serve 探活
```

静态部分查的是纪律：运行期非 root、镜像 `MODU_BIND_HOST=0.0.0.0` 而源码缺省仍是 `127.0.0.1`、
entrypoint 三分支、`.dockerignore` 排除数据与凭据、compose 端口只发回环、每个 profile hub+serve
成对且数据挂卷、生成器产出的 compose 同款约束。真实构建按需跑——它要 docker 守护进程、外网
与几分钟，混进全量只会让人习惯性跳过。

## 11. 非容器一键启动（平台脚本）

> 定位：**不装 docker 也能一条命令把系统跑起来**。Docker 那条路（§10）要守护进程、要建镜像；
> 本机开发、实施同事的笔记本、临时演示机上，缺的往往只是「起一下」。
> 两条路共用**同一份**项目配置与数据，差别只在进程外壳（见 §11.4）。

### 11.1 一条命令

```bash
./start.sh                    # 缺省示例 shop：workbench 缺产物就先构一次，随后起 hub + serve
./start.sh shop               # 示例 id（端口与 examples/docker-compose.yml 对齐）
./start.sh --app trend        # 用 .modu/apps.json 里那条：端口/环境/密钥引用一并沿用
./start.sh up ../my-shop      # 任意项目目录（端口自动找空闲）
npm start                     # 等价入口；带参数用 npm start -- shop
```

Windows 用 `start.cmd`，macOS 可以在 Finder 里双击 `start.command`。三个入口都只是薄壳，
真正实现在 `scripts/modu-platform.mjs`。

### 11.2 子命令

| 命令 | 作用 |
|---|---|
| `up [目标…]` | 前置检查 → 合成清单 → 起 hub+serve → 打印地址（缺省开浏览器） |
| `down [目标…]` | 停（不带目标 = 全停；状态丢失时按清单端口兜底回收） |
| `restart [目标…]` | `down` + `up` |
| `status` | 端口 / pid / 健康 / 版本（`--json` 给机器读） |
| `logs [目标…]` | 补日志尾部；`--follow` 持续跟随（自己轮询，不依赖 `tail -f`） |
| `list` | 示例与本机清单的端口一览 |
| `doctor` | 前置自检：Node / 依赖 / workbench 产物 / 运行态可写 / 示例可发现 |

开关：`--hub-port N`、`--serve-port N`、`--open` / `--no-open`、`--rebuild`（强制重建 workbench）、
`--no-build`（缺产物直接报错，不构建）、`--all`（全部示例 + 清单条目，内存占用大）、`--dry-run`。

### 11.3 它替你做的三件事

1. **前置装配**：Node ≥ 24（serve/hub 直接跑 TS 源）、`node_modules`、workbench 产物
   （缺一次自动 `npm run build:workbench`）、JWT 密钥落盘。
2. **清单合成**：写出 `.modu/platform/apps.json`（apps.json 同形状），**端口显式钉死**——
   hub 靠 `MODU_HUB_SERVER` 拿到 serve 地址，端口留空就会注入不出后端，表现为「页面能开、命令全挂」。
3. **委托启停**：起停/健康等待/端口校验/孤儿回收全部交给 `scripts/modu-apps.mjs`，
   那份实现由 `verify:apps` 守着，这里不复制第二套。

### 11.4 与 Docker 形态的差别

| 维度 | Docker（§10） | 本机脚本（本节） |
|---|---|---|
| 进程 | 容器，非 root，独立命名空间 | 宿主 `node` 进程 |
| 数据 | 具名卷 | 项目目录 `.modu/.data`（同一份） |
| 端口 | 宿主 331x / 521x 映射容器 3300/5190 | 同址直接监听 331x / 521x |
| 配置来源 | 打进镜像（可按 tag 回滚） | 项目目录实时读（改了要重启） |
| 依赖 | 只要 docker | 要仓库 + `node_modules` + Node 24 |
| 隔离 | 强 | 无（共用宿主环境） |

端口刻意同址：两种外壳是同一套业务，地址一致才「照文档点开就行」。代价是**不能同时跑**——
同一项目再起第二个 serve 会被目录独占锁拒绝（这是设计，不是故障）。

### 11.5 纪律

- **只绑 `127.0.0.1`**：脚本不设 `MODU_BIND_HOST`，也不提供放开开关（要对外走反代，见 §4 第 5 条）。
- **显式端口被占用即失败**，绝不顺延（AGENTS.md 2.2 / 窄例外 4）：`down` 后再起，或换 `--hub-port`。
- **JWT 密钥只落文件** `.modu/platform/jwt.key`（0600），清单里写 `MODU_JWT_SECRET_FILE` 引用；
  值与 docker 形态一样不进版本库、不进日志。
- 运行态（清单 / 状态 / 日志）都在仓库根 `.modu/platform/`，该目录整体已 gitignore。

### 11.6 排障

| 现象 | 原因 | 处理 |
|---|---|---|
| `端口被占用（显式端口不顺延）` | 上次没停、或别的进程占着 | `./start.sh down`；`lsof -nP -iTCP:<端口> -sTCP:LISTEN` 看是谁 |
| `serve 启动超时` | 数据目录锁被占 / 配置非法 / 端口抢不到 | `./start.sh logs <目标>` 看现场；同项目不要与 docker 同时跑 |
| 页面能开但命令全挂 | hub 没拿到 serve 地址 | 看 `logs` 里「后端绑定」那行；清单被手改过就重跑一次 `up` |
| 重启后要重新登录 | 密钥文件被删 / 换了密钥（两种形态各一份） | 保持 `.modu/platform/jwt.key` 不变；跨形态切换时统一用同一个密钥 |
| 白屏 / 缺资源 | workbench 未构建 | `./start.sh doctor`；或 `./start.sh up --rebuild` |

门禁：

```bash
npm run verify:platform          # 静态 + dry-run：入口/绑定/端口纪律/密钥纪律/文档点名
node scripts/verify-platform.mjs --up   # 追加一次真实起停（建 PGlite 集群，十几秒）
```
