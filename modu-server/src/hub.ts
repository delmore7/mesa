/**
 * modu 本地运行 hub：把「项目」跑起来变成「能用的业务系统」（AGENTS.md 窄例外 4）。
 *
 *   modu hub --project ../my-shop [--port 3300] [--dist <workbench dist>]
 *   （开发态：node modu-server/src/cli.ts hub …；原 scripts/modu-hub.mjs 已于 2026-10-31 并入）
 *
 * 职责（刻意很小）：
 *  - 静态 serve workbench 产物（项目业务系统本体）
 *  - 只读 GET /__modu/config  → 项目配置（pages/menus/datasources/project/iam），供 workbench 启动期注入
 *  - GET /healthz             → 存活探测
 *  - 反代 /__srv__/*          → serve 后端（同一入口同域可达，注入相对地址，见窄例外 ⑥）
 *
 * 不做（越界）：不启子进程跑任意命令、不写项目文件、不经手任何数据源凭据。
 *
 * 安全（窄例外 4 逐条落地）：
 *  ① 只绑 127.0.0.1
 *  ② 项目目录来自启动参数，**不接受请求传路径**
 *  ③ 读端点校验 Origin（只允许本地 studio/workbench 源 + 无 Origin 的本地请求）
 *  ④ 无写端点（P3 不开放 publish）
 *  ⑤ 静态/数据/脚本端点白名单 + 防穿越
 *  ⑥ /__srv__ 反代：只转发到解析出的 serve 绑定，方法全放行（命令通道），
 *     Origin 必须与请求 Host 同源（Same-Origin 策略，防外部页面借浏览器打 hub）；
 *     serve 自身鉴权照常把关，hub 不做第二层鉴权
 */
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { readServeState } from "./serveState.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readonlyOriginAllowed, readJson, readProjectConfig, readSpecs } from "./projectConfig.ts";
import { contentTypeOf, isStaticBlocked, resolveFile } from "./staticFiles.ts";

function arg(argv: string[], name: string, fallback: string): string {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}

/**
 * 监听地址：缺省 127.0.0.1（窄例外 4 ①）。
 *
 * 容器形态必须放开到 0.0.0.0：容器内的回环宿主连不上。安全边界改由**宿主侧端口发布**
 * 承担——compose 一律把端口发到 `127.0.0.1:<宿主端口>`，于是「容器里 0.0.0.0」并不等于
 * 「对外可达」。是否放开只由这一个 env 决定，不提供命令行开关（少一个配错的机会）。
 */
const BIND_HOST = process.env.MODU_BIND_HOST ?? "127.0.0.1";
const BIND_IS_LOOPBACK = BIND_HOST === "127.0.0.1" || BIND_HOST === "::1" || BIND_HOST === "localhost";

// ---------------------------------------------------------------- 配置读取（只读）

// ---------------------------------------------------------------- 静态文件
// MIME 表与防穿越解析在 ./staticFiles.ts（hub / serve 托管形态 A 共用）

/** hub 注入给前端的后端绑定 */
interface ServerBinding {
  url: string;
  appId?: string;
  source: string;
}

const SERVER_URL_RE = /^https?:\/\/[\w.-]+(:\d+)?(\/.*)?$/;

/**
 * /__srv__ 反代到 serve 的超时（ms）。与 dataProxy 的 `MODU_DS_TIMEOUT_MS` 缺省（15s）对齐：
 * 命令通道可能比数据读写慢半拍，但不至于无限等。
 */
const SRV_PROXY_TIMEOUT_MS = 15_000;

/** hop-by-hop 头：代理必须剥掉（RFC 7230 §6.1），透传会让下游 node 客户端解析报错 */
const HOP_BY_HOP_HEADERS = ["connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"] as const;

/**
 * 解析后端绑定（顺序见 startHub 里的注释）。
 *
 * 为什么优先 `project.json`：项目可能被整体搬到别的机器，URL 随项目走比随命令行走更稳；
 * 而 `apps.json` 只描述「本机怎么起」，属于启动器视角的兜底。
 */
export function resolveServerBinding(projectDir: string, argv: string[] = []): ServerBinding {
  const flag = arg(argv, "server", "");
  const envValue = process.env.MODU_HUB_SERVER ?? "";
  const explicit = typeof flag === "string" && flag !== "" ? flag : envValue;
  if (explicit) {
    if (!SERVER_URL_RE.test(explicit)) {
      console.error(`✗ server 地址必须是 http(s) URL：${explicit}`);
      process.exit(1);
    }
    return { url: stripSlash(explicit), source: typeof flag === "string" && flag !== "" ? "--server" : "MODU_HUB_SERVER" };
  }

  const moduDir = path.join(projectDir, ".modu");
  const project = readJson<Record<string, unknown> | undefined>(moduDir, "project.json", undefined);
  const declared = project?.server;
  if (typeof declared === "string" && declared !== "") {
    if (!SERVER_URL_RE.test(declared)) {
      console.error(`✗ .modu/project.json 的 server 不是合法 URL：${declared}`);
      process.exit(1);
    }
    return { url: stripSlash(declared), source: "project.json#server" };
  }
  if (declared && typeof declared === "object" && typeof (declared as { url?: unknown }).url === "string") {
    const value = (declared as { url: string; appId?: unknown });
    if (!SERVER_URL_RE.test(value.url)) {
      console.error(`✗ .modu/project.json 的 server.url 不是合法 URL：${value.url}`);
      process.exit(1);
    }
    return {
      url: stripSlash(value.url),
      ...(typeof value.appId === "string" && value.appId ? { appId: value.appId } : {}),
      source: "project.json#server.url",
    };
  }

  /*
   * 兜底：读启动器清单，按项目目录找自己那一条。
   * 清单的三处可能位置（启动器默认落在**仓库**的 .modu/，不是项目自己的 .modu/）：
   *   - `MODU_APPS_FILE` 显式指定；
   *   - `<仓库>/.modu/apps.json`（`npm run apps` 的默认位置）；
   *   - `<项目>/apps.json` / `<项目>/.modu/apps.json`（项目自带清单）。
   */
  const moduleRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const candidates = [
    process.env.MODU_APPS_FILE ?? "",
    path.join(moduleRoot, ".modu", "apps.json"),
    path.join(path.dirname(moduDir), "apps.json"),
    path.join(moduDir, "apps.json"),
    path.resolve("apps.json"),
  ].filter((item) => item !== "");
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    const list = Array.isArray(parsed) ? parsed : ((parsed as { apps?: unknown[] }).apps ?? []);
    for (const entry of list as Array<{ app?: string; dir?: string; serve?: { port?: number; url?: string } }>) {
      if (!entry?.dir) continue;
      let entryDir: string;
      try {
        entryDir = path.resolve(entry.dir);
      } catch {
        continue;
      }
      if (entryDir !== projectDir) continue;
      const serveUrl = entry.serve?.url;
      if (typeof serveUrl === "string" && SERVER_URL_RE.test(serveUrl)) {
        return { url: stripSlash(serveUrl), source: `${path.basename(file)}#serve.url` };
      }
      const servePort = Number(entry.serve?.port);
      if (Number.isInteger(servePort) && servePort > 0) {
        return {
          url: `http://127.0.0.1:${servePort}`,
          ...(typeof entry.app === "string" && entry.app ? { appId: entry.app } : {}),
          source: `${path.basename(file)}#serve.port`,
        };
      }
    }
  }

  /*
   * 兜底②：本机运行态握手——同机刚起来的 serve 会把「项目 → URL」写进临时目录
   * （见 serveState.ts）。这是**事实不是猜测**：地址来自正在跑的那个进程本身；
   * 注入给浏览器的仍是相对路径 /__srv__，不会把 127.0.0.1 写进页面。
   *
   * 为什么需要它：`modu new` 刚建的项目没有 `server` 字段、启动器清单也不会为它登记，
   * 此前 hub 只能返回空绑定 → workbench 退回「本地项目模式」，系统管理页要人记 ?server=。
   */
  const state = readServeState(projectDir);
  if (state) {
    return {
      url: stripSlash(state.url),
      ...(state.apps.length === 1 ? { appId: state.apps[0] } : {}),
      source: "runtime:serve-state",
    };
  }

  return { url: "", source: "none" };
}

function stripSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

/**
 * 启动 hub（modu hub 子命令入口）。返回 http.Server（便于测试收尾）。
 * 静态来源解析（先命中者胜，启动日志注明来源）：
 *   ① `--dist`：显式覆盖（自备产物/排障）；
 *   ② 仓库两级目录（src/ 与 dist/ 都落在仓库根的 modu-workbench/dist）：仓库/开发态；
 *   ③ 内嵌壳（build.binary.mjs 把 workbench 产物内嵌进二进制，bun 按 basename 拍平到
 *      虚拟根 /$bunfs/root/）：二进制/npm 安装态缺省——应用侧零仓库起站（cli-surface.md §14.1，L51）；
 *   ④ cwd 回退（历史行为）。
 */
export function startHub(argv: string[] = process.argv): Server {
  const moduleRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  // 项目目录：`--project` 优先，其次 `MODU_PROJECT_DIR`（容器里由镜像 ENV 固定，免去每个服务重复抄参数）
  const projectDir = path.resolve(arg(argv, "project", process.env.MODU_PROJECT_DIR ?? ""));
  const port = Number(arg(argv, "port", process.env.MODU_HUB_PORT ?? "3300"));
  const distArg = arg(argv, "dist", "");
  /*
   * 后端绑定（`/__srv__` 反代的 target；前端注入的是相对路径，见 HTML 注入处注释）。
   *
   * **默认从配置来，不走命令行**——绝对 URL 属环境事实，写进启动脚本会散落在各处、
   * 换环境就得改命令。解析顺序（先命中者胜）：
   *   ① `--server` / `MODU_HUB_SERVER`：临时排障用的一次性覆盖；
   *   ② 本项目 `.modu/project.json` 的 `server`（字符串或 `{url, appId}`）：项目自己的绑定；
   *   ③ `.modu/apps.json` 里与本项目目录匹配的那条 → `serve.port`（或 `serve.url`）：
   *      启动器已经声明了「哪个项目配哪个后端」，hub 读同一份清单即可，零额外配置。
   * 都取不到 → 不注入（纯浏览器模式），而不是瞎猜一个地址。
   *
   * 只允许 http(s)，且只注入到 index.html（静态资源原样返回，不污染缓存）。
   */
  const serverBinding = resolveServerBinding(projectDir, argv);
  const distDefault = path.join(moduleRoot, "modu-workbench", "dist");
  // 内嵌壳落点 = 模块同层虚拟根：二进制态 /$bunfs/root/（build.binary.mjs 以 import
  // attribute 内嵌 workbench 产物，bun 按 basename 拍平——index.html 就在根上）；
  // bundle 态 = dist/（dist 根没有 index.html，不误判）；源码态 = src/（同样不误判）。
  // 仓库产物②存在时不轮到它。
  const bunfsRoot = path.dirname(fileURLToPath(import.meta.url));
  let distDir: string;
  let distSource: string;
  let embedded = false;
  if (distArg) {
    distDir = path.resolve(distArg);
    distSource = "--dist";
  } else if (existsSync(distDefault)) {
    distDir = distDefault;
    distSource = "仓库产物";
  } else if (existsSync(path.join(bunfsRoot, "index.html"))) {
    distDir = bunfsRoot;
    distSource = "内嵌壳";
    embedded = true;
  } else {
    distDir = path.resolve("modu-workbench", "dist");
    distSource = "cwd 回退";
  }

  if (!projectDir || !existsSync(path.join(projectDir, ".modu", "project.json"))) {
    console.error("✗ 需要 --project <项目目录>（或 MODU_PROJECT_DIR，且目录里有 .modu/project.json）");
    console.error("  例：modu hub --project ../my-shop --port 3300");
    process.exit(1);
  }

  const MODU_DIR = path.join(projectDir, ".modu");

  /**
   * jsondir 数据端点的文件白名单（窄例外 4 ⑤b）：启动时从 datasources.json 收集
   * kind=jsondir 的描述符 files 字段。只回清单内文件——请求路径含 .. 或不在清单 → 404。
   */
  const JSONDIR_FILES: Set<string> = (() => {
    const descriptors = readJson<unknown[]>(MODU_DIR, "datasources.json", []);
    const files = new Set<string>();
    if (!Array.isArray(descriptors)) return files;
    for (const descriptor of descriptors) {
      if (!descriptor || typeof descriptor !== "object" || (descriptor as { kind?: unknown }).kind !== "jsondir") continue;
      const list = (descriptor as { files?: unknown }).files;
      if (!Array.isArray(list)) continue;
      for (const file of list) {
        if (typeof file === "string" && /^[\w./-]+\.json$/.test(file) && !file.includes("..")) files.add(file);
      }
    }
    return files;
  })();

  /** 解析 dist 内的相对路径，拒绝穿越（解析与 MIME 在 ./staticFiles.ts 共享）。
   * 内嵌壳态加拍平兜底：bun 的 --asset-naming [name].[ext] 把资产按 basename
   * 落到虚拟根（/assets/main-x.js → root/main-x.js），嵌套候选 miss 时按 basename 重试；
   * 非内嵌来源（仓库产物/--dist/cwd）绝不做兜底——同 basename 的杂散文件不该被路由到。
   * sourcemap 永不出网（isStaticBlocked，静态拒绝清单与形态 A 共用）。 */
  function resolveStatic(pathname: string): string | undefined {
    const direct = resolveFile(distDir, pathname);
    if (direct && isStaticBlocked(direct)) return undefined;
    if (direct || !embedded) return direct;
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const flattened = resolveFile(distDir, path.basename(rel));
    return flattened && !isStaticBlocked(flattened) ? flattened : undefined;
  }

  /** 项目清单（id/title）：handler 与启动日志共用 */
  const PROJECT = readJson<{ id?: string; title?: string }>(MODU_DIR, "project.json", {});

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    // 兜底：单个请求处理抛异常不能带走整个 hub。
    // 以前这里没有任何 try/catch，静态文件 readFileSync 一抛（权限 / 文件被删 / 沙箱 IO 代理断连），
    // 同步异常就直接冒成 uncaughtException，进程退出——用户侧看到的是「页面打不开、
    // curl 得到 502」，日志里只有一段 stack，重启才能恢复。
    // 现在：这一个请求回 500，hub 继续服务其他请求。
    try {
    const origin = req.headers.origin;
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    // ---- /__srv__：把 serve 后端反代到 hub 同一入口（窄例外 ⑥）----
    // 前端拿到的注入值是相对路径 `/__srv__`（不是 serve 的绝对地址）——绝对地址只在本机成立，
    // 局域网手机 / 隧道 / 容器外的访问者拿到就白屏。经 hub 同域转发后：页面与 API 同源，CORS
    // 整层消失，注入值不再是环境事实。自成闸门（不走下面 GET-only / loopback 全局闸）：
    //  - 方法全放行：serve 有 POST /api/cmd 命令通道；
    //  - Origin：无 Origin 放行（非浏览器客户端）；有 Origin 必须与请求 Host 同源——
    //    访问者视角的页面地址 == API 地址（同一 hub 入口），等价 Same-Origin 策略；
    //  - serve 自身鉴权（JWT/authDisabled）照常把关，hub 不做第二层鉴权。
    if (pathname === "/__srv__" || pathname.startsWith("/__srv__/")) {
      if (origin) {
        let originHost: string | null = null;
        try {
          originHost = new URL(origin).host;
        } catch {
          originHost = null;
        }
        if (originHost !== req.headers.host) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "反代端点只接受同源请求" }));
          return;
        }
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
      }
      if (!serverBinding.url) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "未配置后端（.modu/project.json 写 server，或 apps.json 配 serve.port）" }));
        return;
      }
      const target = new URL(serverBinding.url);
      const upstream = request(
        {
          // path 用原始 req.url 去前缀（保留 query）；剩余路径 /health、/api/... 原样交给 serve
          path: (req.url ?? "/").slice("/__srv__".length) || "/",
          method: req.method,
          headers: { ...req.headers, host: target.host },
          hostname: target.hostname,
          port: target.port,
        },
        (upRes) => {
          const headers = { ...upRes.headers };
          for (const header of HOP_BY_HOP_HEADERS) delete headers[header];
          res.writeHead(upRes.statusCode ?? 502, headers);
          upRes.pipe(res);
        },
      );
      upstream.setTimeout(SRV_PROXY_TIMEOUT_MS, () => upstream.destroy(new Error("serve 响应超时")));
      upstream.on("error", (error: Error) => {
        console.error(`[modu-hub] 反代失败 ${req.method ?? "?"} ${req.url ?? "?"}：${error.message}`);
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "serve 不可达", detail: error.message }));
        } else {
          res.end();
        }
      });
      req.pipe(upstream);
      // 客户端提前断开时别让上游连接挂着。注意不能挂在 req 的 close 上——
      // node ≥16 服务端 IncomingMessage 的 close 在**请求消息接收完成**时就发出
      // （GET 无 body，起步即触发），会误杀刚发起的上游连接。res 的 close 在
      // 响应结束时才发：正常完成后的 destroy 是 no-op，中途断开才真正清理。
      res.on("close", () => upstream.destroy());
      return;
    }

    // 只读：除 GET/HEAD 外一律拒绝（P3 无写端点）
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "hub 只提供只读 GET（窄例外 4）" }));
      return;
    }
    if (!readonlyOriginAllowed(origin, req.headers.host)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "只允许本机或同源来源" }));
      return;
    }
    // CORS：只对允许的来源回 Access-Control-Allow-Origin（不提 *）
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    }

    if (pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, project: path.basename(projectDir), specs: readSpecs(MODU_DIR).length }));
      return;
    }

    // 项目自定义脚本（可编程边界「路由」的 workbench 加载通道）：只读、文件名白名单、
    // 只在 .modu/scripts/ 内解析（窄例外 4 ②：不接受请求传路径，防穿越）。
    const scriptMatch = /^\/(__modu\/scripts)\/([a-z0-9_-]+\.m?js)$/.exec(pathname);
    if (scriptMatch) {
      const scriptsDir = path.join(MODU_DIR, "scripts");
      const file = path.join(scriptsDir, scriptMatch[2]!);
      if (!file.startsWith(scriptsDir) || !existsSync(file) || !statSync(file).isFile()) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "script not found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" });
      res.end(readFileSync(file));
      return;
    }

    // jsondir 数据端点（窄例外 4 ⑤b）：只回启动时从 datasources.json 收集的白名单文件。
    // 与 scripts 端点同一纪律：绝不接受任意路径（防穿越 + 防任意文件读）。
    const dataMatch = /^\/(__modu\/data)\/([\w./-]+\.json)$/.exec(pathname);
    if (dataMatch) {
      const rel = dataMatch[2]!;
      if (!JSONDIR_FILES.has(rel) || rel.includes("..")) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const file = path.resolve(projectDir, rel);
      if (!file.startsWith(projectDir) || !existsSync(file) || !statSync(file).isFile()) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(readFileSync(file));
      return;
    }

    if (pathname === "/__modu/config") {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(readProjectConfig(MODU_DIR)));
      return;
    }

    // 根路径且没带项目参数 → 重定向带上，避免落到内置应用（脏数据、看不出是哪个项目）
    if (pathname === "/" && !url.searchParams.has("project")) {
      // 把 server 参数代填进去：壳的**登录门**按 URL 参数选认证通道（本地库 or 服务端），
      // 只注入 window.__MODU_SERVER_URL__ 不足以让它走服务端——于是新项目打开后是「本地项目模式」，
      // 用服务端口令登录会报「用户名或密码错误」。代填相对路径 /__srv__（同源反代），
      // 既不写死 127.0.0.1，也不需要人记这个参数。
      const serverParam = serverBinding.url ? `&server=${encodeURIComponent("/__srv__")}` : "";
      res.writeHead(302, { Location: `/?project=${encodeURIComponent(PROJECT.id ?? "project")}${serverParam}${url.hash}` });
      res.end();
      return;
    }

    // 静态：命中文件就返回；否则仅对「看起来是页面导航」的请求回退 index.html。
    // 关键：带扩展名的资源请求（/assets/x.js、任意 .js/.css/.json…）**不回退**，
    // 否则不存在/穿越的路径会静默返回 200 + HTML，掩盖错误也躲过门禁。
    // 只对「明确的页面导航」回退 index.html：
    //  - 无扩展名（/、/pages、/pages/home）
    //  - 且不含 .. 等穿越片段
    // 其余一律按静态资源严格解析，查不到就 404。
    const safePagePath = !pathname.includes("..") && !pathname.includes("\\");
    const looksLikePage = safePagePath && !(pathname.split("/").pop() ?? "").includes(".");
    const file = resolveStatic(pathname) ?? (looksLikePage ? resolveStatic("/") : undefined);
    if (!file) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    const contentType = contentTypeOf(file);
    // 只对 HTML 入口注入 server 地址（静态资源原样返回，避免污染缓存与体积）。
    // 注入的是**相对路径** `/__srv__`（经 hub 反代到 serve，见反代分支注释）：
    // serverBinding.url 是反代 target，属于环境事实，绝不进浏览器——它只在
    // 「访问者恰好也在本机」时成立，写进 HTML 就是局域网/隧道访问白屏的根因。
    if (serverBinding.url && contentType.startsWith("text/html")) {
      const html = readFileSync(file, "utf8").replace(
        "</head>",
        `<script>window.__MODU_SERVER_URL__="/__srv__";` +
          (serverBinding.appId ? `window.__MODU_APP_ID__=${JSON.stringify(serverBinding.appId)};` : "") +
          `</script></head>`,
      );
      res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "no-store" });
      res.end(html);
      return;
    }
    // 先读文件再写状态行：反过来（writeHead 200 → readFileSync 抛错）时 headers 已经发出去了，
    // 兜底只能 res.end() 一个「200 + 空 body」，浏览器看到的是「资源加载成功但内容为空」，
    // 比 500 更难查。读成功才发 200，失败才回得到 500。
    const body = readFileSync(file);
    res.writeHead(200, { "Content-Type": contentType });
    res.end(body);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[modu-hub] 请求处理失败 ${req.method ?? "?"} ${req.url ?? "?"}：${message}`);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "hub 请求处理失败", detail: message }));
      } else {
        res.end();
      }
    }
  });

  server.on("error", (error: NodeJS.ErrnoException) => {
    console.error(`✗ hub 启动失败（${error.code ?? String(error)}）——端口 ${port} 可能被占用`);
    process.exit(1);
  });

  // 窄例外 4 ①：缺省只绑 127.0.0.1（容器形态经 MODU_BIND_HOST 放开，宿主侧仅回环发布）
  server.listen(port, BIND_HOST, () => {
    console.log(`[modu-hub] 项目「${PROJECT.title ?? path.basename(projectDir)}」(${PROJECT.id ?? "?"})`);
    console.log(`[modu-hub] 业务系统：http://${BIND_HOST}:${port}/`);
    console.log(`[modu-hub] 配置端点：http://127.0.0.1:${port}/__modu/config（只读，含模型声明）`);
  console.log(`[modu-hub] 脚本端点：http://127.0.0.1:${port}/__modu/scripts/<name>.js（只读，白名单命名）`);
  if (JSONDIR_FILES.size > 0) {
    console.log(`[modu-hub] 数据端点：http://127.0.0.1:${port}/__modu/data/<file>（jsondir 白名单 ${JSONDIR_FILES.size} 个文件）`);
  }
    console.log(`[modu-hub] 静态来源（${distSource}）：${distDir}${existsSync(path.join(distDir, "index.html")) ? "" : "（不存在）"}`);
    if (!BIND_IS_LOOPBACK) {
      console.warn(
        `[modu-hub] ⚠ 监听 ${BIND_HOST}（非回环）：确认这是容器/反代形态，且宿主侧只把端口发布到 127.0.0.1。`,
      );
    }
  if (serverBinding.url) {
    console.log(`[modu-hub] 反代端点：/__srv__ → serve(${serverBinding.url})（来源 ${serverBinding.source}）`);
    console.log(`[modu-hub] 前端注入：window.__MODU_SERVER_URL__="/__srv__"（相对路径，任何访问者视角零配置）`);
    if (serverBinding.appId) console.log(`[modu-hub] 应用 id：${serverBinding.appId}（请求走 /api/app/<id>/...）`);
  } else {
    console.log("[modu-hub] 后端绑定：未配置（纯浏览器模式；在 .modu/project.json 写 server 或 .modu/apps.json 配 serve.port）");
  }
  });

  return server;
}
