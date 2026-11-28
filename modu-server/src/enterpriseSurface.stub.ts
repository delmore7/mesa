/**
 * 企业面 seam（**社区版 stub**）。
 *
 * 社区版构建（`MODU_EDITION=community node build.mjs`）经 edition-seam resolve plugin
 * 把 `enterpriseSurface.ts` 整体替换成本文件——同签名 no-op：
 *   - `/api/system/*` 不注册（请求自然 404）；
 *   - 启动不铺底（不读 `.modu/system.json`、不补字典/骨架菜单）；
 *   - 不建/不升级 `modu_sys_*` 表；
 *   - `modu check` 没有 system 分节。
 * 于是 systemApi/systemSkeleton/systemAudit/systemSchema/checkSystem 及其依赖的
 * core/system 子集物理不进社区产物（`verify:edition-build` 用 strings 断言守）。
 *
 * IAM 的 CLI 写通道（`modu admin iam`）**不在此 seam**——拍板 ②，社区版保留完整校验/备份/审计。
 * stub 参数一律 `unknown`/最小结构：绝不能 import 真实现模块（否则又被拉回 bundle）。
 */

export function registerSystemRoutes(_deps: unknown): void {
  /* 社区版：管理面端点不注册 */
}

export async function seedOnStart(_handles: Iterable<unknown>): Promise<void> {
  /* 社区版：无系统骨架，不铺底 */
}

export async function migrateEnterpriseSchema(_db: unknown): Promise<number[]> {
  /* 社区版：不建 modu_sys_* 表 */
  return [];
}

export function enterpriseCheckSection(_projectDir: string, _fix: boolean): undefined {
  /* 社区版：check 没有 system 分节 */
  return undefined;
}

export async function registerServerFeatureDeclarations(): Promise<void> {
  // community 3 条照常注册（registry/builtin 本就在社区 bundle 里，无新增串）；
  // 企业声明不注册——builtin-enterprise 物理不在社区产物，stub 也绝不 import 它。
  const { hasFeature } = await import("@modu/core/features/registry.ts");
  if (!hasFeature("dashboard")) await import("@modu/core/features/builtin.ts");
}
