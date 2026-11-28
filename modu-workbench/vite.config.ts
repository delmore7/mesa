import path from "node:path";

import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

import { demoRestApi } from "../vite-plugins/demoRestApi.ts";
import { postgrestFixture } from "../vite-plugins/postgrestFixture.ts";
import { assertPortFree, resolveDevPort, resolvePreviewPort } from "../vite-plugins/ports.ts";

const here = import.meta.dirname;
const repoRoot = path.resolve(here, "..");
const coreRoot = path.resolve(repoRoot, "packages", "core", "src");

export default defineConfig(async ({ mode }) => {
  const env = loadEnv(mode, repoRoot, "");
  // 端口：workbench 固定 5189（studio 用 5188），两者不共享 VITE_PORT —— 见 vite-plugins/ports.ts
  const devPort = resolveDevPort("workbench", env);
  const previewPort = resolvePreviewPort("workbench", env);
  if (mode === "development") await assertPortFree("workbench", devPort);
  // 代理目标只从 .env 读（VITE_PG_PROXY_TARGET）；**不内置任何客户地址**——
  // 框架不负责具体数据库（AGENTS.md 铁律 6 精神：骨架不得寄生业务库）。
  // 未配置时不注册代理：/pgrest 走同源相对路径（本地 PostgREST 或 hub），
  // 远端 PostgREST 请在 studio「数据源」页显式添加（.modu/datasources.json）。
  const proxyTarget = env.VITE_PG_PROXY_TARGET || "";
  const proxyPath = env.VITE_PG_PROXY_PATH || "/pgrest";
  const proxy = proxyTarget
    ? {
        "/pgrest": { target: proxyTarget, changeOrigin: true, secure: true },
        "/rest/v1": {
          target: `${proxyTarget}${proxyPath}`,
          changeOrigin: true,
          secure: true,
          rewrite: (p: string) => p.replace(/^\/rest\/v1/, ""),
        },
      }
    : undefined;

  // 版次：MODU_EDITION=community 构建社区版（BUILD_EDITION 三元式死分支 → Rollup 丢企业码 chunk，
  // 见 docs/requirements/editions.md §4）。缺省 enterprise = 历史产物完全一致；社区版必须显式给 env，防手滑。
  const edition = env.MODU_EDITION === "community" ? "community" : "enterprise";

  return {
    base: env.VITE_BASE || "/",
    // 同 studio：.env 在仓库根，必须显式 envDir 才能进 import.meta.env
    envDir: repoRoot,
    // 端归属显式写死：workbench 段（与 studio 的 define 对称，避免依赖默认值）
    define: {
      "import.meta.env.VITE_SURFACE": JSON.stringify("workbench"),
      "import.meta.env.VITE_EDITION": JSON.stringify(edition),
    },
    plugins: [react(), demoRestApi(), ...(proxyTarget ? [] : [postgrestFixture()])],
    /**
     * 不要把 PGlite 预打包（`optimizeDeps.exclude`）。
     *
     * 为什么：dev 阶段 esbuild 预打包会把 `@electric-sql/pglite` 的入口搬到
     * `node_modules/.vite/deps/@electric-sql_pglite.js`，而它引用的 `pglite.wasm` /
     * `pglite.data` / `initdb.wasm` 用相对路径 `new URL('./pglite.wasm', import.meta.url)` 定位，
     * 结果拼成 `.vite/deps/pglite.wasm` —— **那个目录里没有这些资产**。
     * Vite 的 SPA 回退把请求当成页面导航返回 index.html（566 字节、text/html），
     * 于是浏览器报：
     *   `Invalid FS bundle size: 566 !== 6248509`
     *   `Failed to execute 'compile' on 'WebAssembly': Incorrect response MIME type. Expected 'application/wasm'.`
     * 表现是「系统管理页一直转圈」—— 构建版（Rollup 把资产当资源处理）反而正常，
     * 所以这个坑只在 `npm run dev:workbench` 下出现。
     */
    // wasm 资产显式纳入（business-logic.md §12.2）：MBEL 内核经 ?url 导入，
    // assetsInclude 保证 .wasm 不被当成未知类型（dev/preview 与 build 行为一致）
    assetsInclude: ["**/*.wasm"],
    optimizeDeps: { exclude: ["@electric-sql/pglite"] },
    resolve: {
      alias: {
        // 共享内核：直接指向源码（monorepo 内不做预构建，保持 HMR 与类型一致）
        "@modu/core": coreRoot,
        // casbin 内部 `import { Buffer } from "buffer"`；指到浏览器实现
        buffer: path.resolve(repoRoot, "node_modules", "buffer", "index.js"),
      },
    },
    // strictPort：被占用就失败，绝不静默顺延到下一个端口（那会让你打开旧服务/另一端的界面）
    // host 显式绑 IPv4 回环：缺省 "localhost" 在 macOS 只绑 ::1，127.0.0.1 会连不上（与 studio 同因）
    server: { port: devPort, strictPort: true, proxy, host: env.VITE_HOST || "127.0.0.1" },
    preview: { port: previewPort, strictPort: true, proxy, host: "127.0.0.1" },
    build: {
      // 社区版落 dist-community：不 clobber 标准 dist（verify:edition-build 两版都要断言）
      outDir: edition === "community" ? "dist-community" : "dist",
      // 生产 sourcemap 关闭（L146 阶段 1a）：map 是完整源码（原始 TS + 注释），随 dist 部署
      // 等于源码泄露（~18 MB）。dev 的 map 由 vite dev server 内联提供、不落 dist，调试不变；
      // 线上排障走日志与 chunk 级定位。静态层另有 isStaticBlocked 兜底（手滑部署带 map 的 dist）。
      sourcemap: false,
      rollupOptions: {
        input: {
          main: path.resolve(here, "index.html"),
          preview: path.resolve(here, "preview.html"),
        },
      },
    },
  };
});
