#!/usr/bin/env node
/**
 * `modu check`（交付态项目自检）契约。
 *
 *   node scripts/verify-check.mjs
 *
 * 断言：
 *   1. 合法项目（manifest + 模型 + 合法规则/命令/调度）→ 退出码 0；
 *   2. functions.json 提供的 UDF 可直接被规则调用；arity/body 错误 → 非零；
 *   3. 未知函数（既无 functions.json 也无内联）→ 非零，且指出规则与错误；
 *   4. 非法信封（对象里没有对应数组）→ 非零；
 *   4b. 目录布局（`.modu/rules/<module>.json`）：多文件合并后走同一套校验；
 *       跨文件重复 id（LOGIC_ID_DUP）、与单文件并存 → 非零（拆分不得绕过唯一性/不得静默合并）；
 *   5. 调度引用不存在的命令 → 非零；
 *   6. 调度触发方式与 runtime 同口径：cron + IANA 时区合法、cron 非法/时区非法/两者都缺 → 非零，
 *      同时给 cron 与 everyMinutes → 合法但提示「运行期以 cron 为准」。
 *   7. 模型乐观锁键（v2.11 ⑤）：optimisticLock: true 被认识（退出码 0）；
 *      非布尔值（"yes"）与「锁下自行声明 version 列」→ 非零且指名道姓。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

function run(projectDir, ...extraArgs) {
  try {
    const out = execFileSync(process.execPath, [cli, "check", "--project", projectDir, ...extraArgs], { encoding: "utf8", stdio: "pipe", env: { ...process.env, MODU_ENTITLEMENT_TIER: "pro" } });
    return { code: 0, out };
  } catch (error) {
    return { code: error.status ?? 1, out: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}

const sandbox = mkdtempSync(path.join(tmpdir(), "modu-check-"));
const project = path.join(sandbox, "proj");
mkdirSync(path.join(project, ".modu"), { recursive: true });
const write = (file, value) => writeFileSync(path.join(project, ".modu", file), JSON.stringify(value, null, 2));

write("project.json", { version: 1, id: "verify-check", title: "自检样本", features: [] });
write("models.json", [{ version: 1, id: "verdict", table: "verdict", title: "裁决", columns: [{ name: "level", type: "string" }] }]);
const rule = {
  id: "check.rule",
  kind: "judge",
  inputs: ["row"],
  rules: [
    { when: "row.flag == true", then: { level: "true" } },
    { when: "row.flag == false", then: { level: "false" } },
  ],
  default: { level: "UNKNOWN" },
  needs: ["asset"],
};
const command = {
  id: "check.compute",
  idempotentBy: ["id"],
  slots: { decide: [{ rule: "check.rule", with: { row: "$input.row" }, into: "derived.verdict" }] },
  persist: [{ kind: "insert", resource: "modu_app.verdict", values: { level: "$derived.verdict.level" } }],
};
write("rules.json", { version: 1, rules: [rule] });
write("commands.json", { version: 1, commands: [command] });
write("schedules.json", [{ id: "check.daily", everyMinutes: 60, command: "check.compute", input: {}, actor: "scheduler" }]);

const okRun = run(project);
check("合法项目 → 退出码 0", okRun.code === 0, okRun.out.slice(-400));
check("输出包含逻辑段", okRun.out.includes("逻辑（"), okRun.out.slice(-300));

// G7：org 档数据范围 × 模型无 org_id 列 → check 拒绝；补列后恢复
write("iam.json", {
  version: 1,
  orgs: [],
  roles: [{ id: "r-lead", code: "lead", name: "主管" }],
  users: [{ id: "u-lead", username: "lead", status: "active" }],
  userRoles: [{ userId: "u-lead", roleId: "r-lead" }],
  rolePermissions: [{ roleId: "r-lead", permissionCode: "modu.resource.verdict.read", dataScope: "own_org_subtree" }],
});
const orgNoColumn = run(project);
check("G7 own_org_subtree × 模型无 org_id 列 → 非零并指认表", orgNoColumn.code !== 0 && orgNoColumn.out.includes("org_id 列") && orgNoColumn.out.includes("verdict"), orgNoColumn.out.slice(-400));
write("models.json", [{ version: 1, id: "verdict", table: "verdict", title: "裁决", columns: [{ name: "level", type: "string" }, { name: "org_id", type: "text" }] }]);
const orgWithColumn = run(project);
check("G7 补 org_id 列后恢复退出码 0", orgWithColumn.code === 0 && orgWithColumn.out.includes("数据范围"), orgWithColumn.out.slice(-400));
// 收走 iam.json：后续 fixture 不带 org 档授权，不受本段影响
rmSync(path.join(project, ".modu", "iam.json"));

/*
 * UDF：functions.json 与生产同一位置（.modu/logic/functions.json）。
 * 引擎在定义期注册并逐个体检 body——不再要求把函数内联进规则。
 */
const functionsDir = path.join(project, ".modu", "logic");
mkdirSync(functionsDir, { recursive: true });
const writeFunctions = (value) => writeFileSync(path.join(functionsDir, "functions.json"), JSON.stringify(value, null, 2));

writeFunctions({ version: 1, functions: [{ name: "is_fresh", params: ["x"], body: "x == true" }] });
write("rules.json", {
  version: 1,
  rules: [{ ...rule, rules: [{ when: "is_fresh(row.fresh)", then: { level: "true" } }] }],
});
const udfRun = run(project);
check("functions.json 提供 UDF → 校验通过", udfRun.code === 0, udfRun.out.slice(-400));
check("输出统计包含 functions 数量", udfRun.out.includes("functions 1"), udfRun.out.slice(-300));

writeFunctions({
  version: 1,
  functions: [
    { name: "is_fresh", params: ["x"], body: "x == true" },
    { name: "bad_arity", params: ["x"], body: "is_fresh()" },
  ],
});
const arityRun = run(project);
check("UDF body 内 arity 错 → 非零", arityRun.code !== 0 && /argument|arity/i.test(arityRun.out), arityRun.out.slice(-500));

writeFunctions({ version: 1, functions: [{ name: "is_fresh", params: ["x"], body: "x +" }] });
const bodyRun = run(project);
check("UDF body 语法错 → 非零且指出函数", bodyRun.code !== 0 && bodyRun.out.includes("is_fresh"), bodyRun.out.slice(-500));

// ---- 2b. 保留名（改造计划 P1.5）：占内置/关键字/聚合名的函数 → 非零，不静默 ----
writeFunctions({ version: 1, functions: [{ name: "upper", params: ["s"], body: "42" }] });
const shadowRun = run(project);
check(
  "函数名占用内置 upper → 非零退出 + FUNC_NAME_RESERVED（遮蔽不生效，不静默）",
  shadowRun.code !== 0 && shadowRun.out.includes("FUNC_NAME_RESERVED") && shadowRun.out.includes("upper"),
  shadowRun.out.slice(-500),
);
writeFunctions({ version: 1, functions: [{ name: "biz_tag", params: ["s"], body: "upper(\"ab\") == \"AB\"" }] });
write("rules.json", {
  version: 1,
  rules: [{ ...rule, rules: [{ when: "biz_tag(row.name) == true", then: { level: "true" } }] }],
});
const validNameRun = run(project);
check("正常自定义名（体内调用内置 upper）→ 退出码 0", validNameRun.code === 0, validNameRun.out.slice(-500));

// 清掉函数集：后面的用例验证「没有函数定义时，未知函数仍被拒」
rmSync(functionsDir, { recursive: true, force: true });

write("rules.json", { version: 1, rules: [{ ...rule, id: "check.bad", rules: [{ when: "is_fresh(row)", then: { level: "true" } }] }] });
const badExpr = run(project);
check("未知函数 → 非零退出", badExpr.code !== 0, badExpr.code);
check("报错指出规则与未知函数", badExpr.out.includes("check.bad") || badExpr.out.includes("is_fresh"), badExpr.out.slice(-500));

writeFileSync(path.join(project, ".modu", "rules.json"), JSON.stringify({ version: 1, notRules: [] }));
const badEnvelope = run(project);
check("非法信封 → 非零且提示形态", badEnvelope.code !== 0 && badEnvelope.out.includes("rules"), badEnvelope.out.slice(-400));

// ---- 4b. 目录布局（.modu/rules/<module>.json）：与单文件语义等价，坏状态显式拒收 ----
// 拆分的安全前提是「id 是身份、文件只是布局」：多文件按文件名字典序合并后过同一套校验，
// 所以下面锁三件事——合并生效、跨文件重复 id 被抓、两种形态并存不静默合并。
const rulesDir = path.join(project, ".modu", "rules");
const secondRule = { ...rule, id: "check.rule2" };
rmSync(path.join(project, ".modu", "rules.json"), { force: true });
mkdirSync(rulesDir, { recursive: true });
writeFileSync(path.join(rulesDir, "a.json"), JSON.stringify([rule], null, 2));
writeFileSync(path.join(rulesDir, "b.json"), JSON.stringify([secondRule], null, 2));
const dirRun = run(project);
check(
  "rules/ 目录 → 多文件合并后同一套校验（退出码 0，条数 2）",
  dirRun.code === 0 && dirRun.out.includes("rules 2"),
  dirRun.out.slice(-400),
);

writeFileSync(path.join(rulesDir, "b.json"), JSON.stringify([rule], null, 2));
const crossDupRun = run(project);
check(
  "跨模块文件 id 重复 → 非零且点名 LOGIC_ID_DUP（拆分不会绕过唯一性）",
  crossDupRun.code !== 0 && crossDupRun.out.includes("LOGIC_ID_DUP"),
  crossDupRun.out.slice(-400),
);

writeFileSync(path.join(rulesDir, "b.json"), JSON.stringify([secondRule], null, 2));
write("rules.json", { version: 1, rules: [rule] });
const bothLayoutsRun = run(project);
check(
  "rules.json 与 rules/ 并存 → 非零且指认「同时存在」（拒绝静默合并）",
  bothLayoutsRun.code !== 0 && bothLayoutsRun.out.includes("同时存在"),
  bothLayoutsRun.out.slice(-400),
);

rmSync(rulesDir, { recursive: true, force: true });
write("rules.json", { version: 1, rules: [rule] });

write("schedules.json", [{ id: "check.daily", everyMinutes: 60, command: "no.such", input: {} }]);
const badSchedule = run(project);
check("调度引用不存在命令 → 非零", badSchedule.code !== 0 && badSchedule.out.includes("no.such"), badSchedule.out.slice(-400));

// ---- 5. 调度触发方式：cron + IANA 时区（P0 ②）必须与 runtime 同口径 ----
write("schedules.json", [
  { id: "check.cron", cron: "30 19 * * *", timeZone: "Asia/Shanghai", command: "check.compute", input: {}, actor: "scheduler" },
]);
const cronOk = run(project);
check("cron + IANA 时区调度 → 退出码 0（交付态自检接受运行期能跑的配置）", cronOk.code === 0, cronOk.out.slice(-400));

write("schedules.json", [{ id: "check.cron", cron: "0 9 * * 1-5", command: "check.compute", input: {} }]);
const cronNoTz = run(project);
check("cron 不带时区 → 合法（缺省用进程本地时区）", cronNoTz.code === 0, cronNoTz.out.slice(-400));

write("schedules.json", [{ id: "check.cron", cron: "30 19 * *", command: "check.compute", input: {} }]);
const badCron = run(project);
check("非法 cron（4 段）→ 非零且指名 cron", badCron.code !== 0 && badCron.out.includes("cron"), badCron.out.slice(-400));

write("schedules.json", [
  { id: "check.cron", cron: "30 19 * * *", timeZone: "Mars/Olympus", command: "check.compute", input: {} },
]);
const badTimeZone = run(project);
check("非法 timeZone → 非零且指名 timeZone", badTimeZone.code !== 0 && badTimeZone.out.includes("timeZone"), badTimeZone.out.slice(-400));

write("schedules.json", [{ id: "check.none", command: "check.compute", input: {} }]);
const noTrigger = run(project);
check(
  "既无 everyMinutes 也无 cron → 非零且提示二选一",
  noTrigger.code !== 0 && noTrigger.out.includes("everyMinutes") && noTrigger.out.includes("cron"),
  noTrigger.out.slice(-400),
);

write("schedules.json", [{ id: "check.both", everyMinutes: 60, cron: "30 19 * * *", command: "check.compute", input: {} }]);
const bothTriggers = run(project);
check(
  "cron 与 everyMinutes 同给 → 合法但提示以 cron 为准（不判红）",
  bothTriggers.code === 0 && bothTriggers.out.includes("以 cron 为准"),
  bothTriggers.out.slice(-400),
);

// ---- 6. system.json 差异声明：陈旧全量拷贝 warning + --fix 收敛（改造计划 P1 · 决策 D5）----

const { defaultSystemSpec } = await import(path.join(root, "packages", "core", "src", "system", "spec.ts"));
const readSystem = () => JSON.parse(readFileSync(path.join(project, ".modu", "system.json"), "utf8"));

// 6.1 旧版 scaffold 的全量拷贝（整个 defaultSystemSpec 落进项目）→ 逐条目 warning，但不判红
write("system.json", defaultSystemSpec());
const staleRun = run(project);
check(
  "system.json 全量拷贝 → warning 点名「陈旧全量拷贝」，退出码不判红",
  staleRun.code === 0 && staleRun.out.includes("system.json") && staleRun.out.includes("陈旧全量拷贝"),
  staleRun.out.slice(-600),
);

// 6.2 --fix：全等条目剥离，收敛为极简差异；收敛后不再报、--fix 提示无需收敛
const fixRun = run(project, "--fix");
check(
  "--fix 输出收敛动作与剥离条数",
  // 条数不硬编码（base 随平台演进会变：加页/加内置字典/加种子都会改），只钉「报了动作 + 报了条数」
  fixRun.code === 0 && fixRun.out.includes("已收敛为纯差异") && /剥离 \d+ 条/.test(fixRun.out),
  fixRun.out.slice(-600),
);
check("--fix 后 system.json 收敛为 {\"version\":1}", JSON.stringify(readSystem()) === '{"version":1}', readSystem());
const cleanRun = run(project, "--fix");
check(
  "收敛后再检 → 无陈旧拷贝 warning，--fix 提示无需收敛",
  !cleanRun.out.includes("陈旧全量拷贝") && cleanRun.out.includes("无需收敛"),
  cleanRun.out.slice(-600),
);

// 6.3 定制条目绝不能被 --fix 动：只有与 base 逐字段全等的条目被剥离
const base = defaultSystemSpec();
write("system.json", {
  ...base,
  title: "我的系统",
  pages: [
    ...base.pages.slice(1), // roles/menus/dicts 三页 = 与 base 全等 → 应被剥离
    { id: "users", title: "账号", path: "/system/users", icon: "MyIcon", sort: 10, permission: "modu.system.user.read" },
  ],
  dictionaries: [
    ...base.dictionaries.slice(1), // 三个内置字典 = 全等 → 应被剥离
    { code: "biz_status", name: "业务状态", items: [{ value: "open", label: "进行中" }] },
  ],
  seed: {
    roles: [base.seed.roles[1]], // sys_operator = 全等 → 应被剥离
    users: [{ username: "alice", nickname: "爱丽丝", roleCodes: ["sys_operator"] }], // 用户定制 → 保留
  },
  noteFromUser: "用户手写的扩展键，--fix 不许动",
});
run(project, "--fix");
const fixed = readSystem();
check(
  "--fix 只剥离全等条目：定制 title / 页 icon / 自定义字典 / 自定义账号 / 未知键原样保留",
  fixed.title === "我的系统" &&
    fixed.pages.length === 1 && fixed.pages[0].id === "users" && fixed.pages[0].icon === "MyIcon" &&
    fixed.dictionaries.length === 1 && fixed.dictionaries[0].code === "biz_status" &&
    fixed.seed.roles === undefined &&
    fixed.seed.users.length === 1 && fixed.seed.users[0].username === "alice" &&
    fixed.noteFromUser === "用户手写的扩展键，--fix 不许动",
  fixed,
);
const fixedRecheck = run(project);
check("--fix 后的纯差异文件 → system.json 零错误零警告", fixedRecheck.code === 0 && !fixedRecheck.out.includes("陈旧全量拷贝"), fixedRecheck.out.slice(-600));

// 6.4 极简差异骨架（新 scaffold 的产物）→ 零错误零警告，--fix 不动文件
write("system.json", { version: 1 });
run(project, "--fix");
check("极简差异骨架 → --fix 不改写文件", JSON.stringify(readSystem()) === '{"version":1}', readSystem());

// ---- 7. 模型乐观锁键（AGENTS.md v2.11 ⑤）：交付态自检认这个键，且不猜测式宽容 ----
write("models.json", [
  { version: 1, id: "verdict", table: "verdict", title: "裁决", columns: [{ name: "level", type: "string" }] },
  {
    version: 1,
    id: "contract",
    table: "contracts",
    title: "合同",
    columns: [{ name: "title", type: "string" }],
    optimisticLock: true,
  },
]);
const lockOk = run(project);
check("模型声明 optimisticLock: true → modu check 退出码 0（新键被认识，不是未知键）", lockOk.code === 0, lockOk.out.slice(-500));

write("models.json", [
  {
    version: 1,
    id: "contract",
    table: "contracts",
    title: "合同",
    columns: [{ name: "title", type: "string" }],
    optimisticLock: "yes",
  },
]);
const lockBad = run(project);
check(
  "optimisticLock: \"yes\" → 非零退出并点名 optimisticLock（不静默当成没开：并发保护不能被写错后还在）",
  lockBad.code !== 0 && lockBad.out.includes("optimisticLock"),
  lockBad.out.slice(-500),
);

write("models.json", [
  {
    version: 1,
    id: "contract",
    table: "contracts",
    title: "合同",
    columns: [{ name: "title", type: "string" }, { name: "version", type: "integer" }],
    optimisticLock: true,
  },
]);
const lockDup = run(project);
check(
  "声明乐观锁又自行写 version 列 → 非零且点名 version（引擎管理列，防撞名）",
  lockDup.code !== 0 && lockDup.out.includes("version"),
  lockDup.out.slice(-500),
);

// 未声明乐观锁时 version 只是普通列名：老模型不许被新功能反噬
write("models.json", [
  {
    version: 1,
    id: "contract",
    table: "contracts",
    title: "合同",
    columns: [{ name: "title", type: "string" }, { name: "version", type: "integer" }],
  },
]);
const plainVersion = run(project);
check("未声明乐观锁的模型仍可自带 version 列 → 退出码 0（零回归）", plainVersion.code === 0, plainVersion.out.slice(-500));

/*
 * 示例项目：命令 / 菜单 / 插件权限码 ↔ iam 授权交叉一致（任务卡 O ② 闭环 + L179 插件权限声明）。
 *
 * DSL 测试的权限判定是 harness 桩（`setup.permission`），真实 casbin 由 verify:scope C 段
 * 与 verify:runtime 守——两者各测一半，中间有一道缝：命令/菜单/插件声明了权限码、iam 却没授予任何角色。
 * 那种项目 DSL 桩跑绿、真跑 403（"页面能点、服务端拒绝"）。这里用两文件对账把缝补上：
 *  - 命令 `permission` 非空字符串 → 必须被某条授权（精确或 `.*` 通配）覆盖；
 *  - 菜单 `permission.obj` → 同上（页面可见性码，v2.6 口径）；
 *  - 插件清单 `permissions` 声明的码 → 同上（与命令/菜单同一 covered() 口径，L179）。
 */
function pluginPermissionProblems(analysis, covered, label) {
  const problems = [];
  for (const [pluginName, permission] of analysis.permissions) {
    for (const code of permission.codes) {
      if (!covered(code)) {
        problems.push(`${label}插件 ${pluginName}（清单 ${permission.manifestId}）声明的权限码 ${code} 未授予任何角色（真实 casbin 会 403，DSL 权限桩发现不了）`);
      }
    }
  }
  return problems;
}

{
  const examplesRoot = path.join(root, "examples");
  // 逻辑四键的读取只有一份实现（单文件 / 按模块目录）：按文件名直读会让拆分后的项目
  // **被静默跳过**——apps 计数少一个、check 仍然绿，正是这道门禁要防的「缝」。
  const { readKind } = await import(path.join(root, "modu-server/src/logicFiles.ts"));
  const { analyzeProjectPlugins } = await import(path.join(root, "modu-server/src/pluginFiles.ts"));
  const problems = [];
  const apps = [];
  for (const name of existsSync(examplesRoot) ? readdirSync(examplesRoot) : []) {
    const projectDir = path.join(examplesRoot, name);
    const iamFile = path.join(projectDir, ".modu", "iam.json");
    const commandRead = readKind(projectDir, "commands");
    if (commandRead.source === "none" || !existsSync(iamFile)) continue;
    problems.push(...commandRead.problems.map((problem) => `${name}: ${problem}`));
    apps.push(name);
    const granted = new Set((JSON.parse(readFileSync(iamFile, "utf8")).rolePermissions ?? []).map((grant) => grant.permissionCode));
    const covered = (code) => granted.has(code) || [...granted].some((item) => typeof item === "string" && item.endsWith(".*") && code.startsWith(item.slice(0, -2)));
    for (const command of commandRead.entries) {
      if (typeof command.permission === "string" && command.permission !== "" && !covered(command.permission)) {
        problems.push(`${name} 命令 ${command.id} 的权限码 ${command.permission} 未授予任何角色（真实 casbin 会 403，DSL 权限桩发现不了）`);
      }
    }
    const menusFile = path.join(projectDir, ".modu", "menus.json");
    if (existsSync(menusFile)) {
      for (const menu of JSON.parse(readFileSync(menusFile, "utf8"))) {
        const code = menu.permission?.obj;
        if (typeof code === "string" && code !== "" && !covered(code)) {
          problems.push(`${name} 菜单 ${menu.id} 的权限码 ${code} 未授予任何角色`);
        }
      }
    }
    problems.push(...pluginPermissionProblems(analyzeProjectPlugins(projectDir), covered, `${name} `));
  }
  check(
    `示例项目命令/菜单/插件权限码 ↔ iam 授权交叉一致（${apps.length} 个应用）`,
    apps.length > 0 && problems.length === 0,
    problems.slice(0, 6),
  );
}

/*
 * 项目插件启用清单（L162）：`.modu/extensions/<scope>/` 是权威，check 必须与 serve 启动
 * 同一判定——否则「check 绿的包 serve 起不来」或「命令引用了被关的插件、上线才发现」。
 */
{
  const extProject = path.join(sandbox, "ext");
  const modu = path.join(extProject, ".modu");
  mkdirSync(path.join(modu, "scripts"), { recursive: true });
  mkdirSync(path.join(modu, "extensions", "business"), { recursive: true });
  const writeExt = (rel, value) => writeFileSync(path.join(modu, rel), JSON.stringify(value, null, 2));
  writeExt("project.json", { version: 1, id: "verify-ext", title: "扩展自检" });
  writeExt("commands.json", [
    { id: "ext.run", permission: null, idempotentBy: ["k"], slots: { compute: [{ plugin: "probe" }] }, persist: [] },
  ]);
  writeFileSync(path.join(modu, "scripts", "probe.js"), 'export const surface = "server";\nexport default async () => ({ patch: { derived: { ok: true } } });\n');
  const manifest = (value) => writeExt("extensions/business/probe.json", value);

  manifest({ version: 1, id: "business.probe", enabled: false, plugins: ["probe"] });
  const disabled = run(extProject);
  check("插件清单 enabled:false 且命令引用它 → PLUGIN_DISABLED", disabled.code !== 0 && disabled.out.includes("[PLUGIN_DISABLED]"), disabled.out.slice(-400));

  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe"] });
  const enabled = run(extProject);
  check("插件清单启用后 → 退出码 0", enabled.code === 0, enabled.out.slice(-400));

  rmSync(path.join(modu, "extensions"), { recursive: true, force: true });
  const undeclared = run(extProject);
  check("无清单目录（legacy）→ server 脚本自动加载、check 通过", undeclared.code === 0, undeclared.out.slice(-400));

  mkdirSync(path.join(modu, "extensions", "business"), { recursive: true });
  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe"] });
  writeFileSync(path.join(modu, "scripts", "extra.js"), 'export const surface = "server";\nexport default async () => ({});\n');
  const notDeclared = run(extProject);
  check("清单存在但 server 脚本未声明 → PLUGIN_NOT_DECLARED", notDeclared.code !== 0 && notDeclared.out.includes("[PLUGIN_NOT_DECLARED]"), notDeclared.out.slice(-400));
  rmSync(path.join(modu, "scripts", "extra.js"), { force: true });

  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe", "missing"] });
  const missing = run(extProject);
  check("清单声明的插件缺文件 → PLUGIN_FILE_MISSING", missing.code !== 0 && missing.out.includes("[PLUGIN_FILE_MISSING]"), missing.out.slice(-400));

  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe"], mystery: 1 });
  const badManifest = run(extProject);
  check("清单未知键 → PLUGIN_MANIFEST_INVALID", badManifest.code !== 0 && badManifest.out.includes("[PLUGIN_MANIFEST_INVALID]"), badManifest.out.slice(-400));

  // L179：permissions（插件名 → 权限码数组）——结构校验走 check，语义（⊆iam 授权）走本门禁
  const { analyzeProjectPlugins } = await import(path.join(root, "modu-server/src/pluginFiles.ts"));
  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe"], permissions: { "not-declared": ["x.y.z"] } });
  const badPermKey = run(extProject);
  check("permissions 键不在 plugins 里 → PLUGIN_MANIFEST_INVALID", badPermKey.code !== 0 && badPermKey.out.includes("[PLUGIN_MANIFEST_INVALID]"), badPermKey.out.slice(-400));

  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe"], permissions: { probe: ["ext.probe.run"] } });
  writeFileSync(
    path.join(modu, "iam.json"),
    JSON.stringify({
      version: 1,
      orgs: [],
      roles: [{ id: "r-admin", code: "admin", name: "管理员" }],
      users: [{ id: "u-admin", username: "admin", status: "active" }],
      userRoles: [{ userId: "u-admin", roleId: "r-admin" }],
      rolePermissions: [{ roleId: "r-admin", permissionCode: "ext.probe.run", dataScope: "tenant" }],
    }),
  );
  const permitted = run(extProject);
  check("清单声明权限码、结构合法 → 退出码 0", permitted.code === 0, permitted.out.slice(-400));
  const permAnalysis = analyzeProjectPlugins(extProject);
  check("analyzeProjectPlugins 暴露插件权限码（check/serve/test 单一判定源）", permAnalysis.permissions.get("probe")?.codes.join(",") === "ext.probe.run", [...permAnalysis.permissions]);
  check(
    "权限码已授予 → 语义对账零问题",
    pluginPermissionProblems(permAnalysis, (code) => code === "ext.probe.run", "").length === 0,
  );
  const uncovered = pluginPermissionProblems(permAnalysis, () => false, "");
  check(
    "权限码未授予 → 语义对账点名插件、清单与码",
    uncovered.length === 1 && uncovered[0].includes("probe") && uncovered[0].includes("ext.probe.run") && uncovered[0].includes("business.probe"),
    uncovered,
  );
  rmSync(path.join(modu, "iam.json"), { force: true });

  // S1/S2（architecture.md §13-B5）：trust / capabilities / dependencies——声明是治理面，
  // 但结构与「声明 ↔ 实现」一致性在这里 fail-closed（同 permissions 口径：结构走 check，语义走门禁）。
  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe"], trust: "pack" });
  const badTrustTier = run(extProject);
  check("trust pack 档携带进程内插件 → PLUGIN_MANIFEST_INVALID", badTrustTier.code !== 0 && badTrustTier.out.includes("[PLUGIN_MANIFEST_INVALID]"), badTrustTier.out.slice(-400));

  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe"], trust: "bogus" });
  const unknownTrust = run(extProject);
  check("trust 未知档位 → PLUGIN_MANIFEST_INVALID", unknownTrust.code !== 0 && unknownTrust.out.includes("[PLUGIN_MANIFEST_INVALID]"), unknownTrust.out.slice(-400));

  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe"], capabilities: ["nope"] });
  const unknownCap = run(extProject);
  check("capabilities 未知词 → PLUGIN_MANIFEST_INVALID", unknownCap.code !== 0 && unknownCap.out.includes("[PLUGIN_MANIFEST_INVALID]"), unknownCap.out.slice(-400));

  // S3a：宿主 API 双向握手（hostApi 声明轴 ↔ PLUGIN_HOST_API_VERSION）
  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe"], hostApi: 2 });
  const hostMismatch = run(extProject);
  check("清单 hostApi 高于宿主 → PLUGIN_HOST_API_MISMATCH", hostMismatch.code !== 0 && hostMismatch.out.includes("[PLUGIN_HOST_API_MISMATCH]"), hostMismatch.out.slice(-400));

  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe"], hostApi: 1 });
  const hostOk = run(extProject);
  check("清单 hostApi 与宿主一致 → 退出码 0", hostOk.code === 0, hostOk.out.slice(-400));

  // S1（contribution-face.md）：贡献块——进程外一等公民 kind 的登记面（薄清单 + 端点 + 只读能力）
  const CONTRIBUTION = { face: "datasource", kind: "modbus", title: "Modbus 网关", endpoint: "http://127.0.0.1:8610", capabilities: ["read", "introspect"] };
  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe"], contributes: [CONTRIBUTION] });
  const contributionOk = run(extProject);
  check("贡献块合法（datasource kind/endpoint/只读能力）→ 退出码 0", contributionOk.code === 0, contributionOk.out.slice(-400));

  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe"], contributes: [{ ...CONTRIBUTION, face: "material" }] });
  const badFace = run(extProject);
  check("贡献块 face 未知（v1 只收 datasource）→ PLUGIN_MANIFEST_INVALID", badFace.code !== 0 && badFace.out.includes("[PLUGIN_MANIFEST_INVALID]"), badFace.out.slice(-400));

  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe"], contributes: [{ ...CONTRIBUTION, kind: "pglite" }] });
  const builtinClash = run(extProject);
  check("贡献块 kind 与内置 kind 冲突 → PLUGIN_MANIFEST_INVALID（内置不可被顶掉）", builtinClash.code !== 0 && builtinClash.out.includes("PLUGIN_MANIFEST_INVALID"), builtinClash.out.slice(-400));

  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe"], contributes: [{ ...CONTRIBUTION, endpoint: "http://user:pass@127.0.0.1:8610" }] });
  const credEndpoint = run(extProject);
  check("贡献块 endpoint 含 userinfo → PLUGIN_MANIFEST_INVALID（凭据只存引用）", credEndpoint.code !== 0 && credEndpoint.out.includes("PLUGIN_MANIFEST_INVALID"), credEndpoint.out.slice(-400));

  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe"], contributes: [{ ...CONTRIBUTION, capabilities: ["read", "write"] }] });
  const writeCap = run(extProject);
  check("贡献块能力含 write → PLUGIN_MANIFEST_INVALID（v1 只读面）", writeCap.code !== 0 && writeCap.out.includes("PLUGIN_MANIFEST_INVALID"), writeCap.out.slice(-400));

  // 跨清单：同一 kind 只能一个启用清单登记
  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe"], contributes: [CONTRIBUTION] });
  writeExt("extensions/business/kind2.json", { version: 1, id: "business.kind2", enabled: true, contributes: [{ ...CONTRIBUTION, endpoint: "http://127.0.0.1:8611" }] });
  const duplicateKind = run(extProject);
  check("跨清单重复 kind → PLUGIN_CONTRIBUTION_INVALID", duplicateKind.code !== 0 && duplicateKind.out.includes("[PLUGIN_CONTRIBUTION_INVALID]"), duplicateKind.out.slice(-400));
  rmSync(path.join(modu, "extensions", "business", "kind2.json"), { force: true });

  // 纯贡献清单（plugins 为空但 contributes 非空）——v1 允许的形态。
  // 夹具要清掉命令引用与未声明脚本（启用清单存在时它们是权威，未声明即拒）
  writeExt("commands.json", []);
  renameSync(path.join(modu, "scripts", "probe.js"), path.join(modu, "scripts", "probe.js.bak"));
  manifest({ version: 1, id: "business.probe", enabled: true, contributes: [CONTRIBUTION] });
  const contributesOnly = run(extProject);
  check("纯贡献清单（plugins 空 + contributes 非空）→ 退出码 0", contributesOnly.code === 0, contributesOnly.out.slice(-400));
  renameSync(path.join(modu, "scripts", "probe.js.bak"), path.join(modu, "scripts", "probe.js"));
  writeExt("commands.json", [
    { id: "ext.run", permission: null, idempotentBy: ["k"], slots: { compute: [{ plugin: "probe" }] }, persist: [] },
  ]);


  writeFileSync(
    path.join(modu, "scripts", "dbprobe.js"),
    'export const surface = "server";\nexport const pluginApi = 1;\nexport default async (ctx) => {\n  await ctx.db.ready;\n  return { patch: { derived: { ok: true } } };\n};\n',
  );
  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe", "dbprobe"] });
  const undeclaredCap = run(extProject);
  check("插件源码用 ctx.db 未声明能力 → PLUGIN_CAPABILITY_UNDECLARED", undeclaredCap.code !== 0 && undeclaredCap.out.includes("[PLUGIN_CAPABILITY_UNDECLARED]"), undeclaredCap.out.slice(-400));

  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe", "dbprobe"], capabilities: ["db"] });
  const declaredCap = run(extProject);
  check("声明与源码使用一致 → 退出码 0", declaredCap.code === 0, declaredCap.out.slice(-400));
  const capAnalysis = analyzeProjectPlugins(extProject);
  check("analyzeProjectPlugins 暴露清单能力声明（单一判定源）", JSON.stringify(capAnalysis.capabilities.get("dbprobe")) === '["db"]', [...capAnalysis.capabilities]);

  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe", "dbprobe"], capabilities: ["db", "call"] });
  const unusedCap = run(extProject);
  check("声明了没用到的能力 → PLUGIN_CAPABILITY_UNUSED", unusedCap.code !== 0 && unusedCap.out.includes("[PLUGIN_CAPABILITY_UNUSED]"), unusedCap.out.slice(-400));

  // S2：dependencies——存在性 / 状态一致 / 无环（resolveExtensionOrder，check 与 serve 同一份判定）
  writeFileSync(path.join(modu, "scripts", "helper.js"), 'export const surface = "server";\nexport default async () => ({});\n');
  const helperManifest = (value) => writeExt("extensions/business/helper.json", value);
  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe", "dbprobe"], capabilities: ["db"], dependencies: ["ext.helper"] });
  helperManifest({ version: 1, id: "ext.helper", enabled: true, plugins: ["helper"] });
  const depOk = run(extProject);
  check("依赖存在的清单 → 退出码 0", depOk.code === 0, depOk.out.slice(-400));

  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe", "dbprobe"], capabilities: ["db"], dependencies: ["ext.ghost"] });
  const depMissing = run(extProject);
  check("依赖不存在的清单 → PLUGIN_DEP_MISSING", depMissing.code !== 0 && depMissing.out.includes("[PLUGIN_DEP_MISSING]"), depMissing.out.slice(-400));

  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe", "dbprobe"], capabilities: ["db"], dependencies: ["ext.helper"] });
  helperManifest({ version: 1, id: "ext.helper", enabled: false, plugins: ["helper"] });
  const depDisabled = run(extProject);
  check("依赖 enabled:false 的清单 → PLUGIN_DEP_DISABLED", depDisabled.code !== 0 && depDisabled.out.includes("[PLUGIN_DEP_DISABLED]"), depDisabled.out.slice(-400));

  helperManifest({ version: 1, id: "ext.helper", enabled: true, plugins: ["helper"], dependencies: ["business.probe"] });
  const depCycle = run(extProject);
  check("清单依赖成环 → PLUGIN_DEP_CYCLE", depCycle.code !== 0 && depCycle.out.includes("[PLUGIN_DEP_CYCLE]"), depCycle.out.slice(-400));

  rmSync(path.join(modu, "extensions", "business", "helper.json"), { force: true });
  rmSync(path.join(modu, "scripts", "helper.js"), { force: true });
  rmSync(path.join(modu, "scripts", "dbprobe.js"), { force: true });

  manifest({ version: 1, id: "business.probe", enabled: true, plugins: ["probe"] });
}

rmSync(sandbox, { recursive: true, force: true });
console.log(`\n${failed === 0 ? "✓" : "✗"} modu check 契约：${passed} 通过 / ${failed} 失败${failed ? `：${failures.join("；")}` : ""}`);
process.exit(failed === 0 ? 0 : 1);
