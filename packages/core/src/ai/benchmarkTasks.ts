/**
 * 基准任务集 v0（ai-harness.md §7.6）：**骨架 + 结构期望**，不是完整任务集。
 *
 * 为什么住在 core 而不是 scripts/fixtures：`modu eval`（server 载体）要用它，
 * 而 npm/二进制不携带 scripts/ 下的 .ts。
 *
 * 诚实边界：这 8 条只覆盖「列表页 + 表单 + 详情 + 看板」四种最常见的页面形态，
 * 期望只到「物料出现 + 根类型 + 轮数上限」。真正的任务集要从案例需求台账抽 12–16 条，
 * 并把案例的 spec 作为参考实现——那时才谈得上「弱模型门槛表」。
 */
import type { BenchmarkTask } from "./benchmark.ts";

export const BENCHMARK_TASKS: BenchmarkTask[] = [
  {
    id: "orders-list",
    prompt: "做一个订单列表页：可搜索、分页，点行看详情。",
    expect: { materials: ["DataTable"], maxRounds: 6 },
  },
  {
    id: "customer-form",
    prompt: "做一个客户新建表单：姓名、电话、所属行业必填，提交走命令。",
    expect: { materials: ["DataForm"], maxRounds: 6 },
  },
  {
    id: "asset-detail",
    prompt: "做一个资产详情页：上面是基本信息，下面是变更记录。",
    expect: { rootType: "Stack", maxRounds: 6 },
  },
  {
    id: "leave-kanban",
    prompt: "做一个请假看板：按状态分列，卡片上显示申请人和天数。",
    expect: { materials: ["Kanban"], maxRounds: 8 },
  },
  {
    id: "asset-timeline",
    prompt: "做一个资产变更记录页：按时间倒序，显示操作人、动作和时间。",
    expect: { materials: ["Timeline"], maxRounds: 6 },
  },
  {
    id: "dashboard-stats",
    prompt: "做一个经营看板：顶部四个指标卡，下面是折线图。",
    expect: { materials: ["Stat", "Chart"], maxRounds: 8 },
  },
  {
    id: "org-tree",
    prompt: "做一个组织架构树：可逐级展开，点节点看该部门的人。",
    expect: { materials: ["Tree"], maxRounds: 8 },
  },
  {
    id: "leave-calendar",
    prompt: "做一个请假日历：按月显示，点某天看当天的申请。",
    expect: { materials: ["Calendar"], maxRounds: 8 },
  },
];
