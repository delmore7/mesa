/**
 * modu-server（P6 实现 + P0–P2 运行时硬化，docs/requirements/server-runtime.md）。
 *
 * 职责边界：命令执行（POST /api/cmd/:name）是「用户输入/外部来源 → 中间处理 → 落库」
 * 链路的**唯一控制器**（§3.4.8：界面/导入/外部 API/定时 共用这一个入口）。
 *
 * 认证（P0#1）：POST /api/auth/login → JWT（HS256）；后续请求 Authorization: Bearer。
 * 逃生口 MODU_AUTH_DISABLED=1（本地开发/既有测试；启动日志醒目警告）。
 * 数据代理（P0#2/#3）：GET/POST/PATCH/DELETE /api/data/:ds/:resource —— 权限/ACL/字段/租户/范围下推。
 * 参数表（P0#6）：GET/PUT /api/params —— site→org→global 解析并注入命令执行。
 * 导入（P1#9）：POST /api/import/:command —— JSON/CSV 行循环调同一命令。
 * 重放（P2#15）：POST /api/replay/:command —— dryRun 全管道零持久化。
 *
 * **多应用（apps.md）**：一个进程可承载多个应用，每个应用一套独立的库/命令/集成/调度。
 *   - 应用来源：`MODU_APPS_FILE`（JSON 清单）> `MODU_APPS`（`id=dir,id=dir`）> `MODU_PROJECT_DIR`（单应用）
 *   - 路由：`/api/app/<appId>/<原路径>`；单应用时原路径 `/api/<原路径>` 仍然可用（向后兼容）
 *   - 隔离：集成凭据从**该应用自己的 env** 解析，不共享 process.env 的解析结果
 *
 * 端口：VITE_PORT_SERVER 缺省 5190（与 studio 5188 / workbench 5189 不共用，见 AGENTS.md 的端口纪律）。
 *
 * 部署形态（两种，前端零差异——都注入相对 `/__srv__`，前端经统一拼接产出同域请求）：
 *  - 形态 B（页面壳 + API 分离，当前开发态）：hub 静态托管 dist 并反代 /__srv__ → 本进程（hub.ts）；
 *  - 形态 A（一体化）：本进程自托管 dist（`modu serve --dist <目录>` / MODU_SERVE_DIST），
 *    rewriteUrl 剥 /__srv__ 前缀命中自身 API，setNotFoundHandler 走静态 + SPA 回退 + HTML 注入。
 */
import "./mesaEnv.ts";
import Fastify from "fastify";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { nativeKernel, nativeProblem } from "./nativeKernel.ts";
import {
  effectiveNow,
  resolveVerifierKeys,
  verifyLicenseWithKeyset,
  verifyRevocationList,
} from "@modu/core/license/trust.ts";
import { readRevocationText, readRotationText, touchLastSeen } from "./licenseStore.ts";
import type { CommandAuditEntry } from "@modu/core/logic/types.ts";
import { listFeatures } from "@modu/core/features/registry.ts";
import { createAttachmentStore, type AttachmentStore } from "./attachmentStore.ts";

import {
  applyReload,
  dsnProblems,
  manifestFingerprint,
  planReload,
  startApps,
  resolveApps,
  stopApps,
  type AppEntry,
  type AppHandle,
  type ReloadPlan,
} from "./apps.ts";
import { loopbackOriginAllowed, readProjectAuthTier, readProjectConfig, readProjectId, sanitizeIamValue } from "./projectConfig.ts";
import { resourcePermission } from "@modu/core/iam/model.ts";
import { handleV1, v1Failure } from "./apiV1.ts";
import {
  handleAttachmentDelete,
  handleAttachmentDownload,
  handleAttachmentList,
  handleAttachmentPreviewContent,
  handleAttachmentPreviewTicket,
  handleAttachmentUpload,
  type AttachmentContext,
  type AttachmentDb,
} from "./attachments.ts";
import { CommandService, configFingerprint, CONFIG_WATCH_FILES, precheckLogicBundle } from "./logicService.ts";
import { createBusinessHandlers } from "./routes.ts";
import { JwtAuthError, type JwtIdentity } from "./jwtAuth.ts";
import { registerSystemRoutes, registerServerFeatureDeclarations, seedOnStart } from "./enterpriseSurface.ts";
import { buildEdition } from "./edition.ts";
import { check, initRateLimitStoreFromEnv, recordFailure, recordSuccess } from "./loginGuard.ts";
import { createLogger, newId, requestIdOf, safePath, traceIdOf } from "./logger.ts";
import { renderPrometheus, type DatasourceHealthStatus, type OutboxMetrics } from "./metrics.ts";
import { contentTypeOf, isStaticBlocked, resolveFile } from "./staticFiles.ts";
import { pgPoolStats } from "./projectDb.ts";
import type { AuditQuery } from "./store.ts";

const PORT = Number(process.env.VITE_PORT_SERVER ?? 5190);
/**
 * 监听地址：**缺省仍是 127.0.0.1**（AGENTS.md 窄例外 4 ①）。
 *
 * 只有容器形态需要 0.0.0.0——容器里的回环是容器自己的命名空间，宿主压根连不上，
 * 所以监听地址必须在容器内放开。放开的边界靠**宿主侧端口发布**守住：
 * compose 一律 `127.0.0.1:<宿主端口>:<容器端口>`，公网仍打不进来（见 docs/deploy.md §10）。
 * 非回环监听会打印告警，避免「本机裸跑却顺手绑了 0.0.0.0」这种真正的外泄。
 */
const BIND_HOST = process.env.MODU_BIND_HOST ?? "127.0.0.1";
const BIND_IS_LOOPBACK = BIND_HOST === "127.0.0.1" || BIND_HOST === "::1" || BIND_HOST === "localhost";
const AUTH_DISABLED = process.env.MODU_AUTH_DISABLED === "1";

/**
 * 形态 A（一体化部署）：指向 workbench dist 时 serve 自身就是完整入口——
 * 页面（静态 + SPA 回退）与 API 同一个端口，前端注入相对 `/__srv__`（rewriteUrl 剥前缀）。
 * 未配置 = 纯 API 模式（未命中路由回 404 JSON，与历史版本逐字节一致）。
 * 来源：`modu serve --dist <目录>`（cli.ts 转 env）或直接设 `MODU_SERVE_DIST`。
 */
const SERVE_DIST = process.env.MODU_SERVE_DIST ? path.resolve(process.env.MODU_SERVE_DIST) : "";

import { cliVersion } from "./version.ts";

/** 服务版本：/health 自检用（前端据此判断「连的实例是不是预期版本」）。 */
function serverVersion(): string {
  return cliVersion();
}
const VERSION = serverVersion();

/**
 * 跨源白名单（前端与 serve 分开部署时的必需项，req-20261101-distributed-app-binding P0-1）：
 * UI 在 hub/静态站（如 :3305），数据与命令在 serve（如 :3300）——浏览器会先发预检。
 * **缺省空白名单 = 不输出任何 CORS 头**（同源部署行为不变）；只回显命中白名单的 Origin，不用 '*'。
 */
const CORS_ORIGINS = (process.env.MODU_CORS_ORIGINS ?? "")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);

/** license 公钥：内联 base64 串（MODU_LICENSE_PUBLIC_KEY）或密钥文件（MODU_LICENSE_PUBLIC_KEY_FILE） */
function licensePublicKey(): string {
  const inline = process.env.MODU_LICENSE_PUBLIC_KEY;
  if (inline) return inline;
  const keyFile = process.env.MODU_LICENSE_PUBLIC_KEY_FILE;
  if (keyFile && existsSync(keyFile)) return readFileSync(keyFile, "utf8").trim();
  return "";
}

// ---------------------------------------------------------------- 审计导出（csv/jsonl）

/**
 * 审计导出的行形状（csv/jsonl 同一套字段）。
 *
 * **刻意不含** `inputSummary`/`calls`：入参可能含凭据与大字段，调用快照里有上游 URL。
 * 导出面只回答「谁在什么时候跑了什么命令、结果如何、错误码是什么」——够对账/取证，
 * 又不把审计表变成第二个凭据泄漏面。
 *
 * 字段名以审计条目的**真实形状**为准（`CommandAuditEntry`）：
 *   - 时间列是 `at`（条目落库时刻；审计类型里没有 startedAt）；
 *   - 执行耗时审计只记了各插槽耗时（slotTimings），因此 `durationMs` = 各插槽之和，
 *     无插槽计时时为 null **而不是 0**（「没测」与「耗时 0」是两件事）。
 */
interface AuditExportRow {
  runId: string;
  traceId: string | null;
  command: string;
  actor: string;
  source: string;
  status: string;
  at: string;
  durationMs: number | null;
  error: string | null;
}

/** CSV 固定表头（顺序即列顺序；改这里必须同步改 renderAuditCsv 的断言） */
const AUDIT_EXPORT_COLUMNS = ["runId", "traceId", "command", "actor", "source", "status", "at", "durationMs", "error"] as const;

/** 审计条目 → 导出行 */
function toAuditExportRow(entry: CommandAuditEntry): AuditExportRow {
  const slotValues = Object.values(entry.slotTimings ?? {}).flat();
  const durationMs = slotValues.length > 0
    ? slotValues.reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0)
    : null;
  return {
    runId: entry.runId,
    traceId: entry.traceId ?? null,
    command: entry.command,
    actor: entry.actor,
    source: entry.source,
    status: entry.status,
    at: entry.at,
    durationMs,
    error: entry.error ? `${entry.error.code}: ${entry.error.message}` : null,
  };
}

/**
 * RFC4180 字段：
 *  - 含逗号 / 双引号 / 换行 / 回车 → 整字段加双引号，内部引号翻倍；
 *  - 公式注入防护：以 `=` `+` `-` `@` 开头的**字符串**前置 `'`。
 *    为什么：导出的 csv 十有八九被 Excel 直接打开，而 actor / error 是外部可控值
 *    （`=1+1`、`=cmd|' /C calc'!A0` 这类 payload 在电子表格里会被执行）。
 * 顺序：先加防注入前缀、再判断是否要引号——`'=a,b` 里仍有逗号，必须被引号包住。
 */
function csvField(value: string | number | null): string {
  if (value === null) return "";
  if (typeof value === "number") return String(value);
  const guarded = /^[=+\-@]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded;
}

/** 整份 CSV（RFC4180：CRLF 行结束；空结果只有表头，不是空体） */
function renderAuditCsv(rows: AuditExportRow[]): string {
  const header = AUDIT_EXPORT_COLUMNS.join(",");
  const lines = rows.map((row) => AUDIT_EXPORT_COLUMNS.map((column) => csvField(row[column])).join(","));
  return `${[header, ...lines].join("\r\n")}\r\n`;
}

export async function startServer(): Promise<void> {
  /*
   * 登录限流存储（多实例运行件 P0，server-runtime.md §11.2）：**进程级单例**，
   * 必须在任何登录请求之前装配一次（多应用进程共享同一个登录端点/限流面）。
   * 缺省内存（单实例行为零变化）；`MODU_RATELIMIT_STORE=file:<path>` 用共享卷上的文件
   * 做跨进程累计（原子替换 + 按 mtime 重载）。
   */
  const rateLimitStoreInfo = initRateLimitStoreFromEnv(process.env);
  console.log(
    rateLimitStoreInfo.kind === "file"
      ? `[modu-server] 登录限流存储：文件 ${rateLimitStoreInfo.path}（跨进程共享卷；原子替换）`
      : "[modu-server] 登录限流存储：内存（单进程语义；多实例部署请设 MODU_RATELIMIT_STORE=file:<共享卷路径>）",
  );

  // 数据范围内核（L164）：native = 原生镜像可用；TS = core 语义源兜底（跨平台产物没有可用绑定，
  // 或 MODU_NATIVE=off）。两者逐例相等由 verify:native 守护——回退只说清原因，不静默。
  console.log(
    nativeKernel === "native"
      ? "[modu-server] 数据范围内核：native（@modu/native 镜像）"
      : `[modu-server] 数据范围内核：TS 兜底（${nativeProblem ?? "原生绑定未加载"}）`,
  );

  // license（deployment.md 路线③ 基线）：MODU_LICENSE_FILE 形态校验（Ed25519，contracts 的
  // Node crypto 实现；native 不再是唯一路径）。MODU_LICENSE_STRICT=1 时无效即拒启；缺省只告警。
  // M1（license-verification-service.md）：验签走钥集合（发行版内置主钥 + 轮换 overlay）、
  // 有效时钟带 lastSeenAt 锚、吊销命中 fail-closed（等同无效）。
  const licenseFile = process.env.MODU_LICENSE_FILE;
  if (licenseFile) {
    const license = readFileSync(licenseFile, "utf8").trim();
    const licenseKeyset = resolveVerifierKeys({
      external: licensePublicKey() || undefined,
      rotationText: readRotationText(),
      nowIso: effectiveNow(new Date().toISOString(), undefined),
    });
    if (licenseKeyset.keys.length === 0) {
      console.error("[modu-server] license 无效：缺少验签公钥");
      if (process.env.MODU_LICENSE_STRICT === "1") process.exit(1);
    } else {
      const check = verifyLicenseWithKeyset(license, licenseKeyset, effectiveNow(new Date().toISOString(), undefined));
      let revoked = false;
      if (check.ok) {
        const revocationText = readRevocationText();
        if (revocationText) {
          const revocation = verifyRevocationList(revocationText, licenseKeyset.keys, new Date().toISOString());
          if (revocation.ok && revocation.list) {
            let serial: string | undefined;
            try {
              const raw = JSON.parse(check.payload ?? "{}") as { serial?: unknown };
              if (typeof raw.serial === "string") serial = raw.serial;
            } catch {
              /* 载荷已验签，形状异常不致命 */
            }
            revoked = serial !== undefined && revocation.list.revoked.includes(serial);
          } else if (!revocation.ok) {
            console.warn(`[modu-server] 吊销清单无效（忽略）：${revocation.reason}`);
          }
        }
      }
      if (!check.ok || revoked) {
        console.error(`[modu-server] license 无效：${revoked ? "LICENSE_REVOKED（serial 已吊销）" : check.reason}`);
        if (process.env.MODU_LICENSE_STRICT === "1") process.exit(1);
      } else {
        touchLastSeen(new Date().toISOString());
        let customer = "?";
        try {
          customer = String(JSON.parse(check.payload ?? "{}").customer ?? "?");
        } catch {
          /* 载荷已验签，形状异常不致命 */
        }
        console.log(`[modu-server] license 有效（${customer}）`);
      }
    }
  }

  // ---- 应用装配（多应用）----
  const { apps, source } = resolveApps();
  /** 清单文件路径（热加载只认它；MODU_APPS / MODU_PROJECT_DIR 形态没有文件可盯） */
  const manifestFile = process.env.MODU_APPS_FILE;
  const { handles, problems } = await startApps(apps);
  if (problems.length > 0) {
    /*
     * 措辞是「启动自检」而不是「应用清单」：`startApps` 现在还会因为**数据目录被另一个
     * serve 占着**而拒绝（dataLock.ts），那不是清单的问题，说成清单问题会把人带错方向。
     * 具体原因每一行自带说明（含锁路径与三步走），所以这里不分支。
     */
    console.error(`[modu-server] 启动自检未通过（${problems.length} 处），拒绝启动：`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  /* 项目插件在 CommandService.create（每个应用）里加载并注入该应用的执行器（L160）：
   * 不是进程级全局表，多应用互不可见；坏插件/坏清单在 create 里 fail-closed。这里只打日志。 */
  for (const handle of handles.values()) {
    const plugins = handle.service.plugins;
    if (plugins.length > 0) {
      console.log(
        `[modu-server] ${handle.entry.id} 项目插件已加载：` +
          plugins.map((plugin) => `${plugin.name}（api ${plugin.api}${plugin.scope ? `，${plugin.scope}` : ""}）`).join("、"),
      );
    }
  }

  /*
   * 附件存储驱动（attachment-storage.md）：按 MODU_ATTACH_DRIVER 建，**启动期就校验**。
   * 配了 s3 但凭据/桶缺失 → 直接拒绝启动：否则运行到第一次上传才 500，
   * 更糟的是「配置写错却静默写本机磁盘」，备份策略会全错。
   */
  const attachmentStores = new Map<string, AttachmentStore>();
  for (const handle of handles.values()) {
    try {
      attachmentStores.set(handle.entry.dir, createAttachmentStore(handle.entry.dir));
    } catch (error) {
      console.error(`[modu-server] 附件存储配置无效，拒绝启动：`);
      console.error(`  - ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  }
  {
    const drivers = new Set([...attachmentStores.values()].map((store) => store.driver));
    if (drivers.has("s3")) {
      const first = [...attachmentStores.values()].find((store) => store.driver === "s3")!;
      console.log(`[modu-server] 附件存储：s3（${first.describe().detail ?? ""}）`);
    }
  }

  /*
   * 单应用兼容：旧路由 `/api/...` 落到它；多应用时必须显式 `/api/app/<id>/...`。
   *
   * **为什么是函数而不是常量**（v2.11 ①「配置热生效」）：应用句柄在配置热重载时会被
   * **整个替换**（先停旧再起新）。把句柄在装配期钉成常量，等于让短路径永远指向那个
   * 已经关掉的旧 CommandService——症状是「改完配置，服务反而废了」。每次请求现取，
   * 句柄换了路由自然跟着换（重载的一瞬间句柄不在表里，回 503 而不是打到死实例上）。
   */
  /*
   * 静态托管（形态 A）与对外 API 是**两件独立的事**：
   *   - 页面：只看有没有配 MODU_SERVE_DIST（配了就托管，不管项目里有没有 api.json）；
   *   - 接口：只看 .modu/api.json 是否存在（在不在项目里，都有页面/都没页面，都不影响它）。
   * 这里只做配置校验，不做"某个模式就关掉另一个"的联动。
   */
  const SERVED_DIST = SERVE_DIST;
  if (SERVED_DIST !== "") {
    // 配了却指错目录时，页面请求会全 404（且没人知道为什么）——启动就失败，别留到线上排查
    const indexFile = path.join(SERVED_DIST, "index.html");
    if (!existsSync(indexFile)) {
      console.error(`[modu-server] ✗ MODU_SERVE_DIST 指向的目录没有 index.html：${SERVED_DIST}`);
      console.error("  形态 A 需要 workbench 的构建产物目录（含 index.html 与 assets/）；不托管页面就不要设置它。");
      process.exit(1);
    }
  }

  const soleHandle = (): AppHandle | undefined => (handles.size === 1 ? [...handles.values()][0] : undefined);
  /** 启动时是否为单应用形态（决定要不要注册 `/api/...` 短路径；运行中句柄可以被替换） */
  const soleAtBoot = soleHandle();

  /*
   * feature 声明注册（editions.md §3.1/§4，幂等）：dev 直跑入口（node src/main.ts）也要有
   * 完整 features 清单（/health.features 与源码/产物等价断言依赖）；bundle 态 cli.ts 已注册过，
   * guard 防重复。社区构建这里被 stub 接管（只注册 community 3 条）。
   */
  await registerServerFeatureDeclarations();
  /*
   * 启动期铺底走 enterpriseSurface seam（docs/requirements/editions.md §4）：
   * 企业版按 `.modu/system.json` 补齐出厂字典与骨架菜单（幂等）；
   * 社区版构建把 seam 换成 stub——无系统骨架、不铺底，这里一行 no-op。
   * 失败不影响启动（记一行日志在 seam 实现里）。
   */
  await seedOnStart(handles.values());
  const firstApp = (): AppHandle => {
    const handle = [...handles.values()][0];
    if (!handle) throw new Error("没有任何应用");
    return handle;
  };

  /** 应用 id → 项目 id（.modu/project.json）。运维面只暴露它，不暴露绝对路径。 */
  const PROJECT_IDS = new Map<string, string | undefined>(
    [...handles.values()].map((handle) => [handle.entry.id, readProjectId(path.join(handle.entry.dir, ".modu"))]),
  );

  const log = createLogger({ bindings: { app: "modu-server" } });
  /** 进程启动时刻（/health 的 uptime 与 metrics 用） */
  const startedAt = Date.now();
  /** 运行期计数（/health.observability.metrics）：不引入 metrics 依赖，先把最要命的几个数出来 */
  const counters = {
    requests: 0,
    errors5xx: 0,
    errors4xx: 0,
    commands: 0,
    commandsFailed: 0,
    /** 按路由分组的状态码计数：Map<"METHOD path", Map<status, count>> */
    byRoute: new Map<string, Map<number, number>>(),
    /**
     * 按**模板路由**分组的状态码计数（`/metrics` 用）：Map<"METHOD /api/cmd/:command", Map<status, count>>。
     *
     * 与 byRoute 分开存，是因为两者服务不同问题：
     *   - byRoute 记**实际路径**（/health 的 routes 明细，排障要知道到底哪个 URL 404 了）；
     *   - byRouteTemplate 记**模板路径**（Prometheus label，基数有界——实际路径会被用户输入撑爆）。
     * 未命中任何路由（404）统一记 `unmatched`：攻击者不该能决定 process 的内存增长。
     */
    byRouteTemplate: new Map<string, Map<number, number>>(),
    lastErrorAt: null as string | null,
  };

  /*
   * bodyLimit（v2.11 ⑧/P2-9）：Fastify 缺省 1 MiB——附件（JSON base64）与批量导入
   * 很容易超，超了只有一句通用 413，排障全靠猜。`MODU_BODY_LIMIT_MB` 可配，
   * 缺省 16 MiB（≈ 附件上限 10 MiB × base64 膨胀 + 余量）；附件通道自己的
   * MODU_ATTACHMENT_MAX_MB 才是业务上限，两边独立配。
   */
  const bodyLimitMb = (() => {
    const raw = Number(process.env.MODU_BODY_LIMIT_MB);
    return Number.isFinite(raw) && raw > 0 && raw <= 512 ? raw : 16;
  })();
  const app = Fastify({
    logger: false,
    bodyLimit: Math.floor(bodyLimitMb * 1024 * 1024),
    /*
     * `/__srv__` 前缀剥离（形态 A）：前端注入的后端地址是相对前缀 `/__srv__`（与 hub 反代
     * 形态 B 同一约定，见 staticFiles.ts / hub.ts）。路由匹配前剥掉它，让 /__srv__/health、
     * /__srv__/api/cmd/...、/__srv__/__modu/config 命中本进程自己的 API 路由——
     * 「serve 托管」与「hub 反代」两个部署形态对浏览器完全同构，前端零感知。
     * 无前缀请求原样放行：直连形态（VITE_PORT_SERVER 语义）不受影响。
     */
    rewriteUrl: (request) => {
      const url = request.url ?? "/";
      if (url === "/__srv__") return "/";
      if (url.startsWith("/__srv__/")) return url.slice("/__srv__".length) || "/";
      return url;
    },
  });
  /*
   * 宽容的空 body：Fastify 默认对 `content-type: application/json` 的空 body 直接 400
   * （FST_ERR_CTP_EMPTY_JSON_BODY）。而 DELETE /api/params/... 这类请求语义上就该没有 body，
   * 客户端（尤其是统一加 JSON 头的 fetch 封装）很容易踩到。这里把空串解析成 undefined，
   * 非空仍照常 JSON.parse 并在失败时报错——只放宽「没有 body」，不放宽「坏 JSON」。
   */
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    // M2①/L17：原始请求体 stash 进 request.rawBody——hook 的 HMAC 验签以**字节级原文**参与
    // （重序列化的 body 一个空格都不能差）；其余路由无视它。fastify 的路由级 rawBody 选项
    // 在此版本不注入，所以由这个全局 parser 顺手带上。
    (request as { rawBody?: unknown }).rawBody = typeof body === "string" ? body : undefined;
    const text = typeof body === "string" ? body.trim() : "";
    if (text === "") {
      done(null, undefined);
      return;
    }
    try {
      done(null, JSON.parse(text));
    } catch (error) {
      done(error as Error, undefined);
    }
  });

  /*
   * 请求级关联（O.logs）：requestId 贯穿，写进响应头，并在日志里出现。
   *
   * 关键点：traceId 优先沿用 x-modu-trace（与命令审计同源），否则用 requestId。
   * 于是「HTTP 日志的 traceId」与「审计表的 trace_id」是同一个值——两边能 join。
   * 脱敏：只记方法/路径/状态码/耗时，**不记 body 与 authorization**
   * （query 只记 key 名额，值可能是凭据）。
   */
  app.addHook("onRequest", async (request, reply) => {
    const headers = request.headers as Record<string, unknown>;
    const requestId = requestIdOf(headers, newId);
    const traceId = traceIdOf(headers, requestId);
    (request as unknown as { __requestId: string; __traceId: string; __started: number }).__requestId = requestId;
    (request as unknown as { __traceId: string }).__traceId = traceId;
    (request as unknown as { __started: number }).__started = Date.now();
    reply.header("x-request-id", requestId);
    if (traceId !== requestId) reply.header("x-modu-trace", traceId);
  });

  app.addHook("onResponse", async (request, reply) => {
    const meta = request as unknown as { __requestId?: string; __traceId?: string; __started?: number };
    const { path: pathname, queryKeys } = safePath(request.url);
    const status = reply.statusCode;
    counters.requests += 1;
    if (status >= 500) counters.errors5xx += 1;
    else if (status >= 400) counters.errors4xx += 1;
    const key = `${request.method} ${pathname}`;
    const bucket = counters.byRoute.get(key) ?? new Map<number, number>();
    bucket.set(status, (bucket.get(status) ?? 0) + 1);
    counters.byRoute.set(key, bucket);
    /*
     * /metrics 的 route label 用 **Fastify 模板路由**（`/api/cmd/:command`），不用实际 URL：
     * 实际路径会被用户输入变成无界 label（`/api/cmd/a`、`/api/cmd/b`…），是采集端内存事故的
     * 标准配方。404 没有命中路由 → 统一记 `unmatched`（同样不让调用方决定 label 集合）。
     */
    const routeOptions = (request as unknown as { routeOptions?: { url?: string } }).routeOptions;
    const templateRoute = routeOptions?.url && routeOptions.url !== "" ? routeOptions.url : "unmatched";
    const templateKey = `${request.method} ${templateRoute}`;
    const templateBucket = counters.byRouteTemplate.get(templateKey) ?? new Map<number, number>();
    templateBucket.set(status, (templateBucket.get(status) ?? 0) + 1);
    counters.byRouteTemplate.set(templateKey, templateBucket);
    const durationMs = Math.max(0, Date.now() - (meta.__started ?? Date.now()));
    const level = status >= 500 ? "error" : status >= 400 ? "warn" : "info";
    if (status >= 500) counters.lastErrorAt = new Date().toISOString();
    const fields = {
      requestId: meta.__requestId,
      traceId: meta.__traceId,
      method: request.method,
      path: pathname,
      ...(queryKeys.length > 0 ? { queryKeys } : {}),
      status,
      durationMs,
    };
    if (level === "error") log.error("request", fields);
    else if (level === "warn") log.warn("request", fields);
    else log.info("request", fields);
  });
  if (CORS_ORIGINS.length > 0) {
    console.info(`[modu-server] CORS 白名单 ${CORS_ORIGINS.length} 个源（跨源部署）`);
    app.addHook("onRequest", async (request, reply) => {
      const origin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
      if (!origin || !CORS_ORIGINS.includes(origin)) return;
      reply.header("access-control-allow-origin", origin);
      reply.header("vary", "origin");
      /*
       * `content-range` 不是 CORS 安全名单里的响应头：不加 expose，跨源的前端
       * 拿到 200 却读不到总数——分页器于是永远显示「当前页行数」，
       * 而服务端明明数过（F2 就是这么漏掉的）。
       */
      reply.header(
        "access-control-expose-headers",
        "content-range,accept-ranges,content-length,content-disposition,content-type,x-modu-total,x-modu-next-cursor",
      );
      if (request.method === "OPTIONS") {
        reply.header("access-control-allow-methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
        reply.header("access-control-allow-headers", "authorization,content-type,x-modu-actor,range,x-modu-preview-ticket");
        reply.header("access-control-max-age", "600");
        return reply.code(204).send();
      }
    });
  }

  /*
   * 形态 A（一体化部署）：MODU_SERVE_DIST 指向 workbench dist 时，serve 自己就是完整入口——
   * 页面（静态 + SPA 回退）与 API 同一个端口，前端注入相对 `/__srv__`（rewriteUrl 已剥前缀）。
   *
   * 落在 setNotFoundHandler：已注册路由（/health、/api/...、/__modu/...）不受影响；
   * 未命中路由里属于 API 语义前缀的仍回 404 JSON（不吞 API 的 404），其余才走静态。
   * SPA 回退用 hub 的严格纪律：仅「无扩展名 + 无穿越」的页面导航回 index.html，
   * 带扩展名的资源请求 404（不存在的资源静默回 200 + HTML 会掩盖错误也躲过门禁）。
   * 未配置 MODU_SERVE_DIST：保持纯 API 模式，404 语义与历史版本一致。
   */
  app.setNotFoundHandler((request, reply) => {
    const pathname = (request.raw.url ?? "/").split("?")[0] ?? "/";
    /*
     * 纯后端项目（有 .modu/api.json）：根路径给一份 JSON 索引，而不是冷冰冰的
     * `{"error":"not found"}`。对接方第一件事就是「这地址是什么」，这里直接答。
     */
    if (pathname === "/" && !SERVED_DIST) {
      const handle = soleHandle();
      const dir = handle ? handle.entry.dir : undefined;
      /*
       * 只在「不托管页面」时给 JSON 索引：一旦配了 dist（app 形态），`/` 必须交给壳，
       * 否则项目里留着 api.json 就会把首页顶掉——那是最难查的一类回归。
       */
      if (dir && existsSync(path.join(dir, ".modu", "api.json"))) {
        reply.code(200).send({
          ok: true,
          // 不再有「项目形态」概念：这里只是「不托管页面时的 JSON 索引」
          api: true,
          project: handle?.entry.id ?? null,
          endpoints: {
            health: "/v1/health",
            openapi: "/openapi.json",
            resources: "/v1/resources",
            commands: "/v1/commands/<name>",
            rawData: "/api/data/:ds/:resource",
            rawCommand: "/api/cmd/:command",
          },
        });
        return;
      }
    }
    const API_PREFIXES = ["/api", "/__modu", "/.well-known", "/metrics", "/health"];
    const looksLikeApi = API_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
    if (looksLikeApi || !SERVED_DIST) {
      reply.code(404).send({ error: "not found" });
      return;
    }
    const safePagePath = !pathname.includes("..") && !pathname.includes("\\");
    const looksLikePage = safePagePath && !(pathname.split("/").pop() ?? "").includes(".");
    const candidate = resolveFile(SERVED_DIST, pathname) ?? (looksLikePage ? resolveFile(SERVED_DIST, "/") : undefined);
    // sourcemap 永不出网（isStaticBlocked 与 hub resolveStatic 同一条判定；deploy.md §1）
    const file = candidate && !isStaticBlocked(candidate) ? candidate : undefined;
    if (!file) {
      reply.code(404).send({ error: "not found" });
      return;
    }
    if (contentTypeOf(file).startsWith("text/html")) {
      const html = readFileSync(file, "utf8").replace(
        "</head>",
        `<script>window.__MODU_SERVER_URL__="/__srv__";` +
          (soleHandle()?.entry.id ? `window.__MODU_APP_ID__=${JSON.stringify(soleHandle()?.entry.id)};` : "") +
          `</script></head>`,
      );
      reply.code(200).header("content-type", contentTypeOf(file)).header("cache-control", "no-store").send(html);
      return;
    }
    reply.code(200).header("content-type", contentTypeOf(file)).send(readFileSync(file));
  });
  /** admin 级端点（/health、审计、bundle）用第一个应用；多应用下另有 /api/apps 汇总 */
  const adminService = (): CommandService => firstApp().service;

  /** 命令服务 → 所属项目目录（cmdPost 的档位判定用；同一 service 只属一个应用） */
  const projectDirOf = (service: CommandService): string | undefined => {
    for (const handle of handles.values()) {
      if (handle.service === service) return handle.entry.dir;
    }
    return undefined;
  };

  if (AUTH_DISABLED) {
    console.warn(
      "[modu-server] ⚠️ MODU_AUTH_DISABLED=1：认证已关闭，actor 取 X-Modu-Actor/请求体" +
        (process.env.MODU_DEV_ACTOR ? `，无声明时兜底为 MODU_DEV_ACTOR=${process.env.MODU_DEV_ACTOR}` : "") +
        "（仅限本地开发与测试）",
    );
  }

  /*
   * 缺 `MODU_JWT_SECRET` 的醒目警告（v2.11 ③）：随机进程内密钥意味着
   * **令牌不跨重启、也不跨实例**——重启即全员掉线，两个实例互不认账。
   * 这是开发语义（不是「默认放行」），但只打一行字很容易没人看见，
   * 所以同时挂到 `/health.observability.ephemeralJwtSecret`（那里是机器可查的）。
   */
  if (!AUTH_DISABLED) {
    for (const handle of handles.values()) {
      if (!handle.service.jwt.ephemeralSecret) continue;
      console.warn(
        `[modu-server] ⚠️ ${handle.entry.id} 未配置 MODU_JWT_SECRET：本次用**进程内随机密钥**签发令牌，` +
          "令牌不跨重启/不跨实例有效（重启即全部失效）。生产请显式配置 MODU_JWT_SECRET。",
      );
    }
  }

  /**
   * 解析目标应用：显式 appId 优先，缺省回落单应用（多应用时不回落，报错让人显式指定）。
   */
  const pick = (appId: string | undefined): AppHandle | undefined => {
    if (appId) return handles.get(appId);
    return soleHandle();
  };

  /** 常量时间比较（不按长度/前缀早退，避免令牌逐位可猜） */
  function sameToken(left: string, right: string): boolean {
    if (left.length !== right.length) return false;
    let diff = 0;
    for (let index = 0; index < left.length; index += 1) diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
    return diff === 0;
  }

  /** 服务令牌 → 对端应用声明（无命中返回 undefined；缺文件/缺令牌时永远不命中） */
  function matchServicePeer(
    request: { headers: Record<string, unknown> },
    service: CommandService,
  ): { peer: string; allowCommands: string[] } | undefined {
    const authorization = request.headers.authorization;
    if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) return undefined;
    const presented = authorization.slice("Bearer ".length);
    for (const entry of service.peers.inbound) {
      if (sameToken(entry.token, presented)) return { peer: entry.peer, allowCommands: entry.allowCommands };
    }
    return undefined;
  }

  /**
   * actor 解析（server-runtime.md §1）：token 优先；禁用认证时回退请求头/请求体（显式逃生口）。
   *
   * `MODU_DEV_ACTOR`：**仅当 `MODU_AUTH_DISABLED=1` 时**生效的最后兜底。
   * 为什么需要：浏览器端（workbench 经 /api/data 读服务端库）的 fetch 不会带
   * `x-modu-actor`，于是「关闭认证」后反而每个请求都因 actor 为空被 401/403 挡住，
   * 本地端到端验证没法跑。这个变量只补「没有身份声明」这一种情况，优先级低于显式头/体；
   * 未同时开 AUTH_DISABLED 时**完全不读**，避免变成"生产也能匿名"的暗门。
   */
  const DEV_ACTOR = process.env.MODU_DEV_ACTOR;

  /**
   * 请求 → 身份（v2.11 ③ 的**唯一**认证入口：resolveActor / refresh / logout 都走它）。
   *
   * 除了验签，这里还做一件只能在服务端做的事：**改口令即失效**。
   * 判定依据是 `modu_auth_credential.updated_at`（库里）——token 的 `iat` 早于它即拒，
   * 原因码 `PASSWORD_CHANGED`。选它而不是选内存黑名单，正因为这一条**跨进程**：
   * DSN 模式下每个实例读同一张表，改一次口令，所有实例上的旧 token 一起作废。
   *
   * 秒粒度陷阱（jose 的 `iat` 是整数秒）：两边都 `floor` 到秒再比，
   * 于是「改完口令后同一秒内立刻登录」的新 token 不会被误杀（`1000 < 1000` 为假）；
   * 代价是最多 1 秒的模糊窗口——改口令前 <1s 签发的 token 可能多活一会儿。
   * 宁可这 1 秒放过，也不要把刚登录的正常用户踢出去（门禁断言因此 sleep 1.2s）。
   */
  async function authenticateRequest(
    request: { headers: Record<string, unknown>; body?: unknown },
    service: CommandService,
  ): Promise<{ actor?: string; identity?: JwtIdentity; code?: string; reason?: string }> {
    if (AUTH_DISABLED) {
      const header = request.headers["x-modu-actor"];
      if (typeof header === "string" && header !== "") return { actor: header };
      const body = request.body as { actor?: string } | undefined;
      if (body?.actor) return { actor: body.actor };
      return DEV_ACTOR && DEV_ACTOR.trim() !== "" ? { actor: DEV_ACTOR.trim() } : { code: "UNAUTHENTICATED", reason: "没有身份声明" };
    }
    const authorization = request.headers.authorization;
    if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) {
      return { code: "UNAUTHENTICATED", reason: "缺少 Authorization: Bearer" };
    }
    let identity: JwtIdentity;
    try {
      identity = await service.jwt.verify(authorization.slice("Bearer ".length));
    } catch (error) {
      const code = error instanceof JwtAuthError ? error.code : "TOKEN_INVALID";
      return { code, reason: error instanceof Error ? error.message : String(error) };
    }
    if (identity.iat !== undefined) {
      const credentialUpdatedAt = await service.credentials.updatedAt(identity.sub).catch(() => null);
      if (credentialUpdatedAt !== null && identity.iat < Math.floor(credentialUpdatedAt / 1000)) {
        return { code: "PASSWORD_CHANGED", reason: "口令已变更，本令牌作废，请重新登录" };
      }
    }
    return { actor: identity.sub, identity };
  }

  /** actor 解析（兼容旧调用点：拿不到身份就是 undefined，具体原因请走 authenticateRequest） */
  async function resolveActor(
    request: { headers: Record<string, unknown>; body?: unknown },
    service: CommandService,
  ): Promise<string | undefined> {
    return (await authenticateRequest(request, service)).actor;
  }

  /*
   * 管理面端点鉴权（AGENTS.md 铁律 2 v2.11 ③）：
   *   - `auth:"none"` 档位放行——整个部署都是匿名形态（且该档位只允许本机回环部署）；
   *   - `password / org` 档位：未认证 401；已认证但既非 super_admin 也无 `modu.studio.access` → 403。
   * 超管判定走 `service.isSuperAdmin`——它读的是 iam.json 的**统一加载器快照**（v2.11 ②），
   * 所以「刚把某人提成超管 / 刚摘掉」在下一次请求就生效，不需要重启，也不会和授权判定分叉。
   * `MODU_AUTH_DISABLED=1`（显式逃生口，只限本地开发/测试）下管理面同样放开。
   */
  const requireAdmin = async (
    request: { headers: Record<string, unknown>; body?: unknown },
    handle: AppHandle,
  ): Promise<{ status: number; body?: unknown }> => {
    if (AUTH_DISABLED) return { status: 200 };
    if (readProjectAuthTier(path.join(handle.entry.dir, ".modu")) === "none") return { status: 200 };
    const outcome = await authenticateRequest(request, handle.service);
    if (!outcome.actor) return { status: 401, body: { error: "管理面端点需要认证：登录后携带 token 重试", code: outcome.code } };
    if (handle.service.isSuperAdmin(outcome.actor)) return { status: 200 };
    const studioAllowed = await handle.service.authorizer.allow("modu.studio.access", outcome.actor).catch(() => false);
    if (studioAllowed) return { status: 200 };
    return { status: 403, body: { error: "管理面端点需要 super_admin 或 modu.studio.access 权限" } };
  };

  /** /metrics 可选共享令牌：设了 `MODU_METRICS_TOKEN` 就必须 Bearer 匹配（给反代暴露的实例收口） */
  const METRICS_TOKEN = process.env.MODU_METRICS_TOKEN;

  /**
   * 调度当前态汇总（/health 与 /metrics 共用一份口径）。
   *
   * failing = lastStatus === "error" 或连续失败已停摆——「跑过并失败」与「不再跑」
   * 都算需要人看；只统计「已失败次数」会漏掉停摆（停摆后不再有新的失败）。
   */
  const collectSchedules = (): { count: number; ids: string[]; failing: string[] } => {
    const ids: string[] = [];
    const failing: string[] = [];
    for (const handle of handles.values()) {
      const sched = handle.service.scheduler;
      if (!sched) continue;
      ids.push(...sched.ids);
      for (const status of sched.status()) {
        if (status.lastStatus === "error" || status.stopped || status.consecutiveFailures > 0) {
          failing.push(status.id);
        }
      }
    }
    return { count: ids.length, ids, failing };
  };

  /**
   * outbox 积压当前态（/health 与 /metrics 共用一份口径）。
   *
   * 查询失败降级为 `null`，调用方**必须**把它当「不知道」而不是 0：
   *   - /health 原样输出 null；
   *   - /metrics 整族省略（`NaN`/`0` 都会让采集端以为「没积压」，比缺指标更危险）。
   */
  const readOutboxStats = async (service: CommandService): Promise<OutboxMetrics | null> =>
    // modu_outbox 的列语义（什么算 pending / 死信 / skipped）是 outbox 组件的不变式，
    // SQL 收进 CommandService.outboxStats()——装配层不再裸跑 service.db 的表查询。
    service.outboxStats();

  // ---- 健康/清单 ----
  /**
   * JWKS 发布（M1/L16，workflow-binding.md §10.1-A）：modu 以 IdP 身份把 RS256 公钥
   * 交给外部系统（工作流引擎配 `AUTH_JWKS_URL` 指向这里）。HS256 模式（缺省）返回 404
   * ——不发布就等于不存在，不给「HS256 密钥被当公钥拉走」这种错觉留门。
   * 只读端点：无凭据、无审计（与 /health 同级的 infra 端点；公钥本来就是公开物）。
   */
  app.get("/.well-known/jwks.json", async (_request: unknown, reply: { code: (n: number) => { header: (k: string, v: string) => unknown; send: (b: unknown) => unknown } }) => {
    const jwks = await adminService().jwt.jwks();
    if (!jwks) {
      return reply.code(404).send({ error: "JWKS 未发布（RS256 签发未启用：配 MODU_JWT_PRIVATE_KEY_FILE/MODU_JWT_PUBLIC_KEY_FILE 后可用）" });
    }
    const ok = reply.code(200);
    ok.header("cache-control", "public, max-age=300");
    return ok.send(jwks);
  });
  app.get("/health", async () => {
    const service = adminService();
    const sole = soleHandle();
    // 可观测字段（运维自检用；任何内部异常都降级为 null，不影响 /health 200）
    const scheduleStats = collectSchedules();
    const outboxStats = await readOutboxStats(service);
    const jwtHealth = service.jwtIntrospection();
    const logicSummary = service.logicSummary();
    return {
      ok: true,
      apps: [...handles.keys()],
      /** 单应用=该应用 id；多应用=null（必须用 /api/app/<id>/… 显式指定） */
      appId: sole?.entry.id ?? null,
      appCount: handles.size,
      version: VERSION,
      /** 版次（editions.md §4）：community = 构建期裁掉企业码实现的产物 */
      edition: buildEdition(),
      /** 已编入本二进制的平台功能模块（运维看清单用；未启用不影响此列表） */
      features: listFeatures().map((feature) => feature.id),
      /**
       * 已加载的项目插件：单应用给名字数组（向后兼容），多应用给「应用:插件」全名；
       * 详细条目（api / scope / manifest / 相对路径）在 pluginDetails。
       */
      plugins: [...handles.values()].flatMap((handle) =>
        handle.service.plugins.map((plugin) => (handles.size === 1 ? plugin.name : `${handle.entry.id}:${plugin.name}`)),
      ),
      pluginDetails: [...handles.values()].flatMap((handle) =>
        handle.service.plugins.map((plugin) => ({ app: handle.entry.id, ...plugin })),
      ),
      pluginMode: sole ? sole.service.pluginMode : Object.fromEntries([...handles.values()].map((handle) => [handle.entry.id, handle.service.pluginMode])),
      /** 附件存储驱动（local / s3）；单应用时附带就绪信息 */
      attachments: (() => {
        const store = sole ? attachmentStores.get(sole.entry.dir) : undefined;
        return store ? store.describe() : null;
      })(),
      /**
       * 部署形态（对第三方/运维都重要，两件事互不影响）：
       *  - static：形态 A 的 dist 目录（未托管页面为 null）
       *  - api：对外 REST 的挂载点（未声明 api.json 为 null；enabled=false 时也报出来）
       */
      serve: {
        static: SERVED_DIST || null,
        api: (() => {
          const dirs = [...handles.values()].map((handle) => path.join(handle.entry.dir, ".modu", "api.json"));
          const file = dirs.find((candidate) => existsSync(candidate));
          if (!file) return null;
          try {
            const spec = JSON.parse(readFileSync(file, "utf8")) as { basePath?: string; enabled?: boolean };
            return { basePath: spec.basePath ?? "/v1", enabled: spec.enabled !== false };
          } catch {
            return { basePath: "/v1", enabled: false };
          }
        })(),
      },
      source,
      // 逻辑面概要走 logicSummary()（命令清单 + 四键计数的口径属于服务）
      commands: logicSummary.commandList,
      logic: {
        rules: logicSummary.rules,
        commands: logicSummary.commands,
        integrations: logicSummary.integrations,
      },
      projectId: sole ? (PROJECT_IDS.get(sole.entry.id) ?? null) : null,
      authDisabled: AUTH_DISABLED,
      authorizer: service.authorizer.describe(),
      datasources: service.proxy.describe(),
      datasourceHealth: service.proxy.healthSnapshot(),
      schedules: service.scheduler.ids,
      observability: {
        /**
         * 调度单活（多实例运行件 P0）：本实例是否持有调度锁。多应用模式下取 admin 应用
         * （第一个应用）；`MODU_SCHEDULER_LOCK=off` 时恒 true（显式声明只有一个实例）。
         * 调度是否真在跑，问这个字段——不要假设「进程起来了调度就在跑」。
         */
        schedulerLeader: service.schedulerLeader,
        /**
         * **本实例是否在投递 outbox**（v2.11 ④ 的诚实回答）。
         *
         * 与 `schedulerLeader` 同一条线：`MODU_SCHEDULER_LOCK ≠ off` 时只有 leader 起投递器，
         * 非 leader 恒 false（不是「坏了」，是「不该我干」）。运维要看的是这个字段，
         * 不是 `outbox.pending`——pending 增长有两种成因（没消费者 / 没人投递），
         * 而本字段直接把它们分开。DSN 模式另有 `for update skip locked` 兜底，
         * 但「谁在扫」仍然由这把锁决定。
         */
        outboxDelivering: service.outbox.started,
        /**
         * 对账 worker（M2③/L17）：webhook 是叫醒铃，权威状态靠轮询收敛。
         * entry.lastError 非空 = 该条目「未对账」（引擎不可达/配置错）——不是「无信号」，
         * 本地投影列保持原值等人来核。
         */
        reconcile: service.reconcile.status(),
        /**
         * 未配 `MODU_JWT_SECRET`（v2.11 ③）：进程内随机密钥 → **令牌不跨重启有效**，
         * 也不跨实例有效。开发语义、不是默认放行，所以要在 /health 上明说，
         * 而不是只打一行没人看的启动日志。
         */
        // JWT 配置自省走 jwtIntrospection()（算法/TTL/临时密钥的口径属于令牌组件）：
        ephemeralJwtSecret: jwtHealth.ephemeralSecret,
        /**
         * 签发算法与 IdP 姿态（M1/L16）：RS256 + iss 已配置时，外部系统可把
         * `AUTH_JWKS_URL` 指到本实例 `/.well-known/jwks.json`；HS256（缺省）时 jwks=false。
         */
        jwtAlg: jwtHealth.algorithm,
        jwtIssuer: jwtHealth.jwtIssuer,
        jwksExposed: jwtHealth.jwksExposed,
        /**
         * 配置热生效（v2.11 ①）：监视是否开着、每个应用的重载代数与最近一次拒收。
         * 纪律：坏配置被拒收时**旧配置继续服务**，这里看得见「第几代在跑」与「为什么没换」。
         */
        configReload: configReloadSnapshot(),
        schedules: {
          count: scheduleStats.count,
          ids: scheduleStats.ids,
          failing: scheduleStats.failing,
        },
        outbox: outboxStats,
        /**
         * 运行期计数（O.logs/O.health，P1）：不引 metrics 依赖，先把最要命的几个数出来。
         *
         * 「最要命」= 能一眼看出「服务是不是在报错」「命令是不是在失败」：
         * 总量 + 4xx/5xx 分布 + 命令成功/失败 + 最近一次 5xx 时刻。
         * 历史曲线/导出交给外部采集器（这是「有没有坏」而不是「趋势如何」）。
         */
        metrics: {
          uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
          startedAt: new Date(startedAt).toISOString(),
          /**
           * 进程内存自报（字节）：泄漏嗅探/容量观测的取数口。
           * 为什么服务端自己报：外部 `ps` 探测别的进程在沙箱/容器环境经常不可用
           * （macOS 加固策略直接拒绝），自报零依赖、跨平台一致。
           */
          rssBytes: process.memoryUsage().rss,
          heapUsedBytes: process.memoryUsage().heapUsed,
          requests: counters.requests,
          errors: { "4xx": counters.errors4xx, "5xx": counters.errors5xx },
          commands: { total: counters.commands, failed: counters.commandsFailed },
          lastErrorAt: counters.lastErrorAt,
          /** 按路由的状态码分布（只给有请求的路由；最多 20 条，避免响应无限长） */
          routes: [...counters.byRoute.entries()]
            .map(([route, bucket]) => ({
              route,
              total: [...bucket.values()].reduce((sum, count) => sum + count, 0),
              statuses: Object.fromEntries([...bucket.entries()].sort((a, b) => a[0] - b[0])),
            }))
            .sort((a, b) => b.total - a.total)
            .slice(0, 20),
        },
      },
    };
  });

  /**
   * Prometheus 文本暴露（O.health，P2 可观测增强）：`GET /metrics`。
   *
   * 与 /health 是**同一份运行期事实**（同一个 counters / 同一个 outbox 查询 /
   * 同一个 schedule 汇总），只是换成采集器读的形态（text exposition v0.0.4）：
   *   - /health 回答「人此刻想知道什么」（结构化的当前态）；
   *   - /metrics 回答「采集器要抓什么」（稳定的指标名 + label，可跨实例聚合）。
   *
   * 安全纪律（与日志脱敏同级）：
   *   - route label 用 Fastify 模板路径（见 onResponse 的 byRouteTemplate），
   *     不输出带 query/实际 id 的原始 URL；
   *   - 数据源只输出 id 与状态，不输出 baseUrl/凭据/detail；
   *   - 不输出绝对路径、请求体、token。
   *
   * 降级纪律：outbox 查询失败 → 整族省略（renderPrometheus 的 null 语义），
   * **不让 /metrics 500**——采集器因为指标端点挂掉而丢整条时间线，比少一族更糟。
   */
  app.get("/metrics", async (request, reply) => {
    // 可选共享令牌（v2.11 ③）：设了 MODU_METRICS_TOKEN 的实例（典型：反代暴露）必须 Bearer 匹配
    if (METRICS_TOKEN) {
      const authorization = typeof request.headers.authorization === "string" ? request.headers.authorization : "";
      if (!sameToken(authorization.replace(/^Bearer /, ""), METRICS_TOKEN)) {
        return reply.code(401).send({ error: "metrics 令牌不匹配（MODU_METRICS_TOKEN）" });
      }
    }
    const service = adminService();
    const datasources = Object.entries(service.proxy.healthSnapshot()).map(([id, item]) => ({
      id,
      status: (item?.status ?? "unknown") as DatasourceHealthStatus,
    }));
    const body = renderPrometheus({
      version: VERSION,
      startedAt,
      counters: {
        requests: counters.requests,
        errors4xx: counters.errors4xx,
        errors5xx: counters.errors5xx,
        commands: counters.commands,
        commandsFailed: counters.commandsFailed,
        byRoute: counters.byRouteTemplate,
        lastErrorAt: counters.lastErrorAt,
      },
      schedules: collectSchedules(),
      outbox: await readOutboxStats(service),
      datasources,
      // PG 池（DSN 模式）：进程级注册表读（跨应用全部 + 总量），PGlite 模式为空数组
      pools: pgPoolStats(),
    });
    // v0.0.4 是 Prometheus 接受的文本格式版本；必须显式声明，否则采集端只能猜
    reply.header("content-type", "text/plain; version=0.0.4; charset=utf-8");
    return reply.send(body);
  });

  /**
   * 只读项目配置（与 hub 同一份快照，req-20261101-distributed-app-binding §4.1）：
   * 前端与后端分开部署时，`?server=<本服务>` 一个参数即可同时拿到配置与后端。
   * 纪律：只读、只认 loopback Origin（与 hub 窄例外 4 一致）、载荷不含凭据（iam 已剥离）。
   * 多应用进程不给隐式清单——必须显式 `/api/app/<id>/…`，避免「取了别人的配置」。
   *
   * IAM 数据源=db 时（docs/requirements/iam-dual-source.md §4），`iam` 必须来自**运行中的
   * 加载器快照**而不是 `.modu/iam.json`：否则浏览器拿一份运行期根本没用的文件去画权限 UI，
   * 正好是「判定走库、工具走文件」的双源假象。file 模式保持原快照（零变化）。
   */
  const projectConfigOf = (handle: AppHandle): unknown => {
    const config = readProjectConfig(path.join(handle.entry.dir, ".modu"));
    if (handle.service.iamSourceKind !== "db") return config;
    // 与 readIam 的「凭据不出门」同一道出口（db 快照走 sanitizeIamValue，不另写一份剥离逻辑）
    return { ...config, iam: sanitizeIamValue(handle.service.iam.current().extended) };
  };

  /*
   * 只读配置的来源判定：回环放行，**显式 CORS 白名单也放行**（2026-12-11 intake #3）。
   *
   * 为什么必须补白名单：跨源部署（UI 在 hub/静态站、数据在 serve）时运维按文档配了
   * `MODU_CORS_ORIGINS`，其它 /api/* 全通，唯独配置端点只认回环 → 403。后果不是「少一个接口」：
   * workbench 拿不到 pages/menus，登录后就是空壳，而失败只落在控制台一行 warn ——
   * 正是「菜单/页面均无，无报错」。白名单是运维的显式声明，放行它不扩大可读面
   * （与 hub 静态面的 readonlyOriginAllowed 同一条尺度：公开的只读快照，本来就不含凭据）。
   */
  const configOriginAllowed = (origin: string | undefined): boolean =>
    loopbackOriginAllowed(origin) || (origin !== undefined && CORS_ORIGINS.includes(origin));

  app.get("/__modu/config", async (request, reply) => {
    const origin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
    if (!configOriginAllowed(origin)) return reply.code(403).send({ error: "只允许本机或显式跨源白名单来源" });
    const sole = soleHandle();
    if (!sole) {
      return reply.code(400).send({
        error: "多应用模式下配置端点必须显式指定应用",
        apps: [...handles.keys()],
      });
    }
    return projectConfigOf(sole);
  });

  /** 显式应用前缀的只读配置（同进程多应用 / 远程绑定带 ?app= 时使用） */
  app.get("/api/app/:appId/__modu/config", async (request, reply) => {
    const { appId } = request.params as { appId: string };
    const origin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
    if (!configOriginAllowed(origin)) return reply.code(403).send({ error: "只允许本机或显式跨源白名单来源" });
    const handle = handles.get(appId);
    if (!handle) return reply.code(404).send({ error: `应用不存在：${appId}`, apps: [...handles.keys()] });
    return projectConfigOf(handle);
  });

  /* ---------------------------------------------------------------- 配置热生效（v2.11 ①） */

  /*
   * `.modu/` 配置文件变更 → 重建该应用的 logic bundle。三条决策都写在这里，
   * 因为它们每个都是「另一种做法看起来也行」的分岔点：
   *
   * ① **走「应用句柄重启」，不走「原地换 bundle」**。原地重建被否掉，理由是风险太具体：
   *    命令按 id 注册进 executor（重复注册即报错，verify:programmability 正在盯这件事）、
   *    Scheduler 拿着旧的 ScheduleEntry 与已排定的定时器句柄、在途事务的参数已按旧 rules
   *    解析、数据代理的模型快照同源——逐字段换掉等于手搓一套热更新协议，而「换到一半」的
   *    中间态没人能解释。复用 `applyReload` 的「先停旧再起新」是已经验收过的装配路径：
   *    代价是重启窗口内该应用返回 503，换来的是「进程里不存在半新半旧的配置」。
   *
   * ② **只重启真正变了的 application**（逐应用指纹），且不复用清单重载那条路：
   *    清单决定「有哪些应用」，配置文件决定「这个应用怎么跑」。`planReload` 只比
   *    dir/dataDir（清单语义），配置变更对它不可见，所以这里手搓一个只含该应用的 plan。
   *
   * ③ **坏配置先验后换**：`precheckLogicBundle`（不连库）失败就直接拒收，旧实例继续服务。
   *    预检过了但新实例仍起不来（极少，如 dataDir 锁被别的进程抢走）时旧实例已经关了——
   *    这一种只能大声报错 + 观测面可见，不假装能回滚。诚实边界，写在注释里而不是藏起来。
   *
   * 单应用形态（只有 `MODU_PROJECT_DIR`、没有 apps.json）同样成立：监视的是**每个在跑句柄
   * 自己的项目目录**，与清单无关。
   */
  const CONFIG_WATCH = process.env.MODU_CONFIG_WATCH !== "0";
  /** 应用 id → 上次观测到的配置指纹（句柄被替换后必须重新对齐，见 syncConfigFingerprints） */
  const configFingerprints = new Map<string, string>();
  /** 应用 id → 第几代配置在跑（重启一次 +1；/health 与 /api/apps 可见） */
  const CONFIG_GENERATIONS = new Map<string, { generation: number; at: string; source: string }>();
  /** 应用 id → 最近一次被拒收的坏配置（**旧配置仍在服务**，这里记下为什么没换） */
  const CONFIG_REJECTS = new Map<string, { at: string; problems: string[] }>();
  /** 正在重启中的应用 id（同一应用不叠两次重启） */
  const configRestarting = new Set<string>();

  for (const handle of handles.values()) {
    configFingerprints.set(handle.entry.id, configFingerprint(handle.entry.dir));
    CONFIG_GENERATIONS.set(handle.entry.id, { generation: 0, at: new Date().toISOString(), source: "boot" });
  }

  /*
   * 重新对齐指纹：清单重载（新增/替换句柄）之后**必须**调。
   * 不对齐的后果很具体——「改清单里的 dir」会让新句柄还带着旧目录的指纹，
   * 下一轮监视就凭空多重启一次：既打断服务，也违背「只重启真正变化的」这条纪律。
   */
  const syncConfigFingerprints = (): void => {
    for (const [id, handle] of handles) {
      configFingerprints.set(id, configFingerprint(handle.entry.dir));
      if (!CONFIG_GENERATIONS.has(id)) {
        CONFIG_GENERATIONS.set(id, { generation: 0, at: new Date().toISOString(), source: "boot" });
      }
    }
    for (const id of [...configFingerprints.keys()]) if (!handles.has(id)) configFingerprints.delete(id);
    for (const id of [...CONFIG_GENERATIONS.keys()]) if (!handles.has(id)) CONFIG_GENERATIONS.delete(id);
  };

  /** /health.observability.configReload 与 /api/apps 的同一份口径 */
  const configReloadSnapshot = () => ({
    watchEnabled: CONFIG_WATCH,
    files: CONFIG_WATCH_FILES,
    apps: [...handles.keys()].map((id) => {
      const generation = CONFIG_GENERATIONS.get(id);
      return {
        id,
        generation: generation?.generation ?? 0,
        reloadedAt: generation?.at ?? null,
        source: generation?.source ?? "boot",
        rejected: CONFIG_REJECTS.get(id) ?? null,
      };
    }),
  });

  /** 单应用配置重载：预检 → 拒收（旧配置继续服务）或重启（代数 +1） */
  const reloadAppConfig = async (
    appId: string,
    why: string,
  ): Promise<{ ok: boolean; rejected: boolean; generation: number; problems: string[] }> => {
    const handle = handles.get(appId);
    const currentGeneration = CONFIG_GENERATIONS.get(appId)?.generation ?? 0;
    if (!handle) return { ok: false, rejected: false, generation: currentGeneration, problems: [`应用不存在：${appId}`] };
    if (configRestarting.has(appId)) {
      return { ok: false, rejected: false, generation: currentGeneration, problems: ["该应用已有一次配置重载在进行中"] };
    }
    configRestarting.add(appId);
    try {
      const problems = await precheckLogicBundle(handle.entry.dir);
      if (problems.length > 0) {
        CONFIG_REJECTS.set(appId, { at: new Date().toISOString(), problems });
        console.error(
          `[modu-server] 配置重载被拒（${appId}/${why}）：新配置有 ${problems.length} 处问题，` +
            `旧配置继续服务（在用第 ${currentGeneration} 代）`,
        );
        for (const problem of problems) console.error(`  - ${problem}`);
        return { ok: false, rejected: true, generation: currentGeneration, problems };
      }
      const plan: ReloadPlan = { added: [], removed: [], changed: [handle.entry], unchanged: [], problems: [] };
      const result = await applyReload(handles, plan);
      const next = handles.get(appId);
      if (!next) {
        // 旧实例已关、新实例没起来：只能大声失败（见上面 ③ 的诚实边界）
        console.error(`[modu-server] 配置重载失败（${appId}/${why}）：新实例未能起来，该应用暂时不可用`);
        for (const problem of result.problems) console.error(`  - ${problem}`);
        configFingerprints.set(appId, configFingerprint(handle.entry.dir));
        return { ok: false, rejected: false, generation: currentGeneration, problems: result.problems };
      }
      const generation = currentGeneration + 1;
      CONFIG_GENERATIONS.set(appId, { generation, at: new Date().toISOString(), source: why });
      CONFIG_REJECTS.delete(appId);
      configFingerprints.set(appId, configFingerprint(next.entry.dir));
      PROJECT_IDS.set(appId, readProjectId(path.join(next.entry.dir, ".modu")));
      console.log(`[modu-server] ${appId} 配置热重载完成（${why}）→ 第 ${generation} 代配置在跑`);
      return { ok: true, rejected: false, generation, problems: [] };
    } finally {
      configRestarting.delete(appId);
    }
  };

  /**
   * 应用重载（M.registry，P1）：改 `.modu/apps.json` 后**免重启**生效。
   *
   * 三种触发方式，同一套代码路径：
   *   ① 管理 API：`POST /api/apps/reload`（运维/CI 主动推）
   *   ② 信号：`SIGHUP`（传统做法，`kill -HUP <pid>`）
   *   ③ 文件监视：清单 mtime/size 变化后自动重载（默认开，`MODU_APPS_WATCH=0` 关）
   *
   * 三条纪律（与「热加载」这三个字的诱惑相反的纪律）：
   *   - **只重启变化的**：没变的应用连接/调度不动（见 `planReload`）；
   *   - **坏清单不动手**：新清单校验失败 → 整个重载拒绝，现有应用继续跑（不是半拆半建）；
   *   - **单应用失败不牵连**：一个应用起不来记进 problems，其余照常。
   */
  const reloadApps = async (why: string): Promise<{ ok: boolean; actions: unknown[]; problems: string[]; apps: string[] }> => {
    if (!manifestFile) {
      return { ok: false, actions: [], problems: ["没有 MODU_APPS_FILE：单应用形态（MODU_PROJECT_DIR/MODU_APPS）没有清单文件可重载"], apps: [...handles.keys()] };
    }
    let next: AppEntry[];
    try {
      next = resolveApps({ ...process.env, MODU_APPS: undefined, MODU_PROJECT_DIR: undefined }).apps;
    } catch (error) {
      return { ok: false, actions: [], problems: [error instanceof Error ? error.message : String(error)], apps: [...handles.keys()] };
    }
    const plan = planReload(handles, next);
    if (plan.problems.length > 0) {
      console.error(`[modu-server] 重载拒绝（${why}）：新清单有 ${plan.problems.length} 处问题，现有应用继续运行`);
      for (const problem of plan.problems) console.error(`  - ${problem}`);
      return { ok: false, actions: [], problems: plan.problems, apps: [...handles.keys()] };
    }
    /*
     * DSN 校验必须看**整份新清单**，不能只靠 startApps 的逐应用校验：
     * applyReload 是逐个 `startApps([entry])`，单元素列表永远看不出「多应用共库」。
     */
    const dsn = dsnProblems(next);
    if (dsn.length > 0) {
      console.error(`[modu-server] 重载拒绝（${why}）：DSN 配置不安全，现有应用继续运行`);
      for (const problem of dsn) console.error(`  - ${problem}`);
      return { ok: false, actions: [], problems: dsn, apps: [...handles.keys()] };
    }
    if (plan.added.length + plan.removed.length + plan.changed.length === 0) {
      return { ok: true, actions: [], problems: [], apps: [...handles.keys()] };
    }
    const result = await applyReload(handles, plan);
    // 句柄换了新实例 → 配置指纹重新对齐（否则配置监视会拿旧目录的指纹凭空多重启一次）
    syncConfigFingerprints();
    for (const entry of next) PROJECT_IDS.set(entry.id, readProjectId(path.join(entry.dir, ".modu")));
    console.log(
      `[modu-server] 重载完成（${why}）：` +
        `${result.actions.map((item) => `${item.action}:${item.id}`).join("、") || "无变化"}` +
        `${result.problems.length > 0 ? `（${result.problems.length} 处失败）` : ""}`,
    );
    return { ok: result.problems.length === 0, actions: result.actions, problems: result.problems, apps: [...handles.keys()] };
  };

  /** 管理面重载端点：**只从 127.0.0.1 或显式 CORS 白名单来的请求**（避免任意网页踢掉服务） */
  app.post("/api/apps/reload", async (request, reply) => {
    const origin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
    if (origin && !loopbackOriginAllowed(origin) && !CORS_ORIGINS.includes(origin)) {
      return reply.code(403).send({ error: "重载端点只接受本机或白名单来源" });
    }
    const guard = await requireAdmin(request, firstApp());
    if (guard.status !== 200) return reply.code(guard.status).send(guard.body);
    const result = await reloadApps("api");
    return reply.code(result.ok ? 200 : 422).send(result);
  });

  /** 每个应用的概要（多应用运维/验收用；管理面，v2.11 ③ 鉴权） */
  app.get("/api/apps", async (request, reply) => {
    const guard = await requireAdmin(request, firstApp());
    if (guard.status !== 200) return reply.code(guard.status).send(guard.body);
    const reloads = configReloadSnapshot().apps;
    return {
      source,
      apps: [...handles.values()].map((handle) => ({
        id: handle.entry.id,
        // 运维面只回 id / 项目 id / 版本与计数：不回绝对路径（换机器/交付时路径无意义，还会泄露目录结构）
        projectId: PROJECT_IDS.get(handle.entry.id) ?? null,
        version: VERSION,
        // 逻辑/插件/outbox 的概要口径属于服务（appSummary），宿主只补自己的状态
        ...handle.service.appSummary(),
        /** 本应用当前在用第几代配置、什么时候换的（v2.11 ① 热生效的可观测面） */
        configReload: reloads.find((item) => item.id === handle.entry.id) ?? null,
      })),
    };
  });

  // ---- 认证（server-runtime.md §1）----
  /*
   * 处理器接的是「服务解析函数」而不是服务实例：配置热重载会把应用句柄整个换掉，
   * 在装配期把 `service` 钉进闭包就等于让这条路由永久指向已经关闭的旧实例。
   */
  const loginHandler = (serviceOf: () => CommandService) => async (
    request: { body?: { username?: string; password?: string }; ip?: string },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const service = serviceOf();
    const { username, password } = request.body ?? {};
    if (!username || !password) return reply.code(400).send({ error: "username/password 必填" });
    const ip = request.ip ?? "unknown";
    const { locked, retryAfterSeconds } = check(username, ip);
    if (locked) {
      return reply.code(429).send({ error: "登录失败次数过多，已临时锁定", retryAfterSeconds });
    }
    const outcome = await service.login(username, password);
    if (!outcome.ok) {
      recordFailure(username, ip);
      return reply.code(401).send({ error: outcome.reason });
    }
    recordSuccess(username, ip);
    return reply.send({
      token: outcome.token,
      user: { id: outcome.userId, username },
      // 管理员刚重置过口令 → 前端请他去改，不阻断登录（见 LoginOutcome.mustChangePassword）
      mustChangePassword: outcome.mustChangePassword === true,
    });
  };
  app.post<{ Body: { username?: string; password?: string } }>("/api/auth/login", loginHandler(adminService) as never);

  /*
   * 演示登录提示（公开、无鉴权）：只有项目显式带 `.modu/demo-login.json` 才返回内容。
   * 该文件由桌面示例打包流程生成（账号只含页面演示账号，口令为演示口令）；普通/生产项目没有
   * 这个文件 → enabled:false，不会暴露 iam.json 或任何凭据。文件不存在/损坏一律静默停用。
   */
  app.get("/api/auth/demo-accounts", async (_request, reply) => {
    const handle = soleHandle();
    if (!handle) return reply.send({ ok: true, enabled: false, accounts: [] });
    try {
      const file = path.join(handle.entry.dir, ".modu", "demo-login.json");
      if (!existsSync(file)) return reply.send({ ok: true, enabled: false, accounts: [] });
      const raw = JSON.parse(readFileSync(file, "utf8")) as {
        enabled?: boolean;
        password?: unknown;
        defaultUsername?: unknown;
        accounts?: Array<{ username?: unknown; nickname?: unknown; role?: unknown; note?: unknown }>;
      };
      if (!raw || raw.enabled === false || !Array.isArray(raw.accounts)) {
        return reply.send({ ok: true, enabled: false, accounts: [] });
      }
      const accounts = raw.accounts
        .filter((item) => item && typeof item.username === "string" && item.username)
        .map((item) => ({
          username: item.username as string,
          ...(typeof item.nickname === "string" && item.nickname ? { nickname: item.nickname } : {}),
          role: typeof item.role === "string" ? item.role : "",
          note: typeof item.note === "string" ? item.note : "",
        }));
      if (accounts.length === 0) return reply.send({ ok: true, enabled: false, accounts: [] });
      reply.header("cache-control", "no-store");
      return reply.send({
        ok: true,
        enabled: true,
        password: typeof raw.password === "string" ? raw.password : "",
        defaultUsername: typeof raw.defaultUsername === "string" ? raw.defaultUsername : accounts[0].username,
        accounts,
      });
    } catch {
      return reply.send({ ok: true, enabled: false, accounts: [] });
    }
  });

  /*
   * `POST /api/auth/refresh` —— 滑动续期（v2.11 ③，server-runtime.md §1 早就写了这条路，
   * 现在才实现）。三条纪律：
   *  - **无效/过期/已注销 → 401**，并带可读原因码（TOKEN_EXPIRED / TOKEN_INVALID /
   *    TOKEN_REVOKED / PASSWORD_CHANGED / UNAUTHENTICATED）；
   *  - **续期是换发不是延长**：签新 jti 的同时把旧 jti 拉进吊销表。否则一次续期等于
   *    把 lifetime 翻倍，旧 token 也还在流通——那不是我想要的「登出能生效」；
   *  - **账号必须还在 IAM 且 active**：这里顺带体现了 v2.11 ② 的授权热生效——刚被停用
   *    的账号下一次续期就 401，不用等令牌自然过期。
   */
  const refreshHandler = (serviceOf: () => CommandService) => async (
    request: { headers: Record<string, unknown>; body?: unknown },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const service = serviceOf();
    const outcome = await authenticateRequest(request, service);
    if (!outcome.actor || !outcome.identity) {
      return reply.code(401).send({
        ok: false,
        error: { code: outcome.code ?? "UNAUTHENTICATED", message: outcome.reason ?? "续期需要携带有效令牌" },
      });
    }
    // 现读快照：iam.json 改了就是改了（统一加载器，不再有启动副本）
    const user = service.findUser(outcome.actor);
    if (!user || user.status !== "active") {
      return reply.code(401).send({
        ok: false,
        error: { code: "USER_NOT_ACTIVE", message: "账号不存在或已停用（IAM 已变更），不能续期" },
      });
    }
    const { jti, exp } = outcome.identity;
    if (jti) service.jwt.revoke(jti, exp);
    const token = await service.jwt.sign({ id: user.id, username: user.username });
    return reply.send({ token, user: { id: user.id, username: user.username }, expiresIn: service.jwt.ttlSeconds });
  };

  /*
   * `POST /api/auth/logout` —— 吊销**当前**令牌（v2.11 ③）。
   * 边界（诚实）：吊销表在**本进程内存**里，多实例部署下别的实例看不见（详见 jwtAuth.ts 头）。
   * 本次改造之前签发的旧令牌没有 jti，无法点对点注销 → 400 `NO_JTI`（不是静默成功）。
   */
  const logoutHandler = (serviceOf: () => CommandService) => async (
    request: { headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const service = serviceOf();
    const authorization = request.headers.authorization;
    if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) {
      return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "登出需要携带当前 Bearer 令牌" } });
    }
    const raw = authorization.slice("Bearer ".length);
    let identity: JwtIdentity;
    try {
      identity = await service.jwt.verify(raw);
    } catch (error) {
      const code = error instanceof JwtAuthError ? error.code : "TOKEN_INVALID";
      return reply.code(401).send({ ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } });
    }
    if (!identity.jti) {
      return reply.code(400).send({
        ok: false,
        error: { code: "NO_JTI", message: "该令牌没有 jti（本次改造之前签发的旧令牌），无法单独注销：请重新登录后使用新令牌，或等它自然过期" },
      });
    }
    service.jwt.revoke(identity.jti, identity.exp);
    return reply.send({ ok: true, revoked: true });
  };

  app.post("/api/auth/refresh", refreshHandler(adminService) as never);
  app.post("/api/auth/logout", logoutHandler(adminService) as never);

  /**
   * `PUT /api/auth/password` —— 用户自助改口令（P2 接线，`packages/core/src/security/password.ts`
   * 那个 TODO(P2 服务端化) 的服务端一半）。
   *
   * 为什么需要它而不复用 `PUT /api/system/users/:id/credential`：那条要求
   * `modu.system.user.write`，是**管理员替别人设口令**。用户改自己的口令不能走它 ——
   * 否则每个业务用户都得有一个「能改所有人口令」的权限码。
   *
   * 两件容易漏的事：
   *  1. **必须验旧口令**：只凭有效 token 就能改密，等于 token 泄露即账号丢失；
   *  2. **改完换发一枚 token**：`updated_at` 前移会让「改口令即失效」把刚才这枚令牌也作废
   *     （见 authenticateRequest 的秒粒度说明），不换发的话用户改完口令立刻被踢回登录页。
   */
  const changePasswordHandler = (serviceOf: () => CommandService) => async (
    request: { headers: Record<string, unknown>; body?: { currentPassword?: string; newPassword?: string } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const service = serviceOf();
    const outcome = await authenticateRequest(request, service);
    if (!outcome.actor) {
      return reply.code(401).send({
        ok: false,
        error: { code: outcome.code ?? "UNAUTHENTICATED", message: outcome.reason ?? "改口令需要有效令牌" },
      });
    }
    const { currentPassword, newPassword } = request.body ?? {};
    if (typeof currentPassword !== "string" || typeof newPassword !== "string") {
      return reply.code(400).send({ ok: false, error: { code: "BAD_INPUT", message: "currentPassword / newPassword 必填" } });
    }
    const result = await service.changePassword(outcome.actor, currentPassword, newPassword);
    if (!result.ok) {
      // 旧口令错是「你不是本人」而不是「参数不合法」：403，且不泄露账号是否存在
      const status = result.code === "PASSWORD_MISMATCH" ? 403 : 400;
      return reply.code(status).send({ ok: false, error: { code: result.code, message: result.reason } });
    }
    const user = service.findUser(outcome.actor);
    const token = user ? await service.jwt.sign({ id: user.id, username: user.username }) : undefined;
    return reply.send({ ok: true, token, mustChangePassword: false });
  };
  app.put("/api/auth/password", changePasswordHandler(adminService) as never);

  app.post<{ Body: { id_token?: string } }>("/api/auth/oidc", async (request, reply) => {
    const idToken = request.body?.id_token;
    if (!idToken) return reply.code(400).send({ error: "id_token 必填" });
    const outcome = await adminService().loginOidc(idToken);
    if (!outcome.ok) return reply.code(outcome.statusCode ?? 401).send({ error: outcome.reason });
    return reply.send({ token: outcome.token, user: { id: outcome.userId } });
  });

  app.get("/api/logic/bundle", async (request, reply) => {
    const guard = await requireAdmin(request, firstApp());
    if (guard.status !== 200) return reply.code(guard.status).send(guard.body);
    const service = adminService();
    return {
      rules: service.bundle.rules.map((rule) => ({ id: rule.id, kind: rule.kind })),
      machines: service.bundle.machines.map((machine) => ({ id: machine.id, resource: machine.resource })),
      commands: service.bundle.commands.map((command) => ({ id: command.id, permission: command.permission })),
      integrations: service.bundle.integrations.map((integration) => ({ id: integration.id, effect: integration.effect })),
      functions: (service.bundle.functions ?? []).map((fn) => ({ name: fn.name, params: fn.params ?? null })),
    };
  });

  /*
   * ---- 系统管理（R2-A）：IAM 读写 + 菜单/字典/口令/审计端点 ----
   *
   * 全部路由注册走 enterpriseSurface seam（docs/requirements/editions.md §3.2）：
   * 路由块整体搬进 systemRoutes.ts（企业实现），本文件只保留装配依赖——
   * `iamTarget`（附件等社区端点仍复用它的显性应用定位纪律）与 `resolveActor`。
   * 社区版构建把 seam 换成 stub：`/api/system/*` 不注册，请求自然 404；
   * IAM 的 **CLI 写通道**（`modu admin iam`）不在 seam 里，社区版保留（拍板 ②）。
   */
  const iamTarget = (appId?: string): { handle?: AppHandle; error?: { status: number; body: unknown } } => {
    if (appId) {
      const handle = handles.get(appId);
      return handle
        ? { handle }
        : { error: { status: 404, body: { error: "APP_NOT_FOUND", appId } } };
    }
    // 每次现取单应用句柄（配置热重载会换掉它；常量会把路由钉在已关闭的旧实例上）
    const sole = soleHandle();
    if (sole) return { handle: sole };
    return {
      error: {
        status: 404,
        body: { error: "APP_ID_REQUIRED", message: "多应用部署请用 /api/app/<appId>/system/iam 显式指定应用" },
      },
    };
  };

  registerSystemRoutes({ app, iamTarget, resolveActor });

  /*
   * ---- 附件（AGENTS.md 铁律 2 v2.11 ②）：modu 自有存储通道 ----
   *
   * 上传/下载的鉴权、大小、审计全在 `attachments.ts`（纯函数可门禁断言）；
   * 这里只做三件事：找应用（复用 iamTarget 的显式性纪律）、解身份、落响应头。
   * 下载响应默认 `Content-Disposition: attachment`——附件永远不是可内联渲染的页面。
   * 例外是一组**浏览器渲染也不会执行脚本**的类型（图片、PDF）：这些走 `inline`，
   * 业务页面的「查看扫描件」才能在浏览器里直接打开原件，而不是每次都弹下载。
   * 危险类型（html / svg / xml）在上传侧已降级 octet-stream，这里再兜一层：不在白名单
   * 就一律 attachment，且始终带 nosniff（不靠扩展名猜类型）。
   */
  const attachmentCtx = (handle: AppHandle, actor: string | undefined): AttachmentContext => ({
    projectDir: handle.entry.dir,
    store: attachmentStores.get(handle.entry.dir),
    db: handle.service.db as unknown as AttachmentDb,
    allow: (permission, who) => handle.service.authorizer.allow(permission, who),
    actor,
  });

  const attachmentUploadRoute = async (
    request: { body?: unknown; params?: { appId?: string }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const target = iamTarget(request.params?.appId);
    if (!target.handle) return reply.code(target.error!.status).send(target.error!.body);
    const actor = await resolveActor(request, target.handle.service);
    const out = await handleAttachmentUpload(attachmentCtx(target.handle, actor), request.body);
    return reply.code(out.status).send(out.body);
  };

  const shareCreate = async (
    request: { body?: { dataSource?: unknown; resource?: unknown; recordId?: unknown; expiresAt?: unknown }; params?: { appId?: string }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const target = iamTarget(request.params?.appId);
    if (!target.handle) return reply.code(target.error!.status).send(target.error!.body);
    const actor = await resolveActor(request, target.handle.service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "创建分享需要认证" } });
    const dataSource = typeof request.body?.dataSource === "string" ? request.body.dataSource : "";
    const resource = typeof request.body?.resource === "string" ? request.body.resource : "";
    const recordId = typeof request.body?.recordId === "string" ? request.body.recordId : "";
    if (!dataSource || !resource || !recordId) return reply.code(422).send({ ok: false, error: { code: "SHARE_INVALID", message: "dataSource/resource/recordId 必填" } });
    if (!(await target.handle.service.authorizer.allow(resourcePermission(resource, "read"), actor))) {
      return reply.code(403).send({ ok: false, error: { code: "PERMISSION_DENIED", message: `缺少权限码：${resourcePermission(resource, "read")}` } });
    }
    const expiresRaw = typeof request.body?.expiresAt === "string" && request.body.expiresAt !== "" ? request.body.expiresAt : undefined;
    if (expiresRaw && !Number.isFinite(Date.parse(expiresRaw))) return reply.code(422).send({ ok: false, error: { code: "SHARE_INVALID", message: "expiresAt 必须是可解析时间" } });
    const token = randomBytes(24).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const created = await target.handle.service.store.createShareLink({ tokenHash, dataSource, resource, recordId, createdBy: actor, expiresAt: expiresRaw });
    await target.handle.service.store.writeAudit({ runId: `share-${created.id}`, command: "share.create", actor, source: "api", at: new Date().toISOString(), status: "ok", inputSummary: `${dataSource}/${resource}#${recordId}`, slotTimings: {}, calls: [] } as CommandAuditEntry);
    return reply.send({ ok: true, id: created.id, token, url: `/api/share/${token}`, pageUrl: `/#/share/${token}` });
  };

  const shareOpen = async (
    request: { params?: { appId?: string; token?: string } },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const target = iamTarget(request.params?.appId);
    if (!target.handle) return reply.code(target.error!.status).send(target.error!.body);
    const tokenHash = createHash("sha256").update(String(request.params?.token ?? "")).digest("hex");
    const link = await target.handle.service.store.findShareLink(tokenHash);
    if (!link || link.revoked === true) return reply.code(404).send({ ok: false, error: { code: "SHARE_NOT_FOUND", message: "分享不存在或已撤销" } });
    const expiresAt = typeof link.expires_at === "string" ? Date.parse(link.expires_at) : NaN;
    if (Number.isFinite(expiresAt) && expiresAt < Date.now()) return reply.code(410).send({ ok: false, error: { code: "SHARE_EXPIRED", message: "分享已过期" } });
    try {
      const result = await target.handle.service.proxy.read(String(link.created_by), String(link.data_source), String(link.resource), new URLSearchParams({ id: `eq.${String(link.record_id)}` }));
      const row = Array.isArray(result.rows) ? result.rows.find((item) => String((item as Record<string, unknown>).id ?? "") === String(link.record_id)) : undefined;
      if (!row) return reply.code(404).send({ ok: false, error: { code: "SHARE_ROW_NOT_FOUND", message: "分享记录不存在或无权访问" } });
      return reply.send({ ok: true, row, share: { expiresAt: link.expires_at ?? null } });
    } catch (error) {
      return reply.code(403).send({ ok: false, error: { code: "SHARE_FORBIDDEN", message: error instanceof Error ? error.message : "分享记录不可读" } });
    }
  };

  const shareRevoke = async (
    request: { params?: { appId?: string; id?: string }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const target = iamTarget(request.params?.appId);
    if (!target.handle) return reply.code(target.error!.status).send(target.error!.body);
    const actor = await resolveActor(request, target.handle.service);
    if (!actor) return reply.code(401).send({ ok: false, error: { code: "UNAUTHENTICATED", message: "撤销分享需要认证" } });
    const revoked = await target.handle.service.store.revokeShareLink(String(request.params?.id ?? ""), actor);
    return revoked ? reply.send({ ok: true }) : reply.code(404).send({ ok: false, error: { code: "SHARE_NOT_FOUND", message: "分享不存在或不属于你" } });
  };

  const attachmentListRoute = async (
    request: { query?: { limit?: string; all?: string }; params?: { appId?: string }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const target = iamTarget(request.params?.appId);
    if (!target.handle) return reply.code(target.error!.status).send(target.error!.body);
    const actor = await resolveActor(request, target.handle.service);
    const limit = Number.parseInt(request.query?.limit ?? "100", 10);
    const out = await handleAttachmentList(attachmentCtx(target.handle, actor), { limit: Number.isFinite(limit) ? limit : 100, all: request.query?.all === "1" });
    return reply.code(out.status).send(out.body);
  };

  const attachmentDeleteRoute = async (
    request: { params?: { appId?: string; id?: string }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const target = iamTarget(request.params?.appId);
    if (!target.handle) return reply.code(target.error!.status).send(target.error!.body);
    const actor = await resolveActor(request, target.handle.service);
    const out = await handleAttachmentDelete(attachmentCtx(target.handle, actor), String(request.params?.id ?? ""));
    return reply.code(out.status).send(out.body);
  };

  const attachmentDownloadRoute = async (
    request: { params?: { appId?: string; id?: string }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; header: (name: string, value: string) => void; send: (body: unknown) => unknown },
  ) => {
    const target = iamTarget(request.params?.appId);
    if (!target.handle) return reply.code(target.error!.status).send(target.error!.body);
    const actor = await resolveActor(request, target.handle.service);
    const id = String(request.params?.id ?? "");
    const out = await handleAttachmentDownload(attachmentCtx(target.handle, actor), id);
    if (out.file) {
      const asciiName = out.file.filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
      /**
       * 可内联预览的类型白名单。只收「浏览器拿来渲染但不会执行脚本」的格式：
       * 图片与 PDF。svg / html / xml 绝不进来——它们是 XSS 载体。
       */
      const previewMime = new Set([
        "image/png",
        "image/jpeg",
        "image/gif",
        "image/webp",
        "image/bmp",
        "image/avif",
        "application/pdf",
      ]);
      const disposition = previewMime.has(out.file.mime.toLowerCase()) ? "inline" : "attachment";
      reply.header("content-type", out.file.mime);
      reply.header("x-content-type-options", "nosniff");
      reply.header(
        "content-disposition",
        `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(out.file.filename)}`,
      );
      return reply.send(out.file.content);
    }
    return reply.code(out.status).send(out.body);
  };

  const attachmentPreviewTicketRoute = async (
    request: { params?: { appId?: string; id?: string }; headers: Record<string, unknown> },
    reply: { code: (status: number) => { send: (body: unknown) => unknown }; send: (body: unknown) => unknown },
  ) => {
    const target = iamTarget(request.params?.appId);
    if (!target.handle) return reply.code(target.error!.status).send(target.error!.body);
    const actor = await resolveActor(request, target.handle.service);
    const out = await handleAttachmentPreviewTicket(
      attachmentCtx(target.handle, actor),
      String(request.params?.id ?? ""),
    );
    return reply.code(out.status).send(out.body);
  };

  const attachmentPreviewContentRoute = async (
    request: { params?: { appId?: string }; headers: Record<string, unknown> },
    reply: {
      code: (status: number) => { send: (body: unknown) => unknown };
      header: (name: string, value: string) => void;
      send: (body: unknown) => unknown;
    },
  ) => {
    const target = iamTarget(request.params?.appId);
    if (!target.handle) return reply.code(target.error!.status).send(target.error!.body);
    const range = typeof request.headers.range === "string" ? request.headers.range : undefined;
    const ticket = typeof request.headers["x-modu-preview-ticket"] === "string"
      ? request.headers["x-modu-preview-ticket"]
      : "";
    /*
     * 此处不解析 Bearer：短票据即能力，身份/权限在签发时已判定；
     * handler 仍会用票据绑定的 actor 逐次复核读权限（撤权在 TTL 内立即生效）。
     */
    const out = await handleAttachmentPreviewContent(
      attachmentCtx(target.handle, undefined),
      ticket,
      range,
    );
    for (const [name, value] of Object.entries(out.headers ?? {})) reply.header(name, value);
    if (out.stream) return reply.code(out.status).send(out.stream);
    return reply.code(out.status).send(out.body);
  };

  app.post("/api/attachments", attachmentUploadRoute as never);
  app.get("/api/attachments", attachmentListRoute as never);
  app.delete("/api/attachments/:id", attachmentDeleteRoute as never);
  app.post("/api/attachments/:id/preview", attachmentPreviewTicketRoute as never);
  app.get("/api/preview/content", attachmentPreviewContentRoute as never);
  app.post("/api/share", shareCreate as never);
  app.get("/api/share/:token", shareOpen as never);
  app.delete("/api/share/:id", shareRevoke as never);
  app.post("/api/app/:appId/share", shareCreate as never);
  app.get("/api/app/:appId/share/:token", shareOpen as never);
  app.delete("/api/app/:appId/share/:id", shareRevoke as never);
  app.get("/api/attachments/:id", attachmentDownloadRoute as never);
  app.post("/api/app/:appId/attachments", attachmentUploadRoute as never);
  app.get("/api/app/:appId/attachments", attachmentListRoute as never);
  app.delete("/api/app/:appId/attachments/:id", attachmentDeleteRoute as never);
  app.get("/api/app/:appId/attachments/:id", attachmentDownloadRoute as never);
  app.post("/api/app/:appId/attachments/:id/preview", attachmentPreviewTicketRoute as never);
  app.get("/api/app/:appId/preview/content", attachmentPreviewContentRoute as never);

  /**
   * 审计过滤参数解析：`GET /api/logic/audit` 与 `GET /api/logic/audit/export` **同一套语义**。
   *
   * 非法 status/source 静默忽略（既有查询行为不变）：筛选值错了就少筛，比把排障请求
   * 直接打回更实用。导出端点的 `format` 是**格式**不是筛选，所以那边单独 400。
   */
  const auditFiltersFrom = (query: Record<string, string | undefined>): AuditQuery => {
    const status = query.status;
    const source = query.source;
    return {
      traceId: query.traceId ?? undefined,
      runId: query.runId ?? undefined,
      command: query.command ?? undefined,
      actor: query.actor ?? undefined,
      status: (["ok", "rejected", "failed", "replay", "dryrun"] as const).includes(status as never)
        ? (status as "ok" | "rejected" | "failed" | "replay" | "dryrun")
        : undefined,
      source: (["ui", "import", "api", "timer"] as const).includes(source as never)
        ? (source as "ui" | "import" | "api" | "timer")
        : undefined,
      since: query.since ?? undefined,
      until: query.until ?? undefined,
    };
  };

  // 审计查询（P1）：过滤 / 分页 / 按 traceId 串联。
  // 兼容老调用：不带任何参数时与原先 `{ entries }` 形状一致（多出 total/limit/offset 字段）。
  app.get<{ Querystring: Record<string, string | undefined> }>("/api/logic/audit", async (request, reply) => {
    const guard = await requireAdmin(request, firstApp());
    if (guard.status !== 200) return reply.code(guard.status).send(guard.body);
    const query = request.query ?? {};
    const num = (raw: string | undefined): number | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : undefined;
    };
    return adminService().store.queryAudit({
      ...auditFiltersFrom(query),
      limit: num(query.limit),
      offset: num(query.offset),
    });
  });

  /** 导出封顶（行）：同步请求不能把内存与响应时间交给调用方决定 */
  const AUDIT_EXPORT_LIMIT = 5000;
  /** 单页读取上限（store.queryAudit 的 limit 上限就是 500，导出用满页减少往返） */
  const AUDIT_EXPORT_PAGE = 500;

  /**
   * 审计导出（L1.audit，P2 可观测增强）：`GET /api/logic/audit/export?format=csv|jsonl`。
   *
   * 为什么要有：审计查询能「看」不能「拿走」——排障对账、监管取证、跨系统对账都需要
   * 把一段时间的命令审计落成文件。这里**复用同一套过滤**（traceId/runId/command/actor/
   * status/source/since/until），不另造查询语言，导出结果与 `/api/logic/audit` 一致。
   *
   * 纪律：
   *   - **封顶 5000 行**；命中超过上限时响应头 `x-modu-truncated: 1`，
   *     并附 `x-modu-total`（真实命中数）与 `x-modu-export-rows`（本次导出行数）。
   *     为什么用响应头而不是「末行塞元数据」：jsonl 的消费者不该为了元数据去解析最后一行，
   *     也不能把元数据混进数据行（那是「格式里藏约定」）。
   *   - CSV 按 RFC4180 转义 + 公式注入防护（见 csvField）：导出文件常被 Excel 打开。
   *   - 不导出 inputSummary/calls（见 AuditExportRow 注释）。
   *   - 与 `GET /api/logic/audit` 同一信任级（管理面；server-runtime.md 的既有边界——
   *     两者都不单独鉴权，鉴权在数据代理/命令链路上）。
   */
  app.get<{ Querystring: Record<string, string | undefined> }>("/api/logic/audit/export", async (request, reply) => {
    const guard = await requireAdmin(request, firstApp());
    if (guard.status !== 200) return reply.code(guard.status).send(guard.body);
    const query = request.query ?? {};
    // 缺省与「显式给空串」都按 jsonl：`?format=` 是手写命令时最常见的空参数形态，不该 400
    const requestedFormat = (query.format ?? "").trim().toLowerCase();
    const format = requestedFormat === "" ? "jsonl" : requestedFormat;
    if (format !== "csv" && format !== "jsonl") {
      return reply.code(400).send({
        ok: false,
        error: { code: "EXPORT_FORMAT_UNSUPPORTED", message: `不支持的导出格式：${format}（可选 csv / jsonl）` },
      });
    }
    const service = adminService();
    const filters = auditFiltersFrom(query);
    // 先取一页拿到 total，再按需要翻页——queryAudit 单页上限 500，一次读不出 5000
    const first = await service.store.queryAudit({ ...filters, limit: AUDIT_EXPORT_PAGE, offset: 0 });
    const total = first.total;
    const wanted = Math.min(total, AUDIT_EXPORT_LIMIT);
    const entries: CommandAuditEntry[] = [...first.entries];
    while (entries.length < wanted) {
      const page = await service.store.queryAudit({ ...filters, limit: AUDIT_EXPORT_PAGE, offset: entries.length });
      if (page.entries.length === 0) break; // 并发写入导致 total 抖动时不死循环
      entries.push(...page.entries);
    }
    const exportRows = entries.slice(0, AUDIT_EXPORT_LIMIT).map(toAuditExportRow);
    const truncated = total > AUDIT_EXPORT_LIMIT;
    const extension = format === "csv" ? "csv" : "jsonl";
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    reply.header("content-disposition", `attachment; filename="modu-audit-${stamp}.${extension}"`);
    reply.header("x-modu-export-rows", String(exportRows.length));
    reply.header("x-modu-truncated", truncated ? "1" : "0");
    if (truncated) reply.header("x-modu-total", String(total));
    if (format === "csv") {
      reply.header("content-type", "text/csv; charset=utf-8");
      return reply.send(renderAuditCsv(exportRows));
    }
    reply.header("content-type", "application/x-ndjson; charset=utf-8");
    const body = exportRows.map((row) => JSON.stringify(row)).join("\n");
    return reply.send(body.length > 0 ? `${body}\n` : "");
  });
  app.get("/api/logic/outbox", async (request, reply) => {
    const guard = await requireAdmin(request, firstApp());
    if (guard.status !== 200) return reply.code(guard.status).send(guard.body);
    return { events: await adminService().store.listOutbox() };
  });
  app.get("/api/logic/data-access", async (request, reply) => {
    const guard = await requireAdmin(request, firstApp());
    if (guard.status !== 200) return reply.code(guard.status).send(guard.body);
    return { entries: await adminService().store.listDataAccessLog() };
  });

  /*
   * 数据源健康（D.datasources，P1）：`?refresh=1` 触发真探测，否则回上次结果。
   *
   * 为什么默认不探测：探测是**出网请求**，一个运维面板每秒刷新一次就会变成
   * 每秒打一遍所有数据源。默认读缓存，需要新鲜数据时显式 `?refresh=1`。
   */
  app.get<{ Querystring: { refresh?: string; ds?: string } }>("/api/datasources/health", async (request, reply) => {
    const guard = await requireAdmin(request, firstApp());
    if (guard.status !== 200) return reply.code(guard.status).send(guard.body);
    const service = adminService();
    if (request.query?.refresh === "1") return service.proxy.checkHealth(request.query.ds ?? undefined);
    return service.proxy.healthSnapshot();
  });

  app.get<{ Params: { permission: string }; Querystring: { actor?: string; orgField?: string; ownerField?: string } }>(
    "/api/scope/:permission",
    async (request, reply) => {
      // 管理面诊断端点（v2.11 ③）：可带任意 actor 探数据范围条件，绝不能匿名可达
      const guard = await requireAdmin(request, firstApp());
      if (guard.status !== 200) return reply.code(guard.status).send(guard.body);
      return {
        permission: request.params.permission,
        actor: request.query.actor ?? null,
        conditions: adminService().authorizer.scopeConditions(request.params.permission, request.query.actor ?? "", {
          ...(request.query.orgField ? { orgField: request.query.orgField } : {}),
          ...(request.query.ownerField ? { ownerField: request.query.ownerField } : {}),
        }),
      };
    },
  );

  // ---- 注册：单应用兼容路由（旧路径）+ 多应用显式路由 ----
  /*
   * 单应用短路径（`/api/...`）：路由**每条一次解析**，不在装配期绑定 service。
   *
   * 为什么（v2.11 ①）：配置热重载换了应用句柄，如果短路径还在用装配期抓来的那个
   * `sole.service`，请求会打到已经 close() 的旧 CommandService 上——症状是「改完配置，
   * 老路由全废」。注册条件仍按启动时的形态判定（单应用形态才有短路径，
   * 多应用必须显式 `/api/app/<id>/...`，与既有纪律一致）；重启窗口内句柄暂时不在表里，
   * 回 503 让人重试，而不是悄悄落到别的实例上。
   */
  const soleRoute = (
    make: (service: CommandService) => unknown,
    method: "get" | "post" | "put" | "patch" | "delete",
    url: string,
  ): void => {
    app[method](url, (async (request: { params?: Record<string, string> }, reply: { code: (n: number) => { send: (b: unknown) => unknown }; send: (b: unknown) => unknown }) => {
      const handle = soleHandle();
      if (!handle) {
        return reply.code(503).send({ error: "单应用正在热重载，请稍后重试", retryAfter: 1 });
      }
      const handler = make(handle.service) as unknown as (r: unknown, p: unknown) => unknown;
      return handler(request, reply);
    }) as never);
  };

  // ---- 入向 webhook（hooks.json；L3 事件入向唯一入口，server-runtime.md §7）----
  // 认证 = Bearer token（从 hooks[].tokenRef 指向的 env 解析）；落点 = models.json 声明的真表；
  // payload 字段经 fields 白名单映射；dedupeBy 幂等；每次调用（含 401/404）落审计。
  /*
   * `/v1`：对外 REST 门面（纯后端模式）。未配置 api.json 时整体不可用（默认全关）。
   * 注册为通配路由：路径分派与鉴权都在 apiV1.ts 里，避免 main.ts 继续膨胀。
   */
  const v1Route = (service: CommandService | undefined, method: "GET" | "POST") => {
    return async (
      request: { raw?: { url?: string }; headers?: Record<string, unknown>; body?: unknown },
      reply: {
        code: (status: number) => { send: (body: unknown) => unknown };
        header?: (key: string, value: string) => void;
        send: (body: unknown) => unknown;
        callNotFound?: () => unknown;
      },
    ): Promise<unknown> => {
      if (!service) {
        const out = v1Failure(503, "SERVICE_NOT_READY", "单应用正在热重载，请稍后重试");
        return reply.code(out.status).send(out.body);
      }
      const dir = projectDirOf(service);
      if (!dir) {
        const out = v1Failure(500, "PROJECT_DIR_MISSING", "找不到项目目录");
        return reply.code(out.status).send(out.body);
      }
      let project: { id?: string; title?: string } = {};
      try {
        project = JSON.parse(readFileSync(path.join(dir, ".modu", "project.json"), "utf8")) as typeof project;
      } catch {
        /* 缺 project.json：健康检查里 project 为 null，不影响其它接口 */
      }
      const outcome = await handleV1({
        service,
        projectDir: dir,
        project,
        method,
        url: request.raw?.url ?? "/",
        headers: request.headers ?? {},
        body: request.body,
      });
      // 不是本项目的对外路径：交回原兜底（静态托管 / 404），不要在这里吞掉页面请求
      if (!outcome) {
        if (reply.callNotFound) return reply.callNotFound();
        const out = v1Failure(404, "NOT_FOUND", "没有这个接口");
        return reply.code(out.status).send(out.body);
      }
      for (const [key, value] of Object.entries(outcome.headers ?? {})) reply.header?.(key, value);
      return reply.code(outcome.status).send(outcome.body);
    };
  };

  /**
   * 业务 handlers（C1 残项）：注入 main 持有的 seam，factory 住在 routes.ts——
   * route 级语义从此可 headless 断言，main 只剩装配。
   */
  const H = createBusinessHandlers({
    resolveActor,
    projectDirOf,
    matchServicePeer,
    authDisabled: () => AUTH_DISABLED,
    counters,
    firstApp,
    requireAdmin,
  });

  /**
   * 业务路由的**单一声明表**：单应用短路径（`/api/...`）与多应用前缀
   * （`/api/app/:appId/...`）都从这张表注册。
   *
   * 为什么必须一张表：旧实现是两份手工同步的清单（37 行 + 38 行）——新端点要记得
   * 同时改两处，漏一处就是「单应用能用、多应用下 404」（或反过来），而且没有任何
   * 门禁拦得住这种漏。表只声明「后缀 + 方法 + handler 工厂」；service 的**解析时机**
   * 由两个注册循环各自负责（热重载语义：每请求解析，不在装配期绑定实例，见 soleRoute 注释）。
   * `/api/auth/login`（管理面）与 `/v1` 通配门面不在此表——前者的注册对象是 admin
   * 服务而非应用服务，后者按 api.json 的 basePath 通配。
   */
  const APP_ROUTES: ReadonlyArray<{
    suffix: string;
    method: "get" | "post" | "put" | "patch" | "delete";
    make: (service: CommandService) => unknown;
  }> = [
    { suffix: "data/:ds/:resource", method: "get", make: (s) => H.dataRead(s) },
    { suffix: "data/:ds/:resource", method: "post", make: (s) => H.dataWrite(s, "POST") },
    { suffix: "data/:ds/:resource", method: "patch", make: (s) => H.dataWrite(s, "PATCH") },
    { suffix: "data/:ds/:resource", method: "delete", make: (s) => H.dataWrite(s, "DELETE") },
    { suffix: "params", method: "get", make: (s) => H.paramsGet(s) },
    { suffix: "params/:scope/:key", method: "put", make: (s) => H.paramsPut(s) },
    { suffix: "params/:scope/:key", method: "delete", make: (s) => H.paramsDelete(s) },
    { suffix: "prefs/:key", method: "get", make: (s) => H.prefGet(s) },
    { suffix: "prefs/:key", method: "put", make: (s) => H.prefPut(s) },
    { suffix: "approvals", method: "get", make: (s) => H.approvalsGet(s) },
    { suffix: "approvals/definitions", method: "get", make: (s) => H.approvalDefinitions(s) },
    { suffix: "approvals/:id/submit", method: "post", make: (s) => H.approvalSubmit(s) },
    { suffix: "approvals/instances/:id/approve", method: "post", make: (s) => H.approvalDecide(s, "approve") },
    { suffix: "approvals/instances/:id/reject", method: "post", make: (s) => H.approvalDecide(s, "reject") },
    { suffix: "approvals/instances/:id/withdraw", method: "post", make: (s) => H.approvalWithdraw(s) },
    { suffix: "approvals/instances/:id/transfer", method: "post", make: (s) => H.approvalTransfer(s) },
    { suffix: "approvals/instances/:id/add-sign", method: "post", make: (s) => H.approvalAddSign(s) },
    { suffix: "approvals/delegations", method: "get", make: (s) => H.approvalDelegationsGet(s) },
    { suffix: "approvals/delegations", method: "post", make: (s) => H.approvalDelegationsPost(s) },
    { suffix: "approvals/delegations/:id", method: "delete", make: (s) => H.approvalDelegationsDelete(s) },
    { suffix: "print/templates", method: "get", make: (s) => H.printTemplatesGet(s) },
    { suffix: "print/templates/:id/preview", method: "post", make: (s) => H.printPreview(s) },
    { suffix: "print/templates/:id/render", method: "post", make: (s) => H.printRender(s) },
    { suffix: "history", method: "get", make: (s) => H.historyGet(s) },
    { suffix: "history/export", method: "get", make: (s) => H.historyExport(s) },
    { suffix: "history/prune", method: "post", make: (s) => H.historyPrune(s) },
    { suffix: "notifications", method: "get", make: (s) => H.notificationsGet(s) },
    { suffix: "notifications/send", method: "post", make: (s) => H.notificationSend(s) },
    { suffix: "notifications/preferences", method: "get", make: (s) => H.notificationPrefsGet(s) },
    { suffix: "notifications/preferences", method: "put", make: (s) => H.notificationPrefsPut(s) },
    { suffix: "notifications/read-all", method: "post", make: (s) => H.notificationReadAll(s) },
    { suffix: "notifications/:id/read", method: "post", make: (s) => H.notificationRead(s) },
    { suffix: "automations/:id/run", method: "post", make: (s) => H.automationRun(s) },
    { suffix: "analytics/metrics", method: "get", make: (s) => H.analyticsMetrics(s) },
    { suffix: "resources", method: "get", make: (s) => H.dataResources(s) },
    // 原生工作流（N2）：按需加载——清单声明（kind 插件）经 Pro 启动器注入 MODU_WORKFLOW_NATIVE=1 才挂出；
    // 不启用 = 零存在（workflow-native.md「零依赖、按需」）
    ...(process.env.MODU_WORKFLOW_NATIVE === "1"
      ? [
          { suffix: "workflow/designers/process", method: "get" as const, make: (s: CommandService) => H.wfDesignerProcess(s) },
          { suffix: "workflow/designers/form", method: "get" as const, make: (s: CommandService) => H.wfDesignerForm(s) },
          { suffix: "workflow/designers/:asset", method: "get" as const, make: (s: CommandService) => H.wfDesignerAsset(s) },
          { suffix: "workflow/templates", method: "get" as const, make: (s: CommandService) => H.wfTemplatesList(s) },
          { suffix: "workflow/templates", method: "post" as const, make: (s: CommandService) => H.wfTemplateSave(s) },
          { suffix: "workflow/templates/:key", method: "delete" as const, make: (s: CommandService) => H.wfTemplateDelete(s) },
          { suffix: "workflow/definitions/import-engine", method: "post" as const, make: (s: CommandService) => H.wfEngineImport(s) },
          { suffix: "workflow/definitions/validate", method: "post" as const, make: (s: CommandService) => H.wfDefinitionValidate(s) },
          { suffix: "workflow/definitions", method: "get" as const, make: (s: CommandService) => H.wfDefinitionsList(s) },
          { suffix: "workflow/definitions", method: "post" as const, make: (s: CommandService) => H.wfDefinitionImport(s) },
          { suffix: "workflow/definitions/:key", method: "get" as const, make: (s: CommandService) => H.wfDefinitionGet(s) },
          { suffix: "workflow/tasks", method: "get" as const, make: (s: CommandService) => H.wfTasksList(s) },
          { suffix: "workflow/instances", method: "post" as const, make: (s: CommandService) => H.wfStart(s) },
          { suffix: "workflow/instances/:id", method: "get" as const, make: (s: CommandService) => H.wfInstanceGet(s) },
          { suffix: "workflow/definitions/:key/:version/:action", method: "post" as const, make: (s: CommandService) => H.wfDefinitionLifecycle(s) },
          { suffix: "workflow/instances/:id/migrate", method: "post" as const, make: (s: CommandService) => H.wfMigrate(s) },
          { suffix: "workflow/instances", method: "get" as const, make: (s: CommandService) => H.wfList(s) },
          { suffix: "workflow/instances/:id/comments", method: "post" as const, make: (s: CommandService) => H.wfComment(s) },
          { suffix: "workflow/instances/:id/urge", method: "post" as const, make: (s: CommandService) => H.wfUrge(s) },
          { suffix: "workflow/instances/terminate-bulk", method: "post" as const, make: (s: CommandService) => H.wfTerminateBulk(s) },
          { suffix: "workflow/admin/archive", method: "post" as const, make: (s: CommandService) => H.wfArchive(s) },
          { suffix: "workflow/instances/:id/terminate", method: "post" as const, make: (s: CommandService) => H.wfTerminate(s) },
          { suffix: "workflow/admin/dead-letters/:id/requeue", method: "post" as const, make: (s: CommandService) => H.wfRequeueDeadLetter(s) },
          { suffix: "workflow/triggers/:key", method: "post" as const, make: (s: CommandService) => H.wfTrigger(s) },
          { suffix: "workflow/triggers/run-schedule", method: "post" as const, make: (s: CommandService) => H.wfScheduleRun(s) },
          { suffix: "workflow/drafts", method: "post" as const, make: (s: CommandService) => H.wfDraftCreate(s) },
          { suffix: "workflow/instances/:id/submit", method: "post" as const, make: (s: CommandService) => H.wfDraftSubmit(s) },
          { suffix: "workflow/instances/:id/draft-delete", method: "post" as const, make: (s: CommandService) => H.wfDraftDelete(s) },
          { suffix: "workflow/instances/:id/claim", method: "post" as const, make: (s: CommandService) => H.wfClaim(s) },
          { suffix: "workflow/instances/:id/suspend", method: "post" as const, make: (s: CommandService) => H.wfSuspend(s) },
          { suffix: "workflow/instances/:id/resume", method: "post" as const, make: (s: CommandService) => H.wfResume(s) },
          { suffix: "workflow/instances/:id/withdraw", method: "post" as const, make: (s: CommandService) => H.wfWithdraw(s) },
          { suffix: "workflow/instances/:id/messages", method: "post" as const, make: (s: CommandService) => H.wfMessage(s) },
          { suffix: "workflow/timers/run", method: "post" as const, make: (s: CommandService) => H.wfTimersRun(s) },
          { suffix: "workflow/instances/:id/add-signatory", method: "post" as const, make: (s: CommandService) => H.wfAddSignatory(s) },
          { suffix: "workflow/instances/:id/remove-signatory", method: "post" as const, make: (s: CommandService) => H.wfRemoveSignatory(s) },
          { suffix: "workflow/instances/:id/approve", method: "post" as const, make: (s: CommandService) => H.wfApprove(s) },
          { suffix: "workflow/instances/:id/reject", method: "post" as const, make: (s: CommandService) => H.wfReject(s) },
        ]
      : []),
    { suffix: "analytics/query", method: "post", make: (s) => H.analyticsQuery(s) },
    { suffix: "cmd/:command", method: "post", make: (s) => H.cmdPost(s) },
    { suffix: "hooks/:hook", method: "post", make: (s) => H.hookPost(s) },
    { suffix: "replay/:command", method: "post", make: (s) => H.replayPost(s) },
    { suffix: "import/:command", method: "post", make: (s) => H.importPost(s) },
    { suffix: "schedules/:id/run", method: "post", make: (s) => H.scheduleRun(s) },
  ];

  if (soleAtBoot) {
    // /api/auth/login 已在上面按 adminService 注册（单应用时二者同一实例），此处不再重复注册
    /*
     * 对外 REST 门面：**通配注册 + 未命中交回 404/静态回退**。
     * 为什么不用 soleRoute("/v1/*")：挂载点由 api.json#basePath 决定（可能是 /api/v1），
     * 路由表在启动时就固定了，写死前缀等于把 basePath 变成「只能 /v1」。
     * 这里先接住所有请求，命中 basePath 才处理，否则 callNotFound() 走原兜底（静态/404）。
     */
    for (const route of APP_ROUTES) {
      soleRoute(route.make, route.method, `/api/${route.suffix}`);
    }
  }

  /** 显式应用路由：`/api/app/<appId>/<原路径>`；appId 不存在 → 404（不猜） */
  const withApp = (
    register: (service: CommandService) => unknown,
    suffix: string,
    methods: Array<"get" | "post" | "put" | "patch" | "delete">,
  ) => {
    for (const method of methods) {
      app[method](`/api/app/:appId/${suffix}`, (async (request: { params: Record<string, string> }, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
        const appId = request.params.appId!;
        const handle = pick(appId);
        if (!handle || handle.entry.id !== appId) {
          return reply.code(404).send({ error: `应用不存在：${appId}`, apps: [...handles.keys()] });
        }
        const handler = register(handle.service) as unknown as (r: unknown, p: unknown) => unknown;
        return handler(request, reply);
      }) as never);
    }
  };

  for (const route of APP_ROUTES) {
    withApp(route.make, route.suffix, [route.method]);
  }

  // 校验错误在启动期抛出（非法 spec 拒收，铁律 4）
  app.all("/*", (async (request: never, reply: never) => {
  const req = request as { method?: string; raw?: { url?: string } };
  const method = req.method === "POST" ? "POST" : "GET";
  const rawUrl = req.raw?.url ?? "/";
  const sole = soleHandle();
  if (sole) return v1Route(sole.service, method)(request, reply as never);
  /*
   * 多应用：对外接口挂在 `/api/app/<appId>{basePath}/…`（与 /api/data 的多应用约定一致）。
   * 这里把前缀剥掉再交给同一个门面，避免每个应用各注册一套路由。
   */
  const match = /^\/api\/app\/([^/]+)(\/.*)$/.exec(rawUrl);
  const handle = match ? handles.get(decodeURIComponent(match[1]!)) : undefined;
  if (!handle) {
    const out = v1Failure(503, "MULTI_APP", "多应用模式下对外接口用 /api/app/<appId>{basePath}/…");
    return (reply as { code: (n: number) => { send: (b: unknown) => unknown } }).code(out.status).send(out.body);
  }
  /*
   * 显式带上 headers/body：Fastify request 上有 getter，展开（spread）拿不到
   * ——之前 `{ ...req }` 让剥前缀后的请求丢了 Authorization（多应用读接口全部 401）。
   */
  const src = request as { method?: string; headers?: Record<string, unknown>; body?: unknown };
  const rewritten = { method: src.method, headers: src.headers ?? {}, body: src.body, raw: { url: match![2]! } } as never;
  return v1Route(handle.service, method)(rewritten, reply as never);
}) as never);

  await app.listen({ port: PORT, host: BIND_HOST });
  const summary = [...handles.values()]
    .map((handle) => `${handle.entry.id}(${handle.service.executor.commands().length} 命令)`)
    .join("、");
  console.log(
    `[modu-server] listening http://${BIND_HOST}:${PORT}` +
      `（应用: ${summary || "无"}；来源: ${source}；认证: ${AUTH_DISABLED ? "关闭（逃生口）" : "JWT"}）`,
  );
  // 运行态握手：把「本项目 → 服务 URL」写给同机的 hub（hub 读它来配 /__srv__ 反代目标，
  // 从而不需要人记 ?server=，也不需要任何一方去猜端口）。多应用时按目录分别登记。
  {
    const { writeServeState, clearServeState } = await import("./serveState.ts");
    const url = `http://${BIND_IS_LOOPBACK ? "127.0.0.1" : BIND_HOST}:${PORT}`;
    for (const handle of handles.values()) {
      const projectDir = handle.entry.dir;
      writeServeState({ projectDir, url, apps: [...handles.keys()], pid: process.pid, startedAt: new Date().toISOString() });
      process.once("exit", () => clearServeState(projectDir));
    }
  }
  if (SERVED_DIST) {
    console.log(`[modu-server] 静态托管（形态 A）：${SERVED_DIST}（页面与 API 同端口，前端注入 /__srv__）`);
  }
  if (!BIND_IS_LOOPBACK) {
    console.warn(
      `[modu-server] ⚠ 监听 ${BIND_HOST}（非回环）：确认这是容器/反代形态，且宿主侧只把端口发布到 127.0.0.1；` +
        "裸机这样跑等于把服务交给了同网段所有人。",
    );
  }
  if (handles.size > 1) {
    console.log(`[modu-server] 多应用路由：/api/app/<appId>/...（可用应用：${[...handles.keys()].join("、")}）`);
  }


  /*
   * 清单热加载的两种被动触发（主动触发是 POST /api/apps/reload）。
   * 只盯清单文件的 (mtime,size)，不轮询目录：清单是唯一注册源。
   * MODU_APPS_WATCH=0 可关（某些部署把清单当不可变产物，或不允许进程自己重载）。
   */
  if (manifestFile) {
    process.on("SIGHUP", () => {
      console.log("[modu-server] 收到 SIGHUP，按清单重载应用…");
      void reloadApps("SIGHUP");
    });
  if (process.env.MODU_APPS_WATCH !== "0") {
      let last = manifestFingerprint(manifestFile);
      const timer = setInterval(() => {
        const now = manifestFingerprint(manifestFile);
        if (now !== null && now !== last) {
          last = now;
          console.log("[modu-server] 检测到清单变更，重载应用…");
          void reloadApps("watch");
        }
      }, 1000);
      // 不让监视定时器拖住进程退出
      timer.unref?.();
      console.log(`[modu-server] 清单监视已开启（${manifestFile}；MODU_APPS_WATCH=0 可关）`);
    }
  }

  /*
   * 配置监视（v2.11 ①）：与上面的清单监视**同一套形态**（1s 轮询 mtime/size 指纹、
   * `MODU_CONFIG_WATCH=0` 可关、定时器 unref 不拖住退出），盯的是**每个在跑句柄自己的
   * `.modu/` 配置文件**（commands/rules/machines/integrations/functions）。
   * 因此单应用形态（`MODU_PROJECT_DIR`、没有 apps.json）一样有配置热生效。
   */
  if (CONFIG_WATCH) {
    const timer = setInterval(() => {
      for (const [id, handle] of [...handles]) {
        const now = configFingerprint(handle.entry.dir);
        const last = configFingerprints.get(id);
        if (last === undefined) {
          configFingerprints.set(id, now);
          continue;
        }
        if (now === last) continue;
        // 先对齐指纹再重载：重载失败或被拒收时不会每轮重复触发同一份坏配置
        configFingerprints.set(id, now);
        console.log(`[modu-server] ${id} 检测到配置文件变更（${CONFIG_WATCH_FILES.join("、")}），热重载 logic bundle…`);
        void reloadAppConfig(id, "watch").catch((error: unknown) => {
          console.error(`[modu-server] ${id} 配置重载异常：${error instanceof Error ? error.message : String(error)}`);
        });
      }
    }, 1000);
    timer.unref?.();
    console.log(`[modu-server] 配置监视已开启（${CONFIG_WATCH_FILES.join("、")}；MODU_CONFIG_WATCH=0 可关）`);
  } else {
    console.log("[modu-server] 配置监视已关闭（MODU_CONFIG_WATCH=0：改配置需重启进程）");
  }

  // 关停：释放各应用库与调度器
  const shutdown = async (signal: string) => {
    console.log(`[modu-server] 收到 ${signal}，正在关停 ${handles.size} 个应用…`);
    await app.close();
    await stopApps(handles);
    process.exit(0);
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void shutdown(signal);
    });
  }
}

// 启动入口在 run.ts 的 serve 分支（失败处理也在那里）：本文件只导出 startServer，
// 供 bin 与 MESA Pro 的组合二进制在同一进程里调用。

/*
 * 直接执行时才自启动（源码态 `node src/main.ts` / `node --watch`，verify-server 的源码态对照组）。
 * 被 run.ts 动态 import（CLI serve 分支 / Pro 组合二进制）时不能启动两次：esbuild 单文件 bundle
 * 里所有模块共享入口的 import.meta.main（=true），所以入口另设 MODU_SERVE_IN_PROCESS 旗标。
 */
if (process.env.MODU_SERVE_IN_PROCESS !== "1" && (import.meta as ImportMeta & { main?: boolean }).main === true) {
  startServer().catch((error) => {
    console.error("[modu-server] 启动失败：", error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
