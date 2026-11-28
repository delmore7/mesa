#!/usr/bin/env node
/**
 * 管理通道契约（headless-studio.md 第三刀）：`modu admin iam …`。
 *
 * 为什么必须门禁：studio 的「用户与组织 / 权限」页删除后，改授权只剩这条通道。
 * 它必须**带校验、带备份、带审计、带超管兜底**，否则一次手误就能改掉数据可见范围。
 *
 *   node scripts/verify-admin.mjs
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const cli = path.join(root, "modu-server", "src", "cli.ts");

let passed = 0;
let failed = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 300)}`}`);
  }
}
const section = (title) => console.log(`\n=== ${title} ===`);

function run(args) {
  try {
    const out = execFileSync(process.execPath, [cli, "admin", ...args], { encoding: "utf8", stdio: "pipe" });
    return { code: 0, out };
  } catch (error) {
    return { code: error.status ?? 1, out: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}

const sandbox = mkdtempSync(path.join(tmpdir(), "modu-admin-"));
const project = path.join(sandbox, "proj");
mkdirSync(path.join(project, ".modu"), { recursive: true });

const base = {
  version: 1,
  users: [
    { id: "u1", username: "admin", nickname: "管理员", status: "active" },
    { id: "u2", username: "ops", nickname: "运维", status: "active" },
  ],
  roles: [
    { id: "r1", code: "super_admin", name: "超管" },
    { id: "r2", code: "ops", name: "运维" },
  ],
  userRoles: [
    { userId: "u1", roleId: "r1" },
    { userId: "u2", roleId: "r2" },
  ],
  orgs: [{ id: "o1", parentId: null, title: "总部", path: "/o1" }],
  rolePermissions: [
    { roleId: "r1", permission: "modu.studio.access" },
    { roleId: "r2", permission: "modu.param.write" },
  ],
};
writeFileSync(path.join(project, ".modu", "iam.json"), JSON.stringify(base, null, 2));

section("1. 校验");
check("合法 IAM 通过 validate", run(["iam", "validate", "--project", project]).code === 0);
check("get --json 输出完整文件", (() => {
  const out = run(["iam", "get", "--project", project, "--json"]);
  try {
    return JSON.parse(out.out).users.length === 2;
  } catch {
    return false;
  }
})());

section("2. 拒绝非法输入（不写入）");
const reject = (label, mutate) => {
  const candidate = JSON.parse(JSON.stringify(base));
  mutate(candidate);
  const file = path.join(sandbox, `${label}.json`);
  writeFileSync(file, JSON.stringify(candidate));
  const result = run(["iam", "set", "--project", project, "--file", file]);
  check(`拒绝：${label}`, result.code !== 0, result.out.slice(-160));
};
reject("带 passwordHash", (candidate) => { candidate.users[0].passwordHash = "x"; });
reject("没有 super_admin", (candidate) => { candidate.userRoles = []; });
reject("userRoles 指向不存在用户", (candidate) => { candidate.userRoles.push({ userId: "ghost", roleId: "r1" }); });
reject("rolePermissions 指向不存在角色", (candidate) => { candidate.rolePermissions.push({ roleId: "ghost", permission: "x" }); });
reject("组织 parentId 悬空", (candidate) => { candidate.orgs.push({ id: "o2", parentId: "ghost", title: "子" }); });
check("拒绝后文件未被改写", JSON.parse(readFileSync(path.join(project, ".modu", "iam.json"), "utf8")).userRoles.length === 2);

section("3. 写入：dry-run 零副作用 / 正式写带备份与审计");
const next = JSON.parse(JSON.stringify(base));
next.users.push({ id: "u3", username: "viewer", nickname: "只读", status: "active" });
const nextFile = path.join(sandbox, "next.json");
writeFileSync(nextFile, JSON.stringify(next));

const before = readFileSync(path.join(project, ".modu", "iam.json"), "utf8");
const dry = run(["iam", "set", "--project", project, "--file", nextFile, "--dry-run"]);
check("dry-run 成功且打印变更摘要", dry.code === 0 && dry.out.includes("users 2→3"), dry.out);
check("dry-run 不写文件", readFileSync(path.join(project, ".modu", "iam.json"), "utf8") === before);
check("dry-run 不产生备份", !existsSync(path.join(project, ".modu", ".backup")));

const applied = run(["iam", "set", "--project", project, "--file", nextFile]);
check("正式写入成功", applied.code === 0, applied.out.slice(-160));
check("文件已更新", JSON.parse(readFileSync(path.join(project, ".modu", "iam.json"), "utf8")).users.length === 3);
check("写了备份", existsSync(path.join(project, ".modu", ".backup")) &&
  readdirSync(path.join(project, ".modu", ".backup")).some((name) => name.startsWith("iam-") && name.endsWith(".json")));
const auditFile = path.join(project, ".modu", "audit", "admin.jsonl");
check("写了审计（含 actor 与摘要）", existsSync(auditFile) && (() => {
  const line = JSON.parse(readFileSync(auditFile, "utf8").trim().split("\n").at(-1));
  return line.action === "iam.set" && typeof line.actor === "string" && line.summary.includes("users");
})());

rmSync(sandbox, { recursive: true, force: true });

console.log(`\n${failed === 0 ? "✓" : "✗"} 管理通道契约：${passed} 通过 / ${failed} 失败${failed ? `：${failures.join("；")}` : ""}`);
process.exit(failed === 0 ? 0 : 1);
