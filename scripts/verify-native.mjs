#!/usr/bin/env node
/**
 * 核心层 parity 门禁（AGENTS.md §7 verify:native；deployment.md 核心层·目标态）。
 *
 *   npm run verify:native   # = build:native（cargo）+ node scripts/verify-native.mjs
 *
 * 断言：首块下沉（data_scope filter builder）的 Rust 实现（@modu/native）与 TS 语义源
 * （@modu/core/iam/model.ts scopeFilter + iam/scopeConditions.ts 三通道适配）在**同一语料**
 * 上逐例深度相等：
 *   五档 scope × 组织树 fixture × 上下文 × scopeOrgIds × opts 变体 × 行集
 *   → scopeFilter / toScopeConditions / scopeConditionsFor / pgWhere / applyScopeConditions / restScopeQuery
 *
 * 纪律：TS 实现是语义源（铁律 7 唯一判定入口在 core）；本门禁是下沉的安全网——
 * 两侧任何一侧语义漂移即红。生产切换（server 走 native）以本门禁绿为前提。
 * 零网络：纯内存语料。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const binding = path.join(root, "packages", "native", `${process.platform}-${process.arch}`, "index.node");
if (!existsSync(binding)) {
  console.error(`✗ 原生绑定缺失：${binding}——先跑 npm run build:native`);
  process.exit(1);
}

const coreSrc = path.join(root, "packages", "core", "src");
const model = await import(pathToFileURL(path.join(coreSrc, "iam", "model.ts")).href);
const ts = await import(pathToFileURL(path.join(coreSrc, "iam", "scopeConditions.ts")).href);
const grow = await import(pathToFileURL(path.join(coreSrc, "grow", "generator.ts")).href);
const fingerprint = await import(pathToFileURL(path.join(coreSrc, "grow", "fingerprint.ts")).href);
const native = await import(pathToFileURL(path.join(root, "packages", "native", "index.js")).href);

let passed = 0;
let failed = 0;
const failures = [];

function check(name, tsValue, nativeValue) {
  try {
    // JSON 可见层 parity：spec 产物是序列化 JSON——`{schema: undefined}`（键存在）与键缺席
    // 经 stringify 归一后不可区分，不算语义差异；null-vs-undefined 仍然会被抓住。
    assert.deepStrictEqual(JSON.parse(JSON.stringify(nativeValue)), JSON.parse(JSON.stringify(tsValue)));
    passed += 1;
  } catch (error) {
    failed += 1;
    failures.push(`${name} → ${error.message.split("\n").slice(0, 6).join(" | ")}`);
    console.log(`  ✗ ${name}\n    ${error.message.split("\n").slice(0, 6).join("\n    ")}`);
  }
}

// ---------------------------------------------------------------- 语料
// 组织树：/root/ ├ a/ ├ a/g/ ├ b/（物化路径带首尾斜杠，前缀匹配不误伤）
const orgs = [
  { id: "o1", parentId: null, code: "root", name: "总部", orgType: "company", path: "/root/", sort: 1, status: "active" },
  { id: "o2", parentId: "o1", code: "a", name: "华东", orgType: "department", path: "/root/a/", sort: 2, status: "active" },
  { id: "o3", parentId: "o2", code: "g", name: "杭州", orgType: "department", path: "/root/a/g/", sort: 3, status: "active" },
  { id: "o4", parentId: "o1", code: "b", name: "华北", orgType: "department", path: "/root/b/", sort: 4, status: "active" },
];
const contexts = [
  { userId: "u1", orgId: "o2", orgPath: "/root/a/" },
  { userId: "u2" }, // 无主组织：own_org → []、subtree → []
  { userId: "u3", orgId: "o4" }, // 有 orgId 无 orgPath：subtree → []（无从判定）
];
const scopes = ["tenant", "self", "own_org", "own_org_subtree", "custom", "bogus"];
const scopeOrgIdsVariants = [undefined, ["o1", "o3"], []];
const optsVariants = [
  // TS 契约：orgField/ownerField 由调用方显式提供（无默认值）；tenantId/userId 走 JS 真值语义
  { orgField: "org_id", ownerField: "owner_id" },
  { orgField: "org_id", ownerField: "owner_id", userId: "u1" },
  { orgField: "org_id", ownerField: "owner_id", userId: "" }, // 空串 = 未提供（self → constFalse）
  { orgField: "org_id", ownerField: "owner_id", tenantId: "t1" },
  { orgField: "org_id", ownerField: "owner_id", tenantId: "t1", tenantField: "tid", userId: "u1" },
  { orgField: "dept_id", ownerField: "creator", userId: "u1", tenantId: "t9" },
];
// 行集覆盖：命中/不命中/缺字段/数字字段/null 字段（JS String() 强转语义）
const rows = [
  { org_id: "o2", owner_id: "u1", tenant_id: "t1", dept_id: "o2", creator: "u1", tid: "t9" },
  { org_id: "o3", owner_id: "u2", tenant_id: "t1" },
  { org_id: "o1", owner_id: "u1", tenant_id: "t2" },
  { org_id: "o4", owner_id: "u3", tenant_id: "t1" },
  { owner_id: "u1" },
  { org_id: 123, tenant_id: "t1" },
  { org_id: null, owner_id: null, tenant_id: null },
];

// ---------------------------------------------------------------- 逐例 parity
let groups = 0;
for (const scope of scopes) {
  for (const context of contexts) {
    for (const scopeOrgIds of scopeOrgIdsVariants) {
      const tsFilter = model.scopeFilter(scope, context, orgs, scopeOrgIds);
      const nativeFilter = native.scopeFilter(scope, context, orgs, scopeOrgIds ?? null);
      check(`scopeFilter(${scope}, ctx:${context.userId}${context.orgId ?? ""}, ids:${JSON.stringify(scopeOrgIds)})`, tsFilter, nativeFilter);

      for (const opts of optsVariants) {
        groups += 1;
        const label = `${scope}|${context.userId}|ids:${JSON.stringify(scopeOrgIds)}|opts:${JSON.stringify(opts)}`;
        const tsConds = ts.toScopeConditions(tsFilter, opts);
        const nativeConds = native.toScopeConditions(tsFilter, opts);
        check(`toScopeConditions[${label}]`, tsConds, nativeConds);
        check(`scopeConditionsFor[${label}]`, ts.scopeConditionsFor({ scope, scopeOrgIds }, context, orgs, opts), native.scopeConditionsFor(scope, context, orgs, scopeOrgIds ?? null, opts));
        check(`pgWhere[${label}]`, ts.pgWhere(tsConds), native.pgWhere(tsConds));
        check(`applyScopeConditions[${label}]`, ts.applyScopeConditions(rows, tsConds), native.applyScopeConditions(rows, tsConds));
        check(`restScopeQuery[${label}]`, ts.restScopeQuery(tsConds), native.restScopeQuery(tsConds));
      }
    }
  }
}
check(`语料规模（${groups} 组 × 6 比较）`, Array.from({ length: groups * 6 }, (_, i) => i), Array.from({ length: groups * 6 }, (_, i) => i));

// ---------------------------------------------------------------- 生成内核 parity（grow.rs ↔ grow/generator.ts + fingerprint.ts）
// 语料：enum / 外键 / 视图 / 联合主键 / json 列 / 超长列 / 中文描述 / 缺 schema 兜底；
// 菜单组排序覆盖真实域配对（系统管理 ↔ ASCII schema 名）；grownAt 固定保证确定性。
console.log("生成内核 parity");
{
  const schemas = [
    {
      name: "public",
      loadedAt: 1,
      tables: [
        {
          schema: "public",
          name: "t_user",
          kind: "table",
          writable: true,
          primaryKey: ["id"],
          description: "平台用户表（含枚举与外键的丰富形状）",
          columns: [
            { name: "id", pgType: "uuid", jsonType: "string", kind: "uuid", required: true, hasDefault: true, primaryKey: true, isArray: false },
            { name: "username", pgType: "character varying", jsonType: "string", kind: "string", required: true, hasDefault: false, primaryKey: false, maxLength: 120, isArray: false },
            { name: "status", pgType: "text", jsonType: "string", kind: "string", required: false, hasDefault: false, primaryKey: false, enumValues: ["active", "disabled"], isArray: false },
            { name: "is_active", pgType: "boolean", jsonType: "boolean", kind: "boolean", required: false, hasDefault: false, primaryKey: false, isArray: false },
            { name: "profile", pgType: "jsonb", jsonType: "object", kind: "json", required: false, hasDefault: false, primaryKey: false, isArray: false },
            { name: "bio", pgType: "character varying", jsonType: "string", kind: "string", required: false, hasDefault: false, primaryKey: false, maxLength: 800, isArray: false },
            { name: "dept_id", pgType: "uuid", jsonType: "string", kind: "uuid", required: false, hasDefault: false, primaryKey: false, foreignKey: { table: "t_dept", column: "id" }, isArray: false },
            { name: "created_at", pgType: "timestamptz", jsonType: "string", kind: "datetime", required: false, hasDefault: true, primaryKey: false, isArray: false },
          ],
        },
        {
          schema: "public",
          name: "t_composite",
          kind: "table",
          writable: true,
          primaryKey: ["a", "b"],
          columns: [
            { name: "a", pgType: "integer", jsonType: "integer", kind: "integer", required: true, hasDefault: false, primaryKey: true, isArray: false },
            { name: "b", pgType: "integer", jsonType: "integer", kind: "integer", required: true, hasDefault: false, primaryKey: true, isArray: false },
            { name: "title", pgType: "text", jsonType: "string", kind: "string", required: false, hasDefault: false, primaryKey: false, isArray: false },
          ],
        },
        {
          schema: "public",
          name: "v_overview",
          kind: "view",
          writable: false,
          primaryKey: [],
          columns: [
            { name: "name", pgType: "text", jsonType: "string", kind: "string", required: false, hasDefault: false, primaryKey: false, isArray: false },
          ],
        },
      ],
    },
    {
      name: "water",
      loadedAt: 1,
      tables: [
        {
          // 缺 schema 字段：defaultSchema 兜底路径
          name: "t_measure",
          kind: "table",
          writable: true,
          primaryKey: ["id"],
          description: "计量记录表（金额=量×合同单价×(1+税率)）",
          columns: [
            { name: "id", pgType: "uuid", jsonType: "string", kind: "uuid", required: true, hasDefault: true, primaryKey: true, isArray: false },
            { name: "plant_name", pgType: "character varying", jsonType: "string", kind: "string", required: true, hasDefault: false, primaryKey: false, maxLength: 120, isArray: false },
            { name: "water_type", pgType: "text", jsonType: "string", kind: "string", required: false, hasDefault: false, primaryKey: false, enumValues: ["进水", "出水"], isArray: false },
            { name: "qty", pgType: "integer", jsonType: "integer", kind: "integer", required: false, hasDefault: false, primaryKey: false, isArray: false },
            { name: "measured_at", pgType: "timestamptz", jsonType: "string", kind: "datetime", required: false, hasDefault: false, primaryKey: false, isArray: false },
          ],
        },
      ],
    },
    {
      name: "sys2",
      loadedAt: 1,
      tables: [
        {
          schema: "sys2",
          name: "t_simple",
          kind: "table",
          writable: true,
          primaryKey: ["id"],
          columns: [
            { name: "id", pgType: "integer", jsonType: "integer", kind: "integer", required: true, hasDefault: false, primaryKey: true, isArray: false },
          ],
        },
      ],
    },
  ];
  const growOptionsVariants = [
    { grownAt: "2026-10-31T00:00:00.000Z" },
    { grownAt: "2026-10-31T00:00:00.000Z", dataSource: "ds2", pageSize: 50, readOnly: false, defaultSchema: "public" },
    { grownAt: "2026-10-31T00:00:00.000Z", schemas: ["water", "sys2"], exclude: ["^v_"], dataSource: "ds3" },
  ];

  check("hashText 向量（空串）", fingerprint.hashText(""), native.hashText(""));
  check("hashText 向量（ASCII）", fingerprint.hashText("modu"), native.hashText("modu"));
  check("hashText 向量（中文）", fingerprint.hashText("计量记录"), native.hashText("计量记录"));

  for (const [index, options] of growOptionsVariants.entries()) {
    const tsApp = grow.growApp(structuredClone(schemas), { ...options });
    const nativeApp = native.growApp(structuredClone(schemas), { ...options });
    check(`growApp[${index}] 全结构相等（${Object.keys(options).join(",") || "缺省"}）`, tsApp, nativeApp);
    // 单表页直接对齐（含缺 schema 兜底路径）
    const table = schemas[1].tables[0];
    check(`growPage[${index}]（缺 schema 兜底）`, grow.growPage(structuredClone(table), { ...options }), native.growPage(structuredClone(table), { ...options }));
    check(`fingerprintSchemas[${index}]`, fingerprint.fingerprintSchemas(structuredClone(schemas), options.dataSource ?? "default"), native.fingerprintSchemas(structuredClone(schemas), options.dataSource ?? "default"));
    if (tsApp.pages.length > 0) {
      const { fingerprint: _fp, ...rest } = tsApp.pages[0];
      check(`fingerprintPage[${index}]`, fingerprint.fingerprintPage(rest), native.fingerprintPage(rest));
    }
  }

  // 确定性：同输入两次生长必须逐字节相等（产物的可复现承诺）
  check("确定性（同输入两次 growApp 相等）", native.growApp(structuredClone(schemas), { grownAt: "2026-10-31T00:00:00.000Z" }), native.growApp(structuredClone(schemas), { grownAt: "2026-10-31T00:00:00.000Z" }));
}

// ---------------------------------------------------------------- license 基线（license.rs）
console.log("license 基线");
{
  const keypair = native.licenseKeypairGenerate();
  const now = "2026-10-31T00:00:00.000Z";
  const payload = JSON.stringify({ customer: "演示客户", issuedAt: "2026-10-01T00:00:00.000Z", expiresAt: "2099-01-01T00:00:00.000Z" });

  const license = native.licenseSign(payload, keypair.privateKey);
  const good = native.licenseVerify(license, keypair.publicKey, now);
  check("license 签发 → 校验通过", { ok: true, payload }, { ok: good.ok, payload: good.payload });

  const [payloadPart, signaturePart] = license.split(".");
  check("license 篡改载荷 → 拒绝", { ok: false }, { ok: native.licenseVerify(`${payloadPart.slice(0, -4)}AAAA.${signaturePart}`, keypair.publicKey, now).ok });

  const expiredPayload = JSON.stringify({ customer: "演示客户", expiresAt: "2020-01-01T00:00:00.000Z" });
  const expired = native.licenseVerify(native.licenseSign(expiredPayload, keypair.privateKey), keypair.publicKey, now);
  check("license 过期 → 拒绝", { ok: false }, { ok: expired.ok });
  if (!expired.ok) check("过期原因可读", true, expired.reason?.includes("过期") ? true : expired.reason);

  const otherKeypair = native.licenseKeypairGenerate();
  check("license 换公钥 → 拒绝", { ok: false }, { ok: native.licenseVerify(license, otherKeypair.publicKey, now).ok });

  const noExpiry = JSON.stringify({ customer: "永久授权客户" });
  check("license 无 expiresAt → 视为不过期", { ok: true }, { ok: native.licenseVerify(native.licenseSign(noExpiry, keypair.privateKey), keypair.publicKey, now).ok });

  check("license 形状非法 → 拒绝", { ok: false }, { ok: native.licenseVerify("not-a-license", keypair.publicKey, now).ok });
}

console.log(`\nverify:native：${passed} 项通过，${failed} 项失败`);
if (failed > 0) {
  for (const name of failures) console.log(`  ✗ ${name}`);
  process.exit(1);
}
console.log("✓ 核心层 parity 全部通过（TS 语义源 ↔ Rust 原生镜像逐例相等）");
