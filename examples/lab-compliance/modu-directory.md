# 化验合规台账 · `.modu` 目录拆解

> 读者：第一次接触这个案例目录的人。逐文件讲「是什么 / 里面有什么 / 为什么这么写」。DSL 完整语法见 [docs/dsl-guide.md](../../docs/dsl-guide.md)，业务口径见 [business.md](business.md)。
> 本案例的关键词：`auth: none` × **modu 自有对象存储（附件通道）** × 命令唯一写出口 × 版本化快照 × **编号规则（原子发号）**。

## 1. 全景

```
examples/lab-compliance/
├── README.md                       # 怎么跑、附件端点 curl、编号规则实测数据、已知缺口
├── business.md                     # 业务向说明（原型三块 + 编号规则 → 七张真表）
├── modu-directory.md               # 本文档
└── .modu/
    ├── project.json                # 应用清单：auth none + 资源白名单圈 modu_app.*
    ├── theme.json                  # 外观：antd-pro 布局 / 深蓝侧栏 / 项目化顶栏（chrome）
    ├── datasources.json            # 一个 pglite 自有库（附件不进数据源）
    ├── models.json                 # 7 张真表：person / cert / permit / permit_history
    │                               #            + seq_rule / seq_counter / seq_issue
    ├── menus.json                  # 两个分组：「化验合规台账」(4 页) + 「基础配置」(编号规则)
    ├── rules.json                  # 8 条 judge：必填 / 枚举 / 附件 id / 有效期 / 唯一性 /
    │                               #            换版 / 编号规则字段 / 发号前置 / 作废留痕
    ├── commands.json               # 8 条命令：person.create / cert.create / cert.renew /
    │                               #            permit.register / permit.revise /
    │                               #            seq.update / seq.issue / seq.void
    ├── specs/
    │   ├── overview.json           # 只读总览（三表取数 + $computed count）
    │   ├── person-list.json        # 人员建档（表单 → 命令 → 刷新）
    │   ├── cert-list.json          # ★ 对象存储主链路：Upload → 附件 id → 命令落库 + 续期
    │   ├── permit-detail.json      # 现行证 / 正本上传 / 首次登记 / 换版 / 历史快照
    │   └── seq-rule-list.json      # ★ 编号规则：规则表 / 发号台账两个面板 + 编辑 / 发号 / 作废抽屉
    ├── seeds/                      # 7 个 JSON，文件名 = models.json 的物理表名
    │   ├── lab_person.json         # 原型的 10 名化验人员
    │   ├── lab_cert.json           # 9 份证照（attachment_id 故意为 null）
    │   ├── lab_permit.json         # 1 张现行证（含 monitor_items 数组）
    │   ├── lab_permit_history.json # 1 条「颁发」版本快照
    │   ├── lab_seq_rule.json       # 原型「编号规则」19 条（period / sample 由模板解析生成）
    │   ├── lab_seq_issue.json      # 9 个已发号码（ZL-0001..0009）
    │   └── lab_seq_counter.json    # 1 个计数器桶（ZL|all = 9，与上面 9 行台账对齐）
    ├── tests/                      # 24 文件 142 例（expressions 1 · rules 8 · commands 8 · pages 5 · scenarios 2）
    └── attachments/                # ★ 运行后才有：服务端附件通道落盘位置（YYYY/MM/<id>-<文件名>）
```

运行时还会多出 `.modu/audit/admin.jsonl`（上传 / 下载各一条审计）和服务端库里的 `modu_attachment` 元数据表——两者都不是项目配置，是附件通道的产物。

## 2. project.json —— 应用清单

| 字段 | 值 | 含义 |
|---|---|---|
| `auth` | `"none"` | 免登录演示档。命令通道与附件上传 / 下载都对匿名请求放行；不配 `iam.json` |
| `features` | `["pages", "datasources"]` | 业务页 + 数据源。不带 `system`，不需要账号管理 |
| `resources.include` | `["^modu_app\\..*$"]` | 资源白名单只圈项目自有库真表 |
| `readOnly` | `false` | 8 条命令有写路径 |
| `description` | —— | 一句话定位：原型三块 + 编号规则 × 附件通道 × 版本化快照 |

**为什么选 `auth: none`**：`modu-server/src/main.ts` 的命令通道在 `auth` 非 `none` 时会拒匿名请求；附件 handler 里 `anonymousOk = readProjectAuthTier(...) === "none"`，非匿名档要求 `modu.attachment.write` / `read` 权限码，而 `password` / `org` 档下 `authorizer.allow(permission, "anonymous")` 恒 false。要让「打开就能上传、就能提交」，匿名档是唯一自洽的组合。

命令侧的配套是 `permission: null`（不是省略）：`logicService.ts` 对 `permission === null` 显式放行，对**未声明** `permission` 的命令直接 `COMMAND_PERMISSION_REQUIRED`。

## 3. datasources.json —— 项目自有库

一个数据源 `id: "pglite"`，`isDefault: true`，`readOnly: false`。四张真表由 `models.json` 声明，经「校验 → diff → 应用」迁到 `modu_app` schema。

**附件不在这里**。AGENTS.md 铁律 2 v2.11 ② 把附件通道定义为「modu 自有存储，不是数据源」：文件本体落 `.modu/attachments/`，元数据落 `modu_attachment`，业务真表只放 `attachment_id` 引用。所以 `datasources.json` 的 description 里明确写了这件事，避免有人以为还要接一个 OSS 数据源。

> 落点以实现为准：`modu-server/src/attachments.ts` 的 `attachmentsDir()` 返回 `<项目>/.modu/attachments`。AGENTS.md 有一处写 `.modu/.data/attachments/`，但 `.data` 是 PGlite 库目录，restore 会重建，不适合放附件。

## 4. models.json —— 七张真表

| 模型 | 业务键 | 关键列 | 设计考量 |
|---|---|---|---|
| `lab_person` | `no`（工号，unique） | `posts` json、 `qual_until` date、 `qual_status` enum | 不把工号塞进引擎隐式 `id uuid` 主键；`posts` 数组由 `normalizeValues` 自动序列化 |
| `lab_cert` | `no`（ZL-xxxx，unique） | `person_no`、**`attachment_id`**、`attachment_name/mime/size`、`status` | 附件四列 = 一个引用 + 三个展示元数据；持证人存在性由命令 `beforeLoad` 判，不建物理外键 |
| `lab_permit` | `site_code`（unique） | `monitor_items` json、`version_no` integer、正本附件引用 | unique 在库层兜住「一个场所一张现行证」，命令层再由 `entity != nil` 给一句人话理由 |
| `lab_permit_history` | 无（只增不改） | 证面 12 列 + `monitor_items` + `attachment_id` + `action/reason/operator/happened_at/version_no` | 快照**按列平铺**，不塞 blob：按当时版本可以直接 SQL 查证面与监测频次 |
| `lab_seq_rule` | `code`（SP / BG / ZL，unique） | `format`、`period` enum(day/month/year/none)、`sample`、`enabled` | 模板是唯一真相，`period` / `sample` 由 `numbering` 步骤推导回填——不允许人工造出「按日但模板无 `DD`」 |
| `lab_seq_counter` | `counter_key`（`规则\|周期`，unique） | 只有 `counter_key` + `last_value` | **刻意只有两列**：早期版本存过 `rule_code` / `period_key`，两列随时可能与键不一致，改模型时直接删掉，改由应用拼键 |
| `lab_seq_issue` | `no`（unique） | `rule_code`、`period_key`、`seq`、`biz_date`、`status` enum(issued/void) | 一个已发号码一行；`status` 只有两态，作废只打标、号不回收，`no` 的 unique 是重号的最后一道兜底 |

所有模型都有隐式 `id uuid primary key default gen_random_uuid()`；命令的 `update.where` 用业务键定位，不碰它。

`json` 类型列在 PG 里是 `jsonb`；写库时 `modu-server/src/businessTables.ts` 的 `normalizeValues` 会对这些列自动 `JSON.stringify`，所以 `posts` / `monitor_items` 在页面、命令、测试里都保持数组形态。

> 改这三张表要特别注意：PGlite 迁移**只加不删**，删列得人工 `alter table modu_app.lab_seq_counter drop column ...`，否则启动会报「库中存在列但 spec 已移除」，接着 seed 插入撞上残留的 not-null 列直接失败。`lab_seq_counter` 从三列收敛到两列时就踩过这个坑。

## 5. menus.json

两个 `kind: group`：`化验合规台账`（order 10，四个 `kind: link`）与 `基础配置`（order 50，一个 link 指向 `seq-rule-list`）。`path` 对应 `specs/*.json` 的 id（`/pages/<id>`）。**不写 `permission`**：本案例是匿名档、没有 `iam.json`，与 `examples/bi-readonly` 的做法一致；`filterMenuTree` 对未声明权限的叶子默认可见，声明了反而要过一层 `can(obj, act)`。

## 6. rules.json —— 八条闸门

| id | inputs | 最要紧的表达式 |
|---|---|---|
| `lab.person-check` | `input, params` | `(input.qualUntil == nil \|\| input.qualUntil == "") && input.qualStatus != "normal"`；`params.today != nil && ... < params.today && ... == "normal"` |
| `lab.cert-check` | `input, entity, params` | `entity == nil`（持证人没建档）；**`input.attachmentId == nil \|\| input.attachmentId == ""`** |
| `lab.cert-renew-check` | `input, entity` | `input.newStatus != "normal" && input.newStatus != "soon"`；`input.newValidUntil <= entity.valid_until` |
| `lab.permit-check` | `input, entity, params` | `entity != nil`（一个场所一张证）；**附件 id 非空**；`input.monitorItems == nil \|\| len(input.monitorItems) == 0` |
| `lab.permit-revise-check` | `input, entity` | `entity == nil`；动作枚举；说明必填；`input.validUntil < input.validFrom`；监测要求非空 |
| `lab.seq-rule-check` | `input` | `input.code == nil \|\| == ""`（缺规则标识）；`len(input.code) < 2`；单据名 / 模板非空 |
| `lab.seq-issue-check` | `input, entity` | `entity == nil`（规则不存在）；`entity.enabled == false`；**`input.ticket == nil \|\| == ""`** |
| `lab.seq-void-check` | `input, entity` | `entity == nil`；`entity.status == "void"`（不能重复作废）；`input.reason` 必填 |

两条约定贯穿全文：

- `input.*` 是 **camelCase** 命令入参，行字段是 **snake_case** 列名，两者不混拼；
- 参数型判断一律 `params.today != nil && ...`：阈值没配时短路放行，绝不因为「没配」误拦。MBEL 的 `nil`、`len()`、字符串字典序比较、逻辑短路都已用探针实测。

## 7. commands.json —— 八条命令（唯一写出口）

| 命令 | 幂等键 | 插槽 | persist |
|---|---|---|---|
| `lab.person.create` | `["no"]` | `validate` | `insert` → `lab_person` |
| `lab.cert.create` | `["no"]` | `beforeLoad`（按 `personNo` 读人员）→ `validate` | `insert` → `lab_cert`（含 `attachment_id`） |
| `lab.cert.renew` | `["no", "newValidUntil"]` | `beforeLoad`（按 `no` 读证照）→ `validate` | `update where no` 改有效期 / 状态 / 备注，**不碰附件引用** |
| `lab.permit.register` | `["siteCode"]` | `beforeLoad`（按 `site_code` 读现行证）→ `validate` | **同事务两条 insert**：现行证 + `action: "颁发"` 快照 |
| `lab.permit.revise` | `["siteCode", "action", "validUntil"]` | `beforeLoad` → `compute` → `validate` | **同事务两条**：归档旧证快照 `insert` + 更新现行证 `update where site_code` |
| `lab.seq.update` | `["code", "format", "enabled"]` | `beforeLoad`（按 `code` 读规则）→ `validate` | `numbering`（模板 → `{digits, period, sample}`）+ `update where code` 回写含推导值的整行 |
| `lab.seq.issue` | `["ruleCode", "ticket"]` | `beforeLoad`（按 `ruleCode` 读规则）→ `validate` | **`sequence`**（一条 SQL 取号）+ `insert` → `lab_seq_issue` |
| `lab.seq.void` | `["no", "reason"]` | `beforeLoad`（按 `no` 读台账）→ `validate` | `update where no` 只改 `status` / `note`，**不碰计数器** |

两个容易被忽略的实现细节：

1. **`compute` 在 `validate` 之前跑**。`lab.permit.revise` 的版本号表达式写成
   `entity == nil ? 0 : entity.version_no + 1`：没有现行证时短路成 0（拒绝路径上不会写入），让规则那句「请先走 lab.permit.register 首次登记」能被说出口，而不是被 `invalid operation: nil + int` 截断。`commands/lab.permit.revise.test.json` 最后一条用例专门钉住这件事。
2. **`persist.values` 的每个 `$input.*` 都必须能解析**。可选字段留空会在写入步骤触发 `STEP_REF_DANGLING`，所以页面命令入参里的可选项都带 `$default`（文本 `""`、日期 `null`、大小 `0`）。附件 id 也默认 `""`——这样「没上传就提交」拿到的是规则的人话理由，而不是一个引用解析错误。

`idempotentBy` 的元素是**输入字段名**（`no` / `siteCode` / `ruleCode`），不是 `$input.x`。重复提交返回首次结果，零新写；场景测试末尾用两次重放对账。

### 7.1 发号为什么要走 `sequence` 步骤，而不是在命令里拼

`lab.seq.issue` 的 `persist` 第一步是：

```jsonc
{ "kind": "sequence", "resource": "modu_app.lab_seq_counter",
  "rule": "$entity.code", "format": "$entity.format", "at": "$input.bizDate", "into": "derived.no" }
```

它一次做三件事：解析模板拿到周期键 → 按 `规则|周期` 拼 `counter_key` → 调 `UnitOfWork.allocateSequence()` 取号，结果（`seq / no / period / rule / bizDate`）写回 `derived.no` 供下一步 `insert` 使用。

**为什么不能自己拼**：拆成「读计数器 → 加一 → 写回」三条 persist，中间没有锁，两个并发请求会读到同一个 `last_value` 各算 +1，写出同一个号。而 `allocateSequence` 在真实 store 里就是一条 `insert ... on conflict do update ... returning`，撞键时由 PG 行锁串行化——这是唯一能说「并发不重号」的实现方式。测试侧 `MemoryUnitOfWork.allocateSequence` 直接改计数器表的数据（不是另存一个内存 Map），所以 `modu test` 能断言 `last_value` 真的涨了，也能断言台账行数与计数器值一致。

**它也在业务事务之外**：`sequence` 在 `commit()` 之前执行（后续 insert 要用 `no`），所以命令后续失败会消耗一个号而不退回 → 跳号。这是刻意的，见 README「编号规则」一节。

`lab.seq.update` 用的则是另一个步骤 `{"kind": "numbering", "format": "$input.format", "into": "derived.fmt"}`：纯计算，不写库，产出 `{ digits, period, sample }` 让 update 回填。两者共用 `packages/core/src/logic/numbering.ts` 同一份解析与渲染实现，页面上的 `$computed numberSample` 预览也用它——否则会出现「示例号和实际发号长得不一样」。

## 8. specs/ —— 五个 PageSpec v2

顶层统一 `version: 2` + `id` + `root` + `elements`，`state` 用指针风格键声明初值（运行时 `writePath` 落成嵌套状态树）。

| 页面 | elements | 动作链 |
|---|---|---|
| `overview` | 9 | 隐藏 `loader` 的 `mount` 跑三次 `resource.list`（三张表）→ Stat 用 `$computed count` 计数，DataTable 展示现行证。零写动作 |
| `person-list` | 8 | `mount` 取数 → DataForm `submit`：`state.set /form` → `command.invoke lab.person.create` → `if /result/ok` 分支：success 通知 + 刷新列表 / error 通知带规则理由 |
| `cert-list` | 12 | ★ Upload `change` → `state.set /upload` 存整包 `{"$event":"."}` → 表单 `submit` 用 `$state /upload/files/0/id` 拼进 `lab.cert.create`；另有续期表单走 `lab.cert.renew` |
| `permit-detail` | 15 | `mount` 取现行证 + 历史 → Descriptions / JsonViewer 展示 → Upload 正本 → 首次登记 / 换版两张表单 → 历史快照 DataTable |
| `seq-rule-list` | 40 | ★ 两个 loader（规则 / 台账）+ 4 个 Stat（规则数 / 按日 / 按月按年 / 已发号码）→ `Tabs` 切「编号规则 / 发号台账」两个面板（`when` 表达式控制显隐）→ 规则表 `rowActions: edit / issue` → 台账表 `rowActions: void` → 编辑 / 发号 / 作废三个 Drawer |

四条说明：

- **Upload 物料的 `mode: "server"`** 由 `packages/core/src/spec/contracts/kit.ts` 声明为 `z.enum(["metadata","server"])`。`server` 模式把文件转 base64 `POST <base><prefix>/attachments`，成功后 `change` 的 `files[0]` 带 `id / filename / mime / size / name / type`。页面只读 `id` 等字段，不接触文件字节。
- **下载端点不做成 DataTable 的 link 列**。`attachment_id` 只是 id，不是 URL；直接拿它当 `href` 会点出一个无效链接。下载说明放在 `Markdown` 与 README 的 curl 里（`GET /api/attachments/<id>`）。
- **写只走 `command.invoke`**，四个页面没有一条 `resource.create/update/delete`。页面失败通知用 `$template` 把服务端 `error.message` 原样带出，不在前端编一套话术。
- **`seq-rule-list` 的四个易踩点**：① 面板显隐写成 `t != "ledger"` 而不是 `t == "rules"`——`t` 首次为空时后者不为真，两个面板会一起不显示；② 布尔值进 `select` 要转字符串（选项值只接受 `string`），用 `{"$expr":"r.enabled ? \"true\" : \"false\"","env":{"r":{"$event":"row"}}}`；③ `$event` 只支持 `""` / `"."` 与单层 key，**不支持 `row.doc` 这种路径**，取行字段必须用 `$expr` 包一层 `env`。发号抽屉打开时顺手把 `/ticket` 设成 `$computed now`，这个票据就是幂等键的另一半；④ **抽屉必须真挂到 root 上**——这一页的三个 Drawer 一度只写在 `elements` 里、`root.children` 里一个都没有，于是 check 0 错、页面测试 6 条全绿，浏览器里却一个都打不开（测试按元素 id 派发事件，不关心元素在不在 DOM 里）。校验器现在对孤儿元素给提示，`scripts/verify-authoring.ts` 也钉了一条回归。

## 9. seeds/ —— 七份种子

`seedImport.ts` 要求 `seeds/*.json` 的文件名**等于 `models.json` 的物理表名**，行字段只能是模型声明的列（不能写隐式 `id`），对象 / 数组值自动序列化。原型里 `dOff(n)` 这类相对天数已换成固定日期（基准 2026-11-11）。

`lab_cert.json` / `lab_permit.json` 的 `attachment_id` 都是 `null`，`attachment_name/mime/size` 保留原型元数据，并在 `remark` 里注明「种子不伪造附件 id，真实文件请用页面 Upload 上传」。这是刻意选择：种子里编一个 fake id 会让下载端点 404，比空引用更糟。

`lab_seq_rule.json` 是原型「编号规则」那 19 条规则逐条搬来的。`period` 与 `sample` 不手写——用 `logic/numbering.ts` 的 `parseNumberFormat` / `renderNumber` 跑一遍生成，保证种子和运行期发号口径完全一致。

`lab_seq_issue.json` 的 9 行（ZL-0001..0009）与 `lab_seq_counter.json` 的 `ZL|all = 9` 必须成对出现：台账里有多少号，计数器就得是多少，否则下一次发号会撞上 `no` 的 unique 约束。其余 18 条规则没有历史号，首次发号从 `start`（默认 1）起。

## 10. tests/ —— 24 文件 142 例

```bash
node scripts/modu.mjs check examples/lab-compliance/.modu/specs --json
node scripts/modu.mjs test  examples/lab-compliance --report --json
```

| 工件 | tier | 例数 | 测什么 |
|---|---|---|---|
| `expressions/page-expressions` | ① | 8 | Upload 整包 `$event`、附件 id `$state` + `$default`、`$template` 下载端点、`$computed count`、未知算子报错 |
| `rules/*.test.json` | ① | 43 | 八条闸门各自的拒绝话术与放行边界 |
| `commands/*.test.json` | ④ | 37 | insert / `update.where` / 组合事务 / `compute` 版本号 / 幂等重放 / 拒绝零新写 / 空实体短路 / 发号递增 / 换日分桶 / 作废不动计数器 |
| `pages/*.test.json` | ④ | 26 | 挂载取数、上传 → 表单 → 命令 → 刷新、缺扫描件被拒、续期恢复、换版归档、无现行证被拒、面板切换、改模板后示例号重算 |
| `scenarios/lab-compliance-loop` | ④ | 17 | 页面事件步骤与命令步骤共用内存库，走完整闭环后逐表对账 + 审计计数 |
| `scenarios/seq-issue-void-loop` | ④ | 11 | 发号 → 作废 → 再发号 → 同票据重放 → 重复作废被拒，最后断言计数器值与台账行数 |

覆盖报告里 `rules / commands / pages` 的 `untested` 都是空数组。写测试时踩到并修掉的四个真问题都留了回归用例：

1. **DSL 内存库用 `row.id` 作 Map 键**——多行种子不写显式 `id` 会互相覆盖（此前 `lab.cert.renew` 4 例全挂）。现在多行 seed 都带 `id`。
2. **`compute` 先于 `validate` 执行**——空实体上做 `entity.version_no + 1` 会抛算术错误，盖掉规则理由。现在用三元短路，并有命令与页面各一条用例钉住。
3. **`audit.ok / rejected / replay` 是「本用例内」的计数**，不是整个文件累加。写成分段累加会让第二条用例就挂；现在每例只断言自己那一次（`{"ok":1}` / `{"replay":1}`）。
4. **每个 flow 独立建运行时**——页面测试里「打开抽屉」和「提交抽屉」必须写在同一个 flow，否则第二个 flow 的 `/editRow` 已是空的，命令会因为「缺规则标识」被拒。

## 11. 文件如何串起来

### 11.1 一次「上传扫描件 → 登记证照」的完整路径

```
打开工作台（project.json: auth none）→ 菜单「人员证照」（menus.json，无 permission 客体）
  → specs/cert-list.json 渲染；loader mount 跑 resource.list 读 modu_app.lab_cert
  → 用户选文件 → Upload mode:"server" 把 base64 POST /api/attachments
  → modu-server/src/attachments.ts：权限（匿名档放行）→ 大小 / MIME → 写 .modu/attachments/YYYY/MM/
  → 写 modu_attachment 元数据 + .modu/audit/admin.jsonl → 返回 { id, filename, mime, size }
  → Upload change → state.set /upload  ← {"$event":"."} 整包
  → DataForm submit → state.set /form → command.invoke lab.cert.create
       input.attachmentId = {"$state":"/upload/files/0/id","$default":""}
  → commands.json: beforeLoad 按 personNo 读 lab_person → rules.json lab.cert-check
       （attachmentId 为空直接拒；持证人不在册也拒）
  → persist insert modu_app.lab_cert（attachment_id + 三个元数据列）
  → if /result/ok → success 通知 + resource.list 刷新
  → 需要原件时 GET /api/attachments/<id>
```

### 11.2 一次「点发号 → 拿到号码」的完整路径

```
菜单「基础配置 → 编号规则」→ specs/seq-rule-list.json（Tabs 默认停在「编号规则」面板）
  → loader mount 读 modu_app.lab_seq_rule + modu_app.lab_seq_issue
  → 规则表 rowActions「发号」→ state.set /issueRow ← {"$event":"row"} 整行
                              → state.set /ticket  ← {"$computed":"now"}  同一抽屉的幂等键
                              → Drawer 打开（when 表达式读 state）
  → 抽屉里业务日期默认 $computed now；模板示例号走 $computed numberSample 预览
  → 提交 → command.invoke lab.seq.issue
       input.ruleCode = {"$expr":"r.code","env":{"r":{"$event":"row"}}}   ← 行字段要包 $expr
  → commands.json: beforeLoad 按 ruleCode 读 lab_seq_rule → rules.json lab.seq-issue-check
       （规则不存在 / 已停用 / 缺模板 / 缺票据都拒）
  → persist[0] sequence：parseNumberFormat → periodKeyOf → counterKeyOf("SP","20261112")
                       → UnitOfWork.allocateSequence()
                       → 真实 store 一条 SQL：insert ... on conflict do update ... returning
                       → 结果写回 derived.no { seq, no, period, rule, bizDate }
  → persist[1] insert modu_app.lab_seq_issue（no / seq / period_key / status=issued）
  → if /result/ok → success 通知「已发号 SP-20261112-051」+ 刷新规则与台账两个列表
```

测试把每一段可机断的语义钉住：表达式（①）、闸门（①）、命令事务与幂等（④）、页面管道（④）、端到端闭环（④）；真实 HTTP 上传 / 下载与 50 并发发号归服务端门禁与 README 的手验数据。

---

## 第二期目录增补（2026-11-20）

### models.json（8 → 33 张表）
- 字典/基础：`lab_dict_item`（dict_type+code 复合唯一）、`lab_method`、`lab_factor`（44 项 ZD-YZ 同源种子；
  code 单一事实源；method_no 必填外联）、`lab_limit`（bound_type/bound_min/bound_max 结构化 + limit_text 原文）。
- 曲线/质控：`lab_curve`（superseded + std_batch 同源互斥）、`lab_qc_batch`（cert_value/u_percent）、
  `lab_qc_plan`（parallel_max_pct/spike 区间）、`lab_qc_chart`（cl/sigma/review_due）。
- 采样：`lab_sample_plan`、`lab_sample_order`（accept 拆四列平铺：accept_result/by_no/date/note；
  status 唯一写入口 = lab-sample-flow）、`lab_sample_bottle`（子表，(order_no,bottle_no) 复合唯一）、
  `lab_sample_sub`（FZ/LY）、`lab_sample_exc`。
- 检测：`lab_task`（绑定七件套 + **result_* 八列平铺**（引擎发现 #3：表达式成员链 ≤2 级）+ qc_verdict/judge
  由 compute 规则落列 + ver_history/exc_disp json + owner_id（self 档属主））、`lab_outsource`、`lab_env_log`。
- 报告：`lab_report`（sources/items/upload json；status = lab-report-flow）。
- 药剂：`lab_reagent`（stock_qty/held_qty 库存双列）、`lab_reagent_batch`（(reagent_no,lot) 唯一）、
  `lab_reagent_issue`（second_no 双签）、`lab_reagent_flow`（只增不改，reversed/reverse_of_no）、
  `lab_reagent_check` + `lab_reagent_check_row`（book/actual/diff/stock_after/reagent_id——结转 updateMany 的键）。
- 计量：`lab_equip`、`lab_equip_rec`（cert_no 唯一；合格/不合格两条命令各自带回写）。
- 物理 relations（外键 + 种子拓扑序）：curve/qc_batch/qc_chart/limit → factor；bottle/sub/exc → order；
  batch → reagent；rec → equip；check_row → check。其余引用（task/outsource/issue 之间的横链）是
  「校验在命令 beforeLoad，不建物理外键」的一期口径（避免种子强耦合）。

### machines.json（4 台）
`lab-sample-flow`（六态 + resample 分支规则闸门直写）、`lab-task-flow`（五态；委外回录/通过的任务侧直写
在 machine note 登记例外）、`lab-outsource-flow`（四态）、`lab-report-flow`（四态）。

### commands.json（10 → 76 条）与 rules.json（9 → 74 条）
- 命令 permission 全部真实码（22 个，verify:check 交叉一致）；建单类统一 `idempotentBy:["ticket"]`
  （票由页面「打开抽屉」时生成）；单据号全部走 `sequence` 步骤（一次建单可发两个号：SP+YP）。
- 两条 compute 规则被命令 compute 插槽以 `{rule, with, into}` 调用：`lab.qc-verdict`（四类质控）、
  `lab.judge-verdict`（限值判定）——DSL 测试与将来的页面共用同一实现。
- 药剂命令族维护 stock_qty/held_qty；`lab.check.close` 用 `filter(checkRows,.diff>0/.diff<0)` 分束
  insertMany + `updateMany(key=reagent_id)` 绝对值写回 + 状态锁定。
- 扫描命令族（person/cert/permit × status.scan）是 batch 形态（`batch.model` 引用**模型 id**，
  shape 只能 `$item.*`），由 schedules.json 每天 08:2x 调度（actor=u-scheduler，r-sched 只有 lab.scan.run 一个码）。

### iam.json（org 档，第二期新增）
组织树（化验室→三班组）/12 角色/11 用户（id=username=工号，$actor 即工号）/158 条授权。
三类权限码：`modu.page.<spec>.read`、`modu.resource.modu_app.<table>.read|update`、命令裸码；
dataScope：tenant / own_org_subtree / self。G7（org 档 × org_id 列）与 L150（权限码 ↔ iam 授权交叉一致）
两条 check 分节都吃这份文件。

### seeds/（8 → 33 个文件，291 行）
裸数组、无 id、全带 org_id（按人员班组落组织；字典/因子/方法/限值等基础数据挂根组织 o-lab）。
`lab_seq_counter` 铺了 ZL/CY/RW/BG/PD/JL 六个桶（**last_value = 种子里已占用的最大号**，如 RW|2026=110
——种子单据占了 0101..0110，计数器必须从 110 起，否则新号撞种子号）。

### tests/（24 → 45 个工件，142 → 244 用例）
二期新增 21 个：commands 15（含 outsource.record/approve 联动断言）、scenarios 2（`lab-reagent-loop` 全链
十步、`lab-equip-rec-loop` 含状态扫描 batch）、rules/expressions 补充；权限负例用 harness
`setup.permission:"deny"` 桩。
