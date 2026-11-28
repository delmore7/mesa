/**
 * 评估：能否用 @refinedev/supabase（底层 supabase-js -> postgrest-js）直连本项目的 PostgREST？
 *
 *   node scripts/eval-supabase-provider.mjs
 *
 * 结论会打印在最后。全部为只读 GET，不触发任何写操作。
 */
import { createClient } from "@supabase/supabase-js";
import { dataProvider as supabaseDataProvider } from "@refinedev/supabase";

// 缺省不指向任何客户环境：必须显式传 VITE_PG_URL（示例见 docs/handbook.md）
const PG = (process.env.VITE_PG_URL ?? "").replace(/\/+$/, "");
if (!PG) {
  console.error("需要 VITE_PG_URL=<PostgREST 地址> 才运行本评估脚本（示例：VITE_PG_URL=http://127.0.0.1:3000/pgrest）");
  process.exit(1);
}

let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail).slice(0, 300)}`}`);
  }
}

/**
 * supabase-js 把 PostgREST 挂到 `<baseUrl>/rest/v1`，且强制带 Authorization: Bearer <key>。
 * 本 PostgREST 的真实挂载点是 `/pgrest`，且服务端配了 JWT secret（非法 Bearer 会 401）。
 * 因此需要一层 fetch 适配：路径回写 + 抑制 Authorization。
 */
function createFetchAdapter() {
  const calls = [];
  const adapter = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const rewritten = rawUrl.replace(`${PG}/rest/v1`, PG);
    const headers = new Headers(init?.headers ?? (typeof input === "object" ? input.headers : undefined));
    headers.delete("authorization"); // 交给 PostgREST 以 anon 身份访问
    calls.push(`${init?.method ?? "GET"} ${rewritten}`);
    return fetch(rewritten, { ...init, headers });
  };
  return { adapter, calls };
}

async function main() {
  console.log(`PostgREST: ${PG}\n`);

  console.log("=== 1. 朴素用法（只把 URL 指向 PostgREST）===");
  const naive = createClient(PG, "dummy-key", { auth: { persistSession: false } });
  const naiveResult = await naive.from("ia_cn_plant").select("id").limit(1);
  console.log(`  error: ${naiveResult.error ? JSON.stringify(naiveResult.error).slice(0, 220) : "none"}`);
  check("朴素用法失败（URL 里被插入 /rest/v1）", Boolean(naiveResult.error), naiveResult.error?.message);

  console.log("\n=== 2. 加 fetch 适配（路径回写 + 抑制 Authorization）===");
  const { adapter, calls } = createFetchAdapter();
  const client = createClient(PG, "dummy-key", {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: adapter, headers: { Authorization: "" } },
  });

  const publicQuery = await client.from("app_menu").select("id,title").limit(2);
  check("public schema 查询成功", !publicQuery.error && publicQuery.data?.length === 2, publicQuery.error?.message ?? publicQuery.data);

  const scoped = client.schema("ia_csc");
  const scopedQuery = await scoped.from("ia_cn_plant").select("id,company_name").eq("id", 17).limit(1);
  check(
    "ia_csc schema 查询成功（postgrest-js .schema()）",
    !scopedQuery.error && scopedQuery.data?.[0]?.id === 17,
    scopedQuery.error?.message ?? scopedQuery.data,
  );
  console.log(`  实际出网请求：${calls.slice(-1)[0]}`);

  const ranged = await scoped.from("ia_cn_plant").select("id", { count: "exact" }).range(0, 4);
  check("range + count=exact 正常（服务端分页可用）", !ranged.error && ranged.count === 47, ranged.count ?? ranged.error?.message);

  console.log("\n=== 3. @refinedev/supabase data provider（meta.schema）===");
  const provider = supabaseDataProvider(client);

  const list = await provider.getList({
    resource: "ia_cn_plant",
    meta: { schema: "ia_csc" },
    pagination: { currentPage: 1, pageSize: 3, mode: "server" },
    sorters: [{ field: "id", order: "asc" }],
    filters: [{ field: "company_name", operator: "contains", value: "汕头" }],
  });
  check("getList 返回数据", list.data.length > 0, list.data?.length);
  check("getList 返回 total", typeof list.total === "number" && list.total > 0, list.total);
  console.log(`  首行：${JSON.stringify(list.data[0]).slice(0, 160)}`);

  const one = await provider.getOne({ resource: "ia_cn_plant", id: 17, meta: { schema: "ia_csc" } });
  check("getOne 命中", one.data?.id === 17, one.data);

  const viewList = await provider.getList({
    resource: "v_threshold_limits",
    meta: { schema: "ia_csc" },
    pagination: { currentPage: 1, pageSize: 2, mode: "server" },
  });
  check("视图查询可用（无主键）", viewList.data.length === 2, viewList.data?.length);

  console.log("\n=== 4. 只读能力检查 ===");
  check("provider 暴露 create", typeof provider.create === "function");
  check("provider 暴露 update", typeof provider.update === "function");
  check("provider 暴露 deleteOne", typeof provider.deleteOne === "function");
  const readOnlyOption = /readOnly|read_only/.test(
    (await import("node:fs")).readFileSync(
      new URL("../node_modules/@refinedev/supabase/dist/index.mjs", import.meta.url),
      "utf8",
    ),
  );
  check("provider 内置只读开关（readOnly）", readOnlyOption, "未找到 readOnly 选项 -> 必须自行包一层拦截");

  console.log(`\n=== 评估结果：${passed} 通过 / ${failed} 失败 ===`);
  console.log(
    failed === 0
      ? "结论：@refinedev/supabase 可以指向本项目 PostgREST，但必须加 fetch 适配层（路径 /rest/v1 回写 + 抑制 Authorization），并且写操作无内置拦截。"
      : "结论：存在阻塞项，见上方失败用例。",
  );
}

main().catch((error) => {
  console.error("评估脚本异常：", error);
  process.exitCode = 1;
});
