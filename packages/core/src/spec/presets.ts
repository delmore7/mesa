/**
 * 内置页面 spec（预设）。
 *
 * 这些不是"写死的页面"，而是**可读、可改、可 diff 的编排数据**：
 * 在「页面编排」里可以直接编辑，在手册页里可以改着玩。
 */
import type { PageSpecV2 } from "./types.ts";

/** 组织架构工作台：树 → 详情 → 成员表，全靠 watch/action 声明式联动 */
export const ORG_WORKBENCH: PageSpecV2 = {
  version: 2,
  id: "org-workbench",
  title: "组织架构工作台",
  /** 归属应用：vehicle/water 应用里不会出现它（多应用页面隔离） */
  app: "org",
  group: "业务页面",
  description:
    "一个 spec 组合三名物料：组织结构树（业务物料）+ 详情字段 + 成员表；选中组织后通过 watch 自动联动加载详情与成员。",
  state: {
    "/orgs": [],
    "/orgsLoading": true,
    "/selected": null,
    "/selectedRecord": null,
    "/chain": [],
    "/chainText": "",
    "/members": [],
    "/membersLoading": false,
  },
  root: "root",
  elements: {
    root: {
      type: "Stack",
      props: { direction: "vertical", gap: 12, fullWidth: true },
      children: ["loadOrgs", "header", "body"],
    },
    // 初始取数：只有 action，没有 UI
    loadOrgs: {
      type: "Text",
      note: "只挂 mount 动作，不渲染内容",
      props: { text: "" },
      mount: [
        {
          kind: "resource.list",
          resource: "ia_csc.region_org",
          select: "org_id,parent_id,org_name,org_type,alias_name,ancestors,outfall_count,status",
          sort: [{ field: "org_id", order: "asc" }],
          pageSize: 500,
          into: "/orgs",
          totalInto: "/orgTotal",
          loadingInto: "/orgsLoading",
        },
      ],
      when: false,
    },
    header: {
      type: "Row",
      props: { gutter: 16 },
      children: ["statTotal", "statAreas", "statCompanies", "statProjects"],
    },
    statTotal: {
      type: "Col",
      props: { span: 6 },
      children: ["statTotalCard"],
    },
    statTotalCard: {
      type: "Card",
      children: ["statTotalStat"],
    },
    statTotalStat: {
      type: "Stat",
      props: { title: "组织总数", value: { $computed: "count", args: { value: { $state: "/orgs" } } } },
    },
    statAreas: {
      type: "Col",
      props: { span: 6 },
      children: ["statAreasCard"],
    },
    statAreasCard: { type: "Card", children: ["statAreasStat"] },
    statAreasStat: {
      type: "Stat",
      props: {
        title: "中心区域",
        value: { $computed: "countWhere", args: { rows: { $state: "/orgs" }, field: "org_type", value: "中心区域" } },
      },
    },
    statCompanies: {
      type: "Col",
      props: { span: 6 },
      children: ["statCompaniesCard"],
    },
    statCompaniesCard: { type: "Card", children: ["statCompaniesStat"] },
    statCompaniesStat: {
      type: "Stat",
      props: {
        title: "项目公司",
        value: { $computed: "countWhere", args: { rows: { $state: "/orgs" }, field: "org_type", value: "项目公司" } },
      },
    },
    statProjects: {
      type: "Col",
      props: { span: 6 },
      children: ["statProjectsCard"],
    },
    statProjectsCard: { type: "Card", children: ["statProjectsStat"] },
    statProjectsStat: {
      type: "Stat",
      props: {
        title: "项目",
        value: { $computed: "countWhere", args: { rows: { $state: "/orgs" }, field: "org_type", value: "项目" } },
      },
    },

    body: {
      type: "Row",
      props: { gutter: 16 },
      children: ["left", "right"],
    },
    left: {
      type: "Col",
      props: { span: 9, lg: 8 },
      children: ["treeCard"],
    },
    treeCard: {
      type: "Card",
      props: { title: "组织树" },
      children: ["orgTree"],
    },
    orgTree: {
      type: "OrgTree",
      props: {
        rows: { $state: "/orgs" },
        loading: { $state: "/orgsLoading" },
        selectedId: { $state: "/selected" },
        typeField: "org_type",
        aliasField: "alias_name",
        defaultExpandDepth: 2,
        height: 620,
      },
      events: {
        select: [
          { kind: "state.set", path: "/selected", value: { $event: "org" } },
          { kind: "state.set", path: "/selectedRecord", value: { $event: "record" } },
          { kind: "state.set", path: "/chain", value: { $event: "chain" } },
          {
            kind: "state.set",
            path: "/chainText",
            value: {
              $computed: "pluckJoin",
              args: { rows: { $event: "chain" }, field: "org_name", separator: " / " },
            },
          },
          { kind: "state.set", path: "/children", value: { $event: "children" } },
        ],
      },
    },

    right: {
      type: "Col",
      props: { span: 15, lg: 16 },
      children: ["detailCard", "membersCard"],
    },
    detailCard: {
      type: "Card",
      props: { title: "组织详情" },
      children: ["breadcrumb", "detail"],
    },
    breadcrumb: {
      type: "Text",
      props: { type: "secondary", text: { $template: "层级路径：${/chainText}" }, ellipsis: true },
      when: { $state: "/selected" },
    },
    detail: {
      type: "Descriptions",
      props: {
        record: { $state: "/selectedRecord" },
        resource: "ia_csc.region_org",
        column: 2,
      },
      when: { $state: "/selected" },
    },
    membersCard: {
      type: "Card",
      props: { title: "关联用户（watch 联动）" },
      children: ["membersTable"],
      watch: {
        "/selected": {
          kind: "resource.list",
          resource: "ia_csc.region_user",
          select: "org_id,user_id,role_key",
          filter: { org_id: { $state: "/selected" } },
          pageSize: 200,
          into: "/members",
          loadingInto: "/membersLoading",
        },
      },
    },
    membersTable: {
      type: "DataTable",
      props: {
        rows: { $state: "/members" },
        resource: "ia_csc.region_user",
        columns: ["org_id", "user_id", "role_key"],
        loading: { $state: "/membersLoading" },
        emptyText: "选中组织后自动加载成员",
      },
    },
  },
};

/** 手册用：最小可玩 spec（计数器：事件 → 状态 → 联动） */
export const HANDBOOK_COUNTER: PageSpecV2 = {
  version: 2,
  id: "handbook-counter",
  title: "手册示例 · 计数器与联动",
  group: "手册示例",
  description: "演示 state.set / $computed / watch 三件事：点按钮改状态，状态变化触发 watch。",
  state: { "/count": 0, "/watched": "", "/log": [] },
  root: "root",
  elements: {
    root: {
      type: "Stack",
      props: { direction: "vertical", gap: 12 },
      children: ["card"],
    },
    card: {
      type: "Card",
      props: { title: "计数器" },
      children: ["stat", "buttons", "log"],
    },
    stat: {
      type: "Stat",
      props: { title: "当前计数", value: { $state: "/count" }, suffix: "次" },
    },
    buttons: {
      type: "Stack",
      props: { direction: "horizontal", gap: 8 },
      children: ["inc", "dec", "reset"],
    },
    inc: {
      type: "Button",
      props: { label: "+1", type: "primary" },
      events: {
        press: [
          {
            kind: "state.set",
            path: "/count",
            value: {
              $computed: "add",
              args: { a: { $state: "/count" }, b: 1 },
            },
          },
        ],
      },
    },
    dec: {
      type: "Button",
      props: { label: "-1" },
      events: {
        press: [
          {
            kind: "state.set",
            path: "/count",
            value: { $computed: "add", args: { a: { $state: "/count" }, b: -1 } },
          },
        ],
      },
    },
    reset: {
      type: "Button",
      props: { label: "重置" },
      events: { press: [{ kind: "state.reset" }] },
    },
    log: {
      type: "Text",
      props: { type: "secondary", text: { $template: "计数被 watch 记录到 /watched：${/watched}" } },
      watch: {
        "/count": [
          {
            kind: "state.set",
            path: "/watched",
            value: { $template: "count=${/count}" },
          },
        ],
      },
    },
  },
};

/**
 * 手册用：多数据源示例（引用内置 mock 数据源 `demo`）。
 * 需先在「数据源」页一键添加示例 Mock；离线也能跑，适合演示与自动化验证。
 */
export const MOCK_ORDERS: PageSpecV2 = {
  version: 2,
  id: "mock-orders",
  title: "示例 · Mock 订单（多数据源）",
  group: "手册示例",
  description:
    "演示多数据源：action 里 dataSource=demo，资源 id 写作 demo:demo.orders。需先在「数据源」页添加示例 Mock。",
  state: { "/orders": [], "/loading": true, "/total": 0 },
  root: "root",
  elements: {
    root: {
      type: "Stack",
      props: { direction: "vertical", gap: 12, fullWidth: true },
      children: ["load", "stats", "tableCard"],
    },
    load: {
      type: "Text",
      note: "只挂 mount 动作",
      props: { text: "" },
      when: false,
      mount: [
        {
          kind: "resource.list",
          dataSource: "demo",
          resource: "demo:demo.orders",
          sort: [{ field: "id", order: "asc" }],
          pageSize: 50,
          into: "/orders",
          totalInto: "/total",
          loadingInto: "/loading",
        },
      ],
    },
    stats: { type: "Row", props: { gutter: 16 }, children: ["c1", "c2", "c3"] },
    c1: { type: "Col", props: { span: 8 }, children: ["card1"] },
    card1: { type: "Card", children: ["stat1"] },
    stat1: {
      type: "Stat",
      props: { title: "订单数", value: { $computed: "count", args: { value: { $state: "/orders" } } } },
    },
    c2: { type: "Col", props: { span: 8 }, children: ["card2"] },
    card2: { type: "Card", children: ["stat2"] },
    stat2: {
      type: "Stat",
      props: {
        title: "已支付",
        value: {
          $computed: "countWhere",
          args: { rows: { $state: "/orders" }, field: "status", value: "已支付" },
        },
      },
    },
    c3: { type: "Col", props: { span: 8 }, children: ["card3"] },
    card3: { type: "Card", children: ["stat3"] },
    stat3: {
      type: "Stat",
      props: { title: "命中总数（count）", value: { $state: "/total" } },
    },
    tableCard: {
      type: "Card",
      props: { title: "订单列表（来自 mock 数据源，不联网）" },
      children: ["table"],
    },
    table: {
      type: "DataTable",
      props: {
        rows: { $state: "/orders" },
        resource: "demo:demo.orders",
        loading: { $state: "/loading" },
      },
    },
  },
};

/**
 * 手册用：v2.4 企业级物料看板（materials.md §1）。
 * 演示 Chart（v2 自取数）、DataTable columnStyle 列渲染词汇、rowActions 行操作。
 * 需先在「数据源」页添加示例 Mock；离线可跑。
 */
export const MOCK_DASHBOARD: PageSpecV2 = {
  version: 2,
  id: "mock-dashboard",
  title: "示例 · 监控看板（Chart + 列渲染 + 行操作）",
  group: "手册示例",
  description:
    "演示 v2.4 企业级物料：Chart 柱状图（v2 自取数，不写取数动作）、DataTable 的 columnStyle 列渲染（number/tag/datetime）与 rowActions 行操作（rowAction 事件 + 动作树）。",
  state: { "/orders": [], "/loading": true, "/lastRow": null },
  root: "root",
  elements: {
    root: {
      type: "Stack",
      props: { direction: "vertical", gap: 12, fullWidth: true },
      children: ["load", "statsRow", "chartCard", "tableCard"],
    },
    load: {
      type: "Text",
      note: "只挂 mount 动作",
      props: { text: "" },
      when: false,
      mount: [
        {
          kind: "resource.list",
          dataSource: "demo",
          resource: "demo:demo.orders",
          sort: [{ field: "id", order: "asc" }],
          pageSize: 50,
          into: "/orders",
          loadingInto: "/loading",
        },
      ],
    },
    statsRow: { type: "Row", props: { gutter: 16 }, children: ["c1", "c2"] },
    c1: { type: "Col", props: { span: 12 }, children: ["statCard1"] },
    statCard1: { type: "Card", children: ["stat1"] },
    stat1: {
      type: "Stat",
      props: { title: "订单总数", value: { $computed: "count", args: { value: { $state: "/orders" } } } },
    },
    c2: { type: "Col", props: { span: 12 }, children: ["statCard2"] },
    statCard2: { type: "Card", children: ["stat2"] },
    stat2: {
      type: "Stat",
      props: {
        title: "已支付订单",
        value: {
          $computed: "countWhere",
          args: { rows: { $state: "/orders" }, field: "status", value: "已支付" },
        },
        suffix: "单",
      },
    },
    chartCard: {
      type: "Card",
      props: { title: "订单金额（Chart · v2 自取数）" },
      children: ["chart"],
    },
    chart: {
      type: "Chart",
      props: {
        type: "bar",
        data: { dataSource: "demo", resource: "demo:demo.orders", xField: "order_no", yFields: ["amount"], pageSize: 50 },
        xField: "order_no",
        yFields: ["amount"],
        height: 300,
      },
    },
    tableCard: {
      type: "Card",
      props: { title: "订单列表（columnStyle 列渲染 + rowActions 行操作）" },
      children: ["table"],
    },
    table: {
      type: "DataTable",
      props: {
        rows: { $state: "/orders" },
        resource: "demo:demo.orders",
        loading: { $state: "/loading" },
        columnStyle: {
          amount: { title: "金额", render: "number", precision: 2, unit: "元", align: "right" },
          status: { title: "状态", render: "tag" },
          created_at: { title: "下单时间", render: "datetime", width: 150 },
        },
        rowActions: [{ key: "pay", label: "标记支付" }],
      },
      events: {
        rowAction: [
          { kind: "state.set", path: "/lastRow", value: { $event: "row" } },
          { kind: "notify", type: "success", message: { $template: "已标记支付：${/lastRow/order_no}" } },
        ],
      },
    },
  },
};

export const PRESETS: PageSpecV2[] = [ORG_WORKBENCH, HANDBOOK_COUNTER, MOCK_ORDERS, MOCK_DASHBOARD];
