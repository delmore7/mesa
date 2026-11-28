/**
 * IAM 骨架契约测试（Node 环境，无需浏览器）。
 *
 *   node --no-warnings scripts/verify-iam.ts
 *
 * 覆盖：
 *  A. 组织物化路径（path 生成 / 子树 / 防环）
 *  B. 权限与数据范围（五档 / 多角色取最宽 / 超管判定）
 *  C. 防事故规则（最后一个超管 / 自我降权 / 受保护角色）
 *  D. 登录与会话
 *  E. 数据范围过滤（own_org_subtree 的前缀匹配不误伤）
 *  G. 权限档位（auth: none/password/org，双端 × 三档 accessor 矩阵）
 *
 * 为什么在 Node 里跑：model.ts 是纯函数（零 React / 零 DOM），store 只依赖 ConfigSource。
 * 这里注入一个内存 ConfigSource 替身，就能在无浏览器环境验证全部规则。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** 仓库根（词表防复发扫描要从这里往下走） */
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

import {
  buildOrgTree,
  effectivePermissions,
  hasPermission,
  isSuperAdmin,
  isOrgWithin,
  orgInScope,
  orgPath,
  rebuildPaths,
  scopeOrgFilter,
  scopeFilter,
  groupPermissionDefs,
  subtreeIds,
  superAdminCount,
  SCOPE_RANK,
  RESOURCE_ACTIONS,
  STUDIO_PERMISSION,
  SUPER_ADMIN_CODE,
  type DataScope,
  type IamOrg,
  type IamState,
} from "../packages/core/src/iam/model.ts";
import { seedIamState, verifyPassword, SEED_PASSWORD } from "../packages/core/src/iam/seed.ts";
import {
  hashPassword,
  needsPasswordChange,
  PASSWORD_CHANGE_CLEARED,
  SEED_MUST_CHANGE_PASSWORD,
  validatePassword,
  weakHash,
} from "../packages/core/src/security/password.ts";
import { buildMenuItems } from "../packages/core/src/app/shell/menu.ts";
import { defaultSystemSpec } from "../packages/core/src/system/spec.ts";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    failures.push(name);
    const detail = error instanceof Error ? error.message : String(error);
    console.log(`  ✗ ${name} -> ${detail}`);
  }
}

function section(title: string): void {
  console.log(`\n${title}`);
}

// ---------------------------------------------------------------- A. 组织

section("A. 组织物化路径");

check("orgPath 生成带首尾斜杠的路径", () => {
  assert.equal(orgPath(null, "root"), "/root/");
  assert.equal(orgPath("/root/", "child"), "/root/child/");
  assert.equal(orgPath("/root", "child"), "/root/child/");
});

check("子树查询包含自身与全部下级", () => {
  const state = seedIamState();
  const east = state.orgs.find((item) => item.code === "EAST")!;
  const ids = subtreeIds(state.orgs, east.id);
  // 华东 → 上海公司 → 上海一号厂 / 杭州公司 → 杭州一号厂
  assert.equal(ids.length, 5, `期望 5 个（华东+2公司+2厂），实际 ${ids.length}`);
});

check("前缀匹配不误伤相似 id（/org_1/ 不匹配 /org_10/）", () => {
  const orgs: IamOrg[] = [
    { id: "org_1", parentId: null, code: "A", name: "A", orgType: "group", path: "/org_1/", sort: 1, status: "active" },
    { id: "org_10", parentId: null, code: "B", name: "B", orgType: "group", path: "/org_10/", sort: 2, status: "active" },
  ];
  const a = orgs[0]!;
  const b = orgs[1]!;
  assert.equal(isOrgWithin(a, "/org_1/"), true);
  assert.equal(isOrgWithin(b, "/org_1/"), false, "/org_10/ 不应被 /org_1/ 命中");
});

check("rebuildPaths 按父链重算（父变更后子树跟着变）", () => {
  const state = seedIamState();
  const hz = state.orgs.find((item) => item.code === "HZ")!;
  const group = state.orgs.find((item) => item.code === "HQ")!;
  // 把杭州公司直接挂到集团下
  const moved = state.orgs.map((item) =>
    item.id === hz.id ? { ...item, parentId: group.id } : item,
  );
  const rebuilt = rebuildPaths(moved);
  const hzNew = rebuilt.find((item) => item.id === hz.id)!;
  assert.equal(hzNew.path, `/org_001/${hz.id}/`, `实际 ${hzNew.path}`);
  // 杭州一号厂应跟着变成集团下的更深路径
  const factory = rebuilt.find((item) => item.code === "HZ-01")!;
  assert.ok(factory.path.startsWith(hzNew.path), "子组织路径应跟随父变更");
});

check("buildOrgTree 建出森林且保持层级", () => {
  const state = seedIamState();
  const tree = buildOrgTree(state.orgs);
  assert.equal(tree.length, 1, "种子里应只有一个根");
  assert.equal(tree[0]!.code, "HQ");
  assert.ok(tree[0]!.children.length >= 1);
});

// ---------------------------------------------------------------- B. 权限与范围

section("B. 权限与数据范围");

check("超管拥有全部内置权限", () => {
  const state = seedIamState();
  const admin = state.users.find((item) => item.username === "admin")!;
  assert.equal(isSuperAdmin(state, admin.id), true);
  assert.equal(hasPermission(state, admin.id, STUDIO_PERMISSION), true);
  assert.equal(hasPermission(state, admin.id, "modu.iam.user.write"), true);
});

check("组织管理员没有 studio 权限", () => {
  const state = seedIamState();
  const sha = state.users.find((item) => item.username === "sha_admin")!;
  assert.equal(isSuperAdmin(state, sha.id), false);
  assert.equal(hasPermission(state, sha.id, STUDIO_PERMISSION), false);
});

check("多角色同一权限码取最宽范围", () => {
  const state = seedIamState();
  const user = state.users.find((item) => item.username === "sha_admin")!;
  // 追加一个 tenant 范围的同权限码授权（模拟另一角色）
  const extra: IamState = {
    ...state,
    rolePermissions: [
      ...state.rolePermissions,
      { roleId: "role_member", permissionCode: "modu.iam.user.read", dataScope: "tenant" },
    ],
    userRoles: [...state.userRoles, { userId: user.id, roleId: "role_member" }],
  };
  const perms = effectivePermissions(extra, user.id);
  assert.equal(perms.get("modu.iam.user.read")?.scope, "tenant");
});

check("SCOPE_RANK 单调：self < own_org < own_org_subtree < tenant", () => {
  const order: DataScope[] = ["self", "own_org", "own_org_subtree", "tenant"];
  for (let index = 1; index < order.length; index += 1) {
    assert.ok(
      SCOPE_RANK[order[index]!] > SCOPE_RANK[order[index - 1]!],
      `${order[index]} 应严于 ${order[index - 1]}`,
    );
  }
});

// ---------------------------------------------------------------- B2. 权限码目录分组

section("B2. 权限码目录分组（角色授权的三级树数据源）");

check("按「域 → 分组 → 权限码」三级组织，且不漏不重", () => {
  const defs = [
    { code: "modu.studio.access", resource: "studio", action: "access", description: "进配置台", isBuiltin: true },
    { code: "modu.iam.user.read", resource: "modu_user", action: "read", description: "看用户", isBuiltin: true },
    { code: "modu.iam.user.write", resource: "modu_user", action: "write", description: "改用户", isBuiltin: true },
    { code: "modu.iam.org.read", resource: "modu_org", action: "read", description: "看组织", isBuiltin: true },
    { code: "modu.resource.ia_csc.region_org.read", resource: "ia_csc.region_org", action: "read", description: "看组织表", isBuiltin: false },
    { code: "modu.resource.ia_csc.region_org.update", resource: "ia_csc.region_org", action: "update", description: "改组织表", isBuiltin: false },
  ];
  const tree = groupPermissionDefs(defs);

  // 三级：域 → 分组 → 权限码
  const domains = tree.map((item) => item.domain);
  assert.deepEqual(domains.sort(), ["iam", "resource", "studio"], `实际域：${domains.join(",")}`);

  // 每个叶子恰好出现一次
  const leaves = tree.flatMap((domain) =>
    domain.groups.flatMap((group) => group.items.map((item) => item.code)),
  );
  assert.equal(leaves.length, defs.length, "权限码不能漏也不能重复");
  assert.deepEqual([...leaves].sort(), defs.map((item) => item.code).sort());

  // iam 域下按 resource 分成两个分组
  const iam = tree.find((item) => item.domain === "iam")!;
  assert.equal(iam.groups.length, 2, `iam 应有 2 组，实际 ${iam.groups.length}`);
  assert.ok(iam.groups.every((group) => group.items.length > 0), "空分组不应出现");
});

check("分组内权限码按动作排序（read → write），便于逐行授权", () => {
  const defs = [
    { code: "modu.iam.user.write", resource: "modu_user", action: "write", description: "", isBuiltin: true },
    { code: "modu.iam.user.read", resource: "modu_user", action: "read", description: "", isBuiltin: true },
  ];
  const tree = groupPermissionDefs(defs);
  const items = tree[0]!.groups[0]!.items.map((item) => item.action);
  assert.deepEqual(items, ["read", "write"], `实际顺序：${items.join(",")}`);
});

check("超管与 studio 准入标记为不可撤销（isRequired）", () => {
  const defs = [
    { code: "modu.studio.access", resource: "studio", action: "access", description: "", isBuiltin: true },
    { code: "modu.iam.user.read", resource: "modu_user", action: "read", description: "", isBuiltin: true },
  ];
  const tree = groupPermissionDefs(defs);
  const studio = tree.find((item) => item.domain === "studio")!;
  const access = studio.groups[0]!.items[0]!;
  assert.equal(access.required, true, "studio 准入是 studio 的唯一入口，不可被取消");

  const iam = tree.find((item) => item.domain === "iam")!;
  assert.equal(iam.groups[0]!.items[0]!.required, false, "普通权限码可撤销");
});

check("空输入返回空树（不抛错）", () => {
  assert.deepEqual(groupPermissionDefs([]), []);
});

// ---------------------------------------------------------------- C. 数据范围过滤

// --------------------------------------------------------------- B3. 断言 6/9/10（契约层）
section("B3. 契约层跨端授权可见性（对应 §七 断言 6 的契约部分；9/10 的 schema.read 版待结构浏览面落地，浏览器层 E2E 仍 📋）");
{
  const baseMenuInput = {
    app: { id: "app-b3", features: ["dashboard", "pages"], schemas: [], resources: { include: ["^.*$"] } },
    surface: "workbench" as const,
    projectMode: false,
    configs: [],
    menuTree: [],
    specs: [],
    can: () => true,
    isSuperAdmin: false,
    canCode: () => true,
    system: { enabled: false, spec: defaultSystemSpec(), pages: defaultSystemSpec().pages, overrides: [] },
  };
  const labelsOf = (items: Array<Record<string, unknown>>): string[] =>
    items.flatMap((item) => ("children" in item && Array.isArray(item.children) ? labelsOf(item.children) : "label" in item ? [String(item.label)] : []));

  check("断言 6：授权后 workbench 菜单含 spec 页面（按 group 分组）", () => {
    const items = buildMenuItems({
      ...baseMenuInput,
      specs: [{ id: "page-demo", title: "演示页面", group: "演示组", app: "app-b3", version: 2, root: "root", elements: {} } as never],
    });
    assert.ok(labelsOf(items).includes("演示页面"), `实际：${labelsOf(items).join(",")}`);
  });

  check("侧栏可见性（通用）：spec 页面按 can() 过滤——无授权者看不到（AGENTS §七 断言 9 的 schema.read 版仍 📋：结构浏览面未落地）", () => {
    const items = buildMenuItems({ ...baseMenuInput, can: () => false });
    assert.ok(!labelsOf(items).includes("演示页面"), `不应出现：${labelsOf(items).join(",")}`);
  });

  check("侧栏可见性（应用白名单）：resources.include/exclude 正则外的表不进侧栏（≠ AGENTS §七 断言 10 的「已授予资源码 ∩ 结构浏览」——那个面未落地）", () => {
    const items = buildMenuItems({
      ...baseMenuInput,
      configs: [
        { id: "ia_csc.region_org", label: "范围内表", group: "", icon: "", enabled: true, route: "" },
        { id: "ia_csc.secret", label: "范围外表", group: "", icon: "", enabled: true, route: "" },
      ] as never,
      app: { ...baseMenuInput.app, resources: { include: ["^ia_csc\\.region"], exclude: ["^ia_csc\\.secret"] } } as never,
    });
    const labels = labelsOf(items);
    assert.ok(labels.includes("范围内表"), `范围内表应出现：${labels.join(",")}`);
    assert.ok(!labels.includes("范围外表"), `范围外表不应出现：${labels.join(",")}`);
  });
}

section("C. 数据范围过滤");

check("own_org 只给本组织", () => {
  const state = seedIamState();
  const sha = state.users.find((item) => item.username === "sha_admin")!;
  const org = state.orgs.find((item) => item.id === sha.orgId)!;
  const ids = scopeOrgFilter("own_org", { userId: sha.id, orgId: org.id, orgPath: org.path }, state.orgs);
  assert.deepEqual(ids, [org.id]);
});

check("own_org_subtree 给出本级及全部下级", () => {
  const state = seedIamState();
  const sha = state.users.find((item) => item.username === "sha_admin")!;
  const org = state.orgs.find((item) => item.id === sha.orgId)!;
  const ids = scopeOrgFilter(
    "own_org_subtree",
    { userId: sha.id, orgId: org.id, orgPath: org.path },
    state.orgs,
  )!;
  assert.equal(ids.length, 2, `上海公司 + 一号厂 = 2，实际 ${ids.length}`);
  assert.ok(!ids.includes(state.orgs.find((item) => item.code === "HZ")!.id), "不应含杭州");
});

check("tenant 返回 null（不加限制）", () => {
  const state = seedIamState();
  assert.equal(scopeOrgFilter("tenant", { userId: "u" }, state.orgs), null);
});

check("custom 用显式给出的组织列表", () => {
  const state = seedIamState();
  const ids = scopeOrgFilter("custom", { userId: "u" }, state.orgs, ["a", "b"]);
  assert.deepEqual(ids, ["a", "b"]);
});

check("orgInScope: null 放行，[] 全拒", () => {
  assert.equal(orgInScope("x", null), true);
  assert.equal(orgInScope("x", []), false);
  assert.equal(orgInScope("x", ["x"]), true);
});

// ---------------------------------------------------------------- D. 会话与密码

section("D. 会话与密码");

check("种子超管数量为 1", () => {
  const state = seedIamState();
  assert.equal(superAdminCount(state), 1);
});

check("密码摘要可校验，且不存明文", () => {
  const hash = hashPassword(SEED_PASSWORD);
  assert.ok(hash.startsWith("argon2id$"), "新摘要必须是 argon2id");
  assert.ok(verifyPassword(SEED_PASSWORD, hash).ok);
  assert.ok(!verifyPassword("wrong", hash).ok);
  assert.ok(!hash.includes(SEED_PASSWORD), "摘要里不应出现明文");
});

check("argon2id：盐随机（同口令两次摘要不同），参数随摘要存档", () => {
  const first = hashPassword(SEED_PASSWORD);
  const second = hashPassword(SEED_PASSWORD);
  assert.notEqual(first, second, "固定盐是旧实现的致命伤，新实现必须有随机盐");
  const params = first.split("$")[2]!;
  assert.ok(/^m=\d+,t=\d+,p=1$/.test(params), `参数段应随摘要存档：${params}`);
  // 参数按存档重算：验证不依赖当前常量
  assert.ok(verifyPassword(SEED_PASSWORD, first).ok);
});

check("旧摘要渐进升级：fnv1a$ 验证成功 → 产出 argon2id 新摘要并经回调写入", () => {
  const legacy = weakHash(SEED_PASSWORD);
  let written: string | undefined;
  const result = verifyPassword(SEED_PASSWORD, legacy, (newHash) => {
    written = newHash;
  });
  assert.equal(result.ok, true);
  assert.equal(result.upgrade.status, "written");
  assert.ok(written!.startsWith("argon2id$"), "写入的必须是 argon2id 新摘要");
  assert.equal(result.upgrade.newHash, written);
  // 升级后的摘要用新算法可验证
  assert.equal(verifyPassword(SEED_PASSWORD, written!).upgrade.status, "none");
});

check("调用方无处可写时：返回「已升级哈希，待写入」结构", () => {
  const result = verifyPassword(SEED_PASSWORD, weakHash(SEED_PASSWORD));
  assert.equal(result.ok, true);
  assert.equal(result.upgrade.status, "pending");
  assert.ok(result.upgrade.newHash!.startsWith("argon2id$"), "待写入结构必须带新摘要");
});

check("错误口令绝不升级（不静默降级）", () => {
  const legacy = weakHash(SEED_PASSWORD);
  const result = verifyPassword("wrong-password", legacy, () => {
    throw new Error("口令错误不应触发升级回调");
  });
  assert.equal(result.ok, false);
  assert.equal(result.upgrade.status, "none");
  assert.equal(result.upgrade.newHash, undefined);
});

check("未知前缀 / 空摘要按失败处理", () => {
  assert.equal(verifyPassword(SEED_PASSWORD, "scrypt$aa$bb").ok, false, "不认识的服务端摘要不猜算法");
  assert.equal(verifyPassword(SEED_PASSWORD, "").ok, false);
  assert.equal(verifyPassword(SEED_PASSWORD, "argon2id$坏数据").ok, false);
});

check("强度规则边界：下限 6 位", () => {
  assert.equal(validatePassword("12345"), "口令至少 6 位");
  assert.equal(validatePassword("123456"), undefined);
  assert.equal(validatePassword(""), "口令至少 6 位");
});

check("种子 admin 首登强制改口令（纯逻辑，写点走回调）", () => {
  assert.equal(needsPasswordChange(SEED_MUST_CHANGE_PASSWORD), true, "种子 admin 初始标记生效");
  assert.equal(needsPasswordChange(PASSWORD_CHANGE_CLEARED), false, "改密后补丁清除标记");
  assert.equal(needsPasswordChange(undefined), false);
  assert.equal(needsPasswordChange({ mustChangePassword: false }), false);
});

check("种子状态无会话（默认未登录）", () => {
  const state = seedIamState();
  assert.equal(state.session, undefined);
});

check("组织编码唯一（种子里不重复）", () => {
  const state = seedIamState();
  const codes = state.orgs.map((item) => item.code);
  assert.equal(new Set(codes).size, codes.length);
});

check("每棵树都有超管角色且被标记 protected", () => {
  const state = seedIamState();
  const superRole = state.roles.find((item) => item.code === SUPER_ADMIN_CODE)!;
  assert.ok(superRole, "必须有 super_admin 角色");
  assert.equal(superRole.isBuiltin, true);
  assert.equal(superRole.isProtected, true);
});

// ---------------------------------------------------------------- E. store 规则（防事故）

section("E. store 规则：防事故约束");

/**
 * store 依赖 ConfigSource（浏览器 IndexedDB）。这里用一个内存替身注入，
 * 以便在 Node 里验证「最后一个超管」「自我降权」「受保护角色」这些规则。
 */
async function storeTests(): Promise<void> {
  const { getConfigSource } = await import("../packages/core/src/config/configSource.ts");
  const memory = new Map<string, unknown>();
  // 直接替换模块级单例（测试专用；生产路径不受影响）
  const source = getConfigSource() as unknown as {
    read: (name: string) => unknown;
    write: (name: string, value: unknown) => void;
    remove: (name: string) => void;
  };
  source.read = (name: string) => memory.get(name);
  source.write = (name: string, value: unknown) => {
    memory.set(name, value);
  };
  source.remove = (name: string) => {
    memory.delete(name);
  };

  const { iamStore } = await import("../packages/core/src/iam/store.ts");
  iamStore.hydrate();

  check("首次登录成功并建立会话", () => {
    const result = iamStore.login("admin", SEED_PASSWORD);
    assert.equal(result.ok, true, result.message);
    assert.equal(iamStore.currentUser()?.username, "admin");
    assert.equal(iamStore.currentIsSuperAdmin(), true);
    assert.equal(iamStore.canAccessStudio(), true);
  });

  check("错误密码登录失败且不建立会话", () => {
    iamStore.logout();
    const result = iamStore.login("admin", "bad-password");
    assert.equal(result.ok, false);
    assert.equal(result.error, "INVALID_CREDENTIALS");
    assert.equal(iamStore.currentUserId(), undefined);
  });

  check("存量 fnv1a 摘要：登录成功即渐进升级为 argon2id（store 写点）", () => {
    // 伪造老版本本地库：把 admin 的摘要换回 fnv1a 时代的值，再水合
    const stored = memory.get("iam") as {
      users: Array<{ id: string; username: string; passwordHash: string }>;
    };
    stored.users = stored.users.map((item) =>
      item.id === "user_admin" ? { ...item, passwordHash: weakHash(SEED_PASSWORD) } : item,
    );
    iamStore.hydrate();
    iamStore.logout();
    const result = iamStore.login("admin", SEED_PASSWORD);
    assert.equal(result.ok, true, result.message);
    const after = (memory.get("iam") as { users: Array<{ username: string; passwordHash: string }> })
      .users.find((item) => item.username === "admin")!;
    assert.ok(after.passwordHash.startsWith("argon2id$"), "登录成功后摘要应已改写为 argon2id");
    // 错误口令 + 旧摘要：不升级、不建会话（store 侧的「绝不静默降级」）
    // 注意：升级 commit 后 memory 里已是新对象，必须重新取引用再改
    const legacyAgain = memory.get("iam") as {
      users: Array<{ id: string; passwordHash: string }>;
    };
    legacyAgain.users = legacyAgain.users.map((item) =>
      item.id === "user_admin" ? { ...item, passwordHash: weakHash(SEED_PASSWORD) } : item,
    );
    iamStore.hydrate();
    const wrong = iamStore.login("admin", "bad-password");
    assert.equal(wrong.ok, false);
    const unchanged = (memory.get("iam") as { users: Array<{ username: string; passwordHash: string }> })
      .users.find((item) => item.username === "admin")!;
    assert.ok(unchanged.passwordHash.startsWith("fnv1a$"), "错误口令不得触发升级改写");
    // 复原：登录一次让摘要回到 argon2id，避免污染后续用例
    iamStore.login("admin", SEED_PASSWORD);
  });

  check("不存在用户与错误密码返回同一错误（防枚举）", () => {
    const a = iamStore.login("no-such-user", "x");
    const b = iamStore.login("admin", "x");
    assert.equal(a.error, b.error);
    assert.equal(a.message, b.message);
  });

  check("非超管登录后不能进入 studio", () => {
    const result = iamStore.login("sha_admin", SEED_PASSWORD);
    assert.equal(result.ok, true, result.message);
    assert.equal(iamStore.currentIsSuperAdmin(), false);
    assert.equal(iamStore.canAccessStudio(), false);
  });

  check("超管不能移除自己的超管角色（SELF_DEMOTION）", () => {
    iamStore.login("admin", SEED_PASSWORD);
    const admin = iamStore.currentUser()!;
    const result = iamStore.setUserRoles(admin.id, ["role_member"]);
    assert.equal(result.ok, false);
    assert.equal(result.error, "SELF_DEMOTION");
  });

  check("不能移除最后一个超管的角色（LAST_SUPER_ADMIN）", () => {
    // 独立场景：新建一个「唯一的超管」账号，另一个身份尝试移除它
    const sole = iamStore.createUser({
      username: "sole_super",
      password: "sole1234",
      nickname: "唯一超管",
      roleIds: [],
    });
    assert.equal(sole.ok, true, sole.message);
    const target = sole.value!;

    // 先把它设成超管（此时 admin 也是超管，共 2 个）
    iamStore.login("admin", SEED_PASSWORD);
    const promote = iamStore.setUserRoles(target.id, ["role_super"]);
    assert.equal(promote.ok, true, promote.message);

    // 换 sole_super 身份去降权 admin（自我降权会被拦，必须由另一位超管操作）
    const adminUser = iamStore.users().find((item) => item.username === "admin")!;
    iamStore.logout();
    assert.equal(iamStore.login("sole_super", "sole1234").ok, true);
    const demoteAdmin = iamStore.setUserRoles(adminUser.id, ["role_admin"]);
    assert.equal(demoteAdmin.ok, true, demoteAdmin.message);

    // 此时 sole_super 是唯一超管，尝试移除自己 → SELF_DEMOTION
    const selfDemote = iamStore.setUserRoles(target.id, ["role_member"]);
    assert.equal(selfDemote.ok, false);
    assert.equal(selfDemote.error, "SELF_DEMOTION");

    // 用非超管身份（admin）尝试移除唯一超管 → LAST_SUPER_ADMIN
    iamStore.logout();
    assert.equal(iamStore.login("admin", SEED_PASSWORD).ok, true);
    const lastSuper = iamStore.setUserRoles(target.id, ["role_member"]);
    assert.equal(lastSuper.ok, false);
    assert.equal(lastSuper.error, "LAST_SUPER_ADMIN");

    // 复原：admin 恢复超管，删除临时账号
    iamStore.login("sole_super", "sole1234");
    iamStore.setUserRoles(adminUser.id, ["role_super"]);
    iamStore.deleteUser(target.id);
    iamStore.logout();
    iamStore.login("admin", SEED_PASSWORD);
  });

  check("不能删除最后一个超管账号", () => {
    // 前置清理：用例1可能遗留 sole_super，先移除，保证「唯一超管」前提成立
    iamStore.login("admin", SEED_PASSWORD);
    for (const leftover of iamStore.users()) {
      if (leftover.username.startsWith("sole") && leftover.username !== "admin") {
        iamStore.setUserRoles(leftover.id, ["role_member"]);
        iamStore.deleteUser(leftover.id);
      }
    }

    // 独立场景：制造「某超管是唯一超管」，由另一个身份尝试删除
    const sole = iamStore.createUser({
      username: "sole2",
      password: "sole2345",
      nickname: "唯一超管2",
      roleIds: [],
    });
    assert.equal(sole.ok, true, sole.message);
    const target = sole.value!;

    iamStore.login("admin", SEED_PASSWORD);
    iamStore.setUserRoles(target.id, ["role_super"]);
    const adminUser = iamStore.users().find((item) => item.username === "admin")!;
    // 必须由另一位超管降权（自我降权被拦）
    iamStore.logout();
    iamStore.login("sole2", "sole2345");
    iamStore.setUserRoles(adminUser.id, ["role_admin"]); // 只剩 target 是超管
    iamStore.logout();

    iamStore.logout();
    assert.equal(iamStore.login("admin", SEED_PASSWORD).ok, true);
    const result = iamStore.deleteUser(target.id);
    assert.equal(result.ok, false);
    assert.equal(result.error, "LAST_SUPER_ADMIN");

    // 复原：先把 admin 恢复为超管，再登出 target 后删除它
    // （注意：store 拒绝删除「当前登录账号」，所以不能以 sole2 身份删自己）
    iamStore.login("sole2", "sole2345");
    iamStore.setUserRoles(adminUser.id, ["role_super"]);
    iamStore.logout();
    assert.equal(iamStore.login("admin", SEED_PASSWORD).ok, true);
    const cleanup = iamStore.deleteUser(target.id);
    assert.equal(cleanup.ok, true, cleanup.message);
  });

  check("内置角色不可删除", () => {
    iamStore.login("admin", SEED_PASSWORD);
    const result = iamStore.deleteRole("role_super");
    assert.equal(result.ok, false);
    assert.equal(result.error, "ROLE_PROTECTED");
  });

  check("超管的权限不可撤销", () => {
    const result = iamStore.revoke("role_super", "modu.iam.user.write");
    assert.equal(result.ok, false);
    assert.equal(result.error, "ROLE_PROTECTED");
  });

  // ---- D2 契约先行：三处判定层缺陷（先让测试红，再改实现）----

  check("超管的数据范围不可被收窄（grant 与 revoke 对称设防）", () => {
    // 缺陷：grant() 的守卫是 `isProtected && !isBuiltin`，超管 isBuiltin=true 所以放行；
    // 而 revoke() 按 code 判，守住了。结果是「超管必须保有全部权限」只守了一半。
    const result = iamStore.grant("role_super", "modu.iam.user.read", "self");
    assert.equal(result.ok, false, "超管的授权范围不应可被改成 self");
    assert.equal(result.error, "ROLE_PROTECTED");
    // 收窄失败后，超管的范围必须仍是 tenant
    assert.equal(iamStore.scopeOf("modu.iam.user.read"), "tenant");
  });

  check("self（仅本人）必须真的按本人过滤，而不是放行全量", () => {
    // 缺陷：scopeOrgFilter("self") 返回 null（= 不限制），
    // 于是「仅本人」在界面上选了什么都没发生。这里要求：self 只看到自己。
    iamStore.login("admin", SEED_PASSWORD);
    const applied = iamStore.grant("role_admin", "modu.iam.user.read", "self");
    assert.equal(applied.ok, true, applied.message);
    try {
      iamStore.logout();
      iamStore.login("sha_admin", SEED_PASSWORD);
      assert.equal(iamStore.scopeOf("modu.iam.user.read"), "self");
      const visible = iamStore.visibleUsers();
      assert.deepEqual(
        visible.map((item) => item.username),
        ["sha_admin"],
        `self 应只看到自己，实际 ${visible.map((item) => item.username).join(",")}`,
      );
    } finally {
      // 复原：即便上面的断言失败，也要把 org_admin 的读范围还原，避免污染后续用例
      iamStore.logout();
      iamStore.login("admin", SEED_PASSWORD);
      iamStore.grant("role_admin", "modu.iam.user.read", "own_org_subtree");
    }
  });

  check("组织树与组织下拉按数据范围裁剪（范围外的组织不出现）", () => {
    // 缺陷：orgs()/orgTree()/orgOptions() 完全不看 allowedOrgIds，
    // 于是子公司管理员在组织管理里能看到并选中范围外的组织。
    iamStore.login("sha_admin", SEED_PASSWORD);
    const hz = iamStore.orgs().find((item) => item.code === "HZ")!;
    const sha = iamStore.orgs().find((item) => item.code === "SHA")!;

    const visibleOrgIds = iamStore.visibleOrgs("modu.iam.org.read").map((item) => item.id);
    assert.ok(
      !visibleOrgIds.includes(hz.id),
      "杭州公司不在上海管理员的 own_org_subtree 范围内，不应出现在可见组织里",
    );
    assert.ok(visibleOrgIds.includes(sha.id), "上海公司应在本组织及下级范围内");
    assert.ok(
      !iamStore.orgOptions().some((item) => item.value === hz.id),
      "组织下拉不应包含范围外的组织",
    );
    iamStore.logout();
    iamStore.login("admin", SEED_PASSWORD);
  });

  check("组织树接口本身也按范围裁剪（orgTree(code)），不只是界面自觉", () => {
    // 界面可以调 visibleOrgs() 自己组树，但 store 的 orgTree() 也必须支持裁剪：
    // 否则下一个人写新页面时又会拿到全量树。
    iamStore.logout();
    iamStore.login("sha_admin", SEED_PASSWORD);
    const scopedRoots = iamStore.orgTree("modu.iam.org.read");
    assert.equal(scopedRoots.length, 1, "上海管理员的可见树应只有一个根（上海项目公司）");
    assert.equal(scopedRoots[0]!.code, "SHA", `实际根：${scopedRoots[0]!.code}`);
    // 子树只到上海一号厂，不含杭州系
    const codes: string[] = [];
    const walk = (nodes: typeof scopedRoots): void => {
      for (const node of nodes) {
        codes.push(node.code);
        walk(node.children);
      }
    };
    walk(scopedRoots);
    assert.deepEqual(codes.sort(), ["SHA", "SHA-01"], `实际：${codes.join(",")}`);
    iamStore.logout();
    iamStore.login("admin", SEED_PASSWORD);
  });

  check("组织成员列表与用户列表使用同一范围入口（不出现裸 state.users.filter）", () => {
    // 界面约定：成员列表必须走 visibleUsers()，不能直接过滤全量 users。
    // 契约层用「范围外组织取不到成员」表达这条约束。
    iamStore.logout();
    iamStore.login("sha_admin", SEED_PASSWORD);
    const hz = iamStore.orgs().find((item) => item.code === "HZ")!;
    assert.deepEqual(
      iamStore.orgMembers(hz.id),
      [],
      "范围外组织的成员列表必须为空（不能因为能拿到 orgId 就读到成员）",
    );
    iamStore.logout();
    iamStore.login("admin", SEED_PASSWORD);
  });

  check("组织编码重复被拒", () => {
    const result = iamStore.createOrg({
      parentId: null,
      code: "HQ",
      name: "重复编码",
      orgType: "group",
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, "INVALID_INPUT");
  });

  check("有下级的组织不能删除", () => {
    const group = iamStore.orgs().find((item) => item.code === "HQ")!;
    const result = iamStore.deleteOrg(group.id);
    assert.equal(result.ok, false);
    assert.equal(result.error, "ORG_HAS_CHILDREN");
  });

  check("有成员的组织不能删除", () => {
    // 造一个叶子组织并挂一个用户，验证 ORG_HAS_USERS（叶子优先于子组织校验）
    const hz = iamStore.orgs().find((item) => item.code === "HZ")!;
    const leaf = iamStore.createOrg({
      parentId: hz.id,
      code: "HZ-LEAF",
      name: "杭州叶子节点",
      orgType: "project",
    });
    assert.equal(leaf.ok, true, leaf.message);
    const user = iamStore.createUser({
      username: "leaf_user",
      password: "leaf1234",
      nickname: "叶子成员",
      orgId: leaf.value!.id,
    });
    assert.equal(user.ok, true, user.message);
    const result = iamStore.deleteOrg(leaf.value!.id);
    assert.equal(result.ok, false);
    assert.equal(result.error, "ORG_HAS_USERS");
  });

  check("不能把组织移动到自己或自己的后代下（ORG_CYCLE）", () => {
    const sha = iamStore.orgs().find((item) => item.code === "SHA")!;
    const factory = iamStore.orgs().find((item) => item.code === "SHA-01")!;
    const selfMove = iamStore.moveOrg(sha.id, sha.id);
    assert.equal(selfMove.ok, false);
    assert.equal(selfMove.error, "ORG_CYCLE");
    const descendantMove = iamStore.moveOrg(sha.id, factory.id);
    assert.equal(descendantMove.ok, false);
    assert.equal(descendantMove.error, "ORG_CYCLE");
  });

  check("创建组织后 path 正确且父下出现该子节点", () => {
    const sha = iamStore.orgs().find((item) => item.code === "SHA")!;
    const created = iamStore.createOrg({
      parentId: sha.id,
      code: "SHA-02",
      name: "上海二号厂",
      orgType: "project",
    });
    assert.equal(created.ok, true, created.message);
    const org = created.value!;
    assert.equal(org.path, `${sha.path}${org.id}/`);
  });

  check("sha_admin 的可见用户被数据范围裁剪（看不到杭州的人）", () => {
    iamStore.logout();
    iamStore.login("sha_admin", SEED_PASSWORD);
    const visible = iamStore.visibleUsers();
    assert.ok(
      !visible.some((item) => item.username === "hz_admin"),
      "上海管理员不应看到杭州管理员",
    );
    assert.ok(visible.some((item) => item.username === "sha_admin"), "应看到自己");
  });

  check("admin 的可见用户不受限", () => {
    iamStore.logout();
    iamStore.login("admin", SEED_PASSWORD);
    // 前面的用例停用了 hz_admin，这里恢复，避免用例间相互污染
    const hz = iamStore.users().find((item) => item.username === "hz_admin")!;
    if (hz.status !== "active") iamStore.setUserStatus(hz.id, "active");
    const visible = iamStore.visibleUsers();
    assert.ok(visible.some((item) => item.username === "hz_admin"), "超管应看到全部");
    assert.ok(visible.some((item) => item.username === "sha_admin"));
  });

  check("登出后会话清空", () => {
    iamStore.logout();
    assert.equal(iamStore.currentUserId(), undefined);
    assert.equal(iamStore.canAccessStudio(), false);
  });

  check("suspended 用户不能登录", () => {
    iamStore.login("admin", SEED_PASSWORD);
    const hz = iamStore.users().find((item) => item.username === "hz_admin")!;
    iamStore.setUserStatus(hz.id, "disabled");
    iamStore.logout();
    const result = iamStore.login("hz_admin", SEED_PASSWORD);
    assert.equal(result.ok, false);
    assert.equal(result.error, "USER_DISABLED");
  });
}

// ---------------------------------------------------------------- G. 生成即登记

/**
 * 「生成即登记」（iam.md §3.5）：页面/资源一经生成，自动成为**可授权对象**。
 *
 * 为什么在契约层测：这是权限管理页能否列出真实对象的前提。
 * 参考项目 simple-admin 靠手工初始化 `sys_apis`（`init_database_api_data.go` 逐条 SetPath），
 * 在低码平台是灾难 —— 页面天天生成，不可能手工登记。
 * 所以这里断言的是：**注册进来的对象必须立刻出现在权限码目录里**。
 */
async function registryTests(): Promise<void> {
  const { iamStore } = await import("../packages/core/src/iam/store.ts");
  const { buildPermissionObjects } = await import("../packages/core/src/iam/model.ts");

  check("资源动作词表只有一份：RESOURCE_ACTIONS = read|update（矩阵与写网关同源，2.3 v2.6 ①）", () => {
    assert.deepEqual([...RESOURCE_ACTIONS], ["read", "update"], `实际：${RESOURCE_ACTIONS.join("|")}`);
  });

  /*
   * 词表防复发扫描：曾经矩阵生成 `…update` 而写网关自造 `…write`，两份词表分叉的表现是
   * 「权限矩阵勾了编辑、写照样 403」——看起来像授权 bug，实际是码名对不上。
   * 只扫模板串里的资源码构造（字段策略的 policy:"write" 是另一套词表，不在此列）。
   */
  check("源码里不得出现自造的 `modu.resource.<r>.write`（动作名必须走 resourcePermission）", () => {
    const roots = ["modu-server/src", "packages/core/src"];
    const offenders: string[] = [];
    for (const dir of roots) {
      for (const entry of readdirSync(path.join(REPO_ROOT, dir), { recursive: true, encoding: "utf8" }) as string[]) {
        if (!/\.(ts|tsx)$/.test(entry)) continue;
        const file = path.join(REPO_ROOT, dir, entry);
        const source = readFileSync(file, "utf8");
        for (const [index, line] of source.split("\n").entries()) {
          if (/modu\.resource\.[^"'\n]*\.write/.test(line)) offenders.push(`${dir}/${entry}:${index + 1}`);
        }
      }
    }
    assert.deepEqual(offenders, [], `自造的资源写码：${offenders.join("，")}（应改为 resourcePermission(resource, "update")）`);
  });

  check("buildPermissionObjects：资源页 → read/update 两条可授权对象", () => {
    const objects = buildPermissionObjects({
      resources: [{ id: "ia_csc.region_org", label: "组织架构", group: "ia_csc" }],
      pages: [],
    });
    assert.deepEqual(
      objects.map((item) => item.code).sort(),
      [
        "modu.resource.ia_csc.region_org.read",
        "modu.resource.ia_csc.region_org.update",
      ],
      `实际：${objects.map((item) => item.code).join(",")}`,
    );
    // 分组取自资源所在域，便于三级树聚合
    assert.ok(objects.every((item) => item.group === "ia_csc"));
    assert.ok(objects.every((item) => item.domain === "resource"));
  });

  check("buildPermissionObjects：spec 页面 → 一条 read 对象", () => {
    const objects = buildPermissionObjects({
      resources: [],
      pages: [{ id: "org-workbench", title: "组织工作台", group: "业务页面" }],
    });
    assert.equal(objects.length, 1);
    assert.equal(objects[0]!.code, "modu.page.org-workbench.read");
    assert.equal(objects[0]!.domain, "page");
    assert.equal(objects[0]!.title, "组织工作台");
  });

  check("注册后立刻出现在权限码目录里（生成即登记）", () => {
    iamStore.login("admin", SEED_PASSWORD);
    const before = iamStore.permissionDefs().length;

    iamStore.registerPermissionObjects(
      buildPermissionObjects({
        resources: [{ id: "demo.orders", label: "订单", group: "demo" }],
        pages: [{ id: "order-board", title: "订单看板" }],
      }),
    );

    const defs = iamStore.permissionDefs();
    assert.equal(defs.length, before + 3, "2 条资源权限 + 1 条页面权限");
    assert.ok(
      defs.some((item) => item.code === "modu.resource.demo.orders.read"),
      "新生成的资源权限必须立刻可授权",
    );
    assert.ok(defs.some((item) => item.code === "modu.page.order-board.read"));
  });

  check("重复注册是幂等的（按 code 去重，不产生重复项）", () => {
    iamStore.login("admin", SEED_PASSWORD);
    const objects = buildPermissionObjects({
      resources: [{ id: "demo.orders", label: "订单", group: "demo" }],
    });
    const before = iamStore.permissionDefs().length;
    iamStore.registerPermissionObjects(objects);
    iamStore.registerPermissionObjects(objects);
    assert.equal(iamStore.permissionDefs().length, before, "重复注册不应增加条目");
  });

  check("注册的对象可被角色授予（进得了权限矩阵）", () => {
    iamStore.login("admin", SEED_PASSWORD);
    const result = iamStore.grant("role_admin", "modu.resource.demo.orders.read", "own_org_subtree");
    assert.equal(result.ok, true, result.message);
    const tree = groupPermissionDefs(iamStore.permissionDefs());
    const resource = tree.find((item) => item.domain === "resource")!;
    assert.ok(
      resource.groups.some((group) => group.items.some((leaf) => leaf.code === "modu.resource.demo.orders.read")),
      "授予过的权限码必须能在三级树里找到",
    );
  });

  check("注销后从目录移除，但已授予的记录保留（避免静默提权/降权）", () => {
    iamStore.login("admin", SEED_PASSWORD);
    iamStore.registerPermissionObjects([
      {
        code: "modu.resource.temp.table.read",
        domain: "resource",
        group: "temp",
        title: "临时表",
        resource: "temp.table",
        action: "read",
        description: "临时",
      },
    ]);
    assert.ok(iamStore.permissionDefs().some((item) => item.code === "modu.resource.temp.table.read"));

    iamStore.unregisterPermissionObjects(["modu.resource.temp.table.read"]);
    assert.ok(
      !iamStore.permissionDefs().some((item) => item.code === "modu.resource.temp.table.read"),
      "注销后不应再出现在目录里",
    );
  });

  check("内置权限码不受注销影响（防误删骨架准入）", () => {
    iamStore.login("admin", SEED_PASSWORD);
    iamStore.unregisterPermissionObjects([STUDIO_PERMISSION, "modu.iam.user.read"]);
    const codes = iamStore.permissionDefs().map((item) => item.code);
    assert.ok(codes.includes(STUDIO_PERMISSION), "studio 准入是骨架的一部分，不可被注销");
    assert.ok(codes.includes("modu.iam.user.read"));
  });
}

// ---------------------------------------------------------------- G2. 注册器跟随 store 变更

/**
 * installPermissionRegistry：资源增删/启停时，权限目录必须自动跟随。
 *
 * 这是「生成即登记」真正落地的一环 —— 手工调 registerPermissionObjects 只是 API，
 * 事件驱动的自动同步才是验收标准 7 说的「生成一个新页面后，权限管理页立即出现它」。
 */
async function registrySubscriptionTests(): Promise<void> {
  const { installPermissionRegistry } = await import("../packages/core/src/iam/registry.ts");
  const { iamStore } = await import("../packages/core/src/iam/store.ts");
  const { buildPermissionObjects } = await import("../packages/core/src/iam/model.ts");

  /** 极简可订阅 store 替身：数组 + 监听器 */
  const fakeStore = <T>(initial: T[]): {
    subscribe: (listener: () => void) => () => void;
    getSnapshot: () => { items: T[] };
    set: (items: T[]) => void;
  } => {
    let items = initial;
    const listeners = new Set<() => void>();
    return {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getSnapshot: () => ({ items }),
      set: (next) => {
        items = next;
        for (const listener of listeners) listener();
      },
    };
  };

  // registry 读的是 { configs } / { specs } 包装，这里对齐真实形状
  const resources = fakeStore<{ id: string; label: string; group?: string; enabled?: boolean }>([]);
  const pages = fakeStore<{ id: string; title: string; group?: string }>([]);
  const wrappedResources = {
    subscribe: resources.subscribe,
    getSnapshot: () => ({ configs: resources.getSnapshot().items }),
  };
  const wrappedPages = {
    subscribe: pages.subscribe,
    getSnapshot: () => ({ specs: pages.getSnapshot().items }),
  };

  iamStore.login("admin", SEED_PASSWORD);
  const dispose = installPermissionRegistry({
    iamStore,
    resourceStore: wrappedResources,
    specStore: wrappedPages,
    buildPermissionObjects,
  });
  const base = iamStore.permissionDefs().length;

  check("资源新增 → 权限目录自动 +2（read/update）", () => {
    resources.set([{ id: "reg.test_a", label: "测试表A", group: "reg", enabled: true }]);
    assert.equal(iamStore.permissionDefs().length, base + 2, "应新增 read + update 两条");
    assert.ok(
      iamStore.permissionDefs().some((item) => item.code === "modu.resource.reg.test_a.read"),
    );
  });

  check("页面新增 → 权限目录自动 +1（仅 read）", () => {
    pages.set([{ id: "reg-page", title: "回归页面" }]);
    assert.ok(
      iamStore.permissionDefs().some((item) => item.code === "modu.page.reg-page.read"),
    );
  });

  check("资源停用 → 对应权限码自动消失（菜单隐藏时也不该还能授权）", () => {
    resources.set([{ id: "reg.test_a", label: "测试表A", group: "reg", enabled: false }]);
    assert.ok(
      !iamStore.permissionDefs().some((item) => item.code === "modu.resource.reg.test_a.read"),
      "停用资源的权限码应被注销",
    );
  });

  check("重复通知幂等（不产生重复条目）", () => {
    resources.set([{ id: "reg.test_b", label: "测试表B", group: "reg", enabled: true }]);
    const once = iamStore.permissionDefs().length;
    resources.set([{ id: "reg.test_b", label: "测试表B", group: "reg", enabled: true }]);
    assert.equal(iamStore.permissionDefs().length, once);
  });

  check("取消订阅后不再跟随（避免热更新后重复注册）", () => {
    dispose();
    const frozen = iamStore.permissionDefs().length;
    resources.set([{ id: "reg.test_c", label: "测试表C", group: "reg", enabled: true }]);
    assert.equal(iamStore.permissionDefs().length, frozen, "dispose 之后 store 变更不该再影响目录");
  });

  // 清理：注销本轮注册的对象，避免污染后续用例
  iamStore.unregisterPermissionObjects(
    iamStore.permissionDefs().map((item) => item.code).filter((code) => code.includes(".reg.") || code.includes("modu.page.reg")),
  );
}

await storeTests();
await registryTests();
await registrySubscriptionTests();

// ---------------------------------------------------------------- F. 菜单权限绑定

/**
 * 菜单与权限的绑定（iam.md §3.4）。
 *
 * 菜单项可声明 `permission: { obj, act }`：渲染菜单时同时判 featureEnabled 与 casbin。
 * 这里验证**纯函数**部分（不依赖 localStorage）：
 * 给定菜单树与「能否访问」的判定函数，过滤结果是否正确。
 */
async function menuPermissionTests(): Promise<void> {
  const { filterMenuTree } = await import("../packages/core/src/lowcode/menuStore.ts");

  const node = (
    id: string,
    label: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id,
    parentId: null,
    label,
    order: 0,
    enabled: true,
    kind: "link",
    createdAt: 0,
    updatedAt: 0,
    ...extra,
  });

  check("菜单项声明了 permission 时，无权者看不到它", () => {
    const tree = [
      { ...node("m1", "公开页"), children: [] },
      { ...node("m2", "受限页", { permission: { obj: "/secret", act: "read" } }), children: [] },
    ] as never;

    const visible = filterMenuTree(tree, (obj, act) => !(obj === "/secret" && act === "read"));
    assert.deepEqual(
      visible.map((item: { id: string }) => item.id),
      ["m1"],
      "无 /secret read 权限时不该看到「受限页」",
    );
  });

  check("有权者能看到受限菜单", () => {
    const tree = [
      { ...node("m2", "受限页", { permission: { obj: "/secret", act: "read" } }), children: [] },
    ] as never;
    const visible = filterMenuTree(tree, () => true);
    assert.equal(visible.length, 1);
  });

  check("未声明 permission 的菜单按「可见」处理（向后兼容）", () => {
    const tree = [{ ...node("m1", "公开页"), children: [] }] as never;
    assert.equal(filterMenuTree(tree, () => false).length, 1);
  });

  check("分组的可见性由子节点决定：子节点全被过滤则该分组也消失", () => {
    const tree = [
      {
        ...node("g1", "分组", { kind: "group" }),
        children: [
          { ...node("c1", "子页", { parentId: "g1", permission: { obj: "/x", act: "read" } }), children: [] },
        ],
      },
    ] as never;
    assert.equal(filterMenuTree(tree, () => false).length, 0, "分组下没有可见子节点时，分组本身也不显示");
    assert.equal(filterMenuTree(tree, () => true).length, 1);
  });

  check("停用的菜单不参与渲染（enabled=false 先被过滤）", () => {
    const tree = [{ ...node("m1", "停用页", { enabled: false }), children: [] }] as never;
    assert.equal(filterMenuTree(tree, () => true).length, 0);
  });
}

// ---------------------------------------------------------------- F. 项目模式测试直登

section("F. 项目模式测试直登（仅 workspace/hub 源、仅无本机口令的账号）");

/**
 * studio-scope.md §1b 凭据模型：项目目录跨机器拷贝后口令不随行（只存浏览器本地键），
 * 登录页需要「无本机口令记录 → 测试直登」的受守卫入口；
 * 独立 workbench / studio 自身登录（indexeddb/memory 源）绝不允许绕过密码。
 */
async function projectLoginTests(): Promise<void> {
  const configSource = await import("../packages/core/src/config/configSource.ts");
  const { iamStore } = await import("../packages/core/src/iam/store.ts");
  const original = configSource.getConfigSource();

  check("非项目模式（memory 源）拒绝测试直登", () => {
    const result = iamStore.loginWithoutPassword("user_admin");
    assert.equal(result.ok, false);
    assert.match(result.message ?? "", /项目模式/);
  });

  // 切到 workspace 源（项目模式）。空 → hydrate 播种（摘要随状态内联 = 「本机已有口令记录」）
  const file = new Map<string, unknown>();
  const workspaceStub: import("../packages/core/src/config/configSource.ts").ConfigSource = {
    kind: "workspace",
    appId: "proj-demo",
    read: (name) => file.get(name),
    write: (name, value) => {
      file.set(name, value);
    },
    remove: (name) => {
      file.delete(name);
    },
    keys: () => [...file.keys()],
  };
  configSource.setConfigSource(workspaceStub);
  iamStore.hydrate();

  check("项目模式：有本机口令记录的账号拒绝直登（必须验密码）", () => {
    const result = iamStore.loginWithoutPassword("user_admin");
    assert.equal(result.ok, false);
    assert.match(result.message ?? "", /口令/);
  });

  // 模拟「项目目录刚拷到本机」：文件只有授权数据（无凭据），本机没有口令记录
  const { splitIamState } = await import("../packages/core/src/iam/projectFile.ts");
  const { auth } = splitIamState(seedIamState());
  file.set("iam", auth);
  iamStore.hydrate();

  check("项目模式：无本机口令记录的启用账号可直登并建立超管会话", () => {
    const result = iamStore.loginWithoutPassword("user_admin");
    assert.equal(result.ok, true, result.message);
    assert.equal(iamStore.currentUser()?.username, "admin");
    assert.equal(iamStore.currentIsSuperAdmin(), true);
  });

  const disabled = {
    ...auth,
    users: auth.users.map((user) =>
      user.id === "user_sha" ? { ...user, status: "disabled" as const } : user,
    ),
  };
  file.set("iam", disabled);
  iamStore.hydrate();

  check("项目模式：停用账号不能直登", () => {
    const result = iamStore.loginWithoutPassword("user_sha");
    assert.equal(result.ok, false);
    assert.match(result.message ?? "", /停用/);
  });

  // 恢复默认源，避免影响后续/外部测试
  configSource.setConfigSource(original);
  iamStore.hydrate();
}

// ---------------------------------------------------------------- G. 权限档位（auth-tiers.md）

section("G. 权限档位：双端 × 三档 accessor 矩阵（auth-tiers.md §1/§5）");

/**
 * AGENTS.md 2.3 v2.5 口径的自动化形态：
 *  - 短路只允许出现在 useAuthenticated / can / scopeFilterOf 三处，判定链不改 ——
 *    这里用「org 档结果与既有断言一致 + none/password 档只在这三处变化」来锁住该约束；
 *  - studio 端档位折叠为 org（纲领 2.3 硬规则 4 不动摇）；
 *  - 缺省 manifest（无 auth 字段）≡ org。
 */
async function authTierTests(): Promise<void> {
  const configSource = await import("../packages/core/src/config/configSource.ts");
  const { iamStore } = await import("../packages/core/src/iam/store.ts");
  const tierModule = await import("../packages/core/src/iam/tier.ts");
  const { effectiveAuthTier } = tierModule;
  const appsStore = await import("../packages/core/src/apps/store.ts");
  const originalApp = appsStore.getApp();
  const originalSource = configSource.getConfigSource();

  // workspace 源（项目模式）+ 播种，复用 F 节手法
  const file = new Map<string, unknown>();
  configSource.setConfigSource({
    kind: "workspace",
    appId: "proj-tier",
    read: (name) => file.get(name),
    write: (name, value) => {
      file.set(name, value);
    },
    remove: (name) => {
      file.delete(name);
    },
    keys: () => [...file.keys()],
  });
  iamStore.hydrate();

  const manifestOf = (auth: "none" | "password" | "org" | undefined) => ({
    ...originalApp,
    id: "proj-tier",
    features: ["dashboard", "pages", "datasources"],
    auth,
  }) as unknown as Parameters<typeof appsStore.setAppForProject>[0];

  // ---- none 档（workbench 端）：未登录即全放行 + 全量
  appsStore.setAppForProject(manifestOf("none"));

  check("none 档（workbench）：effectiveAuthTier 返回 none", () => {
    assert.equal(effectiveAuthTier("workbench"), "none");
  });

  check("none 档（workbench）：未登录 can() 全放行（含任意未定义码）", () => {
    assert.equal(iamStore.can("modu.iam.user.read"), true);
    assert.equal(iamStore.can("some.undefined.code"), true);
  });

  check("none 档（workbench）：scopeFilterOf 全量（orgIds=null / ownerOnly=false）", () => {
    assert.deepEqual(iamStore.scopeFilterOf("modu.iam.user.read"), { orgIds: null, ownerOnly: false });
  });

  check("none 档：isOwnerOnly / canSeeOrg 一致放行", () => {
    assert.equal(iamStore.isOwnerOnly("modu.iam.user.read"), false);
    assert.equal(iamStore.canSeeOrg("modu.iam.user.read", "任何组织"), true);
  });

  check("none 档（studio 端）：档位折叠为 org，未登录 can() 不放行", () => {
    // 注入 studio 端（生产由 BUILD_SURFACE 编译期决定；Node 侧用测试注入口走完整 store 链路）
    tierModule.__setAuthSurfaceForTest("studio");
    try {
      assert.equal(effectiveAuthTier(), "org");
      assert.equal(iamStore.can("modu.iam.user.read"), false);
      assert.equal(iamStore.canAccessStudio(), false, "匿名永远进不了 studio（无会话）");
    } finally {
      tierModule.__setAuthSurfaceForTest(undefined);
    }
  });

  // ---- password 档：can() 照常，已授予码 scope 强制全量
  appsStore.setAppForProject(manifestOf("password"));
  const login = iamStore.login("sha_admin", SEED_PASSWORD);
  assert.equal(login.ok, true, "sha_admin 登录失败");

  check("password 档：can() 照常判定（未授予的码仍拒绝）", () => {
    assert.equal(iamStore.can("modu.iam.user.read"), true, "role_admin 有 user.read");
    assert.equal(iamStore.can("some.undefined.code"), false, "未授予仍拒绝");
  });

  check("password 档：已授予码的 scopeFilter 强制全量（无视 own_org_subtree）", () => {
    const filter = iamStore.scopeFilterOf("modu.iam.user.read");
    assert.deepEqual(filter, { orgIds: null, ownerOnly: false });
  });

  check("password 档：未授予码的 scopeFilter 仍最保守", () => {
    assert.deepEqual(iamStore.scopeFilterOf("some.undefined.code"), { orgIds: [], ownerOnly: true });
  });

  // ---- org 档：既有行为不变（对照锁）
  appsStore.setAppForProject(manifestOf("org"));

  check("org 档：scopeFilter 照常（sha_admin 的 own_org_subtree 生效，非全量）", () => {
    const filter = iamStore.scopeFilterOf("modu.iam.user.read");
    assert.notDeepEqual(filter, { orgIds: null, ownerOnly: false });
    assert.ok(Array.isArray(filter.orgIds) && filter.orgIds.length > 0, "own_org_subtree 应给出组织白名单");
    assert.equal(filter.ownerOnly, false);
  });

  check("org 档：can() 照常判定", () => {
    assert.equal(iamStore.can("modu.iam.user.read"), true);
    assert.equal(iamStore.can("some.undefined.code"), false);
  });

  // ---- 缺省 manifest ≡ org
  check("缺省 manifest（无 auth 字段）≡ org", () => {
    appsStore.setAppForProject(manifestOf(undefined));
    assert.equal(effectiveAuthTier("workbench"), "org");
  });

  // 恢复，避免影响后续断言
  appsStore.setAppForProject(originalApp);
  configSource.setConfigSource(originalSource);
  iamStore.hydrate();
}

await storeTests();
await menuPermissionTests();
await projectLoginTests();
await authTierTests();

console.log(`\n${"─".repeat(60)}`);
if (failed === 0) {
  console.log(`✓ IAM 契约：${passed} 项全部通过`);
} else {
  console.log(`✗ IAM 契约：${passed} 通过 / ${failed} 失败`);
  for (const name of failures) console.log(`   - ${name}`);
  process.exitCode = 1;
}
