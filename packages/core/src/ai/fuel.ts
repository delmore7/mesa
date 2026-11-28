/**
 * AI 燃料解析（ai-harness.md §4.3）：**flag → env → 项目 `.modu/ai.json` → 显式报错**。
 *
 * 为什么是纯函数：优先级规则是产品契约，必须能被零网络门禁锁住；读 env / 读文件 /
 * 读密钥由载体做（CLI、serve、测试各自注入）。铁律 1 的延伸照旧：配置里**只存引用名**，
 * 明文密钥永远只在环境或文件里，解析结果不回写任何配置。
 *
 * 缺配置时**不猜地址**：给出两条路（借宿主的工具会话 / 直连本地模型或网关），并带可复制的
 * 三行配置示例——这比「连不上」的报错省一次排查。
 */
export interface AiFuelConfig {
  /** OpenAI 兼容根地址（如 http://127.0.0.1:11434/v1） */
  baseURL?: string;
  model?: string;
  /** 凭据引用：环境变量名，或 `file:<路径>`（只存引用，不存值） */
  apiKeyRef?: string;
  temperature?: number;
}

export type AiFuelSource = "flag" | "env" | "project";

/** 环境变量面（缺省值由载体从 process.env 取；这里只声明形状） */
export interface AiFuelEnv {
  MODU_AI_BASE_URL?: string;
  MODU_AI_MODEL?: string;
  MODU_AI_KEY_REF?: string;
  /** 密钥文件路径；解析时归一成 `file:<路径>` 引用 */
  MODU_AI_KEY_FILE?: string;
}

export interface AiFuel {
  baseURL: string;
  model: string;
  keyRef?: string;
  temperature?: number;
  /** 每个字段实际来自哪一级（排障与审计用：一眼看出不是猜的） */
  sources: { baseURL: AiFuelSource; model: AiFuelSource; keyRef?: AiFuelSource };
}

export type AiFuelResolution =
  | { ok: true; fuel: AiFuel }
  | { ok: false; problems: string[]; hint: string };

const HINT = [
  "两条路任选：",
  "  ① 借宿主（推荐）：不配燃料，把需求交给已装好的 agent 会话（host 自带模型与循环）；",
  "  ② 直连（兜底）：本地 Ollama / LM Studio / one-api 网关 / 自有 key 之一，三行配置即可——",
  "       --base-url http://127.0.0.1:11434/v1 --model qwen3:8b",
  "       （或 env MODU_AI_BASE_URL / MODU_AI_MODEL；或项目 .modu/ai.json {baseURL, model, apiKeyRef}）",
].join("\n");

function pick(
  field: keyof AiFuelConfig,
  flags: AiFuelConfig | undefined,
  env: AiFuelEnv | undefined,
  project: AiFuelConfig | undefined,
  fromEnv: (env: AiFuelEnv) => string | undefined,
): { value?: string; source?: AiFuelSource } {
  const flag = flags?.[field];
  if (typeof flag === "string" && flag.trim()) return { value: flag.trim(), source: "flag" };
  const injected = env ? fromEnv(env) : undefined;
  if (injected?.trim()) return { value: injected.trim(), source: "env" };
  const stored = project?.[field];
  if (typeof stored === "string" && stored.trim()) return { value: stored.trim(), source: "project" };
  return {};
}

/** 解析燃料（不读 fs / 不读 process.env；温度只认 flag 与项目配置） */
export function resolveAiFuel(input: {
  flags?: AiFuelConfig;
  env?: AiFuelEnv;
  project?: AiFuelConfig;
}): AiFuelResolution {
  const { flags, env, project } = input;
  const baseURL = pick("baseURL", flags, env, project, (value) => value.MODU_AI_BASE_URL);
  const model = pick("model", flags, env, project, (value) => value.MODU_AI_MODEL);
  const problems: string[] = [];

  if (!baseURL.value) problems.push("缺 baseURL（--base-url / MODU_AI_BASE_URL / .modu/ai.json 的 baseURL）");
  else if (!/^https?:\/\//i.test(baseURL.value)) problems.push(`baseURL 必须是 http(s) 地址：${baseURL.value}`);
  if (!model.value) problems.push("缺 model（--model / MODU_AI_MODEL / .modu/ai.json 的 model）");
  if (problems.length > 0) return { ok: false, problems, hint: HINT };

  // 凭据引用：flag → env(MODU_AI_KEY_REF) → env(MODU_AI_KEY_FILE，归一成 file:) → 项目 apiKeyRef
  let keyRef: string | undefined;
  let keySource: AiFuelSource | undefined;
  const flagKey = flags?.apiKeyRef?.trim();
  const envKeyRef = env?.MODU_AI_KEY_REF?.trim();
  const envKeyFile = env?.MODU_AI_KEY_FILE?.trim();
  if (flagKey) {
    keyRef = flagKey;
    keySource = "flag";
  } else if (envKeyRef) {
    keyRef = envKeyRef;
    keySource = "env";
  } else if (envKeyFile) {
    keyRef = `file:${envKeyFile}`;
    keySource = "env";
  } else if (project?.apiKeyRef?.trim()) {
    keyRef = project.apiKeyRef.trim();
    keySource = "project";
  }

  const temperature = flags?.temperature ?? project?.temperature;
  return {
    ok: true,
    fuel: {
      baseURL: baseURL.value as string,
      model: model.value as string,
      keyRef,
      temperature,
      sources: { baseURL: baseURL.source as AiFuelSource, model: model.source as AiFuelSource, keyRef: keySource },
    },
  };
}

export interface KeyRefIo {
  env: Record<string, string | undefined>;
  /** 读密钥文件（载体注入；缺省视为不支持 file: 引用） */
  readFile?: (file: string) => string;
}

export interface ResolvedKeyRefValue {
  key?: string;
  /** 人话说明（进 doctor / 进度行，不含密钥值本身） */
  note: string;
  problem?: string;
}

/**
 * 凭据引用 → 明文（只在内存里；不回写、不进日志、不进提案）。
 *
 * 两种引用形态：环境变量名（`MODU_AI_KEY`）与文件引用（`file:/run/secrets/ai.key`）。
 * 明文永不进配置文件——铁律 1 的延伸：配置只存引用名。
 */
export function resolveKeyRefValue(ref: string | undefined, io: KeyRefIo): ResolvedKeyRefValue {
  const name = ref?.trim();
  if (!name) return { note: "未配置凭据（匿名请求；本地模型 / 免鉴权网关可用）" };
  if (name.startsWith("file:")) {
    const file = name.slice("file:".length);
    if (!io.readFile) return { note: "", problem: `该载体不支持 file: 引用：${file}` };
    try {
      const value = io.readFile(file).trim();
      if (!value) return { note: "", problem: `密钥文件是空的：${file}` };
      return { key: value, note: `文件 ${file}` };
    } catch {
      return { note: "", problem: `密钥文件读不到：${file}` };
    }
  }
  const value = io.env[name];
  if (!value) return { note: "", problem: `凭据引用 ${name} 在环境里没有值（export ${name}=… 或改用 file: 引用）` };
  return { key: value, note: `env ${name}` };
}
