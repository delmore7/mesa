/**
 * 端口的**单一事实源**（两端 vite.config.ts 共用）。
 *
 * 为什么要有这个文件：端口曾写在两端的 `vite.config.ts` 里、且都用 `VITE_PORT` 兜底，
 * 于是 `npm run dev:studio` 与 `npm run dev:workbench` 抢同一个 5188 ——
 * 后启动的那个会**静默顺延**到 5189，用户按文档打开 5188 看到的是**另一个端**的界面
 * （实测：改完 workbench 却一直看到配置台）。
 *
 * 两条约定：
 *  1. **两端各用各的端口**，不共享 `VITE_PORT`（那个变量两端读同一个 `.env`，必然撞）。
 *  2. `strictPort: true` —— 端口被占用时**启动即失败并明确报错**，绝不顺延。
 *     静默顺延比报错危险得多：它让"打开旧服务"这件事变得像"我的改动没生效"。
 */

/** 开发端口（各端互不干扰） */
export const DEV_PORTS = {
  studio: 5188,
  workbench: 5189,
  // 驾驶舱（N 卡 R2-B）：只读评审面，与业务台/配置台各占一个端口。
  // 它的 sidecar 默认在 5190（`modu cockpit --port 5190`），dev 走 vite 中间件同源挂载，不需要代理。
  cockpit: 5191,
} as const;

/** 预览端口：dev 端口 + 1000（保持既有习惯，且同样各端不同） */
export const PREVIEW_PORTS = {
  studio: 6188,
  workbench: 6189,
  cockpit: 6191,
} as const;

export type SurfaceName = keyof typeof DEV_PORTS;

/**
 * 解析实际端口。
 *
 * 允许用**按端区分的**环境变量覆盖（`VITE_PORT_STUDIO` / `VITE_PORT_WORKBENCH`），
 * 刻意**不支持**共用的 `VITE_PORT`：那正是本次要消除的冲突源。
 */
export function resolveDevPort(
  surface: SurfaceName,
  env: Record<string, string | undefined>,
): number {
  const key = `VITE_PORT_${surface.toUpperCase()}`;
  const raw = env[key];
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEV_PORTS[surface];
}

export function resolvePreviewPort(
  surface: SurfaceName,
  env: Record<string, string | undefined>,
): number {
  const key = `VITE_PREVIEW_PORT_${surface.toUpperCase()}`;
  const raw = env[key];
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : PREVIEW_PORTS[surface];
}

/** 端口占用时的可操作报错（vite 自己的报错只说 "Port is already in use"，不说该杀谁） */
export function portTakenHint(surface: SurfaceName, port: number): string {
  // 不再是「非 studio 即 studio」的两端二选一：端已经从 2 个变成 3 个
  const other = (Object.keys(DEV_PORTS) as SurfaceName[]).find((name) => name !== surface) ?? "studio";
  return [
    `[modu] ${surface} 的开发端口 ${port} 已被占用，启动中止（strictPort）。`,
    "",
    "为什么不去抢下一个端口：静默顺延会让你按文档打开端口时看到**另一个端**或旧服务，",
    "表现成「我的改动没生效」。这里宁可失败，也不让你打开错的页面。",
    "",
    "排查与处理：",
    `  lsof -nP -iTCP:${port} -sTCP:LISTEN     # 看谁占着`,
    `  kill -9 <PID>                           # 确认是本仓库的残留进程再杀`,
    "",
    `常见情况：上一次 ${surface} dev 没退干净；或你正开着 ${other}（它用 ${DEV_PORTS[other]}）。`,
  ].join("\n");
}

/**
 * 启动前探测端口（异步，绑定一个临时 server 看是否可用）。
 *
 * 为什么不用 vite 的 strictPort 报错就够了：vite 的报错发生在**配置解析之后、插件初始化之中**，
 * 输出里只有一句 "Port 5188 is already in use"，新手不知道该杀谁。这里提前给出可操作提示。
 * strictPort 仍然保留 —— 它是最后一道闸，防止探测与实际绑定之间被抢。
 */
export async function assertPortFree(
  surface: SurfaceName,
  port: number,
): Promise<void> {
  const net = await import("node:net");

  /**
   * 必须**逐个地址**探测：只试 `::` 会漏掉「只绑了 127.0.0.1」的进程（反之亦然）。
   *
   * 实测踩过：旧 studio 进程同时占着 `127.0.0.1:5188`(IPv4) 与 `[::1]:5188`(IPv6)，
   * 而单独 listen("::") 仍然成功（这台机器上 v6only 不是 1），于是探测误判为空闲，
   * 直到 vite 自己报 `Port 5188 is already in use` —— 用户拿不到可操作提示。
   * 探测是**尽力而为**，真正的闸仍是 `strictPort`；两者都要有。
   */
  const hosts = ["127.0.0.1", "::1"] as const;
  for (const host of hosts) {
    const taken = await new Promise<boolean>((resolve, reject) => {
      const probe = net.createServer();
      probe.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EADDRINUSE" || error.code === "EACCES") {
          resolve(true);
          return;
        }
        // 该地址族不受支持（如无 IPv6）→ 视为不占用，继续下一个
        if (error.code === "EAFNOSUPPORT" || error.code === "EADDRNOTAVAIL") {
          resolve(false);
          return;
        }
        reject(error);
      });
      probe.once("listening", () => probe.close(() => resolve(false)));
      probe.listen(port, host);
    });
    if (taken) {
      console.error(`\n${portTakenHint(surface, port)}\n`);
      throw new Error(`port ${port} unavailable on ${host}`);
    }
  }
}
