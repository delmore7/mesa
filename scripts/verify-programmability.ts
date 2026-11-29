/**
 * 可编程边界门禁（docs/requirements/project-model-and-programmability.md §4-B2）。
 *
 *   node --no-warnings scripts/verify-programmability.ts
 *
 * 断言（全部零网络）：
 *   P1 注册纪律：路由/中间件/脚本同名重复注册拒绝；非法名称拒绝
 *   P2 脚本 = 命令插槽插件：registerProjectScript 进 logic 插件表，SlotHandler 沙箱契约直接可用
 *   P3 中间件：顺序执行、拒绝传播；写请求在中间件之前被只读门禁拦下（**无放行权**）
 *   P4 spec 引用收集：collectScriptRouteRefs 从 navigate 动作提取 #/script/<name>
 *   P5 全程零 fetch（本门禁自身不需要网络）
 */
import assert from "node:assert/strict";

import {
  collectScriptRouteRefs,
  getProjectRoute,
  listProjectMiddlewares,
  registerProjectMiddleware,
  registerProjectRoute,
  registerProjectScript,
  runRequestMiddlewares,
} from "../packages/core/src/programmability/registry.ts";
import { createCommandExecutor, listLogicPlugins, MemoryCommandStore, MemoryUnitOfWork, registerLogicPlugin } from "../packages/core/src/logic/command.ts";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { analyzeProjectPlugins, loadProjectPlugins, scanProjectScripts, PLUGIN_API_VERSION } from "../modu-server/src/pluginFiles.ts";
import { createPluginDbHandle, PluginDbGuardError } from "../modu-server/src/pluginDb.ts";
import { validateLogic } from "../packages/core/src/logic/validate.ts";
import { createGuardedFetch } from "../packages/core/src/supabase/client.ts";
import { ReadOnlyViolationError } from "../packages/core/src/postgrest/http.ts";

// 本门禁在进程内验证插件宿主（Pro 等价授权）：基础版发行不含插件机制
process.env.MODU_ENTITLEMENT_TIER = "pro";

let passed = 0;
const failures: string[] = [];
let queue: Promise<void> = Promise.resolve();

function check(name: string, fn: () => void | Promise<void>): void {
  // async 用例必须「入队时才执行函数体」：async 函数体在调用瞬间就开始跑同步前缀，
  // 直接 fn() 会让所有异步用例的同步段并发执行（P3 共享 spy 状态，曾互相污染）。
  if (fn.constructor?.name === "AsyncFunction") {
    queue = queue
      .then(() => Promise.resolve().then(fn))
      .then(
        () => {
          passed += 1;
          console.log(`  ✓ ${name}`);
        },
        (error) => {
          failures.push(name);
          console.log(`  ✗ ${name}\n      ${error instanceof Error ? error.message : String(error)}`);
        },
      );
    return;
  }
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`  ✗ ${name}\n      ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function main(): Promise<void> {
  console.log("P1. 注册纪律");
  check("路由：注册/读取正常，重复注册拒绝，非法名称拒绝", () => {
    registerProjectRoute("demo-page", () => null as never);
    assert.ok(getProjectRoute("demo-page"));
    assert.throws(() => registerProjectRoute("demo-page", () => null as never), /重复注册/);
    assert.throws(() => registerProjectRoute("Bad Name", () => null as never), /snake_case|kebab/);
  });
  check("中间件：注册入表，重复注册拒绝", () => {
    registerProjectMiddleware("audit-get", () => undefined);
    assert.ok(listProjectMiddlewares().includes("audit-get"));
    assert.throws(() => registerProjectMiddleware("audit-get", () => undefined), /重复注册/);
  });

  console.log("P2. 脚本 = 命令插槽插件");
  check("registerProjectScript 进 logic 插件表，沙箱契约可用", async () => {
    let seenInput: unknown;
    registerProjectScript("double-amount", async (slotCtx) => {
      seenInput = slotCtx.input;
      const amount = Number((slotCtx.input as { amount?: number } | undefined)?.amount ?? 0);
      return { patch: { derived: { result: amount * 2 } } };
    });
    assert.ok(listLogicPlugins().includes("double-amount"));
    const handler = listLogicPlugins().includes("double-amount")
      ? (await import("../packages/core/src/logic/command.ts")).getLogicPlugin("double-amount")!
      : undefined;
    const result = await handler!({
      input: { amount: 21 },
      params: {},
      derived: {},
      call: async () => {
        throw new Error("脚本里不应触到 call");
      },
    } as never);
    assert.deepEqual(seenInput, { amount: 21 });
    assert.deepEqual(result, { patch: { derived: { result: 42 } } });
    assert.throws(
      () => registerProjectScript("double-amount", async () => undefined),
      /只允许一个权威实现|重复注册/,
    );
  });

  console.log("P3. 中间件：观察权与拒绝权，无放行权");
  const seen: Array<{ method: string; url: string }> = [];
  registerProjectMiddleware("spy", (request) => {
    seen.push({ method: request.method, url: request.url });
  });
  registerProjectMiddleware("gate", (request) => {
    if (request.url.includes("/blocked")) throw new Error("项目策略拒绝该资源");
  });
  const fetchCalls: string[] = [];
  const guarded = createGuardedFetch({
    fetchImpl: (async (input: RequestInfo | URL) => {
      fetchCalls.push(String(input));
      return new Response("{}", { status: 200 });
    }) as typeof fetch,
  });

  check("GET 请求穿过中间件后真实发包", async () => {
    const response = await guarded("https://gw.test/rest/v1/orders?select=*", { method: "GET" });
    assert.equal(response.status, 200);
    assert.ok(seen.some((item) => item.method === "GET" && item.url.includes("/orders")));
    assert.equal(fetchCalls.length, 1);
  });

  check("中间件抛错 = 请求被拒，fetch 不发生", async () => {
    await assert.rejects(
      guarded("https://gw.test/rest/v1/blocked?select=*", { method: "GET" }),
      /项目策略拒绝/,
    );
    assert.equal(fetchCalls.length, 1); // 未增加
  });

  check("写请求被只读门禁拦下，中间件根本没有机会看到（无放行权）", async () => {
    const before = seen.length;
    await assert.rejects(
      guarded("https://gw.test/rest/v1/orders", { method: "POST", body: "{}" }),
      (error: unknown) => error instanceof ReadOnlyViolationError,
    );
    assert.equal(seen.length, before, "中间件不应收到写请求");
    assert.equal(fetchCalls.length, 1, "fetch 不应发生");
  });

  console.log("P4. spec 引用收集");
  check("collectScriptRouteRefs 从 navigate 提取 #/script/<name>", () => {
    const spec = {
      version: 2,
      id: "p",
      title: "p",
      root: "root",
      elements: {
        root: {
          type: "Stack",
          events: {
            click: [{ kind: "navigate", to: "#/script/demo-page" }, { kind: "navigate", to: "#/" }],
          },
        },
      },
    };
    assert.deepEqual(collectScriptRouteRefs(spec), ["demo-page"]);
  });

  // ---- P6 项目脚本扫描：文件名白名单 + surface 区分（静态，不执行代码）----
  await check("P6 scanProjectScripts：只扫顶层白名单文件，server/ui 分开", async () => {
    const dir = mkdtempSync(join(tmpdir(), "modu-plugins-"));
    try {
      mkdirSync(join(dir, ".modu", "scripts"), { recursive: true });
      writeFileSync(join(dir, ".modu", "scripts", "srv.js"), 'export const surface = "server";\nexport default () => ({});\n');
      writeFileSync(join(dir, ".modu", "scripts", "comp.jsx"), "export default function C() { return null; }\n");
      writeFileSync(join(dir, ".modu", "scripts", "Bad Name.js"), "export default 1;\n");
      writeFileSync(join(dir, ".modu", "scripts", "api2.mjs"), 'export const surface = "server";\nexport const pluginApi = 3;\n');
      const scripts = scanProjectScripts(dir);
      assert.deepEqual(scripts.map((script) => script.name).sort(), ["api2", "srv"]);
      assert.equal(scripts.find((script) => script.name === "srv")?.surface, "server");
      assert.equal(scripts.find((script) => script.name === "api2")?.pluginApi, 3);
      // 加载路径：只加载 server 的，且 api 不符时抛 PLUGIN_API_MISMATCH（fail-closed）
      await assert.rejects(() => loadProjectPlugins(dir), (error: { code?: string }) => error.code === "PLUGIN_API_MISMATCH");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // ---- P7 校验口径：缺文件报 PLUGIN_REF_MISSING；文件在但没声明 server 只提示 ----
  await check("P7 validateLogic：PLUGIN_REF_MISSING / PLUGIN_SURFACE_UI", async () => {
    const bundle = {
      rules: [],
      machines: [],
      integrations: [],
      commands: [
        {
          id: "demo.double",
          permission: null,
          idempotentBy: ["n"],
          slots: { compute: [{ plugin: "double" }] },
          persist: [],
        },
      ],
    };
    const missing = await validateLogic(bundle as never, { plugins: new Set<string>(), pluginFiles: new Set<string>() });
    assert.ok(missing.errors.some((issue) => issue.code === "PLUGIN_REF_MISSING"), "缺文件应报 error");
    const uiOnly = await validateLogic(bundle as never, { plugins: new Set<string>(), pluginFiles: new Set(["double"]) });
    assert.ok(uiOnly.warnings.some((issue) => issue.code === "PLUGIN_SURFACE_UI"), "文件在但没声明 server 应只提示");
    assert.equal(uiOnly.errors.filter((issue) => issue.code.startsWith("PLUGIN_")).length, 0, "不应升级为 error");
    const ok = await validateLogic(bundle as never, { plugins: new Set(["double"]), pluginFiles: new Set(["double"]) });
    assert.equal(ok.errors.filter((issue) => issue.code.startsWith("PLUGIN_")).length, 0, "已注册应零错误");
  });

  // ---- P8 pluginApi 版本常量与扫描缺省一致 ----
  await check("P8 PLUGIN_API_VERSION 缺省为 1（与契约文档一致）", async () => {
    assert.equal(PLUGIN_API_VERSION, 1);
  });

  // ---- P9 启用清单目录化（generic/business）：allowlist / disabled / 缺文件 / 未声明 ----
  await check("P9 analyzeProjectPlugins：目录清单是权威（allowlist、enabled:false、缺文件、未声明）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "modu-ext-"));
    try {
      const scripts = join(dir, ".modu", "scripts");
      const ext = join(dir, ".modu", "extensions");
      mkdirSync(scripts, { recursive: true });
      mkdirSync(join(ext, "generic"), { recursive: true });
      mkdirSync(join(ext, "business"), { recursive: true });
      writeFileSync(join(scripts, "core.js"), 'export const surface = "server";\nexport default () => ({});\n');
      writeFileSync(join(scripts, "extra.js"), 'export const surface = "server";\nexport default () => ({});\n');
      writeFileSync(join(scripts, "off.js"), 'export const surface = "server";\nexport default () => ({});\n');
      writeFileSync(join(scripts, "ui.js"), "export default function C() { return null; }\n");
      writeFileSync(join(ext, "generic", "generic-core.json"), JSON.stringify({ version: 1, id: "generic.core", plugins: ["core"] }));
      writeFileSync(join(ext, "business", "business-off.json"), JSON.stringify({ version: 1, id: "business.off", enabled: false, plugins: ["off"] }));

      let staticView = analyzeProjectPlugins(dir);
      assert.equal(staticView.mode, "manifest");
      assert.deepEqual([...staticView.plugins], ["core"], "只有清单启用且有文件的 server 插件才加载");
      assert.deepEqual([...staticView.disabled], ["off"], "enabled:false 进 disabled（check 报 PLUGIN_DISABLED）");
      assert.ok(staticView.problems.some((item) => item.code === "PLUGIN_NOT_DECLARED" && item.message.includes("extra")), "未声明的 server 脚本必须报错");

      rmSync(join(scripts, "extra.js"));
      const loaded = await loadProjectPlugins(dir);
      assert.deepEqual([...loaded.handlers.keys()], ["core"], "加载结果只有启用的插件");
      assert.equal(loaded.plugins[0]?.scope, "generic");
      assert.equal(loaded.plugins[0]?.manifest, "generic.core");

      writeFileSync(join(ext, "business", "business-missing.json"), JSON.stringify({ version: 1, id: "business.missing", plugins: ["nope"] }));
      staticView = analyzeProjectPlugins(dir);
      assert.ok(staticView.problems.some((item) => item.code === "PLUGIN_FILE_MISSING"), "清单声明但缺文件必须报错");
      rmSync(join(ext, "business", "business-missing.json"));

      writeFileSync(join(ext, "business", "business-dup.json"), JSON.stringify({ version: 1, id: "business.dup", plugins: ["core"] }));
      staticView = analyzeProjectPlugins(dir);
      assert.ok(staticView.problems.some((item) => item.code === "PLUGIN_MANIFEST_INVALID" && item.message.includes("重复")), "插件跨清单重复必须报错");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // ---- P10 多应用插件表隔离：给了 deps.plugins 就只查这张表，禁止回落全局 ----
  await check("P10 createCommandExecutor：显式插件表即隔离边界（空表不回落进程级注册表）", async () => {
    registerLogicPlugin("p10-probe", () => ({ patch: { derived: { hit: true } } }));
    const command = {
      id: "p10.cmd",
      permission: null,
      idempotentBy: ["k"],
      slots: { compute: [{ plugin: "p10-probe" }] },
      persist: [],
    };
    const runWith = async (plugins?: Map<string, never>) => {
      const store = new MemoryCommandStore();
      const executor = createCommandExecutor({
        commands: [command] as never[],
        rules: [],
        integrations: [],
        store,
        uowFactory: () => new MemoryUnitOfWork(store),
        ...(plugins ? { plugins } : {}),
      });
      return executor.invoke("p10.cmd", { k: "1" });
    };
    const own = await runWith(new Map([["p10-probe", () => ({ patch: { derived: { hit: true } } }) as never]]));
    assert.equal(own.ok, true);
    assert.equal(own.data?.derived?.hit, true);
    const other = await runWith(new Map());
    assert.equal(other.ok, false);
    assert.equal(other.error?.code, "PLUGIN_NOT_FOUND", "B 应用的空表不能解析到 A/全局的插件");
    const legacy = await runWith();
    assert.equal(legacy.ok, true, "不传 plugins 时保留进程级注册表回落（测试/无项目宿主）");
  });

  // ---- P12 ctx.db 受控项目库（M7）：仅 afterCommit 注入 + 守卫白名单 ----
  await check("P12a executor：ctx.db 只在 afterCommit 注入，事务内插槽 fail-closed（undefined）", async () => {
    const seen: Record<string, unknown> = {};
    const probe = (name: string) => (ctx: { db?: unknown }) => {
      seen[name] = ctx.db === undefined ? "undefined" : "handle";
      return { patch: { derived: { [name]: true } } };
    };
    const command = {
      id: "p12.cmd",
      permission: null,
      idempotentBy: ["k"],
      slots: {
        compute: [{ plugin: "p12-pre" }],
        afterCommit: [{ plugin: "p12-post" }],
      },
      persist: [],
    };
    const store = new MemoryCommandStore();
    const phases: string[] = [];
    const executor = createCommandExecutor({
      commands: [command] as never[],
      rules: [],
      integrations: [],
      store,
      uowFactory: () => new MemoryUnitOfWork(store),
      plugins: new Map([
        ["p12-pre", ((ctx: never) => probe("pre")(ctx as never)) as never],
        ["p12-post", ((ctx: never) => probe("post")(ctx as never)) as never],
      ]),
      pluginDb: (phase) => {
        phases.push(phase);
        return phase === "post" ? ({ query: async () => ({ rows: [] }) } as never) : undefined;
      },
    });
    const result = await executor.invoke("p12.cmd", { k: "1" });
    assert.equal(result.ok, true, String(result.error));
    assert.equal(seen.pre, "undefined", "事务内插槽拿不到 db（fail-closed）");
    assert.equal(seen.post, "handle", "afterCommit 注入护栏句柄");
    assert.deepEqual(phases.sort(), ["post", "pre"], "工厂按 phase 被询问");
  });

  await check("P12b 守卫：单语句 + modu_app.* 白名单 + 其它 schema/裸表拒绝 + 字面量打码", async () => {
    const handle = createPluginDbHandle({ query: async () => ({ rows: [] }) });
    const rejectWith = async (sql: string): Promise<string> => {
      try {
        await handle.query(sql);
      } catch (error) {
        return error instanceof PluginDbGuardError ? error.code : `非护栏错误：${String(error)}`;
      }
      return "未拒绝";
    };
    // 允许：modu_app 限定的读写
    await handle.query("select tm_id from modu_app.trade");
    await handle.query('insert into modu_app."holding_detail" (tm_id) values ($1)', ["x"]);
    await handle.query("update modu_app.holding_detail set qty = $1 where id = $2", [1, "x"]);
    // 拒绝：多语句 / 裸表名（落骨架库 public schema）/ 其它 schema 前缀 / 字面量打码后目标仍裁决
    assert.equal(await rejectWith("select 1; delete from modu_app.trade"), "MULTI_STATEMENT");
    assert.equal(await rejectWith("select * from trade"), "TABLE_FORBIDDEN");
    assert.equal(await rejectWith("select * from information_schema.tables"), "SCHEMA_FORBIDDEN");
    assert.equal(await rejectWith("select * from pg_catalog.pg_class"), "SCHEMA_FORBIDDEN");
    assert.equal(await rejectWith("delete from modu_cmd_entity where id = $1"), "SCHEMA_FORBIDDEN");
    assert.equal(await rejectWith("select 'pg_catalog' as note from somewhere_else"), "TABLE_FORBIDDEN");
  });

  // ---- P11 插件步骤 into 被拒（L160：之前静默忽略）----
  await check("P11 validateLogic：插件步骤 into → PLUGIN_INTO_UNSUPPORTED", async () => {
    const bundle = {
      rules: [],
      machines: [],
      integrations: [],
      commands: [
        { id: "p11.cmd", permission: null, idempotentBy: ["k"], slots: { compute: [{ plugin: "x", into: "derived.y" }] }, persist: [] },
      ],
    };
    const report = await validateLogic(bundle as never, { plugins: new Set(["x"]), pluginFiles: new Set(["x"]) });
    assert.ok(report.errors.some((issue) => issue.code === "PLUGIN_INTO_UNSUPPORTED"), "插件 into 必须报错");
  });

  console.log("────────────────────────────────────────────");
  await queue;
  if (failures.length > 0) {
    console.log(`✗ 可编程边界：${passed} 通过 / ${failures.length} 失败`);
    for (const failure of failures) console.log(`   - ${failure}`);
    process.exitCode = 1;
  } else {
    console.log(`✓ 可编程边界：${passed} 项全部通过`);
  }
}

void main();
