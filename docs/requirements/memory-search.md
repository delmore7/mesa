# 记忆全文检索：pg_trgm + GIN（已实现）

> 状态：✅ **已实现（2026-12-04，B4.1；B4.2 语义检索 2026-12-19）**。PGlite 与真 PG 双后端、同一迁移与 SQL；pg_trgm + GIN；B4.2 起 PGlite 0.6.3 + `@electric-sql/pglite-pgvector@0.1.3` 与 PG pgvector 同一侧表/查询；扩展不可用降级词法。门禁：`verify:harness` 15 断言、`verify:memory-pg` 15 断言（+`MODU_EMBED_TEST=1` 时 16）、`verify:binary` 覆盖内嵌扩展资产。
> 上游：[harness.md](harness.md)（B4 记忆载体）· `rollout-plan` B1（rt 段）/ **B4.1**。不改表结构、不改 append-only 语义。

## 0. 一句话

`modu memory list --query <text>` 用 `ILIKE '%…%'` 查 `(key || ' ' || value::text)`，索引是同一表达式的 **pg_trgm GIN**；PGlite 与真 PG **同一条迁移、同一条 SQL**；扩展不可用时降级为顺序扫描，结果语义不变。

## 1. 现状与问题

- 现有读取面只有 `--scope / --key / --limit`（[memoryCli.ts](../../modu-server/src/memoryCli.ts) `runList`），`--key` 是**精确匹配**。
- 记忆正文（决策/约定/术语）在 `value` JSON 里，目前**无法按内容查**；agent 只能 `export` 后自己翻。
- 不用 PG 原生 FTS（`to_tsvector`）：没有中文分词器，`simple` 配置把整句当一个 token，「业务日一律 …」搜「业务日」命中不了。

## 2. 决策

| 方案 | 结论 |
|---|---|
| `to_tsvector` + `tsquery` | ❌ 中文不分词，不可用 |
| 纯 `position()` 子串 | ✅ 正确、零依赖，但**用不上索引**（只有 LIKE/ILIKE 能命中 trgm GIN） |
| **`ILIKE` + pg_trgm GIN** | ✅ **采纳**：语言无关（按字符 trigram），中文 ≥3 字走索引；扩展缺失自动降级 |

## 3. 设计

### 3.1 检索语义

- 子串匹配、大小写不敏感；中文按字符切（`pg_trgm` 的 trigram 对多字节字符成立）。
- `--query` 与 `--scope` / `--key` **AND 组合**；`--query` 为空串 → 退出码 2（fail-closed）。
- 检索范围 = 当前 `project_id`（v13 已实现：先按应用标签过滤，再走检索条件）——**跨应用不可见**（`verify:memory-pg` 断言）。
- 排序保持 `created_at desc`；**不做相关性排序**（不做 `similarity()`，见 §7）。
- 只读，不落审计（与现有 `list` 一致）。

### 3.2 SQL 形态

```sql
where (key || ' ' || value::text) ilike $n        -- $n = '%' || escaped || '%'
```

- 输入转义 `\`、`%`、`_` 三个 LIKE 元字符（JS：`term.replace(/[\\%_]/g, "\\$&")`）；默认 ESCAPE 即反斜杠，不额外写 `ESCAPE` 子句。
- 参数化（`$n`），不做字符串拼接。
- **表达式必须与索引表达式逐字一致**（含中间的 `' '`），否则不走索引。

### 3.3 索引（`RT_MIGRATIONS` v12，单行 do-block）

```sql
do $rt$ begin begin create extension if not exists pg_trgm; create index if not exists modu_memory_trgm_idx on modu_rt.modu_memory using gin ((key || ' ' || value::text) gin_trgm_ops); exception when others then raise notice 'pg_trgm unavailable: memory search falls back to seq scan'; end; end $rt$
```

- 迁移器按「`;` + 换行」切分语句，**do-block 必须写在一行内**（沿用 v1 视图条目的同款约束）。
- 扩展/索引创建失败只 `raise notice`，**不阻断迁移**（真 PG 无权限时 fail-open，查询仍正确）。
- `key || ' ' || value::text` 为 immutable，可建表达式索引（PGlite 0.5.13 实测建索引成功）。

### 3.4 PGlite 装载与构建（已实现）

- 统一入口 `modu-server/src/pgliteExt.ts` 的 `pgTrgmExtension()`；`store.ts` 与 `logicService.ts` 的 `PGlite.create({ extensions: { pg_trgm: pgTrgmExtension() } })` 都走它（两处，不散落）。
- **dev / dist（node）**：contrib 用 `new URL("../pg_trgm.tar.gz", import.meta.url)` 定位；esbuild 内联后 `../` 会指到 dist 上一级 → `build.mjs` 把扩展包复制为 `dist/pg_trgm.bin`（15 KB）并把产物引用改写为 `./pg_trgm.bin`；找不到引用即构建失败。落名单扩展 `.bin` 而非 `pg_trgm.tar.gz`：bun `--asset-naming [name].[ext]` 对多点文件名拍平不可靠（实测 ENOENT）。
- **bun 单文件二进制**：PGlite 把 extension `bundlePath` 经 `fileURLToPath` 转成字符串路径，`/$bunfs/root/pg_trgm.bin` 在合成进程里 fs 读取不可靠（实测 ENOENT）。`pgTrgmExtension()` 检测 `Bun.embeddedFiles` 中的 `pg_trgm.bin`，**解到系统临时目录**（`modu-pgtrgm/pg_trgm.tar.gz`）后回传真实文件 URL；`build.binary.mjs` 把 `.bin` 列入内嵌资产清单。
- 开发态（`node src/main.ts`）不打包，默认 URL 天然正确。

### 3.5 真 PG（`MODU_PG_DSN`）与开发环境

- 同一条迁移 SQL；生产库需 `pg_trgm` 可安装（`CREATE EXTENSION` 需相应权限）。无权限 → 迁移内 notice + 跳过索引，`--query` 仍返回正确结果（顺序扫描）。
- 开发/验收用真 PG 环境（docker）：`docker/pg-compose.yml`（`postgres:16-alpine`，宿主只发 `127.0.0.1:55432`，具名卷；镜像自带 contrib 含 pg_trgm）。
  - `npm run dev:pg` 起库（等 healthcheck）；`npm run dev:pg:down` 停库保留卷。
  - `MODU_PG_DSN=postgres://modu:modu@127.0.0.1:55432/modu` 即可让 `modu memory` / `modu serve` / `modu check` 全走真 PG。
  - `MODU_PG_DSN=... npm run verify:memory-pg` 跑真 PG 验收（append/list/query/索引/EXPLAIN 共 9 断言）。
- 大表才需要索引；项目记忆量级（百级到万级）顺序扫描也可接受，索引是提前量。

### 3.6 CLI 契约

```
modu memory list --project <目录> [--scope <s>] [--key <k>] [--query <text>] [--limit <n>] [--json]
```

- 与 `harness.md §3` 的命令行保持同一行写法，只加一个可选参数。
- `--limit` 上限仍为 500；`--query` 命中数受 `--limit` 约束。

### 3.8 使用约定：mesa 自研 + 应用

记忆同时服务两类项目，**同一个库、同一张表、同一套命令**，靠 `project_id`（应用标签）+ 作用域 +
key 前缀区分（口径写进 AGENTS.md §5.5 的登记纪律；2026-12-08 定案：不分库，内部分标签）：

| 场景 | scope | key 前缀 | 放什么 |
|---|---|---|---|
| 应用（业务） | `project` | `biz.rule.*` / `biz.term.*` / `biz.scope.*` | 业务口径、术语、校验规则（一句话可执行约束） |
| mesa 自研（开发） | `project` | `dev.engine.*` / `dev.decision.*` / `dev.gap.*` | 引擎发现、建模决策、已知缺口（带验证版本） |

```bash
# 应用：业务口径（PGlite 或 DSN 都行）
node modu-server/src/cli.ts memory append --project examples/shop --scope project \
  --key biz.rule.date --value '{"rule":"业务日一律 YYYY-MM-DD 字符串"}'
node modu-server/src/cli.ts memory list --project examples/shop --query 业务日 --json

# mesa 自研：开发记忆（真 PG 环境）
export MODU_PG_DSN=postgres://modu:modu@127.0.0.1:55432/modu
node modu-server/src/cli.ts memory append --project . --scope project \
  --key dev.engine.hh-utc --value '{"finding":"HH 走 UTC 不成立","verified":"0.4.1"}'
node modu-server/src/cli.ts memory list --project . --query HH --json
```

纪律不变：记忆只承载一句话约束；全量结论仍住 `docs/project.md` / `business.md`（§5.5 强制登记 + git review），`modu memory` 不做第二事实源。

MCP 侧同样落到这张表：Pro 的 `context_read/write/list` 自 2026-12-04 起是 `modu memory` 的适配器（旧 `.modu/mcp/context/` 文件卡片只读兜底），检索口径与本文一致。B4.2 起新增 `context_search`，以自然语言调用 `modu memory search --semantic`。

### 3.7 索引生效边界（PGlite 0.5.13 实测，2026-12-04）

| 查询 | 结果 | 计划 |
|---|---|---|
| `%业务日%`（3 字中文） | 命中 | INDEX |
| `%UTC%` | 命中 | INDEX |
| `%业务%`（2 字中文） | 命中 | SEQ |
| `%YYYY-MM-DD%`（含 `-`） | 命中 | SEQ |
| `%biz.date%`（含 `.`） | 命中 | SEQ |

结论：**≥3 字的连续词走 GIN；2 字中文、含标点的长模式回退顺序扫描**——结果都正确，只是退化为扫描。项目记忆量级下可接受；要改变这一点需要分词或另建词元列，见 §7。

**前置条件（2026-12-08 实测补录）**：`pg_trgm` 的 trigram 提取依赖 locale 的 `isalnum`。
库建在 **`C` locale** 时，中文全部产不出 trigram（`show_trgm('幂等')` = `{}`），`similarity()` 恒 0、
GIN 索引退化为顺序扫描（ILIKE 结果仍正确）。库的 `lc_ctype` 必须是 UTF-8 locale
（`postgres:16-alpine` 默认满足；`initdb --locale=C` 的库不满足）。门禁侧建议核一次
`datctype` 而非只核索引存在。

## 4. 兼容与回滚

- 扩展、索引、CLI 参数均为**附加**；旧调用方（不带 `--query`）行为不变。
- 回滚：`drop index modu_rt.modu_memory_trgm_idx; drop extension pg_trgm;`，数据目录/表结构不变。
- dual / single 布局、PGlite / DSN 四种组合走同一 SQL；无后端分叉。
- 附注：PGlite 的扩展注册在 `PGlite.create`，与 `MODU_STORAGE_LAYOUT` 无关；社区版构建（`MODU_EDITION=community`）同样包含。

## 5. 门禁（已落地）

`verify:harness` 15 断言（原 9 + 检索 5 + B4.2 PGlite pgvector 1），全绿：

1. `--query` 3 字中文子串命中（`probe.search`）；
2. 2 字中文命中（顺序扫描回退，验证降级正确）；
3. 查询词 `%` 字面量**不**误匹配（转义生效）；
4. 空 `--query` 拒用（退出码 2，fail-closed）；
5. PGlite 上 `EXPLAIN` 含 `modu_memory_trgm_idx`（直连同一 dataDir 验证）。

`verify:memory-pg`（真 PG，需 `MODU_PG_DSN`）9 断言：append/list、3 字/2 字命中、`%` 转义、空 query 拒用、审计落盘、索引存在、`EXPLAIN`（`enable_seqscan=off`）走索引。

二进制：`verify:binary` 58 断言全绿（三平台产物 + 原生启动，记忆检索在单文件二进制内可用）。

## 6. 实施记录（2026-12-04，B4.1 完成）

| 交付 | 文件 | 证据 |
|---|---|---|
| 迁移 v12：pg_trgm + 表达式 GIN | `modu-server/src/rtSchema.ts` | PGlite/真 PG 均建出 `modu_memory_trgm_idx` |
| PGlite 扩展桥（含二进制内嵌解包） | `modu-server/src/pgliteExt.ts` + `store.ts` / `logicService.ts` | `verify:binary` 原生启动通过 |
| `--query` 检索 + 转义 + fail-closed | `modu-server/src/memoryCli.ts`、`cli.ts` | `verify:harness` 14/14（B4.2 后 15/15） |
| 构建：复制改写 + 二进制内嵌 | `modu-server/build.mjs`、`build.binary.mjs` | `dist/pg_trgm.bin`；三平台二进制 |
| 真 PG 开发环境 | `docker/pg-compose.yml`、`npm run dev:pg` | `verify:memory-pg` 9/9 |
| 门禁 | `scripts/verify-harness.mjs`、`scripts/verify-memory-pg.mjs` | 上述三者 |

实际耗时约 1 人日（含二进制资产通道的排查）；原估 2.5–3 人日。

**分发**：0.4.2 已发布 npmjs 并提升为 `latest`（`modu-platform@0.4.2`，含 darwin-arm64 / linux-x64 / windows-x64 三个平台包；`latest` 与 `next` 同指 0.4.2）。安装态实测：`npm i modu-platform@0.4.2` → `modu version` 0.4.2，`memory list --query` 命中。后续 0.4.3 起带 `modu license install`（见 [license-install.md](license-install.md)），检索路径未变。

## 7. 反目标（本方案明确不做）

- B4.1 原范围不做语义/向量检索；B4.2（2026-12-19）起以**可选侧表 + 显式 `--semantic`/`memory search`** 接入 pgvector，默认词法路径不变；仍不做 rerank；
- 不做相关性排序（`similarity()` / `word_similarity()`）；
- 不引入中文分词器（zhparser/pg_jieba）或外部搜索引擎（ES/Meilisearch）；
- 不改 append-only 与 `modu_memory` 表结构（纯表达式索引）；
- 不把记忆同步回 IR（`harness.md` 两条禁令不变）。

## 8. 拍板记录（2026-12-04）

| # | 事项 | 结论 |
|---|---|---|
| 1 | 索引表达式 | **合并单表达式索引** `(key || ' ' || value::text) gin_trgm_ops`（不拆 `key`、`value` 两列） |
| 2 | 产物体积 | **接受 +15 KB**：`pg_trgm.tar.gz` 随 dist 分发，按 §3.4 复制 + 改写 |
| 3 | 短词回退 | **接受顺序扫描**：2 字中文与含标点长模式不走索引，结果语义不变；量级不足时再议（触发条件见 §3.7） |


## 9. 语义检索（B4.2，2026-12-19）

目标：让 agent 用自然语言问记忆也能找回；不改变记忆主表、append-only、导出与审计口径。

### 9.1 存储

- 迁移 v15 建立派生侧表 `modu_rt.modu_memory_vec(memory_id, model, dim, content_hash, embedding vector, updated_at, primary key(memory_id, model))`；
- `modu_memory` 主表**不加列**；向量由 `MODU_EMBED_URL`（默认本机 Ollama `http://127.0.0.1:11434`）/ `MODU_EMBED_MODEL`（默认 `qwen3-embedding:0.6b`）生成；
- 后端：PG 用 pgvector；PGlite 0.6.3 + `@electric-sql/pglite-pgvector@0.1.3`（扩展注册在 `pgliteExt.ts`，`vector.tar.gz` 随 dist/二进制内嵌）；pgvector 不可用（旧 PGlite / 未安装扩展的 PG）时迁移只 notice 跳过，`--semantic` 降级词法并返回 `degraded:true`；不改默认 `list --query` 行为；
- **PGlite 升级注意**：0.6.3 内嵌 PostgreSQL 19，旧 0.5.x 写下的 PG18 `.modu/.data` 目录不能直接打开；启动时会给出明确迁移提示。先用 `pglite-migrate`（旧引擎 0.5.x + 新引擎 0.6.3，目标先建 `pg_trgm`/`vector` 扩展后 `reconstructSchema`）逻辑迁移，再替换目录；本地已有 PGlite 数据目录已迁移并保留 `*.pg18-bak-*` 备份。
- 写入主表不等待 embedding：`memory search --semantic` 懒补齐/刷新当前模型向量，或显式 `modu memory reindex --project <目录>`；`content_hash` 用于识别文本变化；换模型按 `model` 隔离，不混算。

### 9.2 检索

```bash
modu memory search --project <目录> --query "<自然语言问题>" [--limit <n>] [--min-score <0..1>] [--json]
# 等价：modu memory list --query ... --semantic
modu memory reindex --project <目录> [--json]
```

1. **精确钉死**：ILKE 子串命中的历史 `pg_trgm` 路径优先，`via:"exact"`；
2. **语义补 tail**：其余候选按 `1 - (embedding <=> query_vector)` 排序，`via:"semantic"` 带 `score`，低于 `minScore`（默认 0.35，可用 `--min-score` / `MODU_EMBED_MIN_SCORE` 校准）丢弃；
3. 仍按 `project_id` / `scope` / `key` 过滤；查询失败、模型缺失、超时均返回词法结果并标 `mode:"lexical", degraded:true, reason`；
4. 当前规模用精确余弦扫描；HNSW 等 ANN 索引到记忆量 2–3k 以上再按模型维度另立迁移（不做在 v15 里，避免绑死模型维度）。

### 9.3 门禁与边界

- `verify:memory-pg` 现为 15 断言（新增语义降级与 v15 侧表断言）；设 `MODU_EMBED_TEST=1` 且本机 Ollama 可用时再跑 1 条 live 语义召回（共 16 断言）；
- 记忆实验（15 条真实 mesa 记忆）实测：`pg_trgm ILIKE` 精确 6/6、改写 0/8；向量改写 8/8（见 `dsh-plugins/docs/RAG-CAPABILITY-EVAL.md` 与 DECISION）；
- 语义腿会误召「同域无答案」问题，不把 `minScore` 当作弃答判定；grounded answer 仍需 `memory_answer` / 人工判断；
- 禁止把向量写回主表或 `modu memory export` JSONL（派生物可重建）。
