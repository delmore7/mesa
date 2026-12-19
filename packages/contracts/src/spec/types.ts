/**
 * PageSpec v2：编排层的页面描述（"数据描述 UI"）。
 *
 * 设计要点（对标 json-render / LowCodeEngine，见 docs/archive/lowcode-benchmarks.md）：
 *  - **扁平 spec + id 引用**（不是嵌套树）：`elements: { id: {...} }` + `children: ["id2"]`
 *    —— 便于增量 patch、稳定 diff（可进 git 评审）、跨组件引用不受嵌套深度限制。
 *  - **声明式取数**：数据由 `actions` 拉取并写入状态模型（`into: "/members"`），
 *    组件只吃 props，不藏数据依赖 —— 这样 AI/人都能推理数据流。
 *  - **三种执行入口**：`mount`（首次挂载，用于初始取数）、`watch`（状态变化，用于联动）、
 *    `events`（组件抛事件，用于交互）。
 *  - **组件契约来自 catalog**（zod 描述 props），spec 只能引用已注册物料与已声明 props。
 *
 * 与 v1 的关系：v1（`resourceStore` 里的资源页面配置）是"自动生成页面的预设"，
 * 由 `growApp()` 产出；v2 是超集，可组合多个数据源/多个物料。二者共存。
 */

/** JSON-Pointer 风格的状态路径，如 "/selection/orgId" */
export type StatePath = string;

/**
 * 值表达式：出现在 props / action 参数里。
 * 字面量直接写；需要动态求值时用 `$` 前缀对象。
 */
export type ValueExpr =
  | { $state: StatePath; default?: unknown }
  /** 命名信号：组件间通信的语义化别名（编译期落到 /__signals/<name>） */
  | { $signal: string; default?: unknown }
  | { $event: string }
  | { $template: string }
  | { $cond: unknown; $then: unknown; $else?: unknown }
  | { $computed: string; args?: Record<string, unknown> }
  | unknown;

/** 查询条件算子（与 server 的 OPERATORS 白名单同域；页面只能写这些） */
export type QueryOperator = "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "in" | "contains" | "startsWith" | "isNull";

/**
 * 算子的**单一声明**：spec 算子 → refine CrudFilter 算子（provider 再落成 PostgREST 语法）。
 * 校验白名单（catalog 的 QUERY_OPERATORS）从这份映射的键派生——此前映射在 runtime、
 * 白名单在 catalog 各写一份字面量，注释都说「同一份映射」却是两处手抄，新增算子漏一处
 * 就是「校验放行、运行时不知道怎么翻译」（或反过来）。
 */
export const QUERY_OPERATOR_MAP: Record<QueryOperator, "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "in" | "contains" | "startswith" | "null"> = {
  eq: "eq",
  neq: "ne",
  gt: "gt",
  gte: "gte",
  lt: "lt",
  lte: "lte",
  in: "in",
  contains: "contains",
  startsWith: "startswith",
  isNull: "null",
};

/** 校验器用的算子全集（= 映射的键，永远与运行时翻译同源） */
export const QUERY_CONDITION_OPS: readonly string[] = Object.keys(QUERY_OPERATOR_MAP);

/** resource.list 的结构化过滤条件（filter 保留等值简写，where 表达算子） */
export interface QueryCondition {
  field: string;
  op: QueryOperator;
  /** 值表达式；in 期望求值为数组；isNull 不需要值 */
  value?: ValueExpr;
  /**
   * 关系过滤（join filter v1）：把条件作用在关联资源的字段上，
   * 服务端编译成 EXISTS 子查询。`field` 在这时是**目标资源**的字段。
   */
  relation?: string;
}

export type ActionSpec =
  /** 写状态（支持表达式求值） */
  | { kind: "state.set"; path: StatePath; value: ValueExpr }
  /** 合并对象到某路径（如翻页时只改部分字段） */
  | { kind: "state.merge"; path: StatePath; value: ValueExpr }
  /** 重置状态（不传 path 则回到 spec 声明的初始状态） */
  | { kind: "state.reset"; path?: StatePath }
  /** 数组状态动作（v2.12）：向 path 指向的数组 push 一个值（值为数组时展开追加） */
  | { kind: "state.push"; path: StatePath; value: ValueExpr }
  /** 替换（或 merge=true 时合并）数组指定下标的元素 */
  | { kind: "state.updateAt"; path: StatePath; index: ValueExpr; value: ValueExpr; merge?: boolean }
  /** 删除数组指定下标的元素 */
  | { kind: "state.removeAt"; path: StatePath; index: ValueExpr }
  /** 移动数组元素（from → to，按删除后再插入口径） */
  | { kind: "state.move"; path: StatePath; from: ValueExpr; to: ValueExpr }
  /** 取列表 → 写入状态（走 refine dataProvider，与通用页同一套缓存） */
  | {
      kind: "resource.list";
      dataSource?: string;
      resource: string;
      select?: string;
      /**
       * 聚合分组列（配合 select 的聚合列使用，如 select: "id(count)" + group: "status"）。
       * 只有本机项目库通道解释它（server-runtime.md §3.3）：出口把聚合列改名成 `列_函数`
       * （id_count），分组列保持原名。外部通道在转发前拒（AGGREGATE_UNSUPPORTED_UPSTREAM）。
       * 见 examples/pm 的总览图表。
       */
      group?: string;
      filter?: Record<string, ValueExpr>;
      /** 结构化过滤（算子白名单：eq/neq/gt/gte/lt/lte/in/contains/startsWith） */
      where?: QueryCondition[];
      /**
       * 平铺关系投影（P1）：FK 单值关系 left join 后把目标字段拍成主行的一列。
       * 只支持 FK；N:M 会复制主行，服务端拒绝。不能按平铺列过滤/排序。
       */
      join?: Array<{ relation: string; field: string; as?: string }>;
      /**
       * 服务端分组汇总（P1）：对同一资源跑一次 group-by 聚合，把结果按 `by` 键并回每行。
       * 继承主列表的 filter/where（因此覆盖当前筛选下的全部行，不受分页限制）。
       * 外部通道不支持服务端聚合：显式报错，不静默退化为空列。
       */
      rollup?: {
        /** 主行上的分组键列（如 project_id） */
        by: string;
        /** 聚合 select，如 "project_id,amount(sum)" */
        select: string;
        /** 汇总列名（如 amount_sum） */
        valueField: string;
        /** 分组列；缺省 = by */
        group?: string;
        /** 并回主行的字段名；缺省 = valueField */
        into?: string;
        /** 汇总查询单次取多少组（缺省 5000） */
        pageSize?: number;
      };
      /**
       * 展平/计算列（P1）：对每行按 `$row` 求值后并入行对象。
       * 例：`"department_name": { "$expr": "row.department.name", "env": { "row": { "$row": true } } }`
       * 用于把 embed 的嵌套关系展平成列，或做行级计算；不改变服务端取数。
       */
      derive?: Record<string, ValueExpr>;
      sort?: Array<{ field: string; order: "asc" | "desc"; relation?: string }>;
      pageSize?: number;
      currentPage?: number;
      into: StatePath;
      totalInto?: StatePath;
      /**
       * 键集分页：从这个状态取「接着哪个游标往后翻」。
       * 没写 / 求值为空 = 第一页（仍走 `range`，能跳页也能显示「共 N 条」）。
       */
      cursorFrom?: StatePath;
      /**
       * 键集分页：把服务端回的下一页游标写进这个状态。
       * 三种值不能糊在一起：游标串 = 还能翻；空串 = 到底了；`null` = 这条通道不发游标。
       */
      cursorInto?: StatePath;
      /** 写入"加载中"布尔值（供组件显示 spinner，声明式） */
      loadingInto?: StatePath;
      /**
       * 默认 false：任一 filter 求值为 null/undefined 时**跳过整次查询**，
       * 避免"还没选组织就把全表拉下来"（铁律 2 的读克制）。
       */
      allowUnsetFilters?: boolean;
      /**
       * 默认 false：本次读取允许吃 30 秒查询缓存（`fetchQuery` 默认 `staleTime`）。
       * 显式写 true 表示"这次必须读库"——运行时会以 `staleTime: 0` 发这次 fetch，
       * 缓存里有同 queryKey 的旧行也重新取。
       *
       * 为什么放在动作上而不是页面上：一次动作 = 一个页面块的一次读，
       * 刷新按钮只该强制刷真正变化的那几块，没变的块继续吃缓存（细粒度失效）。
       * 不用 `invalidateQueries`：那是按 "数据源 + 表" 前缀失效，会把别的页面里
       * 订阅同表的查询一起 refetch；`staleTime: 0` 只作用于这一次 fetch。
       */
      refresh?: boolean;
      /**
       * 防抖毫秒数（v2.12）：同一次动作短时间连续触发（如搜索输入逐字 change）时
       * 只执行最后一次；默认 0 = 不防抖。
       */
      debounceMs?: number;
    }
  /** 取单条 → 写入状态 */
  | {
      kind: "resource.get";
      dataSource?: string;
      resource: string;
      id: ValueExpr;
      into: StatePath;
      loadingInto?: StatePath;
    }
  | { kind: "navigate"; to: ValueExpr; external?: boolean }
  | { kind: "notify"; type: "success" | "info" | "warning" | "error"; message: ValueExpr; /** 指定收件人时走站内信（服务端），否则只 toast */ to?: ValueExpr; /** 站内信分类，配合通知偏好 */ notifyKind?: string }
  /** 条件分支：when 求值为真执行 then，否则执行 else（v2.3） */
  | { kind: "if"; when: ValueExpr; then: ActionSpec[]; else?: ActionSpec[] }
  /**
   * 受控写动作（v2.3，铁律 2 修订）：values 求值为一个记录对象。
   * 运行时写门禁只放行显式可写的数据源（当前仅 mock 内存源）；
   * 真实数据源在发起任何请求前快速失败。见 docs/requirements/page-editor-v2.md §14.4。
   */
  | { kind: "resource.create"; dataSource?: string; resource: string; values: ValueExpr; into?: StatePath }
  | {
      kind: "resource.update";
      dataSource?: string;
      resource: string;
      id: ValueExpr;
      values: ValueExpr;
      into?: StatePath;
      /**
       * 页面级乐观锁（v2.11 ⑤）：指向**行自带的 version**（如 `{ "$state": "editing.version" }`），
       * 不是用户输入——表单里没有这一格，也不该有。
       * 仅当该资源的模型声明了 optimisticLock 时被读取并作为 expectedVersion 上行；
       * 未显式给时，运行时会退而取 `values.version`（整行展开进 values 的写法），两者都拿不到
       * 则由服务端写网关显式拒绝（422 VERSION_REQUIRED），不静默退回盲写。
       */
      expectedVersion?: ValueExpr;
    }
  | {
      /** 通用指派：把行里的一个字段设为某人/某值（语义化 update，不开放任意字段批量写） */
      kind: "resource.assign";
      dataSource?: string;
      resource: string;
      id: ValueExpr;
      field: string;
      value: ValueExpr;
      into?: StatePath;
    }
  | { kind: "resource.delete"; dataSource?: string; resource: string; id: ValueExpr }
  /**
   * 调用业务命令（business-logic.md §3.4，v2 业务逻辑层）。
   *
   * 命令是写用例的唯一入口（插槽管道：事务/审计/幂等由骨架统一提供），
   * 取代「页面里用 sequence 拼多个 resource 写动作」的反模式。
   * 运行时经注入的 runCommand 执行；**未接入执行器时零副作用快速失败**
   * （不触发任何网络请求）。结果整体写入 into（{ ok, data?, error? } 形状）。
   */
  | { kind: "command.invoke"; command: string; input?: ValueExpr; into?: StatePath; loadingInto?: StatePath }
  /** 声明式发起审批（approval G5）：引擎端点 POST /api/approvals/:id/submit；不落业务行，落账仍走 onApprove 回调命令 */
  | { kind: "approval.submit"; definition: string; resourceId: ValueExpr; payload?: ValueExpr; into?: StatePath; loadingInto?: StatePath }
  /**
   * 个人视图/界面偏好（P1 保存视图 v1）：按页面 + key 存在浏览器 localStorage，
   * 不可用时降级进程内 Map。不写数据源；跨设备同步是下一期。
   */
  | { kind: "pref.load"; key: string; into: StatePath; default?: ValueExpr }
  | { kind: "pref.save"; key: string; value: ValueExpr }
  /**
   * 写后刷新语义（P2）：让同数据源同资源的 list/one 查询失效。
   * 写动作成功时 runtime 也会自动做一次（同资源）；这个动作用于命令/外部写后显式刷新。
   */
  | { kind: "resource.invalidate"; resource: string; dataSource?: string }
  /** 导出当前行集为 CSV（浏览器下载；传 into 则写字符串，供测试/预览） */
  | {
      kind: "resource.share";
      dataSource?: string;
      resource: string;
      id: ValueExpr;
      expiresAt?: ValueExpr;
      into?: StatePath;
    }
  | { kind: "resource.export"; rows: ValueExpr; filename?: ValueExpr; columns?: string[]; columnMap?: Record<string, string>; fetchAll?: boolean; resource?: string; dataSource?: string; filter?: Record<string, ValueExpr>; select?: string; pageSize?: number; maxRows?: number; into?: StatePath }
  /**
   * 下钻：把 PageSpec.drills 声明的上下文推进一层 / 回退一层 / 跳到某个祖先深度。
   * 路径由运行时统一维护，过滤和分组维度由路径派生；不要在 state.set 里手写 /__drills/**。
   */
  | { kind: "drill.enter"; context: string; value: ValueExpr }
  | { kind: "drill.back"; context: string }
  | { kind: "drill.to"; context: string; depth: ValueExpr }
  /** 顺序执行（事件里通常直接给数组，这里用于嵌套组合） */
  | { kind: "sequence"; actions: ActionSpec[] };

export interface ElementSpec {
  /** 物料名（必须已在 catalog 注册） */
  type: string;
  /** 默认插槽的子元素 id（扁平引用） */
  children?: string[];
  /** 具名插槽：插槽名 -> 元素 id 列表 */
  slots?: Record<string, string[]>;
  /** 物料属性；值可以是字面量或 ValueExpr */
  props?: Record<string, unknown>;
  /** 首次挂载执行一次（初始取数） */
  mount?: ActionSpec[];
  /** 状态变化时执行（声明式联动） */
  watch?: Record<StatePath, ActionSpec | ActionSpec[]>;
  /** 组件抛出的事件名 -> 动作列表 */
  events?: Record<string, ActionSpec | ActionSpec[]>;
  /** 条件可见：全部为真才渲染 */
  visible?: ValueExpr[];
  /** 条件可见（单条件语法糖） */
  when?: ValueExpr;
  /** 备注：给人和 AI 看的设计意图（不参与渲染） */
  note?: string;
}

export interface PageSpecV2 {
  version: 2;
  /** 稳定 id，用于路由 `#/pages/<id>` 与状态隔离 */
  id: string;
  title: string;
  /** 归属应用（默认当前应用；多应用承载时用于隔离） */
  app?: string;
  /** 菜单分组 */
  group?: string;
  description?: string;
  /** 初始状态（JSON-Pointer -> 值） */
  state?: Record<StatePath, unknown>;
  /**
   * 声明式派生状态（v2.12）：路径 → 表达式；每次状态变化后按表达式求值写入，
   * 供组件用 `$state` 读（如列表过滤/分组后的结果，替代重复取数）。
   */
  derived?: Record<StatePath, ValueExpr>;
  /** 页面文案词典（P2 i18n v1）：`{ "$t": "key", "default": "..." }` 的解析源 */
  labels?: Record<string, string>;
  /** 根元素 id */
  root: string;
  elements: Record<string, ElementSpec>;
  /**
   * 命名信号（可选）：组件间通信的**语义化别名**。
   *
   * 为什么要这一层：直接用 `$state` 时，用户得"先在 A 的 action 里写到 /selectedOrg，
   * 再让 B 的 filter 监听 /selectedOrg" —— 两个地方、两次思考。
   * signal 把这件事变成"给这个值起个名字"，A 广播、B 引用，编辑器可以一次连线完成。
   *
   * 运行时**不改数据模型**：signal 编译成 `/__signals/<name>` 的状态路径，
   * 因此 v1 的页面完全不受影响，spec 的 diff 也干净。
   */
  signals?: Record<string, SignalSpec>;
  /**
   * 命名的下钻上下文（可选）：绑定一个指标层级，由运行时维护路径并派生当前维度/过滤/标题片段。
   * Chart 的 `drill: "<context>"` 与 DrillNav 的 `context` 引用它；路径可选同步到 URL。
   */
  drills?: Record<string, DrillSpec>;
}

/** 页面里一个下钻上下文的声明（层级本身在 MetricSpec.hierarchies 里，单源不复制） */
export interface DrillSpec {
  /** 引用 metrics.json 里的指标 id */
  metric: string;
  /** 引用该指标的 hierarchy 名 */
  hierarchy: string;
  /** 根节点的展示名（缺省“全部”），用于标题/面包屑 */
  rootLabel?: string;
  /** 固定继承的过滤条件（值可为表达式）；祖先路径上的过滤由 runtime 追加/覆盖 */
  filter?: Record<string, ValueExpr>;
  /** 是否把路径同步到 URL，缺省 true */
  url?: boolean;
}

/** 一个命名信号的声明 */
export interface SignalSpec {
  /** 人类可读说明（编辑器里显示） */
  description?: string;
  /** 初始值 */
  initial?: unknown;
  /** 由哪个元素的哪个字段广播（仅用于编辑器的"连线视图"与校验，运行时可用可不用） */
  from?: { elementId: string; field?: string };
}

export function isPageSpecV2(value: unknown): value is PageSpecV2 {
  if (!value || typeof value !== "object") return false;
  const spec = value as Partial<PageSpecV2>;
  return spec.version === 2 && typeof spec.id === "string" && typeof spec.root === "string" && Boolean(spec.elements);
}

export function toActionList(value: ActionSpec | ActionSpec[] | undefined): ActionSpec[] {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}
