/**
 * refine-backed 物料的**契约**（纯数据，Node 可加载）。
 *
 * 为什么单独一个文件：契约与实现分离（与内核 spec/contracts 同一约定）。
 * MCP 服务（scripts/modu-mcp.mjs）与 CLI 在 Node 里只需要契约做校验，加载不了 JSX 实现；
 * 浏览器侧由 refineMaterials.tsx 导入这里的契约并 attachImpl。
 *
 * 这些物料**内部允许使用 refine hooks 取数**（数据依赖在实现里，不在 spec 里）——
 * 它们是"自动生成页面"的复用入口：spec 可以把一张表的通用 CRUD 页面当作一个物料嵌进来。
 * 之所以要白名单：普通物料若也隐式取数，数据流就无法从 spec 静态推理
 * （见 docs/archive/lowcode-benchmarks.md 第八节 · 摩擦 2）。
 */
import { z } from "zod";

import { defineContract } from "../../spec/catalog.ts";

export const resourceListContract = defineContract({
  name: "ResourceList",
  title: "资源列表（自动页）",
  category: "data",
  description:
    "把某张表的低码自动生成列表页作为物料嵌入（内部使用 refine hooks 取数）。适合在编排页里嵌一张标准表格。",
  refineBacked: true,
  props: z.object({
    resource: z.string(),
  }),
});

export const resourceShowContract = defineContract({
  name: "ResourceShow",
  title: "资源详情（自动页）",
  category: "data",
  description: "把某张表的低码自动生成详情页作为物料嵌入（内部使用 refine hooks）。",
  refineBacked: true,
  props: z.object({
    resource: z.string(),
    id: z.union([z.string(), z.number()]),
  }),
});

export const resourceFormContract = defineContract({
  name: "ResourceForm",
  title: "资源表单（自动页）",
  category: "form",
  description:
    "把某张表的低码自动生成表单作为物料嵌入（内部使用 refine hooks）。平台默认只读，表单会呈现只读说明。",
  refineBacked: true,
  props: z.object({
    resource: z.string(),
    mode: z.enum(["create", "edit"]).default("create"),
    id: z.union([z.string(), z.number()]).optional(),
  }),
});
