/**
 * 菜单结构校验（studio-scope.md §8.2：studio 菜单管理与 MCP `menu_replace` 共用）。
 *
 * 菜单模型见 `menuTypes.ts`（`MenuItem` 平铺数组，树由 `parentId` 表达）；
 * 本文件只做**结构与引用完整性**校验，是纯函数（只 `import type`，不引入 store/React）。
 * 不校验 resource/页面引用是否存在——那是运行时渲染关注点（`filterMenuTree` 已兜底）。
 */
import type { MenuItem, MenuKind, MenuPermission } from "./menuTypes.ts";

const KINDS: ReadonlySet<string> = new Set(["group", "resource", "link"]);
const ACTS: ReadonlySet<string> = new Set(["read", "create", "update", "delete"]);
const MAX_ITEMS = 200;

export interface MenuValidation {
  ok: boolean;
  errors: string[];
  /** 校验通过后的规范化条目（补默认值，可直接写 `.modu/menus.json`） */
  items?: MenuItem[];
}

function validatePermission(raw: unknown, index: number, errors: string[]): MenuPermission | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object") {
    errors.push(`menus[${index}].permission 必须是对象`);
    return undefined;
  }
  const perm = raw as Record<string, unknown>;
  if (typeof perm.obj !== "string" || !perm.obj) {
    errors.push(`menus[${index}].permission.obj 必填（权限客体）`);
  }
  if (typeof perm.act !== "string" || !ACTS.has(perm.act)) {
    errors.push(`menus[${index}].permission.act 必须是 ${[...ACTS].join(" / ")}`);
  }
  return { obj: String(perm.obj ?? ""), act: perm.act as MenuPermission["act"] };
}

/**
 * 校验一份菜单输入（支持裸数组或 `{ menus: [...] }` 包装，与 menuStore.importJson 一致）。
 * 规则：id 唯一且必填、kind 合法、resource/link 各自的指向字段必填、
 * parentId 必须引用已存在的 id 且无环、条目数 ≤ MAX_ITEMS。
 */
export function validateMenuItems(raw: unknown): MenuValidation {
  const errors: string[] = [];
  let list = raw;
  if (list && typeof list === "object" && !Array.isArray(list) && Array.isArray((list as { menus?: unknown }).menus)) {
    list = (list as { menus: unknown }).menus;
  }
  if (!Array.isArray(list)) {
    return { ok: false, errors: ["menus 必须是数组（或 { menus: [...] } 包装）"], items: undefined };
  }
  if (list.length > MAX_ITEMS) {
    errors.push(`菜单条目数超限（${list.length} > ${MAX_ITEMS}）`);
  }

  const seen = new Set<string>();
  const items: MenuItem[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index] as Record<string, unknown> | null;
    if (!entry || typeof entry !== "object") {
      errors.push(`menus[${index}] 必须是对象`);
      continue;
    }
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id) errors.push(`menus[${index}].id 必填`);
    else if (seen.has(id)) errors.push(`菜单 id "${id}" 重复`);
    else seen.add(id);

    const kind = typeof entry.kind === "string" ? entry.kind : "";
    if (!KINDS.has(kind)) errors.push(`menus[${index}].kind 必须是 ${[...KINDS].join(" / ")}`);
    if (typeof entry.label !== "string" || !entry.label.trim()) errors.push(`menus[${index}].label 必填`);

    if (kind === "resource" && (typeof entry.resourceId !== "string" || !entry.resourceId)) {
      errors.push(`menus[${index}]（kind=resource）需要 resourceId`);
    }
    if (kind === "link" && (typeof entry.path !== "string" || !entry.path)) {
      errors.push(`menus[${index}]（kind=link）需要 path（内部 /xxx 或外链 https://…）`);
    }

    items.push({
      id: id || `menu_invalid_${index}`,
      parentId: entry.parentId === null || entry.parentId === undefined ? null : String(entry.parentId),
      label: typeof entry.label === "string" ? entry.label : "",
      icon: typeof entry.icon === "string" ? entry.icon : undefined,
      order: Number.isFinite(Number(entry.order)) ? Number(entry.order) : index,
      enabled: entry.enabled !== false,
      kind: kind as MenuKind,
      resourceId: typeof entry.resourceId === "string" ? entry.resourceId : undefined,
      path: typeof entry.path === "string" ? entry.path : undefined,
      // 面别（menuTypes.ts surface）：pc=只进桌面侧栏，mobile=只进移动端底部 Tab；
      // 其它值视为未声明（两面都进，向后兼容）。
      surface:
        entry.surface === "pc" || entry.surface === "mobile"
          ? (entry.surface as "pc" | "mobile")
          : undefined,
      permission: validatePermission(entry.permission, index, errors),
      createdAt: Number.isFinite(Number(entry.createdAt)) ? Number(entry.createdAt) : 0,
      updatedAt: Number.isFinite(Number(entry.updatedAt)) ? Number(entry.updatedAt) : 0,
    });
  }

  // parentId 引用完整性 + 防环（沿父链上溯，遇到自己即环）
  const byId = new Map(items.map((item) => [item.id, item]));
  for (const item of items) {
    if (item.parentId === null) continue;
    if (!byId.has(item.parentId)) {
      errors.push(`菜单 "${item.id}" 的 parentId "${item.parentId}" 不存在`);
      continue;
    }
    const visited = new Set<string>([item.id]);
    let cursor: string | null = item.parentId;
    while (cursor) {
      if (visited.has(cursor)) {
        errors.push(`菜单 "${item.id}" 所在链存在 parentId 环`);
        break;
      }
      visited.add(cursor);
      cursor = byId.get(cursor)?.parentId ?? null;
    }
  }

  if (errors.length > 0) return { ok: false, errors, items: undefined };
  return { ok: true, errors: [], items };
}
