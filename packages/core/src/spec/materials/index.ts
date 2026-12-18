/**
 * 内核物料注册入口：import 即注册（side-effect）。
 *
 * 注意：**业务/feature 提供的物料不在这里**（如 refine-backed 的 ResourceList）。
 * 那类物料由 feature 自己调用 `defineMaterial` 注册（见 src/pages/materials/refineMaterials.tsx），
 * 以保证内核不依赖业务页面（边界规则 R5）。
 */
import "./layout.tsx";
import "./data.tsx";
// v2：自带数据源的组件（DataSelect / DataList）—— 内部用 refine hooks 取数
import "./dataSource.tsx";
// v2.4：图表（echarts 动态 import，不进主 bundle）与流程展示物料
import "./chart.tsx";
import "./drillNav.tsx";
import "./flow.tsx";
import "./action.tsx";
import "./business.tsx";
// v2.7：反馈 / 浮层 / 状态 / 空态 / 导航片段（Popconfirm / Dropdown / Popover / Badge / Progress / …）
import "./feedback.tsx";
// v2.8：导航与布局 / 数据流与录入（全量补齐第二批）
import "./nav.tsx";
import "./kit.tsx";
// M4/L19：嵌入外部系统（iframe + 受控宿主桥，workflow-binding.md §10.1）
import "./embed.tsx";
import "./flowDesigner.tsx";
// M7：看板 / 甘特（零新依赖：antd + 原生拖拽 / CSS Grid；只抛事件不写库）
import "./board.tsx";
// 燃尽图（2026-11-17）：按完成日期重算每日剩余；SVG 自绘，只读渲染
import "./burndown.tsx";

export { listMaterials, materialsByCategory } from "../catalog.ts";
