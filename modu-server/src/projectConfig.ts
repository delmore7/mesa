/**
 * 项目配置快照（只读）：hub 与 serve 共用同一份读取实现。
 *
 * 为什么抽出来：前端与后端分开部署时，`?server=` 指向 serve，配置也要从同一个实例取
 * （req-20261101-distributed-app-binding §4.1）。两边各自实现一份迟早漂移。
 *
 * 纪律（窄例外 4，原样保留）：
 *  - 只读 `.modu/`，不写任何文件；
 *  - **绝不携带凭据**：iam.json 的 passwordHash/session 在这里剥掉，剥了要告警（不是静默）；
 *  - 坏文件不炸服务：跳过并告警，形状交给浏览器侧兜底。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

import { formatDateValue } from "@modu/core/logic/dateFormat.ts";

type Json = Record<string, unknown>;

export function readJson<T>(dir: string, name: string, fallback: T): T {
  const file = path.join(dir, name);
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return fallback; // 坏文件不炸服务
  }
}

export function readSpecs(moduDir: string): Array<{ id: string }> {
  const dir = path.join(moduDir, "specs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .flatMap((file): Array<{ id: string }> => {
      try {
        const spec = JSON.parse(readFileSync(path.join(dir, file), "utf8")) as { id?: unknown };
        return spec && typeof spec.id === "string" ? [spec as { id: string }] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * IAM 授权数据（`.modu/iam.json`，studio-scope.md §1b 凭据模型）。
 * 铁纪律：载荷**绝不携带口令材料** —— 这里剥掉 passwordHash/session 并告警。
 */
function readIam(moduDir: string): Json | undefined {
  return sanitizeIamValue(readJson<unknown>(moduDir, "iam.json", undefined));
}

/**
 * 剥掉 IAM 载荷里的凭据字段（file / db 两个数据源共用同一道出口）。
 *
 * 为什么 export：db 模式下 `/__modu/config` 的 iam 来自运行中的加载器快照，
 * 而不是 `readIam` 读文件——但「凭据不出门」这条纪律必须同一份实现，
 * 不能因为换了数据源就在第二个出口漏掉 passwordHash/session 剥离。
 */
export function sanitizeIamValue(raw: unknown): Json | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const { session, ...auth } = raw as Json;
  const parts: string[] = [];
  if (session !== undefined) parts.push("session");
  if (Array.isArray(auth.users)) {
    auth.users = (auth.users as unknown[]).map((user) => {
      if (user && typeof user === "object" && "passwordHash" in user) {
        const { passwordHash, ...rest } = user as Json;
        parts.push(`用户 ${String(rest.username ?? "?")} 的 passwordHash`);
        return rest;
      }
      return user;
    });
  } else {
    return undefined; // 没有 users 数组视为形状不合法，交回浏览器侧种子
  }
  if (parts.length > 0) {
    console.warn(`[modu] IAM 载荷混入凭据字段并已剥离（${parts.join("、")}）`);
  }
  return auth;
}

/** 种子目录聚合：{ "<table>": 行[] }（坏文件跳过并告警，不炸服务） */
function readSeeds(moduDir: string): Record<string, unknown[]> {
  const dir = path.join(moduDir, "seeds");
  if (!existsSync(dir)) return {};
  const out: Record<string, unknown[]> = {};
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(readFileSync(path.join(dir, file), "utf8")) as unknown;
      if (Array.isArray(parsed)) out[file.replace(/\.json$/, "")] = parsed;
    } catch {
      console.warn(`[modu] 种子文件解析失败，已跳过：seeds/${file}`);
    }
  }
  return out;
}

/** 项目 id（`.modu/project.json` 的 id；读不到返回 undefined，不拿目录名冒充） */
export function readProjectId(moduDir: string): string | undefined {
  const manifest = readJson<{ id?: unknown } | undefined>(moduDir, "project.json", undefined);
  return manifest && typeof manifest.id === "string" ? manifest.id : undefined;
}

/**
 * 项目 auth 档位（AGENTS.md 铁律 2 v2.11 ③；与浏览器 parseManifest 同口径）：
 * 缺省 / 非法值 ≡ `org`（最保守）。mtime 缓存：管理面端点每请求读一次，
 * 不能为它把 manifest 变成启动期一次性快照（改档位重载是合法运维动作）。
 */
const AUTH_TIERS = ["none", "password", "org"] as const;
export type ProjectAuthTier = (typeof AUTH_TIERS)[number];

const tierCache = new Map<string, { mtimeMs: number; tier: ProjectAuthTier }>();

export function readProjectAuthTier(moduDir: string): ProjectAuthTier {
  const file = path.join(moduDir, "project.json");
  let mtimeMs = 0;
  try {
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    return "org"; // 没有 manifest ≡ org（最保守；档位放行只认显式声明）
  }
  const cached = tierCache.get(file);
  if (cached && cached.mtimeMs === mtimeMs) return cached.tier;
  const manifest = readJson<{ auth?: unknown } | undefined>(moduDir, "project.json", undefined);
  const tier: ProjectAuthTier =
    manifest && AUTH_TIERS.includes(manifest.auth as never) ? (manifest.auth as ProjectAuthTier) : "org";
  tierCache.set(file, { mtimeMs, tier });
  return tier;
}

/**
 * 业务时区（`project.json#timeZone`，IANA 名）。
 *
 * 与 `auth`/`iam` 同一条纪律：配置随项目目录走，不进启动参数——换机器/换容器不改命令行。
 * 与 `auth` 的容错口径**不同**：档位非法可以回最保守的 `org`，时区非法没有「保守值」可回
 * （回进程本地正是这条配置要消灭的 bug），所以 `problem` 由调用方 fail-closed 拒绝启动；
 * `modu check --project` 也会以 error 报出来（validateManifest）。
 */
export interface ProjectTimeZoneConfig {
  /** 声明的 IANA 时区；未声明 = undefined（执行器按进程本地日期兜底，存量行为不变） */
  timeZone?: string;
  problem?: string;
}

export function readProjectTimeZone(moduDir: string): ProjectTimeZoneConfig {
  const manifest = readJson<Json | undefined>(moduDir, "project.json", undefined);
  const raw = manifest?.timeZone;
  if (raw === undefined || raw === null || raw === "") return {};
  if (typeof raw !== "string") {
    return { problem: `project.json 的 timeZone 必须是 IANA 时区名字符串（收到 ${JSON.stringify(raw)}）` };
  }
  const timeZone = raw.trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    return { problem: `project.json 的 timeZone 非法：${timeZone}（必须是 IANA 时区名，如 Asia/Shanghai）` };
  }
  return { timeZone };
}

/**
 * 业务「今天」（`YYYY-MM-DD`）。
 *
 * `timeZone` 缺省时与执行器原来的 `$today` 完全同口径（进程本地日期）——存量项目零变化；
 * 显式配置时按该 IANA 时区取。容器以 UTC 跑、业务日却是 Asia/Shanghai 时，这是唯一
 * 能让「发号日期 / 台账 found_at / 规则里的今天」落在同一自然日的开关。
 */
export function businessTodayOf(timeZone: string | undefined, now: number = Date.now()): string {
  return formatDateValue({ from: now, ...(timeZone === undefined ? {} : { tz: timeZone }) }) ?? "";
}

/** 项目配置快照（workbench 启动期一次拉取）。`moduDir` = `<项目>/.modu`。 */
export function readProjectConfig(moduDir: string): Json {
  return {
    project: readJson<Json | undefined>(moduDir, "project.json", undefined),
    pages: readSpecs(moduDir),
    menus: readJson<unknown[]>(moduDir, "menus.json", []),
    datasources: readJson<unknown[]>(moduDir, "datasources.json", []),
    resources: readJson<unknown[]>(moduDir, "resources.json", []),
    // 系统管理骨架声明（不含口令；用户/角色/字典运行时数据在浏览器 PGlite）
    system: readJson<Json | undefined>(moduDir, "system.json", undefined),
    // 项目模型 DSL 声明（表结构本体在项目 PGlite 的 modu_app schema）
    models: readJson<unknown[]>(moduDir, "models.json", []),
    // 模型种子（workbench 启动期表空时铺底）
    seeds: readSeeds(moduDir),
    // 页面文案词典（P2 i18n v1）：workbench 启动时合并进每页 spec.labels
    i18n: readJson<Record<string, string> | undefined>(moduDir, "i18n.json", undefined),
    // IAM 授权数据（无凭据）
    iam: readIam(moduDir),
    // 主题（只读透传；坏形状回默认）
    theme: readJson<Json | undefined>(moduDir, "theme.json", undefined),
  };
}

// ---------------------------------------------------------------- IAM 数据源（file | db）

/**
 * IAM 授权数据源（docs/requirements/iam-dual-source.md §3.1）。
 *
 * 配置从项目走（`project.json#iam`），不进启动命令——与 `project.json#server` 同一条纪律：
 * 换机器/换容器不改启动参数，配置随项目目录走。
 *   - `source` 缺省 `file`：不写 `iam` 段的存量项目**行为完全不变**（纯增量）；
 *   - `dsnRef` **只写环境变量名**，值从环境注入（project.json 进 git 不带密钥）；
 *   - `pollMs` 是 db 模式的轮询间隔（秒级新鲜度的来源），下限 250ms。
 * `MODU_IAM_SOURCE` 只作一次性排障覆盖（与 `MODU_HUB_SERVER` 同语义）。
 */
export type IamSourceKind = "file" | "db";

export interface IamSourceConfig {
  source: IamSourceKind;
  /** env 引用名（缺省 = 本地骨架库 dataDir） */
  dsnRef?: string;
  /** db 模式轮询间隔（毫秒） */
  pollMs: number;
  /** project.json 是否显式写了 iam 段（诊断/日志用） */
  declared: boolean;
  /** 配置本身的问题（非法 source / 非对象 / dsnRef 不是字符串）；缺省不设 */
  problem?: string;
}

const DEFAULT_IAM_POLL_MS = 1000;
const MIN_IAM_POLL_MS = 250;

export function readIamSourceConfig(moduDir: string, env: NodeJS.ProcessEnv = process.env): IamSourceConfig {
  const manifest = readJson<Json | undefined>(moduDir, "project.json", undefined);
  const raw = manifest?.iam;
  let source: IamSourceKind = "file";
  let dsnRef: string | undefined;
  let pollMs = DEFAULT_IAM_POLL_MS;
  let declared = false;
  let problem: string | undefined;

  if (raw !== undefined) {
    declared = true;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      problem = "project.json 的 iam 必须是对象（{ source: \"file\" | \"db\", dsnRef?, pollMs? }）";
    } else {
      const body = raw as Json;
      if (body.source !== undefined) {
        if (body.source !== "file" && body.source !== "db") {
          problem = `project.json iam.source 非法：${JSON.stringify(body.source)}（允许 "file" | "db"）`;
        } else {
          source = body.source;
        }
      }
      if (body.dsnRef !== undefined) {
        if (typeof body.dsnRef !== "string" || body.dsnRef.trim() === "") {
          problem = "project.json iam.dsnRef 必须是非空环境变量名（值从环境注入，不写进项目文件）";
        } else {
          dsnRef = body.dsnRef.trim();
        }
      }
      if (body.pollMs !== undefined) {
        if (typeof body.pollMs !== "number" || !Number.isFinite(body.pollMs) || body.pollMs <= 0) {
          problem = `project.json iam.pollMs 必须是正数（毫秒）：${JSON.stringify(body.pollMs)}`;
        } else {
          pollMs = Math.max(MIN_IAM_POLL_MS, Math.floor(body.pollMs));
        }
      }
    }
  }

  // 排障逃生口：只认两个合法值，非法值忽略（不改写项目里的声明）
  const override = env.MODU_IAM_SOURCE?.trim();
  if (override === "file" || override === "db") source = override;

  return { source, dsnRef, pollMs, declared, ...(problem ? { problem } : {}) };
}

/** 本机来源判定（与 hub 同一纪律：只允许 loopback / 无 Origin 的本地请求） */
export function loopbackOriginAllowed(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    const { hostname } = new URL(origin);
    return hostname === "127.0.0.1" || hostname === "localhost";
  } catch {
    return false;
  }
}

/**
 * hub 只读面（静态资产 / config / scripts / healthz）的来源判定（2026-11-14）。
 *
 * 原先只放回环来源：hub 绑 0.0.0.0 后，局域网访问者的模块脚本（crossorigin）带
 * `Origin: http://<局域网IP>:<port>`，与请求 Host 同源，却全被 403——表现就是手机白屏。
 * 这里放行「Origin host == 请求 Host」的**同源**访问者（与 hub.ts /__srv__ 反代的
 * 同源判据一致）：浏览器的 Origin 由页面地址决定，攻击页伪造不出受害站的 Host，
 * 所以同源放行不扩大可读面；无 Origin（curl 等非浏览器客户端）本就放行。
 */
export function readonlyOriginAllowed(origin: string | undefined, host: string | undefined): boolean {
  if (loopbackOriginAllowed(origin)) return true;
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}
