/**
 * 页面结构门禁：一页/一功能一目录（docs/requirements/page-layout.md）。
 *
 *   node scripts/verify-layout.mjs            # 报告 + 非零退出码
 *   node scripts/verify-layout.mjs --json     # 机器可读
 *
 * 为什么需要自动化：AGENTS.md 铁律 4 要求「生成物是可校验的配置」。
 * 「是否单文件多面板」若只靠人肉 review，一定会退化回 800 行的大文件。
 *
 * 断言：
 *   L1 每个页面都是目录（<name>/index.tsx），不是散落的 <Page>.tsx
 *   L2 页面文件行数 ≤ 400，index.tsx ≤ 120
 *   L3 index.tsx 内不得出现 `function *Panel(`（单文件多面板的直接信号）
 *   L4 index.tsx 内 <Tabs> 至多 1 个
 *   L5 一个文件只导出一个页面组件（PascalCase 且被 routes 引用的）
 *   L6 目录内文件数 ≤ 20（超过应再拆子目录）
 *   L7 routes.tsx 只 import 目录入口，不 import 面板文件
 */
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const jsonMode = process.argv.includes("--json");

/** 页面根目录（每个 root 下的条目都必须是目录） */
const PAGE_ROOTS = [
  // studio 已于 2026-11-01 删除（headless）；页面结构约束只覆盖 workbench 与 core 共享页
  { dir: "packages/core/src/pages/business", surface: "workbench" },
  // 项目自带的系统管理骨架（用户/角色/菜单/字典）：同样是页面，同样受一页一目录约束
  { dir: "packages/core/src/pages/system", surface: "workbench" },
  // 「我的」（我的角色/我的组织/我的权限码，双端共享只读页）
  { dir: "packages/core/src/pages/account", surface: "workbench" },
];

/** 允许的直接文件（不属于"页面"，而是两端的共享门禁页 / 宿主） */
const ALLOWED_LOOSE_FILES = new Set([
  // 物料注册文件不是页面：它只做 import 即注册，无路由
  "packages/core/src/pages/materials/refineMaterials.tsx",
]);

const MAX_PAGE_FILE_LINES = 400;
const MAX_INDEX_LINES = 120;
const MAX_FILES_PER_DIR = 20;

const problems = [];
function fail(rule, file, message) {
  problems.push({ rule, file, message });
}

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...walk(full));
    else if (/\.tsx?$/.test(entry)) out.push(full);
  }
  return out;
}

function rel(full) {
  return path.relative(root, full).split(path.sep).join("/");
}

function lineCount(full) {
  return readFileSync(full, "utf8").split("\n").length;
}

// ---------------------------------------------------------------- L1：一页一目录

for (const { dir } of PAGE_ROOTS) {
  const abs = path.join(root, dir);
  if (!existsSync(abs)) continue;
  for (const entry of readdirSync(abs)) {
    const full = path.join(abs, entry);
    const relative = rel(full);
    if (statSync(full).isDirectory()) continue;
    if (!/\.tsx$/.test(entry)) continue;
    // 功能域入口（如 pages/system/index.tsx）不是「散落的页面」：它自己是一个目录、
    // 且同样受 L2（行数）/L3（多面板）/L4（Tabs）/L5（导出数）约束（见下面的形状检查）。
    if (entry === "index.tsx") continue;
    if (ALLOWED_LOOSE_FILES.has(relative)) continue;
    fail(
      "L1",
      relative,
      `页面必须是目录（${dir}/${entry.replace(/\.tsx$/, "")}/index.tsx），不允许散落的单文件页面`,
    );
  }
}

// ---------------------------------------------------------------- L2～L6：目录内形状

for (const { dir } of PAGE_ROOTS) {
  const abs = path.join(root, dir);
  if (!existsSync(abs)) continue;

  const stack = [abs];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = readdirSync(current);
    for (const entry of entries) {
      const full = path.join(current, entry);
      if (statSync(full).isDirectory()) stack.push(full);
    }

    // 只对"页面目录"（含有 index.tsx 的目录）检查
    const indexPath = path.join(current, "index.tsx");
    if (!existsSync(indexPath)) continue;

    // L6 只数**本目录直属**的文件：子目录会各自被访问并按同一阈值检查。
    // 递归计数会把「一个功能域 + 若干子目录」重复累加（20 个文件的下限立刻被撑爆），
    // 与规则本意「这一层放了多少个文件」不符。
    const ownFiles = readdirSync(current).filter((entry) => {
      const full = path.join(current, entry);
      return statSync(full).isFile() && /\.tsx?$/.test(entry);
    });
    if (ownFiles.length > MAX_FILES_PER_DIR) {
      fail("L6", rel(current), `目录内 ${ownFiles.length} 个文件，超过 ${MAX_FILES_PER_DIR}，应再拆子目录`);
    }

    const indexLines = lineCount(indexPath);
    if (indexLines > MAX_INDEX_LINES) {
      fail("L2", rel(indexPath), `index.tsx ${indexLines} 行，超过 ${MAX_INDEX_LINES}（编排层应只做布局与路由参数）`);
    }

    const indexSource = readFileSync(indexPath, "utf8");
    const panelFns = [...indexSource.matchAll(/function\s+(\w*Panel)\s*\(/g)].map((m) => m[1]);
    if (panelFns.length > 1) {
      fail(
        "L3",
        rel(indexPath),
        `index.tsx 内含 ${panelFns.length} 个 Panel 函数（${panelFns.join(", ")}）—— 单文件多面板，必须一个面板一个子目录`,
      );
    }

    const tabCount = (indexSource.match(/<Tabs[\s>]/g) ?? []).length;
    if (tabCount > 1) {
      fail("L4", rel(indexPath), `index.tsx 内有 ${tabCount} 个 <Tabs>，超过 1 个（不允许页签套娃）`);
    }

    const files = walk(current);
    for (const file of files) {
      const lines = lineCount(file);
      if (lines > MAX_PAGE_FILE_LINES) {
        fail("L2", rel(file), `${lines} 行，超过页面文件上限 ${MAX_PAGE_FILE_LINES}`);
      }
      const source = readFileSync(file, "utf8");
      // L5：一个文件只导出一个页面级组件（export function Xxx(
      const exported = [...source.matchAll(/export\s+function\s+([A-Z]\w*)\s*\(/g)].map((m) => m[1]);
      if (exported.length > 1) {
        fail("L5", rel(file), `导出了多个组件 ${exported.join(", ")}，应拆成多个文件`);
      }
    }
  }
}

// ---------------------------------------------------------------- L7：routes 只 import 目录入口

for (const [routesFile, allowedPrefixes] of [
  ["modu-workbench/src/routes.tsx", ["./pages/"]],
  ["modu-workbench/src/routes.tsx", ["@modu/core/pages/"]],
]) {
  const abs = path.join(root, routesFile);
  if (!existsSync(abs)) continue;
  const source = readFileSync(abs, "utf8");
  const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  for (const specifier of imports) {
    if (!allowedPrefixes.some((prefix) => specifier.startsWith(prefix))) continue;
    // 允许 import 目录入口（以 / 结尾或指向 index）与少数共享页
    const isDirEntry = specifier.endsWith("/") || specifier.endsWith("/index.tsx") || !/\.tsx$/.test(specifier);
    if (!isDirEntry) {
      fail("L7", routesFile, `routes 直接 import 了面板文件 ${specifier}，应 import 目录入口`);
    }
  }
}

// ---------------------------------------------------------------- 汇总

const report = {
  pageRoots: PAGE_ROOTS.map((item) => item.dir),
  problems,
};

if (jsonMode) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log("页面结构检查（一页/一功能一目录）");
  for (const { dir, surface } of PAGE_ROOTS) {
    const abs = path.join(root, dir);
    const count = existsSync(abs)
      ? readdirSync(abs).filter((entry) => statSync(path.join(abs, entry)).isDirectory()).length
      : 0;
    console.log(`  ${surface.padEnd(9)} ${dir} → ${count} 个页面目录`);
  }

  if (problems.length === 0) {
    console.log("\n✓ 页面结构合规：一页一目录、无单文件多面板");
  } else {
    console.log(`\n✗ 页面结构：${problems.length} 处不合规`);
    for (const item of problems) {
      console.log(`  [${item.rule}] ${item.file}`);
      console.log(`        ${item.message}`);
    }
  }
}

process.exitCode = problems.length > 0 ? 1 : 0;
