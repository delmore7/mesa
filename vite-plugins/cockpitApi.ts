/**
 * 把驾驶舱 sidecar 挂进 Vite 的中间件（N 卡 R2-B B1）。
 *
 * 为什么在 dev 里**不**用 proxy 指向一个独立进程：
 * 那样 `npm run dev:cockpit` 只会起前端，人看到「sidecar 没有运行」还得再开一个终端跑
 * `modu cockpit`，然后发现端口不对。这里直接把**同一个 handler** 挂在同源上：
 *
 *   - dev / preview：Vite 中间件（本文件），一次 `npm run dev:cockpit` 就够；
 *   - 产物态：`modu cockpit --dist modu-cockpit/dist`，同源同 handler。
 *
 * 两处共用 `createCockpitHandler`，所以「dev 能提交、打包后 404」这类分叉不会发生。
 *
 * 两个刻意的细节：
 *   1. **只接管 `/api/*`**：非 API 请求一律 `next()` 交回 Vite（否则 HTML/JS 会被
 *      sidecar 的静态分支吃掉，dev 直接白屏）；
 *   2. **不传 distDir**：dev 期静态资源归 Vite，传了反而会盖住它的 HMR 资源。
 *
 * 项目目录来源（按优先级）：`MODU_PROJECT_DIR` → `VITE_COCKPIT_PROJECT` → 当前工作目录。
 * 认错目录时驾驶舱顶部会把**绝对路径**打出来，这是刻意的：本机工具选错目录代价很大。
 */
import path from "node:path";

import type { Plugin, ViteDevServer } from "vite";

type Middleware = ViteDevServer["middlewares"];
type Handler = (request: never, response: never) => Promise<boolean>;

export function cockpitApi(projectDir: string): Plugin {
  let handler: Handler | undefined;

  const mount = (middlewares: Middleware): void => {
    middlewares.use((request, response, next) => {
      const url = request.url ?? "";
      // 只接管 API：其余交给 Vite（HMR、HTML、模块图都靠它）
      if (!url.startsWith("/api/")) {
        next();
        return;
      }
      void (async () => {
        if (!handler) {
          const { createCockpitHandler } = await import("../modu-server/src/cockpitServer.ts");
          handler = createCockpitHandler({ projectDir }) as unknown as Handler;
        }
        try {
          const handled = await (handler as unknown as (req: unknown, res: unknown) => Promise<boolean>)(request, response);
          if (!handled) next();
        } catch (error) {
          console.error("[modu-cockpit] API 处理失败：", error);
          if (!response.headersSent) {
            response.statusCode = 500;
            response.setHeader("content-type", "application/json; charset=utf-8");
            response.end(JSON.stringify({ ok: false, error: "INTERNAL", problems: [String(error)] }));
          } else {
            response.end();
          }
        }
      })();
    });
  };

  return {
    name: "modu-cockpit-api",
    configureServer(server) {
      // 明确打印绑定的项目目录：驾驶舱是「一个项目一个实例」，认错目录就全错
      console.log(`[modu-cockpit] 项目目录：${path.resolve(projectDir)}`);
      mount(server.middlewares);
    },
    configurePreviewServer(server) {
      mount(server.middlewares);
    },
  };
}
