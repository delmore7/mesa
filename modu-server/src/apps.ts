/**
 * 多应用注册表（`modu serve` 的单进程多项目形态）。
 *
 * 设计要点：
 *  - **一个应用 = 一个 `CommandService` 实例**：各自的项目库、执行器、集成执行器、调度器、
 *    参数表、IAM。任何一个都不共享——共享就会串库/串 token（多应用隔离的底线）。
 *  - **进程级共享的只有 MBEL wasm 内核**（同一份产物、同一 sha256，设计意图就是共享）。
 *  - 应用来源两种：`MODU_APPS`（`<id>=<dir>` 逗号分隔）用于快速起多个；
 *    `MODU_APPS_FILE`（JSON 清单，与 `scripts/modu-apps.mjs` 同一格式）用于正式部署。
 *  - 路由：`/api/app/<appId>/...` 显式指定；单应用时旧路径 `/api/...` 仍然可用（向后兼容）。
 *
 * 为什么不做「一个进程一个应用、靠 systemd 起 N 份」：那是可行的部署形态（`npm run apps`），
 * 但内存/wasm 会重复 N 份，且版本升级要逐个重启。多应用进程是同一个框架的另一种装配方式。
 */
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { CommandService } from "./logicService.ts";
import { dsnForApp, dsnProblems } from "./dsn.ts";
import {
  acquireDataLock,
  dataLockHint,
  describeHolder,
  resolveDataLockPath,
  type DataLockHandle,
} from "./dataLock.ts";

/**
 * DSN 派生与自检在 `dsn.ts`（纯函数，可脱离原生绑定单测）；这里转发，保持既有 import 路径可用。
 */
export { dsnForApp, dsnProblems };

export interface AppEntry {
  /** 应用 id（URL 里用，必须 url-safe） */
  id: string;
  /** 项目目录（必须含 .modu/project.json） */
  dir: string;
  /** 数据目录（缺省 `<dir>/.modu/.data`）；同一后端承载多应用时必须各不相同 */
  dataDir?: string;
  note?: string;
}

export interface AppHandle {
  entry: AppEntry;
  service: CommandService;
  /**
   * 数据目录独占锁（DSN 模式为 undefined：真 PG 不碰本地数据目录，也不需要这把锁）。
   *
   * 关停时必须 `release()`（`closeApps` / `stopApps` 统一做）：留着锁会让下次启动
   * 等到 pid 探活判定为陈旧才敢起——虽然能起来，但每次都白等一次探活。
   */
  dataLock?: DataLockHandle;
}

const APP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** 校验一个应用条目；返回错误列表（空数组 = 通过） */
export function validateAppEntry(entry: AppEntry, seen: { ids: Set<string>; dirs: Set<string>; dataDirs: Set<string> }): string[] {
  const problems: string[] = [];
  if (!entry.id || !APP_ID_RE.test(entry.id)) {
    problems.push(`应用 id 非法：${entry.id ?? "(空)"}（只允许小写字母/数字/下划线/短横，且以字母数字开头）`);
  } else if (seen.ids.has(entry.id)) {
    problems.push(`应用 id 重复：${entry.id}`);
  }
  if (!entry.dir || !path.isAbsolute(entry.dir)) {
    problems.push(`应用 ${entry.id} 的 dir 必须是绝对路径：${entry.dir ?? "(空)"}`);
  } else if (!existsSync(path.join(entry.dir, ".modu", "project.json"))) {
    problems.push(`应用 ${entry.id} 的目录里没有 .modu/project.json：${entry.dir}`);
  }

  const resolvedDir = entry.dir ? path.resolve(entry.dir) : "";
  if (resolvedDir && seen.dirs.has(resolvedDir)) {
    problems.push(`两个应用指向同一个项目目录：${resolvedDir}`);
  }
  const resolvedData = dataDirOf(entry);
  if (resolvedData && seen.dataDirs.has(resolvedData)) {
    problems.push(`两个应用共用同一个数据目录：${resolvedData}（PGlite 同目录双开会死锁）`);
  }

  if (problems.length === 0) {
    seen.ids.add(entry.id);
    seen.dirs.add(resolvedDir);
    if (resolvedData) seen.dataDirs.add(resolvedData);
  }
  return problems;
}

export function dataDirOf(entry: AppEntry): string {
  return entry.dataDir ? path.resolve(entry.dataDir) : path.resolve(entry.dir, ".modu", ".data");
}

/**
 * 解析应用清单。来源优先序：
 *   ① `MODU_APPS_FILE`（JSON，`{apps:[{app,dir,serve:{...}}]}` 或 `[{app,dir}]`）
 *   ② `MODU_APPS`（`trend=/a/trend,shop=/b/shop`）
 *   ③ `MODU_PROJECT_DIR`（单应用，id 取 project.json 的 id）
 */
export function resolveApps(env: NodeJS.ProcessEnv = process.env): { apps: AppEntry[]; source: string } {
  const fromFile = env.MODU_APPS_FILE;
  if (fromFile) {
    if (!existsSync(fromFile)) {
      throw new Error(`MODU_APPS_FILE 指向的清单不存在：${fromFile}`);
    }
    const raw = JSON.parse(readFileSync(fromFile, "utf8")) as unknown;
    const list = Array.isArray(raw) ? raw : ((raw as { apps?: unknown[] }).apps ?? []);
    const apps = (list as Array<Record<string, unknown>>).map((item) => {
      const dir = typeof item.dir === "string" ? item.dir : "";
      const id = typeof item.app === "string" ? item.app : path.basename(dir);
      const serve = item.serve as { dataDir?: string } | undefined;
      return {
        id,
        dir,
        ...(typeof serve?.dataDir === "string" ? { dataDir: serve.dataDir } : {}),
        ...(typeof item.note === "string" ? { note: item.note } : {}),
      } satisfies AppEntry;
    });
    return { apps, source: `MODU_APPS_FILE=${fromFile}` };
  }

  const inline = env.MODU_APPS;
  if (inline) {
    const apps = inline
      .split(",")
      .map((pair) => pair.trim())
      .filter(Boolean)
      .map((pair) => {
        const index = pair.indexOf("=");
        if (index <= 0) throw new Error(`MODU_APPS 条目格式应为 <id>=<绝对路径>：${pair}`);
        return { id: pair.slice(0, index).trim(), dir: pair.slice(index + 1).trim() };
      });
    return { apps, source: `MODU_APPS=${inline}` };
  }

  const single = env.MODU_PROJECT_DIR;
  if (single) {
    let id = path.basename(single);
    try {
      const project = JSON.parse(readFileSync(path.join(single, ".modu", "project.json"), "utf8")) as { id?: string };
      if (typeof project.id === "string" && project.id) id = project.id;
    } catch {
      /* 目录没有 project.json 时由 validateAppEntry 报错 */
    }
    return { apps: [{ id, dir: single }], source: `MODU_PROJECT_DIR=${single}` };
  }

  return { apps: [], source: "(未配置：无 MODU_APPS_FILE / MODU_APPS / MODU_PROJECT_DIR)" };
}

/**
 * 启动所有应用。任一应用启动失败 → 整体失败（不半启动）。
 *
 * 为什么不容忍部分失败：半个集群里「某个应用悄悄没起来」比直接失败更难查，
 * 而且命令路由会表现为 404，看起来像权限问题。
 */
export async function startApps(
  apps: AppEntry[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ handles: Map<string, AppHandle>; problems: string[] }> {
  const handles = new Map<string, AppHandle>();
  const problems: string[] = [];
  const seen = { ids: new Set<string>(), dirs: new Set<string>(), dataDirs: new Set<string>() };

  for (const entry of apps) {
    problems.push(...validateAppEntry(entry, seen));
  }
  // DSN 配置错了就不启动：库里已经串了的数据无法靠重试修回来
  problems.push(...dsnProblems(apps, env));
  if (problems.length > 0) return { handles, problems };

  for (const entry of apps) {
    const projectDataDir = dataDirOf(entry);
    const dsn = dsnForApp(entry.id, env);
    /*
     * 数据目录独占锁（dataLock.ts）：两个进程同时**冷启动**同一个 PGlite 目录会把库写坏，
     * 且坏后只能删掉重建——所以这里不是「第二个实例降级运行」，而是拒绝启动。
     *
     * DSN 模式跳过：真 PG 不碰本地数据目录，天然支持多实例（那才是多实例的正确做法）。
     * 锁按**数据目录**取（不是项目目录）：不同项目目录配了同一个 dataDir 同样会互相写坏。
     */
    let dataLock: DataLockHandle | undefined;
    if (!dsn) {
      const lockPath = resolveDataLockPath(projectDataDir, env.MODU_DATA_LOCK);
      if (lockPath !== null) {
        const acquired = await acquireDataLock(lockPath, { appId: entry.id, projectDir: entry.dir });
        if (!acquired.ok) {
          // 多行是为了让 main 的 `  - ` 前缀下面每一行都对齐（排障时一眼能读完）
          problems.push(
            `应用 ${entry.id} 的数据目录已被占用：${describeHolder(acquired.holder)}\n`
            + dataLockHint(lockPath, acquired.reason).split("\n").map((line) => `    ${line}`).join("\n"),
          );
          break;
        }
        dataLock = acquired.handle;
        console.log(`[modu-server] ${entry.id} 数据目录独占锁已获取（${lockPath}，pid ${dataLock.pid}）`);
      }
    }
    // PGlite 的 dataDir 不会自建父目录；这里先把目录备好（锁已到手，建目录安全）
    // dual（缺省）：system/ 与 app/ 两级；B1 single：只备根目录，一实例三段逻辑 schema
    const singleLayout = process.env.MODU_STORAGE_LAYOUT === "single";
    if (singleLayout) {
      mkdirSync(projectDataDir, { recursive: true });
    } else {
      mkdirSync(path.join(projectDataDir, "system"), { recursive: true });
      mkdirSync(path.join(projectDataDir, "app"), { recursive: true });
    }
    let service: Awaited<ReturnType<typeof CommandService.create>>;
    try {
      service = await CommandService.create({
        projectDir: entry.dir,
        /**
         * dual（缺省）：`dataDir` 是**骨架库**（modu_cmd_entity/modu_param/audit/outbox），
         * `projectDataDir` 是**项目库**（modu_app.* 业务表）。两者必须是不同目录：
         * 指向同一处会让两个 PGlite 实例抢同一个 dataDir，后开的覆盖先建的 schema。
         * DSN 模式下两者都走真 PG（`dsn`），目录参数不参与。
         * B1 single：两者都传根目录——logicService 只开**一个**共享 PGlite 实例
         * （三段逻辑 schema `modu_sys` 前缀表 / `modu_rt` / `modu_app` 同库），不再开第二实例。
         */
        dataDir: singleLayout ? projectDataDir : path.join(projectDataDir, "system"),
        projectDataDir: singleLayout ? projectDataDir : path.join(projectDataDir, "app"),
        ...(dsn ? { dsn } : {}),
        env,
        appId: entry.id,
      });
    } catch (error: unknown) {
      // 开库/加载插件失败都别留着锁：否则一次配置错误会让下次启动也起不来（锁是进程级凭据，人看不出）
      await dataLock?.release();
      /*
       * 转成「启动自检未通过」而不是裸栈：插件加载错误（PLUGIN_*）是多行说明，
       * 裸栈会被 `  - ` 前缀以外的东西打断，排障反而读不出是哪条清单/哪个文件。
       */
      const code = (error as { code?: string }).code;
      const message = error instanceof Error ? error.message : String(error);
      problems.push(
        `应用 ${entry.id} 启动失败${code ? `（${code}）` : ""}：\n` +
          message.split("\n").map((line) => `    ${line}`).join("\n"),
      );
      break;
    }
    handles.set(entry.id, { entry, service, ...(dataLock ? { dataLock } : {}) });
  }
  if (problems.length > 0) {
    // 已经开起来的库与已经拿到的锁都要收：调用方（main）只会打印后退出，不替我们关
    await stopApps(handles);
  }
  return { handles, problems };
}

export async function stopApps(handles: Map<string, AppHandle>): Promise<void> {
  for (const [, handle] of handles) {
    try {
      await closeHandle(handle);
    } catch {
      /* 关停尽力而为：一个应用关失败不应阻断其它应用的关停 */
    }
  }
  handles.clear();
}

// ---------------------------------------------------------------- 热加载（M.registry）

/**
 * 清单文件指纹：内容 + mtime。
 *
 * 为什么不用轮询目录：清单是**唯一**的应用注册源（与 `npm run apps` 同一格式），
 * 盯它一个文件就够；轮询目录会把「目录里多了个文件夹」误当成新应用。
 */
export function manifestFingerprint(file: string): string | null {
  try {
    const stat = statSync(file);
    // 内容 + mtime + size：内容相同但被重写（touch）也算变更，便于运维强制重载
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

export interface ReloadPlan {
  /** 需要新增的应用 */
  added: AppEntry[];
  /** 需要移除的应用 id */
  removed: string[];
  /** 定义发生变化（dir/dataDir 变了）的应用：先停后起 */
  changed: AppEntry[];
  /** 应用 id 不变、定义不变：复用现有实例 */
  unchanged: string[];
  /** 新清单本身是否合法 */
  problems: string[];
}

/**
 * 比对「当前运行的应用」与「清单里的应用」，产出重载计划（**纯函数，不碰进程**）。
 *
 * 关键设计：**只重启变化的应用**。
 * 全量重启会把没变的应用的连接/调度一起打断——运维改一个应用，其它应用全部抖一下，
 * 那是事故放大器，不是热加载。
 */
export function planReload(current: Map<string, AppHandle>, next: AppEntry[]): ReloadPlan {
  const seen = { ids: new Set<string>(), dirs: new Set<string>(), dataDirs: new Set<string>() };
  const problems: string[] = [];
  for (const entry of next) problems.push(...validateAppEntry(entry, seen));

  const plan: ReloadPlan = { added: [], removed: [], changed: [], unchanged: [], problems };
  if (problems.length > 0) return plan;

  const nextById = new Map(next.map((entry) => [entry.id, entry]));
  for (const [id, handle] of current) {
    const entry = nextById.get(id);
    if (!entry) {
      plan.removed.push(id);
      continue;
    }
    const dirChanged = path.resolve(entry.dir) !== path.resolve(handle.entry.dir);
    const dataChanged = dataDirOf(entry) !== dataDirOf(handle.entry);
    if (dirChanged || dataChanged) plan.changed.push(entry);
    else plan.unchanged.push(id);
  }
  for (const entry of next) {
    if (!current.has(entry.id)) plan.added.push(entry);
  }
  return plan;
}

export interface ReloadResult {
  plan: ReloadPlan;
  /** 实际动作（给管理 API / 日志用） */
  actions: Array<{ id: string; action: "added" | "removed" | "restarted" }>;
  problems: string[];
}

/**
 * 执行重载计划：**先校验、再动手**，且单个应用失败不牵连其它应用。
 *
 * 顺序刻意是「先停旧的、再起新的」而不是反过来：同一个 dataDir 上开第二个 PGlite
 * 会等锁（见 `dataDirOf` 的注释），先起后停必然死锁。
 *
 * 失败语义：某个应用起不来 → 记进 problems，**其余应用照常**。
 * 这与冷启动的「任一失败即整体拒绝」不同：热加载时进程里已经有健康的应用在服务，
 * 为一个新应用把整进程打挂是更坏的结果。调用方（管理 API）据 problems 报 422。
 */
export async function applyReload(
  handles: Map<string, AppHandle>,
  plan: ReloadPlan,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReloadResult> {
  const actions: ReloadResult["actions"] = [];
  const problems: string[] = [];
  if (plan.problems.length > 0) return { plan, actions, problems: [...plan.problems] };

  // 1. 移除（含将要「变化」的旧实例）：先停，腾出 dataDir
  for (const id of plan.removed) {
    const handle = handles.get(id);
    handles.delete(id);
    if (handle) await closeHandle(handle);
    actions.push({ id, action: "removed" });
  }

  // 2. 重启变化的
  for (const entry of plan.changed) {
    const handle = handles.get(entry.id);
    handles.delete(entry.id);
    if (handle) await closeHandle(handle);
    const started = await startApps([entry], env);
    if (started.problems.length > 0) {
      problems.push(...started.problems);
      continue;
    }
    const next = started.handles.get(entry.id);
    if (next) {
      handles.set(entry.id, next);
      actions.push({ id: entry.id, action: "restarted" });
    }
  }

  // 3. 新增
  for (const entry of plan.added) {
    const started = await startApps([entry], env);
    if (started.problems.length > 0) {
      problems.push(...started.problems);
      continue;
    }
    const next = started.handles.get(entry.id);
    if (next) {
      handles.set(entry.id, next);
      actions.push({ id: entry.id, action: "added" });
    }
  }

  return { plan, actions, problems };
}

async function closeHandle(handle: AppHandle): Promise<void> {
  try {
    handle.service.scheduler.stop();
    await handle.service.close();
  } catch {
    /* 关停尽力而为 */
  }
  /*
   * 锁在库关掉**之后**才放：反过来会让下一个实例立刻拿走锁、开始初始化，
   * 而我们还在写最后几页 WAL——那正是这把锁要防的事。
   */
  await handle.dataLock?.release().catch(() => false);
}
