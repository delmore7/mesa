/**
 * 出网请求日志的订阅钩子（与抽屉组件分开，见 `RequestLogDrawer.tsx` 顶部说明）。
 */
import { useSyncExternalStore } from "react";

import { requestLog, type LoggedRequest } from "../postgrest/requestLog.ts";

export function useRequestLog(): LoggedRequest[] {
  return useSyncExternalStore(requestLog.subscribe, requestLog.getSnapshot, requestLog.getSnapshot);
}
