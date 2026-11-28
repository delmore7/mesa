import path from "node:path";

import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

import { cockpitApi } from "../vite-plugins/cockpitApi.ts";
import { assertPortFree, resolveDevPort, resolvePreviewPort } from "../vite-plugins/ports.ts";

const here = import.meta.dirname;
const repoRoot = path.resolve(here, "..");
const coreRoot = path.resolve(repoRoot, "packages", "core", "src");

/**
 * modu-cockpit：只读评审面（N 卡 R2-B）。
 *
 * 与另两端的根本差别：**它不装载低码运行时**。routes 里只有驾驶舱自己的六个面 + 变更评审，
 * 因此产物天然不含业务页面渲染器（不是靠条件编译裁掉的）。
 *
 * 项目目录：`MODU_PROJECT_DIR` 优先，其次 `VITE_COCKPIT_PROJECT`，最后是当前工作目录。
 * 想固定绑某个项目，在仓库根的 `.env` 里写 `VITE_COCKPIT_PROJECT=/abs/path/to/project`。
 */
export default defineConfig(async ({ mode }) => {
  const env = loadEnv(mode, repoRoot, "");
  const devPort = resolveDevPort("cockpit", env);
  const previewPort = resolvePreviewPort("cockpit", env);
  if (mode === "development") await assertPortFree("cockpit", devPort);

  const projectDir = env.MODU_PROJECT_DIR || env.VITE_COCKPIT_PROJECT || process.cwd();

  return {
    base: env.VITE_BASE || "/",
    envDir: repoRoot,
    define: {
      "import.meta.env.VITE_SURFACE": JSON.stringify("cockpit"),
      // 驾驶舱恒为完整版（评审面，独立产物不进 serve 二进制；editions.md §3.3）——
      // 显式写死，MODU_EDITION 对 cockpit 不生效，防止社区构建误裁评审面。
      "import.meta.env.VITE_EDITION": JSON.stringify("enterprise"),
    },
    plugins: [react(), cockpitApi(projectDir)],
    // 与另两端同一套设计令牌（core 的 styles.css + antd 主题变量）
    assetsInclude: ["**/*.wasm"],
    resolve: {
      alias: { "@modu/core": coreRoot },
    },
    server: { port: devPort, strictPort: true, host: env.VITE_HOST || "127.0.0.1" },
    preview: { port: previewPort, strictPort: true, host: "127.0.0.1" },
    // 生产 sourcemap 关闭（L146 阶段 1a，与 workbench 同款理由：map 是完整源码，随 dist 部署
    // 等于泄露；cockpit 是独立产物不进二进制，但评审面同样不该把源码挂在静态目录里）
    build: { outDir: "dist", sourcemap: false },
  };
});
