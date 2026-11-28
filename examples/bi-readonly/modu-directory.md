# BI 只读看板 · `.modu` 目录拆解

> 读者：第一次接触 modu 项目目录的人。逐文件讲「是什么 / 里面有什么 / 为什么这么写」。DSL 完整语法见 [docs/dsl-guide.md](../../docs/dsl-guide.md)。
> 这是全部案例里**最小**的一个：没有 models / rules / commands / iam / seeds——原因见 §1。

## 1. 全景

```
examples/bi-readonly/
├── README.md                  # 怎么跑 + 平台能力对照表 + 已知边界
├── business.md                # 业务向说明（本文档的姊妹篇）
├── modu-directory.md          # 本文档
└── .modu/
    ├── project.json           # 应用清单：auth none + readOnly true + 资源白名单为空
    ├── datasources.json       # 唯一数据源：外部 postgrest，只读锁死
    ├── menus.json             # 两条菜单：销售看板 / 明细查询
    ├── specs/
    │   ├── bi-board.json      # 看板页（指标卡 + 走势表）
    │   └── bi-detail.json     # 明细页（DataList 自取数）
    └── tests/
        ├── pages/bi-board.test.json    # ④ 页面：into/totalInto 双通道 + 只发 GET
        └── pages/bi-detail.test.json   # ④ 页面：spec 编译 + 零动作请求
```

**为什么没有 models/rules/commands/iam/seeds**：这个案例的数据在**外部网关**里，modu 一不建业务表（models 只管项目自有库 `modu_app.*`），二不发写请求（命令是唯一的受控写路径，没有命令就没有写），三不分权限（`auth: none` 免登录）。`readOnly: true` + 空 `resources.include` 在清单层把这层「没有」钉死——任何想给项目加写路径的人都会先撞上这两道锁。

## 2. project.json —— 应用清单（AppManifest）

| 字段 | 值 | 含义 |
|---|---|---|
| `id` / `title` | `bi-readonly` / 「BI 只读看板（案例）」 | 应用标识与显示名（`logo: 📊`，主题色 `#0369a1`） |
| `features` | `["pages", "datasources"]` | 启用的骨架面：只有业务页与数据源管理；**没有 `dashboard`、没有 `system`**——auth none 档下 features 含 `system` 会被 `validateManifest` 静态拒绝（系统管理绝不匿名可达） |
| `schemas` | `[]` | 不额外加载 schema |
| `resources.include` | `[]` | **资源白名单为空**：项目不拥有任何可读写的自有资源 |
| `readOnly` | `true` | 第二道锁：整个项目声明为只读 |
| `auth` | `"none"` | 免登录档：匿名主体，`can()` 全放行——但「谁能打开页面」与「数据通道的读写策略」是两回事，三层只读拦截先于档位生效 |
| `shell` | `modu-workbench 0.1.0` | 运行壳标识 |

一句话：这份清单声明的是「一个打开就能看、什么都改不了的看板应用」。

## 3. datasources.json —— 外部数据源（本案例的心脏）

```json
{
  "id": "bi-external",
  "kind": "postgrest",
  "label": "集团 BI 网关（外部，只读）",
  "baseUrl": "https://bi.example.invalid/pgrest",
  "schemas": ["public"],
  "authFlow": "env",
  "authRef": "MODU_BI_TOKEN",
  "readOnly": true,
  "enabled": true
}
```

- `kind: "postgrest"`：外部 PostgREST 网关（客户生产库/BI 系统的典型形态），不是项目自有库（那种 kind 是 `pglite`）。
- `baseUrl` 是**占位地址**：`bi.example.invalid` 部署时替换成真实网关。框架不内置任何客户库地址——数据源属于项目。
- `authFlow: "env"` + `authRef: "MODU_BI_TOKEN"`：**凭据只存引用名**，token 值由运行时凭据后端（env/file/http 三后端）解析，绝不进配置、日志、前端产物。
- `readOnly: true`：接入数据源的只读标记，**只能收紧不能放宽**。配上 provider / fetch / introspection 三层拦截，非 GET 出网请求在 fetch 前抛 `ReadOnlyViolationError`。

## 4. specs/ —— 两个页面（PageSpec v2）

### 4.1 bi-board.json · 销售看板

- `state`: `{ "/trend": [], "/trendTotal": null }` —— 行与**总数**是两条独立的状态通道，这是截断可见性的数据前提。
- `loader`（隐藏元素，`when: false`，只承担挂载动作）：
  ```json
  { "kind": "resource.list", "dataSource": "bi-external", "resource": "bi_sales_daily",
    "pageSize": 50, "into": "/trend", "totalInto": "/trendTotal" }
  ```
  `into` 进行、`totalInto` 进总数——总数来自网关的 Content-Range，不是客户端数行数。
- `statRow` 两张指标卡（`DataStat`）：
  - `statCount`：`aggregate: "count"` —— 记录数；
  - `statAmount`：`aggregate: "sum"` + `field: "amount"` + `precision: 2` —— 销售额合计。
  两个都是**服务端聚合**（`select=列(函数)` 下推）；外部通道不支持时显示 `statFailureText`（「不支持服务端聚合」），不折叠成 0。
- `trendTable`（`DataTable`）：`total` 绑 `{"$state": "/trendTotal"}` —— 总数已知且大于已显示行数时，表格底部出「按当前页」截断脚注；`emptyText` 把「占位地址还没接真网关」也说明白。

### 4.2 bi-detail.json · 明细查询

- 没有自定义 `state`，单元素 `DataList`：`data: { dataSource: "bi-external", resource: "bi_sales_daily", pageSize: 50 }` —— **自取数**形态（hook 自己拉数分页），列 `stat_date/region/amount/orders`。
- 与看板页互为对照：`resource.list` 手工编排 vs DataList 自取数，两种取数形态都能对接同一个外部资源。

两个 spec 共同点：**只编排、不写逻辑**——没有 events、没有写动作，页面上的「交互」只剩翻页。

## 5. menus.json —— 菜单

两条顶层菜单（`parentId: null`），按 `order` 排序：

| id | label | path |
|---|---|---|
| `m-bi-board` | 销售看板 | `/pages/bi-board` |
| `m-bi-detail` | 明细查询 | `/pages/bi-detail` |

`kind: "link"` 直接挂页面路由；时间戳是铺底数据风格（`1730000000000`）。菜单是整文件覆盖语义——改动走 MCP `menu_replace` 或手改 + `modu check`。

## 6. tests/ —— 测试工件（跑的就是生产执行器）

两个都是 tier ④（页面级），跑法：`node --no-warnings scripts/modu.mjs test examples/bi-readonly --report`（`npm run verify:dsl` 会全案例扫描）。

### 6.1 bi-board.test.json · 看板管道对账

- `setup.providers`：给 `bi-external` 播种 mock 数据（`bi_sales_daily` 3 行）——测试不连真实网关。
- 关键断言：`resource.list` 挂载后
  - `state["/trendTotal"] == 3`（**totalInto 管道不断**：总数从取数到状态到位）；
  - `requests == [{ "op": "list", "resource": "bi_sales_daily" }]`（**外部资源只发 GET**：整场会话唯一的网络动作就是这一次 list）。
- note 里交代了边界：mock provider 的 total=行数（≤ 页长）所以不出脚注；「按当前页」脚注的**文案本体**是纯函数 `truncationNotice`（`packages/core/src/spec/materials/notice.ts`），由 `verify:agg` §9 G3 段在 Node 下断言——两层合起来才守完 G 主张 3。

### 6.2 bi-detail.test.json · 明细页形状守卫

- 同款 mock 播种；断言反着来：挂载后 `requests == []` ——**不是页面不取数**，而是测试运行时不渲染 React hooks，DataList 的取数只发生在真实浏览器（note 写明）。这里的职责是 spec 可编译、挂载零崩溃、零网络副作用。
- 脚注与 DataList 的 total 接线同 DataTable，由按需门禁 `verify:datastat:browser`（真实 chromium）做浏览器级实测。

## 7. 文件如何串起来

一次看板打开的完整路径：

```
打开 /pages/bi-board（menus.json 挂的路由）
  → spec bi-board.json 编译渲染
  → loader.mount: resource.list { dataSource: "bi-external", resource: "bi_sales_daily" }
  → datasources.json 找到 bi-external（postgrest）→ baseUrl + authRef 解析出的凭据
  → 只发 GET 到外部网关（三层拦截在位：任何写都在 fetch 前被抛）
  → 行 → /trend；Content-Range 总数 → /trendTotal
  → DataStat 服务端聚合（count / sum(amount) 下推；不支持就明说）
  → DataTable 用 total 渲染「按当前页」脚注（截断不当全量）
```

测试把这条链上的**可机断部分**钉住：取数动作只发 GET（bi-board）、total 管道不断（bi-board）、spec 形状可编译（bi-detail）；浏览器渲染层归按需门禁。
