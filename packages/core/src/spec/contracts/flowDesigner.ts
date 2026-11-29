/**
 * FlowDesigner 物料契约（PageSpec v2 扩展词汇）：把原生流程设计器（画布 + 边插入 + 检查器）
 * 作为可编排元素嵌进页面。
 *
 * 设计边界（见 docs/requirements/workflow-native.md §6 与 page-editor-v2：
 * "spec 不注入任意运行时代码"）：
 *  - 设计器本体是独立页面（`/api/.../workflow/designers/process?app=...&def=...`），
 *    通过 iframe 承载；spec 只声明引用与安全边界，不改变设计器内部实现；
 *  - 与 Embed 共用同一套受控宿主桥（`micro/embedHost.ts`）：allowDomains 逐字 origin 白名单，
 *    auth=modu-session 时经 postMessage 投递会话凭据（不落 URL）；
 *  - 页面要完成"保存后刷新列表"这类联动，用 spec 的 events 接 `resource.invalidate` 等动作；
 *    设计器内部的保存 API 仍走自己的工作流 API（权限与宿主一致）。
 */
import { z } from "zod";

import { normalizeEmbedDomain } from "../../micro/embedHost.ts";
import { defineContract } from "../catalog.ts";

export const flowDesignerContract = defineContract({
  name: "FlowDesigner",
  title: "流程设计器",
  category: "business",
  description:
    "嵌入原生流程设计器（画布/边插入/节点配置/发布）。src 指向设计器页面（可带 app/def/readonly 查询参数）；allowDomains 是 postMessage 白名单（逐字 origin，拒绝 *）；auth=modu-session 时 ready 后经 postMessage 投递会话凭据。",
  events: [
    { name: "ready", description: "设计器页面握手完成（桥内消费，一般不编排）", payload: "{}" },
    { name: "saved", description: "设计器保存定义成功（可用于刷新页面数据）", payload: "{ key, version }" },
    { name: "error", description: "iframe 加载失败", payload: "{}" },
  ],
  props: z.object({
    /** 设计器页面地址（含 app/def/readonly 查询参数；不接变量插值） */
    src: z.string().min(1),
    title: z.string().default("流程设计器"),
    /** 初始高度（px）；子页面可经 oct-modu-embed:height 上报覆盖 */
    height: z.number().int().min(360).max(2000).default(640),
    /** postMessage 白名单（逐字 origin）；契约层拒绝通配/带路径/非 http(s) */
    allowDomains: z
      .array(z.string())
      .min(1)
      .refine((domains) => domains.every((domain) => normalizeEmbedDomain(domain) !== null), {
        message: "allowDomains 必须是 http(s) origin（如 https://wf.example.com）；拒绝 *、路径、查询与非 http(s)",
      }),
    /** none = 只渲染不投凭据；modu-session = ready 后投一次会话 token（targetOrigin=逐字 origin） */
    auth: z.enum(["none", "modu-session"]).default("none"),
  }),
});
