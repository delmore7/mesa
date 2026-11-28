/** serve 的运行态绑定（本机握手）：serve 起来后把「项目目录 → 服务 URL」写到临时目录，
 *  hub 读它来装配 `/__srv__` 反代目标。
 *
 *  为什么不用「猜端口」（曾经试过：没有配置就假定 127.0.0.1:5190，被 verify:hub 的
 *  「无任何配置 → 不注入（不猜地址）」判红，而且是真的危险——5190 上可能正跑着**别的**项目，
 *  猜错就是「打开的其实是另一个应用」）。
 *
 *  为什么用临时目录而不是项目的 `.modu/`：
 *    - 这是**本机运行态**，不是项目配置，不该进版本库、也不该跟着项目被拷到别的机器；
 *    - 项目目录里的运行态文件会让 `git status` 变脏（多项目共用一套 .gitignore 不现实）。
 *  路径 = `<tmp>/modu-serve-state/<项目真实路径的 sha1>.json`，只在本机、只对同路径的项目成立。
 *
 *  生命周期：serve 监听成功后写，进程退出时尽力删除；陈旧文件由 hub 侧按 pid 存活与 mtime 兜底。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** 本机运行态目录（与项目无关，全局一份）。 */
function stateDir(): string {
  return path.join(tmpdir(), "modu-serve-state");
}

/** 某个项目对应的状态文件路径（按项目真实路径的 sha1 命名）。 */
export function serveStatePath(projectDir: string): string {
  const key = createHash("sha1").update(path.resolve(projectDir)).digest("hex").slice(0, 16);
  return path.join(stateDir(), `${key}.json`);
}

export interface ServeState {
  /** 项目真实路径 */
  projectDir: string;
  /** serve 的可连地址（仅本机有意义） */
  url: string;
  /** 本次实例提供的应用 id；单应用时只有一个 */
  apps: string[];
  pid: number;
  startedAt: string;
}

/** 写运行态（serve 监听成功后调用）。失败只警告不拦启动——它只是给 hub 的便利。 */
export function writeServeState(state: ServeState): void {
  try {
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(serveStatePath(state.projectDir), `${JSON.stringify(state, null, 2)}\n`, "utf8");
  } catch (error) {
    console.warn(`[modu-server] 运行态写入失败（不影响服务）：${error instanceof Error ? error.message : String(error)}`);
  }
}

/** 删掉运行态（进程退出时调用；失败无所谓）。 */
export function clearServeState(projectDir: string): void {
  try {
    rmSync(serveStatePath(projectDir), { force: true });
  } catch {
    /* 退出路径上不抛 */
  }
}

/** 读运行态并校验「是不是活着的那一份」。返回 undefined = 没有或已陈旧。 */
export function readServeState(projectDir: string): ServeState | undefined {
  const file = serveStatePath(projectDir);
  if (!existsSync(file)) return undefined;
  let parsed: ServeState;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as ServeState;
  } catch {
    return undefined;
  }
  if (path.resolve(parsed.projectDir ?? "") !== path.resolve(projectDir)) return undefined;
  if (typeof parsed.url !== "string" || !/^https?:\/\//.test(parsed.url)) return undefined;
  // pid 存活判定：进程没了却留着文件（崩溃/强杀）时不能拿它当绑定
  if (Number.isInteger(parsed.pid) && parsed.pid > 0) {
    try {
      process.kill(parsed.pid, 0);
    } catch {
      return undefined;
    }
  }
  return parsed;
}
