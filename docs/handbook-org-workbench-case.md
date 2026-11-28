# 案例：从零手写「组织架构工作台」spec

> 对象 spec：内置预设 `org-workbench`（`packages/core/src/spec/presets.ts` 的 `ORG_WORKBENCH`，归属 org 应用）。
> 本文回答一个问题：**这份 spec 从零怎么写出来，每一段为什么这么写？**
>
> 历史沿革：本文旧版（2026-10 之前）写的是「在页面编排器里怎么点出来」，那份可视化编排面已随 studio 于
> 2026-11-01 删除。结论也变了——当时记录的是「17 处表达式只能靠字段级 JSON 输入框粘贴」，
> 现在没有输入框了，**表达式就是 spec 的一部分，本来就该直接写**。所以本文按「手写 + CLI 校验」重写，
> 保留原来的逐段拆解与边界清单（它们对 DSL 本身仍然有效）。

---

## 0. 前置（三分钟）

1. **数据源**：本案例读 `ia_csc.region_org` / `ia_csc.region_user` 两张表，需要一个 `postgrest` 或
   `pglite` 数据源声明在项目 `.modu/datasources.json` 里；纯体验可以换成 `mock` kind（内存、零网络）。
2. **起环境**：
   ```bash
   npm run dev:workbench                # 业务台 127.0.0.1:5189
   npm run dev:server                   # 后端（另开一个终端）
   # 或者一条命令起完整案例：npm run apps -- start --only <apps.json 里的应用名>
   ```
3. **校验**：写完（或每改一段）跑
   ```bash
   npm run modu -- check <项目目录>/.modu/specs
   ```
   它和浏览器里是同一个 `validateSpec`。只想验这一份也可以直接给文件路径。
4. **挂载**：页面出现在侧边栏靠 `.modu/menus.json` 的一条
   `{ "kind": "link", "path": "/pages/org-workbench", "permission": {…} }`；
   `spec.id` 与 `path` 的末段必须一致。

## 1. 骨架：先写根，再写三块

`elements` 是**扁平 map**（`id -> 元素`），父子关系只靠 `children` 数组表达。写的时候按「根 → 三大块 → 叶子」的次序，
中途反复跑校验也不会因为缺父节点而报一堆错。

```jsonc
{
  "version": 2,
  "id": "org-workbench",
  "title": "组织架构工作台",
  "app": "org",
  "group": "业务页面",
  "description": "一个 spec 组合三名物料：组织结构树 + 详情字段 + 成员表；选中组织后通过 watch 自动联动。",
  "state": { "/orgs": [], "/orgsLoading": true, "/selected": null, "/selectedRecord": null,
             "/chain": [], "/chainText": "", "/members": [], "/membersLoading": false },
  "root": "root",
  "elements": {
    "root":  { "type": "Stack", "props": { "direction": "vertical", "gap": 12, "fullWidth": true },
               "children": ["loadOrgs", "header", "body"] },
    "header": { "type": "Row", "props": { "gutter": 16 }, "children": ["statTotal", "statAreas", "statCompanies", "statProjects"] },
    "body":   { "type": "Row", "props": { "gutter": 16 }, "children": ["left", "right"] }
  }
}
```

| 段 | 写法要点 |
|---|---|
| 根容器 | `Stack(vertical, gap 12, fullWidth)`：主题层给页面留了外边距，根再撑满宽度 |
| 指标行 | `Row(gutter 16)` + 四个 `Col(span 6)`——四等分；`Col` 里再套 `Card` 是为了有边框和留白 |
| 主区行 | `Row` + 左 `Col(span 9, lg 8)`、右 `Col(span 15, lg 16)`——小屏 9:15、大屏 8:16 |
| 元素 id | 自己起名（`loadOrgs` / `statAreas` / `membersCard`），**不要用 `text-1` 这种自动名**：id 是 diff 与排错时的唯一线索 |

> `state` 建议**显式声明表达式引用到的每个路径**。不写不会报错（运行时会自动建路径），但校验器会给提示，
> 而且「这个页面用到了哪些状态」这件事只能从 `state` 块一眼看出来。

## 2. 初始取数：一个没有 UI 的元素

树的数据靠一次 `mount` 动作装进来。载体是一个**空 `Text`**——它只挂动作，不渲染可见内容。

```jsonc
"loadOrgs": {
  "type": "Text",
  "note": "只挂 mount 动作，不渲染内容",
  "props": { "text": "" },
  "mount": [{
    "kind": "resource.list",
    "resource": "ia_csc.region_org",
    "select": "org_id,parent_id,org_name,org_type,alias_name,ancestors,outfall_count,status",
    "sort": [{ "field": "org_id", "order": "asc" }],
    "pageSize": 500,
    "into": "/orgs",
    "totalInto": "/orgTotal",
    "loadingInto": "/orgsLoading"
  }],
  "when": false
}
```

三个容易漏的字段：

- `select` 必须**显式列出列名**（逗号分隔）。省掉就是 `select *`，字段多时这一页会明显变慢，而且列名一改前端悄悄变形。
- `loadingInto` 决定加载态写进哪个路径；把它喂给 `OrgTree.loading` 才有骨架屏。
- `when: false` 让这个元素**不渲染**，但它**不阻止 `mount`**：运行时的 mount 是遍历 `compiled.elements`
  一次性执行的（按 `spec.id::elementId` 记一次，`renderer.tsx:138-152`），跟元素可不可见无关。
  「隐形装载器」这个写法正是建立在这条语义上——它永不渲染，但首屏那一次取数照跑。

## 3. 指标卡：`$computed` 而不是先算好再存

四张卡的数都从 `/orgs` 现场算，**不新增状态路径**：

```jsonc
{ "type": "Stat", "props": { "title": "组织总数",
  "value": { "$computed": "count", "args": { "value": { "$state": "/orgs" } } } } }

{ "type": "Stat", "props": { "title": "中心区域",
  "value": { "$computed": "countWhere",
             "args": { "rows": { "$state": "/orgs" }, "field": "org_type", "value": "中心区域" } } } }
```

`项目公司` / `项目` 两张只是 `value` 不同。这样写的好处是**单一数据源**：`/orgs` 一变，四张卡自动重算，
不存在「总数忘了同步」这类 bug。代价是每次渲染都过一遍数组——500 行量级可以忽略。

## 4. 组织树：一处 props 绑定 + 五条 select 事件

```jsonc
"orgTree": {
  "type": "OrgTree",
  "props": {
    "rows":        { "$state": "/orgs" },
    "loading":     { "$state": "/orgsLoading" },
    "selectedId":  { "$state": "/selected" },
    "typeField":   "org_type",
    "aliasField":  "alias_name",
    "defaultExpandDepth": 2,
    "height": 620
  },
  "events": {
    "select": [
      { "kind": "state.set", "path": "/selected",       "value": { "$event": "org" } },
      { "kind": "state.set", "path": "/selectedRecord", "value": { "$event": "record" } },
      { "kind": "state.set", "path": "/chain",          "value": { "$event": "chain" } },
      { "kind": "state.set", "path": "/chainText",
        "value": { "$computed": "pluckJoin",
                   "args": { "rows": { "$event": "chain" }, "field": "org_name", "separator": " / " } } },
      { "kind": "state.set", "path": "/children",       "value": { "$event": "children" } }
    ]
  }
}
```

要点：

- `select` 的载荷是 `{ org, record, children, chain }`（见 `spec/contracts/business.ts` 的 OrgTree 契约）。
  **领域逻辑封装在物料里**，spec 只负责把它们分派到状态路径——不要在 spec 里重建树。
- `/selected` 存 `org`（id），`/selectedRecord` 存整条记录。两者分开是刻意的：`/selected` 要参与
  `filter` 比较与 `selectedId` 回显，`/selectedRecord` 要给 `Descriptions` 渲染。
- `pluckJoin` 把祖先链拼成「A / B / C」，省掉在下游再写一遍 `map` + `join`。

## 5. 详情与成员：`watch` 才是联动本体

**面包屑**（一行 `$template`）：

```jsonc
"breadcrumb": {
  "type": "Text",
  "props": { "type": "secondary", "text": { "$template": "层级路径：${/chainText}" }, "ellipsis": true },
  "when": { "$state": "/selected" }
}
```

**详情**：`Descriptions` 直接吃 `/selectedRecord`，`resource` 给它列元数据（中文标签、类型化渲染）：

```jsonc
"detail": {
  "type": "Descriptions",
  "props": { "record": { "$state": "/selectedRecord" }, "resource": "ia_csc.region_org", "column": 2 },
  "when": { "$state": "/selected" }
}
```

**成员表联动**：动作挂在**卡片**上而不是表格上——因为「选中变了就重新取数」是卡片这一块的行为，
表格只负责渲染 `/members`：

```jsonc
"membersCard": {
  "type": "Card",
  "props": { "title": "关联用户（watch 联动）" },
  "children": ["membersTable"],
  "watch": {
    "/selected": {
      "kind": "resource.list",
      "resource": "ia_csc.region_user",
      "select": "org_id,user_id,role_key",
      "filter": { "org_id": { "$state": "/selected" } },
      "pageSize": 200,
      "into": "/members",
      "loadingInto": "/membersLoading"
    }
  }
}
```

`watch` 的判定是 `Object.is` 比较：`/selected` 从 `null` 变成某个 id 才触发；重复点同一个节点不会重发请求。

**成员表**：

```jsonc
"membersTable": {
  "type": "DataTable",
  "props": {
    "rows": { "$state": "/members" },
    "resource": "ia_csc.region_user",
    "columns": ["org_id", "user_id", "role_key"],
    "loading": { "$state": "/membersLoading" },
    "emptyText": "选中组织后自动加载成员"
  }
}
```

## 6. 显隐：`when` 与 `visible` 是同一件事的两种写法

`breadcrumb` 与 `detail` 都带 `when: { "$state": "/selected" }`——没选组织时整块不渲染。
不写也能用（`record` 为 null 时 `Descriptions` 渲染成空），但会留一条空白的卡片边距。

`when` 和 `visible` 都会让元素**直接不渲染**（`renderer.tsx:173-181`：任一不满足就 `return null`），
区别只在写法——`when` 收一条表达式，`visible` 收数组、要求**全部为真**。条件是复合的时候用 `visible` 少写几个 `&&`。

两个都**不影响 `mount`**。mount 在页面级遍历所有元素跑一次，与可见性解耦。
所以「用 `when` 关掉某个元素来省掉它的初始取数」不成立：要控制单个动作的时机，把条件写进**动作自己的 `when`**
（`runtime.ts:459` 逐条判定，为假则跳过该动作）——那才是动作级的开关。

## 7. 校验与验收

```bash
npm run modu -- check <项目目录>/.modu/specs      # 与浏览器同一 validateSpec
```

期望输出每份 spec 一行 `N 元素 · 0 错误 · 0 提示`。常见错误：

| 报错 | 原因 |
|---|---|
| 未知物料 `type` | 拼错，或物料未注册（`import` 即注册，见 `spec/materials/index.ts`） |
| 属性名拼错 | 对照 zod shape；`props` 里多写一个字段不会被忽略，会直接拦下 |
| `children` 引用不存在的 id | 扁平 map 没有隐式父子，删元素时要同时清掉父节点的引用 |
| 动作缺字段（如 `resource.list` 没有 `into`） | 取回来的数据没有落点，校验器直接拒收 |

起 workbench 后验收：点树节点 → 面包屑出现、详情填充、成员表刷新；再点同一节点 → 不发新请求（`watch` 的值没变）。

## 8. 这份 spec 暴露的 DSL 边界

原版的「可视化缺口清单」已随 studio 失效，下面是**手写时仍然会撞到的真实边界**：

| # | 边界 | 表现 | 现状 |
|---|---|---|---|
| 1 | `watch` 只能挂在元素上，没有全局监听 | 跨元素的「某个状态变了就做事」要挂到某个容器上 | 页面内联动一律挂「拥有这个行为的那块容器」；跨页面用命令/调度器 |
| 2 | `filter` 每个字段只生成 `eq` | 同字段多值（`in`）、区间（`gte`/`lte`）在 spec 里表达不了 | 见 `runtime.ts:322-328`；这类查询下沉到命令插槽或服务端视图 |
| 3 | `select` 只收逗号分隔的列名，不支持表达式列 | 派生列（如「成员数」）不能在页面侧算 | 派生走 `models.json` 的视图字段或命令写入 |
| 4 | 状态路径是普通字符串，没有引用同步 | 把 `/selected` 改名要全文搜；漏改处只会静默读 `undefined` | 校验器能提示「表达式引用了未在 `state` 声明的路径」，前提是 `state` 块写全 |
| 5 | `mount` 与可见性解耦 | `when: false` 的元素照样执行 mount（隐形装载器靠的就是这条） | 想控制时机只能写动作级 `when`（`runtime.ts:459`） |
| 6 | 页面初始 `state` 是静态字面量 | 首屏按登录用户取默认值只能靠 `mount` 动作补写 | 属设计取舍：初始状态保持可 diff，动态值一律走动作 |

## 9. 更地道的 v2 拼法（可选）

四张 `Stat + $computed` 可以整体换成 **`DataStat`**（v2 自取数物料，契约见 `spec/contracts/data.ts`）：
它收一个 `data`（数据源描述，含 resource 与 filter）+ `aggregate: "count"`，自己取数自己聚合。
好处是四张卡各自独立取数，不依赖 `/orgs` 先装载完成；代价是四次请求而不是一次。

组织树仍然只能用 §2 的装载方式喂数（`OrgTree` 是吃 `$state` 的业务物料）。
两种拼法并存正是 v2 的设计：**自取数组件管「独立取数」，`$state` 管「共享同一份数据」**。

---

## 附：spec 结构 ↔ 本文段落

| spec 里的元素 | 段落 | 关键点 |
|---|---|---|
| `root`（Stack fullWidth） | §1 | 根撑满，主题给外边距 |
| `loadOrgs`（Text + `mount`） | §2 | 隐形载体；`select` 必写；`when: false` |
| `header` + 4×`Col(6)` + `Card` + `Stat` | §1、§3 | `$computed` 从 `/orgs` 现算，不新增状态 |
| `body` + `left`/`right` | §1 | 9:15 / 8:16 断点 |
| `orgTree`（props 绑定 + `select` ×5） | §4 | 载荷 `{org, record, children, chain}`；领域逻辑在物料里 |
| `breadcrumb`（`$template` + `when`） | §5、§6 | `when` 是挂载开关 |
| `detail`（`record` + `resource`） | §5 | `resource` 给列元数据 |
| `membersCard`（`watch`）+ `membersTable` | §5 | 动作挂容器、不挂表格 |

统计：**一份约 120 行的 JSON、零自定义代码**，覆盖「装载 → 计算 → 事件 → 联动 → 显隐」五件事。
