/**
 * 系统管理骨架的权限判定（前端 UX 级；服务端落地后由 casbin 在服务端执行）。
 *
 * 判定顺序：平台超管恒通过 → 显式授予 → **回退到平台 IAM 读写码**。
 *
 * 为什么要回退：老库（升级前持久化的 `iam` 状态）里没有 `modu.system.*` 的授予记录。
 * 若不回退，原有管理员升级后会突然进不去自己的系统 —— 这是「权限模型演进」最典型的
 * 自锁事故（与 `LAST_SUPER_ADMIN` 同类）。回退只放宽到「已能管平台用户的人」，
 * 不扩大到普通业务用户。
 */
import { iamStore } from "../../iam/store.ts";
import { isServerAuthDisabled, isServerMode } from "../../server/config.ts";

/** 读：看不看得到这个分区 */
export function canRead(code: string): boolean {
  // 开发态逃生口：服务端已声明 authDisabled，UI 与端点一样按「完全放行」处理。
  if (isServerMode() && isServerAuthDisabled()) return true;
  if (iamStore.currentIsSuperAdmin()) return true;
  if (iamStore.can(code)) return true;
  return iamStore.can("modu.iam.user.read");
}

/** 写：能不能点新建/保存/删除 */
export function canWrite(code: string): boolean {
  if (isServerMode() && isServerAuthDisabled()) return true;
  if (iamStore.currentIsSuperAdmin()) return true;
  if (iamStore.can(code)) return true;
  return iamStore.can("modu.iam.user.write");
}
