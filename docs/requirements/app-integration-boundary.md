# 应用侧与 modu 的交互边界（铁律 10）

> 状态：✅ 已落地（2026-11-01）· 铁律 10 · 对应 `AGENTS.md` 三、铁律 10
> **2026-11-02 增补**：跨文件改动引入 **ChangeSet v1** 信封（§3.3）；它仍走既有写通道，
> 只增加「一批改动的评审与回滚单位」，不新增第三条通道。见 [studio-cockpit.md](studio-cockpit.md) §5–§6。
> 关联：[studio-scope.md](studio-scope.md)（项目=目录）· [app-boundary.md] 本文 · MCP 窄例外 3（AGENTS.md §八）

## 0. 一句话

**应用侧只通过「modu 二进制命令」和「MCP 服务」与 modu 交互；modu 做不到的事，应用侧只能提案，
不能自己动手改；modu 评估后实现 → 打包二进制 → 重启 MCP → 再交付给应用侧。**

## 1. 术语

| 词 | 指什么 |
|---|---|
| **应用侧** | 使用 modu 的业务项目（如 `trend`、`shop`）及其 agent/实施人员。它只拥有 `<项目>/.modu/` 配置、以及自己的业务代码（Python/后端服务等） |
| **modu** | 平台仓库本身：`packages/core`、`modu-cockpit`（规划）、`modu-workbench`、`modu-server`、`scripts/`、MCP 服务 |
| **命令面（唯一入口）** | `modu <verb>`（`npm i -g modu` 或仓库内 `node scripts/modu.mjs <verb>`）；运维动词 serve/hub/admin/check/backup/restore/env/cockpit/change/release 转发 modu-server；二进制 `modu-<platform>`（`npm run build:binary`）只覆盖服务端子命令，动词表以 cli-surface.md §2.2 为准 |
| **MCP 服务** | `scripts/modu-mcp.mjs` 的 stdio 服务（+ 只读 HTTP sidecar）。应用侧 agent 的唯一写配置通道 |
| **变更集（ChangeSet）** | 一批配置改动的**信封文件**（`.modu/proposals/changes/<id>.json`）：统一评审、统一应用、统一回滚；不是新通道，也不改任何配置 |

> **2026-11-27 边界变更（2026-11-28 已实施基础切分）**：MCP 已迁入商业仓 `mesa-pro`（MESA Pro）；本仓只保留 `modu mcp` 启动器。
> 铁律 10 的两条入口与提案流程不变；迁移前载体见 §1。见 [open-core-split.md](open-core-split.md)。

## 2. 唯二通道（不允许第三条）

| 要做的事 | 允许的通道 | 不允许 |
|---|---|---|
| 读/写页面 spec、菜单、数据源、模型、种子、系统骨架 | **MCP 工具**（`list_specs` / `get_spec` / `validate_spec` / `spec_apply` / `submit_spec` / `menu_replace` / `datasource_upsert` / `project_*` …） | 直接 `fetch` modu 内部接口、直接改 modu 源码、绕过 MCP 手写 `modu` 内部状态 |
| 一次提交跨文件的一批改动 | **ChangeSet 信封**（§3.3）→ 由既有 MCP 工具 / `modu admin iam set` 应用（带 `changeSetId`） | 把同一批改动拆成多次直写以躲开评审与 diff |
| 起停项目、构建发布、校验 | **命令面**（`modu hub` / `modu serve` / `modu check --project` / `modu validate`）或 MCP 的 `project_serve` / `project_stop` / `project_build` / `validate_spec` | 自己编译/修改 modu、给 modu 打补丁、替换产物 |
| 提交提案、读回上游状态 | **MCP `gap_submit` / `requirement_submit`（`upload`）/ `proposal_flush` / `proposal_status`**，或同义 CLI（`modu gap submit|flush|status --sync`）；一律经 relay（`license.sombo.top/proposals`） | 应用侧直连 GitHub（个人 PAT、`gh`、直接调 issue API）；GitHub App 凭据只属于 relay |
| 看一眼 modu 源码/文档 | 只读 | 修改（见 §4 提案） |
| 改应用自己的业务代码（Python 引擎、后端） | 应用自己决定 | —（modu 不介入） |

> 判定极简：**写「modu 平台」的任何文件 → 不允许；写「应用项目 `.modu/`」→ 只能经 MCP 工具。**

## 3. 需求提案流程（modu 做不到时）

```
应用侧（agent/人）
  ⓪ 能力缺口先记台账：MCP `gap_submit`（或 `modu gap add`）→ `.modu/proposals/gaps/<id>.json`
       · 必填 title/problem/proposal；`source` 必须指向项目内真实文件（写错路径会被拒）
       · `frequency`(1..5 评级) / `occurrences`(次数) 不填就不写字段，只在 warnings 里提示
       · 同 title/problem/proposal 已存在时返回原 id（duplicate:true），不写第二条
  ① 用 MCP 工具 requirement_submit 提交提案
       → <项目>/.modu/proposals/requirements/<id>.json
       → 审计 <项目>/.modu/audit/mcp.jsonl（含被拒）
     ①' 可带 upload:true（或运行 `modu gap submit <id>`）把它送上游：
       → ed25519 签名信封 POST <DEFAULT_PROPOSAL_RELAY>/v1/proposals
       → relay 用 GitHub App 在私有仓 delmore7/mesa-intake 建 issue
       → 回写 upstream{proposalId,issue,url,state}；失败只在 uploadError 里报，本地提交仍算成功
     ①'' 断网/429/5xx 自动入 .modu/proposals/outbox.json（4xx 不入队）；恢复后
       `modu gap flush --yes` 重投。flush 按源文件重签，内容没变则 proposalId 不变，
       relay 幂等返回同一 issue —— 重试不会重复建单。
     ①''' 读回状态：MCP `proposal_status`（或 `modu gap status <id> --sync`）
       → GET <relay>/v1/proposals/{id} → 回写 upstream{state, deliveredIn, publicUrl}
       · 审核与交付的写者**只有 GitHub**：issue 评论写 `accepted` / `delivered in <版本>`，
         关闭与重开也由 issue 表达；relay 解析评论驱动状态机，再经由上面这条读接口回给应用
       · **应用侧（agent）不直连 GitHub、不持有 GitHub 凭据**：它只见 relay 的读接口，
         GitHub App 私钥只在 relay 部署环境
       · 断网时 `ok:false` 但 `upstream` 仍是本地已知状态，不能把「查不到」读成「没提交过」
  ② 等评估结果（提案文件 status: proposed；送达后另有 upstream.state: open）
modu（平台维护者/agent）
  ③ 评估：是否符合纲领（铁律 1–9）、属于哪一层哪一端、是否已有替代方案
  ④ 实现 + 门禁（AGENTS.md §七 全绿）
  ⑤ 打包：npm run build:binary   → modu-server/dist/bin/modu-<platform>
  ⑥ 重启 MCP 服务（stdio 进程重启后新工具/新校验才生效）
  ⑦ 回填提案 status: accepted / rejected + 交付说明（版本、变更点、验证结论）
应用侧
  ⑧ 换用新二进制 + 新 MCP 进程；重跑自己的验收
```

### 3.1 提案的形状

```jsonc
{
  "version": 1,
  "id": "req-20261101-<slug>",
  "title": "一句话说清要什么（≤120 字）",
  "problem": "现在的阻塞是什么：复现步骤 / 报错 / 期望 vs 实际",
  "proposal": "建议怎么补（可以是物料/命令/动作/数据源能力）",
  "impact": "影响面：哪些应用、哪些页面；不做的后果",
  "priority": "P0 | P1 | P2",
  "project": "trend",
  "status": "proposed",          // proposed → accepted / rejected（由 modu 侧回填）
  "createdAt": "2026-11-01T09:00:00.000Z"
}
```

**提案不是 spec**：它不改任何页面/配置，只落一条待评估记录；评估通过后由 modu 侧实现能力，
应用侧再用**已有通道**（MCP 工具 / 二进制命令）使用新能力。

### 3.2 为什么提案不能直接改

- 应用侧的改动如果直接进 modu，会绕过 铁律 4（校验闸门）与 §七（全量门禁）——
  一个项目能用、其它项目跟着坏。
- modu 的能力要能被**所有应用**复用，必须走「评估 → 实现 → 打包 → 重启」的单一交付路径；
  否则每个应用一份私有分支，平台就退化成复制粘贴。
- MCP 工具与二进制是**唯一可审计、可回滚**的入口（审计落 `.modu/audit/mcp.jsonl`）。

### 3.3 变更集（ChangeSet v1，2026-11-02）

一次业务改动往往同时动页面、菜单、权限（甚至模型），拆成 N 个孤立调用会出现「页面上了、菜单没上、
权限没给」的中间态，也无法整体回滚。因此引入 ChangeSet **信封**（完整形状见
[studio-cockpit.md](studio-cockpit.md) §5）：

- 落点：`<项目>/.modu/proposals/changes/<id>.json`，随项目走、git 可跟踪；
- `items[]` 每条 = `kind`（page / logic / menu / datasource / model / theme / iam / schedule）+ `target` +
  `beforeHash` + `after` + 人可读 diff；
- 生命周期 `draft → submitted → approved → applied | rolled_back | failed`，**状态只追加不删除**；
- 应用仍由既有通道完成（MCP 工具 / `modu admin iam set` / CLI），带同一个 `changeSetId`：
  预检全部 item → 逐个备份 → 按序写并校验 `beforeHash` → 失败则从备份回滚已应用项；
- **文件级 best-effort，不是数据库事务**；文档与界面必须如实说明这一点。

两类提案别混：`submit_requirement` 是**平台能力**提案（要发版），ChangeSet 是**项目配置**改动提案
（用现有能力即可应用）。

## 4. 明确禁止

| 禁止 | 说明 |
|---|---|
| 改 modu 仓库任何文件（含 `packages/core`、`scripts/`、`docs/`） | 应用侧无写权限；要改走提案 |
| 在应用侧复制/内联 modu 源码（core 物料、runtime、校验器） | 产生第二套实现，校验与升级都会失守 |
| 绕过 MCP 直接写 `<项目>/.modu/` 的配置 | 会跳过校验与审计（例外：`project_create` 首次建档等 MCP 工具自身） |
| 把一批跨文件改动拆成多次直写、不落 ChangeSet | 中间态无法整体回滚，评审也看不到完整 diff（§3.3） |
| 自行修改/替换 modu 产物（dist、二进制） | 与「打包 → 重启 MCP」交付路径冲突 |
| 用应用侧代码 monkey-patch modu 运行时 | 同上，且不可审计 |

> 只读例外：应用侧可以**读** modu 源码与文档来理解行为、写更准确的提案。

## 5. 交付与回滚

- 交付物：`modu-server/dist/bin/modu-<platform>`（二进制）+ 重启后的 MCP 进程（工具清单以 `tools/list` 为准）。
- 版本：MCP 的 `SERVER_INFO.version` 与二进制同批升级；应用侧可用 `project_info` 复核能力版本。
- 回滚：应用侧保留上一版二进制与 MCP 启动配置，回退即恢复；提案记录保留（`status` 只追加不删除）。
  配置改动优先按 **ChangeSet 回滚**（从 `.modu/.backup/` 恢复已应用 item，落 `rolled_back` 状态 + 审计）。

## 6. 验收

| 断言 | 位置 |
|---|---|
| `submit_requirement` 落文件 + 审计；空标题/空问题被拒 | `verify:mcp`（新增） |
| 提案目录随项目走（`<项目>/.modu/proposals/requirements/`） | 同上 |
| MCP 工具清单包含提案工具（应用侧可发现） | 同上（`tools/list`） |
| ChangeSet 信封：非法 kind / 路径越界 / beforeHash 不符被拒；应用失败不留半截（已应用项回滚） | `verify:mcp`（扩展，📋 P1）+ 应用器契约 |
| 应用侧写 modu 的文件访问被拒 | 由部署/权限保证（本仓库内以「禁止清单」+ 评审守护） |
