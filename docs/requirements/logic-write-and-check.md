# 逻辑写入与交付态自检（headless 通道）

> 状态：✅ 已实现（2026-11-01）· 对应 trend 提案 `req-20261101-logic-write-and-run`
> 关联：[business-logic.md](business-logic.md) · [app-integration-boundary.md](app-integration-boundary.md)（铁律 10）· [headless-studio.md](headless-studio.md)

## 0. 一句话

studio 删除后，`.modu/` 的**逻辑四件**（rules / commands / schedules / models…）只能经 MCP 写入，
交给服务端时必须有**同一套校验**：写入前 `logic_apply` 把关，交付时 `modu check` 复验。

## 1. `logic_apply`（MCP）

| 项 | 说明 |
|---|---|
| kind | `rules` / `machines` / `commands` / `integrations` / `schedules` / `models` / `seeds` |
| content | 条目数组。`mode:"replace"`（缺省）是**完整内容**；`mode:"upsert"` 只放新增/改动的条目；`seeds` 另需 `file`（写 `seeds/<file>.json`） |
| mode | `replace` / `upsert`。`upsert` 按 id 原地替换（保序）、新 id 追加、`deleteIds` 删除——改多少发多少 |
| layout | `auto`（缺省，跟随现有形态）/ `dir`（按模块拆成 `.modu/rules/<module>.json` 等）/ `file`（合并回单文件）。显式指定且**不带 content** = 纯布局迁移（零载荷重排，见 §1b） |
| deleteIds | 仅 `mode:"upsert"`：按 id 删除条目（replace 下给它会报错，不静默忽略） |
| dryRun | 只校验并回摘要（类型/条数/落点/错误/提示），**不落盘、不备份** |
| 校验 | 与 serve 启动同一判定：信封形态、MBEL 未知函数（不在 `.modu/logic/functions.json` 且未内联）、needs/引用完整性、persist.resource、schedules.command 存在、model 规格、明文凭据 |
| 写入 | 临时文件 + rename 原子替换；旧文件备份到 `.modu/.backup/logic/<ts>-<file>.json`；审计落 `.modu/audit/mcp.jsonl`（只记 kind/mode/layout/条数，**不落条目正文**） |

失败语义：任一校验不过 → 整批拒绝、文件不变、返回逐条错误（含规则 id / 表达式片段）。

### 1b. 物理布局：单文件 ↔ 按模块目录（语义等价）

> 状态：✅ 已实现（2026-11-20）· 起因：`.modu/*.json` 随项目膨胀（lab-compliance 单文件
> 命令 139KB/79 条、规则 122KB/75 条），保持「整体替换」时**加一条规则要回传全部条目 ≈ 35k token**，
> 且评审/合并冲突的粒度被锁在整文件上。加载耗时不是问题（四键合并解析 1.3ms、只发生在
> 启动与 1s 指纹轮询，不进请求路径）。

两种布局，**语义完全等价**：

```
.modu/rules.json            ← ① 单文件（裸数组，或 {version, rules:[...]} 信封）
.modu/rules/task.json       ← ② 目录：每个文件同上形态，按**文件名字典序**拼接后整体校验
.modu/rules/reagent.json
```

**不变式：id 是身份，文件只是布局。** 把一条规则从 `task.json` 挪到 `ops.json` 不改变任何语义，
只改变 diff 落在哪个文件；文件名可以手工改。所以：

- **不可能因为拆分而改变行为**（合并后过的还是同一份 `validateLogic`，`LOGIC_ID_DUP` 照样抓跨文件重复）；
- 写回时「已存在的 id 留在原文件」，新 id 按 `moduleOfId`（id 第二段，`lab.task.create` → `task`）归位；
- 两种形态**同时存在直接拒收**（`.modu/rules.json 与 .modu/rules/ 同时存在`）。不静默合并，
  否则「我改了 rules.json 却没生效」这类事故无从排查。

读写实现只有一份：`modu-server/src/logicFiles.ts` 的 `readKind`（serve 启动、`modu check`、
MCP 写通道、proposal 应用器共用）。连带的两条硬边界：

1. **环境派生要跟着目录走**：`envs.ts` 的配置目录白名单复用 `LOGIC_KINDS`，漏掉的后果是
   「UAT 里零规则」——闸门全部放行，比不隔离更危险。
2. **pack 不跨布局铺底**：`.modu/rules/` 存在时包再写 `rules.json` 会造出并存态，`pack apply`
   在写任何文件之前报 `PACK_LAYOUT_CONFLICT`（处理：先 `logic_apply(layout:"file")` 合并回单文件）。

**适用范围**：`rules` / `machines` / `commands` / `integrations` 四键。`models.json`、`iam.json`、
`menus.json` **不拆**——模型按表铺平、授权矩阵是横切所有模块的一张表（拆开就看不见
「角色 × 资源」全景）、菜单是整树替换语义。它们要拆时走同一套 `readKind`，不新造机制。

**触发门槛**：单文件 > 50KB 或 > 40 条，或 >1 人/agent 并行改同一个 kind。低于门槛时更好的投入
是 `mode:"upsert"`（与布局无关，单文件同样省 35k token → ~300 token）。

拆分是**显式动作**：`layout:"auto"`（缺省）永远跟随现状、从不主动拆。原因是粒度不该由平台猜——
条目少的 kind 拆开只是碎片（examples/lab-compliance 的 `machines` 4 条 → 4 个文件），
而**文件名随时可以手工合并/改名**（语义只看 id），所以「先机器拆、再人工归拢」是安全的。

迁移与回滚（都不需要回传全文）：

```
logic_apply { kind: "rules", layout: "dir" }    # 单文件 → 目录（逐文件备份后回收单文件）
logic_apply { kind: "rules", layout: "file" }   # 目录 → 单文件（拆分可回滚）
logic_apply { kind: "rules", mode: "upsert", content: [...], deleteIds: [...] }
```


## 2. `modu check`（二进制子命令）

```
modu check --project <项目目录>
```

| 块 | 内容 |
|---|---|
| project.json | manifest / auth 档位 |
| theme.json | validateTheme |
| datasources.json | 形状 + 明文凭据检查（内置 pglite 跳过） |
| 逻辑四键 | 信封 + MBEL + 引用 + persist.resource（与启动同源：`modu-server/src/logicFiles.ts`）；**单文件与按模块目录两种布局同样校验**（并存即拒收，跨文件重复 id 报 `LOGIC_ID_DUP`）；另读 `.modu/logic/functions.json` 并对 body/arity 做定义期体检 |
| models.json | validateModelSpec |
| schedules.json | 形状 + 引用的命令必须存在 |

0 错误退出码 0；否则逐条打印并返回 1。**应用侧在交付态自证配置合法，不依赖仓库里的 dev 脚本。**

## 3. 规则求值：已有能力

命令槽位 `SlotStep` 本来就支持 `{ rule, with, into }`，执行器调用 `evaluateJudge` / `evaluateCompute`
（`business-logic.md §3.2`）。所以「把规则结果写进表」不需要新机制：

```jsonc
{
  "id": "trend.judge.day", "idempotentBy": ["data_date", "tm_id"],
  "slots": { "decide": [
    { "rule": "right_side_entry", "with": { "row": "$input.row", "prev": "$input.prev", "freshness": "$input.freshness" }, "into": "derived.right_side_entry" },
    { "expr": "\"auto\"", "into": "decision" }
  ]},
  "persist": [{ "kind": "insert", "resource": "modu_app.verdict", "values": { "rule_id": "right_side_entry", "level": "$derived.right_side_entry.level" } }]
}
```

注意：`into` 用保留根（`derived.*`）才能在后续步骤被 `$` 引用（自定义裸名不会被校验器登记为可用绑定）。

## 4. 门禁

| 门禁 | 覆盖 |
|---|---|
| `verify:mcp`（条数以脚本输出为准） | logic_apply：dryRun 不落盘、未知函数拒收、合法写入、调度引用拒收、`mode:"upsert"` 只发改动、`layout:"dir"` 零载荷拆分/只重写受影响模块文件/`layout:"file"` 合并回单文件（回滚路径）、`deleteIds` 删除 |
| `verify:check` | 合法项目 0 退出、未知函数/非法信封/悬空调度命令非零并指认、`rules/` 目录合并后同套校验、跨文件重复 id 与「单文件+目录并存」非零并指认 |
| `verify:pack` | `PACK_LAYOUT_CONFLICT`：目录布局项目装「贡献 rules.json」的包在写盘前被拒 |
| `verify:logic` | 规则求值 / `{rule}` 步骤 / 三态语义（未改动） |
