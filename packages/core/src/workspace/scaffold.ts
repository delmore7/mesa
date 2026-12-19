/**
 * 「创建工程」的骨架模板（docs/requirements/studio-scope.md §7.0）。
 *
 * studio 不只是「连接已有目录」，还要能**新建项目**：按 modu-workbench 的骨架
 * 在用户选定的空目录里生成一套可 git、可被 hub serve 的工程。
 *
 * 本文件是**纯函数**（不碰浏览器 API、不碰文件系统），因此：
 *  - studio 工作区页用它生成文件清单，再经 WorkspacePort 写入（FSA）
 *  - `scripts/scaffold-project.mjs`（CLI）用同一份模板落盘 —— 两条入口，一份模板
 *  - `verify:workspace` 直接断言模板合法性（零浏览器、零网络）
 *
 * 写什么 / 不写什么（有意为之）：
 *  - 写：project.json、specs/*.json、menus.json、datasources.json、**system.json**、README.md、.gitignore
 *  - **不写 iam.json**：iam 首次启动自动播种内置超管；写空壳反而会导致「没有可登录账号」。
 *    这也天然满足 §1b 硬约束「iam.json 不落凭据」——凭据永远不进项目目录。
 *  - **不写 ai.json**：供应商配置由 studio 页按需创建，空壳无意义。
 *  - system.json 也不含口令：种子账号的初始口令由 `security/password.ts` 的常量提供。
 *  - **system.json 只写差异**（N 卡 R0）：出厂写 `{"version":1}`，不写 `defaultSystemSpec()` 的全量副本。
 *    理由：全量拷贝会把「当前版本的 base」冻结进项目文件，平台后续对页面标题/图标/内置字典的修复
 *    在合并时被项目里的旧值盖掉（`mergeSystemSpec` 按 id 合并，项目值优先）。用户在创建向导里
 *    显式改过的字段才写进文件，其余交给 base 演进。
 *    用户/角色/字典的**运行时数据**在服务端项目库（`modu_sys_*`），不进项目目录。
 */
import type { PageSpecV2 } from "../spec/types.ts";
import type { AppManifest, AuthTier, BuiltinFeature } from "../apps/types.ts";
import type { ProjectSkeleton } from "./types.ts";
import { stripBaseEntries } from "../system/diff.ts";
import type { SystemSpec } from "../system/spec.ts";

/** project.json = AppManifest + 工作台壳版本 pin（配置与壳分离的锚点） */
export interface ProjectManifest extends AppManifest {
  /** 该项目使用的工作台壳（发布/运行时据此选壳） */
  shell?: { name: string; version: string };
}

export interface NewProjectInput {
  /** 项目 id = appId（写死，见 §2） */
  id: string;
  title: string;
  logo?: string;
  accentColor?: string;
  description?: string;
  /** 工作台壳版本，默认取当前仓版本 */
  shellVersion?: string;
  /** 权限档位（auth-tiers.md）：默认 `org` = 登录 + 权限码 + 五档 data_scope 完整行为 */
  auth?: AuthTier;
  /** 初始页面（默认带一页示例，保证新建后不是空壳） */
  specs?: PageSpecV2[];
  /**
   * 脚手架模板（缺省 app）。`api` = 纯后端骨架：不写菜单/页面/系统管理，
   * `features` 为空。**仅影响生成哪些文件**，不影响运行期行为（API 开关是 api.json，
   * UI 开关是有没有配 MODU_SERVE_DIST，两者正交）。
   */
  template?: "app" | "api";
  /**
   * 系统管理声明：**只写用户在创建向导里显式改过的部分**（缺省 = 不写，出厂 `{"version":1}`）。
   *
   * 不要把 `defaultSystemSpec()` 整个传进来——那等于把当前 base 冻结进项目文件，
   * 平台后续改动会被项目里的旧值盖掉（见文件头注释）。
   */
  system?: Partial<SystemSpec>;
}

export const SHELL_NAME = "modu-workbench";
export const SHELL_VERSION = "0.1.0";

/** 项目 id 消毒：只保留小写字母/数字/连字符，作为 appId 与目录名安全 */
export function normalizeProjectId(raw: string): string {
  const slug = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug || "project";
}

/** 新建项目的初始页面：一个最小的「页头 + 卡片」骨架，合法且可立刻编辑 */
export function starterSpec(projectId: string): PageSpecV2 {
  return {
    version: 2,
    id: "home",
    title: "首页",
    app: projectId,
    group: "业务页面",
    description: "项目初始页面：由「创建工程」生成，可直接在页面编排里改。",
    state: { "/count": 0 },
    root: "root",
    elements: {
      root: {
        type: "Stack",
        props: { direction: "vertical", gap: 16, fullWidth: true },
        children: ["title", "card"],
      },
      title: {
        type: "Text",
        props: { text: "欢迎使用本项目", level: 3, strong: true },
      },
      card: {
        type: "Card",
        props: { title: "下一步" },
        children: ["hint"],
      },
      hint: {
        type: "Text",
        props: {
          text: "在 studio 的「页面编排」里增删物料；配置会同步回 .modu/ 目录。",
          type: "secondary",
        },
      },
    },
  };
}

/**
 * 新项目默认 feature 集合。
 * `dashboard` 必须在列：workbench 侧栏的「总览」入口由它 gate，
 * 漏了会导致新项目一打开就没有首页入口（实测过）。
 */
const DEFAULT_FEATURES: BuiltinFeature[] = ["dashboard", "pages", "datasources", "ai", "workspace", "system"];

/**
 * auth 档位对 feature 的静态一致性收紧（auth-tiers.md v2.5）：
 *  - `none` 档不得含 `system`（系统管理绝不允许匿名可达）；
 *  - `password` 档不得含 `org`（该档无组织语义）。
 * 骨架必须先于 validateManifest 守这条——否则 `auth: none` 的项目一出生就是非法 manifest。
 */
const TIER_EXCLUDED_FEATURES: Record<AuthTier, ReadonlySet<string>> = {
  none: new Set(["system"]),
  password: new Set(["org"]),
  org: new Set([]),
};

function featuresForTier(auth: AuthTier): BuiltinFeature[] {
  const excluded = TIER_EXCLUDED_FEATURES[auth] ?? new Set<string>();
  return DEFAULT_FEATURES.filter((feature) => !excluded.has(feature));
}

/** 生成 project.json 内容 */
export function buildProjectManifest(input: NewProjectInput): ProjectManifest {
  const template = input.template ?? "app";
  // 纯后端默认免登录：本地起站即能调接口（对外暴露仍需 API 凭据，见 api.json）
  const auth = input.auth ?? (template === "api" ? "none" : "org");
  return {
    version: 1,
    id: normalizeProjectId(input.id),
    title: input.title.trim() || normalizeProjectId(input.id),
    logo: input.logo ?? "🧩",
    accentColor: input.accentColor ?? "#1677ff",
    defaultRoute: "/",
    /*
     * `template` 只决定**写哪些文件**（纯后端不写菜单/页面/系统管理）；
     * 它不写进 manifest，也不是运行期开关——对外 API 的开关是 `.modu/api.json` 是否存在，
     * UI 的开关是有没有配 `MODU_SERVE_DIST`。两者互不影响。
     */
    features: template === "api" ? ([] as BuiltinFeature[]) : featuresForTier(auth),
    schemas: [],
    resources: { include: ["^.*$"] },
    readOnly: false,
    auth,
    description: input.description ?? "由 studio「创建工程」生成的项目（modu-workbench 骨架）",
    shell: { name: SHELL_NAME, version: input.shellVersion ?? SHELL_VERSION },
  };
}

const README = (manifest: ProjectManifest): string =>
  `# ${manifest.title}

由 **studio「创建工程」** 生成的 modu 项目（骨架：\`${manifest.shell?.name}@${manifest.shell?.version}\`）。

- 项目 id（= appId）：\`${manifest.id}\`
- 配置目录：\`.modu/\`（页面 spec、菜单、数据源、系统管理声明；可 git）
- 权限档位：\`${manifest.auth ?? "org"}\`（none=免登录 · password=仅账号 · org=完整；见 docs/requirements/auth-tiers.md，
  改本文件 \`auth\` 字段即生效）
- 系统管理：打开 \`#/system\`（用户 / 角色 / 菜单 / 数据字典）。\`.modu/system.json\` **只写差异**——
  出厂是 \`{"version": 1}\`，页面与内置字典由平台 base 提供，后续平台修正在合并时自动生效；
  你在创建向导里改过的字段（标题、图标、顺序、新增字典）才写进本文件
- 打开方式：studio → 工作区 → 打开项目（或 CLI：\`npm run project:new\` 生成新工程）

> 本目录是**配置与壳分离**的产物：页面/菜单/数据源都是可 diff 的 JSON，
> 工作台壳由 hub 或分发提供，不在此目录内。
`;

const GITIGNORE = `# 项目本地运行产物（配置本身要进版本库）
dist/
target/
node_modules/
*.log
.DS_Store

# 本机运行态：MCP 审计日志与提案暂存（studio-scope.md §8；不进版本库）
.modu/audit/
.modu/proposals/

# 数据库（PGlite dataDir）：里面有 modu_auth_credential（口令摘要）与审计数据。
# **绝不能进版本库**——提交它等于把凭据摘要与审计历史公开（AGENTS.md §八 凭据纪律）。
# 可提交的只有配置：project.json / specs / models / menus / rules / commands /
# integrations / schedules / datasources / theme / iam / system / tests。
.modu/.data/
# 备份/恢复产物（modu backup 的落点，含完整库快照，同样不进版本库）
.modu/.backup/
# 本地运行状态（端口/进程号）
.modu/apps.state.json
.modu/logs/
`;

/**
 * 纯后端模板（`modu new --template api`）的骨架。
 *
 * 与 app 模板的差别是**没有 UI**：没有 menus / specs / system，
 * `features: []`（不注册 UI feature）；运行期是否出页面由 `MODU_SERVE_DIST` 决定，与骨架无关。
 * 示例内容是一张能跑通的表 + 两条命令 + 一份接口暴露声明：
 * 新建后 `modu check` 通过、`modu serve` 起来就能用 `/v1` 与 `/api/cmd` 验证。
 */
function buildApiTemplate(input: NewProjectInput): Record<string, string> {
  const models = [
    {
      version: 1,
      id: "task",
      table: "tasks",
      title: "任务",
      // 表说明：迁移会写成 PG COMMENT（obj_description 可读回）
      note: "任务台账（示例）：title 幂等去重，status 由命令推进",
      columns: [
        // 字段说明：note 优先、label 兜底，同样落数据库 COMMENT
        { name: "title", type: "string", required: true, label: "标题", note: "任务标题；命令以它做幂等键" },
        { name: "status", type: "string", enumValues: ["todo", "done"], default: "todo", label: "状态", note: "todo=待办，done=已完成（只由 task.done 推进）" },
        { name: "note", type: "text", label: "备注" },
      ],
    },
  ];
  const commands = [
    {
      id: "task.create",
      permission: null,
      idempotentBy: ["title"],
      slots: { validate: [{ rule: "task.create-check", into: "decision" }] },
      persist: [
        {
          kind: "insert",
          resource: "modu_app.tasks",
          // 注意：$input 的引用必须能解析——必填才放进来；可选字段用单独命令补
          values: { title: "$input.title", status: "todo" },
        },
      ],
      note: "建任务：title 做幂等键（重复提交不重复建）",
    },
    {
      id: "task.done",
      permission: null,
      idempotentBy: ["id"],
      slots: {
        beforeLoad: [{ from: "modu_app.tasks", by: { id: "$input.id" }, into: "entity" }],
        validate: [{ rule: "task.done-check", into: "decision" }],
      },
      persist: [
        { kind: "update", resource: "modu_app.tasks", id: "$input.id", values: { status: "done" } },
      ],
      note: "完成任务：先读现状再判（已完成的直接拒绝，不重复写）",
    },
  ];
  const rules = [
    {
      id: "task.create-check",
      resource: "modu_app.tasks",
      kind: "judge",
      inputs: ["input"],
      rules: [
        { when: "input.title == nil or input.title == \"\"", then: { allow: false, reason: "title 必填" } },
      ],
      default: "auto",
    },
    {
      id: "task.done-check",
      resource: "modu_app.tasks",
      kind: "judge",
      inputs: ["entity", "input"],
      rules: [
        { when: "entity == nil", then: { allow: false, reason: "任务不存在" } },
        { when: "entity.status == \"done\"", then: { allow: false, reason: "任务已完成，别重复点" } },
      ],
      default: "auto",
    },
  ];
  const api = {
    version: 1,
    basePath: "/v1",
    resources: [
      {
        name: "tasks",
        group: "任务",
        table: "modu_app.tasks",
        fields: ["title", "status", "note"],
        filters: ["status", "title"],
        sorts: ["title", "status"],
        read: true,
        write: false,
        note: "只读；写请走 task.create / task.done 命令",
      },
    ],
    commands: [
      { id: "task.create", name: "task-create", group: "任务", note: "建任务" },
      { id: "task.done", name: "task-done", group: "任务", note: "完成任务" },
    ],
    // 机器凭据：值放环境变量（这里只写引用名）。示例留空，按需再加。
    clients: [],
  };

  const readme = `# ${input.title}

**纯后端骨架**：只有模型 / 命令 / 对外接口，不生成菜单、页面、系统管理。

> 运行期两件事互不影响：**对外 API** 由 \`.modu/api.json\` 开关；**页面** 由启动时有没有配 \`MODU_SERVE_DIST\`（或 \`hub --dist\`）决定。删掉 api.json 就是纯 UI 项目，配上 dist 就是 UI + API，都不影响接口本身。

- 模型：\`.modu/models.json\`（示例：\`task\`）
- 业务命令：\`.modu/commands.json\`（示例：\`task.create\` / \`task.done\`）
- 规则闸门：\`.modu/rules.json\`
- **接口形态**：\`.modu/api.json\`（对外资源、字段白名单、暴露的命令、调用方凭据）

## 起站

\`\`\`bash
MODU_PROJECT_DIR=$PWD modu serve        # 缺省 :5190，纯 JSON，无静态页面
\`\`\`

## 验证

\`\`\`bash
# 探活 + 暴露面
curl -s localhost:5190/v1/health
curl -s localhost:5190/openapi.json | head -30

# 命令（本机开发态免凭据；对外暴露需在 api.json 配 clients + 环境变量里的 key）
curl -s -X POST localhost:5190/api/cmd/task.create \
  -H 'content-type: application/json' -d '{"input":{"title":"第一条任务"}}'
\`\`\`

> 对外 \`/v1\` 需要 \`api.json#clients\` 提供 API Key（\`keyRef\` 指向环境变量）。
> 没配 clients 时 \`/v1/health\` 与 \`/openapi.json\` 可用，其余 \`/v1/*\` 一律 401——默认全关。
> 地址前缀可由 \`api.json#basePath\` 改（如 \`/api/v1\`），与页面托管无关。

## 目录

\`\`\`
.modu/project.json    项目身份（features 为空 = 不注册 UI feature）
.modu/models.json     表结构声明（modu check 校验后由 serve 迁移建表）
.modu/commands.json   写通道（唯一）
.modu/rules.json      放行规则
.modu/api.json        对外接口形态
\`\`\`
`;

  return {
    ".modu/project.json": `${JSON.stringify(buildProjectManifest(input), null, 2)}\n`,
    ".modu/models.json": `${JSON.stringify(models, null, 2)}\n`,
    ".modu/commands.json": `${JSON.stringify(commands, null, 2)}\n`,
    ".modu/rules.json": `${JSON.stringify(rules, null, 2)}\n`,
    ".modu/api.json": `${JSON.stringify(api, null, 2)}\n`,
    ".modu/datasources.json": `${JSON.stringify([{
      id: "pglite",
      kind: "pglite",
      label: "项目数据源（PGlite）",
      readOnly: false,
      enabled: true,
      isDefault: true,
      description: "项目自有 PGlite 数据源（内建）。纯后端项目只需要它。",
    }], null, 2)}\n`,
    "README.md": readme,
    ".gitignore": GITIGNORE,
  };
}

/**
 * 生成完整项目骨架。
 *
 * 返回 `{ "相对路径": "文件内容" }`；由调用方（FSA 适配器 / CLI）落盘。
 */
export function buildProjectSkeleton(input: NewProjectInput): ProjectSkeleton {
  const manifest = buildProjectManifest(input);
  if ((input.template ?? "app") === "api") {
    return { projectId: manifest.id, files: buildApiTemplate(input) };
  }
  const specs = input.specs?.length ? input.specs : [starterSpec(manifest.id)];

  const files: Record<string, string> = {
    ".modu/project.json": `${JSON.stringify(manifest, null, 2)}\n`,
    ".modu/menus.json": "[]\n",
    // 项目模型声明（空起步；studio「数据源 → 项目模型」里声明并应用迁移）
    ".modu/models.json": "[]\n",
    ".modu/datasources.json": `${JSON.stringify([{
      id: "pglite",
      kind: "pglite",
      label: "项目数据源（PGlite）",
      readOnly: false,
      enabled: true,
      isDefault: true,
      description: "项目自有 PGlite 数据源（内建，不可删除；铁律 2 v2.5 自有库可写，业务表经「项目模型」迁移生成）；外部数据源（PostgREST/REST）请在此页面显式添加。",
    }], null, 2)}\n`,
    /*
     * 系统管理骨架声明：**只写差异**（N 卡 R0）。
     * 出厂 `{"version":1}` 即「全部取 base」；用户改过的字段才落进文件。
     * 写成 `defaultSystemSpec()` 全量会把 base 冻结进项目，平台修正在合并时失效。
     */
    ".modu/system.json": `${JSON.stringify(stripBaseEntries(input.system).spec, null, 2)}\n`,
    "README.md": README(manifest),
    ".gitignore": GITIGNORE,
  };

  for (const spec of specs) {
    files[`.modu/specs/${spec.id}.json`] = `${JSON.stringify(spec, null, 2)}\n`;
  }
  return { projectId: manifest.id, files };
}
