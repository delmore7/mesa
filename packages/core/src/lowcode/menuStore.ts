/**
 * 菜单配置：用户为「已生成页面」定义的菜单树与路由。
 *
 * 与 resourceStore 一样只持久化在 localStorage（LS key `oct-modu:menus:v1`），不写远端。
 *
 * 模型：
 *  - kind=group    纯分组/目录（不可点击，仅承载子节点）
 *  - kind=resource 指向一个已生成的低码页面（resourceId = `schema.table`）
 *  - kind=link     自定义路由：内部路径（/xxx，可命中资源别名）或外链（https://...，以 iframe 呈现）
 */
import { useSyncExternalStore } from "react";

import { getConfigSource } from "../config/configSource.ts";
import type { MenuItem, MenuKind, MenuPermission } from "./menuTypes.ts";

// 类型本体已搬到 `menuTypes.ts`（零依赖，服务端校验器也要用）；这里转出保持既有引用不变。
export type { MenuItem, MenuKind, MenuPermission };

export interface MenuNode extends MenuItem {
  children: MenuNode[];
}

/** 权限判定函数（由调用方注入，便于纯函数测试与两端复用） */
export type MenuAccessCheck = (obj: string, act: MenuPermission["act"]) => boolean;

/**
 * 按权限过滤菜单树（纯函数，不读 store）。
 *
 * 规则：
 * 1. `enabled=false` 先被过滤（停用的菜单不渲染）；
 * 2. 叶子：声明了 `permission` 就要求 `can(obj, act)` 通过；未声明则视为可见（向后兼容）；
 * 3. 分组：**可见性由子节点决定** —— 子节点全被过滤掉时，分组本身也不显示
 *    （否则侧边栏会留下一堆空目录）。
 */
export function filterMenuTree(nodes: MenuNode[], can: MenuAccessCheck): MenuNode[] {
  const out: MenuNode[] = [];

  for (const node of nodes) {
    if (!node.enabled) continue;

    if (node.kind === "group") {
      const children = filterMenuTree(node.children, can);
      if (children.length === 0) continue;
      out.push({ ...node, children });
      continue;
    }

    if (node.permission && !can(node.permission.obj, node.permission.act)) continue;
    // 叶子节点理论上无 children，但保留结构一致性
    const children = node.children.length > 0 ? filterMenuTree(node.children, can) : [];
    out.push({ ...node, children });
  }

  return out;
}

/** 配置从本地数据库读写（铁律 1） */

export function isExternalPath(path: string | undefined): boolean {
  return /^https?:\/\//i.test(path ?? "");
}

export function newMenuId(): string {
  return `menu_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

class MenuStore {
  private state: MenuItem[] = [];
  private listeners = new Set<() => void>();

  constructor() {
    // 本地数据库是异步的：构造期先给空状态，bootstrapConfig() 会立刻水合
    this.state = [];
  }

  private read(): MenuItem[] {
    const parsed = getConfigSource().read<unknown>("menus");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is MenuItem => {
        return typeof item === "object" && item !== null && typeof (item as MenuItem).id === "string";
      })
      .sort((a, b) => a.order - b.order);
  }

  /** 启动水合：配置源就绪后调用 */
  hydrate(): void {
    this.state = this.read();
    this.emit();
  }

  private persist(): void {
    getConfigSource().write("menus", this.state);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  getSnapshot = (): MenuItem[] => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  list(): MenuItem[] {
    return this.state;
  }

  enabled(): MenuItem[] {
    return this.state.filter((item) => item.enabled);
  }

  get(id: string): MenuItem | undefined {
    return this.state.find((item) => item.id === id);
  }

  childrenOf(parentId: string | null, onlyEnabled = false): MenuItem[] {
    return this.state
      .filter((item) => item.parentId === parentId && (!onlyEnabled || item.enabled))
      .sort((a, b) => a.order - b.order);
  }

  /** 构建完整菜单树（仅启用节点） */
  tree(): MenuNode[] {
    const build = (parentId: string | null): MenuNode[] =>
      this.childrenOf(parentId, true).map((item) => ({ ...item, children: build(item.id) }));
    return build(null);
  }

  /** 已挂到菜单上的资源 id 集合（用于计算"自动分组"里还剩下谁） */
  linkedResourceIds(): Set<string> {
    return new Set(
      this.state
        .filter((item) => item.enabled && item.kind === "resource" && item.resourceId)
        .map((item) => item.resourceId!),
    );
  }

  upsert(item: MenuItem): void {
    const next = [...this.state];
    const index = next.findIndex((entry) => entry.id === item.id);
    const merged: MenuItem = { ...item, updatedAt: Date.now() };
    if (index >= 0) next[index] = merged;
    else next.push({ ...merged, createdAt: Date.now(), order: next.length });
    next.sort((a, b) => a.order - b.order);
    this.state = next;
    this.persist();
    this.emit();
  }

  patch(id: string, changes: Partial<MenuItem>): void {
    const existing = this.get(id);
    if (!existing) return;
    this.upsert({ ...existing, ...changes, id: existing.id });
  }

  remove(id: string): void {
    // 连同子孙一起删除
    const doomed = new Set<string>([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const item of this.state) {
        if (item.parentId && doomed.has(item.parentId) && !doomed.has(item.id)) {
          doomed.add(item.id);
          grew = true;
        }
      }
    }
    this.state = this.state.filter((item) => !doomed.has(item.id));
    this.persist();
    this.emit();
  }

  removeMany(ids: string[]): void {
    for (const id of ids) this.remove(id);
  }

  /** 在同级内上/下移 */
  move(id: string, direction: -1 | 1): void {
    const item = this.get(id);
    if (!item) return;
    const siblings = this.childrenOf(item.parentId, false);
    const index = siblings.findIndex((entry) => entry.id === id);
    const target = index + direction;
    if (target < 0 || target >= siblings.length) return;
    [siblings[index], siblings[target]] = [siblings[target]!, siblings[index]!];
    const orderOf = new Map(siblings.map((entry, position) => [entry.id, position]));
    this.state = this.state.map((entry) =>
      orderOf.has(entry.id) ? { ...entry, order: orderOf.get(entry.id)! } : entry,
    );
    this.state = [...this.state].sort((a, b) => a.order - b.order);
    this.persist();
    this.emit();
  }

  /** 把某个已生成资源挂到菜单（默认挂在根、分组为"未分组"） */
  addResource(resourceId: string, label: string, parentId: string | null = null): MenuItem {
    const item: MenuItem = {
      id: newMenuId(),
      parentId,
      label,
      order: this.childrenOf(parentId, false).length,
      enabled: true,
      kind: "resource",
      resourceId,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.upsert(item);
    return item;
  }

  addGroup(label: string, parentId: string | null = null): MenuItem {
    const item: MenuItem = {
      id: newMenuId(),
      parentId,
      label,
      order: this.childrenOf(parentId, false).length,
      enabled: true,
      kind: "group",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.upsert(item);
    return item;
  }

  exportJson(): string {
    return JSON.stringify(
      { version: 1, exportedAt: new Date().toISOString(), menus: this.state },
      null,
      2,
    );
  }

  importJson(json: string): { imported: number; error?: string } {
    try {
      const parsed = JSON.parse(json) as unknown;
      const list = Array.isArray(parsed) ? parsed : ((parsed as { menus?: unknown }).menus as unknown);
      if (!Array.isArray(list)) return { imported: 0, error: "JSON 里没有 menus 数组" };
      const merged = [...this.state];
      let imported = 0;
      for (const item of list as MenuItem[]) {
        if (!item?.id || !item.kind) continue;
        const index = merged.findIndex((entry) => entry.id === item.id);
        if (index >= 0) merged[index] = { ...merged[index]!, ...item };
        else merged.push(item);
        imported += 1;
      }
      this.state = merged.sort((a, b) => a.order - b.order);
      this.persist();
      this.emit();
      return { imported };
    } catch (error) {
      return { imported: 0, error: error instanceof Error ? error.message : String(error) };
    }
  }
}

export const menuStore = new MenuStore();

export function useMenus(): MenuItem[] {
  return useSyncExternalStore(menuStore.subscribe, menuStore.getSnapshot, menuStore.getSnapshot);
}