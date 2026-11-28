/**
 * 版次 feature 声明注册的**唯一入口**（docs/requirements/editions.md §3.1/§4）。
 *
 * builtin.ts 只注册社区版 3 条（dashboard/pages/datasources，经 manifestFile import
 * 副作用在模块图加载期注册）；11 条企业声明住 `builtin-enterprise.ts`，由本函数注册：
 *   - enterprise 构建：守卫恒真 → 启动时（manifest 校验/菜单装配之前）补注册；
 *   - community 构建：`BUILD_EDITION === "enterprise"` 在构建期折叠为 false，
 *     动态 import 被丢弃 → 企业声明物理不在社区产物里。
 *
 * 消费方：bootstrapConfig（workbench 主入口）与 preview boot——两处都必须在
 * `setAppForProject` / validateManifest 之前调用，否则企业项目的 features 校验会误报。
 */
import { BUILD_EDITION } from "../surface/index.ts";

export async function registerEditionFeatures(): Promise<void> {
  if (BUILD_EDITION === "enterprise") {
    await import("./builtin-enterprise.ts");
  }
}
