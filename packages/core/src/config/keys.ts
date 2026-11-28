/**
 * 配置键的统一约定（铁律 1）。
 *
 * 命名：`oct-modu:<appId>:<name>:v1`
 *  - 带 appId 命名空间：同一份构建承载多个应用时，各应用配置互不干扰
 *  - 带版本后缀：为将来的结构迁移留出入口
 *
 * 注意：session 级状态（当前应用 `oct-modu:app`、嵌入标记 `oct-modu:embed`）不是"配置"，
 * 继续留在 sessionStorage —— 它们随会话结束消失，且不应跨应用共享。
 */
export type ConfigName =
  | "resources"
  | "menus"
  | "rbac"
  | "schemas"
  | "pages"
  | "datasources"
  | "iam"
  | "ai"
  | "system"
  // 项目模式下 IAM 的本机态（studio-scope §1b 凭据模型）：口令摘要与会话只留浏览器本地库，
  // 绝不进项目目录 —— 见 packages/core/src/iam/projectFile.ts
  | "iam-credentials"
  | "iam-session"
  // L2 业务逻辑（business-logic.md §4）：规则 / 状态机 / 命令 / 集成
  | "rules"
  | "machines"
  | "commands"
  | "integrations"
  // DSL 测试工件（dsl-testing-and-formal.md §2.2；浏览器模式；项目模式走 .modu/tests/ 文件）
  | "tests"
  // 项目模型 DSL（project-model-and-programmability.md）：业务数据建模声明（项目模式下落 .modu/models.json）
  | "models"
  // 项目模型种子（project-model doc §2.5）：hub/发布模式下随快照分发的首铺数据。
  // studio 项目模式不落这个键（种子文件在 .modu/seeds/，由模型页「导入种子」人工确认执行）
  | "seeds"
  // 主题（theming.md）：界面风格/品牌位/配色。非项目模式落本地库；
  // 项目模式经 WorkspaceConfigSource 映射到 .modu/theme.json（随项目走、发布内联）
  | "theme";

export const CONFIG_VERSION = 1;

export function configKey(appId: string, name: ConfigName): string {
  return `oct-modu:${appId}:${name}:v${CONFIG_VERSION}`;
}

/** 迁移用：旧版本的全局（无 appId）键 */
export function legacyKey(name: ConfigName): string {
  return `oct-modu:${name}:v${CONFIG_VERSION}`;
}

export const CONFIG_NAMES: ConfigName[] = [
  "resources",
  "menus",
  "rbac",
  "schemas",
  "pages",
  "datasources",
  "iam",
  "ai",
  // 系统管理骨架的声明（页面/图标/排序/权限码/内置字典/初始角色；不含口令）
  "system",
  // 项目模式下 IAM 的本机态（口令摘要/会话；绝不进项目文件）
  "iam-credentials",
  "iam-session",
  // L2 业务逻辑（business-logic.md §4）
  "rules",
  "machines",
  "commands",
  "integrations",
  "tests",
  // 项目模型声明（业务数据建模 spec 化；数据本体在项目 PGlite 库的 modu_app schema）
  "models",
  // 项目模型种子（hub/发布快照通道；studio 项目模式走 .modu/seeds/ 文件 + 人工导入）
  "seeds",
  // 主题（界面风格/品牌位/配色；项目模式下映射到 .modu/theme.json）
  "theme",
];

export function isConfigKey(key: string): boolean {
  return /^oct-modu:[^:]+:(resources|menus|rbac|schemas|pages|datasources|iam|iam-credentials|iam-session|ai|system|rules|machines|commands|integrations|tests|models|seeds|theme):v\d+$/.test(key);
}
