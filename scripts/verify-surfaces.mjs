#!/usr/bin/env node
/**
 * 端隔离验证（studio 删除后是两个壳：workbench 跑业务，cockpit 做评审）。
 *
 *   node scripts/verify-surfaces.mjs
 *
 * studio 已于 2026-11-01 删除（docs/requirements/headless-studio.md 最后一刀）。本门禁守五件事：
 *   1. studio 目录与构建脚本都不存在，构建链里没有第三个产物；
 *   2. workbench 产物不含配置/管理页面的特征串（数据源、IAM、权限、外观、编排入口）；
 *   3. 业务页源码不再出现 `#/builder` / `#/pages` 这类作者入口（headless：编排只在 MCP）；
 *   4. workbench 产物不含命令执行器（权威逻辑在 server，business-logic.md 断言 18）；
 *   5. **两个产物互不包含**：cockpit 装不出业务页面与低码运行时，workbench 装不出驾驶舱的六面与变更评审。
 *
 * 第 5 条是 N 卡 R2-B 的机械保证。驾驶舱「长回旧 studio」这件事不能靠约定——
 * 只要有人给 cockpit 的入口补一行 `import { App }`，这里就会红。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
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

function build(endDir) {
  execFileSync(process.execPath, [path.join(root, "node_modules", "vite", "bin", "vite.js"), "build"], {
    cwd: path.join(root, endDir),
    stdio: "pipe",
  });
}

/**
 * 产物文本（**全部** js chunk，按文件名排序保证可复现）。
 *
 * 为什么不再只读 `index|main`：页面改成路由级 `lazy()` 之后，配置/管理面的特征串可能
 * 落在任何一个 chunk 里；只扫入口会让「产物不含 X」在切分后变成**假绿**。
 * 断言只许变强，不许因为产物结构变化而变弱。
 */
function bundleOf(endDir) {
  const assets = path.join(root, endDir, "dist", "assets");
  if (!existsSync(assets)) return "";
  return readdirSync(assets)
    .filter((name) => /\.js$/.test(name))
    .sort()
    .map((name) => readFileSync(path.join(assets, name), "utf8"))
    .join("\n");
}

section("1. 无第三个壳：studio 已删除");
check("modu-studio 目录不存在", !existsSync(path.join(root, "modu-studio")));
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
check("workspaces 不再包含 studio", !pkg.workspaces.includes("modu-studio"), pkg.workspaces);
check("构建脚本不再有 build:studio", !("build:studio" in pkg.scripts), Object.keys(pkg.scripts).filter((k) => k.includes("studio")));
check("workspaces 含 modu-cockpit（第二个壳是登记过的，不是野生目录）", pkg.workspaces.includes("modu-cockpit"), pkg.workspaces);

section("2. 构建 workbench 并读产物");
build("modu-workbench");
const bundle = bundleOf("modu-workbench");
check("workbench 产物存在", bundle.length > 0);

section("3. 管理/编排入口不得进业务产物");
const FORBIDDEN = [
  "严格只读", "数据预览", "可玩手册", "打开菜单管理", "接管已有项目", "复制启动命令",
  "用户与组织", "外观设置", "低码工作台",
];
for (const marker of FORBIDDEN) {
  const count = bundle.split(marker).length - 1;
  check(`产物不含「${marker}」`, count === 0, { 出现次数: count });
}

section("4. 源码：业务页不再有作者入口 / 不得指向已删除的配置台页面");
const businessPages = path.join(root, "packages/core/src/pages/business");
const offenders = [];
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.tsx?$/.test(entry.name)) {
      const text = readFileSync(full, "utf8");
      if (/#\/builder|#\/pages/.test(text)) offenders.push(path.relative(root, full));
    }
  }
};
walk(businessPages);
check("业务页源码无 #/builder、#/pages 引用", offenders.length === 0, offenders);

/*
 * 死链探测（2026-11-11，shop README L1）。
 *
 * 现象：`OrgHeader` 的「表结构」按钮跳 `#/explorer?t=…`，守卫给的是
 * 「该功能属于配置台」——配置台 2026-11-01 就删了。这比 404 更坏：404 让人知道自己敲错，
 * 「属于配置台」让人去找一个不存在的端。同类还有共享 403 守卫里的「权限管理」→ `#/permissions`。
 *
 * 所以扫全 core 源码里的**硬编码 hash 跳转**，目标前缀不得是 `ROUTE_SURFACE` 里标为 studio 的。
 * 只扫非注释行：注释里出现 `#/explorer` 多半正是在解释「它已经没了」（如 surface/index.ts）。
 */
const STUDIO_PREFIX = /["'`]#\/([a-z][a-z-]*)(?![a-z0-9-])/g;
const studioPrefixes = new Set(
  [...readFileSync(path.join(root, "packages/core/src/surface/index.ts"), "utf8").matchAll(
    /^\s{2}([a-z][a-z-]*):\s*"studio"/gm,
  )].map((match) => match[1]),
);
const deadLinks = [];
/*
 * 去注释：块注释（含 JSX 的 `{/* … *\/}`）与整行 `//`。
 * 为什么要去：注释里出现 `#/explorer` 多半正是在解释「它已经没了」（本次改动就写了好几条这样的注释）。
 * 只去整行 `//`、不动行尾 —— 行尾可能是字符串里的 `https://`，按 `//` 截断会制造假绿。
 */
const stripComments = (text) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .join("\n");
const walkLinks = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkLinks(full);
    else if (/\.tsx?$/.test(entry.name)) {
      const text = stripComments(readFileSync(full, "utf8"));
      for (const match of text.matchAll(STUDIO_PREFIX)) {
        if (studioPrefixes.has(match[1])) deadLinks.push(`${path.relative(root, full)} → #/${match[1]}`);
      }
    }
  }
};
walkLinks(path.join(root, "packages/core/src"));
// 自我证伪：探测器对已知违规写法判红、对合法路由放行（否则「零命中」可能只是正则写空了）
const probe = (snippet) => {
  const hits = [...snippet.matchAll(STUDIO_PREFIX)].filter((match) => studioPrefixes.has(match[1]));
  return hits.length > 0;
};
check(
  `源码无指向已删配置台页面的硬编码跳转（studio 前缀 ${studioPrefixes.size} 个）`,
  deadLinks.length === 0 &&
    studioPrefixes.size >= 5 &&
    probe('applyHref("#/explorer")') === true &&
    probe('applyHref("#/permissions")') === true &&
    probe('applyHref("#/pages/p1")') === false &&
    probe('applyHref("#/system/users")') === false,
  deadLinks,
);

section("5. workbench 不含权威逻辑（命令执行器）");
for (const marker of ["createCommandExecutor", "MemoryUnitOfWork", "integration_call_log", "CALL_IN_TRANSACTION"]) {
  const count = bundle.split(marker).length - 1;
  check(`workbench 不含「${marker}」`, count === 0, { 出现次数: count });
}

section("6. 构建 cockpit 并读产物");
build("modu-cockpit");
const cockpit = bundleOf("modu-cockpit");
check("cockpit 产物存在", cockpit.length > 0);
// 先证明「构建出来的确实是驾驶舱」，否则下面「不含什么」的断言在空产物上也会过
for (const marker of ["变更评审", "发布检查", "权限矩阵"]) {
  const count = cockpit.split(marker).length - 1;
  check(`cockpit 产物含「${marker}」`, count > 0, { 出现次数: count });
}

section("7. 两个产物互不包含");
// cockpit 只有六面 + 变更评审；出现这些就是 workbench 的配置/管理面漏进来了
const WORKBENCH_ONLY = ["低码工作台", "外观设置", "用户与组织", "数据预览", "严格只读", "接管已有项目"];
for (const marker of WORKBENCH_ONLY) {
  const count = cockpit.split(marker).length - 1;
  check(`cockpit 不含 workbench 的「${marker}」`, count === 0, { 出现次数: count });
}
for (const marker of ["createCommandExecutor", "MemoryUnitOfWork", "integration_call_log", "CALL_IN_TRANSACTION"]) {
  const count = cockpit.split(marker).length - 1;
  check(`cockpit 不含权威逻辑的「${marker}」`, count === 0, { 出现次数: count });
}
// 反向：workbench 装不出驾驶舱的评审面（这些文案只在 pages/cockpit/ 里）
const COCKPIT_ONLY = ["变更评审", "生成提案", "发布检查", "提案 target"];
for (const marker of COCKPIT_ONLY) {
  const count = bundle.split(marker).length - 1;
  check(`workbench 不含驾驶舱的「${marker}」`, count === 0, { 出现次数: count });
}

section("8. 产物零 sourcemap（L146 阶段 1d：map 是完整源码，永不出网）");
// 本门禁刚刚重建了两个壳的 dist（build.sourcemap:false），静态层另有 isStaticBlocked
// 兜底（手滑部署带 map 的 dist → verify:hub 的诱饵断言）；这里守构建产物本身。
const mapFiles = (endDir) =>
  existsSync(path.join(root, endDir, "dist", "assets"))
    ? readdirSync(path.join(root, endDir, "dist", "assets")).filter((name) => name.endsWith(".map"))
    : [];
check("workbench dist/assets 零 .map", mapFiles("modu-workbench").length === 0, mapFiles("modu-workbench"));
check("cockpit dist/assets 零 .map", mapFiles("modu-cockpit").length === 0, mapFiles("modu-cockpit"));

console.log(`\n${failed === 0 ? "✓" : "✗"} 双壳隔离（workbench / cockpit）契约：${passed} 通过 / ${failed} 失败${failed ? `：${failures.join("；")}` : ""}`);
process.exit(failed === 0 ? 0 : 1);
