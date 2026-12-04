#!/usr/bin/env node
/**
 * 工作区块的契约测试（零浏览器、零网络）。
 *
 *   node --no-warnings scripts/verify-workspace.ts
 *
 * 断言（M1）：
 *  1. 骨架模板：必需文件齐全、JSON 可解析、project.json 是合法 AppManifest（id/title/features/shell）
 *  2. **不含凭据**：骨架里不存在 iam.json，且任何文件都不含 passwordHash（§1b 硬约束）
 *  3. 初始 spec 能过 validateSpec（与浏览器同一校验器）
 *  4. pages 的「按文件拆分」约定：specs/<id>.json 与 spec.id 一致（M2 的聚合读写依赖它）
 *  5. 项目 id 消毒：非法字符归一、空值兜底
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const root = new URL("..", import.meta.url).pathname;
const { buildProjectSkeleton, buildProjectManifest, normalizeProjectId, starterSpec } = await import(
  `${root}packages/core/src/workspace/scaffold.ts`
);
await import(`${root}packages/core/src/spec/contracts/index.ts`);
await import(`${root}packages/core/src/pages/materials/refineContracts.ts`);
const catalog = await import(`${root}packages/core/src/spec/catalog.ts`);
const { isPageSpecV2 } = await import(`${root}packages/core/src/spec/types.ts`);
const { validateSystemSpec, mergeSystemSpec, defaultSystemSpec } = await import(
  `${root}packages/core/src/system/spec.ts`
);
const { stripBaseEntries, stableEqual } = await import(`${root}packages/core/src/system/diff.ts`);
// 2026-11-18（L145）builtin 拆分：community 3 条 + enterprise 11 条两份声明都要显式注册，
// registry 白名单语义（本门禁的 14 条断言）才能对上源码态全量。
await import(`${root}packages/core/src/features/builtin.ts`);
await import(`${root}packages/core/src/features/builtin-enterprise.ts`);
const { listFeatures } = await import(`${root}packages/core/src/features/registry.ts`);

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

console.log("工作区块（骨架模板 + 凭据纪律 + spec 合法性）");

// ---- 1. 骨架文件 ----
const skeleton = buildProjectSkeleton({ id: "Demo-Shop!", title: "演示商城" });
const files = Object.keys(skeleton.files);
check(
  "骨架含 project.json / specs / menus / datasources / system / README",
  [
    ".modu/project.json",
    ".modu/menus.json",
    ".modu/datasources.json",
    ".modu/system.json",
    "README.md",
  ].every((f) => files.includes(f)) && files.some((f) => f.startsWith(".modu/specs/")),
  files,
);

// ---- 1.1 系统管理骨架声明（N 卡 R0：**只落差异**） ----
const systemRaw = skeleton.files[".modu/system.json"];
const systemSpec = JSON.parse(systemRaw);
check("system.json 出厂是纯差异（只有 version，不拷贝 base）", stableEqual(systemSpec, { version: 1 }), systemSpec);
check("system.json 不足 5 行（不是全量副本）", systemRaw.trim().split("\n").length < 5, systemRaw);
check(
  "合并后过校验（validateSystemSpec 作用于 mergeSystemSpec 的结果）",
  validateSystemSpec(mergeSystemSpec(systemSpec)).errors.length === 0,
  validateSystemSpec(mergeSystemSpec(systemSpec)).errors,
);
check(
  "合并后声明五个骨架页（users/roles/menus/dicts/audit）",
  JSON.stringify(mergeSystemSpec(systemSpec).pages.map((page) => page.id).sort()) ===
    JSON.stringify(["audit", "dicts", "menus", "roles", "users"]),
  mergeSystemSpec(systemSpec).pages,
);
check(
  "system.json 不含任何口令字段",
  !(/password|secret/i.test(systemRaw)),
);

// 关键回归：就算调用方传了全量 defaultSystemSpec，也必须被剥成纯差异——
// 否则「平台改了 base、项目拿不到」这个漏水点会从另一条路径回来。
const fullCopy = buildProjectSkeleton({ id: "demo", title: "演示", system: defaultSystemSpec() });
check(
  "传入全量 base 时被完全剥离（同一份最小文件）",
  fullCopy.files[".modu/system.json"] === systemRaw,
  fullCopy.files[".modu/system.json"],
);

// 真定制必须留下：改一个页面的 icon 属于项目意志，不能被剥掉
const customized = defaultSystemSpec();
customized.pages[0].icon = "ExperimentOutlined";
const withCustom = buildProjectSkeleton({ id: "demo", title: "演示", system: customized });
const keptSpec = JSON.parse(withCustom.files[".modu/system.json"]);
check(
  "改过的页面保留（只留差异，不连带其它三条）",
  Array.isArray(keptSpec.pages) &&
    keptSpec.pages.length === 1 &&
    keptSpec.pages[0].id === "users" &&
    keptSpec.pages[0].icon === "ExperimentOutlined",
  keptSpec,
);
check(
  "剥离后合并结果与原始一致（剥离不改行为）",
  stableEqual(mergeSystemSpec(keptSpec), mergeSystemSpec(customized)),
);
check("stripBaseEntries 对空输入返回 version 1", stableEqual(stripBaseEntries(undefined).spec, { version: 1 }));


// ---- 2. 凭据纪律 ----
check("骨架不含 iam.json（避免落凭据）", !files.some((f) => f.includes("iam.json")), files);
check(
  "骨架任何文件都不含 passwordHash / 明文口令",
  !Object.values(skeleton.files).some((c) => /passwordHash|password"\s*:/.test(c)),
);

// ---- 3. project.json 合法性 ----
const manifest = JSON.parse(skeleton.files[".modu/project.json"]);
check("project.json 是合法 AppManifest", manifest.version === 1 && typeof manifest.id === "string" && manifest.id === "demo-shop", manifest);
check("project.json 钉住工作台壳版本", manifest.shell?.name === "modu-workbench" && typeof manifest.shell?.version === "string", manifest.shell);
check("project.json 的 features 是数组", Array.isArray(manifest.features) && manifest.features.length > 0, manifest.features);
check(
  "新项目 features 含 system（开箱即有系统管理）",
  manifest.features.includes("system"),
  manifest.features,
);

// ---- 4. 初始 spec 过校验 ----
const specPath = files.find((f) => f.startsWith(".modu/specs/"));
const spec = JSON.parse(skeleton.files[specPath]);
check("初始 spec 是 PageSpec v2", isPageSpecV2(spec), Object.keys(spec));
const verdict = catalog.validateSpec(spec);
check("初始 spec 零错误（validateSpec）", verdict.errors.length === 0, verdict.errors);
check("spec 文件名与 spec.id 一致", specPath === `.modu/specs/${spec.id}.json`, { specPath, id: spec.id });
check("spec 归属本项目（app = 项目 id）", spec.app === manifest.id, { app: spec.app });

// ---- 5. id 消毒 ----
check("项目 id 消毒：大写/特殊字符归一", normalizeProjectId("Demo-Shop!") === "demo-shop", normalizeProjectId("Demo-Shop!"));
check("项目 id 消毒：空值兜底", normalizeProjectId("   ") === "project", normalizeProjectId("   "));
check("manifest 与 skeleton 使用同一 id", buildProjectManifest({ id: "Demo-Shop!", title: "x" }).id === "demo-shop");
check("starterSpec 可单独构造", starterSpec("x").id === "home");

// ---- 6. 项目文件 ↔ pages 的聚合/拆分（M2 契约）----
const { aggregateSpecs, diffSpecFiles } = await import(`${root}packages/core/src/config/workspaceSource.ts`);

const validSpec = (id: string, title: string) => ({ version: 2, id, title, root: "root", elements: {} });
const specsFiles = [
  { path: ".modu/specs/home.json", text: JSON.stringify(validSpec("home", "首页")) },
  { path: ".modu/specs/orders.json", text: JSON.stringify(validSpec("orders", "订单")) },
  { path: ".modu/specs/broken.json", text: "{坏的 json" },
  { path: ".modu/specs/noid.json", text: JSON.stringify({ title: "没有 id" }) },
];
const aggregated = aggregateSpecs(specsFiles);
check("聚合：坏文件/无 id 被排除", aggregated.length === 2, aggregated.map((s) => s.id));
check("聚合：按 id 排序", aggregated.map((s) => s.id).join(",") === "home,orders", aggregated.map((s) => s.id));

// 关键：坏文件必须**报出来**，不能静默丢（否则用户只看到"页面没出现"）
const { collectSpecs } = await import(`${root}packages/core/src/config/workspaceSource.ts`);
const collected = collectSpecs([
  { path: ".modu/specs/home.json", text: JSON.stringify({ version: 2, id: "home", root: "root", elements: {} }) },
  { path: ".modu/specs/proposal.json", text: JSON.stringify({ id: "x", submittedAt: "…", spec: { version: 2, id: "x" } }) },
  { path: ".modu/specs/broken.json", text: "{坏的" },
  { path: ".modu/specs/dup.json", text: JSON.stringify({ version: 2, id: "home", root: "root", elements: {} }) },
]);
check("加载问题：坏 JSON 被收集", collected.issues.some((i) => i.file.endsWith("broken.json")), collected.issues);
check(
  "加载问题：MCP 提案包装层被识别并给出提示",
  collected.issues.some((i) => i.file.endsWith("proposal.json") && /提案文件/.test(i.reason) && /spec/.test(i.hint ?? "")),
  collected.issues,
);
check("加载问题：重复 id 被收集", collected.issues.some((i) => /重复/.test(i.reason)), collected.issues);
check("加载问题：合法文件仍被加载", collected.specs.length === 1 && collected.specs[0].id === "home", collected.specs);

const diff = diffSpecFiles([{ id: "home" }, { id: "new" }], ["home", "orders"]);
check("diff：新增项进入写入", diff.write.map((s) => s.id).includes("new"), diff.write);
check("diff：消失项进入删除", diff.remove.includes("orders"), diff.remove);
check("diff：保留项不误删", !diff.remove.includes("home"), diff.remove);

// ---- 7. project.json 解析容错（AppManifest 文件化）----
const { parseManifest } = await import(`${root}packages/core/src/apps/manifestFile.ts`);
const okManifest = parseManifest(JSON.stringify({ id: "demo-shop", title: "演示", features: ["pages"] }), "demo-shop");
check("manifest：id 匹配时可用", okManifest?.id === "demo-shop" && okManifest?.title === "演示", okManifest);
check("manifest：缺字段给安全默认", okManifest?.version === 1 && Array.isArray(okManifest?.resources?.include), okManifest);
const mismatch = parseManifest(JSON.stringify({ id: "other" }), "demo-shop");
check("manifest：id 不一致视为坏文件（防两项目串配置）", mismatch === undefined, mismatch);
check("manifest：非法 JSON 不抛错", parseManifest("{坏的", "demo-shop") === undefined);

// ---- 7b. 权限档位（auth-tiers.md：parseManifest 归一 + validateManifest 一致性）----
const { validateManifest } = await import(`${root}packages/core/src/apps/manifestFile.ts`);

check("manifest：auth 缺省归一为 org（向后兼容）", parseManifest(
  JSON.stringify({ id: "demo-shop", features: ["pages"] }),
  "demo-shop",
)?.auth === "org");
check("manifest：auth 非法值归一为 org（安全默认）", parseManifest(
  JSON.stringify({ id: "demo-shop", features: ["pages"], auth: "yolo" }),
  "demo-shop",
)?.auth === "org");
check("manifest：auth 三档合法值透传", (["none", "password", "org"] as const).every((tier) =>
  parseManifest(JSON.stringify({ id: "demo-shop", features: ["pages"], auth: tier }), "demo-shop")?.auth === tier,
));

const tierManifestOf = (auth, features) =>
  parseManifest(JSON.stringify({ id: "demo-shop", features, auth }), "demo-shop");

check("validateManifest：org 档零错误", validateManifest(tierManifestOf("org", ["pages", "system"])).errors.length === 0);
check("validateManifest：none 档含 system → error（系统管理不得匿名可达）", validateManifest(
  tierManifestOf("none", ["pages", "system"]),
).errors.some((item) => item.includes("system")));
check("validateManifest：none 档无 system → 通过", validateManifest(tierManifestOf("none", ["pages"])).errors.length === 0);
check("validateManifest：password 档含 org → error（该档无组织语义）", validateManifest(
  tierManifestOf("password", ["pages", "org"]),
).errors.some((item) => item.includes("org")));
check("validateManifest：password 档无 org → 通过", validateManifest(tierManifestOf("password", ["pages"])).errors.length === 0);

// ---- 7c. 业务时区（project.json#timeZone，enterprise-hardening.md §3）----
check("manifest：timeZone 透传（合法 IANA）", parseManifest(
  JSON.stringify({ id: "demo-shop", features: ["pages"], timeZone: "Asia/Shanghai" }),
  "demo-shop",
)?.timeZone === "Asia/Shanghai");
check("manifest：timeZone 空串/非字符串视为未配置（回进程本地，不猜时区）", (() => {
  const blank = parseManifest(JSON.stringify({ id: "demo-shop", features: ["pages"], timeZone: "  " }), "demo-shop");
  const notString = parseManifest(JSON.stringify({ id: "demo-shop", features: ["pages"], timeZone: 8 }), "demo-shop");
  return blank?.timeZone === undefined && notString?.timeZone === undefined;
})());
check("validateManifest：timeZone 非法 → error（写错只让今天悄悄差一天，必须拦住）", validateManifest(
  parseManifest(JSON.stringify({ id: "demo-shop", features: ["pages"], timeZone: "Mars/Olympus" }), "demo-shop"),
).errors.some((item) => item.includes("timeZone")));
check("validateManifest：timeZone 合法 → 零错误", validateManifest(
  parseManifest(JSON.stringify({ id: "demo-shop", features: ["pages"], timeZone: "Asia/Shanghai" }), "demo-shop"),
).errors.length === 0);

// ---- feature 清单校验（platform-feature-modules.md §3.3）----
const ALL_BUILTIN = ["dashboard", "org", "pages", "system", "datasources", "iam", "ai", "workspace", "explorer", "builder", "menu", "permissions", "playground", "handbook"];
check(
  "validateManifest：14 个内置 feature 全部已编入（无 FEATURE_* 错误）",
  validateManifest(tierManifestOf("org", ALL_BUILTIN)).errors.length === 0,
);
check(
  "validateManifest：未知 feature → FEATURE_UNKNOWN（从前静默忽略）",
  validateManifest(tierManifestOf("org", ["pages", "print2"])).errors.some((item) => item.includes("FEATURE_UNKNOWN")),
);
check(
  "validateManifest：已规划未编入 → FEATURE_NOT_BUILT（写了以为生效 = 最坏的静默失败）",
  validateManifest(tierManifestOf("org", ["pages", "print"])).errors.some((item) => item.includes("FEATURE_NOT_BUILT")),
);
check(
  "registry：14 个内置 feature 已注册且无重复",
  listFeatures().length === 14 && new Set(listFeatures().map((feature) => feature.id)).size === 14,
);
check("validateManifest：none 档未只读 → warning（匿名部署提醒）", validateManifest(
  tierManifestOf("none", ["pages"]),
).warnings.length > 0);
check("scaffold：新项目显式写 auth（默认 org）", buildProjectManifest({ id: "demo-shop", title: "x" }).auth === "org");
check("scaffold：创建入参可指定档位", buildProjectManifest({ id: "demo-shop", title: "x", auth: "none" }).auth === "none");

// ---- 8. WorkspaceConfigSource：真实加载/写回（内存假 Port）----
const { WorkspaceConfigSource } = await import(`${root}packages/core/src/config/workspaceSource.ts`);

function fakePort(initial) {
  const files = new Map(Object.entries(initial));
  return {
    files,
    async connect() { return null; },
    async create() { return null; },
    async open() { return null; },
    async restore() { return null; },
    disconnect() {},
    async listModu() {
      const tree = [];
      const dirs = new Map();
      for (const [path, text] of files) {
        if (text === "") continue;
        const parts = path.split("/");
        let prefix = "";
        for (let i = 0; i < parts.length - 1; i += 1) {
          prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
          if (!dirs.has(prefix)) dirs.set(prefix, []);
        }
      }
      for (const [path, text] of files) {
        if (text === "") continue;
        tree.push({ path, name: path.split("/").pop(), isDirectory: false });
      }
      return tree.sort((a, b) => a.path.localeCompare(b.path));
    },
    async readFile(_project, path) { return files.get(path); },
    async writeFile(_project, path, content) { files.set(path, content); },
  };
}

const fake = fakePort({
  ".modu/project.json": JSON.stringify({ id: "demo-shop", title: "演示商城" }),
  ".modu/specs/home.json": JSON.stringify({ id: "home", title: "首页", app: "demo-shop", version: 2 }),
  ".modu/specs/orders.json": JSON.stringify({ id: "orders", title: "订单", app: "demo-shop", version: 2 }),
  ".modu/menus.json": JSON.stringify([{ id: "m1", label: "首页" }]),
});
const source = new WorkspaceConfigSource({ id: "demo-shop", rootName: "modu-demo", handle: null }, fake, "demo-shop");
const loadResult = await source.loadFromProject();
check("加载：读到 2 个页面", loadResult.specs === 2, loadResult);
check("加载：pages 聚合自 specs/*.json", (source.read("pages") || []).map((s) => s.id).join(",") === "home,orders");
check("加载：menus 从单文件读入", Array.isArray(source.read("menus")) && source.read("menus").length === 1);
check("加载：iam 在无 iam.json 时返回 undefined（交回 store 种子）", source.read("iam") === undefined);

// 改一页 → 只写回该文件；删一页 → 文件被清空
source.write("pages", [
  { id: "home", title: "首页（改）", app: "demo-shop", version: 2 },
  { id: "orders", title: "订单", app: "demo-shop", version: 2 },
]);
await new Promise((r) => setTimeout(r, 50));
check(
  "写回：改标题落到 specs/home.json",
  JSON.parse(fake.files.get(".modu/specs/home.json")).title === "首页（改）",
  fake.files.get(".modu/specs/home.json"),
);
check("写回：未改的 orders 内容不变", JSON.parse(fake.files.get(".modu/specs/orders.json")).title === "订单");

source.write("pages", [{ id: "home", title: "首页（改）", app: "demo-shop", version: 2 }]);
await new Promise((r) => setTimeout(r, 50));
check("删除：orders 文件被清空（不动磁盘删除，置空）", fake.files.get(".modu/specs/orders.json") === "", fake.files.get(".modu/specs/orders.json"));

// ---- 8.0.5 models + logic 四键的 round-trip（2026-10-31 修复的回归锁）----
// 曾有 bug：FILE_NAMES 漏了这五个键 → 写通道通（persist 通用）但读回断（loadFromProject 不加载），
// 表现成「models.json/rules.json 写了就是死文件」。这里锁死「写 → 重建 source → 读回」全链路。
const roundTripPort = fakePort({
  ".modu/project.json": JSON.stringify({ id: "demo-shop", title: "演示商城" }),
  ".modu/models.json": JSON.stringify([{ version: 1, id: "order", table: "orders", title: "订单", columns: [{ name: "code", type: "string" }] }]),
  ".modu/rules.json": JSON.stringify([{ id: "r1", title: "规则一" }]),
  ".modu/machines.json": JSON.stringify([{ id: "m1", title: "状态机一" }]),
  ".modu/commands.json": JSON.stringify([{ id: "c1", title: "命令一" }]),
  ".modu/integrations.json": JSON.stringify([{ id: "i1", title: "集成一" }]),
  // 主题（theming.md）：项目模式的主题也走这条读通道（FILE_NAMES 漏键 = 写了读不回）
  ".modu/theme.json": JSON.stringify({ version: 1, preset: "cyan", radius: 10, brand: { name: "项目主题" } }),
});
const roundTripSource = new WorkspaceConfigSource(
  { id: "demo-shop", rootName: "modu-demo", handle: null },
  roundTripPort,
  "demo-shop",
);
const roundTripLoad = await roundTripSource.loadFromProject();
check(
  "五键读回：models.json 被加载（死文件修复）",
  Array.isArray(roundTripSource.read("models")) && roundTripSource.read("models").length === 1 && roundTripSource.read("models")[0].table === "orders",
  roundTripSource.read("models"),
);
check(
  "五键读回：rules/machines/commands/integrations 全部被加载",
  ["rules", "machines", "commands", "integrations"].every(
    (name) => Array.isArray(roundTripSource.read(name)) && roundTripSource.read(name).length === 1,
  ),
  {
    rules: roundTripSource.read("rules"),
    machines: roundTripSource.read("machines"),
    commands: roundTripSource.read("commands"),
    integrations: roundTripSource.read("integrations"),
  },
);
check(
  "主题读回：theme.json 被加载（FILE_NAMES 漏键会让主题成死文件）",
  roundTripSource.read("theme")?.preset === "cyan" && roundTripSource.read("theme")?.brand?.name === "项目主题",
  roundTripSource.read("theme"),
);
// 写 → 重建 source → 读回（模拟「改完刷新页面」）
roundTripSource.write("models", [{ version: 1, id: "order", table: "orders", title: "订单（改）", columns: [{ name: "code", type: "string" }, { name: "amount", type: "number" }] }]);
roundTripSource.write("rules", [{ id: "r2", title: "规则二" }]);
roundTripSource.write("theme", { version: 1, preset: "violet", density: "compact" });
await new Promise((r) => setTimeout(r, 50));
check(
  "主题写回：theme.json 落盘（studio 外观页的应用动作）",
  JSON.parse(roundTripPort.files.get(".modu/theme.json")).preset === "violet",
  roundTripPort.files.get(".modu/theme.json"),
);
check(
  "五键写回：models.json 落盘",
  JSON.parse(roundTripPort.files.get(".modu/models.json")).length === 1 && JSON.parse(roundTripPort.files.get(".modu/models.json"))[0].columns.length === 2,
  roundTripPort.files.get(".modu/models.json"),
);
const roundTripSource2 = new WorkspaceConfigSource(
  { id: "demo-shop", rootName: "modu-demo", handle: null },
  roundTripPort,
  "demo-shop",
);
await roundTripSource2.loadFromProject();
check(
  "五键 round-trip：重建 source 后 models 读到新值（写不再变死文件）",
  roundTripSource2.read("models")[0].title === "订单（改）",
  roundTripSource2.read("models"),
);
check(
  "五键 round-trip：重建 source 后 rules 读到新值",
  roundTripSource2.read("rules")[0].id === "r2",
  roundTripSource2.read("rules"),
);
// workspaceSource 源码回归锁：FILE_NAMES 必须显式含这五个键（防未来再被「精简」掉）
const workspaceSourceText = readFileSync(
  new URL("../packages/core/src/config/workspaceSource.ts", import.meta.url).pathname,
  "utf8",
);
check(
  "回归锁：FILE_NAMES 显式声明 models / rules / machines / commands / integrations",
  /FILE_NAMES/.test(workspaceSourceText) && ["models", "rules", "machines", "commands", "integrations"].every((name) =>
    new RegExp(`"${name}"`).test(workspaceSourceText.split("LOCAL_ONLY")[0]),
  ),
);

// ---- 8.1 iam 接管：授权数据进文件、口令/会话留本地键（studio-scope.md §1b 凭据模型）----
const { splitIamState, mergeIamState, sanitizeIamAuth, iamAuthHasCredentials } = await import(
  `${root}packages/core/src/iam/projectFile.ts`
);
const { seedIamState: seedIamForFile } = await import(`${root}packages/core/src/iam/seed.ts`);

const iamSeed = seedIamForFile();
// 摘要为 argon2id（随机盐，不可重算复得）：拆分/合并断言一律以种子里实际落下的摘要为准
const adminSeedHash = iamSeed.users.find((user) => user.id === "user_admin")!.passwordHash;
const iamSplit = splitIamState(iamSeed);
check("iam 拆分：授权文件不含 passwordHash / session", !iamAuthHasCredentials(iamSplit.auth));
check(
  "iam 拆分：口令摘要按 userId 收进本地凭据",
  iamSplit.credentials["user_admin"] === adminSeedHash,
);
const iamRoundTrip = mergeIamState(iamSplit.auth, iamSplit.credentials, iamSplit.session);
check(
  "iam 合并：round-trip 与原状态一致（口令逐一对上，其余段相等）",
  iamSeed.users.every(
    (user) =>
      iamRoundTrip.users.find((item) => item.id === user.id)?.passwordHash === user.passwordHash,
  ) &&
    JSON.stringify(iamRoundTrip.roles) === JSON.stringify(iamSeed.roles) &&
    JSON.stringify(iamRoundTrip.userRoles) === JSON.stringify(iamSeed.userRoles) &&
    JSON.stringify(iamRoundTrip.orgs) === JSON.stringify(iamSeed.orgs) &&
    JSON.stringify(iamRoundTrip.rolePermissions) === JSON.stringify(iamSeed.rolePermissions),
);
check(
  "iam 合并：无本机凭据的用户 passwordHash 置空（登录侧判空走测试直登）",
  mergeIamState(iamSplit.auth, undefined, undefined).users[0].passwordHash === "",
);

const iamLocalStore = new Map();
const iamFallback = {
  kind: "memory",
  appId: "demo-shop",
  read: (name) => iamLocalStore.get(name),
  write: (name, value) => iamLocalStore.set(name, value),
  remove: (name) => iamLocalStore.delete(name),
  keys: () => [...iamLocalStore.keys()],
};
const iamPort = fakePort({
  ".modu/project.json": JSON.stringify({ id: "demo-shop", title: "演示商城" }),
});
const iamSource = new WorkspaceConfigSource(
  { id: "demo-shop", rootName: "modu-demo", handle: null },
  iamPort,
  "demo-shop",
  iamFallback,
);
const iamWithSession = { ...iamSeed, session: { userId: "user_admin", loginAt: 123 } };
iamSource.write("iam", iamWithSession);
await new Promise((r) => setTimeout(r, 50));
const iamFileText = iamPort.files.get(".modu/iam.json");
check("iam 写回：.modu/iam.json 落盘", typeof iamFileText === "string", [...iamPort.files.keys()]);
check(
  "iam 写回：文件里没有 passwordHash / session（凭据纪律，写前拆分）",
  typeof iamFileText === "string" && !iamAuthHasCredentials(JSON.parse(iamFileText)),
);
check(
  "iam 写回：口令摘要与会话落本地键（绝不进项目目录）",
  iamLocalStore.get("iam-credentials")?.["user_admin"] === adminSeedHash &&
    iamLocalStore.get("iam-session")?.userId === "user_admin",
);
const iamReadBack = iamSource.read("iam");
check(
  "iam 读回：合并出完整运行态（口令+会话），store 零感知",
  iamReadBack?.users.find((user) => user.id === "user_admin")?.passwordHash ===
    adminSeedHash && iamReadBack?.session?.userId === "user_admin",
);

// 防御：手编/旧工具把 passwordHash 写进 iam.json → 剥离 + 说出来，而不是拒收
const iamClean = JSON.parse(iamFileText);
iamPort.files.set(
  ".modu/iam.json",
  JSON.stringify({
    ...iamClean,
    users: [
      {
        id: "u_dirty",
        username: "dirty",
        passwordHash: "fnv1a$deadbeef",
        nickname: "脏数据",
        status: "active",
        createdAt: 1,
        updatedAt: 1,
      },
      ...iamClean.users,
    ],
  }),
);
const dirtySource = new WorkspaceConfigSource(
  { id: "demo-shop", rootName: "modu-demo", handle: null },
  iamPort,
  "demo-shop",
  iamFallback,
);
const dirtyLoad = await dirtySource.loadFromProject();
check("iam 防御：混入 passwordHash 的文件仍可加载（剥离而非拒收）", dirtyLoad.loaded.includes("iam"));
check(
  "iam 防御：剥离动作进 loadIssues（不静默）",
  dirtySource
    .loadIssues()
    .some((issue) => issue.file === ".modu/iam.json" && /passwordHash/.test(issue.reason)),
);
check(
  "iam 防御：读回的内存状态不含脏哈希",
  dirtySource.read("iam")?.users.find((user) => user.id === "u_dirty")?.passwordHash === "",
);

// 形状校验（坏文件要说话，不静默跳过）
check("iam 形状：缺 version 报问题", sanitizeIamAuth({ users: [] }).problem !== undefined);
check(
  "iam 形状：users 项缺 username 报问题",
  sanitizeIamAuth({ version: 1, users: [{ id: "u1" }] }).problem !== undefined,
);

// ---- 9. 接管已有项目（CLI ↔ studio 的接缝）----
// 这条断言守的是「CLI 建的项目 studio 能看到」：connect() 必须读 project.json 并登记清单。
const fsaSource = readFileSync(`${root}packages/core/src/workspace/fsa.ts`, "utf8");
const storeSource = readFileSync(`${root}packages/core/src/workspace/store.ts`, "utf8");

check(
  "connect() 会读 project.json 取项目 id（而不是假定目录名）",
  fsaSource.includes("readManifestId") && fsaSource.includes('".modu/project.json"'),
);
check(
  "connect() 会把项目登记进清单（upsertProject）",
  fsaSource.includes("upsertProject({"),
);
check(
  "connect() 会设为当前项目（setCurrentProjectId）",
  fsaSource.includes("setCurrentProjectId("),
);
check(
  "登记后清单会刷新（store 有 revision 机制）",
  storeSource.includes("revision") && storeSource.includes("bumpRevision"),
);
check(
  "非 modu 目录会被明确拒绝（避免静默连接空目录）",
  fsaSource.includes("不是 modu 项目"),
);

// ---- 运行态目录不进版本库（凭据纪律的仓库层形态）----
//
// 为什么这条必须进契约：`.modu/.data/` 是 PGlite 的 dataDir，里面有
// `modu_auth_credential`（口令摘要）与审计日志。它一旦被提交，
// 凭据摘要与审计历史就永久进了版本库——而 `.gitignore` 里**根目录的 `/.modu/`
// 对 `examples/*/.modu/` 与各项目目录无效**（行首斜杠只匹配仓库根）。
// 这个洞真实存在过：`examples/water-quality/.modu/.data/` 曾出现在 git 待提交列表里。
const projectGitignore = skeleton.files[".gitignore"] ?? "";
for (const dir of [".modu/.data/", ".modu/.backup/", ".modu/audit/", ".modu/apps.state.json"]) {
  check(`scaffold：.gitignore 忽略运行态 ${dir}`, projectGitignore.includes(dir), projectGitignore.slice(0, 400));
}
check(
  "scaffold：.gitignore 不忽略配置文件（project.json / specs）",
  !/\.modu\/\s*$/m.test(projectGitignore) && !projectGitignore.includes(".modu/project.json"),
  projectGitignore.slice(0, 400),
);

const repoGitignore = readFileSync(`${root}.gitignore`, "utf8");
for (const pattern of ["**/.modu/.data/", "**/.modu/.backup/", "**/.modu/audit/"]) {
  check(`仓库 .gitignore 覆盖**所有项目**运行态 ${pattern}`, repoGitignore.includes(pattern), pattern);
}

// ---- 汇总 ----
console.log(`\n${"─".repeat(60)}`);
if (failed === 0) {
  console.log(`✓ 工作区骨架：${passed} 项全部通过`);
} else {
  console.log(`✗ 工作区骨架：${passed} 通过 / ${failed} 失败`);
  for (const name of failures) console.log(`   - ${name}`);
  process.exitCode = 1;
}
