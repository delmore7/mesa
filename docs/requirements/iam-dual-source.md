# IAM 授权数据源双后端（file | db）· 方案与计划

> 状态：✅ 已实现（2026-11-26；P0 + P1 落地，门禁 `npm run verify:iam-db`，file 模式回归零变化）。
> 目标：**通过启动配置项在 `iam.json` 文件与真数据库两套管理机制之间二选一，任一模式下授权数据源保持唯一**；
> 文件模式行为与现状完全一致（零迁移），数据库模式面向「容器升级不丢授权变更 / 身份单源」两个诉求。
> 前置阅读：[iam.md](iam.md)（模型与语义）· [server-runtime.md](server-runtime.md) §2（认证与授权现状）·
> [studio-cockpit.md](studio-cockpit.md) §4（唯一授权源决策）。
>
> 实施备注（2026-11-26）：拍板项 A/B 按推荐落地（A1 / B1）。**唯一偏离是拍板项 C**：
> DSN 形态的 cockpit 矩阵仍直连只读查询；本地 dataDir 形态在 serve 停着时直读库，
> serve 运行中改为**明确提示「无法直读」**（不拿一份运行期不用的 iam.json 充数）——
> 「经 serve 回环只读通道」需要 `project.json` 先有 serve 地址配置，本期待定。


## 0. 一句话结论

**不新建第二套 IAM，也不整体落库**：`IamFileLoader` 本来就是纯策略接口（`iamFile.ts:56-63`，且已设计成可注入——
`auth.ts:189-190`、`logicService.ts:873-889` 三消费方共用一个实例），给它加一个数据库后端实现；
写侧 `iamWrite` 仍是唯一写实现（`iamWrite.ts:1-16`），只是落点分叉。
配置项落在 `<项目>/.modu/project.json`（`iam.source = "file" | "db"`，缺省 `file`）。
被否掉的方案（全落库、纯文件不动、双源并存）见 §7。

**本方案与纲领的关系**：`server-runtime.md:29`「iam.json 唯一策略数据源」的口径改为
「**按 source 单源**：source=file 时 iam.json 唯一，source=db 时骨架库 `modu_iam_state` 唯一」。
iam.json 不再有第二种运行期身份——它在 db 模式下要么不存在，要么只是一次性导入种子（`modu admin iam migrate`）。

## 1. 现状盘点（先说清楚哪些已经有了）

| 能力 | 现状 | 结论 |
|---|---|---|
| 授权热生效（文件） | 懒读 + `(mtimeMs:size)` 指纹缓存（`iamFile.ts:102-151`）；casbin enforcer 指纹变化即重建（`auth.ts:199-221`）；login/超管探针/调度每次现读（`logicService.ts:633-634`、`main.ts:693-705`、`logicService.ts:1098`） | ✅ 文件模式**不需要重启**，有断言背书（`verify-iam-api.ts:777-786`） |
| 唯一读取实现 | `iamFile.ts` 是三消费方共用的加载器（文件头 `iamFile.ts:3-9` 记录了改造前三处分叉的教训） | ✅ 本方案直接复用这个接缝 |
| 唯一写实现 | `iamWrite.applyIamSet`：校验→备份→tmp+rename 原子替换→审计（`iamWrite.ts:279-334`），CLI 与 `PUT /api/system/iam` 两入口共用 | ✅ db 后端在此分叉，不在入口分叉 |
| 库为源的先例 | 凭据 `modu_auth_credential`：库为源、CLI/端点双入口、审计、**单写者锁纪律**（`credentialCli.ts:111-130` 注释原话「PGlite 单写者：serve 还在跑就拒绝（DSN 模式不受此限）」） | ✅ db 后端的锁纪律、DSN 逃生口、审计形态全部照抄 |
| 首启防占坑 | 无 iam.json 时端点 409 `IAM_NOT_BOOTSTRAPPED`，引导必须走本机 CLI（`systemApi.ts:72-84`、`iamMigrateCli.ts:8-10`） | ✅ 语义平移到 db 模式：库空即未引导 |
| 数据目录与锁 | 骨架库 `.modu/.data/system`（modu_cmd_* / modu_auth_credential）；跨进程用 dataLock（`dataLock.ts`，`backup.ts:439` 也走它） | ✅ db 后端落在骨架库，锁机制现成 |
| 项目级配置项先例 | `project.json` 的 `server`（字符串或 `{url, appId}`，随项目走）；密钥只写引用名不写值 | ✅ `iam.source` 同层级；DSN 同「只写引用」纪律 |

**关键事实**：运行时判定层已经全部走快照接口，本方案**不动判定层一行代码**。
工程量集中在两处：db 后端的 loader/写分支，和 §4 的六个「绕过 loader 直读 iam.json」的旁路面。

## 2. 差距（本方案要补的东西）

1. `createIamDbLoader(db)`：实现 `IamFileLoader`，同步快照 + 异步失效（§3.3）。
2. `applyIamSet` 的 db 分支：事务 + 乐观并发 rev + 备份导出 + 审计（§3.4）。
3. `project.json` 的 `iam` 配置段解析与装配路由（§3.1）。
4. `modu admin iam migrate --into db` / `--from db`：双向迁移命令（§3.6）。
5. 六个旁路面 mode-aware（§4）。
6. verify 改造（§6）。

## 3. 推荐架构

```
project.json { iam: { source: "file" | "db" } }        ← 启动装配，二选一
        │
        ├─ source=file ──→ iamFile.ts（现状，零改动）
        │                    指纹 (mtimeMs:size)，statSync 级成本
        └─ source=db ────→ iamDbLoader（新）
                             内存快照 + rev 失效（节流刷新 + 写透失效）
        │                        │
        ▼                        ▼
   IamFileLoader 快照接口：current() / isSuperAdmin()（同步语义不变）
        │
        ▼
   auth.ts allow / login / 超管探针 / 调度 —— 消费方零改动
   （ensureEnforcer / policyMemo 的指纹失效机制原样复用，fingerprint = "rev:<n>"）

写路径（两模式同构）：
   CLI modu admin iam set  ┐
   PUT /api/system/iam     ┴→ iamWrite.applyIamSet（唯一写实现）
                              ├─ file 分支：tmp+rename 原子替换（现状）
                              └─ db 分支：事务 UPDATE … WHERE rev=<n> + 备份导出 + 审计
```

### 3.1 配置项（project.json）

```jsonc
{
  "iam": {
    "source": "db",              // "file"（缺省）| "db"
    "dsnRef": "MODU_IAM_DSN"     // 可选，env 引用名；缺省用骨架库 dataDir
  }
}
```

设计要点：

1. **缺省 file，零迁移**：不写 `iam` 段的项目行为与今天完全一致——本方案对存量项目是纯增量。
2. **配置从项目走，不进启动命令**：与 `project.json#server` 同层级同一纪律（AGENTS.md 2.2.1「后端地址从配置来」）。
3. **DSN 只写引用名**：值从环境注入（`MODU_IAM_DSN` 或自定义名），project.json 进 git 不带密钥——
   与 `apps.json` 的 `*_FILE`、api.json 的 `keyRef` 同一条纪律。
4. **dsnRef 缺省 = 本地骨架库 dataDir**（`.modu/.data/system`）：与凭据同库。
   写 DSN（外部 Postgres）时，库可以是任何 modu 有权建的 schema。
5. **env 覆盖仅限排障**：`MODU_IAM_SOURCE` 只作一次性覆盖，不进清单、不进文档主线——
   与 `MODU_HUB_SERVER` 同语义（配置在项目里，env 是逃生口）。

### 3.2 db 后端的存储形态：单行 state，不是五张范式表

```sql
-- 骨架库（.modu/.data/system 或 DSN 指向的库）
CREATE TABLE IF NOT EXISTS modu_iam_state (
  id          int  PRIMARY KEY DEFAULT 1 CHECK (id = 1),   -- 恒一行
  rev         bigint NOT NULL,                             -- 乐观并发版本
  json        jsonb  NOT NULL,                             -- IamAuthFileExtended 原文（含 resourceAcl/fieldPolicies）
  updated_at  timestamptz NOT NULL DEFAULT now()
);
```

为什么不是 users/roles/orgs/userRoles/rolePermissions 五张表：

1. **写粒度本来就是整份替换**：`applyIamSet` 的语义是「应用一份完整的新授权」（CLI 传整文件、
   端点 PUT 传整份、migrate 产出整份 candidate）。历史上没有也不需要单实体写。
2. **读侧消费的就是整份数组**：casbin 重建要全量 users/roles/userRoles/rolePermissions
   （`auth.ts` policyLines）、org 树裁剪要全量 orgs、`scopeOf` 要归并后的全量 grants。
   范式化五表每次快照都要五表拼装，换来的是运行时用不上的逐实体查询。
3. **校验已经有唯一实现**：`validateIamAuth`（`iamWrite.ts:43-155`，引用完整性 + 超管兜底 +
   dataScope 五档 + scopeRelation/scopeField 联动）在写路径执法，落库不稀释它。
   FK 约束能兜的（引用存在性）只是其中一小块。
4. **演进路径不封死**：将来若做细粒度管理界面（单角色编辑、分页用户表），再范式化或加投影表，
   `IamFileLoader` 接口不变，本节形态是 P0 不是终点。

### 3.3 同步快照与新鲜度（本方案最硬的技术约束）

`current()` 是**同步**的，且被热路径依赖：`pruneFields` 在逐行循环里调 `hiddenFieldsOf`
（`auth.ts:353-360`）、`scopeConditions` 在查询构建里同步调（`auth.ts:324-344`）、
`main.ts` 请求闸门同步调 `isSuperAdmin`（`main.ts:705`）。db 读取是异步的。解法：

- **内存快照 + 节流异步刷新**：`current()` 永远同步返回缓存快照；
  每 ≥`pollMs`（缺省 1000ms，project.json `iam.pollMs` 可调，下限 250ms）后台读一次
  `SELECT rev FROM modu_iam_state`，rev 变了才重读 json 并换快照。
- **写透失效**：同进程写入（端点 / iamWrite db 分支）写完立即刷新快照——
  「端点保存 → 下一次请求按新授权判定」与文件模式同样即时。
- **指纹形态**：快照 `fingerprint = "rev:<n>"`。`ensureEnforcer`（`auth.ts:199-221`）与
  `policyMemo`（`auth.ts:229-253`）的失效判据全是指纹比对，rev 指纹直接复用，零改动。
- **坏数据语义对齐 iamFile**：启动首读坏（json 解析失败 / structuralProblem）→ 抛出，绝不静默降级
  （`iamFile.ts:126-129` 同语义）；运行期变坏 → last-good + `stale:true` + 同指纹只警告一次
  （`iamFile.ts:130-138` 同语义）。DB 模式没有「半个文件」问题，但有「坏 json 行」问题，语义照搬。
- **诚实的新鲜度声明**：跨进程写入（CLI 走 DSN）的生效窗口 = 轮询间隔（秒级），
  不再是文件指纹的 statSync 即时。同进程端点写入不受影响。这是 db 模式的固有代价，写进部署文档。

### 3.4 写路径（iamWrite 的 db 分支）

```
applyIamSet(candidate):
  ① validateIamAuth（唯一校验实现，两模式共用）
  ② countSuperAdmins ≥ 1（超管兜底，两模式共用）
  ③ 无变化检测（json 等价 → unchanged，两模式共用）
  ④ 备份：SELECT json 读上一版 → 写 .modu/.backup/iam-<时间戳>.json
     （格式与 file 模式完全一致，人可 diff 的性质不丢）
  ⑤ 写入（分叉点）：
     file: tmp + rename（现状，iamWrite.ts:317-319）
     db:   BEGIN;
           UPDATE modu_iam_state SET json=<候选>, rev=rev+1, updated_at=now()
            WHERE rev=<读到的 rev>;      -- 0 行命中 = 并发冲突
           COMMIT;                        -- 命中 0 行 → 409 IAM_CONFLICT，提示重读重试
  ⑥ 审计：.modu/audit/admin.jsonl 追加一行，action 同现有（iam.set / iam.bootstrap），
     新增 storage: "file"|"db" 字段；写透失效（§3.3）
```

要点：

1. **CLI 与端点两入口照旧共用**——分叉在落点，不在入口（iamWrite.ts 文件头纪律的延续）。
2. **乐观并发足够**：授权变更是低频管理操作，冲突场景是「两个管理员同时改」，
   拒后者并让他重读是正确语义；不需要行锁排队。
3. **备份格式不变**是刻意的：`.backup/` 里的 iam-*.json 无论哪种模式都是同一格式，
   回溯与人工恢复不分模式。

### 3.5 单写者约束（PGlite 形态的取舍，拍板项 A）

本地 dataDir 形态下 PGlite 是**单写者**（`credentialCli.ts:111-130` 的锁纪律）：

| 场景 | file 模式（现状） | db 模式（本方案） |
|---|---|---|
| serve 运行中，端点改授权 | ✅ 原子替换，热生效 | ✅ 同进程写，写透失效 |
| serve 运行中，CLI 改授权 | ✅ 写文件，指纹热生效（`verify-iam-api.ts:785` 断言） | ❌ **被数据锁拒绝**（与 credential CLI 同纪律：「先停 serve」） |
| serve 停止，CLI 改授权 | ✅ | ✅ 持锁写库 |
| 任意时刻，CLI 带 DSN 改 | —（文件模式无此形态） | ✅ 外部 PG 多连接，无锁；生效窗口 = 轮询间隔 |
| 多 serve 实例同库 | — | ⛔ 本地 dataDir 不可能（单写者）；DSN 形态可行但属多实例话题（另立项） |

**这是 db 模式相对文件模式唯一的功能回退**。缓解：热改走已认证端点（`PUT /api/system/iam`），
或 `--dsn` 逃生口。评审需拍板：接受此回退（A1，推荐），或要求 db 模式下 CLI 自动探测运行中的
serve 并转发到端点（A2，多一套「CLI→HTTP」通道与认证凭据问题，不推荐 P0 做）。

### 3.6 切换与迁移（双向，一次性）

- **file → db**：`modu admin iam migrate --into db --project <目录>`
  （沿用现有 migrate 的算盘/冲突算法，`iamMigrateCli.ts:56-130`，落点从 applyIamSet 文件分支换 db 分支）。
  首启也可以自动引导：source=db 且表空且 iam.json 存在 → 启动日志**明示**「已从 iam.json 导入种子，rev=1」
  并导入（导入后 iam.json 不删除但**不再被读**，见下条）。
- **db → file**：`modu admin iam migrate --from db --out <路径或默认 iam.json>`：导出当前 json 为文件格式。
- **防漂移**：source=db 且 iam.json 存在时，`modu check` 与启动日志都要警告
  「iam.json 存在但 source=db，运行期未使用——避免误改此文件产生假象」。
  两份并存时**只认 source 声明的那份**，不存在合并语义。
- **口令不在迁移范围**（与现有 migrate 同语义，`iamMigrateCli.ts:128`：口令逐个 `modu admin credential set`）。

## 4. 六个旁路面：绕过 loader 直读 iam.json 的地方，全部 mode-aware

这是本方案的主战场。`iamFile.ts:3-9` 的教训——「两处以上实现必然分叉」——历史上不只发生在判定层，
以下六处各自直读文件，db 模式下不改就会出现「判定走库、工具走文件」的双源假象：

| # | 旁路面 | 现状（直读证据） | db 模式要改的 | 分期 |
|---|---|---|---|---|
| 1 | cockpit 权限矩阵 | 矩阵是 iam.json `rolePermissions` 的只读视图（`cockpitMatrix.ts:7-13` 注释自认「不是第二套存储」；`MatrixInput.grants` 注释「`.modu/iam.json` 的原文」`cockpitMatrix.ts:222-223`） | 取数通道按形态分：**DSN → sidecar 直连只读查询**；**本地 dataDir → 经 serve 只读通道**（拍板项 C，见下） | P1 |
| 2 | `modu check` | `check.ts:226-241` 读 iam.json 核对 dataScope↔models 列；iam 结构校验 section 同样读文件 | source 路由：db 模式查库做同两项校验；外加 §3.6 的「未使用文件」警告 | P0 |
| 3 | ChangeSet 的 iam kind | `changeApply.ts:29` 引 validateIamAuth/countSuperAdmins，`changeApply.ts:214-216` 处理 `kind:"iam"`（提案 → 写 iam.json → 按 target 回滚） | **P0 禁用**：source=db 时应用 iam kind 直接报错「授权数据源是库，iam 变更走 CLI/端点」。是否做库内提案/回滚语义 = 拍板项 B | P0（禁）/ P2（若做） |
| 4 | credentialCli 找 user | `credentialCli.ts:36, 90-105` 读 iam.json pickUser | db 模式查库（CLI 停服态可开库；DSN 直连）。锁纪律它本来就有 | P1 |
| 5 | 首启引导判定 | `systemApi.ts:72-84`：无 iam.json → 409 + CLI 引导门槛 | 判定改为「库空即未引导」，409 语义与 CLI 门槛逻辑平移，防占坑设计不弱化 | P0 |
| 6 | backup / iamWrite 备份 | `backup.ts:14-15` 注释「授权在项目文件里」；写前 `copyFileSync` | db 分支改为导出上一版 json（§3.4 ④）；backup.ts 的注释与清单口径同步（库模式下授权在 dataDir 里，随数据卷走） | P0 |

（§4 与 `backup.ts:439` 的 findLiveLockHolder 无冲突：数据目录备份前要求持锁者不在，db 模式同样适用。）

**拍板项 C（cockpit 矩阵取数）**，三个候选：

- **C1（推荐）：DSN 形态直连只读；本地 dataDir 形态走 serve 提供的本机回环只读端点**
  （如 `GET /api/system/iam` 的回环孪生：回环 + Origin 校验免 token，与 cockpit sidecar 同一条准入纪律，
  只读、不带凭据字段——iam 数据本来就不含凭据）。矩阵保持「视图不是第二套存储」的纪律。
- C2：cockpit 只在 CLI 导出快照后读文件（离线语义，矩阵可能滞后，体验差）。
- C3：sidecar 直接开本地 dataDir（⛔ 否：serve 持锁时 sidecar 开不了库，单写者约束决定这条路不通）。

## 5. 治理口径的三个拍板项（评审时定，代码前定）

| # | 问题 | 选项 | 本方案倾向 |
|---|---|---|---|
| A | db 模式下 CLI 在 serve 运行时改授权被锁拒绝（§3.5），接受吗 | A1 接受（热改走端点/DSN）/ A2 CLI 自动转发端点 | **A1**（A2 引入 CLI→HTTP 通道与凭据问题，收益不值） |
| B | ChangeSet 的 iam kind 在 db 模式 | B1 禁用（IAM 与 credential 同档：审计+备份治理，不进评审/晋升面）/ B2 做库内提案与回滚 | **B1 起步**（评审面价值待 P2 复核；「配置进镜像、数据进卷」的回滚模型对 IAM 本来就不适用——授权变更应随数据卷存活，这正是本方案的动机之一） |
| C | cockpit 矩阵取数通道（§4 #1） | C1 / C2 / C3 | **C1**（C3 技术上不通） |

## 6. 分期与验收

### 6.1 分期

- **P0（打通读写闭环，约 2–3 人日）**：project.json `iam` 段解析与装配路由（`logicService.ts:873` 一处装配点）；
  `createIamDbLoader`（§3.3 全部语义）；`applyIamSet` db 分支（§3.4）；`modu check` 路由 + 未使用警告（§4 #2）；
  ChangeSet iam kind 禁用（§4 #3）；首启判定与自动导入（§4 #5 / §3.6）；`migrate --into db / --from db`。
- **P1（旁路面收口，约 2 人日）**：cockpit 矩阵取数（拍板项 C1）；credentialCli pickUser 查库（§4 #4）；
  部署文档（deploy.md 增补：容器卷建议、新鲜度声明、DSN 纪律）。
- **P2（按拍板与反馈）**：库内提案/回滚语义（若 B2）；`verify:iam-api` 的 db 模式全量段；轮询参数化调优。

### 6.2 验收标准（verify 改造）

1. **file 模式回归零变化**：`verify:iam` / `verify:iam-api` / `verify:scope` / `verify:server`
   现有断言全绿，不删不改任何现有用例。
2. **db 模式新段**（`verify:iam-api` 加 D 段；若拆独立脚本，随实施在 `package.json` 与
   `verify:all` 清单同步登记）：
   - 端点写入 → **下一次请求**按新授权判定（403/200 翻转，对齐 `verify-iam-api.ts:785` 的文件模式断言）；
   - CLI 停服态写入 → 起服后生效；CLI 在 serve 运行时被锁拒绝（断言拒绝文案）；
   - 并发写（模拟两份 candidate 同 rev 提交）→ 恰一个成功、一个 409 IAM_CONFLICT；
   - 备份：db 分支写前 `.backup/iam-*.json` 存在且内容为上一版；审计行带 `storage` 字段；
   - 坏 json 行：运行期 last-good + stale；启动首读坏 → 起服失败且报错可见；
   - 超管兜底 / validateIamAuth 拒绝路径：两模式行为一致（同一份校验实现的双跑断言）。
3. **切换等价**：file→db 导入后，`describe()` 的 users/roles/orgs/grants/casbinPolicies 计数与 file 模式一致；
   db→file 导出后 `verify:iam` 全绿。
4. **旁路面**：source=db 时 `modu check` 跳过 iam.json 校验并警告；ChangeSet iam kind 应用被拒；
   cockpit 矩阵出数与库一致（P1 后）。
5. 文档门禁：`verify:docs` 索引与链接可达（本文件已在两处索引登记）。

### 6.3 明确不做（本期）

- ⛔ 范式化五表（§3.2 第 4 条：等细粒度管理界面立项再说）。
- ⛔ 多 serve 实例共享本地 dataDir（PGlite 单写者，物理不可能；DSN 形态的多实例属另一个话题）。
- ⛔ db 模式下对 iam.json 的运行期「回写镜像」（防漂移的正确做法是警告未使用，不是同步两份）。
- ⛔ LISTEN/NOTIFY（外部 PG 有此能力，但轮询间隔 1s 已满足授权变更的时效需求；引入它要处理
  断连重订阅，P2 再评估）。

## 7. 被否掉的方案（为什么不是它们）

| 方案 | 否决理由 |
|---|---|
| **全落库**（iam.json 彻底退役，库是唯一形态） | 强迫所有项目走库迁移（examples/七个项目、trend 全要动）；文件形态对单机小项目是更轻的正确选择；且失去「配置可 diff 可回滚」的既有面（ChangeSet 对 iam kind 的覆盖）。双后端让两种形态各服务各的场景。 |
| **纯文件不动**（现状即终态） | 两个真实诉求解不了：① 容器形态「配置进镜像、数据进卷」（AGENTS.md §10）下，iam.json 进镜像 = 每次改授权要么重打镜像要么手工挂卷，升级即丢变更；② 身份被劈成两半（账号在文件、口令在库 `modu_auth_credential`），库形态能让账号与口令同库同备份策略（backup.ts 的「凭据不进备份」纪律不受影响——授权不是凭据）。 |
| **双源并存合并**（iam.json 与库同时生效、取并集/优先级） | 「唯一真源」不变量被破坏，漂移问题从「两份实现分叉」升级成「两份数据打架」；任何优先级规则都会在某天产出「谁也解释不了」的授权状态。本方案的 source 二选一就是对它的否定。 |
| **blob 存库但 CLI 继续写文件再自动同步进库** | 同上：同步链 = 第二条写路径 = 分叉温床；且 CLI 写文件时 serve 若在跑，文件指纹会先把旧数据热生效一遍再同步，出现中间态闪烁。 |

## 8. 风险与诚实清单

1. **两套机制 = 分叉风险常驻**：接口只有一个（`IamFileLoader`）、写入口只有一个（`applyIamSet`），
   但 §4 的六个旁路面历史上就绕过接口，P0/P1 若没收口干净，db 模式会出现「判定走库、工具走文件」。
   验收 §6.2-4 专门盯这个。长期建议：旁路面收敛后，把「读 IAM 必须经 loader 或 iamWrite.read」
   写进 AGENTS.md 纪律（实施期同步）。
2. **新鲜度语义要写进用户文档**：「跨进程 CLI（DSN）改授权，秒级生效」与文件模式的「statSync 即时」
   有差异，运维排障时容易被误判为「没生效」。`describe()` 与启动日志应明示当前 source 与 pollMs。
3. **`describe().source` 的口径**：现状返回相对路径（`auth.ts:369`）；db 后端应返回
   `db:<dataDir 或 dsnRef 名>`，诊断面板（cockpit 总览）同步适配，否则运维看到的 source 是空。
4. **iam.json 2MB 上限**（`iamFile.ts:65-66`「IAM 是配置不是数据」）在 db 模式下的对应物：
   jsonb 单行没有文件大小问题，但 `validateIamAuth` 的规模语义仍然适用（授权面爆炸是设计问题不是存储问题），
   db 分支保留同一上限校验，两模式同口径。
5. **首启自动导入的歧义**：source=db 且库空且 iam.json 存在时自动导入（§3.6）是便利，
   但若用户本意是「换库换授权、旧文件别动」，自动导入会带进旧授权。缓解：自动导入只在
   **表完全不存在**时发生（首次启用 db 模式），表存在但为空（被清过）一律 409 走显式 migrate；
   导入动作必须打审计行 `iam.bootstrap.db`。
