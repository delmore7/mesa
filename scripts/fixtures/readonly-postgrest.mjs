/**
 * 只读 PostgREST **子集** fixture（零依赖、零外网、可重复）。
 *
 *   node scripts/fixtures/readonly-postgrest.mjs [--port 3999]
 *
 * 为什么需要它：`verify:provider` 是数据层契约门禁（分页/计数/过滤/主键/只读拦截），
 * 它**不应该依赖任何客户的真实库**（框架不负责具体数据库，AGENTS.md 铁律 6 精神）。
 * 以前缺省值写死了一个客户生产地址 → 门禁只有在该环境可达时才能跑。
 *
 * 实现的是 PostgREST 的**最小可用子集**（够跑 provider 契约，不追求全兼容）：
 *   GET /                      → OpenAPI(Swagger 2.0)，按 Accept-Profile 返回该 schema
 *   GET /<table>?<filters>     → 行数组 + Content-Range（count=exact）
 *   GET /<table>?select=a,b    → 列裁剪
 *   GET /<table>/<id>          → 单行对象（postgrest-js 的 .single()）
 * 只实现 GET；任何非 GET 立即 405（与平台只读铁律一致）。
 *
 * 两个入口共用 `handleFixtureRequest`：
 *  · 本文件 CLI（verify:provider 拉起，端口 0 自动分配）
 *  · vite-plugins/postgrestFixture.ts（dev/preview 挂 /pgrest，未配 VITE_PG_PROXY_TARGET 时）
 *
 * 数据是**为断言定制**的固定语料（47 家厂、178 个组织…），不是随机 mock：
 * 门禁断言的是 provider 语义（count=exact / ilike / in / between / or / 联合主键降级），
 * 固定语料才能让断言稳定。
 */
import { createServer } from "node:http";

const PORT = Number(
  (() => {
    const index = process.argv.indexOf("--port");
    return index >= 0 ? process.argv[index + 1] : process.env.FIXTURE_PORT;
  })() ?? 3999,
);

// ---------------------------------------------------------------- 语料

/**
 * 47 家厂：主键 id 取 10..56（间隔语料，便于同时覆盖 in[17,50]、between[10,30]、
 * getOne(17)、getMany(17,50) 这几组断言；总数仍是 47）。
 * company_status 全部非空 —— 让 `is.null` 过滤如实返回 0 行（provider 语义断言用）。
 */
const PLANTS = Array.from({ length: 47 }, (_, index) => {
  const id = index + 10;
  return {
    id,
    plant_name: id === 17 ? "潮南污水处理厂" : `示例污水厂 ${id}`,
    company_name: id === 17 ? "汕头市潮南区汉明印染厂" : id % 3 === 0 ? "汕头市示例厂" : `示例企业 ${id}`,
    company_status: "存续",
  };
});

/** 178 个组织：主键是 org_id（非 id），用于「非 id 主键也能定位」断言 */
const ORGS = Array.from({ length: 178 }, (_, index) => ({
  org_id: index + 1,
  org_name: index + 1 === 11 ? "山东" : `组织 ${index + 1}`,
  org_type: index % 3 === 0 ? "公司" : "部门",
}));

/** 联合主键表（role_id + menu_id），用于「联合主键降级为条件查询」断言 */
const ROLE_PERMISSIONS = [
  { role_id: 1, menu_id: 2, granted: true },
  { role_id: 1, menu_id: 4, granted: true },
  { role_id: 2, menu_id: 2, granted: false },
];

/** 自引用外键（parent_id → app_menu） */
const APP_MENUS = [
  { id: 1, parent_id: null, label: "根菜单" },
  { id: 2, parent_id: 1, label: "子菜单" },
];

/** 视图：没有写方法 → introspection 标记为 view / 只读 */
const THRESHOLD_LIMITS = [{ id: 1, indicator: "COD", min: 0, max: 100 }];

/** enum 列（≥5 个候选值）与数组列（isArray 断言） */
const MAINTENANCE_CONFIGS = [
  { id: 1, node_type: "pump", receiver_ids: [1, 2] },
];
const INDICATOR_CONFIGS = [{ id: 1, receiver_ids: [1, 2, 3] }];

// ---------------------------------------------------------------- OpenAPI

const pk = (description) =>
  description ? { type: "integer", format: "int4", description } : { type: "integer", format: "int4" };

/** 把列清单转成 PostgREST 形状的 definitions.properties */
function definitionsOf(table, columns) {
  const properties = {};
  const required = [];
  for (const [name, property] of Object.entries(columns)) {
    properties[name] = property;
    if (property.required) {
      required.push(name);
      delete properties[name].required;
    }
  }
  return { [table]: { type: "object", ...(required.length ? { required } : {}), properties } };
}

function schemaSpec(schema) {
  const definitions = {};
  const paths = {};

  if (schema === "public") {
    Object.assign(
      definitions,
      definitionsOf("app_menu", {
        id: pk("Note: This is a Primary Key.<pk/>"),
        parent_id: {
          type: "integer",
          format: "int4",
          description: "Foreign Key to `app_menu`.<fk table='app_menu' column='id'/>",
        },
        label: { type: "string", format: "text" },
      }),
      definitionsOf("app_role_permission", {
        role_id: pk("Note: This is a Primary Key.<pk/>"),
        menu_id: pk("Note: This is a Primary Key.<pk/>"),
        granted: { type: "boolean", format: "bool" },
      }),
    );
    for (const name of ["app_menu", "app_role_permission"]) {
      // 有写方法 → 视为 table（可写）
      paths[`/${name}`] = { get: {}, post: {}, patch: {}, delete: {} };
    }
  }

  if (schema === "ia_csc") {
    Object.assign(
      definitions,
      definitionsOf("ia_cn_plant", {
        id: pk("Note: This is a Primary Key.<pk/>"),
        plant_name: { type: "string", format: "text" },
        company_name: { type: "string", format: "text" },
        company_status: { type: "string", format: "text" },
      }),
      definitionsOf("region_org", {
        org_id: pk("Note: This is a Primary Key.<pk/>"),
        org_name: { type: "string", format: "text" },
        org_type: { type: "string", format: "text" },
      }),
      definitionsOf("ia_daily_maintenance_config", {
        id: pk("Note: This is a Primary Key.<pk/>"),
        node_type: {
          type: "string",
          format: "text",
          enum: ["pump", "valve", "sensor", "gate", "blower", "mixer"],
        },
      }),
      definitionsOf("ia_indicator_warning_config", {
        id: pk("Note: This is a Primary Key.<pk/>"),
        receiver_ids: { type: "array", format: "_int4", items: { type: "integer" } },
      }),
      // 视图：paths 里没有写方法 → isView() 判定为 view
      definitionsOf("v_threshold_limits", {
        id: { type: "integer", format: "int4" },
        indicator: { type: "string", format: "text" },
        min: { type: "number", format: "numeric" },
        max: { type: "number", format: "numeric" },
      }),
    );
    for (const name of [
      "ia_cn_plant",
      "region_org",
      "ia_daily_maintenance_config",
      "ia_indicator_warning_config",
    ]) {
      paths[`/${name}`] = { get: {}, post: {}, patch: {}, delete: {} };
    }
    paths["/v_threshold_limits"] = { get: {} };
  }

  return {
    swagger: "2.0",
    info: { title: "modu readonly fixture", version: "1.0" },
    basePath: "/",
    definitions,
    paths,
  };
}

// ---------------------------------------------------------------- 表目录

const TABLES = {
  public: {
    app_menu: APP_MENUS,
    app_role_permission: ROLE_PERMISSIONS,
  },
  ia_csc: {
    ia_cn_plant: PLANTS,
    region_org: ORGS,
    ia_daily_maintenance_config: MAINTENANCE_CONFIGS,
    ia_indicator_warning_config: INDICATOR_CONFIGS,
    v_threshold_limits: THRESHOLD_LIMITS,
  },
};

// ---------------------------------------------------------------- 查询求值

/** PostgREST 操作符子集：eq/neq/gt/gte/lt/lte/like/ilike/in/is/not */
function matches(row, key, raw) {
  if (key === "select" || key === "order" || key === "limit" || key === "offset") return true;
  const value = row[key];

  if (raw.startsWith("eq.")) return String(value) === raw.slice(3);
  if (raw.startsWith("neq.")) return String(value) !== raw.slice(4);
  if (raw.startsWith("gt.")) return Number(value) > Number(raw.slice(3));
  if (raw.startsWith("gte.")) return Number(value) >= Number(raw.slice(4));
  if (raw.startsWith("lt.")) return Number(value) < Number(raw.slice(3));
  if (raw.startsWith("lte.")) return Number(value) <= Number(raw.slice(4));
  if (raw.startsWith("in.(")) {
    const list = raw.slice(4, -1).split(",").map((item) => item.trim());
    return list.includes(String(value));
  }
  if (raw.startsWith("like.")) {
    const pattern = raw.slice(5).replace(/%/g, "");
    return String(value ?? "").includes(pattern);
  }
  if (raw.startsWith("ilike.")) {
    const pattern = raw.slice(6).replace(/%/g, "");
    return String(value ?? "").toLowerCase().includes(pattern.toLowerCase());
  }
  if (raw === "is.null") return value === null || value === undefined;
  if (raw === "not.is.null") return value !== null && value !== undefined;
  // 默认 eq
  return String(value) === raw;
}

/** `or=(and(a.eq.1,b.eq.2),c.eq.3)` 的极简求值（fixture 只支持 provider 用到的形态） */
function evalOr(row, expression) {
  const inner = expression.startsWith("(") ? expression.slice(1, -1) : expression;
  return splitTopLevel(inner).some((clause) => {
    if (clause.startsWith("and(")) {
      const sub = clause.slice(4, -1);
      return splitTopLevel(sub).every((part) => evalClause(row, part));
    }
    return evalClause(row, clause);
  });
}

function evalClause(row, clause) {
  const dot = clause.indexOf(".");
  if (dot < 0) return true;
  const field = clause.slice(0, dot);
  const rest = clause.slice(dot + 1);
  return matches(row, field, rest);
}

/** 按顶层逗号切分（忽略括号内的逗号） */
function splitTopLevel(text) {
  const out = [];
  let depth = 0;
  let current = "";
  for (const ch of text) {
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) {
      out.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current) out.push(current);
  return out;
}

function applyQuery(rows, searchParams) {
  let filtered = rows;

  // 普通列过滤
  const plain = [];
  for (const [key, value] of searchParams.entries()) {
    if (key === "or" || key === "and") continue;
    plain.push([key, value]);
  }
  for (const [key, value] of plain) {
    filtered = filtered.filter((row) => matches(row, key, value));
  }

  const orParam = searchParams.get("or");
  if (orParam) {
    const expression = orParam.startsWith("(") ? orParam.slice(1, -1) : orParam;
    filtered = filtered.filter((row) => evalOr(row, expression));
  }

  // 排序（单列）
  const order = searchParams.get("order");
  if (order) {
    const [field, direction] = order.split(".");
    filtered = [...filtered].sort((a, b) => {
      const left = a[field];
      const right = b[field];
      if (left === right) return 0;
      const result = left > right ? 1 : -1;
      return direction === "desc" ? -result : result;
    });
  }

  const total = filtered.length;

  // 分页：postgrest-js 用 Range 头或 offset/limit 查询串
  const offset = Number(searchParams.get("offset") ?? 0);
  const limit = searchParams.get("limit");
  const ranged = limit === null ? filtered : filtered.slice(offset, offset + Number(limit));

  // 列裁剪
  const select = searchParams.get("select");
  if (select && select !== "*") {
    const columns = select.split(",").map((item) => item.trim());
    return {
      total,
      rows: ranged.map((row) => Object.fromEntries(columns.map((column) => [column, row[column]]))),
    };
  }

  return { total, rows: ranged };
}

// ---------------------------------------------------------------- HTTP

function json(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

const ALLOWED_ORIGINS = new Set();

function originAllowed(origin) {
  if (!origin) return true;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  try {
    const url = new URL(origin);
    return url.hostname === "127.0.0.1" || url.hostname === "localhost";
  } catch {
    return false;
  }
}

/**
 * 纯请求处理器：Node http 与 Vite dev/preview 中间件共用同一实现
 * （两边协议必须一致，否则「本地跑通、门禁挂」这种分裂最难查）。
 */
export function handleFixtureRequest(req, res) {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (process.env.FIXTURE_DEBUG) console.error(`[fixture] ${req.method} ${req.url}`);
  const origin = req.headers.origin;
  if (!originAllowed(origin)) {
    json(res, 403, { message: "origin not allowed" });
    return;
  }
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,HEAD,OPTIONS");

  // CORS 预检
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // 只读：任何非 GET/HEAD 立即 405（平台只读铁律的 fixture 侧体现）
  if (req.method !== "GET" && req.method !== "HEAD") {
    json(res, 405, { message: `只读 fixture：${req.method} 不允许` }, { Allow: "GET, HEAD, OPTIONS" });
    return;
  }

  const profile = String(req.headers["accept-profile"] ?? "public");
  // 地址挂在 /pgrest 下（与平台约定的 PostgREST 基路径一致）
  const pathname = url.pathname.replace(/^\/+/, "").replace(/^pgrest\/?/, "");
  const segments = pathname.split("/").filter(Boolean);

  // OpenAPI 根
  if (segments.length === 0) {
    if (!TABLES[profile]) {
      json(res, 404, { message: `schema ${profile} 未暴露` });
      return;
    }
    json(res, 200, schemaSpec(profile));
    return;
  }

  const table = segments[0];
  const schema = TABLES[profile];
  const rows = schema?.[table];
  if (!rows) {
    json(res, 404, { message: `表 ${profile}.${table} 不存在` });
    return;
  }

  // 单行：/<table>/<id>（postgrest-js 的 .single()：Accept: application/vnd.pgrst.object+json）
  if (segments.length === 2) {
    const key = decodeURIComponent(segments[1]);
    // 主键列：优先 id，否则取第一行键名里的首列（fixture 的表都是单主键）
    const pkColumn = "id" in rows[0] ? "id" : "org_id" in rows[0] ? "org_id" : Object.keys(rows[0])[0];
    const row = rows.find((item) => String(item[pkColumn]) === key);
    if (!row) {
      json(res, 406, { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned" });
      return;
    }
    json(res, 200, row);
    return;
  }

  const searchParams = new URL(url.href).searchParams;

  // Range 头分页（postgrest-js 用 Range: 0-2）
  const range = String(req.headers.range ?? "");
  if (range && !searchParams.has("limit")) {
    const match = /^(\d+)-(\d+)$/.exec(range);
    if (match) {
      searchParams.set("offset", match[1]);
      searchParams.set("limit", String(Number(match[2]) - Number(match[1]) + 1));
    }
  }

  const { total, rows: page } = applyQuery(rows, searchParams);
  const prefer = String(req.headers.prefer ?? "");
  const headers = {};

  // 计数：Prefer: count=exact → Content-Range: 0-2/47
  if (/count=(exact|planned|estimated)/.test(prefer)) {
    const offset = Number(searchParams.get("offset") ?? 0);
    const limit = searchParams.get("limit");
    const last = limit === null || Number(limit) === 0 ? offset : offset + page.length - 1;
    headers["Content-Range"] = `${page.length === 0 ? "*" : `${offset}-${last}`}/${total}`;
  }

  json(res, 200, page, headers);
}

/** 独立起服务（verify:provider 用；--port 0 由系统分配端口） */
export function startReadonlyFixture(port = 0) {
  const server = createServer(handleFixtureRequest);
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      const actual = typeof address === "object" && address ? address.port : port;
      resolve({ server, url: `http://127.0.0.1:${actual}/pgrest` });
    });
  });
}

// CLI：直接 `node scripts/fixtures/readonly-postgrest.mjs --port 3999`
const isCli = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isCli) {
  startReadonlyFixture(PORT).then(({ server, url }) => {
    // 供测试脚本解析实际端口（--port 0 时由系统分配）
    console.log(`READONLY_POSTGREST_READY ${url}`);
    const shutdown = () => server.close(() => process.exit(0));
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
  });
}
