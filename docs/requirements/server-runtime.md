# server 运行时：认证 / 数据代理 / 参数 / 调度 / 导入 / outbox / replay / 租户（P0–P2 全量）

> 状态：✅ **本轮实施（2026-10-31）**。每节含语义规格与验收（`npm run verify:runtime`）。
> 上游依据：[backend-reuse-and-permission.md](backend-reuse-and-permission.md)（铁律 7）、
> [enterprise-hardening.md](enterprise-hardening.md)（①授权/③CAS/②outbox 语义）、
> [business-logic.md](business-logic.md) §3.4.8（四来源共用一条命令管道）、
> [iam.md](iam.md)、[studio-scope.md](studio-scope.md) §1b（凭据不进项目文件）。
> 实现落位：`modu-server/src/`（authStore/jwt/casbin/dataProxy/params/outboxWorker/scheduler/import/replay）。

---

## 0. 依赖关系一句话

**认证是钥匙**：actor 从 token 解析后，①建好的授权器（权限码判定 + 数据范围条件生成）才从
"占位"变"闭环"；数据代理把行级下推**真正执行**；写入网关补齐铁律 2 的服务端形态；
参数表给"改阈值不发版"提供运营载体；调度/导入补齐四来源里缺的两个。

---

## 1. 认证（P0#1）

### 1.1 语义规格

- **身份来源 = token**（铁律 7）。本地账号登录：`POST /api/auth/login {username, password}` →
  `POST /api/auth/refresh`（滑动续期）→ 后续请求带 `Authorization: Bearer <JWT>`（HS256）。
- **口令摘要存 server 自有库** `modu_auth_credential(user_id primary key, password_hash, updated_at)`
  ——绝不进项目目录/项目文件（studio-scope §1b 的服务端对位）。散列用 node:crypto `scrypt`
  （无新依赖；bcrypt/argon2 为后继可换，摘要头带算法标记）。
- 用户身份（username → user.id、角色、组织）来自 IAM 授权数据源（**按 source 单源**：
  `project.json#iam.source=file` 时唯一来源是 `.modu/iam.json`；`=db` 时是骨架库
  `modu_iam_state`，见 [iam-dual-source.md](iam-dual-source.md)）；
  server 登录 = 在 IAM users 里找 active 用户 + 在自有凭据表验散列。**不把口令写进 IAM 文件**。
- JWT 载荷：`{ sub: user.id, username, exp }`；签名密钥 `MODU_JWT_SECRET`（环境变量，缺失时
  生成进程内随机密钥并在启动日志**明示「令牌不跨重启有效」**——开发语义，不是默认放行）。
- **逃生口（显式且唯一）**：`MODU_AUTH_DISABLED=1` 时跳过 token 校验、actor 取请求体
  （`X-Modu-Actor` 或 body.actor）——仅供本地开发与既有测试；启动日志必须打印醒目警告。
  该旗标为临时迁移设施，认证语义稳定后收紧（先改本文档）。
- **每个请求的 actor 解析**：`Authorization: Bearer` → verify → `sub`；无 token 且未禁用认证 → 401。
- **SSO（P2#18，环境门控）**：设置 `MODU_OIDC_ISSUER` 时，`POST /api/auth/oidc` 接受 id_token，
  用 jose 从 issuer 的 JWKS 验签，`sub` 映射到 IAM users（按 username 匹配，找不到 → 403 未 provisioning）。
  未配置 issuer 时端点 404。
- **管理员重置口令 = 强制对方下次登录改口令**（2026-11-11 接线）：
  - 写入口径：`PUT /api/system/users/:id/credential`（要 `modu.system.user.write`）落库时置
    `must_change_password = true`；用户自助改密置 `false`（同一条 update，避免「口令改了、标记还在」）；
    播种脚本（`scripts/seed-example-credentials.ts`）置 `false` —— 示例口令本来就是公开的。
  - 读出口径：`POST /api/auth/login` 与 `PUT /api/auth/password` 的响应都带 `mustChangePassword`。
    **登录不因标记失败**：阻断会让「忘了新口令的人」连改口令的入口都到不了。
  - `PUT /api/auth/password {currentPassword, newPassword}`：自助改密，**必验旧口令**（只凭有效
    token 就能改密 = token 泄露即账号丢失），强度走 core 的 `validatePassword`（不在服务端另写一份），
    成功后**换发一枚 token** 返回 —— 否则 `updated_at` 前移会让「改口令即失效」把刚才那枚也作废，
    用户改完就被踢回登录页。

### 1.2 验收（verify:runtime）

1. 登录错误口令 401；正确口令得 JWT；带 token 的命令执行 actor = sub；
2. 无 token（未禁用）→ 401；`MODU_AUTH_DISABLED=1` 时旧行为可用且日志有警告；
3. 凭据在自有表，项目目录无口令文件（扫 `.modu/` 断言无 password 字段）；
4. JWT 篡改/过期 → 401。

---

## 2. casbin enforce 接入（P0#4）+ 资源 ACL + 字段权限（P2#14）

### 2.1 语义规格

- **casbin 与 IAM 判定同源**：enforcer 的策略从 IAM state 生成——`g` = userRoles、
  `p` = rolePermissions（permissionCode）+ `p, super_admin, *`；模型 = RBAC + keyMatch2 + `*`。
  `allow()` 改为 casbin `enforce(actor, permissionCode)`；`effectivePermissions`（数据范围）不变。
  keyMatch2 使 `biz.measurement.*` 形态的授权可用（精确码不受影响）。
- **资源 ACL**（`modu_resource_acl`，IAM 文件可选字段 `resourceAcl: [{resource, subject, effect: allow|deny}]`）：
  deny 优先于 allow；在权限码判定**之后**叠加（资源级例外）。
- **字段权限**（可选字段 `fieldPolicies: [{resource, role|user, field, policy: read|write|hidden}]`）：
  `hidden` → 数据代理返回前**删除该字段**；`read` → 可见；`write` → 可写（写网关校验）。
  归属判定：用户的任一角色命中即生效（宽语义，与 effectivePermissions 一致）。
- **多租户（P2#13）**：设置 `MODU_TENANT_ID` 后，数据代理对每条查询/写入注入 `tenant_id = <id>`
  条件（scopeConditions 增 `tenantEq` 形态）；RLS 仅为可选兜底（PG 迁移模板注释，默认关闭，铁律 7）。

### 2.2 验收

1. `biz.measurement.*` 授权下 `biz.measurement.update` 通过 casbin；
2. super_admin 通配放行；无授权拒绝；
3. deny ACL 压过 allow；hidden 字段不出现在代理响应；写 hidden 字段被拒；
4. 设租户后代理查询带 tenant 条件。

---

## 3. 数据源代理（P0#2 读 + P0#3 写网关）

### 3.1 语义规格

- **数据源定义**：项目模式读 `.modu/datasources.json`（脚手架已有约定），字段沿用浏览器
  数据源定义（id/kind/baseUrl/readOnly/凭据引用）。代理只支持 `postgrest` 与 `rest` 两类
  HTTP 数据源（PG 直连类浏览器本就不能连，属后继服务端直读）。
- **读**：`GET /api/data/:dsId/:resource?...filters` → 权限码
  `modu.resource.<resource>.read`（casbin）→ ACL → 数据范围条件（scopeConditions）→
  与用户 filter 合并（**服务端条件下推**：PostgREST 语法 `org_id=in.(...)`、`owner_id=eq.x`、
  租户 `tenant_id=eq.x`）→ 服务端解析凭据引用（tokenRef → env，**secret 不过浏览器**）→
  转发 GET → 字段权限裁剪 → 记 `modu_data_access_log` → 返回。
- **写**：`POST/PATCH/DELETE /api/data/:dsId/:resource(/:id)` → 铁律 2 服务端形态：
  ① 数据源 `readOnly !== true` 且 `writable === true`（显式白名单，配置只能收紧）；
  ② 权限码 `modu.resource.<resource>.update`（动作名与权限矩阵共用 `RESOURCE_ACTIONS`，见
  [iam.md](iam.md) §3.7；此处曾写 `.write`，与矩阵生成的 `…update` 分叉，表现是「勾了编辑、写照样 403」）；
  ③ ACL；④ 字段 write 权限（写 hidden 字段拒绝）；
  ⑤ 全部通过才转发，**审计必写**（actor/动作/资源/条件）。违反任一 → 403/422 且零外联。
- **零直连纪律不变**：浏览器仍不得直连数据源写（前端门禁不变）；代理是唯一合法写通道。

### 3.2 验收

1. 有 token + 授权：读请求带下推条件（对 loopback 假 PostgREST 断言转发的 query）；
2. 无权限码 → 403；deny ACL → 403；hidden 字段被裁剪；**过滤/排序点名 hidden 列 → 403**；
3. `writable !== true` 的数据源写 → 403 零外联；白名单数据源写成功且审计落库；
4. `MODU_TENANT_ID` 注入生效。

### 3.3 读路径新增的四个阶段（2026-11-02，roadmap 方案 A/B/F2 + 键集分页）

§3.1 那句「转发 GET → 字段权限裁剪 → 返回」是 2026-10 的形状。现在 `read()` 在中间多出四个阶段，
**每条通道走到哪一步是明确的**（这张表是使用侧的边界，出问题先按它定位）：

| 阶段 | 谁解释 | 键与形态 | 通道边界 |
|---|---|---|---|
| 聚合 | 仅本机项目库 | `select=列(sum/count/avg/min/max…)` + `group=列`；函数名只从 `AGGREGATES` 白名单取（按**自有属性**判，原型键不放行）；出口把 `__g0`/`__a0` 改名成声明式键 `列_函数` | 外部通道**在转发前拒 422 `AGGREGATE_UNSUPPORTED_UPSTREAM`**（判据 = 解析器自己的片段谓词，`关系(列)` 那种括号不算聚合，仍按上游语义转发），且 `group` 单独在转发前删除 |
| 关系展开（embed） | 仅本机项目库 | `select=关系(列…)`，深度固定为 1；关系唯一来源是 `.modu/models.json` 的 `relations` | 服务端**第二次批量回读**（`in.()`），不发 SQL join、不建视图；主表 >2000 行拒答 |
| 总数 | 两条通道同口径 | 控制键 `?count=exact\|planned\|estimated` → 响应 `Content-Range: start-end/total`；转发外部 PostgREST 时**换回标准 `Prefer` 头** | `planned/estimated` 读 `pg_class.reltuples`，与外部 `estimateRows` 是同一个数；估不出来回**星号**，不补 0 |
| 键集游标 | 仅本机项目库 | `?cursor=`（base64url JSON）→ 响应头 `x-modu-next-cursor` | 外部通道带 `cursor` 直接 **422 `CURSOR_UNSUPPORTED_UPSTREAM`**；与 `range` 互斥（`PAGING_CONFLICT`）；绑定发出它的那串排序键（`CURSOR_MISMATCH`） |
| 字段策略 × 过滤/排序 | **两条通道都在分派前**（同一个 `referencedColumns` 判据） | `where` 的键 + `order` 的列名（`列:desc` 与 `列.desc` 两种写法都算）逐个 `fieldPolicyFor` | 命中 hidden → **403 `HIDDEN_FIELD_FILTER` / `HIDDEN_FIELD_ORDER`** 并点名这一列；外部通道**转发前**拒（上游零命中）；只判客户端点名的列，服务端注入的范围条件不自拒 |

三处必须记住的实现事实：

1. **响应头是路由层写的，不是代理层**：代理返回 `contentRange` / `nextCursor`，
   [main.ts:846](../../modu-server/src/main.ts#L846) 写 `content-range`（**没问总数时不补这个头**），
   [main.ts:854](../../modu-server/src/main.ts#L854) 写 `x-modu-next-cursor`（**头里没有这个键 = 这条通道发不出游标**，
   与空串「到底了」是两种状态）。跨源时还要 `access-control-expose-headers`
   （[main.ts:313](../../modu-server/src/main.ts#L313)），否则浏览器读不到这两个头。这一段整条曾缺失，即 roadmap §8.1 的 F2。
2. **类型错是调用方的错，不是 500**：`22P02`（invalid_text_representation）的来源永远是调用方给的值
   （把字符串比较符喂给 uuid 列最常见），所以在 [dataProxy.ts:213](../../modu-server/src/dataProxy.ts#L213) 归一成 422 可操作错误，
   聚合/关系的语法错同理由 `QueryError` 转 `ProxyError(422)`（`:565`、`:611`）——**不透传成 500**。
3. **字段策略有三条前置判定，普通读仍只在出口**：普通读的裁剪点是
   [dataProxy.ts:879](../../modu-server/src/dataProxy.ts#L879) 的 `pruneFields`，按**精确列名**匹配。
   改名与二次取数会让这条出口够不着，所以三处**在生成 SQL / 发第二条请求之前**判：
   聚合按**源列**（分组列 + 每个聚合的列）逐个 `fieldPolicyFor`，hidden 直接 403
   （[dataProxy.ts:754-761](../../modu-server/src/dataProxy.ts#L754)，2026-11-03 修 roadmap §9.7 P1-1——
   修复前 `amount(sum)` 出口改名成 `amount_sum`，出口裁剪永不命中，四个函数与分组值全部照传）；
   embed 查目标主键的可见性（[dataProxy.ts:1005](../../modu-server/src/dataProxy.ts#L1005)），
   并区分 `__permission_denied` / `__scope_denied` / `__fk_missing` 三种「没拿到」；
   **过滤与排序按客户端点名的列**（[dataProxy.ts:781-797](../../modu-server/src/dataProxy.ts#L781)，
   2026-11-03 收口 §9.7 P1-3 的另一半，roadmap 方案 A）：`where` 的键与 `order` 的列名逐个
   `fieldPolicyFor`，命中 hidden 直接 403 并点名这一列（`HIDDEN_FIELD_FILTER` / `HIDDEN_FIELD_ORDER`）。
   修这条的理由不是「语法不干净」，而是**出口裁剪挡不住探测**：那一列的值看不见，但
   ①`?col=eq.x` 回不回行是一个比特，②`?order=col:desc` 把整列的**全序**一次交给调用方
   （门禁 ㊭ 的修复前实测：看不见金额，却拿到了按金额排好的完整行序 `qty` = 4,2,1,1,1）。
   三条前置判定的边界，逐条都有断言钉着，写错方向比漏判更难发现：
    - 判的是**客户端点名的列**（`userQuery`），不是注入数据范围之后的 `query`——own_org 的人
      每次读都被服务端注入 `org_id=…`，若那一列对他 hidden，扫注入后的串会让他**所有**请求自拒
      （㊴ 正向、㊵ 反向：他自己点名 `org_id` 仍然拒）；
    - `select` 里的 hidden 列**不在这里拒**：投影是可见性问题，出口裁剪就是正确答案（㊲）；
    - `buildSelect` 为游标兜底补的 `id` 不单独判：那是服务端选择，且游标只会由一条
      已通过本闸门的查询发出；
    - 列名集合由**解析器自己导出**（`referencedColumns`，[pgliteQuery.ts](../../modu-server/src/pgliteQuery.ts)），
      代理不再写一份「哪些键算列名」——两份保留键名单分叉的代价是有请求绕过闸门。
      外部通道虽由上游解释语义，字段策略仍在**转发前**生效（`verify:runtime` §4 断言上游零命中）。

### 3.4 验收（新增部分）

- `verify:agg`（H 系列在**真实 `serve` 进程**里跑：H3/H4/H6/H8/H10 断言 `content-range` 头，H9/H19 断言 CORS `expose-headers`，
  H11/H13 断言 provider 取到真实总数，H14–H21 断言游标头的三态，H22–H25 断言页面运行时把三态走通）与 `verify:embed`：
  聚合等价性（G 系列新旧对拍）、三态计数、关系深度/批量上限、三种拒绝标记；
- 端到端（真实 `serve`）：请求一页 → 断言响应头带总数与游标——只在代理层测会漏掉路由层，F2 正是这么漏的；
- 外部 HTTP 通道上的聚合形态**有断言了**（roadmap §9.7 P1-3，2026-11-03）：`verify:runtime` §4 在回环假 PostgREST 上
  断言 422 `AGGREGATE_UNSUPPORTED_UPSTREAM`、拒绝发生在转发**之前**（上游请求计数不变）、普通投影照原样透传、
  `select=label,department(name)` 不被闸门误吞；`verify:agg` §9（H26–H28）断言界面文案口径——
  通道边界说得出口且**不折叠成 0**；`verify:datastat:browser` 在**发布物 + 真实 chromium** 上断言那一屏真的这么显示
  （项目库卡出合计、外部卡数值位是「—」、边界话说出口，且浏览器发出的聚合也没漏到上游）。
- `verify:embed` §2b（㉗–㉞）钉住 `关系(*)` 的「全部**可见**列」语义与混写 400，`verify:agg` §2b（㉞–㊥）
  与 §3（㊦–㊨）钉住聚合的源列策略判定和白名单只认自有属性。
- 过滤/排序命中 hidden 列**有断言了**（roadmap 方案 A，2026-11-03）：`verify:agg` §2c（㊩–㊵，13 条）
  在项目库通道钉住等值探测 / 二分探测 / 六个算子 / 同列 OR / 两种 order 写法 / 拒在计数之前 /
  `select=*` 口径不变 / 服务端注入不自拒 / 客户端点名仍拒；§8 的 H19b–H19d 在**真实 `serve` 进程**
  里断言 403 与点名列的文案原样到浏览器；`verify:runtime` §4 六条覆盖外部 HTTP 通道，其中两条是
  **上游请求计数不变**（拒绝发生在转发之前）。修复前实测的三处红：㊦ 回命中行、㊪ 回按隐藏列排好的
  行序、㊭ 先付了 count 再报权限——都不是「返回空集」这种安全形态。

---

## 4. 真 PG 通道（P0#5）

- `openServerDb`：无 `MODU_PG_DSN` → PGlite（现状，默认）；有 → `pg.Pool` 适配同一
  `{ query, transaction, close }` 接口，**迁移 SQL 与存储层完全共用**（UoW 接口不变，
  business-logic.md §9 的"换真 PG 只改 store.ts"兑现为"改一个适配器"）。
- 本门禁零外网：真 PG 路径以"同一 SQL、同一接口"的结构断言 + PGlite 全量行为测试守护；
  对真实 PG 的连接冒烟属部署验收（需 live PG，见 deployment.md）。

---

## 5. 参数表（P0#6）

- **表**：`modu_param(id, scope, scope_key, key, value jsonb, version, updated_at, updated_by)`；
  scope ∈ `global | org:<orgId> | site:<siteId>`（business-logic.md §3.6 的 site/org/global）。
- **解析**：`resolveParams(actor)` 按 actor 组织树取 `site → org → global`，后者兜底；
  结果整体作为 `CommandInvokeOptions.params` 注入命令执行（**规则里 `params.<key>` 的运营载体**）。
- **端点**：`GET /api/params`（解析后视图）、`PUT /api/params/:scope/:key`（权限码
  `modu.param.write` + 审计）。维护 UI 随 P7 UI 批次（服务端能力先行）。
- 验收：三档覆盖关系（site 压 org 压 global）；PUT 落审计；命令执行收到解析后的 params
  （示例：`params.nowNs` 类锚点经参数表供给）。

---

## 6. outbox 投递器（P1#7）

- **事件从哪来**（两条口，同一个 `uow.enqueue()`）：
  ① 命令的 `emit` 声明（business-logic.md §3.4.4）——**纯配置项目发布事件的唯一通道**，
  在事务内、persist 之后求值 `$引用`，与业务表**同一条提交**落 `modu_outbox`；
  ② 代码插件返回 `patch.events`。
  命令被拒（validate/decide）→ 主事务回滚 → outbox 不留痕（拒绝留痕走 `onReject` 的独立事务，只写业务证据表、不发事件）。
  `emit` 里 `$引用` 解析为 undefined → `STEP_REF_DANGLING`（与 persist 同口径，宁拒绝不发半个 payload）。
- 语义沿用 SEMANTICS §5.7（至少一次/按 name 有序/指数退避/死信）。**投递目标 = 集成定义**：
  `IntegrationSpec` 新增可选 `events?: string[]`（effect 必须为 write，校验器强制）——
  outbox 事件名命中即 POST payload（`{name, payload, createdAt}`）。
- **发布/订阅双向对齐**（校验告警，不是错误）：`emit`/`patch.events` 的名字没有集成订阅 →
  `EVENT_NO_SUBSCRIBER`；集成订阅了没有任何命令发布的事件名 → `EVENT_NO_PRODUCER`。
  理由是这类故障的症状最难查：事件安静地躺在 outbox 里永远 pending，页面上一切正常。
- `outboxWorker`：周期（`MODU_OUTBOX_INTERVAL_MS`，默认 30s）扫描
  `dispatched=0 ∧ dead_letter=false ∧ (next_attempt_at is null or ≤ now)`，逐事件投递：
  成功 → `dispatched=1`；失败 → `attempts+1`、`next_attempt_at = now + backoff(attempts)`
  （2^n × 30s）；`attempts ≥ 8` → `dead_letter=true`（人工对账）。`deliverFn` 可注入（测试零网络）。

---

## 7. 定时任务（P1#8）与导入（P1#9）

- **调度**：`.modu/schedules.json`：`[{id, everyMinutes | cron, timeZone?, command, input, actor, catchUp?, catchUpMax?}]`
  （触发方式二选一：`everyMinutes` 固定间隔，或 5 段标准 `cron` + 可选 IANA `timeZone`；
  两者都缺即校验失败；同给时运行期以 `cron` 为准。`modu check` 用同一套
  `parseCron`/`isValidTimeZone` 做交付态自检，不再出现「运行期能跑、交付态判红」的假红）。
  `scheduler` 启动即装载，触发 = `service.invoke(command, input, { actor, source: "timer" })`
  ——四来源共用一条管道（§3.4.8）。
  **多实例单活**（§11.1）：只有拿到调度文件锁的实例才 `scheduler.start()`；同项目目录被两个
  `serve` 拉起时，第二个实例只读调度信息、不跑调度。
  手动触发端点 `POST /api/schedules/:id/run`（权限 `modu.schedule.run`）。
- **导入**：`POST /api/import/:command` body `{ rows: [...] }`（JSON）或 `text/csv`
  （首行表头；仅 JSON 类型值）→ 逐行 `invoke`（幂等键由命令自身保证）→
  汇总 `{ total, ok, failed, errors[] }`（错误带行号与可读原因，部分成功不回滚——幂等可重放）。
  权限 = 命令自身 permission；审计自然产生（source=import）。

---

## 8. 历史重放（P2#15）

- `POST /api/replay/:command` body `{ input, params? }` → 执行器 **dryRun 模式**：
  全管道照跑（插槽/审计），但事务**强制回滚**，审计 `status: "dryrun"`，返回
  `{ ok, data: { patches, derived, decision }, note }`——"如果现在重放这条输入会发生什么"。
- 规则集版本锚点：bundle 由 git 管理（`.modu/*.json`），重放审计记录当时的 bundle 摘要
  （`logicBundleDigest`），跨版本对比 = 对两份输入分别 dryRun 后 diff patches。

---

## 9. 验收门禁

| 门禁 | 内容 |
|---|---|
| `npm run verify:runtime`（新） | 上述全部：真跑 PGlite + 127.0.0.1 假上游（零外网） |
| `npm run verify:instance-lock`（§11） | 调度文件锁单活 + 登录限流跨进程累计（见 §11.3） |
| `npm run verify:binding`（新） | 前端绑定优先序 + 命令通道错误语义（见 §10；零网络） |
| `verify:logic` | dryRun 不破坏既有断言 |
| `verify:server` | 产物态继续通过（新端点与中间件随产物分发） |
| AGENTS 第七节 | verify:runtime / verify:scope 登记进清单 |


---

## 10. 跨源部署与前端绑定（2026-11-01，req-20261101-distributed-app-binding）

**形态**：前端（hub / 静态发布）与后端（`serve`）不同源，前端需显式知道连哪个实例。

### 10.1 前端绑定

地址解析优先序（`packages/core/src/server/config.ts`）：

1. `?server=<baseUrl>`（运行期选择实例；同一份前端可切换）— **同时也是配置源**：前端会去
   `{server}/__modu/config` 取只读配置，所以分开部署只需 `?project=x&server=…` 两个参数
   （`?hub=` 仍可显式覆盖配置源）
2. `window.__MODU_SERVER_URL__`（宿主注入 / 发布产物内联，`project:build --server=…`）
3. `import.meta.env.VITE_MODU_SERVER_URL`（构建期）
4. 同源（缺省；单机行为不变）

`?app=<id>` 是应用标识（与项目 id 分离），缺省 null。`bootstrapConfig()` 在读取配置前调用
`initServerConnection()`，并把绑定结果（来源/地址/应用）打进启动日志；`getServerBinding()` 供界面自检。

### 10.2 服务端自检字段

`GET /health` 增：`appId`（单应用=该 id；多应用=null，须用 `/api/app/<id>/…`）、`appCount`、
`version`（`MODU_VERSION` > package.json > `dev`）、`logic{rules,commands,integrations}`。
**不回密钥、不回密钥文件路径。**

### 10.3 跨源白名单

`MODU_CORS_ORIGINS`（逗号分隔，如 `http://127.0.0.1:3305`）：

- 只回显**命中白名单**的 `Origin`，不输出 `*`；缺省空 = 不产生任何 CORS 头（同源部署零变化）；
- 预检 `OPTIONS` → `204`，允许方法 `GET/POST/PUT/PATCH/DELETE/OPTIONS`、头 `authorization,content-type,x-modu-actor`；
- 白名单是**部署配置**，不是项目配置（不同项目共用同一实例时不会互相放宽）。

### 10.4 命令通道（浏览器侧）

`command.invoke` 由 `createServerCommandRunner()` 转发到 `POST /api/cmd/<name>`（`source:"ui"`），
带 `Authorization: Bearer`。错误码：`SERVER_NOT_CONFIGURED`（零请求）/ `UNAUTHORIZED`（401，清 token）/
服务端业务码 / `HTTP_<status>`（响应形状不符）/ `SERVER_UNREACHABLE`。**不自动重试**。

### 10.5 服务端只读配置端点

`serve` 也提供 `GET /__modu/config`（与 hub 同一份实现 `projectConfig.ts`，同一份快照）：

- 只读、只认 loopback Origin（与 hub 窄例外 4 同一纪律）、载荷不含凭据（`iam` 已剥 `passwordHash/session`）；
- 单应用返回该项目配置；**多应用进程返回 400 + 应用清单**（不猜、不取别人的配置）；
- 跨源访问时仍需 `MODU_CORS_ORIGINS` 放行 UI 源。

### 10.6 认证态（浏览器侧）

- 401 是**可观察状态**（`packages/core/src/server/authState.ts`）：数据代理与命令执行器上报，任一成功响应清除；
- 外壳在「server 模式 + 需要登录」时显示「去登录」横幅；
- 项目 `auth:"none"` 只放行 IAM 门，**serve 仍要 JWT**：server 模式且无 token 时 workbench 自动进 `#/login`。

### 10.7 多应用路由前缀（S2）

`?app=<id>` 时数据 / 命令 / 配置都走应用前缀：`/api/app/<id>/{data,cmd,__modu/config}`；
无 appId 保持 `/api/data`、`/api/cmd`、`/__modu/config`（单应用零回归）。
`?hub=` 指静态壳时不套应用前缀（hub 没有应用路由）。

### 10.8 应用间通讯（S3）

- **清单**：`.modu/apps.json` → `{ apps: [{ id, baseUrl, outbound:{tokenRef}, inbound:{tokenRef, allowCommands} }] }`；
  凭据只存引用名，从该应用自己的 env 解析；形状错启动失败。
- **入站**：Bearer 命中 inbound 令牌 → `actor = service:<peer>`；命令必须在 `allowCommands` 内（否则 403）；
  常量时间比较；不用「内网可信」分支，也不伪造 IAM 用户。
- **出站**：集成 `kind:"app"` + `app`/`command` → `POST {peer}/api/cmd/<command>`，带服务令牌与 `x-modu-trace`；
  响应体带 `traceId`，对端回显同名响应头，两端按 traceId 对账。
- **失败**：对端未声明 / 令牌未解析（零请求）/ 业务拒绝（http_error）/ 超时（timeout）。
- 门禁：`verify:peers` + `verify:apps`（含服务身份与 trace 回显），条数以脚本输出为准。

### 10.9 已知边界

- `proxy` 数据源只有 `/api/data/...`，不带 appId；同进程多应用 + 远程绑定仍需 `/api/app/<id>/data/…`
  （见 [distributed-app-binding-evaluation.md](distributed-app-binding-evaluation.md) §4.3）。

---

## 11. 多实例运行件（2026-11-01）：调度单活 + 登录限流跨进程

**问题**：平台原先假设「一个项目目录只有一个 `serve` 进程」。运维最常见的错误是同一项目被
两个进程/两个容器拉起（手滑起两份、副本数设成 2、滚动发布新旧并存）——调度会**双跑**
（同一条命令各跑一遍：重复写库、重复付费探测），登录限流也各算各的（等于没有）。
平台项目库是进程内 PGlite，**跨主机**多实例需要外部 PG（不在本轮范围）；但**单机多进程 /
共享卷**现在就能做对。

### 11.1 调度单活文件锁（`modu-server/src/runLock.ts`）

- 锁文件 `{token, pid, startedAt, heartbeatAt}`：`open(path,"wx")` 原子创建；已有文件时
  读心跳判断是否陈旧（`now - heartbeatAt > ttlMs`）。
- **租约**：`MODU_LOCK_TTL_MS`（缺省 30s），持有者按 `ttl/3` 心跳续租（续租 = 临时文件 +
  rename 原子替换，读者看不到半个 JSON）。
- **陈旧接管**：rename 把旧锁原子「拿走」后重试创建（只有一个实例能成功）。不用
  unlink + create：两个实例可能都 unlink、都 create 成功，变成双活。
- **token 纪律**：释放/续租只认自己的 token——**绝不误删别人的锁**（进程被杀重启后拿旧 pid
  去删锁是经典事故）。
- **装配**（`CommandService.create`，Scheduler 类本身保持纯调度）：
  - `MODU_SCHEDULER_LOCK=off` → 不加锁（显式声明只有一个实例，行为与之前一致）；
  - 未设置 → `<projectDir>/.modu/scheduler.lock`（运行态，`.gitignore` 已忽略）；
  - 其他值 → 当作路径（共享卷可指向同一处）。
  - 拿到锁 → 才 `scheduler.start()`；拿不到 → **不启动调度**，只打一行日志说明「其它实例持有
    调度单活锁」，`scheduler.ids`/状态等只读信息仍可用。**拿不到锁不拦 HTTP 启动**。

> **这把锁保护的范围要读准**：它拦的是**调度双跑**，不是**数据双写**。未持锁的实例照常开 HTTP、
> 照常打开那份 PGlite 簇——而两份进程同时写同一个 dataDir 正是本节「问题」段想防的事，只是当时
> 只把它算进「重复写库/重复付费」的账，没算进**损坏**的账。2026-11-02 晚 trend 项目就从这个缝里
> 掉下去过（旧实例关停中、新实例已开写，重叠约 66 秒 → WAL 撞车 → 整份库打不开）；
> 证据、恢复六步与「数据目录级锁 + fail-fast 拒绝」这条欠账见
> [deployment.md](deployment.md) 的「禁止项踩中了一次」和
> [roadmap §9 第 9 项](relations-aggregation-forms-roadmap.md)。
  - 失锁（续租失败）→ 立刻 `scheduler.stop()` + 醒目日志；`service.close()` 先停调度再释放锁。
- `/health.observability.schedulerLeader`：本实例当前是否持有调度锁（动态值；`off` 恒 true）。
- **边界**：文件锁只覆盖单机多进程/共享卷，**不防网络分区**；跨主机多实例需外部编排单活
  （K8s `replicas: 1` / leader election）或真分布式锁（Redis / PG advisory lock）——
  本仓库不引入依赖，接口留在这里（换 `acquireFileLock` 实现即可，装配层不用改）。

### 11.2 登录限流可插拔存储（`modu-server/src/rateLimitStore.ts`）

- `RateLimitStore` 接口（同步）：`get/set/delete/entries/size`。策略（5 连败锁 60s、
  15 分钟窗口衰减、4096 条上界、30s 限频惰性清理）在 `loginGuard.ts` 对两种后端**同一套**——
  否则换成文件后端会悄悄丢掉内存后端的加固。
- 缺省 `MemoryRateLimitStore`：行为零变化（单实例）。
- `MODU_RATELIMIT_STORE=file:<path>` → `FileRateLimitStore`：
  - 文件 `{version:1, entries:{<username 0x00 ip>:{failures,lockedUntil,lastFailureAt}}}`；
  - 读按 `mtimeMs` 缓存重载（外部进程写过才重读）；
  - 写临时文件 + `rename` **原子替换**（避免「读到空文件 = 所有人未锁定」的窗口）；
  - 写失败 → 一行 `console.warn` + **降级为进程内内存**（不因存储故障把登录全拒）；
  - 单机多进程/共享卷即生效；未配置 → 内存（单实例零变化）。
- 初始化：`main.ts` 启动时 `initRateLimitStoreFromEnv(process.env)` **一次**（进程级单例；
  多应用共享同一个登录端点/限流面）。测试钩子 `__setStoreForTest/__resetStoreForTest`
  只给门禁用，业务代码不得调用。
- **边界**：跨主机共享存储（Redis 等）未接；文件后端多进程并发「读-改-写」是**最后写赢**，
  极端并发下可能少计（方向是宁可少计、不误拒）。

### 11.3 验收（`npm run verify:instance-lock`，57 项）

1. `runLock` 单元语义：原子创建/互斥/心跳续租/陈旧接管/token 不匹配不误删/目录自建/TTL 解析；
2. 装配层：同一 lockPath 第二个实例 `leader=false` 且不 `start`；失锁立刻 `stop`；
   `off` 恒 leader；干净释放后下一个实例可接手；
3. 跨进程限流：`spawnSync(node …)` 进程 A 失败 3 次 + 进程 B 失败 2 次 → B `check` 必须 locked
   （累计 5 次生效）；B 成功清零后进程 C 未锁；文件是合法 JSON；
4. 两个**真实 `serve`** 共享同一把锁文件（各自独立 PGlite，故不违反「同 dataDir 不能双开」）：
   第一个 `/health.observability.schedulerLeader === true`、第二个 `false` 且日志明说
   「其它实例持有调度单活锁」；第一个正常退出释放锁后第三个重新成为 leader。

## 12. 日志外部 sink（2026-11-01，O.logs P2）

**问题**：`logger.ts` 的结构化日志（JSON/text 双形态、requestId/traceId、脱敏、软轮转）只写
`MODU_LOG_FILE` 或 stdout。矩阵 §4 的 O.logs 边界原话是「集中采集/归档/检索是外部采集器的事」——
但采集器得先能拿到日志，过去只能靠 stdout 重定向 + 各运维自行发明的文件采集。

**实现**（`modu-server/src/logger.ts`，与本地输出**并存**，不是替换）：

| `MODU_LOG_SINK` | 语义 |
|---|---|
| `http:<url>`（也接受直接写 `http(s)://…`） | 每条日志 `POST <url>`，body = **整行 JSON**（就是 stdout json 形态那条记录，不再包 `{line,ts}`） |
| `file:<path>` | 追加写（**不覆盖**，与 `MODU_LOG_FILE` 同一语义） |
| 两者都给 | **http 优先**（显式推送更接近集中采集） |

**相关环境变量**：

| 变量 | 缺省 | 语义 |
|---|---|---|
| `MODU_LOG_SINK` | 空（不启用） | sink 目标；非法值当未配置（配置坏不打挂进程） |
| `MODU_LOG_SINK_QUEUE` | `1000` | 有界队列长度 |
| `MODU_LOG_SINK_FLUSH_MS` | `2000` | `flush()` 最多等多久 |
| `MODU_LOG_SINK_HTTP_TIMEOUT_MS` | `5000` | 单次 POST 超时（没有超时的话挂死端点会永久占住 pump） |

**三条不可妥协的语义**（`verify:logs` L11 断言）：

1. **绝不阻塞业务**：`push` 只做「入队 + 触发后台 pump」，不 await 网络；
2. **绝不抛错到业务**：sink 任何异常都在 pump 内吞掉并计数，日志调用永远正常返回、进程不崩；
3. **有界队列**：满了丢**最旧**并计数——丢最新会让排障线索停在故障之前。
   发送失败**不重试**（坏端点 + 重试 = 永远发不完的队列），失败数/最近错误在 `logSinkStats()` 可查。

**脱敏**：sink 收到的是**已过 `redact()` 的记录对象**，所以 authorization/token/body 的既有纪律
在外部通道上同样成立（不是「只对 stdout 脱敏」）。**flush**：`CommandService.close()` 关服前
调用 `flushLogSink()`（最多等 `MODU_LOG_SINK_FLUSH_MS`，超时不报错）。

**边界**：只负责「推出去」；归档/检索/保留策略归采集器。http sink 无重试与磁盘缓冲
（进程崩溃时队列里未发出的条数会丢——需要强投递请让采集器侧兜底，如 node exporter 拉取
`/metrics` 或采集文件）。file sink 与 `MODU_LOG_FILE` 一样不做跨进程互斥（运维应每进程一个文件）。

**验收**：`npm run verify:logs`（L11：假采集器在 127.0.0.1；整行 JSON / 500 / 挂死 / 队列丢最旧 / file 追加 / 非法配置）。

## 13. 入向 webhook（2026-11-06，L14：L3 第三类集成通道「事件入向」）

出向此前已齐：outbox 投递器（§6）、`ctx.call`、`kind:app` 联邦命令。入向是零——外部系统
（或联邦对端）推过来的事件没有任何合法入口。本节补上唯一入口：

```
POST /api/hooks/<hookId>            （单应用）
POST /api/app/<appId>/hooks/<hookId>（多应用）
```

### 13.1 配置（`.modu/hooks.json`，modu 自有存储，随项目走、可 diff）

```jsonc
[
  {
    "id": "leave-notify",            // 端点段名（小写字母/数字/连字符）
    "tokenRef": "MODU_HOOK_LEAVE_TOKEN", // Bearer token 的 env 引用名
    "into": "modu_app.notifications",    // 落点：必须是 models.json 声明过的真表
    "fields": {                          // payload 键 → 列名（白名单映射；未声明的键丢弃）
      "ref": "ref", "title": "title", "sourceApp": "source_app"
    },
    "dedupeBy": "ref"                    // 幂等列：已有同值行 → 200 duplicate 零新写
  },
  {
    "id": "leave-approve",           // 同一份文件里也可落命令（与 into 互斥）
    "tokenRef": "MODU_HOOK_LEAVE_TOKEN",
    "command": "leave.approve",      // payload 成为命令 input，固定加 input.event
    "actor": "u-approver"            // 命令判权/数据范围的身份；省略时只够跑 permission:null
  }
]
```

### 13.2 语义规格

| 项 | 语义 |
|---|---|
| 认证 | 只认 `Authorization: Bearer <token>`，值从 `tokenRef` 指向的 **env** 解析（入站在请求的同步匹配路径上，异步凭据后端不适用——S.secrets 既有口径）。**env 未配 → 503 fail closed**；错/缺 token → 401 |
| 落点 | `into` 必须 ∈ `modu_app.*` 且已由 models.json 声明（列白名单二次收敛：映射结果 ∩ 模型声明列）——绝不写骨架表/任意表 |
| 命令落点 | `command`（与 `into` 互斥）：`payload` 作为命令 `input`，固定附加 `event`（事件名）；命令插槽负责校验/决策/写库/再调集成。`actor` 显式给出时按该 IAM 身份判权，缺省 `hook:<id>` 只够跑 `permission:null`。命令拒绝按错误码回 `403`（权限）/`404`（命令不存在）/`422`（业务拒绝），成功 → `200 { ok, runId, data }` |
| 请求体 | `{ name, payload, createdAt? }` 信封，与 outbox 投递器的 POST body 同形；`event`（= name）与 `received_at` 由端点固定写入，不归调用方指定 |
| 幂等 | 落表：`dedupeBy` 列已有同值行 → `200 { ok, duplicate: true }` 零新写（重复推送是对端常态，不是错误）。落命令：由命令 `idempotentBy` 唯一负责，hook 不再叠一套 |
| 审计 | 每次调用（含 401/404/写失败）落 `modu_audit_log`：`command = hook.<id>`、`actor = hook:<id>`、`source = api`、`inputSummary` 只含事件名与 payload **键名**（不含值）；落命令另有命令审计（`runId` 可按 trace 串联） |
| 边界 | **只收不发**：入向端点零出网；与登录态无关（机器对机器，auth 档位不参与判定）。slot → integration 仍只经命令 `call` |

### 13.3 验收

- `verify:runtime` §5d（真库语义）：配置校验拦非法 id/落点/重复 id；装载；fail-closed 503；
  401/404/400；白名单映射 + 固定列 + 未声明键丢弃；201 落真表；duplicate 零新写；
  落点未声明 → 500 `HOOK_TARGET_MISSING`；command 目标互斥校验、payload/event/actor 注入、
  插槽拒绝 → 422。
- `verify:iam-api`（HTTP 接线，真 serve）：路由存在、Bearer 解析、201/200-duplicate/401/404、
  审计条目（actor=hook:\<id\>，status 区分 ok/rejected）、command 目标 → 200 + 命令 runId。
- 案例：`examples/notify`（联邦通知中心）是首个使用者——leave 案例的 `notify-webhook`
  集成指向它的入向端点，形成「leave 审批事件 → outbox → notify 入向 → 通知表 → 列表页」全链。
