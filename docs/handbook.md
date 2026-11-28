# modu 编排手册（详细文档）

> 面向两类读者：**要搭页面的人**（读第 1–7 章）与**要扩展平台的人 / AI**（读第 8–11 章）。
> 想直接动手：`examples/` 里八个案例都是可直接跑的完整项目（`npm run apps -- start --only shop`），
> 页面就是 `.modu/specs/*.json`，改完用 `npm run modu -- validate <项目目录>/.modu/specs` 校验
> ——没有配置台，spec 文件就是唯一的编排面。

---

## 1. 三十秒上手

```bash
npm install
npm run apps -- start --only shop    # 起一个完整案例（serve + hub + workbench 产物），终端会打印访问地址
npm run dev:workbench                # 或只起前端 dev（127.0.0.1:5189），后端另起 npm run dev:server
npm run dev:cockpit                  # 驾驶舱（127.0.0.1:5191）：只读评审 + 提交提案，不写配置
```

> studio（配置台 :5188）已于 2026-11-01 删除。现在的编排面是文件与提案：`<项目>/.modu/specs/*.json`
> 手写（或 AI 生成后落盘）、`npm run modu:validate` 校验、驾驶舱只读评审、MCP 提交提案。

| 我想… | 去哪儿 |
| --- | --- |
| 边改边看，学会 spec | `examples/shop/.modu/specs/product-list.json`（最短的一份）+ `npm run modu -- validate <目录>/.modu/specs` |
| 新建/改页面 | 写 `<项目>/.modu/specs/<id>.json`；菜单挂载改 `.modu/menus.json` 的 `path: "/pages/<id>"` |
| 看某个页面跑起来的完整样子 | `npm run apps -- start --only shop` 后在 workbench 走 `#/pages/<id>` |
| 看有哪些物料可用 | `npm run modu:catalog`（从契约生成，不会过期） |
| 让 AI 帮我生成页面 | `npm run modu:prompt` 的输出直接当系统提示词（见第 10 章） |

### 1.1 八个案例各自跑什么

`examples/` 不是教程截图，每个目录都是一个能 `modu check --project`、能 `modu test`、能起 serve 真跑的完整项目。
下面的「测什么」是那个案例真正钉住的平台能力；跑不通时先看该目录 README 的「缺口登记」表，那里逐条记着实测证据。

| 案例 | 启动 | 测什么 |
| --- | --- | --- |
| [shop](../examples/shop/README.md) | `npm run apps -- start --only shop` | org 档 + 项目自有真表 + 乐观锁 CAS + 拒绝留痕 + batch 调度。平台自带示例，最短的一份页面 spec 也在这里 |
| [leave](../examples/leave/README.md) | `npm run apps -- start --only leave` | password 档 + 状态机权威流转 + outbox 领域事件（命令级 `emit` 的首个真实生产者/订阅方） |
| [notify](../examples/notify/README.md) | `npm run apps -- start --only notify` | 多应用联邦 + 入向 webhook（外部事件 `POST /api/hooks/<id>` 落项目自有库） |
| [bi-readonly](../examples/bi-readonly/README.md) | `npm run apps -- start --only bi-readonly` | `auth: none` 免登录看板 + 外部只读数据源（PostgREST 锁死 readOnly）+ 截断结果不许当全量呈现 |
| [water-quality](../examples/water-quality/README.md) | `npm run apps -- start --only water-quality` | 治理演练载体：提案 → 审批 → 审计回环在真实项目目录留痕 |
| [water-quality-uat](../examples/water-quality-uat/README.md) | 不单独起（`modu env create` 派生的 UAT 目录） | 环境分层：主目录 `.modu/envs.json` 登记的环境如何与主目录分叉、`diff` 出了什么 |
| [lab-compliance](../examples/lab-compliance/README.md) | `npm run apps -- start --only lab-compliance` | `auth: none` + modu 自有对象存储（附件通道 `Upload mode:"server"` → `POST /api/attachments`）+ 版本化许可证快照 + **编号规则（序号管理：原子发号、按周期分桶、并发不重号）**；业务真表只存 attachment id |
| [pm](../examples/pm/README.md) | `npm run apps -- start --only pm` | password 档 + 项目管理全闭环（立项→拆任务→延期预警→结项）+ M7 `Kanban`/`Gantt` 物料与 `$signal` 联动 + 服务端聚合图表 + batch 扫描双 cron；「存在性探针」跨行闸门（结项前无未收尾任务/里程碑） |

> 案例目录里的 README 是「这个案例怎么跑、哪里会撞墙」的第一手记录；平台侧的通用形态（端口、产物、
> 反代、备份恢复）在 `docs/deploy.md`。两者不重复：一个是现场，一个是规范。

---

## 2. 心智模型：四层，越往下越稳定

```
① 数据源      PostgREST / REST / 数据库 …        ← 只读输入（铁律 2）
② 页面 spec   elements + 动作 + 联动（数据）      ← 扁平、可 diff、可校验
③ 物料        可复用组件 + 契约（props/事件/插槽）
④ 运行时      解释 spec：状态、取数、事件、watch
```

**一句话**：页面是数据，不是代码。所以页面能被生成、被 diff、被回滚、被 AI 安全修改。

### 数据流只有一条

```
action（resource.list/get）
      ↓  调 refine 的 dataProvider（纯函数契约）+ 同一个 QueryClient
写入 state（JSON-Pointer，如 /members）
      ↓  组件通过 $state 读取
渲染
      ↓  状态变化触发 watch
其他 action（联动）
```

> 为什么强制一条：如果组件内部也偷偷取数，就有两条数据路径 —— 缓存 key 分裂、AI 无法推理数据流。
> 唯一例外是**白名单物料**（`refineBacked: true`，如 `ResourceList`），它内部用 refine hooks，等价于"把一张标准表嵌进来"。

### 三种执行入口

| 入口 | 何时跑 | 典型用途 |
| --- | --- | --- |
| `mount` | 元素首次挂载，跑一次 | 初始取数 |
| `watch` | 被监听的状态路径**值变了** | 声明式联动（选中组织 → 自动加载成员） |
| `events` | 组件抛出事件时 | 用户交互（点按钮、选中树节点） |

---

## 3. PageSpec v2 参考

```jsonc
{
  "version": 2,
  "id": "org-workbench",        // 稳定 id：文件名、状态隔离键；路由由 menus.json 的 path: "/pages/<id>" 定
  "title": "组织架构工作台",
  "app": "org",                 // 归属应用（省略 = 通用，所有应用可见）
  "group": "业务页面",           // 侧边栏分组
  "description": "…",           // 给人和 AI 看的意图说明
  "state": { "/orgs": [] },     // 初始状态（建议显式声明表达式引用到的路径）
  "root": "root",               // 根元素 id
  "elements": { "root": { … } } // 扁平 map：id -> 元素
}
```

### 元素（ElementSpec）

| 字段 | 说明 |
| --- | --- |
| `type` | **物料名**（必须已在 catalog 注册） |
| `props` | 物料属性；值可以是字面量或**值表达式** |
| `children` | 默认插槽的子元素 **id 列表**（扁平引用，不是嵌套对象） |
| `slots` | 具名插槽：`{ "extra": ["id1"] }` |
| `mount` | 动作或动作数组，首次挂载跑一次 |
| `watch` | `{ "/path": 动作或数组 }`，被监听值变化时触发 |
| `events` | `{ "press": 动作或数组 }`，组件抛事件时触发 |
| `when` / `visible` | 条件可见（`when` 单条件；`visible` 全部为真才渲染） |
| `note` | 备注，不参与渲染（写设计意图） |

**为什么扁平**：增量 patch 友好（流式生成/局部改）、diff 稳定（可进 git 评审）、跨组件引用不受嵌套深度限制。

---

## 4. 值表达式（刻意保持小且可静态分析）

| 写法 | 语义 |
| --- | --- |
| `"字面量"` | 原样使用 |
| `{ "$state": "/selection/orgId" }` | 读状态（JSON-Pointer，支持数组下标） |
| `{ "$event": "record" }` | 读事件载荷字段（仅事件动作内可用；`{"$event":"."}` 取整个载荷） |
| `{ "$template": "共 ${/total} 条" }` | 模板插值（只支持 `/path`） |
| `{ "$cond": <expr>, "$then": a, "$else": b }` | 条件取值 |
| `{ "$computed": "名字", "args": { … } }` | 调用注册的纯函数 |

### 内置纯函数（`$computed`）

| 名称 | 参数 | 用途 |
| --- | --- | --- |
| `count` | `value` | 数组长度 |
| `countWhere` | `rows, field, value` | 按字段等于某值计数（统计卡） |
| `splitColumns` | `rows, sep, keys` | 字符串数组按分隔符摊成对象数组（json 里存的「一行一条」台账直接出表格） |
| `pluckJoin` | `rows, field, separator` | 取字段并拼接（层级路径） |
| `pluck` | `rows, field` | 取字段数组 |
| `pick` | `row, field` | 取单字段 |
| `add` | `a, b` | 数值相加 |
| `join` | `value, separator` | 数组拼接 |
| `upper` | `value` | 转大写 |
| `formatDate` | `value` | 格式化时间 |

> 不做任意 JS 表达式：可静态校验、可 diff、可被 AI 安全生成。需要新函数时在 `src/spec/expr.ts` 用 `registerComputed` 注册（纯函数、无副作用）。

---

## 5. 动作（ActionSpec）参考

| `kind` | 关键参数 | 说明 |
| --- | --- | --- |
| `state.set` | `path`, `value` | 写状态（值可表达式） |
| `state.merge` | `path`, `value` | 合并对象到某路径 |
| `state.reset` | `path?` | 重置某路径；不传则回到 spec 初始状态 |
| `resource.list` | `resource`, `filter?`, `sort?`, `select?`, `pageSize?`, `currentPage?`, `into`, `totalInto?`, `loadingInto?`, `allowUnsetFilters?` | 取列表 → 写状态 |
| `resource.get` | `resource`, `id`, `into`, `loadingInto?` | 取单条 → 写状态 |
| `navigate` | `to`, `external?` | 路由跳转 / 新窗口打开 |
| `notify` | `type`, `message` | 弹提示 |
| `sequence` | `actions` | 顺序执行（事件里通常直接给数组） |

**两个安全默认（重要）**

1. **filter 未就绪就跳过整次查询**：任一 `filter` 求值为 `null/undefined/""` 时，本次 `resource.list` 直接跳过
   —— 避免"还没选组织就把 region_user 全表拉下来"。确需无条件查询时显式写 `"allowUnsetFilters": true`。
2. **watch 级联有最大深度（默认 8）**，防止动作互相触发成环。

**取数走 refine 的 dataProvider + 同一个 QueryClient**，queryKey 用 refine 的 `keys()` 构造 ——
所以 spec 取数与通用页 `useList` 形状一致，缓存不会分裂。

---

## 6. 三个完整示例

### 6.1 最小可用（一个卡片一行字）

```jsonc
{
  "version": 2, "id": "hello", "title": "你好",
  "state": {},
  "root": "root",
  "elements": {
    "root": { "type": "Card", "props": { "title": "你好" }, "children": ["text"] },
    "text": { "type": "Text", "props": { "text": "这是最小 spec" } }
  }
}
```

### 6.2 取数 + 联动（本平台的组织架构工作台，节选）

```jsonc
{
  "version": 2, "id": "org-workbench", "title": "组织架构工作台", "app": "org",
  "state": { "/orgs": [], "/selected": null, "/members": [] },
  "root": "root",
  "elements": {
    "root": { "type": "Row", "props": { "gutter": 16 }, "children": ["left", "right"] },

    "left": { "type": "Col", "props": { "span": 9 }, "children": ["tree"] },
    "tree": {
      "type": "OrgTree",
      "props": { "rows": { "$state": "/orgs" }, "typeField": "org_type" },
      // 初始取数
      "mount": [
        { "kind": "resource.list", "resource": "ia_csc.region_org",
          "select": "org_id,parent_id,org_name,org_type,ancestors",
          "pageSize": 500, "into": "/orgs", "loadingInto": "/orgsLoading" }
      ],
      // 事件 → 写状态
      "events": {
        "select": [
          { "kind": "state.set", "path": "/selected", "value": { "$event": "org" } },
          { "kind": "state.set", "path": "/selectedRecord", "value": { "$event": "record" } }
        ]
      }
    },

    "right": { "type": "Col", "props": { "span": 15 }, "children": ["detail", "members"] },
    "detail": {
      "type": "Descriptions",
      "props": { "record": { "$state": "/selectedRecord" }, "resource": "ia_csc.region_org" },
      "when": { "$state": "/selected" }
    },
    "members": {
      "type": "DataTable",
      "props": { "rows": { "$state": "/members" }, "resource": "ia_csc.region_user",
                 "columns": ["org_id","user_id","role_key"] },
      // 联动：/selected 变了就重新取数
      "watch": {
        "/selected": {
          "kind": "resource.list", "resource": "ia_csc.region_user",
          "filter": { "org_id": { "$state": "/selected" } },
          "pageSize": 200, "into": "/members", "loadingInto": "/membersLoading"
        }
      }
    }
  }
}
```

### 6.3 条件可见 + 纯函数统计

```jsonc
{
  "version": 2, "id": "stats-demo", "title": "统计与条件",
  "state": { "/rows": [] },
  "root": "root",
  "elements": {
    "root": { "type": "Stack", "props": { "direction": "horizontal", "gap": 12 }, "children": ["a", "b", "load"] },
    "load": {
      "type": "Text", "props": { "text": "" }, "when": false,
      "mount": [{ "kind": "resource.list", "resource": "ia_csc.region_org", "pageSize": 500, "into": "/rows" }]
    },
    "a": { "type": "Stat", "props": { "title": "总数",
           "value": { "$computed": "count", "args": { "value": { "$state": "/rows" } } } } },
    "b": { "type": "Stat", "props": { "title": "中心区域",
           "value": { "$computed": "countWhere",
                      "args": { "rows": { "$state": "/rows" }, "field": "org_type", "value": "中心区域" } } },
           "when": { "$computed": "count", "args": { "value": { "$state": "/rows" } } } }
  }
}
```

---

## 6.5 多数据源（按 refine provider 集成的可视化配置）

打开 **`#/datasources`**。核心模型：**一种数据源 = 一个 refine DataProvider 集成方式**，
界面按 kind 的描述动态出表单 —— 加一种数据源不需要改界面代码。

| 类型（kind） | refine provider | 读结构 | 需要填什么 |
| --- | --- | --- | --- |
| `postgrest` | `@refinedev/supabase`（supabase-js → PostgREST） | ✅ OpenAPI introspection | 根地址、db-schemas、是否走应用反代 |
| `rest` | simple-rest 约定（内置只读实现，可一行换官方包） | ✗ 手工声明资源 | 接口根地址、资源列表、测试用资源、凭据引用 |
| `mock` | 内核内存实现 | ✅ 内置样例 | 无（一键添加） |

### 操作

| 操作 | 说明 |
| --- | --- |
| 新增/编辑 | 选类型 → 表单按该类型的字段描述渲染（`src/datasources/kinds.ts`） |
| 测试连接 | PostgREST/Mock：真去 introspection 报「✓ N 个对象」；REST：对测试资源发一次 `pageSize=1` 请求报「✓ 返回 N 行」 |
| **查询数据** | 选数据源 → 选/输入资源 → 筛选/排序/分页 → 跑一次**真实 provider 查询**，看行数、耗时、目标地址与结果（列按返回数据推断） |
| 设为默认 | 默认数据源的资源 id 不带前缀 |
| 应用范围 | 该数据源的资源对哪些应用开放（关闭 = 仅当前应用） |
| 启用/停用、删除、导出配置 | — |

### 资源 id 与路由

| 数据源 | 资源 id 写法 | 例 |
| --- | --- | --- |
| 默认（`pg`） | `schema.table` | `ia_csc.region_org` |
| PostgREST 的其它源（`biz`） | `<dsId>:schema.table` | `biz:ia_csc.region_org` |
| REST（`crm`） | `<dsId>:<resource>` | `crm:posts` |

在 spec 里切数据源：

```jsonc
{ "kind": "resource.list", "dataSource": "crm", "resource": "crm:posts",
  "pageSize": 20, "into": "/posts", "loadingInto": "/loading" }
```

通用页/详情页直接访问带前缀路径即可（`#/crm:posts`）——REST 这类没有 introspection 的资源，
列会在拿到数据后**动态推断**，所以也能直接进通用页与结构浏览器。

### 试跑 REST：平台自带的 demo 接口

`vite-plugins/demoRestApi.ts` 在 dev/preview 上提供 `/demo-api/posts|users|comments`（simple-rest 约定，
**只实现 GET**，写方法返回 405）。新增一个 `rest` 数据源：根地址 `/demo-api`、资源 `posts`，
即可完整体验「添加 → 测试 → 查询 → 进通用页」。

### 换成官方 REST provider（一行）

内置实现与 `@refinedev/simple-rest` 线上约定一致。想直接用官方包，改 `src/rest/datasourceFactory.ts`：

```ts
import { dataProvider as simpleRestDataProvider } from "@refinedev/simple-rest";
export const restFactory: ProviderFactory = {
  buildProvider: (descriptor) => simpleRestDataProvider(descriptor.baseUrl),
};
```

（官方包基于 axios；内置实现少一个依赖、且写方法在发请求前就抛只读错误。）

### 安全与限制

- 配置属 modu 配置（铁律 1）→ 只存本地数据库 `oct-modu:<appId>:datasources:v1`
- 凭据只存**引用**（环境变量名，如 `VITE_CRM_TOKEN`），运行时读取为 `Authorization: Bearer`，不存明文
- 只读是铁律：界面上的只读开关只能收紧；REST provider 只发 GET/HEAD，写在发请求前就拦下
- 浏览器直连远端 PostgREST 需目标 CORS 放行 `Range`/`Range-Unit`；推荐「走应用反代」（连接测试只发 GET，不受影响）

## 6.6 数据源凭据（只读 token）

> 例如：某客户环境的 `https://<示例域名>/pgrest/` **已关闭匿名访问**（`401 PGRST302 Anonymous access is disabled`），
> 因此必须带 token 才能读到数据。JWT 校验本来就是开启的（错误 token 返回 `401 PGRST301`）。
> 该地址只是历史示例，**不是框架默认值**：本地开发用 `/pgrest`（只读 fixture），真实库地址写进项目的 `datasources.json`。

**配置里只存"引用名"，不存 token 明文**：

| 位置 | 写法 | 说明 |
| --- | --- | --- |
| 默认数据源 | `.env` 里 `VITE_PG_TOKEN_REF=MODU_PG_TOKEN` | 只把**名字**播种进数据源配置；名字不是秘密 |
| 其它数据源 | 界面上「JWT token 引用（环境变量名）」字段 | 同上，随时可改，不需要重新构建 |
| token 值（推荐） | 宿主/后端注入 `window.__MODU_ENV__ = { MODU_PG_TOKEN: "<只读 JWT>" }` | 值不进产物、不进本地数据库；改 token 不用重建 |
| token 值（备用） | 构建期 `VITE_PG_TOKEN` | 会进前端产物，只适合本地临时调试 |

解析顺序：`window.__MODU_ENV__[名]` → `import.meta.env[名]` →（默认数据源）`VITE_PG_TOKEN`。

**为什么不要让前端去申请 token**：申请 token 需要 `appid` + `secret`，**secret 只能待在服务端**。
正确做法是后端/nginx 申请好后注入给前端，或由后端提供一个**同源端点**（如 `/modu/token`）供前端获取短期 token。
把 secret 放进 `.env`（前端）或本地数据库 = 直接泄露。

**验证（带 token）**：

```bash
VITE_PG_TOKEN=<只读 JWT>  npm run verify:provider   # 只读契约测试（写通道拦截 + 零写请求出网）
npm run verify:credential                           # 凭据链路：构建期 token 与运行时引用名都生效
```

不带 token 时，`verify:provider` 会**快速失败并打印前置提示**（而不是给出一堆误导性失败）。
> 原 `verify:browser` 已随 studio 删除退役；浏览器层现存门禁为 `verify:system:browser`
> 与 `verify:datastat:browser`（指标卡通道边界，另需 `build:server`）。

**安全要求**：token 必须是**只读、最小权限、可轮换**的（例如只授 `SELECT` 的专用角色）；
只读铁律不变——所有业务数据请求仍然只发 GET。

## 7. 现有物料（核心）

> 完整、实时、带 JSON Schema 的清单跑 **`npm run modu:catalog`**（从契约生成，不会过期；
> 加 `--json` 给机器读）。

| 分类 | 物料 | 事件 | 用途 |
| --- | --- | --- | --- |
| layout | `Stack` `Row` `Col` `Card` `Tabs` `Text` | — | 排版与容器（主路径用流式/网格，不写绝对坐标） |
| data | `DataTable` `Descriptions` `Stat` `Tags` `JsonViewer` `Callout` | — | 纯展示（数据由 action 传入） |
| action | `Button` `Buttons` | `press` | 交互入口 |
| business | `OrgTree` | `select` | 组织结构树（封装建树/层级/搜索，对外只暴露一个事件） |
| refine 白名单 | `ResourceList` `ResourceShow` `ResourceForm` | — | 把低码自动生成的整页作为物料嵌入 |

### `OrgTree` 的 `select` 事件载荷

`{ org: 组织ID, record: 该行完整数据, children: 直接下级数组, chain: 从根到该节点的路径数组 }`

> `chain` 的用法见 6.2 的变体：`{ "$computed": "pluckJoin", "args": { "rows": { "$event": "chain" }, "field": "org_name" } }`
> —— **业务物料把领域逻辑封装好，spec 只负责拼接**。

---

## 8. 写一个业务物料（契约与实现分离）

物料分两个文件写：**契约是纯数据**（Node 可加载 → CLI/CI/MCP 复用），**实现只在浏览器注册**。

```ts
// ① src/spec/contracts/my-widget.ts —— 纯数据，不 import React/antd
import { z } from "zod";
import { defineContract } from "../catalog.ts";

export const myWidgetContract = defineContract({
  name: "MyWidget",                    // spec 里的 type
  title: "我的组件",
  category: "business",
  description: "给人和 AI 看的一句话说明",   // 会进 catalog.prompt()
  events: [{ name: "pick", description: "选中某项", payload: "{ id, item }" }],
  slots: [{ name: "default", description: "内容" }],
  props: z.object({
    rows: z.array(z.record(z.string(), z.unknown())).default([]),  // 默认值会在运行时生效
    title: z.string().default("标题"),
    selectedId: z.union([z.string(), z.number()]).optional(),
  }),
});
```

```tsx
// ② src/spec/materials/my-widget.tsx —— 实现，import 即注册
import { attachImpl } from "../catalog.ts";
import { myWidgetContract } from "../contracts/my-widget.ts";

attachImpl(myWidgetContract.name, ({ props, children, emit }) => (
  <div onClick={() => emit("pick", { id: 1, item: {} })}>
    <h4>{String(props.title)}</h4>
    {children}
  </div>
));
```

最后在 `src/spec/contracts/index.ts` 加一行 `import "./my-widget.ts";`（契约进内核目录），
在 `src/spec/materials/index.ts` 加一行 `import "./my-widget.tsx";`（浏览器注册实现）。

**契约要点**

1. `props` 用 **zod** 描述：它同时是运行时校验、**AI 的生成边界**、CLI 校验依据、以及 catalog / 文档的来源。
2. **默认值必须写在 zod 里**：渲染器会 `safeParse` 后使用，默认值由此生效（否则 `undefined` 会直接传到实现）。
3. **契约与实现分离**：契约放 `src/spec/contracts/`（纯 `.ts`），实现放 `src/spec/materials/`（`.tsx`）。
   这样 `modu validate` 才能在 Node 里校验（不需要浏览器）。
4. 需要接 refine hooks 取数时，加 `refineBacked: true`，并且**把物料放在 feature 层**（`src/pages/materials/`），
   因为内核不允许依赖业务页面（边界规则 R5，`npm run check:boundaries` 会拦）。
5. 普通物料**不要自己取数**：数据由 spec 的 action 传入。

## 9. 校验与纠错

改完 spec 跑 `npm run modu -- validate <项目目录>/.modu/specs` 校验（CLI 与浏览器同一个 `validateSpec`），
第 5 章有"故意写错"的练习。检查项：

| 检查 | 级别 |
| --- | --- |
| 未知物料 `type` | 错误 |
| **属性名拼错**（对照 zod shape） | 错误 |
| 字面量属性类型不符（zod） | 错误 |
| `children`/`slots` 引用不存在的元素 id | 错误 |
| 动作缺字段（如 `resource.list` 没有 `into`）、未知 `kind` | 错误 |
| `version` 不是 2 / 缺 `root` / `root` 指向不存在元素 | 错误 |
| 事件名未在物料契约里声明 | 提示 |
| 表达式引用了未在 `state` 声明的路径 | 提示 |

**运行时还有第二道**：物料属性 `safeParse` 失败时，页面会在该物料上方显示告警（并按原值渲染），不会白屏。

---

## 10. 交给 AI：生成闭环

1. **把 `npm run modu:prompt` 的输出当系统提示词**。它由代码从 catalog 生成，永远与实现同步。
2. 要求模型**只输出 PageSpec v2 JSON**，禁止输出 React 代码。
3. 落盘到 `<项目>/.modu/specs/<id>.json`（或走 MCP `submit_spec` 提案），然后 `npm run modu:validate` 看校验结果（拼错 prop、未知物料会被立刻拦下）。
4. 起 workbench 看真实渲染确认 → 挂 `.modu/menus.json` 的 `path` 才会出现在侧边栏。
5. 验收后连同 spec 一起进 git 评审——spec 是数据，diff 可读。

**反模式**

- ❌ 让模型生成 React 组件代码并直接上线 —— 立刻失掉契约、校验、diff、回滚与权限治理。
- ❌ 在物料里藏数据依赖（`dataRequirements` 之类）—— AI 推不出数据流，缓存也会分裂。
- ❌ 发明新语法（YAML→自研 DSL 的迁移代价，Retool 已经付过一次；见 [archive/retool-research.md](archive/retool-research.md)）。

`MCP 只是传输层`，不是设计决策。定好这三件事任何工具都能接：**生成目标是 spec**、**catalog 如何暴露**、**本地校验闭环**。

---

## 10.5 命令行与 CI：`modu` CLI

校验器与浏览器**是同一个实现**（`validateSpec`），因为契约与实现分离后，契约能在 Node 里加载。

```bash
npm run modu:validate                     # 校验内置预设（= modu validate --presets）
node scripts/modu.mjs check <file|dir> # 校验导出的页面 JSON
node scripts/modu.mjs catalog          # 列出物料契约（props/事件/插槽）
node scripts/modu.mjs catalog --json   # 机器可读（供 agent/MCP 消费）
node scripts/modu.mjs prompt           # 输出给 LLM 的物料目录提示词
node scripts/modu.mjs grow             # 接上真实数据源生长一次（只读）
node scripts/modu.mjs drift            # 合成 schema 变更，验证漂移识别
```

`check` 的关键能力：

| 参数 | 作用 |
| --- | --- |
| （默认） | 人读输出：每个 spec 一行 + 错误明细 |
| `--json` | 机器可读：`{ ok, specs: [{ file, id, errors, warnings }] }`，**agent 可直接消费** |
| `--presets` | 校验内置预设（不需要文件） |
| `--ignore-unknown-materials` | 未知物料降级为提示（spec 里用了 feature 侧注册的物料时） |

退出码：有任何错误 `1`，否则 `0` —— 可直接作为 CI 门禁。

**闭环示例（人 / agent / CI 通用）**

```bash
node scripts/modu.mjs prompt > /tmp/catalog.md      # 1. 把 catalog 交给模型
# 2. 模型输出 PageSpec v2 JSON → 保存为 /tmp/new-page.json
node scripts/modu.mjs check /tmp/new-page.json      # 3. 校验（错误会指出属性名/物料/引用问题）
# 4. 校验通过后，在「可玩手册」或「页面编排」里粘贴 → 实时预览 → 保存（只写本地数据库）
```

> `verify:browser` 里有一组断言专门守这条链：把浏览器 IndexedDB 里的 spec 导出成文件，
> 再交给 CLI 校验，要求**两边结论一致**；同时验证故意写错的 spec 会被 CLI 拦下且退出码为 1。

## 11. 铁律（改代码前必读 [AGENTS.md](../AGENTS.md)）

1. **modu 的所有配置只存自有本地数据库（IndexedDB）**，绝不写入任何数据源。
   spec 存在 `oct-modu:<appId>:pages:v1`；注意数据源里的 `public.app_menu`/`casbin_rule` 是**数据源自己的业务表**。
2. **接入数据源默认只读**，写入只能走受控通道（服务端代理 + 白名单 + 审计）；副作用操作（推进序列、
   写日志表等"看起来无害"的写）同样算写。当前阶段示例数据源全只读。
3. `VITE_PG_ALLOW_WRITE=false` 不得私放。

十条铁律的完整表述以 [AGENTS.md](../AGENTS.md) 为准，本章只列与编排/取数直接相关的三条。

只读由三层拦截保证（provider / supabase fetch / introspection 客户端），并由自动化断言守住：
`verify:provider` 的"写操作未产生任何网络请求"、`verify:browser` 的"整场会话零非 GET"。

---

## 12. 与 refine 的关系（一表）

| refine 提供 | 在编排层里的角色 |
| --- | --- |
| `DataProvider`（纯函数契约） | **spec 运行时的取数入口**（不经 hooks 也能调） |
| `keys()` + QueryClient | 与 `useList` 共享缓存 key |
| `accessControlProvider` / `useCan` | 节点级权限（比页面级更细） |
| `liveProvider` | 订阅结果可写进 `$state` |
| `resources[].meta.dataProviderName` | 映射 spec 里的 `dataSource` 字段（多数据源） |
| `i18n` / `notification` / `auditLog` / `undoable` | 原样复用 |

`resource` 只保留**数据单位 + 权限客体名**；**页面与菜单归 spec**。详见 [archive/lowcode-benchmarks.md 第八节](archive/lowcode-benchmarks.md)。

---

## 13. 排错清单

| 现象 | 原因 / 处理 |
| --- | --- |
| 页面空白但无报错 | 检查 `root` 是否存在；`when` 是否为假 |
| 物料渲染成"未知物料"块 | `type` 拼错，或物料未注册（import 即注册） |
| 默认值不生效（如 idField 变成 undefined） | props 未过契约 —— 检查是否在渲染器之外自己调了物料 |
| 数据不加载 | `mount`/`watch` 是否写了；`filter` 是否未就绪被安全跳过；看动作日志 |
| 联动不触发 | `watch` 的路径是否真的变了（`Object.is` 比较）；是否超过级联深度 |
| 表格列是英文列名 | 传 `resource` 让物料取元数据（中文注释/类型化渲染） |
| 树节点中文竖排 | 容器太窄；物料已加省略号，必要时给 `Col` 更大 span |
| 改了 spec 但页面没变 | 正式页面读的是**服务端项目库**里的 spec（`.modu/specs/` 在 serve 启动或热重载时装载）：改文件后重启 `serve`，或看 `serve` 日志里有没有装载失败 |

---

## 14. 路线图（与本文档相关的部分）

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| 组件契约 + 运行时 + 首批物料 | catalog / registry / spec v2 / $state·action·watch | ✅ 已落地并验证 |
| 可玩手册 | 6 章交互式 + catalog 实时浏览 + 校验练习 | 📦 随 studio 退役（2026-11-01 删除）；替代：`npm run modu:catalog` / `modu:prompt` + `examples/` 七案例 |
| CLI + 本地校验 | `modu validate/catalog/prompt/grow/drift`（与浏览器同一 `validateSpec`） | ✅ 已落地 |
| 多数据源 | kind 注册表（provider 工厂）+ PostgREST/REST/Mock + 运行时路由 | ✅ 已落地（OpenAPI/SOAP 等可继续按 kind 扩展）；配置改 `.modu/datasources.json` + `modu check --project`，原可视化配置页随 studio 退役 |
| CLI 的发布链路 + skills | `modu push/publish`、`modu skill install`（agent 技能文件） | 🟡 待做 |
| 发布 | preview/published 两态 + 版本 + 宿主身份传递 | 待做 |
| 出码 | spec → React 代码（逃生舱） | 待评估 |
