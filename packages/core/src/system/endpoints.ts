/**
 * 系统管理端点前缀（**纯函数**，Node 可 import 可断言）。
 *
 * 为什么单独成文件：前缀是「服务端路由」与「浏览器请求」之间唯一的位置约定，
 * 错一位就是整页 404。它必须能被一条不起浏览器的断言钉住，而不是只能靠人眼看。
 *
 * 两种部署形态（server-runtime.md）：
 *   - 单应用：服务端挂 `/api/system/*`，前端 base = `/api`；
 *   - 多应用：必须显式 appId，服务端挂 `/api/app/<id>/system/*`，前端 base = `/api/app/<id>`。
 *
 * 历史教训（2026-11-04）：单应用分支曾返回空串，于是请求发到 `/system/iam`，
 * 而服务端只有 `/api/system/iam` —— 按文档以 `MODU_PROJECT_DIR` 起单应用的部署，
 * 系统五页全部 404，且 `verify:iam-api` 只测服务端、测不到这条客户端路径。
 */
export interface SystemServerBinding {
  /** 多应用部署时的应用 id；单应用为 null */
  appId: string | null;
}

/** 系统管理请求的 base（不含末尾斜杠） */
export function systemEndpointBase(binding: SystemServerBinding): string {
  return binding.appId ? `/api/app/${encodeURIComponent(binding.appId)}` : "/api";
}

/** 把 base 与 `/system/...` 路径拼起来；只接受以 `/` 开头的路径，避免静默拼错 */
export function systemEndpoint(binding: SystemServerBinding, path: string): string {
  const base = systemEndpointBase(binding);
  if (!path.startsWith("/")) throw new Error(`系统端点路径必须以 / 开头：${path}`);
  return `${base}${path}`;
}
