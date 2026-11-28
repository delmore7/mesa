/**
 * 开发/预览服务器上的**只读 PostgREST fixture**（`/pgrest`）。
 *
 * 为什么需要：`appConfig.pgUrl` 的缺省值就是 `/pgrest`（同源相对路径）。
 * 以前两端 vite 代理的缺省目标是一个**客户生产环境** —— 框架不负责具体数据库
 * （AGENTS.md 铁律 6 精神），缺省值不该指向任何客户地址。
 *
 * 现在：
 *  - 配了 `VITE_PG_PROXY_TARGET` → 走真实反代（原有行为，实施方自己填）；
 *  - 没配 → 挂本 fixture：开发时 `/pgrest` 是可用的只读 PostgREST 子集，
 *    与 `verify:provider` 打的是**同一份** handler（协议不分叉）。
 *
 * 只读：非 GET/HEAD 一律 405（与平台只读铁律一致），不产生任何出网请求。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");

/**
 * fixture 是脚本目录里的 ESM 模块（与 verify:provider 共用同一实现）。
 * 顶层 await 导入：插件创建完成即已就绪，不存在「首个请求落到 SPA fallback」的竞态。
 */
const fixture = (await import(
  path.join(repoRoot, "scripts", "fixtures", "readonly-postgrest.mjs")
)) as {
  handleFixtureRequest: (
    req: import("node:http").IncomingMessage,
    res: import("node:http").ServerResponse,
  ) => void;
};

type Middleware = (
  req: import("node:http").IncomingMessage,
  res: import("node:http").ServerResponse,
  next: (error?: unknown) => void,
) => void;

/** 只拦截 /pgrest 前缀；其余请求交回 Vite（不注册路由，避免 connect 的前缀剥离差异） */
const handler: Middleware = (req, res, next) => {
  const url = req.url ?? "/";
  if (url !== "/pgrest" && !url.startsWith("/pgrest/") && !url.startsWith("/pgrest?")) {
    next();
    return;
  }
  fixture.handleFixtureRequest(req, res);
};

export function postgrestFixture(): Plugin {
  return {
    name: "modu:postgrest-fixture",
    configureServer(server) {
      server.middlewares.use(handler as never);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler as never);
    },
  };
}
