/**
 * 企业面 seam（**真实现**，enterprise 版装配的就是这里）。
 *
 * 版次纪律（docs/requirements/editions.md §4）：main.ts / logicService.ts / check.ts
 * **无条件**从本文件 import 企业面能力，不散撒 `if (edition)`——社区版构建时
 * build.mjs 的 edition-seam resolve plugin 把**本文件整体替换**成 `enterpriseSurface.stub.ts`
 * （同签名 no-op），于是 systemApi/systemSkeleton/systemAudit/systemSchema/checkSystem
 * 与启动铺底、schema 迁移物理不进社区产物。
 *
 * 注意本文件**不含** IAM 的 CLI 写通道（iamWrite.ts / admin.ts）——拍板 ②，那部分留在社区版。
 */
import type { AppHandle } from "./apps.ts";
import type { SqlDatabase } from "./store.ts";
import type { SystemDatabase } from "@modu/core/system/database.ts";
import { ensureSkeletonSeeded } from "./systemSkeleton.ts";
import { migrateSystemSchema } from "./systemSchema.ts";

export { registerSystemRoutes, type SystemRouteDeps } from "./systemRoutes.ts";
export { systemSection as enterpriseCheckSection, type CheckSection } from "./checkSystem.ts";

/**
 * server 侧 feature 声明注册（editions.md §3.1/§4）——**幂等**。
 *
 * builtin.ts（community 3 条）的注册走 manifestFile 的 import 副作用，但 serve 主图
 * （apps.ts）不引 manifestFile，所以 cli.ts / main.ts（dev 直跑入口）都在启动期调用本函数；
 * bundle 态两个入口都注册过一次，guard 用 hasFeature 防重复（registry 纪律：重复注册抛错）。
 * `/health.features` 与 `modu check` 的 FEATURE_DISABLED/NOT_BUILT 语义都依赖它。
 * 前端侧走 ensureEditionFeatures（BUILD_EDITION 守卫），两条路同一份声明文件——
 * 本函数不能复用它，因为 server 构建里 import.meta.env 不存在、BUILD_EDITION 恒 enterprise，
 * 社区 server bundle 会把企业声明拉回来；server 的版次开关只有本 seam。
 */
export async function registerServerFeatureDeclarations(): Promise<void> {
  const { hasFeature } = await import("@modu/core/features/registry.ts");
  if (!hasFeature("dashboard")) await import("@modu/core/features/builtin.ts");
  if (!hasFeature("system")) await import("@modu/core/features/builtin-enterprise.ts");
}

/**
 * 启动期铺底（原 main.ts「启动期铺底」块，原样搬入）：每个应用按 `.modu/system.json`
 * 补齐出厂字典与骨架菜单（幂等）。
 *
 * 为什么放在服务端启动而不是页面打开时：数据在服务端库上，页面打开只读不写；
 * 放在这里，「新项目第一次打开管理页就有字典」这件事不依赖谁先点哪个页面。
 * 失败不影响启动（记一行日志）：字典缺了可以重建，服务起不来什么都干不了。
 */
export async function seedOnStart(handles: Iterable<AppHandle>): Promise<void> {
  for (const handle of handles) {
    try {
      const seeded = await ensureSkeletonSeeded(handle.service.db as unknown as SystemDatabase, handle.entry.dir);
      if (seeded.dicts + seeded.items + seeded.menus > 0) {
        console.log(
          `[modu-server] ${handle.entry.id} 系统骨架铺底：字典 ${seeded.dicts}、项 ${seeded.items}、菜单 ${seeded.menus}`,
        );
      }
      for (const problem of seeded.specProblems) {
        console.warn(`[modu-server] ${handle.entry.id} system.json：${problem}`);
      }
    } catch (error) {
      console.error(
        `[modu-server] ${handle.entry.id} 系统骨架铺底失败（服务继续启动）：`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}

/**
 * 系统管理骨架表（`modu_sys_*`）在**服务端**建/升级（N 卡 R1，原 logicService 块搬入）。
 *
 * 以前这套 DDL 只在浏览器 `system/db.ts` 里跑，数据落在各人浏览器的 IndexedDB：
 * 换台机器就是空库，两个标签页就是两个写者。搬到这里之后，账号/角色/字典
 * 与业务数据同库（DSN 模式下同库不同 schema），备份与审计才是一个整体。
 * 升级日志随实现走（社区版不建表也就没有这行日志）。
 */
export async function migrateEnterpriseSchema(db: SqlDatabase): Promise<number[]> {
  const applied = await migrateSystemSchema(db);
  if (applied.length > 0) {
    console.log(`[modu-server] 系统骨架表已升级：v${applied[applied.length - 1]}（新增 ${applied.length} 版）`);
  }
  return applied;
}
