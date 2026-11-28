/**
 * 系统管理骨架 · 出厂种子（幂等）。
 *
 * 原则：**只在库为空时播种**；已有数据时只补「缺的内置项」（新增内置字典、新增骨架菜单），
 * 绝不覆盖用户改过的名称/排序/状态。这样版本升级能带来新内置字典，而不会把用户配置冲掉。
 *
 * ⚠️ **不再播种账号与角色**（N 卡 A1）：账号归 `.modu/iam.json`，由
 * `iamMigrate.ts` 的 `planAccountMigration()` 从 `spec.seed` 或旧骨架转储生成。
 * 从这里播种到 `modu_sys_user` 只会造出「页面上有、登录时查不到」的幽灵账号。
 * `modu_sys_user/role` 因此降为迁移输入，只读保留。
 *
 * 种子来源是 spec（`spec.ts`）：`.modu/system.json` 里声明了字典与页面。
 */
import type { SystemDatabase } from "./database.ts";
import { MenuRepository, DictRepository, repositories } from "./repository.ts";
import type { SystemSpec } from "./spec.ts";
import { systemMenuRows } from "./menu.ts";
import { newSystemId } from "./types.ts";

export interface SeedResult {
  dicts: number;
  items: number;
  menus: number;
}

/** 播种：幂等，可重复调用（启动期与「重置内置数据」都用它） */
export async function seedSystem(
  db: SystemDatabase,
  spec: SystemSpec,
  options: { actor?: string } = {},
): Promise<SeedResult> {
  const result: SeedResult = { dicts: 0, items: 0, menus: 0 };
  let auditWanted = false;

  await db.transaction(async (tx) => {
    const repos = repositories(tx as unknown as SystemDatabase);
    const dicts = repos.dicts as DictRepository;

    // 账号与角色不在这里播种（见文件头）：它们的事实源是 .modu/iam.json。

    // ---- 字典（只补缺，不覆盖已有项） ----
    for (const seed of spec.dictionaries) {
      const existing = await dicts.byCode(seed.code);
      if (!existing) {
        await dicts.insertDict({
          id: newSystemId("dic"),
          code: seed.code,
          name: seed.name,
          description: seed.description,
          status: seed.status ?? "active",
        });
        result.dicts += 1;
        auditWanted = true;
      }
      const known = new Set((existing?.items ?? []).map((item) => item.value));
      for (const [index, item] of seed.items.entries()) {
        if (known.has(item.value)) continue;
        await dicts.upsertItem(seed.code, {
          id: newSystemId("dit"),
          value: item.value,
          label: item.label,
          color: item.color,
          sort: item.sort ?? index + 1,
          status: item.status ?? "active",
        });
        result.items += 1;
        auditWanted = true;
      }
    }

    // ---- 骨架菜单 ----
    const menus = repos.menus as MenuRepository;
    for (const row of systemMenuRows(spec)) {
      await menus.upsert(row);
      result.menus += 1;
    }

    if (auditWanted) {
      await repos.audit.append({
        actor: options.actor ?? "system",
        action: "system.seed",
        entity: "system",
        detail: { ...result },
      });
    }
  });

  return result;
}

/**
 * 菜单同步：项目改了 `.modu/system.json` 的页面标题/图标/排序时，回灌到菜单表。
 *
 * 与 `seedSystem` 分开的原因：seed 是「只补缺」，同步是「按 spec 覆盖内置页的展示属性」。
 * 用户在菜单管理里手改的标题会在下次同步时被 spec 覆盖 —— 这是有意的：
 * spec 是配置源（可 git、可评审），菜单表只是它的运行时投影。
 */
export async function syncSystemMenus(
  db: SystemDatabase,
  spec: SystemSpec,
  options: { actor?: string; audit?: boolean } = {},
): Promise<number> {
  const rows = systemMenuRows(spec);
  const menus = new MenuRepository(db);
  for (const row of rows) await menus.upsert(row);
  // 启动期同步默认不记审计：每次重启写一条「菜单同步 5 个」会把真正的改动淹掉
  if (options.audit !== false) {
    await repositories(db).audit.append({
      actor: options.actor ?? "system",
      action: "system.menu.sync",
      entity: "system",
      detail: { menus: rows.length },
    });
  }
  return rows.length;
}
