#!/usr/bin/env node
/**
 * 账号收敛（骨架账号 → IAM）的契约测试（N 卡 A1）。
 *
 *   node --no-warnings scripts/verify-iam-migrate.ts
 *
 * 为什么值得单独一道门禁：迁移的失败模式全是**看起来成功**——
 *   ① 同名不同 id 的两个人被合成一个（用户自己都不知道自己"消失"了）；
 *   ② 角色名被旧骨架覆盖回去（IAM 是授权事实源，覆盖回去等于把审核过的改名冲掉）；
 *   ③ 迁移跑完没有 super_admin（之后没人能改授权，页面全 403）；
 *   ④ 把旧口令摘要带进 `iam.json`（项目文件进 git，弱哈希等于可离线爆破）；
 *   ⑤ 第二次跑出不同的字节（用户 id 每次重新生成，审计与绑定全断）。
 * 这五条没有一条会报错。所以断言里既有正例，也有「必须留下冲突记录」的负例。
 */
import assert from "node:assert/strict";

const root = new URL("..", import.meta.url).pathname;
const { planAccountMigration, skeletonFromSpecSeed, formatConflicts } = await import(
  `${root}packages/core/src/system/iamMigrate.ts`
);
const { defaultSystemSpec } = await import(`${root}packages/core/src/system/spec.ts`);

let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, condition: boolean, detail?: unknown): void {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)}`}`);
  }
}

function emptyIam(overrides: Record<string, unknown> = {}) {
  return {
    version: 1 as const,
    users: [],
    roles: [],
    userRoles: [],
    orgs: [],
    rolePermissions: [],
    ...overrides,
  };
}

console.log("账号收敛（A1）");

// ---- 1. 新项目：从 spec.seed 引导 ----
{
  const spec = defaultSystemSpec();
  const input = skeletonFromSpecSeed(spec);
  const plan = planAccountMigration(input);

  check("spec.seed 能被转成迁移输入", input.users.length === 1 && input.roles.length === 2, {
    users: input.users.length,
    roles: input.roles.length,
  });
  check("新项目迁移可写（ok）", plan.ok, formatConflicts(plan.conflicts));
  check("角色按 seed 建出来（2 个 seed 角色 + 1 个 super_admin）", plan.candidate.roles.length === 3);
  check("账号按 seed 建出来", plan.candidate.users.length === 1);
  check("admin 被授予 super_admin", plan.candidate.userRoles.some((link) => {
    const role = plan.candidate.roles.find((item) => String(item.id) === String(link.roleId));
    return role?.code === "super_admin";
  }));
  check("super_admin 计数为 1", plan.stats.superAdmins === 1);
  check(
    "dataScope 不迁移且留下说明",
    plan.conflicts.some((item) => item.kind === "DATA_SCOPE_DROPPED"),
  );
  check(
    "候选里不含任何 passwordHash",
    !JSON.stringify(plan.candidate).includes("passwordHash"),
  );
}

// ---- 2. 幂等 ----
{
  const input = skeletonFromSpecSeed(defaultSystemSpec());
  const first = planAccountMigration(input);
  const second = planAccountMigration({ ...input, iam: first.candidate });
  check(
    "同一份输入跑两次字节一致（角色 id 由 code 派生、用户 id 保留）",
    JSON.stringify(first.candidate) === JSON.stringify(second.candidate),
    {
      first: first.candidate.users.length,
      second: second.candidate.users.length,
    },
  );
  check("第二次不再新增账号", second.stats.usersAdded === 0);
  check("第二次不再新增绑定", second.stats.linksAdded === 0);
}

// ---- 3. 同名不同 id：合并而不是新建 ----
{
  const plan = planAccountMigration({
    users: [{ id: "usr_old", username: "admin", nickname: "旧名", roleCodes: ["sys_admin"] }],
    roles: [{ id: "rol_admin", code: "sys_admin", name: "系统管理员", isProtected: true }],
    iam: emptyIam({
      users: [{ id: "usr_iam", username: "admin", nickname: "新名", status: "active", createdAt: 1, updatedAt: 1 }],
      roles: [{ id: "role_super", code: "super_admin", name: "超级管理员", isBuiltin: true, isProtected: true, sort: 0 }],
      userRoles: [{ userId: "usr_iam", roleId: "role_super" }],
    }),
  });
  check("同名不新建第二个账号", plan.candidate.users.length === 1);
  check("保留 IAM 的用户 id", plan.candidate.users[0]!.id === "usr_iam");
  check("留下 USER_MERGED 记录", plan.conflicts.some((item) => item.kind === "USER_MERGED"));
  check("不重复授予已有的 super_admin", plan.stats.superAdmins === 1, plan.stats.superAdmins);
  check("旧 id 不进入候选", !JSON.stringify(plan.candidate.users).includes("usr_old"));
}

// ---- 4. 角色名冲突：保留 IAM 的名称 ----
{
  const plan = planAccountMigration({
    users: [],
    roles: [{ code: "sys_admin", name: "旧名字", isProtected: true }],
    iam: emptyIam({
      users: [{ id: "usr_a", username: "a", status: "active" }],
      roles: [{ id: "role_admin", code: "sys_admin", name: "新名字", isBuiltin: true, isProtected: true, sort: 1 }],
      userRoles: [{ userId: "usr_a", roleId: "role_admin" }],
    }),
  });
  check("角色名不被旧骨架覆盖", plan.candidate.roles.find((role) => String(role.code) === "sys_admin")!.name === "新名字");
  check("留下 ROLE_DIVERGED 记录", plan.conflicts.some((item) => item.kind === "ROLE_DIVERGED"));
}

// ---- 5. 悬空角色引用 ----
{
  const plan = planAccountMigration({
    users: [{ username: "bob", nickname: "鲍勃", roleCodes: ["ghost_role"] }],
    roles: [{ code: "sys_admin", name: "系统管理员", isProtected: true }],
  });
  check("悬空角色不写入绑定", plan.candidate.userRoles.every((link) => String(link.roleId) !== "ghost_role"));
  check("留下 DANGLING_ROLE 记录", plan.conflicts.some((item) => item.kind === "DANGLING_ROLE"));
  check("仍然可写（悬空是警告不是阻断）", plan.ok);
}

// ---- 6. 没有任何可用账号：阻断 ----
{
  const plan = planAccountMigration({
    users: [{ username: "disabled_one", nickname: "停用的", status: "disabled", roleCodes: ["sys_admin"] }],
    roles: [{ code: "sys_admin", name: "系统管理员", isProtected: true }],
  });
  check("没有可用账号时 ok=false", plan.ok === false);
  check("留下 NO_SUPER_ADMIN 阻断记录", plan.conflicts.some((item) => item.kind === "NO_SUPER_ADMIN" && item.severity === "blocking"));
}

// ---- 7. 已有超管角色但无人持有：推断一个 ----
{
  const plan = planAccountMigration({
    users: [
      { username: "ops", nickname: "运维", roleCodes: ["sys_operator"] },
      { username: "boss", nickname: "负责人", status: "active" },
    ],
    roles: [{ code: "sys_operator", name: "业务操作员" }],
    iam: emptyIam({
      roles: [{ id: "role_super", code: "super_admin", name: "超级管理员", isBuiltin: true, isProtected: true, sort: 0 }],
    }),
  });
  check("推断出一个 super_admin", plan.stats.superAdmins === 1);
  check("留下 SUPER_ADMIN_INFERRED 记录（要人工确认）", plan.conflicts.some((item) => item.kind === "SUPER_ADMIN_INFERRED"));
}

// ---- 8. 口令与凭据纪律 ----
{
  const plan = planAccountMigration({
    users: [{ id: "usr_x", username: "x", nickname: "X", roleCodes: ["sys_admin"], status: "active" }],
    roles: [{ code: "sys_admin", name: "系统管理员", isProtected: true }],
  });
  const serialized = JSON.stringify(plan.candidate);
  check("候选不含 passwordHash", !serialized.includes("passwordHash"));
  check("候选不含 session", !serialized.includes('"session"'));
  check("留下 PASSWORD_DROPPED 提示", plan.conflicts.some((item) => item.kind === "PASSWORD_DROPPED"));
}

// ---- 9. 用户 id 冲突：换 id 并记录 ----
{
  const plan = planAccountMigration({
    users: [{ id: "usr_dup", username: "someone", nickname: "某人" }],
    roles: [{ code: "sys_admin", name: "系统管理员", isProtected: true }],
    iam: emptyIam({
      users: [
        { id: "usr_dup", username: "other", nickname: "另一个人", status: "active" },
        { id: "usr_keeper", username: "admin", nickname: "管理员", status: "active" },
      ],
      roles: [{ id: "role_super", code: "super_admin", name: "超级管理员", isBuiltin: true, isProtected: true, sort: 0 }],
      userRoles: [{ userId: "usr_keeper", roleId: "role_super" }],
    }),
  });
  check("id 被占用时不覆盖别人", plan.candidate.users.filter((user) => String(user.id) === "usr_dup").length === 1);
  check("新用户换 id", plan.candidate.users.some((user) => String(user.username) === "someone" && String(user.id) !== "usr_dup"));
  check("留下 USER_ID_CONFLICT 记录", plan.conflicts.some((item) => item.kind === "USER_ID_CONFLICT"));
}

console.log("");
if (failed === 0) {
  console.log(`✓ 账号收敛：${passed} 项全部通过`);
} else {
  console.log(`✗ 账号收敛：${passed} 通过 / ${failed} 失败`);
  for (const name of failures) console.log(`   - ${name}`);
  process.exitCode = 1;
}
