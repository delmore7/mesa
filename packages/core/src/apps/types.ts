/**
 * 「应用」是一等实体 —— 这是 modu 作为**应用工厂**的核心抽象。
 *
 * 定位：modu 是种子，可以种出**任意多棵不同的树**；接上不同业务场景（数据源 + 页面 + 权限 + 品牌）
 * 就是一个独立应用。因此：
 *
 *   应用 = 种子（内核 + 生成器 + 特性库） + 场景绑定（AppManifest）
 *
 * 同一份代码/镜像可以：
 *   · 同源承载多个应用（URL 上带 ?app=<id>）
 *   · 每个应用独立部署（构建期 VITE_APP_ID 固定，互不影响）
 */

/** 平台内置页（可用作 feature gating 的最小粒度） */
export type BuiltinFeature =
  | "dashboard"
  | "org"
  | "explorer"
  | "builder"
  | "menu"
  | "permissions"
  | "playground"
  | "pages"
  | "handbook"
  | "datasources"
  | "iam"
  | "ai"
  | "workspace"
  /** 项目自带的系统管理骨架（用户/角色/菜单/字典，PGlite） */
  | "system";

export interface ResourceScope {
  /** 正则（匹配 `schema.table`），命中即纳入本应用 */
  include: string[];
  /** 正则，命中即排除（优先级高于 include） */
  exclude?: string[];
}

/**
 * 项目权限档位（docs/requirements/auth-tiers.md）。
 *
 * - `none`     免登录（仅 workbench 端）：`can()` 全放行、数据范围全量；features 不得含 `system`
 * - `password` 仅账号：登录 + 权限码照常判定，但数据范围强制全量（该档无组织语义）；不得含 `org`
 * - `org`      完整（默认）：登录 + 权限码 + 五档 data_scope + 组织树，即既有行为
 *
 * 档位只作用于 workbench 运行端；studio 准入（纲领 2.3 硬规则 4）不受档位影响。
 * 缺省 / 非法值一律按 `org` 处理（向后兼容，见 manifestFile.ts parseManifest）。
 */
export type AuthTier = "none" | "password" | "org";

export const AUTH_TIERS: readonly AuthTier[] = ["none", "password", "org"];

/** 壳语言（只覆盖壳与 antd 内置文案；页面内容不翻译） */
export const SHELL_LOCALES = ["zh-CN", "en-US"] as const;
export type ShellLocale = (typeof SHELL_LOCALES)[number];

export interface AppManifest {
  version: 1;
  /** 稳定 id，出现在 URL 的 `?app=` 上 */
  id: string;
  title: string;
  /** 品牌位（emoji 或短文本即可，不需要图片资源） */
  logo?: string;
  accentColor?: string;
  /** 进入应用后的落地页（hash 路径） */
  defaultRoute: string;
  /** 该应用启用哪些平台内置页 */
  features: BuiltinFeature[];
  /** 只 introspection 这些 schema（减少无关数据面） */
  schemas: string[];
  /** 可见的低码资源范围 */
  resources: ResourceScope;
  /** 应用级只读（叠加平台只读；不会放开写） */
  readOnly?: boolean;
  /** 允许嵌入本应用的宿主来源（对应 VITE_EMBED_PARENT_ORIGIN） */
  allowOrigins?: string[];
  /** 权限档位（缺省 `org` = 既有完整行为；仅 workbench 端消费） */
  auth?: AuthTier;
  /**
   * 壳语言（缺省 `zh-CN`）。影响 antd 内置文案（分页/空态/日期控件）、dayjs 的星期与月份、
   * `<html lang>`。**不翻译页面内容**——页面文案是应用作者的事（spec 里写什么就是什么）。
   */
  locale?: ShellLocale;
  /**
   * 业务时区（IANA 名，如 `Asia/Shanghai`）。缺省 = 进程本地时区。
   *
   * 为什么需要：容器常以 UTC 跑，而业务日是中国时区的自然日——`$today`（发号日期、
   * 台账 found_at、规则里的「今天」）若按进程时区算，上海时间 00:00–08:00 会落到前一天：
   * 按日期发的号错日、按今天判超期会假超期。把「业务日」钉在项目配置里，而不是靠
   * 每台机器的 `TZ` 环境变量（那是最容易漏配、且换了机器就复发的东西）。
   * 调度条目自己的 `timeZone` 优先于它（单条排期可以有自己的时区）。
   */
  timeZone?: string;
  description?: string;
  /**
   * S3c：扩展清单 signed 档信任的 Ed25519 公钥（raw 32 字节的 base64 数组）。
   * 应用级「这个项目信谁的签」配置；空/缺省 = 不信任任何签名（signed 清单会被
   * PLUGIN_TRUST_UNVERIFIED 拒启）。签发/验签见 project-extension-contract.md §C2b。
   */
  trustKeys?: string[];
}
