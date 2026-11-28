# 交付计划：从 0.1.1 到「对标 NocoBase 的周边能力」（2026-11-16 定稿 · v1）

> 这是**唯一排期真相**。细节分散在四份方案里，本文只做：交付物、依赖、顺序、门禁、风险。
>
> - 扩展契约（T1 进程内 / T2 进程外 / T3 内核）：[project-extension-contract.md](project-extension-contract.md)
> - 平台功能模块（可拔插能力）：[platform-feature-modules.md](platform-feature-modules.md)
> - 对象存储（Silo）：[attachment-storage.md](attachment-storage.md)
> - 差距与专题方案：[nocobase-gap-and-roadmap.md](nocobase-gap-and-roadmap.md)

## 0. 目标与非目标

**目标**：在不动内核主干（写通道/权限/命令/审计）的前提下，把「周边能力」补齐到对标水平：
通知、打印、对象存储、可视化（含看板/甘特/地图）、系统设置，并让每个能力**可整包开关**。

**非目标**（本期不做，见 §7）：集群、多空间、运行时插件市场、BPM 设计器、2FA/SAML 全家桶、
更多数据库 kind、AI 员工、前端整体换库。

## 1. 基线（已完成，不在本计划工作量内）

| 已完成 | 证据 |
|---|---|
| `modu-platform@0.1.1` 已发布（三平台 + latest） | npm；真机安装验收：new→iam→credential→check→serve→hub→登录→系统管理可用 |
| 插件 pin 升到 0.1.1 | modu-dsh-plugin `129e792` |
| 扩展契约三份方案 + 差距分析 | 本仓 `docs/requirements/`（`bece293` / `f097b2c` / `a91ff5f` / `2e7578a`） |
| 教程 01（四张当前构建截图）+ Diátaxis 骨架 | modu-docs `eb2037c` |

## 2. 工作分解（WBS）

工作量合计 **≈ 12 人周**（含 15% 缓冲）。

| ID | 交付物 | 落层 | 人周 | 依赖 | 验收要点 |
|---|---|---|---|---|---|
| ~~**F0**~~ ✅ 已完成 2026-11-16 | 功能模块契约与收编：`defineFeature`、registry、`FEATURE_UNKNOWN`/`FEATURE_NOT_BUILT` 两条 check error、现有 15 个 BuiltinFeature 收编、`doctor` 打印清单 | 内核（薄） | 1 | — | 写未编入的 feature → check 报错且 serve 拒启；收编后现有 `features` 行为零变化 |
| ~~**M0**~~ ✅ 已完成 2026-11-16 | 插件系统通电：`pluginLoader.ts`（`.modu/scripts` + `surface:"server"` + fail-closed）、`check` 的 `PLUGIN_REF_MISSING`、`.modu/extensions/<scope>/*.json` 目录清单、`check-boundaries` R6/R7 | T1 + 门禁 | 1 | — | 脚本插件跑通命令插槽；删文件 check 报错；R6/R7 全绿 |
| **M1** | 对象存储：`AttachmentStore` 两驱动、`s3Store`（手写 SigV4）、`MODU_ATTACH_DRIVER`、`/health` 状态、compose 加 Silo、`modu attachments migrate`（📋 规划中） | T2 + 驱动 | 1.5 | — | Silo 上传/下载/删除闭环；凭据错 fail-closed；local 驱动零回归 |
| **M2** ◐ 进行中（出向 + 页面已通，重试并入 outbox） | 通知管理：三表、`notify.send`（去重/重试）、`schedules` 扫 pending、我的消息页 + 未读角标、渠道日志 | 纯配置 + feature | 1.5 | F0（feature 壳） | 造通知→pending→sent；失败可重试；未读数正确 |
| **M3**（A 类已定：[print-templates.md](print-templates.md)） | 模板打印：HTML/CSS 模板 + 外部无头渲染（1 周）：渲染服务契约、`print.render` 命令、附件回写、打印按钮 + 预览、样例模板 | T2 + feature | 1 | M1 | 报价单→PDF→落对象存储→下载；数据与页面一致 |
| **M4** | 可视化：①筛选器→图表串联（文档+样例）②`chart.ts` type 扩到 10+ 与 `chartAdapter` 抽离 | 配置 → 内核 | 1.5 | M0（feature 壳无关，但同轨） | 筛选切换表格与图表同步；10 种图可配 |
| **M5** | 物料依赖收口：antd 直连只剩 kit、`chartAdapter`、双 kit 切换演练、物料画廊截图回归 | 门禁 + 重构 | 1 | M4 | `grep 'from "antd"' spec/materials/*.tsx` 只剩 kit；截图无回归 |
| **M6** | 系统设置：名称/LOGO（`theme.brand` 补 logo）、外壳语言开关 | 配置 + 内核小改 | 0.5 | F0 | 改标题/LOGO 刷新生效；语言只影响壳文案 |
| **M7** ◐ 进行中（看板/甘特已进，地图待 GeoJSON） | 看板 / 甘特 / 地图三物料：`Kanban`（antd Card + 原生拖拽）、`Gantt`（antd + CSS Grid）、`MapChart`（echarts geo + 内置 GeoJSON） | T3（内建，零新依赖） | 1.5 | M4 | 拖拽/改期落库并保持；地图断网可渲染；`package.json` 无 UI 库新增 |
| **D** | 文档同步（每期）：教程/参考/how-to 与截图（modu-docs） | — | 1 | 随期 | 每期结束文档与实现一致 |

## 3. 轨道与关键路径

```
平台轨 A： F0 ── M0 ── M4 ── M5
                          └── M7
集成轨 A/B： M1 ── M3
应用轨 B： M2 ──────────── M6
文档轨 B/D：随每期
```

- **关键路径**：`F0 → M0 → M4 → M7` = 1 + 1 + 1.5 + 1.5 ≈ **5 周**（不含缓冲）。
- **可立即开工且不等人**：M2（纯配置）、M1（只碰 attachments + CLI）。
- **为什么 F0 必须靠前**：M2/M3/M7 要「出生即 feature」，F0 晚了就得返工收编。
- **为什么 M3 必须等 M1**：打印产物要落附件。
- **为什么 M5 必须在 M4 之后**：`chartAdapter` 抽离后 M7 才不必二次改 `chart.tsx`。

## 4. 时间表（按 2 人并行，周为单位）

> 前提：1 名平台工程师（A）+ 1 名应用/实施工程师（B），B 可兼文档。
> 单人串行 ≈ 12 周；2 人并行见下表；**日历周含 15% 缓冲**。

| 周 | A（平台） | B（应用/文档） | 周末可演示 |
|---|---|---|---|
| W1 | F0 契约与收编 | M2 表 + `notify.send` 命令 | 现有 feature 收编；通知数据落库 |
| W2 | M0 插件通电 + R6/R7 | M2 页面 + 重试 + 未读 | 脚本插件跑通；通知端到端 |
| W3 | M1 Silo 驱动（1/2） | M6 系统设置；M3 渲染服务契约 | 对象存储上传/下载 |
| W4 | M1 收尾 + migrate；**0.1.2 发版** | M3 命令 + 样例模板 | 打印 → PDF → 对象存储 |
| W5 | M4 内核（chart 扩类型 + adapter） | M4 筛选串联文档/样例；打印 how-to | 10 种图表；筛选联动 |
| W6 | M7 看板 + 甘特 | M5 物料收口（kit/直连清理） | 看板拖拽、甘特改期落库 |
| W7 | M7 地图（GeoJSON）+ 收尾 | 截图回归 + 文档补齐 | 地图离线渲染 |
| W8 | 缓冲 / 修回归 | 缓冲 / 教程更新；**0.2.0 发版** | 全量门禁绿 |

**发版节奏**：`0.1.2`（W4，含 F0/M0/M1/M2/M6）→ `0.2.0`（W8，含 M3/M4/M5/M7）。
每次发版走既有章程：`verify:all` + `build:npm --allow-partial` + 真机安装验收。

## 5. 门禁（每期必须过）

| 期 | 门禁 |
|---|---|
| F0 | `verify:check`（新错误码）+ `verify:workspace`；收编后 `project.json` 行为零变化 |
| M0 | `verify:programmability` + `verify:logic`（断言 11a）+ `verify:hub` + 新增用例：缺文件报错、`surface` 缺失不加载、加载失败拒启 |
| M1 | `verify:check`/`verify:runtime`；Silo 端到端脚本；`local` 驱动附件用例全绿 |
| M2/M3 | 各写一条**端到端**用例（造单 → 触发 → 落库/落附件）；`modu check` 零错误 |
| M4/M7 | 物料画廊截图 diff（Playwright）；`git diff package.json` 无 UI 库新增（M7） |
| M5 | `check-boundaries --strict` 含 R6/R7 |
| 发版 | `verify:all` + 三平台 npm 产物 + 真机安装验收 |

## 6. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| Silo 在客户内网不可用 / 端口不通 | M1 延期 | 保留 `local` 驱动为默认；Silo 只作为生产选项，验收用本机容器即可 |
| GeoJSON 数据来源与体积 | M7 延期 | 先内置省级（约 100–300KB），市级按需下载；不引瓦片服务 |
| 打印依赖 LibreOffice/字体 | M3 延期 | 渲染服务独立部署（`gotenberg` 镜像），modu 只调 HTTP；无该服务时 degraded 提示 |
| antd/echarts 大版本升级 | M5 返工 | 先收口再升级；升级按「kit → 物料」两步，截图回归兜底 |
| 应用项目插入紧急需求 | 计划被打断 | 平台轨优先；应用轨（M2）可暂停不阻塞平台轨 |
| feature 收编触碰历史行为 | 回归 | F0 只声明贡献点、不改实现；收编后跑一遍全量 `verify:*` 对比 |

## 7. 本计划明确不含

集群、多空间/多工作区、运行时插件市场、BPM 可视化设计器（集成 workflow studio 即可）、
2FA/SAML/LDAP/CAS、更多数据库 kind（用 REST 适配器桥接）、AI 员工/知识库、前端整体换库
（只做收口与替换预案）。

## 8. 变更控制

- 进入排期的条件：有明确验收 + 落在本文 WBS 的某一层（T1/T2/T3/配置/feature）。
- 插入新需求时**从缓冲周扣**，不延后已承诺里程碑；扣完仍未完成则砍范围（先砍 M6/M7 的非核心部分）。
- 每个里程碑结束更新本文档的「已完成/顺延」两行，避免计划与现实脱节。
