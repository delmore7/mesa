/** 业务物料的契约（纯数据）。组织结构树是"把领域逻辑封装成可复用物料"的样板。 */
import { z } from "zod";

import { defineContract } from "../catalog.ts";

export const orgTreeContract = defineContract({
  name: "OrgTree",
  title: "组织结构树",
  category: "business",
  description:
    "把扁平的组织数据（parent_id + ancestors）渲染成层级树，支持搜索与类型标签；选中时抛出 select 事件。rows 由 spec 的 action 传入。",
  events: [
    {
      name: "select",
      description: "选中某个组织节点",
      payload: "{ org: 组织ID, record: 该行完整数据, children: 直接下级数组, chain: 从根到该节点的路径数组 }",
    },
  ],
  props: z.object({
    rows: z.array(z.record(z.string(), z.unknown())).default([]),
    idField: z.string().default("org_id"),
    parentField: z.string().default("parent_id"),
    labelField: z.string().default("org_name"),
    typeField: z.string().optional(),
    aliasField: z.string().optional(),
    searchPlaceholder: z.string().default("搜索名称 / 别名 / ID"),
    defaultExpandDepth: z.number().int().min(0).max(6).default(2),
    height: z.number().int().min(200).max(2000).default(560),
    loading: z.boolean().optional(),
    selectedId: z.union([z.string(), z.number()]).optional(),
  }),
});

export const CONTRACTS = [orgTreeContract];
