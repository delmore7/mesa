# 分析执行器：MetricSpec 语义层 · 聚合下推 · ChartSpec（B3）

> 状态：✅ **现行设计（2026-11-29 定案，B3 契约）**。纲领依据：G2 BI 切线（指标/聚合/图表内化；
> OLAP / 自助 SQL / 大文件导出仍外接）· 铁律 7（权限单一路线）· 铁律 8（收编/内化为例外）。
> 融合架构定位：分析 = 第五执行器（`mesa-doc` 仓的 `architecture.md` §4），
> 共享底座（权限/审计/注册表），不下自有判断（§4.3 执行器纪律）。
> IR 三件套：schema + 校验器（本文 §2）+ 执行器（§3）。门禁：`verify:analytics`（§6）。

## 0. 一句话

**指标是可校验、可 diff、可下推的 IR；聚合永远在数据侧完成（下推优先），权限永远在服务端注入
（同一 filter builder），做不了的事显式说「做不了」（降级），绝不静默假装可用。**

## 1. 范围切线（G2，2026-11-29 拍板）

| 内化 | 外接 |
|---|---|
| 指标语义层（MetricSpec）、聚合查询（对自有项目库下推）、图表 IR（ChartSpec） | OLAP / 自助 SQL / 大文件导出 / 非自有数据源的聚合下推 |
| 声明式、固定层级的下钻（MetricSpec.hierarchies + PageSpec.drills） | 透视/交叉表、任意维度自由探索、外部 BI |

反模式红线：不做自助 SQL 平台；不给终端用户自由聚合表达式；指标只读导出（回滚形态）。

## 2. MetricSpec / ChartSpec（IR）

载体：`.modu/metrics.json`（数组）与 `.modu/charts.json`（数组）；`version: 1`；
校验 fail-closed（`modu check` 与 serve 装载同一校验器）。

```jsonc
// .modu/metrics.json
[
  {
    "version": 1,
    "id": "metric.orders.total",        // 全局唯一；[a-z][a-z0-9_.-]
    "title": "订单总额",
    "table": "modu_app.orders",         // 只允许本机项目库 app 段（下推判据 §3）
    "measure": { "agg": "sum", "column": "amount" },   // agg ∈ AGGREGATES 词表（与 pgliteQuery 同源）
    "dimensions": ["status", "region"], // 可选；分组列（≤3，防爆炸）
    "filter": { "status": "eq.paid" },  // 可选；PostgREST 风格静态过滤（列=eq.值，白名单算子）
    "filterable": ["region"],           // 可选；请求期可过滤列白名单（切片器/联动用；未声明只能覆盖静态 filter 键）
    "timeField": "created_at",          // 可选；声明后请求可带 granularity=day|week|month 做时间分桶
    "permission": "modu.metric.orders.total.read"  // 资源权限码（iam rolePermissions 对账）
  }
]
```

```jsonc
// .modu/charts.json
[
  {
    "version": 1,
    "id": "chart.orders.by-region",     // 全局唯一
    "title": "分区域订单额",
    "metric": "metric.orders.total",    // 引用 MetricSpec（跨文件引用校验：不存在 → check 报错）
    "chart": "bar",                     // 词表：bar / line / pie
    "x": "region",                      // 分组维度（必须 ∈ metric.dimensions）
    "y": "value"                        // 聚合值列（执行器输出列名，固定 "value"）
  }
]
```

校验规则（`validateMetricsFile` / `validateChartsFile`）：
- 结构/词表：agg ∈ 聚合词表（sum/count/avg/min/max）；chart ∈ bar/line/pie；dimensions ≤ 3；
  列名/表名走 IDENT 白名单（与 pgliteQuery 同一份正则纪律）；
- `table` 必须以 `modu_app.` 开头（B1 段白名单同口径；其余 schema 显式拒绝）；
- `measure.agg = count` 时 `column` 可省；其余必填；
- `filter` 只允许「列 = 算子.值」的静态形态（算子词表与 pgliteQuery.OPERATORS 同源），不接受表达式；
- 跨文件：ChartSpec.metric 必须引用存在的 MetricSpec（check 期对账）；
- `permission` 必填（指标默认非公开）；`modu check` 不读 iam 语义，`verify:analytics` 对账授权
  （与插件权限码同一 `covered()` 口径）。

### 2.1 下钻层级（hierarchies）与页面上下文（PageSpec.drills）

层级是**指标语义**的一部分，不复制到页面：

```jsonc
{
  "hierarchies": {
    "geo": {
      "title": "区域到城市",
      "levels": [
        { "field": "region", "label": "区域", "note": "先找掉量的大区" },
        { "field": "city", "label": "城市" }
      ]
    }
  }
}
```

校验：层级至少 2 层；字段不重复且 ∈ `dimensions`；除叶层外所有字段 ∈ `filterable`（下钻时作为祖先 `eq` 过滤）。
维度上限仍为 3；指标聚合/过滤词表不变。

页面用 `drills` 声明一次分析上下文，Chart / DrillNav 只需引用它：

```jsonc
"drills": {
  "geo": {
    "metric": "metric.tickets.online",
    "hierarchy": "geo",
    "rootLabel": "全国",
    "filter": { "channel": { "$template": "eq.${/channel}" } },
    "url": true
  }
}
```

- 运行时维护 `frames`（已选父级）并在只读命名空间 `/__drills/<ctx>` 派生 `dimensions` / `filter` /
  `scopeText` / `current{field,label,note?}` / `breadcrumb` / `canBack` / `canDrillDown`；
- 动作 `drill.enter` / `drill.back` / `drill.to` 由 `Chart drill` 与 `DrillNav` 自动绑定，也可显式编排；
- 子层查询仍是 `POST /api/analytics/query`：当前层字段分组 + 基线过滤 + 所有祖先 `eq.<值>`；权限/行级范围不变；
- 截断路径即清空下级过滤；同上下文多图共享路径；
- `url` 默认 true：路径以 `?drill=<encoded JSON>` 存在 hash 路由，刷新/分享/浏览器前进后退可恢复，根路径省略；
- `GET /api/analytics/metrics` 的可见指标项透出 `hierarchies`（供页面运行时解析层级）；
- 页面内校验：Chart `drill` 不得与手写查询属性并存；drill 动作/DrillNav/Chart 引用未声明上下文报错；
  `state` 或 `state.set/merge/reset` 写 `/__drills/**` 报错（保留命名空间只读）。
- 约束：只支持声明式线性层级，不扩维度上限、不跨表、不新增比率/派生指标；异常检测/自动归因仍不做。

三件套完整性：只有 schema 没有执行器是文档；只有执行器没有校验器是隐患。

## 3. 查询计划与下推

### 3.1 下推判据（下推优先，不可下推显式降级）

| 数据源 | 聚合下推 | 说明 |
|---|---|---|
| 本机项目库（pglite / proxy 无 baseUrl / DSN 模式 `modu_app.*`） | ✅ SQL 聚合 | `select <dims>, <agg>(col) as value from <table> [where …] group by <dims>`；全参数化、IDENT 白名单 |
| 外部数据源（rest / postgrest / proxy 带 baseUrl / 连接器） | ❌ `ANALYTICS_PUSHDOWN_UNSUPPORTED` | v1 显式降级：MetricSpec.table 限本机段（§2 校验已挡），未来扩展按 kind 逐个立项 |

降级纪律：**显式错误码 + 人话修法**，绝不「拉全量到内存聚一圈」冒充下推（那是自助 SQL 的前门）。

### 3.2 行权限下推（铁律 7：同一 filter builder）

执行时序（服务端，每次查询）：

```
actor → authorizer.permission(metric.permission, actor)   // 403 无权限（未授予 = 拒）
      → authorizer.scopeConditions(metric.permission, actor, { tenantId, orgId })
      → scopeConditions 编译为 SQL WHERE（scopeWhere，与数据代理同一编译器）
      → 与 MetricSpec.filter 合并（AND）→ 聚合 SQL
```

- 行级范围挂在「角色 × 权限码」（与数据代理同一机制），指标查询**不是第二权限系统**；
- data_scope 五档全部可编译为聚合前 WHERE（self/own_org/own_org_subtree/tenant/custom）；
  编译不了的档位（如 custom 引用了聚合语义不支持的形态）→ `ANALYTICS_SCOPE_UNSUPPORTED`
  显式降级（§3.3），不静默放大数据面；
- 列级：投影只含 `dimensions + measure.column`（聚合查询天然无多余列）；业务列掩码随模型字段
  策略走数据代理读面，指标不引入第二套列策略。

### 3.3 降级与错误码

| 码 | 时机 | 含义 / 修法 |
|---|---|---|
| `ANALYTICS_PUSHDOWN_UNSUPPORTED` | 查询期 | 数据源形态不支持聚合下推（v1 仅本机段）——把指标建在 modu_app 表上 |
| `ANALYTICS_SCOPE_UNSUPPORTED` | 查询期 | 当前 actor 的数据范围无法编译为聚合前 WHERE——换角色或改指标定义 |
| `ANALYTICS_METRIC_MISSING` | 查询期 / check | metric/chart 引用不存在（check 期对账，见 §2） |
| `ANALYTICS_DIMENSION_INVALID` | 查询期 | 请求的分组维度不在指标 dimensions 白名单（防临时拼维度绕列策略） |
| `ANALYTICS_GRANULARITY_INVALID` | 查询期 | granularity 非 day/week/month，或指标未声明 timeField |
| `ANALYTICS_QUERY_INVALID` | 查询期 | order 非 value-asc/value-desc，或 limit 非 1..1000 整数 |
| `METRIC_INVALID` / `CHART_INVALID` | 启动期 / check | 清单结构/词表/跨文件引用失败（fail-closed 拒载） |

## 4. 执行器与端点

- 装配：CommandService 持有 metrics/charts（`.modu/` 装载，与 approvals/schedules 同模式）。
  修改走单一写者：`modu metric apply` / `modu chart apply`（📋 规划中；校验→备份→原子写；chart 与当前指标对账），
  或 ChangeSet kind `metric`/`chart` 经 `modu change apply`；`modu validate --kind metric|chart` 可先 dry-run。
- 端点（只读）：
  - `GET /api/analytics/metrics` → 可见指标清单（id/title/dimensions/chart 引用计数）；
  - `POST /api/analytics/query` `{ metric, dimensions?, filter?, granularity?, order?, limit? }` → 聚合行集
    `{ columns, rows: [{ <dim…>, value }] }`；`granularity` 需指标声明 timeField，时间桶列为该字段名；
    `order=value-desc` + `limit` 即 Top-N（limit 1..1000）；请求 filter 可用静态 filter 键或 `filterable` 白名单列；
  - `GET /api/resources` → 当前 actor 可读的模型资源清单（按 IAM 过滤，只回元数据；供 RAG schema 命中裁剪）；
  - 多应用前缀 `/api/app/<id>/analytics/...`（与既有装配同模式）。
- 请求期维度/过滤是**白名单子集**（只能收窄，不能引入新列——§3.3 `ANALYTICS_DIMENSION_INVALID`）；
- 审计：每次查询落数据访问日志（与数据代理同一条审计通路）。

## 5. ChartSpec 消费

- `Chart` 物料已支持**指标模式**（`metric` + 可选 `dimensions` / `metricFilter`）：物料发起
  `POST /api/analytics/query`，`xField` 缺省取第一个维度列（无维度退回 `value`），`yFields` 取
  `value`；权限/行级范围/下推全在服务端，请求期维度/过滤只能收窄；错误（如
  `ANALYTICS_FORBIDDEN`）直接显示在物料内。纯映射规则在 `analytics/chartData.ts`，门禁
  `verify:analytics` 有断言；
- `Chart` 支持 `chartSpec`（`.modu/charts.json` 的图表 id）：先读 `/api/analytics/metrics` 解析
  metric/x/chart，再按指标模式取数渲染；真实 server 的浏览器验收见 `verify:chart-browser`;
- 页面也可直接用 Chart 的 `metric` props 声明指标图；`granularity` 支持日/周/月分桶；
- Chart 增 `select` 事件（点击类目/系列 → `{ xField, xValue, seriesName?, value? }`），页面绑 state/signal；`metricFilter` 接受 `$state`/`$template` 表达式，用于图表联动/切片器（该列需在指标的 `filterable` 或静态 `filter` 中声明）。
- ChartSpec.check 期校验 x ∈ metric.dimensions（防渲染期 404）。

## 6. 门禁与退出条件（verify:analytics）

真实夹具（示例项目：三张模型表 + iam actor 矩阵）断言：

1. **三个真实指标闭环**：count / sum+dimension / avg+filter 三个 MetricSpec → 查询返回
   与手算一致的聚合行（含 group by 与静态 filter 生效）；
2. **无权限泄露**：不同 data_scope 的 actor 对同一指标返回不同行集（行级下推生效）；
   无权限 actor → 403；未授予角色对账（verify 口径）→ 红；
3. **下推失败显式降级**：非本机段指标 → `ANALYTICS_PUSHDOWN_UNSUPPORTED`；
   白名单外维度 → `ANALYTICS_DIMENSION_INVALID`；绝不静默。
4. ChartSpec 引用对账（缺失 metric → check 红）。

登记 `verify-all` SEQ；退出即 B3 退出条件（rollout-plan B3 行）。
