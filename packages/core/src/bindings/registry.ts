/**
 * 绑定包 descriptor（P4 v1）：从真实注册表派生「可被 pack 声明/校验的槽位」。
 *
 * 不手写第二份清单：物料来自 catalog，动作来自 ACTION_KINDS，数据源来自 PROVIDER_KINDS。
 * 绑定包只能**声明已有槽位**；声明不存在的 id 直接校验失败（PACK_BINDING_NOT_BUILT）。
 */
import "../spec/contracts/index.ts";
import { ACTION_KINDS } from "../spec/catalog.ts";
import { listMaterials } from "../spec/catalog.ts";
import { PROVIDER_KINDS } from "../datasources/kinds.ts";

export type BindingSlot = "material" | "action" | "datasource-kind";

export interface BindingDescriptor {
  slot: BindingSlot;
  id: string;
  title: string;
  /** 来源注册表（material/action/datasource-kind） */
  source: string;
  /** 引入版本（缺省未知，由注册表补） */
  since?: string;
  deprecated?: string;
}

export interface BindingDeclaration {
  slot: BindingSlot;
  id: string;
  /** descriptor 元数据（可选）：绑定包说明自己依赖的槽位版本/废弃点 */
  since?: string;
  deprecated?: string;
  note?: string;
  /** 新类型的 schema 说明（JSON Schema 片段字符串）；绑定包只能引用二进制已有实现 */
  schema?: string;
  /** 示例 id/路径（可选） */
  examples?: string[];
}

export function listBindingDescriptors(): BindingDescriptor[] {
  const materials = listMaterials().map((item) => ({ slot: "material" as const, id: item.name, title: item.title, source: "catalog.listMaterials" }));
  const actions = [...ACTION_KINDS].map((id) => ({ slot: "action" as const, id, title: id, source: "catalog.ACTION_KINDS" }));
  const datasources = PROVIDER_KINDS.map((item) => ({ slot: "datasource-kind" as const, id: item.kind, title: item.label, source: "datasources.PROVIDER_KINDS" }));
  return [...materials, ...actions, ...datasources].sort((a, b) => a.slot.localeCompare(b.slot) || a.id.localeCompare(b.id));
}

/** 稳定导出（文档/MCP/对比门禁用）：只含描述数据，不含函数/实现 */
export function exportBindings(): {
  version: 1;
  schemaVersion: 1;
  descriptorSchema: Record<string, unknown>;
  descriptors: BindingDescriptor[];
} {
  return {
    version: 1,
    schemaVersion: 1,
    descriptorSchema: {
      type: "object",
      required: ["slot", "id", "title", "source"],
      properties: {
        slot: { enum: ["material", "action", "datasource-kind"] },
        id: { type: "string" },
        title: { type: "string" },
        source: { type: "string" },
        since: { type: "string" },
        deprecated: { type: "string" },
        schema: { type: "string" },
        examples: { type: "array", items: { type: "string" } },
      },
    },
    descriptors: listBindingDescriptors(),
  };
}

export function describeBinding(slot: BindingSlot, id: string, descriptors = listBindingDescriptors()): BindingDescriptor | undefined {
  return descriptors.find((item) => item.slot === slot && item.id === id);
}

/** 校验 pack 的 bindings 声明；返回错误（空 = 全部存在） */
export function validateBindingDeclarations(declarations: unknown, descriptors = listBindingDescriptors()): string[] {
  if (declarations === undefined) return [];
  if (!Array.isArray(declarations)) return ["bindings 必须是数组"];
  const known = new Set(descriptors.map((item) => `${item.slot}:${item.id}`));
  const errors: string[] = [];
  declarations.forEach((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      errors.push(`bindings[${index}] 必须是 { slot, id }`);
      return;
    }
    const { slot, id } = item as { slot?: unknown; id?: unknown };
    if (slot !== "material" && slot !== "action" && slot !== "datasource-kind") {
      errors.push(`bindings[${index}].slot 非法：${String(slot)}（只支持 material/action/datasource-kind）`);
      return;
    }
    if (typeof id !== "string" || id === "") {
      errors.push(`bindings[${index}].id 必须是非空字符串`);
      return;
    }
    if (!known.has(`${slot}:${id}`)) errors.push(`PACK_BINDING_NOT_BUILT：${slot}:${id} 未在真实注册表中出现`);
    const meta = item as { since?: unknown; deprecated?: unknown; note?: unknown; schema?: unknown; examples?: unknown };
    for (const key of ["since", "deprecated", "note", "schema"] as const) {
      if (meta[key] !== undefined && (typeof meta[key] !== "string" || meta[key] === "")) errors.push(`bindings[${index}].${key} 必须是非空字符串`);
    }
    if (meta.examples !== undefined && (!Array.isArray(meta.examples) || meta.examples.some((item) => typeof item !== "string" || item === ""))) {
      errors.push(`bindings[${index}].examples 必须是字符串数组`);
    }
  });
  return errors;
}
