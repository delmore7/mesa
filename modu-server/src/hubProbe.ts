/**
 * hub 的零配置兜底：**探测 + 校验身份**，而不是「猜端口」。
 *
 * 背景：`modu new` 刚建的项目没有 `server` 字段，启动器清单也不会为它登记；
 * hub 因此拿不到后端起址，workbench 会退回「本地项目模式」，系统管理页要求人记 `?server=`。
 *
 * 为什么不能直接默认 127.0.0.1:5190：5190 上可能正跑着**别的**项目（本机就有这种情况），
 * 猜错的表现是「打开的是另一个应用的数据」。所以先探测，再**校验**：
 * 只有 `/health` 回报的 projectId/apps 与本案 `.modu/project.json` 的 id 一致才采用。
 *
 * 探测失败/不匹配一律放弃（不注入、不用本地模式以外的假设），与 verify:hub 的
 * 「无任何配置 → 不注入」红线一致：那条红线的意图是「不猜」，这里做的是「验」。
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** 从 `--project` / `MODU_PROJECT_DIR` 解析项目目录（hub 只需要它）。 */
function projectDirOf(argv: string[]): string | undefined {
  const index = argv.indexOf("--project");
  const fromFlag = index >= 0 ? argv[index + 1] : undefined;
  const value = fromFlag && !fromFlag.startsWith("--") ? fromFlag : process.env.MODU_PROJECT_DIR;
  return value ? path.resolve(value) : undefined;
}

/** 读项目 id（`.modu/project.json` 的 id）。 */
function projectIdOf(dir: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path.join(dir, ".modu", "project.json"), "utf8")) as { id?: unknown };
    return typeof parsed.id === "string" && parsed.id ? parsed.id : undefined;
  } catch {
    return undefined;
  }
}

export interface ProbeResult {
  url: string;
  projectId: string;
}

/**
 * 探测本机 serve 并校验它确实服务于本项目。
 * @param projectDir - 本项目目录。
 * @param port - 候选端口（serve 的端口约定，缺省 5190）。
 * @param timeoutMs - 单次探测上限（默认 400ms：本机回环，慢就不是它）。
 * @returns 校验通过的地址；否则 undefined。
 */
export async function probeServeForProject(projectDir: string, port: number, timeoutMs = 400): Promise<ProbeResult | undefined> {
  const id = projectIdOf(projectDir);
  if (!id) return undefined;
  const url = `http://127.0.0.1:${port}`;
  try {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return undefined;
    const health = (await response.json()) as { projectId?: unknown; apps?: unknown; appId?: unknown };
    const apps = Array.isArray(health.apps) ? health.apps.filter((item): item is string => typeof item === "string") : [];
    const matches = health.projectId === id || health.appId === id || apps.includes(id);
    return matches ? { url, projectId: id } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 在 `startHub` 之前调用：没有显式绑定、但本机确实在跑本项目时，把地址作为 `--server` 传给 hub。
 * 只在本机回环上验证，不写进页面（hub 注入给浏览器的仍是相对路径 `/__srv__`）。
 */
export async function autoDetectHubServer(argv: string[]): Promise<void> {
  // 显式来源优先，一个都不抢
  if (argv.includes("--server") || (process.env.MODU_HUB_SERVER ?? "").trim() !== "") return;
  const dir = projectDirOf(argv);
  if (!dir || !existsSync(path.join(dir, ".modu", "project.json"))) return;
  const port = Number(process.env.VITE_PORT_SERVER) || 5190;
  const probed = await probeServeForProject(dir, port);
  if (!probed) return;
  argv.push("--server", probed.url);
  console.log(`[modu-hub] 未配置后端，探测到本机 ${probed.url} 正服务本项目（projectId=${probed.projectId}），按 --server 使用`);
}
