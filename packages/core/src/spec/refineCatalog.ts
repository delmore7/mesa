/**
 * refine core 能力目录：本平台**实际可用**的 hooks 清单。
 *
 * 为什么要单独一份（而不是让编辑器直接 import refine）：
 * ① 编辑器要给人看"我能用哪些能力"，需要一个可枚举的列表（下拉、提示、AI 提示词都要）；
 * ② 这份清单是**裁剪过的** —— 只列与本平台模型相容的，
 *    比如不引入 `@refinedev/antd` 的 List/Show/Edit 范式（那会与本平台"页面即 spec"冲突）；
 * ③ 契约测试能断言"清单里的 hook 真的存在于 refine core"，避免文档漂移。
 *
 * 与 spec 的关系：数据组件（DataSelect/DataList/...）在**实现**里消费这些 hook，
 * 但 spec 里只写 `data: { resource, filter, ... }` —— 用户不需要知道 hook 名。
 */

export type RefineCapabilityKind = "data" | "support";

export interface RefineCapability {
  /** hook 名，如 useList */
  hook: string;
  kind: RefineCapabilityKind;
  /** 一句话用途 */
  summary: string;
  /** 本平台哪个组件/能力在用它（空=暂未使用） */
  usedBy?: string;
  /** 关键参数（给人看的，不必穷举） */
  keyProps?: string[];
  /** 是否涉及写操作（铁律 2：写通道未开，标出来避免误用） */
  writes?: boolean;
}

/**
 * 数据 hooks（组件的数据面）。
 *
 * 顺序 = 推荐优先级：列表 → 单条 → 下拉 → 无限滚动 → 写。
 */
export const REFINE_DATA_CAPABILITIES: RefineCapability[] = [
  {
    hook: "useList",
    kind: "data",
    summary: "列表查询（分页 / 筛选 / 排序），组件自取数的默认选择",
    usedBy: "DataList、DataTable",
    keyProps: ["resource", "pagination", "filters", "sorters", "meta"],
  },
  {
    hook: "useTable",
    kind: "data",
    summary: "带分页器/筛选器状态的列表（本平台只借数据部分，UI 自己拼）",
    usedBy: "DataTable（分页场景）",
    keyProps: ["resource", "pagination", "filters"],
  },
  {
    hook: "useOne",
    kind: "data",
    summary: "按 id 取单条记录（详情/表单回显）",
    usedBy: "DataDetail",
    keyProps: ["resource", "id"],
  },
  {
    hook: "useMany",
    kind: "data",
    summary: "按 id 批量取（把外键 id 渲染成名称，如 user_id → 姓名）",
    keyProps: ["resource", "ids"],
  },
  {
    hook: "useSelect",
    kind: "data",
    summary: "下拉选项：内置搜索与分页，最常用于「筛选条件」的选择器",
    usedBy: "DataSelect",
    keyProps: ["resource", "optionLabel", "optionValue", "filters", "defaultValue"],
  },
  {
    hook: "useInfiniteList",
    kind: "data",
    summary: "无限滚动列表（长列表，避免一次拉太多）",
    keyProps: ["resource", "pagination"],
  },
  {
    hook: "useCustom",
    kind: "data",
    summary: "自定义请求（非标准 CRUD 接口，如统计聚合）",
    usedBy: "DataStat（聚合统计）",
    keyProps: ["url", "method", "config"],
  },
  {
    hook: "useCreate",
    kind: "data",
    summary: "新建记录",
    keyProps: ["resource", "values"],
    writes: true,
  },
  {
    hook: "useUpdate",
    kind: "data",
    summary: "更新记录",
    keyProps: ["resource", "id", "values"],
    writes: true,
  },
  {
    hook: "useDelete",
    kind: "data",
    summary: "删除记录",
    keyProps: ["resource", "id"],
    writes: true,
  },
  {
    hook: "useForm",
    kind: "data",
    summary: "表单状态 + 提交",
    keyProps: ["resource", "action"],
    writes: true,
  },
];

/** 支撑能力：不直接取数，但组件/运行时要用 */
export const REFINE_SUPPORT_CAPABILITIES: RefineCapability[] = [
  {
    hook: "useDataProvider",
    kind: "support",
    summary: "取某个数据源的 provider（多数据源路由）",
    usedBy: "spec 运行时",
    keyProps: ["dataProviderName"],
  },
  {
    hook: "useApiUrl",
    kind: "support",
    summary: "取 API 根地址（诊断展示用）",
    keyProps: ["dataProviderName"],
  },
  {
    hook: "useResourceParams",
    kind: "support",
    summary: "读资源 + 路由参数（组件知道自己操作的是哪张表、哪条记录）",
    keyProps: ["resource", "id"],
  },
  {
    hook: "useResourceSubscription",
    kind: "support",
    summary: "订阅资源变更（实时刷新，可选）",
    keyProps: ["resource", "params"],
  },
  {
    hook: "keys",
    kind: "support",
    summary: "构造查询缓存键（与 useList 形状一致，避免缓存分裂）",
    usedBy: "spec 运行时",
  },
  {
    hook: "useNotification",
    kind: "support",
    summary: "统一通知出口",
  },
  {
    hook: "useNavigation",
    kind: "support",
    summary: "统一跳转出口",
  },
];

export const REFINE_CAPABILITIES: RefineCapability[] = [
  ...REFINE_DATA_CAPABILITIES,
  ...REFINE_SUPPORT_CAPABILITIES,
];

/** 只读能力（不涉及写）—— 数据组件只能用这些 */
export function readOnlyCapabilities(): RefineCapability[] {
  return REFINE_CAPABILITIES.filter((item) => !item.writes);
}

/** 供编辑器下拉：把 hook 清单转成选项 */
export function capabilityOptions(): Array<{ label: string; value: string; description: string }> {
  return REFINE_CAPABILITIES.map((item) => ({
    label: `${item.hook} · ${item.summary}`,
    value: item.hook,
    description: item.summary,
  }));
}

/**
 * 明确不引入的 refine 能力（写进代码注释，防止后来者"顺手"加进来）。
 *
 * - `@refinedev/antd` 的 `<List>/<Show>/<Edit>/<Create>` 页面范式：
 *   它假设"一个路由 = 一个 CRUD 页"，而本平台的页面是 spec 拼出来的，
 *   引入后会形成两套页面模型。
 * - `useTable` 的分页器 UI：自己用 antd Table 拼，避免两套分页状态互相打架。
 */
export const EXCLUDED_REFINE = [
  "@refinedev/antd（UI 套件）",
  "useTable 的分页器 UI",
  "refine 的路由/菜单体系",
] as const;
