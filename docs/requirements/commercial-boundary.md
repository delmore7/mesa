# 商业化边界：开源、闭源与收费点

> 状态：📋 **提案**（2026-11-25）· **2026-11-27 部分被 [open-core-split.md](open-core-split.md) 取代**：已选定 open-core（MESA / MESA Pro，MCP 已迁入 `mesa-pro`，2026-11-28）；本文 §0/§3 的「MCP 免费 / 闭源 MCP 不做」结论不再生效，§4 收费结构与 §6 不收费清单仍作背景。
> 配套阅读：[agent-delivery-loop.md](agent-delivery-loop.md)（交付闭环设计，不重复）·
> [mastra-factory-analysis.md](mastra-factory-analysis.md)（外部对标与证据）。
> 本文回答一个问题：**在 Apache-2.0 的前提下，钱收在哪一层才不会漏、也不伤信任。**

---

## 0. 一页结论

1. **代码墙不存在**。仓库是 Apache-2.0，MCP 服务就在仓内，任何人都能 fork。讨论"要不要闭源 MCP"是伪命题——
   真问题是"墙放哪"。
2. **MCP 是接口，不是产品**。它跑在客户机器上、读客户的文件、用客户的模型；一个几百行的 stdio 服务器
   就能替代。Mastra 的 Factory 对应物不是 MCP，是 **harness**（板/会话/判决/准入）。
3. **墙只能落在「共享状态 + 治理 + 服务」**：托管 harness 是主墙，运行期 feature 授权是支撑，
   认证/模板/交付是服务线。
4. **构建期裁剪改成运行期授权**。`editions.json` 的双产物机制已实现后同日冻结——清单是对的，切法错了。
5. **三条坚决不收费**：校验与门禁、缺口回流、数据导出与审计读。收这三样的钱最难看，而且正好砍在信任根上。

---

## 1. 事实基线

| 事实 | 证据 |
|---|---|
| 仓库许可 = **Apache-2.0** | [LICENSE](../../LICENSE) |
| MCP 服务在仓内（并非独立闭源产物） | `scripts/modu-mcp-service.mjs`（2026-11-28 已迁 mesa-pro） |
| 分发形态 = 纯二进制 npm（`modu-platform` wrapper + 三平台二进制，零源码） | [docs/requirements/cli-surface.md](cli-surface.md) §4.0 |
| 版次清单：community = 3 个 feature，enterprise = 14 个（多出 iam/org/system/permissions/workspace/builder/explorer/ai/handbook） | [platform/editions.json](../../platform/editions.json) |
| 构建期裁剪机制已实现、**同日冻结**（2026-11-18）；缺省 enterprise，禁止交付 `dist-community` | [docs/requirements/editions.md](editions.md) |
| 运行期天花板已存在：`MODU_FEATURES` 白名单 + `FEATURE_DISABLED` + `edition.ts` | [modu-server/src/edition.ts](../../modu-server/src/edition.ts) |

**两个可以直接用的结论**：① 现在没有"闭源选项"，只有"改 license"这条昂贵路径；② 运行期授权所需的
机制全部已在代码里，差的只是一个 license 来源。

---

## 2. 分层对位（Mastra ↔ modu）

| Mastra 层 | modu 的对应物 | 收费判断 |
|---|---|---|
| `@mastra/core`（agent/workflow/tool） | 内核 + spec DSL + 运行时 + MCP 协议面 | **不收**（生态与信任的成本） |
| harness（durable / signals / controller） | outbox + 审批 + 审计 + 幂等（半有） | 只在**托管状态**上收 |
| `@mastra/factory`（board/session/sandbox） | 工作项板 + 判决历史 + 协作（缺） | **主墙**：Factory 的对应物在这里 |
| Mastra Platform（sandbox/DB/auth/metrics） | 多环境 / 托管 serve / hub | 可收，前提是做 cloud |

写法上容易错位的一处：**MCP 对应的是最薄的 tool / server adapter 层**，它是最先被商品化的一环，
不是产品。把收费点放在链路上最容易被复制的位置，等于自愿放弃定价权。

---

## 3. 三堵墙的评分

| 候选墙 | 漏不漏 | 信任成本 | 交付速度 | 结论 |
|---|---|---|---|---|
| **A 闭源 MCP + license** | 高（可被等价实现替代） | 高（要改 license 边界，伤"可审计"叙事） | 慢（先拆仓） | **不做** |
| **B 构建期裁剪**（community/enterprise 双产物） | 中（可反编译/重建） | 中 | 慢（每个 seam 都要维护 stub/DCE/断言） | **退成 C**（机制保留不删） |
| **C 运行期 feature 授权**（license → `MODU_FEATURES` 天花板） | 低（一处改动，可自托管） | 低 | 快 | **支撑墙**：治理面按此收 |
| **D 托管交付台**（harness 的协作件：板/判决/记忆协作/缺口聚合） | **最低**（价值在聚合与网络效应，不在代码） | 低（可选自托管） | 中 | **主墙** |

> **2026-11-27 更新**：A 以 open-core 形式重新启用（MCP 进 `mesa-pro`，商业版 MESA Pro），四堵墙评分保留为背景；L0/L1 划界以 [open-core-split.md](open-core-split.md) 为准。

**为什么 B 该退**：`editions.json` 的清单本身已经答了"该为什么收钱"——治理（iam/org/system/permissions）、
协作（workspace/explorer/builder）、编排（menu/playground/handbook）。清单没错，错的是切法：构建期裁剪
要为 14 个 feature 维护同签名 stub、DCE、strings 断言；运行期天花板只改一处。

---

## 4. 收费结构

| 层 | 内容 | 付费方式 | 客户为什么愿意付 | 必须保持免费 |
|---|---|---|---|---|
| **L0 免费** | 内核、DSL、MCP、校验门禁、单机 serve/hub | 无 | 这是"可信"的成本，也是生态入口 | 全部 |
| **L1 付费（主墙）** | **交付台**（harness 的协作/托管件，见 [ai-harness.md](ai-harness.md) §1.2 术语收口）：工作项板、判决历史、并发准入、记忆同步、跨人协作、缺口聚合 | 按项目/席位；**支持自托管**（买 license 自己跑） | 少操心、可追溯、可协作 | MCP 独立完成"读能力 + 提提案" |
| **L2 付费** | 治理与规模：多环境晋升、审计导出与合规、集群/多租户、SLA | 运行期授权（C） | 合规与规模是刚需，且天然按组织收费 | 数据导出与审计读 |
| **服务线** | 认证、模板包、交付方法论、FDE | 按人天/年框 | 实施团队为"能复制的交付"付钱 | 文档与示例 |

Mastra 的四条收入线里三条不是代码（platform、ee 治理、FDE）；modu 的买家是实施团队与集成商，
他们更吃"交付可复制"，而不是"功能多一个"。

**两条纪律，破一条就白干**：

1. **交付台不能成为唯一入口**。MCP 必须能独立完成「读能力 + 提交提案」，否则客户换宿主即死。
2. **缺口回流不收费**。它既是最难看的一笔钱，又恰好是产品改进的数据源。

---

## 5. 运行期授权的实现边界（B → C）

- **来源**：license 文件（如 `<项目>/.modu/license.json`）或环境变量，签名可离线校验。
- **判定**：`edition.ts` 读 license → 与 `MODU_FEATURES` 求交 → 越界 feature 走既有 `FEATURE_DISABLED`。
- **纪律**：① 校验失败 **fail-closed**（不启用付费 feature），但**绝不锁数据**——客户停付仍可读、可导出、
  可备份；② 授权不绑机器指纹（容器/换机即废会把支持成本打爆）；③ 保留 `__MODU_BUILD_EDITION__` 作为
  构建期默认，冻结的 DCE 机制不删（冻结 ≠ 删除）。
- 一句话：**授权只决定"开哪些 feature"，不决定"能不能读自己的数据"。**

---

## 6. 坚决不收费（写在最前面，防止产品中途走样）

| 不收费的东西 | 理由 |
|---|---|
| 校验、门禁、`check` / `test` | 信任的根；收费即等于"不付钱就别想验证正确性" |
| 缺口回流（`report_gap` / 证据 / 推送） | 难看，且砍掉改进数据源 |
| 数据导出、备份/恢复、审计读 | 客户停付也要能走（不绑架数据） |
| 按工具调用次数计费 | 结构性漏（可绕过）+ 伤宿主生态 |
| 记忆加密锁死 | 同上，且与 Apache 叙事冲突 |

---

## 7. 什么时候改主意（触发条件而非臆测）

| 触发 | 动作 |
|---|---|
| 客户明确要求"源码不落地 / 不可 fork"（金融、军工、信创） | **dual license 只对服务端编排层**（harness/server）用 BSL 或 ELv2 延迟开源；内核保持 Apache。整体换 license 会把"客户能审计自己系统的行为"一起卖掉 |
| 托管收入占比 < 20%，服务收入为主 | 转"认证 + 服务"为主，代码全开，把 L2 做成合规咨询 |
| 有人拿二进制卖支持/集成 | 这是品牌与服务问题，不是 license 问题：先做商标 + 认证体系，再谈许可 |

---

## 8. 与交付设计的关系（只划边界，不重复）

- [agent-delivery-loop.md](agent-delivery-loop.md) §2 权威矩阵里「知识归 MCP 侧」是**产品边界不是技术墙**：
  目录与格式谁都能实现，值钱的是托管状态与协作。
- 交付台收费但可自托管（harness 的供给件与领域驾驭件永久免费）；`workItem` / 提案 / 判决仍落在平台侧 `.modu/` 下，免费可得——**付费不改变
  事实的归属**。

---

## 9. 未决项（诚实列出，别在讨论里假装定了）

1. 定价单位：项目 / 席位 / 交付数（倾向项目 + 席位混合）。
2. 自托管 harness 的 license 校验形态（离线签名 or 定期回连）。
3. 是否做 cloud 版 `serve`/`hub`（与"客户自己机器上跑"的定位冲突，需单独立项）。
4. 认证体系与模板包的产品形态（自营 or 伙伴）。
5. 服务线边界（FDE 自营，还是只做伙伴赋能）。
