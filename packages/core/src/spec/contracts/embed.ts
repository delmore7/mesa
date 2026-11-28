/**
 * Embed 物料契约（M4/L19，workflow-binding.md §10.1）：把外部系统（工作流待办工作台、
 * BI 报表页）嵌进 modu 页面——铁律 8「外部系统只集成、不重造」的界面集成通道。
 *
 * 安全模型（§8 验收 5 的物料侧形态）：
 *  - `allowDomains` 是**逐字 origin 白名单**（契约层就拒 `*`/带路径/非 http(s)）——
 *    postMessage 收发只对名单内来源生效，targetOrigin 永远是具体 origin；
 *  - `auth: "modu-session"` 时宿主在子应用 ready 后投一次会话凭据（经 postMessage，
 *    不落 URL/不进 src）；`auth: "none"`（缺省）只渲染不投——零凭据形态。
 *  - 外链菜单容器（ExternalFrame）是**另一条通道**（菜单 kind=link），本物料是
 *    spec 化的可编排版本；两者不共用桥协议。
 */
import { z } from "zod";

import { normalizeEmbedDomain } from "../../micro/embedHost.ts";
import { defineContract } from "../catalog.ts";

export const embedContract = defineContract({
  name: "Embed",
  title: "嵌入外部系统",
  category: "layout",
  description:
    "iframe 承载外部系统页面（待办工作台/BI 报表）。allowDomains 是 postMessage 白名单（逐字 origin，拒绝 *）；auth=modu-session 时子应用 ready 后投递会话凭据（仅经 postMessage，不落 URL）。",
  events: [{ name: "ready", description: "子应用握手完成（桥内消费，一般不编排）", payload: "{}" }],
  props: z.object({
    /** 外部页面地址（随项目配置走；不接变量插值——嵌入目标不是数据源） */
    src: z.string().min(1),
    title: z.string().default("嵌入页面"),
    /** 初始高度（px）；子应用可经 oct-modu-embed:height 上报覆盖 */
    height: z.number().int().min(120).max(4000).default(480),
    /** postMessage 白名单（逐字 origin）；契约层拒绝通配/带路径/非 http(s) */
    allowDomains: z
      .array(z.string())
      .min(1)
      .refine((domains) => domains.every((d) => normalizeEmbedDomain(d) !== null), {
        message: "allowDomains 必须是 http(s) origin（如 https://wf.example.com）；拒绝 *、路径、查询与非 http(s)",
      }),
    /** none = 只渲染不投凭据；modu-session = ready 后投一次会话 token（targetOrigin=逐字 origin） */
    auth: z.enum(["none", "modu-session"]).default("none"),
  }),
});
