# 归档文档索引

> 本目录存放**已明确过时**的文档：头部标有 📦「历史快照 / 已被 X 取代」、且正文的「现状」描述已失效。
> 归档只保留考古与决策溯源价值，**不是现行口径**；引用前先看每行的「现行替代」。
>
> 归档日期：2026-11-29　｜　登记规则见 [../README.md](../README.md) §6。

## 归档清单

| 文档 | 原位置 | 过时原因 | 现行替代 |
| --- | --- | --- | --- |
| [embedding.md](embedding.md) | `docs/embedding.md` | 旧嵌入方案：协议少 `error`/`env` 两条消息，`4188` 端口与 `embed-demo.html` 入口均已失效 | [requirements/embedding.md](../requirements/embedding.md) |
| [architecture-review.md](architecture-review.md) | `docs/architecture-review.md` | 2026-10-28 综合审查快照：「纯前端 SPA / 用户体系 0%」与 `modu-studio` 路径均已过期 | [AGENTS.md](../../AGENTS.md) · [requirements/](../requirements/README.md) |
| [three-surfaces.md](requirements/three-surfaces.md) | `docs/requirements/three-surfaces.md` | 三端划分历史定论：studio 已删除，§5/§8.5/§10 的端能力描述已失效 | [requirements/headless-studio.md](../requirements/headless-studio.md) · [AGENTS.md](../../AGENTS.md) 2.3 |
| [page-editor.md](requirements/page-editor.md) | `docs/requirements/page-editor.md` | 页面编排 v1：已被 v2 与 headless 收敛取代，`verify:editor` 已退役 | [requirements/page-editor-v2.md](../requirements/page-editor-v2.md) |
| [reference-simple-admin-vben5-ui.md](requirements/reference-simple-admin-vben5-ui.md) | `docs/requirements/reference-simple-admin-vben5-ui.md` | 前端参考分析：目标 studio IAM 页已删除，§5.2/§9 的落地目标不存在 | [requirements/iam.md](../requirements/iam.md) |
| [lowcode-benchmarks.md](lowcode-benchmarks.md) | `docs/lowcode-benchmarks.md` | 2026-10 低码对标快照：文中「modu 现状」列已大面积过期（对标结论仍可参考） | [requirements/platform-capability-matrix.md](../requirements/platform-capability-matrix.md) |
| [retool-research.md](retool-research.md) | `docs/retool-research.md` | 2026-10 调研快照：文中「modu 现状」描述已大面积失效（Retool 信号仍可参考） | [requirements/platform-capability-matrix.md](../requirements/platform-capability-matrix.md) |
| [2026-10-29-business-logic-design.md](sessions/2026-10-29-business-logic-design.md) | `docs/sessions/2026-10-29-business-logic-design.md` | 设计会话记录：§7.5.2 是修正前时序，不是规范 | [requirements/business-logic.md](../requirements/business-logic.md) |
| [AGENTS-v1-2026-11.md](AGENTS-v1-2026-11.md) | `AGENTS.md`（仓库根） | 2026-11-29 重写为「内核版」：定位→公理→铁律→边界；v2.x 口径与详细实现（窄例外 / 配置存储键表 / 门禁清单）迁出 | [AGENTS.md](../../AGENTS.md) |

## 归档纪律

1. **只读历史，不追代码**：归档文档不随实现更新；内容有误也只在头部注明，不重写正文。
2. **只修链接，不改观点**：移动后允许修正相对链接，禁止借归档之机改写历史结论。
3. **取代关系双向可查**：原件头部保留「已被 X 取代」，新文档保留回链；本索引登记原位置与替代者。
4. **过时即归档**：文档一旦被明确标注为失效/被取代，下一轮维护就移入本目录，并同步 [../README.md](../README.md)
   与 [../../AGENTS.md](../../AGENTS.md) 第十节「文档地图」中的路径。
