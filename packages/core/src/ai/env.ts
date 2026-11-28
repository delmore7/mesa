/**
 * AI 凭据解析（纯函数，模式同 config.ts 的 resolveCredential —— verify:ai 用同样的注入法锁链路）。
 *
 * 铁律 1 的延伸：**配置里只存引用名，不存明文**。值的两段来源（都不落库）：
 *  1. 运行时注入：`window.__MODU_ENV__[引用名]`（生产推荐：env.js 下发，改 key 不用重新构建）
 *  2. 构建期：`import.meta.env[引用名]`（如 .env 里的 VITE_AI_KEY）
 */
export interface AiKeySources {
  runtime?: Record<string, string | undefined>;
  env?: Record<string, string | undefined>;
}

export interface ResolvedAiKey {
  /** 是否解析到了密钥；false 时请求不带 Authorization 头（匿名） */
  resolved: boolean;
  value?: string;
  from?: string;
  /** 给界面看的说明 */
  note?: string;
}

function defaultRuntime(): Record<string, string | undefined> | undefined {
  return (globalThis as { __MODU_ENV__?: Record<string, string | undefined> }).__MODU_ENV__;
}

function defaultEnv(): Record<string, string | undefined> | undefined {
  return (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
}

export function resolveAiApiKey(ref: string | undefined, sources?: AiKeySources): ResolvedAiKey {
  const name = ref?.trim();
  if (!name) {
    return { resolved: false, note: "未配置凭据引用（匿名请求；本地模型 / 免鉴权网关可用）" };
  }
  const runtime = sources?.runtime ?? defaultRuntime();
  const injected = runtime?.[name];
  if (injected && injected.length > 0) {
    return { resolved: true, value: injected, from: `window.__MODU_ENV__.${name}` };
  }
  const env = sources?.env ?? defaultEnv();
  const baked = env?.[name];
  if (baked && baked.length > 0) {
    return { resolved: true, value: baked, from: `import.meta.env.${name}` };
  }
  return {
    resolved: false,
    note: `凭据引用 ${name} 未找到（可放在 window.__MODU_ENV__ 或构建期环境变量里；配置里不存明文）`,
  };
}
