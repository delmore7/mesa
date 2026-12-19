# Harness：记忆载体 · 评测任务集 · 工具面（B4）

> 状态：✅ **现行设计（2026-11-29 定案，B4 契约）**。纲领依据：`mesa-doc` 仓的 `architecture.md`
> §8（Harness 四层 H1–H4 / 上下文 vs 记忆 / 两条禁令 / 评测）+ A3（记忆归 `rt` 段）。
> 参照：[ai-harness.md](ai-harness.md)（H1–H4 分层提案）。
> 门禁：`verify:harness`。

## 0. 一句话

**记忆是显式的、追加式的、可导出的日志；评测是「同一任务集过同一道门」；Agent 产出永远走提案
（不是第二写路径），工具调用永远可审计（不是第二权限系统）。**

## 1. 范围（B4 v1）

| 内化（平台） | 外接（H4） |
|---|---|
| 记忆载体（`rt` 段 `modu_memory` 追加日志）+ 导出 + 审计 | Agent 运行时 / 通用循环（文件系统 / bash / 任意工具编排） |
| 评测任务集（真实项目 × 既有门禁的行为回归） | 模型评测 / 生成质量评分（Agent 侧，平台只收提案） |
| 工具面 = 既有 H1（物料目录 / 校验 / 提案 / 资源 schema；MCP 在 Pro） | — |

两条禁令（§8.3）在 v1 的落地形态：
1. **不是第二写路径**：记忆**只追加、不同步回 IR**；影响行为的配置必须回到 IR（`.modu/*.json`）——
   记忆只存决策/约定/术语/偏好，`modu memory` 没有「改配置」的动词。
2. **不是第二权限系统**：记忆写入口是 `modu` CLI（应用侧唯一入口铁律 10）+ 审计（`admin.jsonl`）；
   没有独立鉴权模型。

## 2. 记忆载体（`rt` 段）

表（平台迁移器，`RT_MIGRATIONS` v2，B1 三分事实的 rt 段第一个真实表）：

```sql
create table modu_rt.modu_memory (
  id          text primary key,
  created_at  timestamptz not null default now(),
  project_id  text not null default 'legacy',  -- 应用标签（v13）：一个库装多应用，靠它分账
  scope       text not null,        -- project | user | task
  key         text not null,        -- [a-z][a-z0-9_.-]{0,120}
  value       jsonb,                -- 任意 JSON（决策/约定/术语/偏好）
  source      text,                 -- 来源标识；约定可承载锚点（见下）
  actor       text                  -- 写入 actor（审计对齐）
);
```

纪律：
- **只追加**：没有 update/delete 动词；要修正 = 追加新条目（历史可审计、可导出后重建）；
- **scope 三档**：`project`（项目级）/ `user`（用户级，key 约定含用户标识）/ `task`（任务级）；
- **一库多应用（v13，✅ 已实现 2026-12-08，迁移 v13/v14）**：记忆库只有一个，`project_id` 承载应用标签（取 `.modu/project.json`
  的 `id`，缺失回落目录名）；所有读写按 `project_id` 过滤，跨应用不可见。**租户级隔离仍是分库**——
  `project_id` 解决的是单实例多应用，不是多租户；
- **锚点（2026-12-08 定案）**：`source` 以 `anchor:` 开头表示可追溯引用，形态
  `anchor:doc:<项目内路径>` / `anchor:claim:<id>` / `anchor:gap:<id>` / `anchor:proposal:<id>` /
  `anchor:repo:<repo>:<path>`（跨仓必须显式写 repo，否则在对方项目里必然断链）。
  锚点只写入 `source`，**不改表结构、不做外键**；可达性由读方（记忆面板/脚本）校验；
- **不是影子配置**：`key` 不能指向配置域（`commands.*` / `models.*` 等）——配置只住 IR；
- **可导出**：`modu memory export` → JSONL（每行一条），可离线重建 / 迁移 / 授权审阅。

## 3. CLI（`modu memory`）

```
modu memory append --project <目录> --scope project|user|task --key <k> --value <json|-> [--source <s>] [--actor <a>] [--json]
modu memory list   --project <目录> [--scope <s>] [--key <k>] [--query <text>] [--limit <n>] [--json]
modu memory search --project <目录> --query <自然语言> [--limit <n>] [--min-score <0..1>] [--json]   # B4.2 可选语义
modu memory reindex --project <目录> [--json]   # B4.2 补齐/刷新当前模型向量
modu memory export --project <目录> [--scope <s>] [--out <file>] [--json]
```

- 单一写者：直接写 `modu_rt.modu_memory`（与 `modu admin` / `modu menu` 同纪律：先校验 → 写 → 审计）；
- 审计：每次 append 落 `.modu/audit/admin.jsonl`（action=`memory.append`，entity=`memory`）；
- 校验 fail-closed：scope 非法 / key 非法 / value 非 JSON → 拒写；
- 存储后端随 `MODU_STORAGE_LAYOUT` / `MODU_PG_DSN` 走（dual：骨架库；single/DSN：同库三段）。
- **唯一存储**：Pro MCP 的 `context_read/write/list/search` 自 2026-12-04 起是 base `modu memory` 的适配器（不再写 `.modu/mcp/context/` 文件卡片，旧卡片只读兜底）——记忆只有一套，写者仍是本 CLI。
- 全文检索（`--query`）：✅ 已实现（B4.1，2026-12-04），见 [memory-search.md](memory-search.md)（pg_trgm + GIN，PGlite/真 PG 双后端）。
- 语义检索（`--semantic` / `memory search`）：✅ B4.2（2026-12-19）可选侧表 `modu_memory_vec` + pgvector + Ollama embedding；provider/后端不可用自动降级词法；Pro `context_search` 暴露自然语言检索。

## 4. 评测任务集（行为回归）

语料：`eval/tasks/<id>.json`（每任务一个文件）：

```json
{
  "version": 1,
  "id": "approval-loop",
  "project": "examples/approval",
  "checks": ["check"],
  "note": "审批示例项目的交付态自检基线"
}
```

- `project` 必须是仓库内真实项目路径（相对仓库根）；`checks` v1 只收 `check`（后续可扩 validate/test）；
- 任务集**复用既有门禁**（铁律：产出过与人类相同的门禁）——评测层不造第二套判定；
- 运行器：`npm run verify:harness`（或 `node scripts/eval-run.mjs`）逐任务 spawn
  `node modu-server/src/cli.ts check --project <abs> --json`，任一非零 → 红；
  输出任务集报告（通过数 / 失败任务名）；
- 「同一任务集上结果质量不退化」= 任务集全绿；任务集本身进 git（改动留痕）。

## 5. 工具面（H1，已有）

物料目录（`catalog`）/ 校验（`validate` / `check`）/ 提案（`proposal` / `requirement`）/
资源 schema（`resource`）——v1 的评测断言工具面可用（catalog 可解析、提案目录存在），不新增工具面。

## 6. 门禁与退出条件（verify:harness）

1. **记忆闭环**：append（三 scope 各一条）→ list 过滤 → export 往返（JSONL 行数/内容一致）；
   rt 表落库断言（`modu_rt.modu_memory` 行数）；`admin.jsonl` 有 `memory.append` 审计行；
  非法 scope/key → 拒写（fail-closed）。
2. **评测任务集**：`eval/tasks/*.json` 全部任务 check 绿（同一任务集过同一道门）；
3. **工具面**：`modu catalog --json` 可解析且条目 > 0。
4. **检索（B4.1/B4.2）**：`--query` 3 字/2 字命中、`%` 转义、空 query 拒用、PGlite `EXPLAIN` 走 `modu_memory_trgm_idx`、PGlite 0.6.3 pgvector 侧表存在——现共 15 断言全绿；真 PG 另跑 `verify:memory-pg`（15 断言，`MODU_EMBED_TEST=1` 时 16）。

退出即 B4 / B4.1 退出条件（rollout-plan B4 / B4.1 行）；登记 `verify-all` SEQ。
