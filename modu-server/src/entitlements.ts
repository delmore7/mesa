/**
 * 可插拔的商业授权 seam（S10 / edition-boundary「可插拔商业分层」）。
 *
 * 模型：**机制在 base、授权在 pro**。
 *  - base 只问「这个能力名有没有被授权」（claims），不关心 license 文件格式、签名与计费；
 *  - pro 负责把 license（per-item 预设 / pack 许可）翻译成 claims 注入（`MODU_ENTITLEMENT_*`），
 *    或在宿主里用同一接口注入自定义实现；
 *  - 未配置 = community 档（claims 空）：T1 项目脚本可用；外部 kind / 流程引擎面 / 签名信任档
 *    需要授权（显式 ENTITLEMENT_REQUIRED，绝不静默降级）。
 *
 * 单一判定源：check / serve / 热重载都调 `analyzeProjectPlugins`，授权判定只在那一处
 * （pluginFiles.ts 的清单校验段），本文件只提供词表与解析。
 */
export type EntitlementTier = "community" | "pro" | "enterprise";

/** 能力词表（唯一事实）：新增商业面在这里加一行，pro 侧 license 映射同步。 */
export const ENTITLEMENT_CLAIMS = [
  /** 项目脚本装载（T1：.modu/scripts/ 的 server 插件）——基础版不含插件机制 */
  "extension.scripts",
  /** 签名信任档（trust:"signed" 的进程内插件） */
  "extension.signed",
  /** 外部数据源 kind 贡献面（contributes face=datasource） */
  "contribution.datasource",
  /** 流程引擎面贡献面（contributes face=flow-engine） */
  "contribution.flow-engine",
] as const;
export type EntitlementClaim = (typeof ENTITLEMENT_CLAIMS)[number];

const TIER_CLAIMS: Record<EntitlementTier, readonly EntitlementClaim[]> = {
  community: [],
  pro: ENTITLEMENT_CLAIMS,
  enterprise: ENTITLEMENT_CLAIMS,
};

export interface EntitlementSet {
  tier: EntitlementTier;
  claims: ReadonlySet<EntitlementClaim>;
  /** 授权来源（诊断用）：env 解析 / 缺省 Community */
  source: string;
}

/**
 * 解析授权集合（env 注入；缺省 Community）。
 *
 *  - `MODU_ENTITLEMENT_TIER`：community / pro / enterprise（非法值回落 community，不静默升档）；
 *  - `MODU_ENTITLEMENT_CLAIMS`：逗号分隔的能力名，**叠加**在档位之上（细粒度授权用）。
 *
 * pro 的 license 校验器把结果写进这两个变量（或在宿主里直接注入本接口的实现）。
 */
export function resolveEntitlements(env: NodeJS.ProcessEnv = process.env): EntitlementSet {
  const rawTier = (env.MODU_ENTITLEMENT_TIER ?? "community").trim().toLowerCase();
  const tier: EntitlementTier = rawTier === "pro" || rawTier === "enterprise" ? rawTier : "community";
  const claims = new Set<EntitlementClaim>(TIER_CLAIMS[tier]);
  const extra = (env.MODU_ENTITLEMENT_CLAIMS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => (ENTITLEMENT_CLAIMS as readonly string[]).includes(item));
  for (const item of extra) claims.add(item as EntitlementClaim);
  return {
    tier,
    claims,
    source: env.MODU_ENTITLEMENT_TIER || env.MODU_ENTITLEMENT_CLAIMS ? "env" : "default-community",
  };
}

/** 缺少授权时的统一错误（检查侧转 problem；运行侧转启动失败） */
export class EntitlementError extends Error {
  readonly code = "ENTITLEMENT_REQUIRED";
  readonly claim: string;
  constructor(claim: string, detail: string) {
    super(`需要授权 ${claim}：${detail}（当前档位不包含该能力；Pro 授权后设置 MODU_ENTITLEMENT_TIER=pro 或 MODU_ENTITLEMENT_CLAIMS）`);
    this.name = "EntitlementError";
    this.claim = claim;
  }
}
