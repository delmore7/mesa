/**
 * 架构边界检查：把「统一又独立」翻译成可执行的依赖规则。
 *
 *   node scripts/check-boundaries.mjs           # 报告（不阻断）
 *   node scripts/check-boundaries.mjs --strict  # 有违规即退出码 1（用于 CI）
 *
 * 目标分层（当前目录 → 目标目录，重构时按此搬迁）：
 *   shell    src/app, src/main.tsx           可依赖一切
 *   features src/pages                       → src/features/*
 *   core     src/{router,components,lowcode,catalog,postgrest,permission,micro}
 *   adapters src/supabase                    → src/adapters/*
 *
 * 规则（独立性不变量）：
 *   R1 core 不得依赖 adapters        —— 数据源 SDK 必须关在 adapter 里，换数据源不用改内核
 *   R2 adapters 不得依赖 features    —— adapter 不认识业务
 *   R3 features 不得依赖 shell       —— 业务页面不知道自己被谁装载（可独立运行）
 *   R4 外部 SDK 只允许出现在 adapter —— @supabase/* / @refinedev/supabase / casbin 不得渗入 core
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
// monorepo：内核在 packages/core/src，两端在 modu-studio/src / modu-workbench/src
const srcDir = path.join(root, "packages", "core", "src");
const strict = process.argv.includes("--strict");

const LAYERS = [
  { name: "shell", pattern: /^src\/app\// },
  // 业务页（含 refine 物料）作为 feature 层
  { name: "features", pattern: /^src\/pages\// },
  { name: "adapters", pattern: /^src\/supabase\// },
  {
    name: "core",
    pattern:
      /^src\/(router|components|lowcode|catalog|postgrest|permission|micro|spec|config|apps|iam|surface|security|system)\//,
  },
];

/** 第三方 SDK 白名单：key = 包名匹配，value = 允许出现的目录前缀 */
const SDK_ALLOW = [
  { test: /^@supabase\//, allow: ["src/supabase/"] },
  { test: /^@refinedev\/supabase$/, allow: ["src/supabase/"] },
  { test: /^casbin$/, allow: ["src/permission/", "src/polyfills/"] },
  // PGlite = modu **自有库**的嵌入式引擎（不是数据源 SDK）。
  // N 卡 R2-A 之后浏览器侧不再持有数据库（`system/db.ts` 与 `idb://` 通道已删除），
  // 所以 core 里**没有**合法落点：开发态由服务端 `projectDb.ts` 打开，契约测试在
  // `scripts/` 里自己建 `memory://` 实例。留空是刻意的——想再加回来必须先改这一行。
  { test: /^@electric-sql\/pglite$/, allow: [] },
];

const RULES = [
  {
    id: "R1",
    desc: "core 不得依赖 adapters（数据源 SDK 必须关在 adapter 内）",
    from: ["core"],
    to: ["adapters"],
  },
  {
    id: "R2",
    desc: "adapters 不得依赖 features（adapter 不认识业务）",
    from: ["adapters"],
    to: ["features"],
  },
  {
    id: "R5",
    desc: "core 不得依赖 features（内核不认识业务页面；物料扩展应由 feature 注册）",
    from: ["core"],
    to: ["features"],
  },
  {
    id: "R3",
    desc: "features 不得依赖 shell（业务页面不知道自己被谁装载）",
    from: ["features"],
    to: ["shell"],
  },
];

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...walk(full));
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full);
  }
  return out;
}

function layerOf(relative) {
  // 规则里的 pattern 以 `src/` 开头（历史写法）；这里把 monorepo 前缀剥掉再匹配，
  // 这样规则本身保持"相对内核 src 根"的直观语义。
  const normalized = relative.replace(/^packages\/core\//, "");
  return LAYERS.find((layer) => layer.pattern.test(normalized))?.name ?? "other";
}

function importsOf(source) {
  /*
   * 必须在**行首**匹配 import/export：否则 SQL 字符串里的
   * `... from "modu_app"."table" ...` 会被当成 `from "modu_app"` 的 import，
   * 报出「第三方依赖 modu_app」这种假违规（踩过：seed.ts 的模板串）。
   */
  const specifiers = [];
  const patterns = [
    /^\s*import\s+(?:type\s+)?[^'"]*?from\s+['"]([^'"]+)['"]/gm,
    /^\s*import\s*\(\s*['"]([^'"]+)['"]\s*\)/gm,
    /^\s*export\s+(?:type\s+)?[^'"]*?from\s+['"]([^'"]+)['"]/gm,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) specifiers.push(match[1]);
  }
  return specifiers;
}

function resolveRelative(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const relative = path.relative(root, base).split(path.sep).join("/");
  return relative.replace(/\.(ts|tsx)$/, "");
}

const violations = [];
const sdkViolations = [];
const fanIn = new Map();

const files = walk(srcDir).map((full) => ({
  full,
  relative: path.relative(root, full).split(path.sep).join("/"),
}));

const layerIndex = new Map(files.map((file) => [file.relative, layerOf(file.relative)]));

for (const file of files) {
  const source = readFileSync(file.full, "utf8");
  const fromLayer = layerIndex.get(file.relative);

  for (const specifier of importsOf(source)) {
    if (specifier.startsWith(".")) {
      const resolved = resolveRelative(file.full, specifier);
      const target = [...layerIndex.entries()].find(([relative]) => {
        const normalized = relative.replace(/\.(ts|tsx)$/, "");
        return normalized === resolved || normalized.startsWith(`${resolved}/`);
      });
      const toLayer = target ? target[1] : "other";

      if (target) {
        fanIn.set(target[0], (fanIn.get(target[0]) ?? 0) + 1);
      }

      for (const rule of RULES) {
        if (rule.from.includes(fromLayer) && rule.to.includes(toLayer)) {
          violations.push({
            rule: rule.id,
            desc: rule.desc,
            file: file.relative,
            target: target?.[0] ?? resolved,
          });
        }
      }
      continue;
    }

    for (const sdk of SDK_ALLOW) {
      if (!sdk.test.test(specifier)) continue;
      const normalizedFile = file.relative.replace(/^packages\/core\//, "");
      const allowed = sdk.allow.some((prefix) => normalizedFile.startsWith(prefix));
      if (!allowed) {
        sdkViolations.push({ file: file.relative, specifier });
      }
    }
  }
}

function report(title, items, format) {
  console.log(`\n=== ${title}：${items.length} 处 ===`);
  for (const item of items.slice(0, 25)) console.log(`  - ${format(item)}`);
  if (items.length > 25) console.log(`  … 其余 ${items.length - 25} 处省略`);
}

// ---------------------------------------------------------------- R9：物料层的 UI 依赖唯一出口
//
// 契约层早就干净（R7），但泄漏全在实现层：10 个物料文件各自 `from "antd"`，
// 「整体换 UI 库」就得改 10 个文件。收口到 materials/ui.ts 后只改一处。
// refine 是数据层（useList/dataProvider），不属于「UI 库」；它由 R8 管领域层
const UI_LIB_ANY_RE = /^(antd(\/|$)|@ant-design\/|echarts(\/|$)|dayjs$)/;
const MATERIALS_PREFIX = "packages/core/src/spec/materials/";
const UI_HUB_FILES = new Set([
  "packages/core/src/spec/materials/ui.ts",   // 转引出口
  "packages/core/src/spec/materials/kit.tsx", // 共享组件（换库时一起改）
  "packages/core/src/spec/materials/chartAdapter.ts", // ECharts 适配层（换图表库只改这里）
]);
const r9Violations = [];

// ---------------------------------------------------------------- R7/R8：可替换性的两条护栏
//
// 为什么是这两条：契约层一旦漏进第三方类型（例如把 antd 的 ColumnsType 写进 props），
// 「以后整体换 UI 库」的窗口就悄悄关掉了；领域层一旦 import antd，服务端就得跟着装 UI 栈。
// 两者都是静默劣化，不是报错，所以必须由门禁盯。

/** R7：契约层只允许相对 import 与 zod（props 必须是纯 JSON 词汇） */
const CONTRACTS_PREFIX = "packages/core/src/spec/contracts/";
const R7_ALLOW = new Set(["zod"]);
const r7Violations = [];

/** R8：领域层不得 import UI 库（这些层要在 server 与 Node 校验里被 import） */
const UI_LIB_RE = /^(antd|@ant-design\/|echarts(\/|$)|@refinedev\/|dayjs$)/;
const DOMAIN_PREFIXES = [
  "packages/core/src/logic/",
  "packages/core/src/models/",
  "packages/core/src/iam/",
  "packages/core/src/mbel/",
  "packages/core/src/system/",
  "packages/core/src/apps/",
  "packages/core/src/workspace/",
  "packages/core/src/features/",
];
const r8Violations = [];

for (const file of files) {
  const source = readFileSync(file.full, "utf8");
  const isMaterial = file.relative.startsWith(MATERIALS_PREFIX);
  if (isMaterial && !UI_HUB_FILES.has(file.relative)) {
    for (const specifier of importsOf(source)) {
      if (UI_LIB_ANY_RE.test(specifier)) r9Violations.push({ file: file.relative, specifier });
    }
  }
  const isContracts = file.relative.startsWith(CONTRACTS_PREFIX);
  const isDomain = DOMAIN_PREFIXES.some((prefix) => file.relative.startsWith(prefix));
  if (!isContracts && !isDomain) continue;
  for (const specifier of importsOf(source)) {
    if (specifier.startsWith(".") || specifier.startsWith("node:")) continue;
    if (isContracts && !R7_ALLOW.has(specifier)) {
      r7Violations.push({ file: file.relative, specifier });
    }
    if (isDomain && UI_LIB_RE.test(specifier)) {
      r8Violations.push({ file: file.relative, specifier });
    }
  }
}

// ---------------------------------------------------------------- R6：server 只复用 core 的纯模块子集
//
// modu-server 直接 import @modu/core 的「纯模块子集」（不抽独立包，边界靠本白名单守，
// business-logic.md §8.5.4）：
//   R6a  server 的 @modu/core import 只允许落在 CORE_SERVER_SAFE 白名单内；
//   R6b  白名单内每个模块零第三方依赖（type-only import 会被 TS 擦除，不计）。
// 升级触发条件（改抽独立包）：server 需独立发版 / 白名单 >15 模块 / 出现第二个非前端消费方。

const CORE_SERVER_SAFE = [
  "packages/core/src/spec/expr.ts",
  "packages/core/src/spec/types.ts",
  "packages/core/src/spec/signals.ts",
  // 保存视图 v1（localStorage/内存偏好）：零第三方依赖，页面 runtime 直接用。
  "packages/core/src/spec/prefs.ts",
  // CSV 导出纯函数（P2）：零第三方依赖，页面 runtime 直接用。
  "packages/core/src/spec/export.ts",
  // 表尾汇总纯函数（P2）：零第三方依赖。
  "packages/core/src/spec/summary.ts",
  "packages/core/src/spec/presets.ts",
  "packages/core/src/iam/model.ts",
  // enterprise-hardening.md §1：数据范围条件适配器 + IAM 项目文件形态（纯 TS，探针验零第三方依赖）
  "packages/core/src/iam/scopeConditions.ts",
  "packages/core/src/iam/projectFile.ts",
  // 骨架 service 的口令强度校验与摘要工具（P5 口令硬化：argon2id，白名单唯一依赖例外见 R6B_ALLOWED_DEPS）
  "packages/core/src/security/password.ts",
  // license 验签 M1：实现住 packages/contracts/src/license/（纯 node:crypto，零第三方依赖），
  // core 的 trust.ts 只是过渡 re-export；server 的 licenseCli/licenseApi/main 验签链经它消费实现。
  // 三个文件一起进闭包——只放 re-export 会让 R6b 判「相对 import 越出闭包」。
  "packages/core/src/license/trust.ts",
  "packages/contracts/src/license/trust.ts",
  "packages/contracts/src/license/verify.ts",
  "packages/core/src/system/spec.ts",
  "packages/core/src/system/types.ts",
  // N 卡 R0/R1：system.json 的「陈旧全量拷贝」剥离（纯函数）+ 骨架表 DDL（纯字符串）。
  // 两者都零第三方依赖：diff.ts 只 import 同目录 spec.ts，schema.ts 无 import。
  // server 需要它们做两件事：`modu check` 的 system 分节、serve 启动时增量建 `modu_sys_*`。
  "packages/core/src/system/diff.ts",
  "packages/core/src/system/schema.ts",
  "packages/core/src/config/keys.ts",
  // business-logic v2：MBEL 求值内核（零第三方依赖；store.ts 依赖 react/configSource，
  // 是浏览器持久化层，**不在**白名单——server 直接消费 LogicBundle）
  "packages/core/src/mbel/",
  "packages/core/src/logic/types.ts",
  "packages/core/src/logic/merge.ts",
  "packages/core/src/logic/validate.ts",
  // 定义期数值 lint（mbel-numeric-review-feedback.md §3.1）：validate 的同源件，
  // 所以必须在白名单闭包里。只 import mbel/refs.ts 与 logic/types.ts（都零第三方依赖）。
  "packages/core/src/logic/lint.ts",
  "packages/core/src/logic/evaluate.ts",
  "packages/core/src/logic/machine.ts",
  "packages/core/src/logic/command.ts",
  "packages/core/src/logic/refs.ts",
  "packages/core/src/logic/diff.ts",
  // 号码模板解析（编号规则 / 序号管理）：纯函数、零 import。命令执行、设计期校验与
  // 页面示例预览共用这一份实现——三者只要分叉，就会出现「页面示例和实际发号不一致」
  // 或「校验放行但运行期渲染不出来」。server 侧的发号步骤直接依赖它，故进白名单。
  "packages/core/src/logic/numbering.ts",
  // 日期格式化（P1）：纯函数、零第三方依赖；命令执行、页面 $computed 与调度 $today 共用。
  "packages/core/src/logic/dateFormat.ts",
  // 手动自动化 DSL（P3）：纯类型/校验，零第三方依赖。
  "packages/core/src/logic/automations.ts",
  // 审批 DSL（P3）：纯类型/校验，零第三方依赖。
  "packages/core/src/logic/approvals.ts",
  // 重复任务模板（P3）：纯类型/校验/模板展开，零第三方依赖。
  "packages/core/src/logic/recurrences.ts",
  // 审批代理（P3）：纯类型/校验，零第三方依赖。
  "packages/core/src/logic/delegations.ts",
  // 分析执行器 IR（B3）：MetricSpec/ChartSpec 纯数据+纯校验，零第三方依赖；
  // serve 装载与执行器共用同一份校验器（否则「校验放行但执行器拒」）。
  "packages/core/src/analytics/metrics.ts",
  // 绑定槽位注册表（P4）：从真实注册表派生，核心纯模块。
  "packages/core/src/bindings/registry.ts",
  // 数据包 v1 单一实现（任务卡 O 第 1 步）：仓库态 CLI、安装态 `modu pack` 动词与 MCP
  // pack_validate/apply 共用一份；相对依赖闭包只有 proposal/changeSet（已白名单）+ bindings/registry。
  "packages/core/src/pack/packOps.ts",
  "packages/core/src/pack/signature.ts",
  // 配方依赖图（S7）：packOps 的 `pack recipes` 图校验依赖，纯函数零第三方依赖。
  "packages/core/src/pack/recipe.ts",
  // 数据源 kind 元数据（纯数据；binding registry 从中派生）
  "packages/core/src/datasources/kinds.ts",
  // 项目模型 DSL（project-model-and-programmability.md §2）：纯数据 + 纯函数，
  // server 要用同一份模型把 modu_app.* 建成真表（否则命令只能写进通用 modu_cmd_entity，
  // 页面读的真表永远空——这正是「取数成功但界面不变」的根因）。
  // 两者均零第三方依赖：types.ts 无 import，migrate.ts 只 import 同目录 types.ts。
  "packages/core/src/models/types.ts",
  "packages/core/src/models/migrate.ts",
  // 种子文件形态（2026-11-20）：`{refresh, rows}` 与数组两种形态、以及「按表名自动重灌」
  // 的升级提示，core 与服务端必须同一份解析与同一份名单——两边各写一份就会再次出现
  // 「浏览器重灌、服务端不重灌」（旧名单已实证分叉）。本文件零 import、无 SQL 模板串。
  "packages/core/src/models/seedFile.ts",
  // models.json 文件形态（裸数组 / {models:[...]} 信封）：此前服务端四处手抄且口径互相矛盾
  // （serve 收信封、CLI 只收数组、种子遇信封静默当空），收敛为一份纯解析。零 import。
  "packages/core/src/models/modelFile.ts",
  // 活结构读取 / 迁移应用 / SchemaMeta 合成：readLiveSchema 的唯一实现（服务端曾维护一份
  // 逐行相同的 108 行拷贝，与 seedFile 的分叉警示同源）。相对 import 只有 types.ts /
  // migrate.ts（都在白名单内，闭包成立）；外部仅 type-only import（postgrest/types、
  // system/database），R6b 按 type-only 跳过。
  "packages/core/src/models/db.ts",
  // 数据源定义的可写 kind 白名单（`WRITABLE_DATA_SOURCE_KINDS`，铁律 2 v2.5）：
  // 驾驶舱矩阵要判「这个资源的 update 格能不能勾」，判据必须与 `dataProxy.write()` 同源。
  // 在这里再列一遍 mock/pglite/proxy 就是第二套事实——加一个 kind 时矩阵会安静地拒绝勾
  // 或安静地放开。operations.ts 零第三方依赖（唯一 import 是 `import type ./types.ts`，
  // 会被 TS 擦除，R6b 按 type-only 跳过）。
  "packages/core/src/datasources/operations.ts",
  "packages/core/src/datasources/connector.ts",
  // 系统骨架（N 卡 R2-A）：菜单/字典的不变式与服务端共用同一份实现。
  // 以前它们只能在浏览器跑（数据在 IndexedDB），现在服务端就是唯一执行者，
  // 因此必须进白名单——否则「规则一处实现」这条纪律会退化成「服务端再写一遍」。
  "packages/core/src/system/database.ts",
  "packages/core/src/system/repository.ts",
  "packages/core/src/system/service.ts",
  "packages/core/src/system/seed.ts",
  "packages/core/src/system/menu.ts",
  "packages/core/src/system/iamMigrate.ts",
  "packages/core/src/iam/projectFile.ts",
  // ChangeSet v1 信封与 `--target` 解析（N 卡 R2-B B3）：驾驶舱、CLI 应用器、契约测试
  // 必须用**同一份**状态机与路径校验，否则「端点说能批、应用器说状态不对」。
  // 两者零第三方依赖：changeSet.ts 只 import 同目录 diff.ts，target.ts 无 import。
  "packages/core/src/proposal/",
  // 驾驶舱六面的视图类型（纯类型 + 常量，无 import）：sidecar 产出、React 消费，
  // 类型放 core 才能让「后端少一个字段」在编译期就报错。
  "packages/core/src/cockpit/",
  // 骨架 service 的口令强度校验与摘要工具（P5 口令硬化：argon2id，白名单唯一依赖例外见 R6B_ALLOWED_DEPS）
  "packages/core/src/security/password.ts",
  // 注意：models/seed.ts **不在**白名单。它包含多行 SQL 模板串（R6b 的 import 正则会把
  // `from "modu_app"` 误判为第三方依赖）。服务端因此自己做列白名单校验（seedImport.ts），
  // 语义相同但不共享代码。
  // headless 交付态自检（modu check）：manifest / 数据源描述符 / 主题三个纯校验器。
  // 它们只 import 同目录纯类型，零第三方依赖（R6b 逐项验）。
  // 平台功能模块（platform-feature-modules.md §3）：server 侧的 check 要报
  // `FEATURE_UNKNOWN` / `FEATURE_NOT_BUILT`，`/health` 要列已编入清单——
  // 所以 registry（纯声明，react 只 type-only 引用）与 builtin（只注册声明）必须可被 server import。
  // 对外 REST 接口的形态校验（api.json）：纯函数，server 的 modu check 与 /v1 共用同一把尺。
  "packages/core/src/api/spec.ts",
  // OpenAPI 文档生成：纯函数（api.json + models → 文档），CLI/MCP/serve 共用一份。
  "packages/core/src/api/openapi.ts",
  "packages/core/src/features/registry.ts",
  "packages/core/src/features/builtin.ts",
  // `modu new`（newCli.ts）复用 studio 的同一份骨架模板：scaffold.ts 只做 JSON.stringify，
  // 唯一运行时 import 是 system/diff.ts（白名单内纯函数），其余全是 type-only。
  "packages/core/src/workspace/scaffold.ts",
  "packages/core/src/apps/manifestFile.ts",
  "packages/core/src/apps/types.ts",
  "packages/core/src/theme/spec.ts",
  "packages/core/src/theme/tokens.ts",
  // 菜单结构校验的唯一实现（配置台菜单管理 / MCP menu_replace / 提案应用器共用）。
  // 零第三方依赖：唯一 import 是 `import type ./menuStore.ts`（TS 擦除，R6b 按 type-only 跳过）。
  // 服务端要它是因为 `modu check` 与 `changeApply` 都得判 menus.json 的 id/kind/parentId——
  // 在这里再写一遍就是第三套口径（连 parentId 环检测都会抄漏）。
  "packages/core/src/lowcode/menuSchema.ts",
  // P1（2026-11-28）：菜单类型/校验已迁入 packages/contracts。contracts 是纯模块（相对 import、
  // 零第三方依赖），base 与 MESA Pro 共用同一份实现，故纳入 server-safe 白名单（R6b 闭包）。
  "packages/contracts/src/menu/menuTypes.ts",
  "packages/contracts/src/menu/menuSchema.ts",
  // P1（2026-11-28）：模型 DSL 类型/纯函数与 models.json 形态解析已迁入 contracts。
  "packages/contracts/src/model/types.ts",
  "packages/contracts/src/model/modelFile.ts",
  // P1（2026-11-28）：PageSpec 类型/判定、MBEL 函数定义类型、逻辑 DSL 类型/构造器、
  // 日期格式化已迁入 contracts。
  "packages/contracts/src/spec/types.ts",
  "packages/contracts/src/mbel/types.ts",
  "packages/contracts/src/logic/types.ts",
  "packages/contracts/src/logic/dateFormat.ts",
  // P1（2026-11-28）：数据源纯配置类型/校验已迁入 contracts；RegistryFactories 仍留 core。
  "packages/contracts/src/datasource/types.ts",
  "packages/contracts/src/datasource/operations.ts",
  // P1（2026-11-28）：license Ed25519 校验迁入 contracts（Node crypto）；server 经 core 过渡 re-export 使用。
  "packages/core/src/license/verify.ts",
  "packages/contracts/src/license/verify.ts",
  // P2（2026-11-28）：contract 版本握手（CLI `modu contract --json`）。
  "packages/core/src/contract/version.ts",
  "packages/contracts/src/version.ts",
  // L53（2026-11-14，cli-surface.md §14.1）：validate / test 研发动词进 server 载体——
  // 安装态跑「与浏览器同一 validateSpec」与 .modu/tests 不再回仓库。物料词表闭包
  // （catalog + contracts + refineContracts）与 DSL 测试执行器（dsltest/，runner 本就
  // 引 contracts）随之进白名单；仅 CLI 动词路径消费，serve 请求热路径不触。
  // zod 是 props 契约的表达语言，为 R6B 第二个依赖例外（argon2id 先例），逐文件显式列出。
  "packages/core/src/spec/catalog.ts",
  // 下钻路径纯函数：catalog 与 server 的 validate/build 共用；只运行期 import expr.ts，
  // 其余 analytics/metrics 与 types 均为 type-only（TS 擦除）。
  "packages/core/src/spec/drill.ts",
  "packages/core/src/spec/contracts/",
  "packages/core/src/pages/materials/refineContracts.ts",
  "packages/core/src/dsltest/",
  // 闭包收编：dsltest/runner 引 spec/runtime（页面层用例跑生产语义，第三方全是
  // type-only 被 TS 擦除）；contracts/embed 引 micro/embedHost（零 import 纯模块）。
  "packages/core/src/spec/runtime.ts",
  "packages/core/src/micro/embedHost.ts",
  // 闭包收编（business-logic.md §3.2.4）：spec/runtime 引 errors/messages 的
  // platformIssue 打标（反馈通道分界）——错误码→人话映射本就是单一源（纯零依赖，
  // R6b 逐项验），runtime 打标与 renderer 分流必须用同一份判定，不允许 runtime 另写一份。
  "packages/core/src/errors/messages.ts",
];

function isServerSafe(relative) {
  return CORE_SERVER_SAFE.some((entry) => (entry.endsWith("/") ? relative.startsWith(entry) : relative === entry));
}

/** @modu/core/x → packages/core/src/x（exports "./*": "./src/*"；裸路径按 .ts / index.ts 解析） */
function resolveCoreSpecifier(specifier) {
  const sub = specifier.replace(/^@modu\/core\//, "");
  const base = `packages/core/src/${sub}`;
  if (/\.(ts|tsx)$/.test(base)) return base;
  if (existsSync(path.join(root, `${base}.ts`))) return `${base}.ts`;
  if (existsSync(path.join(root, base, "index.ts"))) return `${base}/index.ts`;
  return `${base}.ts`;
}

function listSourceFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listSourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full);
  }
  return out;
}

const r6aViolations = [];
const r6bViolations = [];
const wasmViolations = [];

// R6a：扫描 modu-server/src 的 @modu/core import
for (const full of listSourceFiles(path.join(root, "modu-server", "src"))) {
  const relative = path.relative(root, full).split(path.sep).join("/");
  for (const specifier of importsOf(readFileSync(full, "utf8"))) {
    if (!specifier.startsWith("@modu/core")) continue;
    const resolved = resolveCoreSpecifier(specifier);
    if (!isServerSafe(resolved)) {
      r6aViolations.push({ file: relative, specifier, resolved });
    }
  }
}

// R6b：白名单模块零第三方依赖 + 相对 import 不出白名单（闭包）
//
// 例外登记表（逐项审批，不许顺手加）：每条都要写清「为什么这个模块必须破零依赖」。
// 目前唯一一条：password.ts 的 argon2id（P5 口令硬化，RFC 9106）。摘要算法自己实现
// 等于自造密码学，@noble/hashes 是纯 JS 可审计实现，安全性收益压过零依赖洁癖。
const R6B_ALLOWED_DEPS = {
  "packages/core/src/security/password.ts": ["@noble/hashes/argon2.js"],
  // L53：validate 载体闭包的 zod 例外（props 契约表达语言；argon2id 先例之后第二个）
  "packages/core/src/spec/catalog.ts": ["zod"],
  "packages/core/src/spec/contracts/data.ts": ["zod"],
  "packages/core/src/spec/contracts/nav.ts": ["zod"],
  "packages/core/src/spec/contracts/business.ts": ["zod"],
  "packages/core/src/spec/contracts/chart.ts": ["zod"],
  "packages/core/src/spec/contracts/embed.ts": ["zod"],
  // FlowDesigner 物料契约（设计器作为可编排元素）：与 Embed 同形态，props 用 zod 词汇。
  "packages/core/src/spec/contracts/flowDesigner.ts": ["zod"],
  "packages/core/src/spec/contracts/kit.ts": ["zod"],
  "packages/core/src/spec/contracts/action.ts": ["zod"],
  "packages/core/src/spec/contracts/layout.ts": ["zod"],
  "packages/core/src/spec/contracts/feedback.ts": ["zod"],
  // M7：看板/甘特的契约（与其它 contracts 同一形态：props 是 zod 词汇）
  "packages/core/src/spec/contracts/board.ts": ["zod"],
  // DrillNav 物料契约（下钻面包屑）：与其它 contracts 同一形态，props 用 zod 词汇。
  "packages/core/src/spec/contracts/drillNav.ts": ["zod"],
  "packages/core/src/pages/materials/refineContracts.ts": ["zod"],
  // cockpit 视图契约已迁 contracts；core 仅做纯类型/常量的单一出口（contracts 自身零第三方依赖）。
  "packages/core/src/cockpit/types.ts": ["@modu/contracts/cockpit/types"],
  "packages/core/src/logic/approvals.ts": ["@modu/contracts/approvals/types"],
  "packages/core/src/datasources/connector.ts": ["@modu/contracts/datasource/connector"],
};

const safeFiles = [];
for (const entry of CORE_SERVER_SAFE) {
  const full = path.join(root, entry);
  if (entry.endsWith("/") && existsSync(full)) safeFiles.push(...listSourceFiles(full).map((f) => ({
    full: f,
    relative: path.relative(root, f).split(path.sep).join("/"),
  })));
  else if (!entry.endsWith("/") && existsSync(full)) safeFiles.push({ full, relative: entry });
}
// 两侧都归一到「去扩展名」的路径再比对（import 相对解析后无 .ts 后缀）
const normalize = (p) => p.replace(/\.(ts|tsx)$/, "");
const safeRelative = new Set(safeFiles.map((f) => normalize(f.relative)));
const seenR6b = new Set();
for (const file of safeFiles) {
  const source = readFileSync(file.full, "utf8");
  // type-only import 会被 TS 擦除（react 等只出现在类型位置的依赖不算）
  const typeImports = new Set(
    [...source.matchAll(/import\s+type\s[^'"]*?from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]),
  );
  for (const specifier of importsOf(source)) {
    if (typeImports.has(specifier)) continue;
    const key = `${file.relative}→${specifier}`;
    if (seenR6b.has(key)) continue;
    if (specifier.startsWith(".")) {
      // §12.2：?url 显式资产导入是唯一允许的 wasm 引用方式（mbel/ 内的 seam 本身）
      if (/\.wasm\?url$/.test(specifier) && file.relative.startsWith("packages/core/src/mbel/")) continue;
      const resolved = normalize(
        path.relative(root, path.resolve(path.dirname(file.full), specifier)).split(path.sep).join("/"),
      );
      if (!safeRelative.has(resolved)) {
        seenR6b.add(key);
        r6bViolations.push({ file: file.relative, specifier, reason: "相对 import 越出白名单闭包" });
      }
      continue;
    }
    if (specifier.startsWith("node:")) continue;
    if ((R6B_ALLOWED_DEPS[file.relative] ?? []).includes(specifier)) continue;
    seenR6b.add(key);
    r6bViolations.push({ file: file.relative, specifier, reason: "第三方依赖（白名单模块必须零依赖）" });
  }
}

// wasm seam（§12.3）：`.wasm` 资产只允许出现在 src/mbel/vendor/，且必须用 ?url 显式导入；
// 全仓库禁止 `new URL('*.wasm', import.meta.url)`（PGlite 被 Vite 预打包搞坏资产路径的同一坑）。
// 注释先剥掉再检查——禁令描述本身写在文档注释里不应误报。
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'])\/\/[^\n]*/g, (m, prefix) => prefix + " ".repeat(m.length - prefix.length));
}
const wasmScanRoots = ["packages/core/src", "modu-studio/src", "modu-workbench/src", "modu-server/src"];
for (const scanRoot of wasmScanRoots) {
  for (const full of listSourceFiles(path.join(root, scanRoot))) {
    const relative = path.relative(root, full).split(path.sep).join("/");
    const source = stripComments(readFileSync(full, "utf8"));
    if (/new\s+URL\(\s*['"`][^'"`]*\.wasm/.test(source)) {
      wasmViolations.push({ file: relative, reason: "禁止 new URL(*.wasm) 定位资产（§12.2，用 ?url 显式导入）" });
    }
    for (const specifier of importsOf(source)) {
      if (/\.wasm(\?|$)/.test(specifier) && !relative.startsWith("packages/core/src/mbel/")) {
        wasmViolations.push({ file: relative, specifier, reason: ".wasm 资产只允许出现在 src/mbel/" });
      }
    }
  }
}

console.log("架构边界检查（src/**）");
for (const layer of LAYERS) {
  const count = files.filter((file) => layerIndex.get(file.relative) === layer.name).length;
  console.log(`  ${layer.name.padEnd(9)} ${count} 个文件`);
}

report("R1～R3 违规", violations, (v) => `[${v.rule}] ${v.file} → ${v.target}`);
report("R4 外部 SDK 渗入 core", sdkViolations, (v) => `${v.file} → ${v.specifier}`);
report("R6a server 越出 CORE_SERVER_SAFE 白名单", r6aViolations, (v) => `${v.file} → ${v.specifier}（解析为 ${v.resolved}）`);
report("R6b 白名单模块依赖纪律", r6bViolations, (v) => `${v.file} → ${v.specifier}（${v.reason}）`);
report("wasm seam（§12.3）", wasmViolations, (v) => `${v.file} → ${v.reason}${v.specifier ? `（${v.specifier}）` : ""}`);
report("R7 契约层渗入第三方（应只有相对 import 与 zod）", r7Violations, (v) => `${v.file} → ${v.specifier}`);
report("R8 领域层渗入 UI 库", r8Violations, (v) => `${v.file} → ${v.specifier}`);
report("R9 物料层绕过 ui.ts 直连 UI 库", r9Violations, (v) => `${v.file} → ${v.specifier}`);

const hot = [...fanIn.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
console.log("\n=== 被依赖最多的模块（耦合热点）===");
for (const [file, count] of hot) console.log(`  ${String(count).padStart(3)} × ${file}`);

const total = violations.length + sdkViolations.length + r6aViolations.length + r6bViolations.length + wasmViolations.length + r7Violations.length + r8Violations.length + r9Violations.length;
console.log(`\n合计违规：${total} 处`);
if (total === 0) console.log("✓ 边界干净：内核与数据源/业务/宿主完全解耦");
else if (!strict) console.log("（未加 --strict，仅报告；P0 完成后应清零并接入 CI）");
process.exitCode = strict && total > 0 ? 1 : 0;
