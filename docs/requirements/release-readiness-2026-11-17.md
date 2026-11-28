# 发布就绪度与路线图剩余项（2026-11-17）

> 状态：发布评估 · npm 已发布 `0.1.5`（`0.1.4` 因缺少 `modu version` 已弃用）。本文只记录本次实测与代码/文档可核对的事实；未执行的生产动作单独标注。

## 1. 本次发布流程实测

| 项 | 结果 |
|---|---|
| `verify:release` | 23 项通过 |
| `verify:server` | 25 项通过 |
| `verify:binary` | 51 项通过，三平台产物齐全 |
| `verify:npm` | 51 项通过（四包 pack + 干净目录安装 + 二进制态全链） |
| `release:manifest` | 6 个二进制、75 条能力 |
| `verify:release-manifest` | 版本/hash/Mach-O/ELF/PE 头一致 |
| `verify:all` | 64 道门禁通过 |

产物位置（构建产物，不进版本库）：

- `modu-server/dist/bin/`：darwin-arm64 / linux-x64 / windows-x64 主二进制 + MCP 二进制
- `npm/`：四包（主包 + 三平台包）
- `modu-server/dist/release-manifest.json`

**未执行**：生产密钥签名、制品上传/registry 发布、linux/windows 运行时实测、真实 Docker 镜像构建。不能把“头校验”冒充“目标平台运行通过”。

> **2026-11-17 发布结果**：npm 四包 `0.1.5` 已发布（`modu-platform` + 三平台包），`latest = 0.1.5`，干净目录 `npm install modu-platform@0.1.5` + `modu version` 实测通过。`0.1.4` 因缺少 `modu version` 已 `npm deprecate`，请勿使用。`0.1.3` 是更早的已发布版本，不能覆盖。
>
> 离线清单已用**开发签名**签署：私钥 `~/.modu/release-dev-key.json`（0600，仓库外），公钥 `modu-server/dist/release-manifest.pub`，签名 `modu-server/dist/release-manifest.json.sig`；开发签名只用于内部验收，不作为公开信任根。

> **npm 发布不使用本仓库的 Ed25519 签名**：npm 自身有包完整性（`dist.integrity`）、账号 2FA 与 registry 权限；可选 `npm publish --provenance`（CI OIDC）做来源证明。`release-signature` 只用于**不走 npm 的二进制/离线包/Docker 制品**，属于可选增强。

## 2. 路线图剩余项（按当前代码/文档核对）

### 2.1 明确未做

| # | 路线图项 | 现状 | 收益 | 估算 | 建议 |
|---|---|---|---|---|---|
| 1 | 构建期 feature tree-shaking | 只有启动期 `MODU_FEATURES` + `platform/editions.json`；代码仍在二进制 | 社区/企业包体积与攻击面 | 大 | P2，暂缓 |
| 2 | License 与版次联动 | license 只验客户/签发/到期，不携带 feature/edition | 商业授权可执行 | 中 | P1（商业版前） |
| 3 | 制品上传/registry 发布 | npm 发布目录已就绪；需 npm 账号/token/2FA 与包名权限 | 可安装分发 | 小（流程） | **P0** |
| 4 | 跨平台运行时 smoke | 仅本机 darwin 实测；linux/windows 只验文件头 | 发布可信度 | 中 | **P0**（发布前） |
| 5 | Docker 实镜像/compose 起停 | `verify:docker` 是静态检查 | 部署形态 | 中 | P1 |
| 6 | `modu pack add` + `.modu/packs/` 包目录 | 只有 apply/upgrade 从外部路径 | 包复用/发现 | 中 | P1 |
| 7 | Pack apply 走 ChangeSet | `plan --changeset` 有；apply 仍直接物化 | 审计/回滚一致性 | 中 | P1 |
| 8 | `PACK_ENTRY_MODIFIED/MISSING/DRIFT/PROVENANCE_UNKNOWN` | `modu check` 未覆盖包来源/漂移 | 包信任 | 中 | P1 |
| 9 | Pack 预算/命名空间（≤12 包，≤200 条/类） | 未限制 | 可预测性 | 小 | P1 |
| 10 | Pack test runner | 包内 tests 会物化，`modu test` 跑项目用例；无“按包跑”入口 | 包升级回归 | 中 | P2 |
| 11 | 权限码目录贡献 / `PERMISSION_CODE_UNKNOWN` | 包不贡献权限码目录 | 包权限边界 | 小 | P2 |
| 12 | MCP `list_packs` / `describe_pack` | 未实现 | 包发现 | 小 | P1（与 pack add 同批） |
| 13 | `pm.core` / `pm.visuals` / `pm.demo` 拆分与逐字节对拍 | 未做 | 示例复用 | 中 | P2 |
| 14 | 存储计算列 + 依赖重算 | 只有 virtual computed；stored 未做 | 排序/过滤/进度 | 大 | P1（数据引擎） |
| 15 | 任意跨表投影 join | FK 平铺投影/关系过滤排序已有；任意 join 未做 | 报表 | 大 | P2 |
| 16 | N:M 平铺投影 + 团队共享视图 | 未做 | 多人协作 | 中 | P2 |
| 17 | MBEL 表达式内日期函数 | `formatDate` 步骤/computed 可用；MBEL 内不可直接调用 | 配置表达力 | 中（上游 wasm） | P3 |
| 18 | i18n 内容词典 / 页面/模型/列 label key | 只有壳 antd locale + `project.locale`；内容不翻译 | 海外/白标 | 中 | P1（企业版） |
| 19 | Locale/white-label 能力包 | theme 有；locale 包/白标包未做 | 多品牌 | 中 | P2 |
| 20 | 可插拔 ViewEngine（新视图不改内核） | 物料固定；新增视图仍改代码 | 类型扩展 | 大 | P2/长期 |
| 21 | Dashboard 跨图点击联动 / 布局栅格 | 未做 | 看板体验 | 小 | P2 |
| 22 | 导入 dry-run | 列映射/错误文件已有；dry-run 未做 | 导入安全 | 小 | P1 |
| 23 | 调度 `group/order` | `after` 自动依赖链已有；显式组排序未做 | 复杂夜间链 | 小 | P2 |
| 24 | Gap 自动聚类/季度报告 | 只有 `modu gap report` 手工聚合 | 路线图数据驱动 | 小 | P2 |
| 25 | 业务指标 ZCR/KCR/GCR/EIR | `metrics.json` 是能力/缺口代理，不是业务指标 | 治理 | 中 | P2 |
| 26 | deprecation 通知期/自动检查 | 登记表 + 门禁有；无通知期流程 | 升级体验 | 小 | P2 |
| 27 | `modu explain`（📋 规划中） | 未实现 | 作者排障 | 小 | P2 |
| 28 | 契约兼容 harness C0–C4 | 有 stability 文档/门禁；无完整跨版本 harness | 升级安全 | 大 | P2 |

### 2.2 明确不做/边界

| 项 | 结论 |
|---|---|
| 外部通知渠道（邮件/短信/Webhook） | 按用户约束只做站内信；不引渠道 |
| 绑定包承载新类型执行代码 | gap 已 `rejected`；必须随二进制发版（安全/回滚边界） |
| 运行时包依赖求解/传递版本 | 不做；`requires.packs` 只做直接依赖 |
| 多版本运行时共存 | 不做 |

## 3. 优先级建议

**发布前（P0）**
1. npm 账号/2FA 与四包发布权限，或对象存储/registry 上传凭据
2. linux/windows 目标机运行 smoke（至少 `new → serve → /health`）
3. 真实 Docker 镜像起停一次
4. 仅当走离线制品签名时：生产 Ed25519 私钥托管（KMS/CI secret）+ 公钥分发方式

**下一迭代（P1）**
- Pack 复用/信任：`pack add` + `list_packs`/`describe_pack` + ChangeSet apply + entry 漂移检查
- 企业交付：license 版次联动、i18n 内容词典、locale/white-label 包
- 数据引擎：存储计算列 + 依赖重算
- 运维：导入 dry-run、真实 Docker/compose 纳入发布门禁

**后续（P2）**
- 任意 join、N:M 平铺、团队共享视图、ViewEngine 可插拔
- gap 自动聚类/季度报告、业务指标、deprecation 通知期、`modu explain`（📋 规划中）
- 构建期 tree-shaking（单文件二进制下代价高，暂缓）

## 3.1 npm 发布与签名是两条路

| 路径 | 需要什么 | 签名 |
|---|---|---|
| npm 安装（`npm i -g modu-platform`） | npm 登录/CI token、四个包名权限、2FA OTP；按平台包→主包顺序发布 | 不需要本仓库 Ed25519；npm 自带 integrity，可选 provenance |
| 二进制/离线包/Docker 直发 | 对象存储/镜像仓库凭据；如客户要求发布者证明，再加签名 | 可选：Ed25519 detached 签名 manifest；私钥应在签发环境/KMS，不能进仓库或命令行历史 |

当前签名脚本 `--sign <privateKey>` 是**演练级**用法；若走离线制品签名，需要先把私钥读取改成文件/环境/KMS 注入，并制定公钥分发方式。

## 4. 发布结论

- **可发布候选**：`0.1.3` 安装包/二进制已通过现有发布门禁，可作为**内部/受控安装包**。
- **不建议直接公开 GA**：缺生产签名、上传流程、linux/windows 运行时实测与真实 Docker 冒烟。
- 发布物清单与 hash 以 `modu-server/dist/release-manifest.json` 为准；生产签名必须在持有私钥的签发环境完成，本文不生成临时“正式签名”。
