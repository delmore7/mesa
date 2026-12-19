# modu 文档体系 · 总入口(索引导航)

> 本文件是 **docs/ 的唯一入口**:全部文档的分类目录、任务导向索引、铁律映射、状态标注与维护约定都在这里登记。
> 纲领是仓库根的 [AGENTS.md](../AGENTS.md)(**唯一规范文档**);本目录所有文档都是它的展开与支撑,
> 与纲领冲突时以纲领为准。**新增 / 改名 / 废弃任何文档,必须先更新本索引**(见文末「维护约定」)。

## 0. 30 秒上手:去哪找什么

| 你想知道 | 去哪 |
| --- | --- |
| **必须遵守什么**(铁律 / 边界 / 强制验证) | [AGENTS.md](../AGENTS.md)(纲领,改代码前必读) |
| **这个东西怎么用 / 怎么配** | 指南类:[handbook.md](handbook.md) · [dsl-guide.md](dsl-guide.md) |
| **为什么这么设计 / 要不要做** | 需求类:[requirements/](requirements/README.md) |
| **整体架构 / 历史结论** | [architecture.md](architecture.md) · [archive/architecture-review.md](archive/architecture-review.md)(已归档) |
| **按任务找**(「我要……」) | 本页 §2 任务索引 |
| **改某条铁律相关的代码** | 本页 §3 铁律映射 |
| **这份文档还可信吗** | 本页 §1 状态列 + §5 已知滞后清单 |

新人 / 新会话阅读顺序:**AGENTS.md → architecture.md → 本索引按任务跳转**。

## 0.1 目录结构一图流

```
仓库根
├── AGENTS.md                    ★ 纲领(唯一规范文档:十条铁律 + 三层三端 + 边界 + 强制验证)
└── docs/
    ├── README.md                ★ 本文件:总入口 / 索引(找文档先看这里)
    ├── architecture.md          架构方案(一个运行时,三种入口 / 生长模型 / 路线图)
    ├── handbook.md              编排手册(搭页面 1–7 章 / 扩展平台 8–11 章)
    ├── handbook-org-workbench-case.md  案例:从零手写「组织架构工作台」spec
    ├── dsl-guide.md             项目与 DSL 完整指南
    ├── deploy.md                部署操作手册
    ├── formal/SEMANTICS.md      DSL 操作语义集中陈述(TLA+ / 性质 / 陷阱)
    ├── archive/                 📦 已过时的历史文档(索引见 archive/README.md)
    └── requirements/            需求细则(可独立演进;索引见 requirements/README.md)
        ├── README.md            需求文档索引(本目录内部清单)
        ├── 三端与骨架   headless-studio · studio-cockpit · system-skeleton
        ├── 外观与主题   theming
        ├── IAM 与权限   iam · auth-tiers · backend-reuse-and-permission
        ├── 数据与逻辑   datasources · business-logic
        ├── 编排与 AI    page-layout · page-editor-v2 · materials · ai-authoring · ai-harness
        ├── 测试与加固   dsl-testing-and-formal · enterprise-hardening
        └── 交付与集成   studio-scope · deployment · integration · embedding · reference-*
```

## 1. 文档总目录(按类别)

状态标记:**✅** 现行有效 · **🟡** 现行但有已知滞后点(详见 §5) · **📦** 历史快照 / 参考(其"现状"描述已失效,仅供考古;
已过时者物理归档到 [archive/](archive/README.md));
文档内部另有 📋(规划未做)与 ⛔(明确不做)。

### 1.1 纲领(仓库根)

| 文档 | 内容 | 状态 |
| --- | --- | --- |
| [AGENTS.md](../AGENTS.md) | **唯一规范文档（内核）**:一条定位 · 三条公理 · 十条铁律 · 边界 · agent 纪律 · 现状/决策史指路 | ✅ |

### 1.2 架构与审查

| 文档 | 内容 | 状态 |
| --- | --- | --- |
| [architecture.md](architecture.md) | 既有架构方案:一个运行时三种入口 · 生长模型(grow/drift) · 多数据源 · 六阶段路线 | 🟡 |

### 1.3 指南与案例

| 文档 | 内容 | 状态 |
| --- | --- | --- |
| [handbook.md](handbook.md) | 编排手册:搭页面(第 1–7 章)、扩展平台 / AI(第 8–11 章);入口是 `.modu/specs/*.json` + `modu check`(studio 已删) | ✅ |
| [dsl-guide.md](dsl-guide.md) | 项目与 DSL 完整指南:五份 spec 总览 · PageSpec / 业务逻辑 DSL 逐项参考 · 端到端业务场景 | ✅ |
| [handbook-org-workbench-case.md](handbook-org-workbench-case.md) | 案例:从零手写「组织架构工作台」spec(逐段拆解 + DSL 边界清单) | ✅ |
| [deploy.md](deploy.md) | **部署操作手册**:交付物清单 · 构建矩阵 · 安装步骤 · 运行形态 · license 流程 · 升级与常见故障排查 | ✅ |

### 1.4 需求细则(requirements/,可独立演进)

| 文档 | 内容 | 状态 |
| --- | --- | --- |
| [README.md](requirements/README.md) | 需求文档索引(本目录内部清单) | ✅ |
| [theming.md](requirements/theming.md) | **样式管理(主题/品牌/Logo)**:ThemeSpec v1(校验→diff→应用) · 设计 token 双通道(antd+CSS 变量) · 平台/项目两级 logo 预留 · 配色体系与 preset · **P0+P1 已落地**(`verify:theme` 守护；浏览器层 `verify:theme:browser` 已退役，见 `platform/retired-gates.json`) | 🟡(2026-10-31 P0+P1 落地) |
| [system-skeleton.md](requirements/system-skeleton.md) | 项目模板系统管理骨架(**v2.6 起收窄为菜单 + 字典**；用户/角色并入项目 IAM) | 🟡 |
| [iam.md](requirements/iam.md) | 平台 IAM:用户 · 角色 · 组织 · 数据权限(五档) · **唯一授权源** · cockpit 准入 | 🟡 |
| [auth-tiers.md](requirements/auth-tiers.md) | **权限档位**：项目 `auth: none/password/org` 三档声明（免登录极简 ↔ 集团组织打底）；短路只在 iamStore accessor · cockpit 不受档位影响 | 📋→🟡(2026-10-31 立项;2026-11-05 追平:server 侧三处消费档位做准入) |
| [backend-reuse-and-permission.md](requirements/backend-reuse-and-permission.md) | 后端复用评估 + **权限路线定论**(casbin 管功能 · data_scope 管数据 · RLS 仅租户兜底) | ✅ |
| [iam-dual-source.md](requirements/iam-dual-source.md) | **IAM 授权数据源双后端（file \| db）**：project.json `iam.source` 启动装配二选一，任一模式下数据源唯一 · 复用 `IamFileLoader` 快照接口与 `iamWrite` 唯一写实现 · db 后端 = 骨架库单行 `modu_iam_state`（rev 乐观并发）+ 同步快照 + 节流刷新 · 六个直读 iam.json 的旁路面清单与 P0–P2 分期 · 三个待拍板项（CLI 热改取舍 / ChangeSet iam kind / cockpit 矩阵取数通道） | 📋 提案(2026-11-26 待评审) |
| [datasources.md](requirements/datasources.md) | 数据源接入与 schema 驱动:kind 三能力 · introspection · 人工 schema | 🟡 |
| [business-logic.md](requirements/business-logic.md) | **L2 业务逻辑 v2**:MBEL 内核 · 规则/状态机/命令插槽 · 四层覆盖 · P0–P6 已落地 | 🟡 |
| [page-layout.md](requirements/page-layout.md) | 页面结构硬规则:一页一目录 / 一功能一目录(`verify:layout` 守护) | 🟡 |
| [page-editor-v2.md](requirements/page-editor-v2.md) | **页面编排 v2(现行)**:画布为中心 · 数据源组件 · 信号 · refine 白名单 · 写动作 | 🟡 |
| [materials.md](requirements/materials.md) | **物料库**:企业级物料包(Chart/列渲染/行操作/表单字段类型+字典) · 个性化路线定论 | 📋→🟡(2026-10-31 立项) |
| [materials-gap-analysis.md](requirements/materials-gap-analysis.md) | **物料缺口分析**：refine hook × antd 组件 × 仓库频次三线对照；P0/P1/P2 路线 | 🔍 分析 |
| [relations-aggregation-forms-roadmap.md](requirements/relations-aggregation-forms-roadmap.md) | **三期规划（已交付）**：A 关系读(embed 二级批量,含字段权限/数据范围两处旁路面) · B 服务端聚合+decimal(删客户端求和) · C 表单字段约束 · §9.7 交付后三个 P1 + 一条同族缺陷的复现与修复 · §12 trend 侧迁移 · §7 审批**不自建**(外部 `~/workspace/workflow` 引擎,只留接缝备忘) | ✅(2026-11-03 合入 main `9249818`；§3 现状表是开工前快照，行号按那份代码) |
| [ai-authoring.md](requirements/ai-authoring.md) | AI 对话生成页面:提取/校验/diff · 凭据纪律 · MCP 提案通道(studio 对话页已删，现为 core + MCP) | 🟡 |
| [ai-harness.md](requirements/ai-harness.md) | **AI harness：modu 的领域循环供给与量化**：H1–H4 分层（领域循环内化/通用循环外置）· 管理域=项目目录 `.modu/` · 五入口（host 驱动/CLI/循环即工具/A2A/cockpit 壳）· 燃料三路径（借宿主/借进程为主，直连本地模型保留）· 量化四组指标与三组对照 · 模型能力四级判据与门槛表 | 📋 提案(2026-11-25) |
| [attachment-storage.md](requirements/attachment-storage.md) | 对象存储接入（S3/Silo）提案；当前仅 local 驱动，迁移命令 📋 | 📋 |
| [release-readiness-2026-11-17.md](requirements/release-readiness-2026-11-17.md) | 发布就绪度与路线图剩余项评估（0.1.3） | ✅ |
| [editions.md](requirements/editions.md) | **版次与构建期裁剪**：社区版产物物理不含企业码实现（strings 断言级）· 企业码口径 = editions.json enterprise 清单的实现（权限码串不算）· 三拍板（system 管理面全切走 CLI / IAM CLI 写通道留 / CLI 治理面不算企业码）· 机制 = `BUILD_EDITION` 三元 DCE + server seam stub 替换 + `applyEditionFeatureCeiling` 兜底 | 🟡 冻结(2026-11-18)：机制保留未启用，缺省 enterprise=历史产物，禁止构建 dist-community 交付；verify:edition-build 转按需 |
| [license-install.md](requirements/license-install.md) | **license 安装位与 .mlic 包**：单文件包（license+公钥）· 一条 `modu license install` 落 `~/.modu/license/`（`MODU_LICENSE_DIR` 可覆盖）· 先验签再写盘 / 同张幂等 / 换张需 `--force` · `verify/show` 省略参数读安装位，Pro 侧零环境变量 · `status` / `uninstall` | ✅(2026-12-04，0.4.3) |
| [license-verification-service.md](requirements/license-verification-service.md) | **license 验签服务：签发、吊销与时间锚**：堵三洞（公钥可换→发行版编译期内置且最高优先 / 时钟即权威→lastSeenAt 单调锚 / 吊销无位置→签名清单异步收敛）· 签发在 pro（issue/revoke/rotate 脚本 + git 台账，不进客户端二进制）· Cloudflare Worker 纯透出零密钥（KV 存本地签好的清单与换钥凭证）· pro 编译期固化服务 URL、base 源码不含地址 · 吊销 fail-closed / 同步 fail-open（graceDays 30 天宽限，无集体宕机）· **公钥轮换已定方案 B 轮换凭证（M1 落地）**：多钥集合验签、旧钥逻辑退役、凭证只认 KV 通道、发版兜底双通道收敛 · serial 即吊销主键，schema 不升版，强制格式 `<customer>-<年>-<序号>` · 域名定 Custom Domain（graceDays=30）· M1 base / M2 pro+Worker / M3 后置 | ✅ M1(2026-12-05，strict 26 项；M2 待开工) |
| license 试用与注册 | [trial-license-and-registration.md](requirements/trial-license-and-registration.md) | **📋 提案（2026-12-11）**：信息在注册表单收（工作邮箱/公司/场景），运行时**不强制回传**——试用离线可用，用量走可选回执（导出/邮件/续期 check-in/spool 五通道）· 签发默认 B：注册入队 → 签发机 cron 用离线私钥签（1–2 分钟），量大再切 A：独立 trial key 在线签、验签端按键角色封顶（≤30 天/功能白名单，试钥泄露伪造不出正式 license）· 网站 = 静态页 + CF Worker + D1 + 邮件 + Turnstile，与 license-worker 同域不同路径 · 明确不做强制在线激活/机器指纹/静默上传 · P0 2–3 人日 |
| [delivery-plan-2026Q4.md](requirements/delivery-plan-2026Q4.md) | 2026 Q4 交付计划（12 人周 / 8 周并行） | 🟡 |
| [nocobase-gap-and-roadmap.md](requirements/nocobase-gap-and-roadmap.md) | 对标 NocoBase 的差距与路线（六体系逐项） | 🔍 分析 |
| [mastra-factory-analysis.md](requirements/mastra-factory-analysis.md) | **拆解分析**：Mastra 三层（framework→harness→factory）· Factory 的阶段/判决/会话/准入机制 · modu 七个缺口（工作项/持久执行/判决落盘/自动化档位/注意力/并发准入/组织记忆）· 六条启示与「不要抄」清单 · 三批落地拆解（**不进排期**） | 🔍 分析 |
| [agent-delivery-loop.md](requirements/agent-delivery-loop.md) | **合并方案（提案）**：知识（付费 MCP `.modu/mcp/context/`）与事实（平台工作项/提案/判决）分层 · 权威矩阵 · 四个 schema（工作项派生状态 · ChangeSet 加 verification/workItemId · gap v1 必填核心 · context front-matter）· 十个可断言不变量 · 六个争议点的「推荐 + 改主意触发条件」· 文件级接缝清单（**未排期**） | 📋 提案 |
| [delivery-loop-phase2.md](requirements/delivery-loop-phase2.md) | **交付闭环二期（提案）**：一期（判决/工作项/注意力/准入单机）已落地后的增量——R1 变更级预览（一次性派生环境 + serve + TTL，源目录 digest 零变化断言）· R2 自动化档位 `.modu/policy.json`（MBEL 事实判据，高风险 kind 永远人审）· R3 渠道深链（耦合 Q4 M2，渠道内无写通道）· D 跨主机准入（观察项零动作）· 三批实施计划不进 Q4 排期 | 📋 提案(2026-11-26) |
| [open-core-split.md](requirements/open-core-split.md) | **开源/商业拆分（MESA，已实施基础切分）**：新仓 `mesa`（上游核心库 + 基础发行版，Apache）· `mesa-pro`（下游商业版 MESA Pro：MCP/高级内容/license 签发）· 唯一公开 API = contracts + `modu ... --json` · 单向依赖 / 单一写者 / 一份验签 / 版本握手 · 迁移 P0–P3 + 仓库切分 §15 | ✅ 已实施基础切分（2026-11-28；P1/P2 未完成） |
| [edition-boundary.md](requirements/edition-boundary.md) | **MESA 版次边界**：开源核心 vs MESA Pro（cockpit/审批/多数据源/packs/MCP/context）；base 必须保留的目录/契约；迁移顺序与硬约束 | 🟡 目标边界已定，迁移中 |
| [trace-debt.md](requirements/trace-debt.md) | **Trace 归属**：public startsAt 适配导入提交；迁移提交用 refs/notes/claims 追溯归属，T3 已绿 | ✅ 已清账 |
| [contracts-distribution.md](requirements/contracts-distribution.md) | **contracts 分发（私有 Release tarball）**：`contracts-v*` tag → `npm run verify:contracts` → pack + SHA256SUMS → 私有 Release；Pro 校验 checksum 后安装；GitHub Packages/npm 的 scope 取舍记录 | ✅ 公开 Release `contracts-v0.7.0` 已发布（2026-11-28） |
| [pack-signing.md](requirements/pack-signing.md) | **pack 签名（Ed25519 `pack.sig`）**：canonical JSON 清单 + 全文件 sha256 + 拒绝符号链接；`modu pack verify`；Pro 签发 | ✅ base 验签 + Pro `mesa-pack sign`（2026-11-28） |
| [cli-surface-contract-v2.md](requirements/cli-surface-contract-v2.md) | **命令面契约 v2（修订方案）**：§2.2 从一维扩成五维（型态/危险度/载体/实现/输出）+ 列序契约 · §2.3 对称规则改成「不对称矩阵 + 差集断言」· 新增 §2.4 载体契约（从 §14.1 提升）· `admin iam`→`iam`、`author` 家族、`work/context` 预留三步行名迁移 · 四段门禁改造与三期验收 | 📋 提案 |
| [pending-persist-resource.md](requirements/pending-persist-resource.md) | persist.resource 引用完整性待办记录 | 📋 |
| [platform-feature-modules.md](requirements/platform-feature-modules.md) | 平台功能模块可拔插（三级开关）提案 | 📋 |
| [serve-dist-and-pure-api.md](requirements/serve-dist-and-pure-api.md) | **MODU_SERVE_DIST 与对外 API**：静态兜底语义 · 页面/API 两个独立开关与组合矩阵 · `basePath` 独立地址 · 排查与验收 | 📐 设计 |
| [public-rest-api.md](requirements/public-rest-api.md) | **对外 REST API**：`serve` 自带 `/v1` 门面（无 hub）· API Key→IAM 服务用户 · `.modu/api.json` 暴露面 · OpenAPI · 限流与幂等 · 列表分页 `limit`/`offset`/`page`（page 1 起始，与 offset 等价） | 📋 提案(2026-11-19) |
| [print-templates.md](requirements/print-templates.md) | 打印/报表模板（HTML/CSS + 外部无头渲染）提案 | 📋 |
| [authoring-recipes.md](requirements/authoring-recipes.md) | **页面交互配方与工具边界**：交互语义归 modu（spec+skill+校验），视觉原型归外部 harness，品牌归 theme；IF-1..IF-6 默认交互配方 + W1–W4 空交互提示 + 交付验收清单 | ✅ 2026-11-17 |
| [dsl-testing-and-formal.md](requirements/dsl-testing-and-formal.md) | DSL 可测试性与形式化保障:测试工件 · PBT · 穷举模型检查 · TLC 双跑 · 回放 | 🟡 |
| [enterprise-hardening.md](requirements/enterprise-hardening.md) | 企业级硬化:授权器/数据范围等价矩阵 · 乐观锁 CAS · 时区 · 迁移 · outbox | 🟡 |
| [server-runtime.md](requirements/server-runtime.md) | server 运行时(P0–P2):认证/JWT · casbin 数据代理 · 参数 · 调度 · 导入 · outbox worker · replay · 租户 | 🟡 |
| [studio-scope.md](requirements/studio-scope.md) | **studio 产品形态 v2(项目模型)**:五核心 · 项目=目录=ConfigSource · 发布与运行(📦 部分实现已退役;项目模型仍现行) | 🟡 |
| [studio-cockpit.md](requirements/studio-cockpit.md) | **Studio 驾驶舱与变更治理(C 路径)**:不复活旧 studio · `modu-cockpit` 只读驾驶舱 · IAM 唯一授权源 + 三类权限对象 · ChangeSet v1 · 提案端点 · **有界页面设计器（B1 结构编排 + B2 真实数据预览/新建页面，§3.4–3.5）** · P0–P3 分期 | 🚧 UI 已迁 MESA Pro；base 保留 API-only sidecar/ChangeSet |
| [deployment.md](requirements/deployment.md) | 部署形态与产物保护:分层 · server 产物 · 单文件二进制 · 核心下沉路线 | 🟡 |
| [integration.md](requirements/integration.md) | L3 外部系统集成:界面/数据/事件三种方式 · SSO · BI/工作流 | 🟡 |
| [workflow-binding.md](requirements/workflow-binding.md) | **审批引擎深度绑定**:三方契约(引擎管流程状态/平台管绑定与重渲染/应用只见物料) · definition JSON→物料编译四条活 · 身份/事件回路/对账/嵌入四前置件 · 不引入等待态(锁单判据用本地投影列) · 外部缺陷四条 | 📋 规划中(2026-11-02) |
| [workflow-internalization.md](requirements/workflow-internalization.md) | **工作流引擎内化**：收编进仓（vendored，溯源钉版）· 可插拔部署双形态 · M3 融合候选与版次决策挂起 · verify:workflow 双层门禁 |
| [embedding.md](requirements/embedding.md) | 平台形态与嵌入:postMessage 协议详解(8 条,面向非前端读者)——契约层已守、双窗口 E2E 📋(见 §5 L6) | 🟡 |
| [reference-simple-admin.md](requirements/reference-simple-admin.md) | 参考项目:simple-admin-core 骨架(数据模型与权限对象可借鉴) | 📦 |
| [ui-borrowing.md](requirements/ui-borrowing.md) | **UI 借鉴基准(borrow map)**:一区一参照 · 项目即作用域 · P1–P4 落地(SchemaGraph/权限矩阵 custom 档/我的页面) | 🟡 |
| [multi-app-and-real-tables-evaluation.md](requirements/multi-app-and-real-tables-evaluation.md) | **提案评估(多应用 + 真表)**：逐节裁决 · P0 准入条件(onReject 门禁/信封预检) · §5 四问结论 | 🟡 有条件接受 |
| [app-integration-boundary.md](requirements/app-integration-boundary.md) | **应用侧交互边界(铁律 10)**:二进制命令 + MCP 唯二通道 · 需求提案(`submit_requirement`) · 明确禁止 · 交付/回滚 | ✅ |
| [project-model-and-programmability.md](requirements/project-model-and-programmability.md) | **项目模型 DSL + 可编程边界(B1–B3 已落地)**:模型 spec→modu_app 迁移 · pglite 自有库可写(铁律 2 v2.5) · 路由/中间件/脚本命名口子 · 发布内联 | 🟡 |
| [multi-app-and-real-tables.md](requirements/multi-app-and-real-tables.md) | **提案(单进程多应用 + 命令落真表)**:accepted-with-conditions · 实例级隔离 · 骨架库与项目库分离 | ✅ 已落地 |
| [batch-steps.md](requirements/batch-steps.md) | **命令批量求值**:读表 → 逐行规则求值 → 写结果(同事务) · `@latest`/`reset`/shape 值映射(`verify:logic` 守护) | ✅ |
| [relations-aggregation-forms-roadmap.md](requirements/relations-aggregation-forms-roadmap.md) | **关系读·聚合·表单路线 v2**:embed 服务端解析(借道越权=否决级) · 总数与服务端聚合(Prefer count / decimal) · 表单约束八键(服务端唯一裁判) · 审批不做(外部 workflow) | 🟡(W1 embed 落地) |
| [logic-write-and-check.md](requirements/logic-write-and-check.md) | **逻辑写入与交付态自检**:MCP `logic_apply`(校验+备份+审计) · `modu check`(`verify:check` 守护) | ✅ |
| [mbel-numeric-review-feedback.md](requirements/mbel-numeric-review-feedback.md) | **mbel 数值审稿反馈落地**:schema 感知 lint 升为唯一执法点 · 除零守卫 / 浮点禁 `==` · P4 结构保留 | 📋 反馈定稿 |
| [headless-studio.md](requirements/headless-studio.md) | **studio 收敛(headless)减法路线**:编排主路径迁到 MCP · 逐刀删除 → **已完成**;不复活旧 studio,另起只读 cockpit | ✅ 已完成 |
| [distributed-app-binding-evaluation.md](requirements/distributed-app-binding-evaluation.md) | **评估(分布式多应用)**:前端绑定具体 serve 实例(`?server=` 优先序) · 应用间命令 · 跨源白名单;平台侧 S1–S4 全落地 | 🟢 部分落地 |
| [platform-capability-matrix.md](requirements/platform-capability-matrix.md) | **平台能力矩阵与自省**:能力主张全集(条数以 `verify:positioning` 输出为准) · 三档状态 · 排期 · `verify:positioning`(漂移) + `verify:docs`(矩阵↔JSON 一致) 双门禁 | ✅ |
| [platform-stability.md](requirements/platform-stability.md) | **平台-应用契约稳定机制**:六契约面(声明/协商/迁移/拒绝) · 契约注册表单源四出口(MCP 工具 / get_skill / check 执法 / 文档生成) · cockpit 提案内容校验缺口与 P0-P3 · 变更四级分类与弃用生命周期 · 兼容 harness · C0-C4 分期 | 📋 提案(2026-11-05) |
| [cli-surface.md](requirements/cli-surface.md) | **命令面契约**:唯一入口 `mesa <verb>`(动词扁平表；不再提供 modu 别名) · MCP 在 MESA Pro `mesa-mcp`（base `mesa mcp` 只指路） · `check`→`validate` 消歧 · **纯二进制 npm 分发**(§4.0:`mesa-platform` 主包 wrapper + 三平台二进制包,零源码) · npm 发布章程(进 AGENTS.md) · 命令↔MCP 双向等价 | ✅ P0–P2 全部落地(2026-11-12)：四族迁入 + `validate` 消歧 + `modu doctor` + `--json` 统一契约 + 纯二进制 npm 发布；`verify:npm` / `verify:cli` / `verify:binary` 全绿(mcp 已随方案 D 进二进制,npm 态经 wrapper 拦截) |
| [local-prototype.md](requirements/local-prototype.md) | **本地 Mock 做软件原型**：三条本地数据路径选型(mock/物料演示 · pglite/领域原型 · jsondir/静态看板) · 读写同源闭环(§3.7 交付) · P0 模板照抄 leave · 静态交付 project:build | ✅ 定稿(2026-11-12，全链已落地) |
| [dsh-plugin.md](requirements/dsh-plugin.md) | **面向 agent 宿主的 DSH 插件（交付面）**：MCP = 动态发现、零维护；插件 = 静态绑定，只包「不会变的东西」→ 3 个原语(项目绑定/长驻进程归属/破坏性操作更早失败) · **独立工程**（`modu-dsh-plugin`，门禁归插件仓 CI）+ 用户授权下获取 `modu-platform` CLI · 被否：N 宿主投射器框架 · 动词表镜像 · 不做第三条写通道 | 🟡 已实现(2026-11-15，独立仓 P0–P3 全量；细节见文档 §10) |
| [external-adapter-contract.md](requirements/external-adapter-contract.md) | **外部适配器契约（客户 / 伙伴用）**：两条不改内核的接入路 —— REST 只读适配器（分页三风格 / 响应四形态 / 认证三选一，示例可跑）+ iframe Embed（三条消息 + origin 白名单） | 📋 提案(2026-11-16) |
| [workflow-native-matrix.md](requirements/workflow-native-matrix.md) | **原生工作流能力对照（N7）**：引擎 capabilities A–G 逐项状态（✅ N1–N7 已覆盖 / ❌ N8 剩余：嵌套并行、部门负责人链、代理委托、认领池、挂起/草稿、租约、触发、DMN 等）+ 下线判定 | 📋 对照表（N7） |
| [workflow-native.md](requirements/workflow-native.md) | **原生工作流运行时（零依赖全量内化）**：引擎语义在 modu-server 进程内（定义/图执行/审批/受派人/定时/消息/集成/管理 API），状态落 `modu_rt.wf_*`，MBEL 与引擎对拍同源；N1 已落地（verify:workflow-native），N2–N6 批次表 | 🟡 N1 已落地(2026-11-29) |
| [edition-split.md](requirements/edition-split.md) | **版本分层（S11）**：基础版无插件机制（能力缺失，非授权）、插件机制全量在 mesa-pro；base 只留 `ExtensionHost` 接缝（动态注入，零 pro 引用）；搬迁清单/门禁分家/退出与回滚 | 🟡 S1 已落地(2026-11-29) |
| [contribution-face.md](requirements/contribution-face.md) | **贡献面注册（一等公民 kind v1）**：manifest `contributes` 块（face=datasource / kind 不得顶内置 / endpoint 只 http(s) 无凭据 / 只读能力词表）· 部署级热拔插（薄清单+进程外端点，非进程内热加载代码）· 不做 kind 进 pack / 写 kind 默认关 | 🟡 S1 已落地(2026-11-29，契约+校验器+verify:check) |
| [project-extension-contract.md](requirements/project-extension-contract.md) | **项目扩展契约**：扩展只走 `.modu/scripts/<name>.js` 一个载体（`surface:"server"` = 命令插槽，缺省 = UI 组件）· 平台级扩展三层：进程内不开放 SPI、进程外开放（`rest` 适配器协议 / `Embed` iframe 协议）· 进程内脚本不是安全沙箱 · SlotHandler 可用面（§C1.1）+ 清单 permissions 声明与 iam 对账（L179）+ 多应用插件隔离（L180） | ✅ 已实现(L160/L179/L180) |
| [harness.md](requirements/harness.md) | **Harness（B4）**：记忆载体（`rt` 段 `modu_memory` 追加日志 / 导出 / 审计 / 不是影子配置）+ 评测任务集（真实项目 × 既有门禁的行为回归）+ 工具面 H1 · `verify:harness` | ✅ 已实现(2026-11-29，B4 退出条件达成) |
| [memory-search.md](requirements/memory-search.md) | **记忆全文检索（B4.1，已实现）**：`modu memory list --query` + `pg_trgm` 表达式 GIN · PGlite/真 PG 双后端同一迁移与 SQL · 扩展不可用降级顺序扫描 · 索引生效边界实测 · 真 PG 开发环境（docker） · 单文件二进制内嵌 | ✅ 已实现(2026-12-04，B4.1) |
| [analytics.md](requirements/analytics.md) | **分析执行器（B3）**：MetricSpec 语义层 + 聚合下推（本机 app 段优先，外部显式降级）+ 行/列权限下推（同一 filter builder）+ ChartSpec 图表引用 · G2 BI 切线（指标/聚合/图表内化，OLAP/自助 SQL 外接）· `verify:analytics` | ✅ 已实现(2026-11-29，B3 退出条件达成) |
| [approval-plugin-layering.md](requirements/approval-plugin-layering.md) | **审批插件分层**：审批 = 平台内核 + `.modu/` spec + 可选脚本（不是新插件类型）· pack 只带声明式贡献（脚本不进 pack）· 不变量：CALL_IN_TRANSACTION 不开口子 / 不内建 approve-reject 语义 / 本地 DSL 与外部引擎共用投影形状 | ✅ 决策(2026-11-28，L181) |
| [pending-schedule-dependency.md](requirements/pending-schedule-dependency.md) | **调度依赖与 batch filter 解析**（应用侧 `trend` 提案，待平台评估）：调度器只保证同一条不叠加 · `batch.filter` 的 `$input.<字段>` 解不出值 → 命令静默空跑 | 📋 待评估(2026-11-15) |
| [workbench-config-failure.md](requirements/workbench-config-failure.md) | **工作台空壳（配置拉取静默失败）**（intake #3 解决提案）：页面 DSL 没坏、配置没到 · 跨源部署下 `/__modu/config` 只认回环 → 403（浏览器实测），失败只落一行 warn → 登录后空壳无报错 · **已修**：配置端点放行 CORS 白名单 + 失败首屏可见（verify:apps 52→54）· 遗留：多应用 appId/登录路径 | 📐 已修(2026-12-12) |
| [zero-code-capability-roadmap.md](requirements/zero-code-capability-roadmap.md) | **零代码/少代码与平台产品化路线（本方案）**：PM 只是探针 · 从 G1–G9 提取平台通用原语 · C0–C5 五级交付与 ZCR/KCR/GCR/PTR/EIR 指标 · 架构（内核/元模型/五引擎/可插拔组件/能力包/应用）· DSL 六类 spec · 数据包物化 + 绑定包 + 锁文件 · 产品化封装（干净安装/升级/回滚/版本面）· 审批域走查 + 产品化就绪度 · P0–P6 分期 · 变更税 + 两应用 + 跨域复用检查 | 📋 提案(2026-11-17) |

### 1.5 形式化

| 文档 | 内容 | 状态 |
| --- | --- | --- |
| [formal/SEMANTICS.md](formal/SEMANTICS.md) | DSL 操作语义集中陈述:TLA+ 模型 · 性质与不变量 · 管道时序 · 陷阱清单 | ✅ |

### 1.6 归档(历史快照,非规范)

已明确过时的文档统一移入 [archive/](archive/README.md),不再随代码更新。完整原因与替代关系见
[archive/README.md](archive/README.md);下表只做索引登记。

| 文档 | 原位置 | 现行替代 |
| --- | --- | --- |
| [archive/embedding.md](archive/embedding.md) | `docs/embedding.md` | [requirements/embedding.md](requirements/embedding.md) |
| [archive/architecture-review.md](archive/architecture-review.md) | `docs/architecture-review.md` | [AGENTS.md](../AGENTS.md) · [requirements/](requirements/README.md) |
| [archive/requirements/three-surfaces.md](archive/requirements/three-surfaces.md) | `docs/requirements/three-surfaces.md` | [requirements/headless-studio.md](requirements/headless-studio.md) |
| [archive/requirements/page-editor.md](archive/requirements/page-editor.md) | `docs/requirements/page-editor.md` | [requirements/page-editor-v2.md](requirements/page-editor-v2.md) |
| [archive/requirements/reference-simple-admin-vben5-ui.md](archive/requirements/reference-simple-admin-vben5-ui.md) | `docs/requirements/reference-simple-admin-vben5-ui.md` | [requirements/iam.md](requirements/iam.md) |
| [archive/lowcode-benchmarks.md](archive/lowcode-benchmarks.md) | `docs/lowcode-benchmarks.md` | [requirements/platform-capability-matrix.md](requirements/platform-capability-matrix.md) |
| [archive/retool-research.md](archive/retool-research.md) | `docs/retool-research.md` | [requirements/platform-capability-matrix.md](requirements/platform-capability-matrix.md) |
| [archive/sessions/2026-10-29-business-logic-design.md](archive/sessions/2026-10-29-business-logic-design.md) | `docs/sessions/…` | [requirements/business-logic.md](requirements/business-logic.md) |
| [archive/AGENTS-v1-2026-11.md](archive/AGENTS-v1-2026-11.md) | `AGENTS.md`（仓库根） | [AGENTS.md](../AGENTS.md) |

## 2. 任务索引(「我要……」)

| 我要…… | 去读 | 相关纲领锚点 |
| --- | --- | --- |
| 判断一个改动能不能做、属于哪一层哪一端 | [AGENTS.md](../AGENTS.md) 二、三 | 三层三端 + 铁律 |
| 跑验证 / 看门禁清单 | [AGENTS.md](../AGENTS.md) 七 | 强制验证 |
| 接入 / 新增一种数据源 | [datasources.md](requirements/datasources.md) | 铁律 2 · 铁律 9 |
| 编排一个页面(写 spec) | [handbook.md](handbook.md) 上手 → [page-editor-v2.md](requirements/page-editor-v2.md) 查能力全集 | 铁律 4 |
| 加物料 / 扩物料词表 / 物料个性化路线 | [materials.md](requirements/materials.md) → [page-editor-v2.md](requirements/page-editor-v2.md) §15 | 铁律 4 · 铁律 9(同构) |
| 手写 / 审查 PageSpec | [dsl-guide.md](dsl-guide.md) §2–3 | 铁律 4 |
| 写业务规则 / 状态机 / 命令 / 集成调用 | [dsl-guide.md](dsl-guide.md) §4 → [business-logic.md](requirements/business-logic.md) §3 | 铁律 5 · 第五节 |
| 理解 / 修改权限与数据范围 | [backend-reuse-and-permission.md](requirements/backend-reuse-and-permission.md) → [iam.md](requirements/iam.md) | 铁律 7 |
| 换界面风格 / 换平台 logo / 配系统配色 | [theming.md](requirements/theming.md) | 铁律 1 · 铁律 4 · 铁律 8 |
| 判断页面 / 功能归哪一端 | [system-skeleton.md](requirements/system-skeleton.md) + [AGENTS.md](../AGENTS.md) 2.3（历史定论见 [archive/requirements/three-surfaces.md](archive/requirements/three-surfaces.md)） | AGENTS.md 2.3(v2.6 一轨) |
| 做平台 IAM / 项目系统管理骨架 | [iam.md](requirements/iam.md)(唯一授权源) / [system-skeleton.md](requirements/system-skeleton.md)(菜单与字典) | AGENTS.md 2.3 |
| 用实施人员驾驶舱评审变更 / 看权限矩阵 / 编排页面草稿 | [studio-cockpit.md](requirements/studio-cockpit.md) | AGENTS.md 2.2 · 窄例外 5 |
| 给项目选权限档位（免登录 / 仅账号 / 组织全量） | [auth-tiers.md](requirements/auth-tiers.md) | AGENTS.md 2.3(v2.5 口径) · 铁律 7 |
| 被嵌入 / 去嵌入别人 / 接 BI 与工作流 | [embedding.md](requirements/embedding.md) + [integration.md](requirements/integration.md) | 铁律 8 |
| 接审批引擎(绑定 · 物料 · 状态回传) | [workflow-binding.md](requirements/workflow-binding.md) | 铁律 8 |
| 接 LLM 做 AI 生成页面 | [ai-authoring.md](requirements/ai-authoring.md) | 窄例外 2 |
| 用平台内/外部 harness 生成 spec 提案 · 借 WorkBuddy/DSH 的模型 · 评估模型门槛 | [ai-harness.md](requirements/ai-harness.md) | 窄例外 2(燃料三路径) |
| 让外部 agent 提交 spec 提案 | [ai-authoring.md](requirements/ai-authoring.md) MCP 节 | 窄例外 3 |
| 创建 / 发布 / 运行项目 | [studio-scope.md](requirements/studio-scope.md) | 窄例外 4 |
| 部署 / 产物保护 / 单文件二进制 | [deployment.md](requirements/deployment.md) | AGENTS.md 七(verify:server/binary) |
| 写 DSL 测试 / 形式化验证 | [dsl-testing-and-formal.md](requirements/dsl-testing-and-formal.md) + [SEMANTICS.md](formal/SEMANTICS.md) | AGENTS.md 七(verify:dsl/formal) |
| 查平台能力主张 / 对标自省 | [platform-capability-matrix.md](requirements/platform-capability-matrix.md) | AGENTS.md 一 |
| 让平台升级不破坏应用侧 / 查契约面与弃用清单 | [platform-stability.md](requirements/platform-stability.md) | 铁律 4 · 铁律 10 |
| 应用侧想改 modu / 有 modu 做不到的需求 | [app-integration-boundary.md](requirements/app-integration-boundary.md) | 铁律 10(只能提案) |
| 让新需求不再改平台源码 / 补零代码能力 / 平台产品化 / 查缺口台账 | [zero-code-capability-roadmap.md](requirements/zero-code-capability-roadmap.md) | 铁律 4 · 铁律 5 · 铁律 10 |
| 加固企业级能力(授权器 / CAS / outbox) | [enterprise-hardening.md](requirements/enterprise-hardening.md) | 铁律 7 · 第五节 |
| 新增配置存储键 | [AGENTS.md](../AGENTS.md) 九 | 铁律 1 |
| 新增页面 / 拆分大文件 | [page-layout.md](requirements/page-layout.md) | AGENTS.md 6.1 |
| 查历史决策与设计推理 | [archive/sessions/](archive/sessions/2026-10-29-business-logic-design.md) + [archive/architecture-review.md](archive/architecture-review.md) | — |
| 找对标 / 参考项目 | [archive/lowcode-benchmarks.md](archive/lowcode-benchmarks.md) · [archive/retool-research.md](archive/retool-research.md) · [reference-simple-admin.md](requirements/reference-simple-admin.md) | — |

## 3. 铁律映射(改代码前对照)

| 铁律 | 一句话 | 主文档 |
| --- | --- | --- |
| 1 配置只存自有存储 | 配置绝不写入数据源,只进 modu 自有库 | [AGENTS.md](../AGENTS.md) 九(存储约定) |
| 2 接入数据源默认只读 | 写入走受控通道;可写集合仅 `{ mock }`(v2.3) | [datasources.md](requirements/datasources.md) · [business-logic.md](requirements/business-logic.md) §1.2 · [page-editor-v2.md](requirements/page-editor-v2.md) §14.4 |
| 3 写入开关不私放 | `VITE_PG_ALLOW_WRITE` 先改文档再改开关 | [datasources.md](requirements/datasources.md) |
| 4 生成物可校验 | spec 走「校验 → diff → 应用」 | [page-layout.md](requirements/page-layout.md) · [page-editor-v2.md](requirements/page-editor-v2.md) · [ai-authoring.md](requirements/ai-authoring.md) · [dsl-testing-and-formal.md](requirements/dsl-testing-and-formal.md) |
| 5 业务逻辑与内核分离 | base + override 按 id 合并 | [business-logic.md](requirements/business-logic.md) §3.5 |
| 6 骨架独立 | 平台骨架不寄生业务库 | [system-skeleton.md](requirements/system-skeleton.md) · [AGENTS.md](../AGENTS.md) 2.3（历史定论已归档） |
| 7 权限单一路线 | casbin 管功能 · data_scope 管数据 · RLS 仅租户兜底 | [backend-reuse-and-permission.md](requirements/backend-reuse-and-permission.md) · [iam.md](requirements/iam.md) |
| 8 只集成不重造 | 界面/数据/事件三种集成;targetOrigin 不用 `*` | [integration.md](requirements/integration.md) · [embedding.md](requirements/embedding.md) · [workflow-binding.md](requirements/workflow-binding.md) |
| 9 数据源可扩展 | 一种 kind 三能力,内核零改动 | [datasources.md](requirements/datasources.md) |
| 10 应用侧只经二进制 + MCP | 改平台只能提案;评估→实现→打包→重启 MCP→交付 | [app-integration-boundary.md](requirements/app-integration-boundary.md) |

## 4. 状态标记与数字纪律

- **✅ / 🟡 / 📦 / 📋 / ⛔** 定义见 §1 开头。每份文档头部保留 `> 状态:` 行,用同一套标记。
- **不写死易漂移数字**:断言条数以脚本输出为准(AGENTS.md §七口径);行号 / 文件大小 / 条目数如必须写,注明「截至日期」。
  这条约定 2026-11-05 起有门禁形态(`verify:docs` 的 **D5**)——但它**只管纲领与入口文档**
  (AGENTS.md / README.md / docs/README.md / deploy / architecture / handbook / dsl-guide)。
  `docs/requirements/**` 的验收表刻意不查:那里写的是「当时交付到什么程度」的记录,
  把 `verify:logic` 的条数改成「以脚本输出为准」等于销毁证据;而纲领里的数字是**现在的口径**,
  漂了会误导每一个照它行动的人。同一门禁挂在退役门禁上的数字也不查(历史事实不会腐烂)。
- **历史快照必须显式标注**:改为 📦 并在文档头部加「已被 X 取代(日期)」,新文档回链;文件保留避免断链。
- **过时即归档**:已明确失效 / 被取代的文档移入 [archive/](archive/README.md),同步索引与全仓链接(见 §6.6)。

## 5. 已知滞后清单

> **2026-11-05 全量声明-实现审计后重建。** 此前这行写的是「无已知滞后项」——那句话本身就是本次审计
> 发现的**头号问题**：自省工具（`verify:positioning` / `verify:docs`）只核**存在性**与**双源互相印证**，
> 于是「文档 ✅ + JSON 也 ✅」可以一起是假的，清单却看起来是空的。
> 下面登记的都是**已核实、尚未修**的项（每条带证据位置）。修掉一项删一行。
>
> 同日的处置：`verify:positioning` 已升级为**符号锚点**核对（`evidence.files` 写 `路径#标识符`，
> 搜不到即红；已实现主张必须有锚点），并把 17 条未认领门禁收敛到 8 条（剩下全是 trend 项目级；
> cockpit/变更治理补了 `C.changeset` 主张行）。所以下表不再登记这两项。

| # | 滞后项 | 证据 | 影响 | 处置 |
|---|---|---|---|---|
| L1 | `modu.schema.read` 全仓零消费，结构浏览面（`#/explorer`）随 studio 删除已下线，但组织页仍挂死链 | 定义 `packages/core/src/iam/seed.ts`（`code: "modu.schema.read"`）；消费点 grep 为零；死链 `packages/core/src/pages/business/org/OrgHeader.tsx`；死映射 `app/routeGuards.tsx`、`app/shell/menu.ts` | AGENTS §七 断言 #9/#10 曾标 ✅（已降 📋）；用户点组织页那个入口会进空路由 | 先拍产品口径（要不要恢复结构浏览），再补消费点 + 门禁；死链本身属立即可修的小 bug |
| L3 | 嵌入桥的**双窗口端到端**未测：宿主页面 + iframe 真收发八类消息没有浏览器门禁 | `verify:shell` F 段测到桥策略、`targetOrigin` 与八类的**发射/接收点位**（含 2026-11-05 补上的 `oct-modu:error` 实装），但无 chromium 双窗口实测 | 协议层已钉；「宿主真收到 ready/height/error」仍属 📋 | 需 chromium 双窗口夹具（与 `verify:datastat:browser` 同成本档） |
| L7 | **账号收敛只交付了工具，没有交付落地**：`modu admin iam migrate` 有实现、有门禁，但没有任何存量项目执行过它，旧「用户/角色」两页也还在线 | `modu-server/src/iamMigrateCli.ts` + `packages/core/src/system/iamMigrate.ts#planAccountMigration`，`npm run verify:iam-migrate`（条数见脚本输出）；页面仍在 `packages/core/src/pages/system/{users,roles}` | 文档原写「P2 迁移未做」（把已交付的工具说成没做）与「迁移后下线」（隐含已完成）都偏了：真实状态是**工具就绪、执行与下线未收口**；双账号在项目里仍并存 | 案例落地时（shop/leave）对新项目走「种子即 IAM」，存量演示项目跑一次 migrate 并把两页改为只读入口或下线 |

> 2026-11-11 同日再关一行：**`verify:all` 改收集式**（原 L5）——`scripts/verify-all.mjs` 顺序跑完 50 道门禁再汇总，失败清单一次给全（旧形态是 50 段 `&&`，第一条红灯就截断，后面根本不跑）。顺带带出三件：① 每道门禁的输出 tee 到 `.modu/verify-logs/<名>.log`，失败段在汇总里打印尾部，不用回滚终端缓冲；② 清单自检——`package.json` 里的 `verify:*` 必须出现在脚本的 `SEQ` 或 `EXCLUDED`（每条写明为什么不进全量），新增门禁忘了归类直接判红；③ `verify:positioning` 原来从 `verify:all` 的字符串里正则抽门禁名，改成认两种形态（长串 / 收集式脚本的 `SEQ`），否则换成脚本那一刻「所有门禁都不在 verify:all 里」。
>
> 2026-11-11 台账对账再删一行：**`package-lock.json` 的出仓 link 残留**（原 L4）——`../workflow/workflow-server/packages/*` 三条 extraneous 条目已在工作流集成联调前清理删除，`package.json` 零引用。这条的证据是**锚点的消失**：`verify:trace` 的 T2「锚点文字找不到」正是让残留复活即红的检查，所以 `platform/claims.json` 把它的 source 锚定在那条检查自身，而不是锚在一句「已删除」的散文上。
>
> 2026-11-05 本轮关闭并删行的五项（**按内容指认，不用旧编号**——表里 L3 这个位置现在装的是别的条目，拿编号回溯会读错行）：**token 生命周期三件事**、**`MODU_CONFIG_WATCH` → 逻辑 bundle 重建**（现由 `verify:iam-api` 覆盖，补断言时暴露并修掉一个真缺陷——`openProjectDb` 的缓存不在 close 时逐出，热重载「先关旧再起新」于是命中已关闭实例 `PGlite is closed`，见 `modu-server/src/projectDb.ts`）、**MCP 直写通道的写前备份**（现由 `verify:mcp` 覆盖：覆盖留旧内容、新增不留空备份）、**平台侧改动的可追溯性**（原 L6：现由 `platform/claims.json` 台账 + `npm run verify:trace` 守——改平台代码的提交必须指回一条 claim / N 卡 / `req-*` 提案）、**存量 PGlite → 真 PG 的搬迁脚本**（原 L8：`scripts/migrate-pglite-to-pg.ts` 收编入库，入口 `npm run migrate:pg-data`，门禁 `npm run verify:migrate-pg`，口径见 deployment.md「存量 PGlite 数据搬到真 PG」；收编时改掉两处静默丢数据——硬编码个人路径、`truncate … cascade` 会连带清空计划外的表）。同日另补两条裸能力断言：写门禁白名单精确集合（`verify:model` V5，含 v2.11 ① 追认的 `proxy`）与嵌入协议八类消息点位（`verify:shell` F 段，`oct-modu:error` 此前**只有文档没有实现**）。
>
> 同日第三批再关一行：**outbox `for update skip locked` 双实例认领**（原 L2，已删行）——`verify:pg` 新增 O 组：postgres 方言双 worker 并发认领每事件恰投一次、pglite 方言同场景双投的反向断言（判定不空转 + 单实例假设实证）、租约过期重认领/未到期不抢；行级锁 PGlite 模拟不了，该组与整个 verify:pg 同口径**需 `MODU_PG_DSN` 真 PG，本机未配时 SKIP**（`scripts/verify-pg-tx.mjs`）。
>
> 台账顺带把「未批先行」摊开：`req-20261101-multi-app-and-real-tables` 平台侧**已交付并有门禁**，应用侧提案文件的 `status` 却还写 `proposed`——缺的是 AGENTS §八 要求的**交付后回填**，不是能力本身（2026-11-11 已回填 `accepted`，这条留在台账里当标本）。`req-20261102-persist-by-key`（按业务键 update）**第 1 件已交付**：`persist.update.where`（失败闭合，命中 0 行即 `STEP_UPDATE_NO_MATCH`），门禁 `verify:logic` §22，两侧 `status` 同步为 `accepted`；**第 2 件未做**——`insertMany.keyColumns` 仍是删后插，没有 `mode:"upsert"`，提案里「重取不抹掉未列出列」的验收点依旧不成立，另立 open 主张跟踪，不随第 1 件关行。两条都进 `platform/claims.json`，由 `verify:trace` 的「已交付却仍写 proposed」漂移断言盯（提案在仓库外，只在该路径可读时比对）。

> 与之相对，**已核实为真**、不需要登记的常见怀疑项：`verify:surfaces` #4（双壳产物互不包含）、
> `LAST_SUPER_ADMIN` #7、`SELF_DEMOTION` #8、`auth: none` 档位 #11/#12/#13（`validateManifest` 与
> `buildMenuItems` 都有消费点）、hub 的 `/__modu/scripts` 白名单（`verify:release` 与
> `scripts/project-build.mjs` 有命中）、MCP 直写的 `changeSetId` 审计串联（`scripts/modu-mcp.mjs`
> 四个写工具入参都有）、合计下推的服务端实现与 UI 文案（`verify:agg` §6/§8/§9 三段）。

## 6. 维护约定

1. **先登记后落盘**:新增 / 改名 / 废弃文档,先改本索引;纲领级文档再同步 AGENTS.md 第十节「文档地图」。
2. **状态行**:每份文档头部保留 `> 状态:` 行,用 §1 的标记;状态变化随手更新。
3. **不写死易漂移数字**:断言条数以脚本输出为准;必须写的快照数字注明「截至日期」。
4. **取代关系双向标注**:A 被 B 取代 → A 头部加「⛔ 已被 B 取代(日期)」,B 回链 A;A 文件保留,本索引状态改 📦。
5. **滞后清单滚动维护**:修掉 §5 一项删一行;大改动后重跑全量自洽扫描刷新本表。
6. **过时归档**:文档被明确标注为 📦 历史快照且「现状」描述已失效时,`git mv` 到 `docs/archive/`
   (保留 `requirements/`、`sessions/` 子结构),在 [archive/README.md](archive/README.md) 登记原位置与替代者,
   并更新本索引、[requirements/README.md](requirements/README.md)、AGENTS.md 文档地图与全仓相对链接;
   归档文档只修链接、不改正文。`npm run verify:docs` 守护链接可达与索引登记。
