/**
 * `modu cockpit --project <目录> [--port 5190] [--dist <目录>] [--api-only]`（N 卡 R2-B B1）
 *
 * 起的就是 `cockpitServer.startCockpitServer`：只听 127.0.0.1 的 sidecar。
 * 有 `--dist` 时顺带把构建好的前端一起 serve（单进程即可用）；没有则只提供 API，
 * 前端走 `npm run dev:cockpit`（Vite 代理 /api 到本进程）。
 *
 * 为什么不在这里做「自动执行 npm run dev」：CLI 里起子进程会换来一堆
 * 「端口被占」「Ctrl-C 没传到子进程」的问题，而开发期人本来就在终端里。
 */
import { existsSync } from "node:fs";
import path from "node:path";

import { startCockpitServer } from "./cockpitServer.ts";

export async function runCockpit(argv: string[]): Promise<number> {
  const flag = (name: string): string | undefined => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 ? argv[index + 1] : undefined;
  };

  const projectDir = path.resolve(flag("project") ?? process.cwd());
  if (!existsSync(path.join(projectDir, ".modu"))) {
    console.error(`不是项目目录（缺 ${path.join(projectDir, ".modu")}）`);
    console.error("用法：modu cockpit --project <项目目录> [--port 5190] [--dist <前端构建目录>] [--workbench <业务端地址>] [--api-only]");
    return 1;
  }

  const portFlag = flag("port");
  const port = portFlag ? Number(portFlag) : 5190;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`--port 不合法：${portFlag}`);
    return 1;
  }

  const apiOnly = argv.includes("--api-only");
  const distFlag = flag("dist");
  const distDir = apiOnly ? undefined : (distFlag ?? defaultDist(projectDir));
  const workbenchRaw = flag("workbench") ?? process.env.MODU_WORKBENCH_URL;
  let workbenchUrl: string | undefined;
  if (workbenchRaw) {
    try {
      const parsed = new URL(workbenchRaw);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("只接受 http(s)");
      workbenchUrl = parsed.toString().replace(/\/$/, "");
    } catch {
      console.error(`--workbench 不是合法 http(s) 地址：${workbenchRaw}`);
      return 1;
    }
  }

  const handle = await startCockpitServer({ projectDir, port, distDir, workbenchUrl });
  console.log(`驾驶舱 sidecar：${handle.url}`);
  console.log(`  项目：${projectDir}`);
  console.log(`  前端：${apiOnly ? "API-only（前端由 MESA Pro 提供）" : distDir ? `${distDir}（已构建）` : "未找到 dist —— 用 npm run dev:cockpit 起前端，或先 npm run build:cockpit"}`);
  console.log(`  业务端：${workbenchUrl ?? "未配置（加 --workbench <hub 地址> 才会显示「打开业务端」）"}`);
  console.log("  边界：只绑 127.0.0.1；只写 .modu/proposals/ 与 .modu/audit/；应用与回滚走 modu change");

  const shutdown = () => {
    void handle.close().then(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  // 常驻：等信号退出（与 `modu hub` 同形态）
  await new Promise<void>(() => {});
  return 0;
}

/** 找 `modu-cockpit/dist`：从项目目录往上找仓库根，找不到就返回 undefined */
function defaultDist(projectDir: string): string | undefined {
  let current = projectDir;
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = path.join(current, "modu-cockpit", "dist");
    if (existsSync(path.join(candidate, "index.html"))) return candidate;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}
