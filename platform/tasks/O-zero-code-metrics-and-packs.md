# 任务 O：零代码指标从「文档自评」到「门禁 + 复用面」

> 规划出处：[zero-code-capability-roadmap.md](../../docs/requirements/zero-code-capability-roadmap.md) §2.3（指标必须进 CI/看板）+ §9.6（2026-11-18 审批域对照实测）。
> 输入状态（§9.6 实测）：**ZCR 100%（审批）/ 96%（PM）、EIR 0%/4%、C5=0 已达标；GCR 严格 50%（口径问题）；PTR 11%（1/9，唯一红灯）；指标未进 CI。**
> 一句话：**把已经达标的三项锁进 CI 防回退，把 PTR 从 11% 拉到 ≥50%，顺手把 GCR 口径说清。**

## 范围（三件必做 + 一件可选）

### O1 · 指标门禁 `verify:zcr`（P0，1–2 天）

机器可判定的先上，判不了的显式声明、门禁只拦退化：

| 指标 | 判定方式 | 门禁行为 |
|---|---|---|
| **ZCR / EIR** | 每应用 `.modu/metrics.json` 显式清单：`{requirements:[{id,layer:"C0|C1|C2|C3"}...]}`（作者声明、可 diff） | 层级合法；ZCR=(C0+C1)/N、EIR=(C2+C3)/N 现算；低于目标 → 失败；C2/C3 条目必须带 `reason` |
| **PTR** | 扫描各应用 `.modu/packs.lock.json` 的 packs 非空 | <50% → 失败（警告级起步，O2 完成后升 error） |
| **GCR** | 复用 `platform/gaps.json`：delivered 按 layer 计数（strict=仅 C4；broad=C0/C1/C4 全部通用件） | 输出两个数；broad <70% → 失败 |
| **C5** | metrics.json 出现 layer C5 → 失败 | 强制「C5 必须走提案」 |
| **KCR/TTFA** | 无法自动判定 | 不进本轮门禁；§2.3 注明「人工季度自评」，防假数 |

产出：`scripts/verify-zcr.mjs`（单 JSON 文档顶层 `{ok, totals, apps}`）+ `npm run verify:zcr`；AGENTS §七 + 门禁矩阵登记；先铺 `examples/{approval,pm,shop}` 三份 metrics.json（approval 用 §9.6 的 14 条清单，pm 用 §9 的 25 条清单，shop 从现状倒推）。

### O2 · PTR 铺开：给金丝雀应用打包（P1，3–4 天，可按应用并行）

按 §9.1 的拆法，**硬验收是「物化后 git diff 为零」**（§9.1 已写死这条，不放松）：

- `pm.core`（models/rules/commands/schedules/4 页 spec/menus/tests）+ `pm.visuals`（task-board + Kanban/Gantt/Burndown，`minPlatform` 钉版本）+ `pm.demo`（seeds）；
- `shop.core`（同构；templates/print 归 `shop.print` 或并入 core，按 minPlatform 判定住）；
- `leave.core`（machines/integrations/commands/specs）。
- **iam.json 留项目**（包不授权限，§5.2 既有口径），不进包。
- 每个包：`pack validate` → 干净目标 `pack apply` → **目标与源项目 `.modu/*.json` 逐字节 diff 为零** → 目标 `check` + `test` 全绿；lockfile 入版本库。

完成后 PTR = 4–5/9 ≥50%，verify:zcr 的 PTR 断言从警告升 error。

### O3 · GCR 口径收口（P1，0.5 天）

§2.3 GCR 定义改为「**由通用件关闭**的缺口 / 全部缺口」，括号注明 strict 子项（仅 C4 层新原语面）；§9.6 的 GCR 行与 §2.3 定义对齐；gaps 不回改（历史层标注不动，避免台账漂移）。verify:zcr 输出 strict/broad 两个数，阈值只对 broad 生效。

### O4 ·（可选，P2）第三域验证（2–3 天）

从 CRM / 资产 / 工单里选一个，**只跑 C0/C1** 最小闭环（复用 O2 的包模式），产出第三个数据点，把 §B 清单「通用性」勾满（CRM/资产/工单三项）。不修 bug 以外的东西；缺口照旧进台账。

## 边界

- **只改**：`scripts/verify-zcr.mjs`（新）、`package.json`（脚本注册）、`AGENTS.md` §七（登记门禁）、`docs/requirements/zero-code-capability-roadmap.md`（§2.3/§9.6 口径与数字）、`examples/{pm,shop,leave}/packs/**`（新目录）、三份 `.modu/metrics.json`（新）、`platform/gaps.json` 只读。
- **不改**：gaps 历史条目、pack 升级语义（`modu pack upgrade` 规划中，本轮 PTR 只要求「使用至少一个共享包」）、任何 C2/C3 运行通道。
- **不做看板系统**：指标先以 JSON + 文档表为交付面；等 §2.3 正式进 CI 看板再另立项。
- 不 commit。

## 验收

```bash
npm run verify:zcr            # 新门禁：{ok:true}，输出 9 应用的 ZCR/EIR/PTR/GCR(strict/broad)
npm run verify:pack           # 46 项（O2 三个新包不破坏既有语义）
npm run verify:docs           # D8 案例链路 + 门禁注册
node --no-warnings scripts/modu.mjs test examples/pm    # 拆分前后逐用例等价
node --no-warnings scripts/modu.mjs test examples/shop
node --no-warnings scripts/modu.mjs test examples/leave
# O2 硬断言（对每个新包）：
node scripts/modu.mjs pack validate examples/<app>/packs/<pack> --json
node scripts/project-new.mjs --dir /tmp/<pack>-target --id <pack>-target
node scripts/modu.mjs pack apply examples/<app>/packs/<pack> --project /tmp/<pack>-target
diff -r examples/<app>/.modu /tmp/<pack>-target/.modu   # 差异集 = 只允许 iam.json / project.json / datasources.json 不在包内
```

## 风险与对策

| # | 风险 | 对策 |
|---|---|---|
| R1 | 拆分后 diff 非零（spec/tests 引用路径漂移） | §9.1 的零 diff 是硬门禁；失败即停，先修引用再拆下一包 |
| R2 | metrics.json 手填漂移（ZCR 自说自话） | 门禁对账：C2/C3 条目必须能指到 `.modu/scripts/*.js` 或 external integration；C0/C1 计数与工件基线（页面数/命令数/测试文件数）比对，低于基线即报错 |
| R3 | 新门禁与 verify:gaps 双源 | GCR 直接读 `platform/gaps.json`，不另建台账 |
| R4 | 3–4 天估不准 | 按包切交付、每包独立验收；pm 先行（拆分方案 §9.1 最细），shop/leave 照抄形态 |

## 排期

| 序 | 内容 | 估时 | 依赖 |
|---|---|---|---|
| 1 | O1 门禁 + 三份 metrics.json | 1–2d | 无 |
| 2 | O2 pm.core/visuals/demo | 1.5d | O1 的 PTR 读数 |
| 3 | O2 shop.core + leave.core | 1.5–2d | 2 |
| 4 | O3 口径收口 + §9.6 数字改门禁输出 | 0.5d | O1 |
| 5 | O4 第三域（可选） | 2–3d | 2 |

## 落地记录（2026-11-18，O1–O3 交付；O4 待定）

| 序 | 结果 |
|---|---|
| O1 | ✅ `scripts/verify-zcr.mjs`（单 JSON 文档 + 阈值退出码）+ `npm run verify:zcr` 进 verify-all SEQ；AGENTS §七、矩阵文档、capabilities.json 门禁条数同步（88=65+23）；三份 `.modu/metrics.json`（approval 14 / pm 12 / shop 11） |
| O2 | ✅ **多包拆分落地**：`pm.core`（43 文件：模型/规则/命令/调度/菜单/5 页 + 测试）+ `pm.visuals`（2 文件：task-board 页 + 页测试，requires pm.core）+ `pm.demo`（5 文件：种子，requires pm.core）；`shop.core`（42：7 页/种子/测试全量；templates 留项目——v1 无 contributions 键）+ `leave.core`（19：含 machines/integrations）；approval 复用既有 pack（26）。四应用自铺底 lock 齐（pm 三包）；**干净目标复验**：新骨架 apply 包集 → 137 个贡献文件与源 `.modu` **逐字节一致 0 差异** → target check 7/7/6 块 + test 156/118/35 全绿（与源一致）。断言已固化进 `verify:pack`（第 47 项）。**PTR 11%→50%（4/8）**，`PTR_ENFORCE` 置 true。偏差：v1 根文件整文件铺底 ⇒ `menus.json` 只能归 core（含 task-board 链接），visuals 只贡献子文件；`pm.visuals` 的 minPlatform 0.1.5 钉在物料版本上 |
| O3 | ✅ §2.3 GCR 改两级口径（broad 阈值 / strict 子项）；§9.6 数字与门禁输出对齐并注明「以 verify:zcr 为准」 |
| 闭环补记（2026-11-18） | ① 二进制/npm 产物重建并跑 `verify:npm`（安装态 `modu pack validate/apply` 冒烟已加进门禁）+ `verify:binary`；② DSL 权限桩 ↔ 真实 casbin 的缝用 `verify:check` 新用例补上（示例项目命令/菜单权限码必须被 iam 授权覆盖；真实拒绝由 `verify:scope` C 段与 `verify:runtime` 守） |
| O4 | ✅ 2026-11-18 交付（选资产域）：`examples/asset` 3 表/1 状态机/6 命令（含 batch）/5 规则/3 页/15 测试工件 43 用例/34 授权/种子/`asset.core` 包自铺底；check 6 分节 + 43/43 全绿；**零平台源码改动**（KCR=0）；ZCR 100%（12/12 全 C0）、PTR 50%→56%；三个表达力发现写进案例 README（concat 数组内置 / compute 先于 validate / 权限桩单独成文件）不进台账；roadmap §9.7 + §B 清单三域 |
