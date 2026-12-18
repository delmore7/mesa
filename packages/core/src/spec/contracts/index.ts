/**
 * 内核契约的 Node 可加载入口。
 *
 * 只 import 纯 `.ts`（zod + defineContract），**不碰任何 JSX/antd** ——
 * 因此 `scripts/modu.mjs`（CLI）、CI、未来的 MCP server 都能在 Node 里拿到完整契约做校验，
 * 无需启动浏览器。
 *
 * 注意：**feature 提供的物料不在这里**（如 refine 白名单物料）。CLI 遇到未知物料时
 * 会用 `--ignore-unknown-materials` 降级为提示，或在浏览器侧用完整 catalog 校验。
 */
import "./layout.ts";
import "./data.ts";
import "./chart.ts";
import "./drillNav.ts";
import "./board.ts";
import "./action.ts";
import "./business.ts";
// v2.7：反馈 / 浮层 / 状态 / 空态 / 导航片段（Popconfirm / Dropdown / Badge / Progress / …）
import "./feedback.ts";
// v2.8：导航与布局 / 数据流与录入（全量补齐第二批）
import "./nav.ts";
import "./kit.ts";
// M4/L19：嵌入外部系统（workflow-binding.md §10.1）
import "./embed.ts";
// 原生流程设计器（kind 插件 designer 面的 PageSpec 编排入口）
import "./flowDesigner.ts";

export { listMaterials, materialsByCategory, getMaterial } from "../catalog.ts";
