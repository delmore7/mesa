#!/usr/bin/env node
/**
 * PageSpec v2.12 能力自检（零网络、零浏览器）：
 *  - P0 权限：通配授权匹配（菜单/按钮与后端 keyMatch2 同源）
 *  - P0 表单：DataForm.fieldsFrom / relation.filter / SubFormList / 数组状态动作 / 行下标
 *  - P1 交互：DataTable 列插槽与行操作扩展、Modal/Drawer 脏拦截与 loading
 *  - P2 性能：derived 派生 selector、resource.list 防抖去重
 *  - 主题：shadow / density 扩展 token
 */
import assert from "node:assert/strict";
import { createSpecRuntime } from "../packages/core/src/spec/runtime.ts";
import { migrateSpec } from "../packages/core/src/spec/migrate.ts";
import { validateSpec } from "../packages/core/src/spec/catalog.ts";
import "../packages/core/src/spec/contracts/index.ts";
import {
  effectivePermissionFor,
  hasPermission,
  matchPermissionCode,
  permissionCodesOf,
  type IamState,
} from "../packages/core/src/iam/model.ts";
import { resolveThemeTokens } from "../packages/core/src/theme/tokens.ts";
import { parseThemeSpec } from "../packages/core/src/theme/spec.ts";
import { cssVariablesOf } from "../packages/core/src/theme/channels.ts";
import type { PageSpecV2 } from "../packages/core/src/spec/types.ts";

let passed = 0;
let failed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name} -> ${error instanceof Error ? error.message : String(error)}`);
  }
}

console.log("\n=== 1. 权限通配匹配（菜单/按钮前置与后端同源） ===");
const iamState: IamState = {
  users: [{ id: "0103", username: "admin", name: "管理员", status: "active", orgId: "o1", passwordHash: "" }],
  roles: [{ id: "r-super", code: "super_admin", name: "超级管理员", builtin: true, protected: true }],
  userRoles: [{ userId: "0103", roleId: "r-super" }],
  rolePermissions: [
    { roleId: "r-super", permissionCode: "modu.page.*", dataScope: "tenant" },
    { roleId: "r-super", permissionCode: "modu.resource.modu_app.*", dataScope: "tenant" },
    { roleId: "r-super", permissionCode: "modu.page.person-*", dataScope: "tenant" },
    { roleId: "r-super", permissionCode: "lab.task.test", dataScope: "self" },
  ],
  orgs: [],
  sessions: [],
} as unknown as IamState;

await check("通配 * 匹配任意权限码", () => {
  assert.equal(matchPermissionCode("modu.page.*", "modu.page.person-list.read"), true);
  assert.equal(matchPermissionCode("modu.page.*", "lab.task.test"), false);
  assert.equal(matchPermissionCode("*", "anything.at.all"), true);
});
await check("前缀通配与精确码", () => {
  assert.equal(matchPermissionCode("modu.page.person-*", "modu.page.person-list.read"), true);
  assert.equal(matchPermissionCode("modu.resource.modu_app.*", "modu.resource.modu_app.lab_rtpl.read"), true);
  assert.equal(hasPermission(iamState, "0103", "modu.page.person-list.read"), true);
  assert.equal(hasPermission(iamState, "0103", "modu.page.overview.read"), true);
  assert.equal(hasPermission(iamState, "0103", "lab.task.review"), false);
});
await check("数据范围与权限快照支持通配授权", () => {
  assert.equal(effectivePermissionFor(iamState, "0103", "modu.page.person-list.read")?.scope, "tenant");
  const codes = permissionCodesOf(iamState, "0103");
  assert.ok(codes.includes("modu.page.*") && codes.includes("modu.resource.modu_app.*"));
});

console.log("\n=== 2. PageSpec v2.12 契约与校验 ===");
const specWithFeatures: PageSpecV2 = migrateSpec({
  version: 2,
  id: "v212-check",
  title: "v2.12 检查",
  root: "root",
  state: {
    "/rows": [],
    "/bottles": [],
    "/fields": [{ key: "code", label: "编码", type: "text", req: true }],
    "/saving": false,
  },
  derived: {
    "/validRows": {
      $computed: "select",
      args: { rows: { $state: "/rows" }, where: [{ field: "enabled", op: "eq", value: true }], sort: [{ field: "code", order: "asc" }] },
    },
  },
  elements: {
    root: {
      type: "Stack",
      props: { direction: "vertical" },
      children: ["form", "sub", "table", "drawer"],
    },
    form: {
      type: "DataForm",
      props: {
        fields: [],
        fieldsFrom: { $state: "/fields" },
        loading: { $state: "/saving" },
        errors: { $state: "/errors" },
        submitLabel: "保存",
        initialValues: {},
      },
    },
    sub: {
      type: "SubFormList",
      props: {
        value: { $state: "/bottles" },
        itemFields: [
          { name: "code", label: "瓶号", required: true },
          { name: "volume", label: "体积", type: "number", min: 0 },
        ],
        addLabel: "新增采样瓶",
        maxItems: 64,
      },
      events: { change: [{ kind: "state.set", path: "/bottles", value: { $event: "value" } }] },
    },
    table: {
      type: "DataTable",
      props: {
        rows: { $state: "/rows" },
        columns: ["code", "name"],
        columnStyle: { name: { slot: "nameCell", tooltipField: "note" } },
        rowActions: [
          { key: "edit", label: "编辑", icon: "EditOutlined", disabledWhen: "row.locked == true", disabledReason: "已锁定", requires: "lab.task.test", group: "inline" },
          { key: "more", label: "归档", requires: ["lab.task.review"], hideWhenDenied: false, group: "more" },
        ],
        virtual: true,
        height: 360,
        rowIndex: true,
      },
      slots: { nameCell: ["nameCellText"] },
      events: {
        rowAction: [{ kind: "state.updateAt", path: "/bottles", index: { $event: "rowIndex" }, value: { $event: "row" } }],
      },
    },
    nameCellText: { type: "Text", props: { text: { $expr: "row.name", env: { row: { $row: true } } } } },
    drawer: {
      type: "Drawer",
      props: {
        open: { $state: "/saving" },
        title: "编辑",
        dirtyGuard: true,
        confirmLoading: { $state: "/saving" },
        showFooter: true,
      },
      events: {
        close: [{ kind: "state.set", path: "/saving", value: false }],
        ok: [{ kind: "state.set", path: "/saving", value: true }],
      },
    },
  },
} as PageSpecV2).spec;
await check("新动作/派生/fieldsFrom/SubFormList/列插槽/行操作/抽屉契约校验 0 错误", () => {
  const result = validateSpec(specWithFeatures);
  assert.deepEqual(result.errors, []);
});
await check("新状态动作校验缺必填项时报错", () => {
  const bad = validateSpec({
    version: 2, id: "bad", title: "bad", root: "root", state: { items: [] },
    elements: { root: { type: "Stack", props: {}, children: [], events: { press: [{ kind: "state.updateAt", path: "/items", value: 1 }] } } },
  } as unknown as PageSpecV2);
  assert.ok(bad.errors.some((message) => message.includes("缺少 index")));
});
await check("未知物料/多余字段仍然被拦（strict 回归）", () => {
  const bad = validateSpec({
    version: 2, id: "bad2", title: "bad2", root: "root", state: {},
    elements: { root: { type: "DataForm", props: { fields: [{ name: "x", bogus: 1 }] } } },
  } as unknown as PageSpecV2);
  assert.ok(bad.errors.length > 0);
});

console.log("\n=== 2b. v2.13 固定列与排序增强 ===");
await check("columnStyle.fixed / fixedColumns / 操作列固定 / 排序契约校验通过", () => {
  const result = validateSpec({
    version: 2, id: "fixed-sort", title: "固定列", root: "root", state: { rows: [], sort: null },
    elements: {
      root: { type: "Stack", props: {}, children: ["t"] },
      t: {
        type: "DataTable",
        props: {
          rows: { $state: "/rows" },
          columns: ["no", "issue_date", "status"],
          columnStyle: { no: { title: "单号", width: 120, fixed: "left", ellipsis: true }, status: { fixed: "right" } },
          fixedColumns: { left: ["issue_date"] },
          rowActionsFixed: true,
          rowActions: [{ key: "view", label: "详情" }],
          sortable: ["no", "issue_date"],
          defaultSort: [{ field: "issue_date", order: "desc" }, { field: "no", order: "asc" }],
          sort: { $state: "/sort" },
          virtual: true,
          height: 360,
        },
        events: { sortChange: [{ kind: "state.set", path: "/sort", value: { $event: "sort" } }] },
      },
    },
  } as unknown as PageSpecV2);
  assert.deepEqual(result.errors, []);
});
await check("columnStyle 未知属性被拒（不再静默忽略）", () => {
  const result = validateSpec({
    version: 2, id: "bad-cs", title: "bad", root: "root", state: { rows: [] },
    elements: { root: { type: "DataTable", props: { rows: { $state: "/rows" }, columns: ["no"], columnStyle: { no: { fixed: "middle" } } } } },
  } as unknown as PageSpecV2);
  assert.ok(result.errors.length > 0);
});

console.log("\n=== 3. 运行时：数组动作 + 派生 selector + 防抖 ===");
const runtimeSpec = migrateSpec({
  version: 2, id: "runtime-check", title: "runtime", root: "root",
  state: { "/bottles": [{ code: "B1", v: 1 }, { code: "B2", v: 2 }], "/rows": [] },
  derived: {
    "/enabled": { $computed: "select", args: { rows: { $state: "/rows" }, where: { enabled: true }, sort: [{ field: "code", order: "asc" }] } },
    "/count": { $computed: "count", args: { value: { $state: "/rows" } } },
  },
  elements: { root: { type: "Stack", props: {}, children: [] } },
} as PageSpecV2).spec;
const queryClient = {
  fetchQuery: async (options: { queryFn: () => Promise<unknown> }) => options.queryFn(),
  invalidateQueries: async () => undefined,
} as never;

await check("state.push / updateAt(merge) / removeAt / move", async () => {
  const runtime = createSpecRuntime({ spec: runtimeSpec, queryClient, dataProvider: { getList: async () => ({ data: [], total: 0 }) } as never });
  await runtime.run([
    { kind: "state.push", path: "/bottles", value: { code: "B3", v: 3 } },
    { kind: "state.updateAt", path: "/bottles", index: 1, value: { v: 20 }, merge: true },
    { kind: "state.removeAt", path: "/bottles", index: 0 },
    { kind: "state.move", path: "/bottles", from: 0, to: 1 },
  ]);
  assert.deepEqual(runtime.getState().bottles, [{ code: "B3", v: 3 }, { code: "B2", v: 20 }]);
});
await check("derived 声明式 filter/sort/count 随状态刷新", async () => {
  const runtime = createSpecRuntime({ spec: runtimeSpec, queryClient, dataProvider: { getList: async () => ({ data: [], total: 0 }) } as never });
  await runtime.run({ kind: "state.set", path: "/rows", value: [{ code: "C", enabled: true }, { code: "A", enabled: true }, { code: "B", enabled: false }] });
  assert.deepEqual(runtime.getState().enabled, [{ code: "A", enabled: true }, { code: "C", enabled: true }]);
  assert.equal(runtime.getState().count, 3);
});
await check("resource.list 相同查询防抖只发一次请求", async () => {
  let calls = 0;
  const provider = { getList: async () => { calls += 1; return { data: [{ id: 1 }], total: 1 }; } };
  const runtime = createSpecRuntime({ spec: runtimeSpec, queryClient, dataProvider: provider as never });
  const action = {
    kind: "resource.list" as const,
    resource: "modu_app.lab_rtpl",
    filter: { q: { $state: "/q" } },
    allowUnsetFilters: true,
    debounceMs: 25,
    into: "/rows",
    refresh: true,
  };
  await Promise.all([runtime.run([action]), runtime.run([action]), runtime.run([action])]);
  assert.equal(calls, 1);
});

console.log("\n=== 4. 主题 token 扩展 ===");
await check("shadow / comfortable 密度可解析并下发 CSS 变量", () => {
  const parsed = parseThemeSpec({ version: 1, shadow: "md", density: "comfortable" });
  assert.ok(parsed);
  assert.equal(parsed.shadow, "md");
  assert.equal(parsed.density, "comfortable");
  const tokens = resolveThemeTokens({ version: 1, shadow: "md" });
  assert.equal(tokens.shadow, "md");
  const vars = cssVariablesOf(tokens);
  assert.equal(vars["--modu-shadow"], "0 2px 8px rgba(0, 0, 0, 0.08)");
  assert.ok(vars["--modu-font-size-sm"] && vars["--modu-font-size-lg"]);
});

console.log(`\n────────────────────────────────────────────────────────────`);
console.log(failed === 0 ? `✓ PageSpec v2.12 能力自检：${passed} 项全部通过` : `✗ ${passed} 项通过 / ${failed} 项失败：${failures.join("、")}`);
if (failed > 0) process.exit(1);
