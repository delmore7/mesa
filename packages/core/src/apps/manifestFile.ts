/**
 * project.json → AppManifest 的解析（项目模式的应用身份）。
 *
 * 单独成文件的原因：它必须能在 Node 侧被 import（verify:workspace 断言），
 * 而 bootstrap.ts 依赖 import.meta.env / 浏览器环境。
 */
import { AUTH_TIERS, SHELL_LOCALES, type AppManifest, type AuthTier, type ShellLocale } from "../apps/types.ts";
// 副作用：把内置 feature 注册进清单（校验前必须已就绪）
import { KNOWN_FEATURES } from "../features/builtin.ts";
import { hasFeature, isFeatureDisabled } from "../features/registry.ts";

/**
 * 解析 project.json → AppManifest（项目模式的应用身份）。
 *
 * 容错原则：缺字段给安全默认（不能因为一个脏字段就白屏）；
 * 但 id 必须与项目 id 一致，否则视为坏文件（避免两个项目共用一份配置）。
 */
export function parseManifest(text: string, projectId: string): AppManifest | undefined {
  try {
    const raw = JSON.parse(text) as Partial<AppManifest> & { id?: unknown };
    if (typeof raw.id !== "string" || raw.id !== projectId) return undefined;
    return {
      version: 1,
      id: raw.id,
      title: typeof raw.title === "string" && raw.title.trim() ? raw.title : raw.id,
      logo: typeof raw.logo === "string" ? raw.logo : "🧩",
      accentColor: typeof raw.accentColor === "string" ? raw.accentColor : "#1677ff",
      defaultRoute: typeof raw.defaultRoute === "string" ? raw.defaultRoute : "/",
      features: Array.isArray(raw.features) ? raw.features : ["pages", "datasources", "ai", "workspace"],
      schemas: Array.isArray(raw.schemas) ? raw.schemas : [],
      resources: raw.resources ?? { include: ["^.*$"] },
      readOnly: raw.readOnly === true,
      allowOrigins: raw.allowOrigins,
      // 权限档位：缺省/非法一律回 `org`（最保守且向后兼容，见 auth-tiers.md §0）
      auth: AUTH_TIERS.includes(raw.auth as AuthTier) ? (raw.auth as AuthTier) : "org",
      // 壳语言：非法值回落 zh-CN（脏字段不该白屏），但 validateManifest 会把它报出来
      locale: SHELL_LOCALES.includes(raw.locale as ShellLocale) ? (raw.locale as ShellLocale) : "zh-CN",
      // 业务时区：非字符串/空串视为未配置（回进程本地）；IANA 合法性在 validateManifest 报，
      // 不在解析期炸——与 locale/trustKeys 同一容错口径。
      ...(typeof raw.timeZone === "string" && raw.timeZone.trim() ? { timeZone: raw.timeZone.trim() } : {}),
      description: typeof raw.description === "string" ? raw.description : undefined,
      // S3c：信任公钥列表——字符串数组才透传（脏值静默丢弃同 locale 先例；check 会报归一化差异）。
      // 逐项格式（base64 解出 32 字节）在 validateManifest 报，不在解析期炸。
      ...(Array.isArray(raw.trustKeys) && raw.trustKeys.every((key) => typeof key === "string")
        ? { trustKeys: raw.trustKeys as string[] }
        : {}),
    };
  } catch {
    return undefined;
  }
}

export interface ManifestValidation {
  errors: string[];
  warnings: string[];
}

/**
 * 项目 manifest 的静态一致性校验（auth-tiers.md §0 验收 3）。
 *
 * 只查「字段自身能发现」的矛盾；涉及数据源文件的交叉校验（none 档 + 非 mock 数据源）
 * 在 `scripts/modu.mjs check --project` 里做 —— 那里才读得到 datasources.json。
 */
export function validateManifest(manifest: AppManifest): ManifestValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const tier: AuthTier = manifest.auth ?? "org";

  if (manifest.locale !== undefined && !SHELL_LOCALES.includes(manifest.locale)) {
    errors.push(`locale 非法：${String(manifest.locale)}（允许 ${SHELL_LOCALES.join(" / ")}）`);
  }
  /*
   * 业务时区（project.json#timeZone）：显式声明就必须是合法 IANA 名。
   * 这条不降级成警告——时区写错不会白屏，只会让「今天」和发号日期悄悄差一天，
   * 而那正是这条配置要根除的病；serve 启动期同样 fail-closed（logicService）。
   */
  if (manifest.timeZone !== undefined) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: manifest.timeZone });
    } catch {
      errors.push(`timeZone 非法：${String(manifest.timeZone)}（必须是 IANA 时区名，如 Asia/Shanghai）`);
    }
  }
  if (!AUTH_TIERS.includes(tier)) {
    errors.push(`auth 档位非法：${String(tier)}（允许 ${AUTH_TIERS.join(" / ")}）`);
  }
  /*
   * feature 清单校验（platform-feature-modules.md §3.3）：
   *  - 名字不在目录里 → FEATURE_UNKNOWN（从前是静默忽略，写错一辈子不生效）
   *  - 名字在目录里但没编进本二进制 → FEATURE_NOT_BUILT（同样是静默失效，只是原因不同）
   * 只报错不自动写回：项目文件是作者的真源，平台不改它。
   */
  for (const feature of manifest.features as unknown[]) {
    const name = String(feature);
    if (!KNOWN_FEATURES.includes(name)) {
      errors.push(`未知 feature：${name}（FEATURE_UNKNOWN；可用：${KNOWN_FEATURES.join(" / ")}）`);
    } else if (isFeatureDisabled(name)) {
      errors.push(`feature 已被本版次裁掉：${name}（FEATURE_DISABLED；MODU_FEATURES 白名单未包含它）`);
    } else if (!hasFeature(name)) {
      errors.push(`feature 未编入本二进制：${name}（FEATURE_NOT_BUILT；启用前需要换成含该模块的构建）`);
    }
  }

  if (tier === "none" && manifest.features.includes("system")) {
    errors.push(
      'auth: "none" 的项目 features 不得含 "system"：系统管理（用户/角色/字典）绝不允许匿名可达（auth-tiers.md §1）',
    );
  }
  if (tier === "password" && manifest.features.includes("org")) {
    errors.push(
      'auth: "password" 的项目 features 不得含 "org"：该档位没有组织语义，数据范围强制全量（auth-tiers.md §1）',
    );
  }
  if (tier === "none" && manifest.readOnly !== true) {
    warnings.push(
      'auth: "none" 的项目建议 readOnly: true：匿名部署不应指向可写或生产数据源（写通道本就被运行时门禁拦住，这里只是提醒）',
    );
  }
  if (manifest.trustKeys !== undefined) {
    if (!Array.isArray(manifest.trustKeys)) {
      errors.push("trustKeys 必须是公钥数组（raw 32 字节 Ed25519 公钥的 base64）");
    } else {
      for (const key of manifest.trustKeys) {
        // base64 解出必须是 32 字节（raw Ed25519 公钥）；用 atob 判，不引 node:buffer
        //（本文件要在浏览器侧可 import）。非字符串项已在 parseManifest 归一化时丢弃。
        try {
          if (atob(String(key)).length !== 32) {
            errors.push(`trustKeys 里有不是 raw 32 字节 Ed25519 公钥的项（base64 解出应为 32 字节）`);
          }
        } catch {
          errors.push(`trustKeys 里有不是合法 base64 的项`);
        }
      }
    }
  }
  return { errors, warnings };
}
