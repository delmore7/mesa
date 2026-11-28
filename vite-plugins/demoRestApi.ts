/**
 * modu 自带的 **demo REST API**（仅开发/预览服务器），用于试跑「REST API」数据源。
 * 约定与 @refinedev/simple-rest 一致：
 *   GET /demo-api/{resource}?current=1&pageSize=10&_sort=id&_order=desc&{field}={value} → { data, total } + x-total-count
 *   GET /demo-api/{resource}/{id}  → { data: {...} }
 *   GET /demo-api/{resource}?id=1&id=2 → { data: [...] }
 * 只实现 GET（其余 405）—— 与平台只读铁律一致。
 */
import type { Connect, Plugin, PreviewServer, ViteDevServer } from "vite";

/** 授权端点签发的短期 token（内存） */
const issuedTokens = new Map<string, number>();

const iso = (month: number, day: number, hour: number) =>
  new Date(Date.UTC(2026, month - 1, day, hour, 15)).toISOString();

const TABLES: Record<string, Array<Record<string, unknown>>> = {
  posts: Array.from({ length: 12 }, (_, index) => ({
    id: index + 1,
    title: `${["进水 COD 异常排查", "设备离线处理", "阈值调整申请", "数据补录说明", "接口超时定位"][index % 5]} #${index + 1}`,
    author: ["张工", "李工", "王工", "赵工"][index % 4],
    status: ["草稿", "已发布", "已归档"][index % 3],
    views: 120 + index * 37,
    published_at: iso(2, 1 + index, 9),
  })),
  users: Array.from({ length: 7 }, (_, index) => ({
    id: index + 1,
    name: ["张伟", "李娜", "王强", "赵敏", "陈晨", "刘洋", "孙悦"][index],
    email: `user${index + 1}@example.com`,
    role: ["管理员", "运营", "访客"][index % 3],
    active: index % 3 !== 2,
  })),
  // 需要凭据才能读的资源（用于验证 JWT/凭据引用链路）
  secured: Array.from({ length: 5 }, (_, index) => ({
    id: index + 1,
    name: `受保护记录 ${index + 1}`,
    owner: ["张工", "李工", "王工"][index % 3],
    secret_level: ["内部", "机密"][index % 2],
  })),
  comments: Array.from({ length: 9 }, (_, index) => ({
    id: index + 1,
    post_id: (index % 4) + 1,
    body: `评论内容 ${index + 1}：这个问题我们也遇到过。`,
    author: ["张工", "李工", "王工"][index % 3],
    created_at: iso(3, 1 + index, 15),
  })),
};

function send(res: Parameters<Connect.NextHandleFunction>[1], status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
  res.end(JSON.stringify(body));
}

function handle(req: Connect.IncomingMessage, res: Parameters<Connect.NextHandleFunction>[1]): boolean {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (!url.pathname.startsWith("/demo-api")) return false;
  const segments = url.pathname.replace(/^\/demo-api\/?/, "").split("/").filter(Boolean);

  // 授权端点：模拟 OA 风格（appid + secret 换 token）——**唯一允许的 POST**，仅 dev/preview 验证用
  if (segments[0] === "auth" && segments[1] === "applytoken") {
    if (req.method !== "POST") {
      send(res, 405, { message: "applytoken 只接受 POST" });
      return true;
    }
    const appid = String(req.headers.appid ?? "");
    const secret = String(req.headers.secret ?? "");
    const expectedSecret = process.env.MODU_DEMO_OA_SECRET || "modu-demo-oa-secret";
    if (appid !== "demo" || secret !== expectedSecret) {
      send(res, 401, { msg: "appid/secret 校验失败", code: 401, status: false });
      return true;
    }
    const token = `demo-${Math.random().toString(36).slice(2, 12)}`;
    issuedTokens.set(token, Date.now() + 60_000);
    send(res, 200, { msg: "获取成功!", code: 0, msgShowType: "none", status: true, token, expires_in: 60 });
    return true;
  }

  // 其余全部只读（GET/HEAD）
  if (req.method !== "GET" && req.method !== "HEAD") {
    send(res, 405, { message: `demo REST API 只读：${req.method} 不被允许` });
    return true;
  }

  // 形态前缀：/demo-api/drf/* → DRF 分页；/demo-api/fast/* → FastAPI 风格
  let shape: "plain" | "drf" | "fast" = "plain";
  if (segments[0] === "drf" || segments[0] === "fast") {
    shape = segments.shift() as "drf" | "fast";
  }
  if (segments.length === 0) {
    send(res, 200, {
      message: "modu demo REST API",
      resources: Object.keys(TABLES).map((name) => `/demo-api/${name}`),
      convention: "GET {resource}?current=1&pageSize=10&_sort=id&_order=desc&{field}={value} → { data, total }",
    });
    return true;
  }

  // `/demo-api/secured*` 需要凭据：静态 token（Authorization: Bearer）或授权端点签发的 token（token 头）
  if (segments[0].startsWith("secured")) {
    const expected = process.env.MODU_DEMO_TOKEN || "modu-readonly-demo-token";
    const bearer = String(req.headers.authorization ?? "");
    const rawToken = String(req.headers.token ?? "");
    const issued = issuedTokens.get(rawToken);
    const authorized = bearer === `Bearer ${expected}` || (Boolean(issued) && Number(issued) > Date.now());
    if (!authorized) {
      send(res, 401, {
        code: "PGRST301",
        message: "JWT 校验失败（demo）：缺少或不匹配的 Bearer token",
        hint: "把 MODU_DEMO_TOKEN 的值通过数据源的「JWT token 引用」接入",
      });
      return true;
    }
  }

  const rows = TABLES[segments[0]];
  if (!rows) {
    send(res, 404, { message: `未知资源 ${segments[0]}`, resources: Object.keys(TABLES) });
    return true;
  }
  if (segments.length > 1) {
    const found = rows.find((row) => String(row.id) === segments[1]);
    if (!found) send(res, 404, { message: `未找到 id=${segments[1]}` });
    else send(res, 200, { data: found });
    return true;
  }

  let filtered = [...rows];
  for (const [key, value] of url.searchParams.entries()) {
    // 分页参数按风格跳过（不能被当成筛选条件）
    if (["current", "pageSize", "page", "page_size", "skip", "limit", "_sort", "_order"].includes(key)) continue;
    if (key.endsWith("_like")) {
      const field = key.slice(0, -5);
      const needle = value.replace(/%$/, "").toLowerCase();
      filtered = filtered.filter((row) => String(row[field] ?? "").toLowerCase().includes(needle));
      continue;
    }
    const match = key.match(/^(.*)_(ne|gt|gte|lt|lte)$/);
    if (match) {
      const [, field, op] = match;
      filtered = filtered.filter((row) => {
        const left = Number(row[field]);
        const right = Number(value);
        if (Number.isNaN(left) || Number.isNaN(right)) return false;
        return op === "ne" ? left !== right : op === "gt" ? left > right : op === "gte" ? left >= right : op === "lt" ? left < right : left <= right;
      });
      continue;
    }
    filtered = filtered.filter((row) => String(row[key]) === value);
  }

  const sort = url.searchParams.get("_sort");
  const order = url.searchParams.get("_order") === "desc" ? -1 : 1;
  if (sort) {
    filtered.sort((a, b) => {
      const left = a[sort];
      const right = b[sort];
      const result =
        typeof left === "number" && typeof right === "number"
          ? left - right
          : String(left ?? "").localeCompare(String(right ?? ""), "zh-Hans-CN");
      return result * order;
    });
  }

  const total = filtered.length;
  const pageSize =
    shape === "drf"
      ? Number(url.searchParams.get("page_size") ?? total)
      : shape === "fast"
        ? Number(url.searchParams.get("limit") ?? total)
        : Number(url.searchParams.get("pageSize") ?? total);
  const current =
    shape === "drf"
      ? Number(url.searchParams.get("page") ?? 1)
      : shape === "fast"
        ? Math.floor(Number(url.searchParams.get("skip") ?? 0) / Math.max(1, pageSize)) + 1
        : Number(url.searchParams.get("current") ?? 1);
  const start = Math.max(0, (current - 1) * pageSize);
  const page = pageSize > 0 ? filtered.slice(start, start + pageSize) : filtered;

  if (shape === "drf") {
    const next = start + pageSize < total ? `${url.pathname}?page=${current + 1}&page_size=${pageSize}` : null;
    send(res, 200, { count: total, next, previous: null, results: page });
    return true;
  }
  if (shape === "fast") {
    send(res, 200, { items: page, total });
    return true;
  }
  send(res, 200, { data: page, total }, { "x-total-count": String(total) });
  return true;
}

export function demoRestApi(): Plugin {
  const attach = (server: ViteDevServer | PreviewServer): void => {
    server.middlewares.use((req, res, next) => {
      if (!handle(req, res)) next();
    });
  };
  return { name: "modu-demo-rest-api", configureServer: attach, configurePreviewServer: attach };
}
