# 化验管理 · 只有 modu CLI 的环境（开发调试 + 切真 PG）

适用场景：目标机（开发机 / 客户机器 / 容器）**只有 `modu` CLI**（npm 安装态或并排二进制），没有 modu 仓库。
本目录的项目资产就是 `.modu/`——126 个 JSON、约 1.5 MB，配置即应用，换项目目录就是换应用。
仓库态入口只有三个需要替换：`npm run apps`、`scripts/seed-example-credentials.ts`、`node .../cli.ts <cmd>`。

## 0. 一次搬运（源机 → 目标机）

```bash
rsync -a \
  --exclude '.modu/.data' --exclude '.modu/.backup' --exclude '.modu/audit' \
  --exclude '.modu/attachments' --exclude '.modu/scheduler.lock' \
  examples/lab-compliance/ ~/apps/lab-compliance/
```

- `.modu/.data`（PGlite 集群、口令摘要、审计）**不跨机拷**；要带数据走第 6.3 节的迁移，或 `modu backup`。
- `.modu/attachments` 是附件**文件本体**（证照扫描件）；换机要单独拷，或改用 S3（见 6.6）。
- `.modu/audit`、`.modu/proposals` 是本机运行态，gitignore 掉，不入交付。

## 1. 装 CLI（与源机同版本）

```bash
npm i -g modu-platform@0.1.15      # 或拷并排二进制 modu-<platform> + modu-mcp-<platform>
modu version --json                # 与 modu-mcp 必须同版本；npm 壳要求 Node ≥22.6
```

## 2. 静态自检（离线，先过门再起站）

```bash
cd ~/apps/lab-compliance
modu check --project .                    # 10 块：manifest/system/theme/datasources/menus/api/逻辑四键/models/schedules/数据范围
modu validate .modu/specs --project=.     # 24 个 PageSpec + manifest 交叉（注意 --project= 用等号）
modu test . --report                      # .modu/tests 全量用例（52 文件 / 260 用例）
```

## 3. 起站（默认 PGlite）

```bash
MODU_JWT_SECRET=<固定值> modu serve --project .      # 缺省 :5190；首启迁移 33 表 + 铺种子
modu hub --project . --port 3300                     # 内嵌壳；自动探测 :5190 并校验 projectId
```

- 不设 `MODU_JWT_SECRET` 时用进程内随机密钥：**重启即全员掉线**、多实例不互通；开发期可接受，联调/交付必须设。
- hub 未显式绑定后端时自己探测本机 serve，且 `/health.projectId` 必须等于本案 `project.json` 的 `id`；
  不匹配就退回纯浏览器模式（页面取不到数据时先查这个，不要怀疑页面代码）。
- 多应用并存：`.modu/project.json` 写 `"server": "http://127.0.0.1:<port>"`，或 hub 加 `--server <url>`。
- 端口被占即**失败，绝不顺延**；serve 与 hub 的端口分开显式指定。

## 4. 口令（替换仓库脚本）

```bash
# 先停 serve：PGlite 单写者，数据目录独占锁会让设口令被拒
for u in 0103 0117 0130 0121 0172 0142 0155; do
  modu admin credential set --project . --username "$u" --password modu1234
done
```

仓库态 `scripts/seed-example-credentials.ts` 在 CLI-only 环境不存在；`modu admin credential set` 是唯一
带口令强度校验、只落库不落项目文件的通道（`modu1234` 只是示例，交付换掉）。DSN 模式下加 `--dsn` 或直接给 `MODU_PG_DSN`。

## 5. 开发调试回路

| 要做的事 | CLI-only 入口 |
|---|---|
| 改页面 / 菜单 / 命令 / 规则 / 状态机 / 模型 / 种子 | MCP：`modu mcp --allow-apply`（二进制态用 `modu-mcp-<platform>`）→ `spec_apply` / `logic_apply` / `menu_replace` / `datasource_upsert`；改完 `modu check` + `modu test` |
| 看配置是否即时生效 | serve 监视 commands/rules/machines/integrations/logic/functions，重建逻辑 bundle；spec/菜单改动刷新页面 |
| 调业务 API | `curl /api/cmd/<命令>`（org 档未认证 401、越权 403）；`modu api check --project .`、`modu api openapi --project .`、`modu api call …` |
| 看 / 改真表 | `modu model get --project . --json`；`modu model apply --project . --file model.json`（校验后原子写，只增不减） |
| 调坏了回滚 | `modu backup --project .`（PGlite → `.modubak`）→ `modu restore --project . --from <备份>` |
| 第二套隔离环境 | `modu env create uat --project .`（派生配置副本 + 独立库/端口；不复制 `.data`） |

MCP 写配置是**提案/受控写**：`submit_spec` 落 `.modu/proposals/` 等人过目，`spec_apply`（`--allow-apply`）
直接应用但仍过同一套校验。手改 `.modu/*.json` 只作为兜底，改完必须 `modu check`。

## 6. 切真 PG

### 6.1 配置方式

| 形态 | 变量 | 说明 |
|---|---|---|
| 单应用 | `MODU_PG_DSN` | 一个进程一个应用，裸 DSN 合法 |
| 多应用 | `MODU_PG_DSN_TEMPLATE` | **必须**含 `{app}`，且 `{app}` 落在库名段：`postgres://u:p@h:5432/modu_{app}`。多应用 + 裸 DSN 会拒绝启动（`modu_cmd_entity` 无 app 维度，会串号） |

```bash
# 目标库（PG ≥13：表默认值用 gen_random_uuid；实测 PG 16）
psql -h <host> -U <admin> -c "create database modu_lab"
# 业务账号只需这个库的 owner 权限（平台要建 modu_app schema 与 public 下的骨架表）
psql -h <host> -U <admin> -c "create role modu_lab login password 'modu_lab_pw'"
psql -h <host> -U <admin> -d postgres -c "alter database modu_lab owner to modu_lab"

MODU_PG_DSN='postgres://modu_lab:modu_lab_pw@<host>:5432/modu_lab?sslmode=require' \
MODU_JWT_SECRET=<固定值> \
modu serve --project ~/apps/lab-compliance
```

- **`.modu/datasources.json` 不用改**：数据源 kind 仍是 `pglite`，后端由 DSN 决定（服务端项目库从
  `<项目>/.modu/.data/app` 换成真 PG 的 `modu_app` schema；浏览器端仍只经 `/api/data/<id>` 代理）。
- 骨架表落 PG 的 `public`（`modu_cmd_entity` / `modu_audit_log` / `modu_param` / `modu_auth_credential`…），
  业务表一律 `modu_app.*` 带 schema 前缀，同库不同 schema，命令事务可合并回单事务。
- 可选：`MODU_PG_POOL_MAX`（单应用池上限，缺省 10）、`MODU_PG_POOL_TOTAL_MAX`（进程总上限，缺省 20）、
  `MODU_PG_BIN_DIR`（`pg_dump`/`pg_restore` 不在 PATH 时指到 bin 目录）。
- DSN 模式**不拿** PGlite 数据目录锁，多实例的写者限制由 PG 承担。

### 6.2 空库启动 = 自动迁移结构 + 种子（新环境推荐）

把 DSN 指向一个**空库**直接起 serve，平台自己完成：

```text
[modu-server] 系统骨架表已升级：v1
[modu-server] 项目库（DSN） 已应用 65 条模型迁移
[modu-server] 种子已铺底 296 行（33 张表）
```

实测产物：`public` 22 张骨架表 + `modu_app` 34 张业务表；种子来自 `.modu/seeds/`（首次铺底语义：
非刷新表已有行就跳过）。**不自动迁移存量数据、不自动建口令**（新库 `modu_auth_credential` 为 0 行，
登录 401）——口令用第 4 节补，存量数据见 6.3。

### 6.3 存量 PGlite 数据迁移（一次性，仓库态执行）

**为什么不能在 CLI-only 里跑**：脚本是 `scripts/migrate-pglite-to-pg.ts`（`npm run migrate:pg-data`），
只在仓库态分发，不在 `modu` 二进制里。这是一次性运维动作，在任意有仓库的机器上跑，指向目标 PG 即可；
CLI-only 环境始终只负责跑应用。**没有仓库又必须搬存量数据时，只能先拿一份仓库态机器 / CI。**

顺序（顺序错了会白跑）：

```bash
# 1) 源环境：停 serve（PGlite 单写者；脚本要求源目录没有活进程）
# 2) 目标 PG 空库，先起一次 serve 让平台建结构 + 种子，再停 serve
# 3) dry-run：只出计划，一条写语句都不发
cd <仓库>
# 注意：--project 指**带 .modu/.data 的源目录**（原开发机上的那份），不是目标机上新拷的目录；
#       脚本所在机器要能连到目标 PG。
MODU_PG_DSN='postgres://modu_lab:<pass>@<host>:5432/modu_lab' \
  npm run migrate:pg-data -- --project /abs/src/lab-compliance --dry-run

# 4) 目标表已有种子行 → 必须 --force（缺省遇非空整体拒绝、零写入）
MODU_PG_DSN='…' npm run migrate:pg-data -- --project /abs/src/lab-compliance --force
# 出错排单表：
MODU_PG_DSN='…' npm run migrate:pg-data -- --project /abs/src/lab-compliance --force --only modu_app.lab_task
```

纪律（脚本与 `verify:migrate-pg` 守着，别绕过）：

- DSN **只从环境变量来**（`--dsn-env` 可换变量名），日志只打脱敏串；不接受命令行 DSN（会进 shell 历史/`ps`）。
- 一个 dataDir **一个事务**：truncate → 批量 insert → setval 修自增 → **提交前逐表核对行数** → commit；
  任一步失败整轮回滚，目标保持原样，重跑幂等。
- 目标 PG 里没有的表**跳过并打印**（结构归平台迁移，脚本不是第二个 DDL 通道）；绝不用 `truncate … cascade`。
- 实测（PG 16，本案例数据）：23 张表 / 519 行，逐表行数核对通过；骨架表与业务表一起搬，
  `modu_auth_credential` / `modu_audit_log` 也在内（口令与审计随迁，迁移后可直接用旧账号登录）。
  行数随数据版本变化，以 dry-run 计划为准。
- **附件元数据**：`modu_attachment` 是**按需建表**（首次上传/列表才建），空库启动时不存在 → 脚本会跳过。
  要迁它，先以超管调一次 `GET /api/attachments` 让表建出来，再重跑迁移；附件**文件本体**永远单独拷
  `.modu/attachments/`，或按 6.6 切 S3。

### 6.4 切换与回滚

- 切：设 `MODU_PG_DSN`（或模板）重启 serve 即生效；`.modu/.data` 不再被读写，**先留着**。
- 回滚：去掉 DSN 重启即回到 PGlite（有数据在 `.modu/.data`），验证通过后再删。
- 迁移完的验证清单：

```bash
curl -s http://127.0.0.1:5190/health            # projectId/app 对、commands 数对
# 登录 + 一条读命令；再核对行数：
psql "$MODU_PG_DSN" -c "select count(*) from modu_app.lab_task"
modu model get --project . --json               # 模型声明 ↔ 真表
modu check --project .                          # 配置侧不因切库而变
```

### 6.5 备份 / 恢复（PG 模式）

```bash
MODU_PG_DSN='…' modu backup  --project .        # 走 pg_dump -Fc，产出 .pgdump（需 pg_dump 在 PATH）
MODU_PG_DSN='…' modu restore --project . --from backup.pgdump --force
```

- PGlite 备份是 `.modubak`，PG 备份是 `.pgdump`，**两种不要混用**（PG 备份恢复不回 PGlite 目录）。
- 恢复破坏性：无 `--force` 不执行；执行前自动先打一份安全备份。
- 凭据不上 argv：服务端把 DSN 拆成 `PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE` 给子进程。

### 6.6 多实例与附件

- DSN 解开了 PGlite 的单写者限制（多实例可以连同一个库），但**调度/outbox 单活仍靠
  `<项目>/.modu/scheduler.lock` 文件锁**：同一项目目录同机多实例只有一个 leader；**跨主机共享卷上的
  文件锁不可靠**（interface 留了 PG advisory lock 的替换点，尚未实现），多实例部署必须由外部编排保证
  只有一个实例承载调度。
  不要用 `MODU_SCHEDULER_LOCK=off` 当「关调度」开关——它的语义是「已确认只有一个实例，直接跑调度」，
  在多实例下会让每个实例都跑（双跑）。
- 附件多实例不要共享本地盘：`MODU_ATTACH_DRIVER=s3` + `MODU_S3_ENDPOINT` / `MODU_S3_BUCKET` / 凭据 env；
  本地驱动缺省落 `<项目>/.modu/attachments/`。
- 多环境（UAT）用 `MODU_PG_DSN_TEMPLATE`：每个环境 `project.json` 的 `id` 不同 → 自动落到不同库；
  两个环境 id 相同会被 `modu check` 拦下（会串库）。

## 7. CLI-only 做不了的（要回仓库态）

- `project_build` / 发布产物（`npm run project:build`）；MCP 的 `project_serve/project_stop/project_build/preview_spec`
  在非仓库态**明确拒绝**，运行改用 `modu serve/hub`。
- spec `migrate`、`doctor`/`catalog`/`grow`/`drift`（dispatcher 独有；npm 安装态部分可用，纯二进制无）。
- `modu cockpit` 无 `modu-cockpit/dist` 时只有 API（评审前端是仓库构建物）；调试期用 hub 页面。
- `npm run verify:*` 全部门禁、`npm run apps` 多应用启动器（npm 安装态可用，纯二进制无）。

## 8. 坑（踩过、按此排）

1. **端口占用即失败**，不顺延；serve/hub 分开显式指定，别让后起的端「静默顺延」到别人的端口。
2. **设口令 / 备份前停 serve**（PGlite 数据目录独占锁）；DSN 模式不受此限。
3. **不拷 `.modu/.data`**：里面有口令摘要与审计；换机要么重种口令，要么走 6.3 迁移。
4. **对外 REST 密钥**：`.modu/api.json` 的 `LAB_API_KEY_FILE` 要在目标机放 `~/.modu-lab-api-key`
   （或改 env 指向别处），否则 `lab-erp` 调用方 401。
5. **MCP 与 CLI 同版本**；二进制态 `modu mcp` 不可用，用并排的 `modu-mcp-<platform>`。
6. **调试产物别提交**：`.modu/.data`、`.modu/.backup`、`.modu/audit`、`.modu/proposals`、`.modu/attachments`、
   `.modu/scheduler.lock`。
