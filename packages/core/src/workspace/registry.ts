/**
 * 工作区 Port 的注册表（壳注入点）。
 *
 * 与 `datasources/factories.ts` 同款机制：core 只认 port，具体实现由壳（studio 的 main.tsx）注入。
 * 这样将来换成本地伴生 hub / 桌面壳时，studio 页面一行都不用改。
 */
import type { WorkspacePort } from "./types.ts";

let port: WorkspacePort | undefined;

/** 由壳调用（studio 的 main.tsx） */
export function setWorkspacePort(next: WorkspacePort): void {
  port = next;
}

export function getWorkspacePort(): WorkspacePort | undefined {
  return port;
}

export function hasWorkspacePort(): boolean {
  return Boolean(port);
}
