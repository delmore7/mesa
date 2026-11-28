/**
 * `modu env`：项目环境（UAT / 预发）的派生与登记（N 卡 R1.6）。
 *
 * 为什么需要这一层：用户要的是「改动能看到、能测试」，而不是「多一个写配置的 API」。
 * 这两件事不冲突——环境是**部署形态**（第二个目录、第二个库、第二个端口），
 * 发布是**晋升动作**（CLI 按 ChangeSet 回写）。驾驶舱文档 D6 禁的是后者。
 *
 * 为什么不能「同目录起第二个实例」：`apps.ts` 已经禁止两个应用指向同一个项目目录
 * （dataDir 冲突），而 `scheduler.lock` 落在 `<projectDir>/.modu/`（`runLock.ts`），
 * 两个实例会争同一把锁、定时任务重复触发。更致命的是**配置共享**——
 * 同一个 system.json，UAT 改了生产立刻改，等于没有门禁。
 *
 * 所以环境 = **派生目录**：复制配置，不复制数据。
 *   - 库独立：新目录有自己的 `.modu/.data/`（或按模板 DSN 派生 `<appId>` 库名）
 *   - appId 独立：`<id>-<name>`，多应用共库时的隔离靠它（见 `dsn.ts` 的理由）
 *   - 运行时状态不复制：`.data`（库）、`.backup`（备份）、`audit`、`proposals`、
 *     `.snapshots`、`scheduler.lock`——这些是「当前实例发生过什么」，不是配置
 *
 * ⚠️ 文件名必须是 `envs.ts`，不能叫 `env.ts`：同目录已有 `env.d.ts`（ambient 声明
 * `*?url` 与 `WebAssembly`）。TypeScript 遇到同名 `.ts` 与 `.d.ts` 会把后者排除出program，
 * 于是那些全局声明整段失效——症状是 `packages/core/src/mbel/kernel.ts` 报「找不到 wasm?url」
 * 和「Cannot find name 'WebAssembly'」，看起来像 mbel 坏了，实际是新增文件把 d.ts 顶掉了。
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { LOGIC_KINDS } from "./logicFiles.ts";

/** 环境名：既是目录后缀也是 appId 后缀，所以只允许小写安全字符 */
const ENV_NAME = /^[a-z][a-z0-9-]{0,30}$/;

/** 顶层配置文件（`.modu/*.json`）——按扩展名筛，新增配置文件自动跟着走 */
const CONFIG_FILE = /\.json$/;

/**
 * 配置目录（内容整体复制）。
 *
 * `tests` 为什么算配置：测试工件（`.modu/tests/external/*.test.json`）是可 git、可评审的
 * **声明**，不是「发生过的事」。驾驶舱的「规则与测试结果」与发布检查的「规则用例」都读它——
 * 不复制的话 UAT 的用例数是 0，发布检查在 UAT 恒红，那 UAT 就回答不了「这批改动能发布吗」。
 *
 * 四个逻辑键的**目录形态**（`.modu/rules/` 等，2026-11-20）同样必须跟着环境走：
 * 漏掉的后果不是报错而是「UAT 里零规则」——派生环境的规则闸门全部放行，比不隔离更危险。
 * 目录名与逻辑键同名，直接复用 `LOGIC_KINDS`（单一来源，别在这里再抄一份）。
 */
const CONFIG_DIRS = ["specs", "logic", "seeds", "tests", "scripts", "extensions", ...LOGIC_KINDS];

/**
 * 绝不复制的东西。
 *
 * 判据是「这是配置还是发生过的事」：
 * 配置（`.json`）随环境走，历史（data/backup/audit/proposals/lock）各自独立。
 * 复制 `.data` 的后果尤其严重：两个环境共用一份库，UAT 的试验数据直接进生产。
 */
const RUNTIME_ENTRIES = new Set([
  ".data",
  ".backup",
  ".snapshots",
  "audit",
  "proposals",
  "scheduler.lock",
  "envs.json", // 环境登记表本身不进环境：否则派生环境会有一份指向自己的清单
  ".serve.log",
  ".DS_Store",
]);

export interface EnvEntry {
  name: string;
  /** 绝对路径（本机事实；换机器后这个条目会被标成 missing） */
  dir: string;
  appId: string;
  createdAt: string;
}

export interface EnvRegistry {
  version: 1;
  envs: EnvEntry[];
}

export interface EnvCreateOptions {
  projectDir: string;
  name: string;
  /** 目标目录（缺省：`<项目目录>-<name>`，与源目录同级） */
  targetDir?: string;
  dryRun?: boolean;
  /** 目标目录已存在且非空时是否覆盖（默认拒绝） */
  force?: boolean;
  /**
   * 一次性派生（门禁 / 预览用）：**不读写 `envs.json`**、不做同名登记检查。
   * 目录由调用方给（通常 `mkdtemp`），用完由调用方删；派生语义与普通环境完全相同。
   * 为什么不登记：scratch 是一次性现场，登记表里留一条指向 `/tmp` 的条目只会让
   * `env list` / promote 认错目录。
   */
  scratch?: boolean;
}

export interface EnvCreateResult {
  ok: boolean;
  problems: string[];
  /** 新环境目录 */
  envDir?: string;
  /** 新环境的 appId */
  appId?: string;
  copied: string[];
  /** 有意跳过的运行时状态（打印出来，让人知道 UAT 是干净的） */
  skipped: string[];
}

function registryFile(projectDir: string): string {
  return path.join(projectDir, ".modu", "envs.json");
}

/** 读环境登记表（不存在即空表；坏文件报错而不是当成空——空表会让 create 覆盖同名条目） */
export function readEnvRegistry(projectDir: string): { registry: EnvRegistry; problems: string[] } {
  const file = registryFile(projectDir);
  if (!existsSync(file)) return { registry: { version: 1, envs: [] }, problems: [] };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<EnvRegistry>;
    const envs = Array.isArray(raw.envs) ? raw.envs.filter((entry): entry is EnvEntry =>
      Boolean(entry) && typeof entry.name === "string" && typeof entry.dir === "string" && typeof entry.appId === "string") : [];
    return { registry: { version: 1, envs }, problems: [] };
  } catch (error) {
    return {
      registry: { version: 1, envs: [] },
      problems: [`${file} 解析失败：${error instanceof Error ? error.message : String(error)}`],
    };
  }
}

function writeEnvRegistry(projectDir: string, registry: EnvRegistry): void {
  writeFileSync(registryFile(projectDir), `${JSON.stringify(registry, null, 2)}\n`, "utf8");
}

/** 读项目 id（与 `readProjectId` 同口径，但这里不 import server 模块以免带进原生绑定） */
function projectIdOf(projectDir: string): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(path.join(projectDir, ".modu", "project.json"), "utf8")) as { id?: unknown };
    return typeof manifest.id === "string" ? manifest.id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 从现有项目派生一个环境。
 *
 * 顺序纪律：先把要复制的东西**全部算出来**，再动磁盘。
 * 中途发现目标已存在就什么都不写——半成品环境比失败更难收拾
 * （它会出现在 `modu env list` 里，看起来像个能用的环境）。
 */
export function createEnv(options: EnvCreateOptions): EnvCreateResult {
  const projectDir = path.resolve(options.projectDir);
  const problems: string[] = [];
  const copied: string[] = [];
  const skipped: string[] = [];

  if (!existsSync(path.join(projectDir, ".modu"))) {
    return { ok: false, problems: [`不是项目目录（缺 ${path.join(projectDir, ".modu")}）`], copied, skipped };
  }
  if (!ENV_NAME.test(options.name)) {
    return {
      ok: false,
      problems: [
        `环境名不合法：${JSON.stringify(options.name)}`,
        "    只能用小写字母开头、小写字母/数字/连字符，最长 31 字符（它会成为目录后缀与 appId 后缀）",
      ],
      copied,
      skipped,
    };
  }

  const parentId = projectIdOf(projectDir);
  if (!parentId) {
    return { ok: false, problems: ["源项目缺 .modu/project.json 的 id，无法派生 appId"], copied, skipped };
  }
  const appId = `${parentId}-${options.name}`;
  const envDir = path.resolve(options.targetDir ?? path.join(path.dirname(projectDir), `${path.basename(projectDir)}-${options.name}`));

  if (envDir === projectDir) {
    return { ok: false, problems: ["目标目录与源目录相同：环境必须是**另一个目录**（同目录会共享配置与 scheduler.lock）"], copied, skipped };
  }

  /*
   * 登记表检查放在「目标目录是否存在」**之前**：已登记的同名环境一定对应一个非空目录，
   * 先查目录只会得到「目录已存在」，把真正的原因（这个名字已经用过）藏起来。
   * scratch 例外：一次性现场不读也不写登记表（目录在 /tmp，用完即删）。
   */
  let registry: EnvRegistry | undefined;
  if (!options.scratch) {
    const read = readEnvRegistry(projectDir);
    if (read.problems.length > 0) return { ok: false, problems: read.problems, copied, skipped };
    registry = read.registry;
    const registered = registry.envs.find((entry) => entry.name === options.name);
    if (registered) {
      return {
        ok: false,
        problems: [
          `环境 ${options.name} 已登记（${registered.dir}）`,
          "    换个名字，或先从这个环境复制出别的东西再把目录删掉——同名覆盖会让 promote 认错目录。",
        ],
        copied,
        skipped,
      };
    }
  }

  if (existsSync(envDir) && readdirSync(envDir).length > 0 && !options.force) {
    return {
      ok: false,
      problems: [`目标目录已存在且非空：${envDir}`, "    确认要覆盖请加 --force（会覆盖同名配置文件；不删目标目录里的其他内容）"],
      copied,
      skipped,
    };
  }

  const moduDir = path.join(projectDir, ".modu");
  const plan: Array<{ from: string; to: string; rel: string }> = [];
  for (const entry of readdirSync(moduDir)) {
    if (RUNTIME_ENTRIES.has(entry)) {
      skipped.push(entry);
      continue;
    }
    const from = path.join(moduDir, entry);
    const isDir = statSync(from).isDirectory();
    if (isDir) {
      if (!CONFIG_DIRS.includes(entry)) {
        /*
         * 旧布局 `.modu/pages/` 是唯一需要单独解释的一项：它**不是**「非配置」，
         * 而是「过时的配置位置」。说成「不是配置目录」会让人以为页面本来就不该跟着环境走，
         * 于是 UAT 上看到的页面与 prod 不一致却被当成正常。
         */
        skipped.push(
          entry === "pages"
            ? `${entry}/（旧布局：页面现在读 .modu/specs/，迁移后才会随环境走）`
            : `${entry}/（不是配置目录）`,
        );
        continue;
      }
      plan.push({ from, to: path.join(envDir, ".modu", entry), rel: `${entry}/` });
      continue;
    }
    if (!CONFIG_FILE.test(entry)) {
      skipped.push(`${entry}（非 .json）`);
      continue;
    }
    plan.push({ from, to: path.join(envDir, ".modu", entry), rel: entry });
  }

  if (options.dryRun) {
    return { ok: true, problems, envDir, appId, copied: plan.map((item) => item.rel), skipped };
  }

  for (const item of plan) {
    mkdirSync(path.dirname(item.to), { recursive: true });
    cpSync(item.from, item.to, { recursive: true, force: true });
    copied.push(item.rel);
  }

  /*
   * appId 必须改。
   * 不改的话两个环境在 `MODU_PG_DSN_TEMPLATE` 下会展开出**同一个库名**，
   * 于是「环境隔离」只剩目录隔离，数据照样串——比不隔离更危险，因为看起来隔离了。
   */
  const manifestFile = path.join(envDir, ".modu", "project.json");
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as Record<string, unknown>;
  manifest.id = appId;
  manifest.name = typeof manifest.name === "string" ? `${manifest.name}（${options.name}）` : appId;
  writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  if (registry) {
    registry.envs.push({ name: options.name, dir: envDir, appId, createdAt: new Date().toISOString() });
    writeEnvRegistry(projectDir, registry);
  }

  return { ok: true, problems, envDir, appId, copied, skipped };
}

export interface EnvListEntry extends EnvEntry {
  /** 目录还在不在（换机器/手工删过就会 missing） */
  exists: boolean;
  /**
   * 当前 DSN 模板下这个环境会用**哪个库名**（没配模板则 undefined → PGlite）。
   *
   * 只给库名，不给整条 DSN：`env list` 的输出会进日志与截图，
   * 而 DSN 里有口令。要完整连接串的人自己去看环境变量。
   */
  database?: string;
}

/** 从 DSN 里只取库名（不做完整解析：这里只要一个能人眼比对的标识） */
function databaseOf(dsn: string): string | undefined {
  try {
    const name = new URL(dsn).pathname.replace(/^\//, "");
    return name ? decodeURIComponent(name) : undefined;
  } catch {
    return undefined;
  }
}

/** 列出已登记的环境（只读：不创建、不修复） */
export function listEnvs(projectDir: string, env: NodeJS.ProcessEnv = process.env): { entries: EnvListEntry[]; problems: string[] } {
  const root = path.resolve(projectDir);
  const { registry, problems } = readEnvRegistry(root);
  const template = env.MODU_PG_DSN_TEMPLATE?.trim();
  const entries = registry.envs.map((entry) => ({
    ...entry,
    exists: existsSync(path.join(entry.dir, ".modu", "project.json")),
    database: template && template.includes("{app}") ? databaseOf(template.split("{app}").join(entry.appId)) : undefined,
  }));
  return { entries, problems };
}
