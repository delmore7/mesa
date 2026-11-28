/**
 * 权限 Hook：组件按需订阅 rbacStore，在策略/身份/开关变化时重新求值。
 */
import { useMemo } from "react";

import { rbacStore, useRbac } from "./store.ts";
import type { PermissionAction } from "./model.ts";

/** 当前身份是否允许对 obj 执行 act（未启用权限时恒为 true） */
export function useCan(obj: string, act: PermissionAction): boolean {
  const state = useRbac();
  return useMemo(
    () => rbacStore.can(obj, act),
    // state 变化（策略/身份/enabled/ready）都触发重算
    [state, obj, act],
  );
}
