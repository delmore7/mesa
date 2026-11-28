/**
 * MBEL 求值内核（wasm-gc）封装：加载 + 校验 + 能力检测 + 进程内单例。
 *
 * 上游：[dimon-83/mbel](https://github.com/dimon-83/mbel) v0.5.0（MoonBit → wasm-gc；
 * 上游 v0.5.0 起提交物即经 tools/check_abi.mjs 门禁的权威产物，2026-11-07 双端统一）。
 * 本文件是唯一允许接触 `.wasm` 资产的 seam（对齐 PGlite 只允许出现在 system/db.ts 的做法，
 * 由 `check:boundaries` 守护）。设计硬要求见 docs/requirements/business-logic.md §3.2.2 / §12：
 *
 * 1. **engine 参数必须显式传**——`eval_checked(expr, env)` 少传第三参会直接 wasm trap
 *    （`illegal cast`，上游 README 签名与实现不一致）。本封装固定传 `"walk"`，调用方不得自选。
 * 2. **wasm vendor + sha256 校验**——加载前核对哈希，不匹配即失败；不得用 CDN。
 *    可信基线：上游 v0.5.0 提交物（`playground/mbel.wasm`，经上游 tools/check_abi.mjs
 *    门禁），与引擎侧 `@workflow/expression-mbel` 同字节（82a8f661…，2026-11-07 双端统一，
 *    对拍 37 条语料一致——见 workflow-server/docs/mbel-alignment.md）。
 * 3. **能力检测失败必须可读报错，绝不回退 JS 求值**——MBEL 依赖 JS String Builtins 提案，
 *    编译需同时给 `builtins: ["js-string"]` 与 `importedStringConstants: "_"`，缺一不可。
 * 4. **时钟由宿主注入**：v0.5.0 的 now 导入是 i64（必须 BigInt），值域 Unix 毫秒
 *    （wasm 内部 ×1e6 转纳秒；引擎侧 `@workflow/expression-mbel` 同批修正——曾传毫秒
 *    Number 触发 "Cannot convert to a BigInt"，见 business-logic.md §12.3）——本封装传
 *    `BigInt(Date.now())` 毫秒。
 */

/** vendor 产物版本（换版本 = 换文件名 + 改哈希 + 跑 verify:logic 全量回归） */
export const MBEL_VERSION = "0.5.0";

/** 可信基线（business-logic.md §3.2.2 第 2 条；加载时逐字节校验） */
export const MBEL_WASM_SHA256 = "82a8f661d603a81fc1fc14519613f2178ec66df326b4a44a60c64ec145ba264e";

/** 浏览器下限（§12.1）。能力检测失败时的可读错误必须包含这段文字 */
export const MBEL_BROWSER_MINIMUM = "Chrome/Edge 130+、Firefox 134+、Safari 18.4+（Node 24+）";

/** 内核未就绪（懒加载中）——渲染层据此显示 loading 态，不当作业务错误 */
export class KernelNotReadyError extends Error {
  override name = "KernelNotReadyError";
  constructor() {
    super("MBEL 内核尚未加载完成（懒加载中）。含 $expr 的元素会先渲染 loading 态，内核就绪后自动重算。");
  }
}

/** 平台/浏览器不支持（缺 JS String Builtins 等）——明确故障态，绝不静默降级 */
export class MbelCapabilityError extends Error {
  override name = "MbelCapabilityError";
  constructor(reason: string) {
    super(
      `MBEL 内核无法加载：${reason}。本平台不做 JS 降级（静默降级会导致「同一规则两台机器结论不同」）。` +
        `要求：${MBEL_BROWSER_MINIMUM}`,
    );
  }
}

/** wasm 字节与可信基线不符（被篡改 / 版本漂移）——加载失败，禁止求值 */
export class MbelHashMismatchError extends Error {
  override name = "MbelHashMismatchError";
  constructor(actual: string) {
    super(
      `MBEL wasm sha256 不匹配：期望 ${MBEL_WASM_SHA256}，实际 ${actual}。` +
        `拒绝加载（vendor 产物必须与 ${MBEL_VERSION} 上游验证产物逐字节一致）。`,
    );
  }
}

import { MBEL_NESTING_PROBE_DEPTH, MbelConformanceError, runConformance } from "./conformance.ts";

/** 深嵌套预算探针：MBEL 自带 depth 预算，超限必须报错而非 trap/栈溢出 */
function nestingProbe(exports: WasmExports): string | null {
  const depth = MBEL_NESTING_PROBE_DEPTH;
  const deep = `${"(".repeat(depth)}1${")".repeat(depth)}`;
  let raw: string;
  try {
    raw = exports.eval_expr(deep, "{}", "walk");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // 宿主栈容量不足（WebKit 线程栈小：600 层 parse 在内核预算保护生效前就爆宿主栈；
    // 同一 wasm 产物在 V8 上全绿）。这是**环境属性**不是内核语义漂移——语料锚点
    // 防的是内核升级的行为漂移，拒载解决不了宿主栈小。放行条件收窄到栈溢出特征，
    // 其余宿主异常（真内核错误）仍拒载；代价：该宿主上超深表达式会崩页面
    // （现实风险≈0：spec 表达式无此深度）。
    if (/maximum call stack|call stack size|RangeError/i.test(message)) {
      console.warn(
        `[modu/mbel] 深嵌套探针跳过（宿主栈受限，${depth} 层爆栈：${message}）——` +
          "深嵌套防护未在此宿主验证，超深表达式可能崩页面",
      );
      return null;
    }
    return `深嵌套探针（${depth} 层）宿主异常（应为结构化错误）：${message}`;
  }
  try {
    const parsed = JSON.parse(raw) as { $error?: string };
    if (typeof parsed?.$error === "string") return null;
    return `深嵌套探针（${depth} 层）未触发预算错误，返回 ${raw.slice(0, 40)}——内核自带防护与基线不符`;
  } catch {
    return `深嵌套探针返回非 JSON：${raw.slice(0, 80)}`;
  }
}

/** wasm 导出（只声明用到的；wasm 字符串经 js-string builtins 直接以 JS string 交互） */
interface WasmExports {
  /** 运行期求值（Eval 模式）。返回 JSON 字符串：值 / {"$error"} / {"$undef"} / {"$inf"} / {"$nan"} */
  eval_expr(source: string, context: string, engine: string): string;
  /** 定义期检查（Compile 模式）——engine 参数必须传，否则 wasm trap */
  eval_checked(source: string, context: string, engine: string): string;
  /** AST 文本（静态分析：member(id:…) 即引用采集） */
  dump_ast(source: string): string;
  /**
   * 带表达式函数求值：`mode` = "eval" | "checked" | "legacy"（classic 方言）。
   * functions 文件 v1 的全量 JSON；每次调用都会重新注册（上游 P1 编译句柄未落地）。
   */
  eval_with_functions(code: string, envJson: string, funcsJson: string, mode: string, engine: string): string;
  /** 函数签名清单（params 为显式列表或从 body 自动抽取），用于拿准确 arity */
  describe_functions(funcsJson: string): string;
}

export interface MbelKernel {
  readonly version: string;
  readonly sha256: string;
  /** 求值（原始 JSON 字符串结果，不做错误形状转换——见 bridge.ts） */
  evalExpr(source: string, envJson: string): string;
  /** 定义期检查（原始 JSON 字符串结果） */
  evalChecked(source: string, envJson: string): string;
  /** dump_ast 原文 */
  dumpAst(source: string): string;
  /** 带表达式函数求值（原始 JSON 字符串结果） */
  evalWithFunctions(source: string, envJson: string, functionsJson: string, mode: "eval" | "checked" | "legacy"): string;
  /** describe_functions 原文 */
  describeFunctions(functionsJson: string): string;
}

// ---------------------------------------------------------------- wasm 字节来源

/**
 * 宿主注入的 wasm 字节加载器。
 *
 * 浏览器（Vite 构建）默认走 `?url` 显式资产导入（§12.2：唯一允许的 wasm 资产引用方式；
 * **禁止** `new URL('*.wasm', import.meta.url)` —— 那是 PGlite 被 Vite 预打包搞坏资产路径的坑）。
 * Node 宿主（verify 脚本 / modu-server）无法解析 `?url` 说明符，必须用本函数注入 `node:fs` 读取。
 */
type WasmBytesLoader = () => Promise<Uint8Array> | Uint8Array;

let customLoader: WasmBytesLoader | null = null;

export function setWasmBytesLoader(loader: WasmBytesLoader): void {
  customLoader = loader;
  resetKernel();
}

async function loadWasmBytes(): Promise<Uint8Array> {
  // 先取局部：宿主注入的 loader 优先（Node/服务端路径）
  const injected = customLoader;
  if (injected) return new Uint8Array(await injected());
  try {
    // 唯一允许的资产引用方式（§12.2）：?url 让 Vite 把资产纳入构建图并返回正确 URL。
    // Node 直跑 TS 时该说明符不存在 → 进入 catch 给出可读指引。
    const mod = (await import("./vendor/mbel-0.5.0.wasm?url")) as { default: string };
    const response = await fetch(mod.default);
    if (!response.ok) {
      throw new Error(`wasm 资产请求失败：HTTP ${response.status}（${mod.default}）`);
    }
    return new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new MbelCapabilityError(
      `wasm 字节不可得（${detail}）。浏览器环境应走 Vite ?url 资产导入；` +
        `Node/服务端宿主必须先调用 setWasmBytesLoader() 注入 fs 读取。`,
    );
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  // 非安全上下文（http + 非 localhost，如局域网手机访问 hub）没有 crypto.subtle。
  // 这里的 sha256 只做 wasm 字节完整性校验，不承载密钥——纯 JS 实现（FIPS 180-4）
  // 不改变「不匹配即拒绝加载」的安全属性，只保证任何访问视角都校验得了。
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const digest = await subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  return sha256HexPure(bytes);
}

// ---------------------------------------------------------------- 纯 JS SHA-256（仅缺 crypto.subtle 时使用）

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256HexPure(data: Uint8Array): string {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const withPad = new Uint8Array((((data.length + 8) >> 6) + 1) << 6);
  withPad.set(data);
  withPad[data.length] = 0x80;
  const view = new DataView(withPad.buffer);
  view.setUint32(withPad.length - 4, data.length << 3);
  const w = new Uint32Array(64);
  for (let block = 0; block < withPad.length; block += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(block + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]];
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
  }
  return [...h].map((x) => x.toString(16).padStart(8, "0")).join("");
}

// ---------------------------------------------------------------- 加载与单例

let kernelSingleton: MbelKernel | null = null;
let kernelPromise: Promise<MbelKernel> | null = null;
let kernelRevision = 0;
/** 最近一次加载失败的错误（失败可见：渲染层据此显示错误块而不是无限转圈） */
let kernelLastError: unknown = null;
const kernelListeners = new Set<() => void>();

/** 内核是否已就绪（同步读；含 $expr 的渲染据此决定 loading 态） */
export function isKernelReady(): boolean {
  return kernelSingleton !== null;
}

/** 内核就绪版本号（就绪/重置时自增；供 useSyncExternalStore 订阅重渲染） */
export function kernelStateRevision(): number {
  return kernelRevision;
}

/** 最近一次加载失败的错误；null = 没失败过（或失败后已成功重载） */
export function kernelLoadError(): unknown {
  return kernelLastError;
}

/** 懒加载是否正在进行（失败重置 promise 后为 false——此时该显示错误而不是转圈） */
export function kernelLoadPending(): boolean {
  return kernelPromise !== null;
}

export function subscribeKernel(listener: () => void): () => void {
  kernelListeners.add(listener);
  return () => kernelListeners.delete(listener);
}

function notifyKernelListeners(): void {
  kernelRevision += 1;
  for (const listener of kernelListeners) listener();
}

/** 触发懒加载（幂等；promise 单例，失败不缓存以便重试） */
export function loadKernel(): Promise<MbelKernel> {
  if (!kernelPromise) {
    kernelLastError = null;
    kernelPromise = boot().then((kernel) => {
      kernelSingleton = kernel;
      notifyKernelListeners();
      return kernel;
    });
    kernelPromise.catch((error: unknown) => {
      // 失败不缓存：能力缺失/哈希不符是明确错误，但允许调用方修正后重试。
      // 失败必须可见：记下错误并通知订阅者翻转渲染——否则浏览器能力不足时
      // （如 iOS Safari < 26.2 缺 JS String Builtins）界面永远停在「加载中」，
      // 真实原因（编译抛错）连 console 都不一定有人看。
      kernelLastError = error;
      if (kernelPromise) {
        kernelPromise = null;
      }
      notifyKernelListeners();
    });
  }
  return kernelPromise;
}

/** 同步取已就绪的内核；未就绪抛 KernelNotReadyError（调用方据此走 loading 态） */
export function getKernelSync(): MbelKernel {
  if (!kernelSingleton) throw new KernelNotReadyError();
  return kernelSingleton;
}

/** 测试/换 wasm 宿主用：清空单例（不通知，避免渲染层无谓重渲） */
export function resetKernel(): void {
  kernelSingleton = null;
  kernelPromise = null;
  kernelLastError = null;
  notifyKernelListeners();
}

async function boot(): Promise<MbelKernel> {
  const bytes = await loadWasmBytes();

  // sha256 校验（§3.2.2 第 2 条）：不匹配即失败，绝不求值
  const actualHash = await sha256Hex(bytes);
  if (actualHash !== MBEL_WASM_SHA256) throw new MbelHashMismatchError(actualHash);

  // 能力检测（§3.2.2 第 3 条）：两个编译选项缺一不可；不支持 → 可读错误，不做 JS 降级
  const compile = WebAssembly.compile as unknown as (
    bytes: BufferSource,
    options: { builtins: string[]; importedStringConstants: string },
  ) => Promise<WebAssembly.Module>;
  let wasmModule: WebAssembly.Module;
  try {
    wasmModule = await compile(bytes as unknown as ArrayBuffer, {
      builtins: ["js-string"],
      importedStringConstants: "_",
    });
  } catch (error) {
    throw new MbelCapabilityError(
      `WebAssembly 编译失败（${error instanceof Error ? error.message : String(error)}）。` +
        `缺少 JS String Builtins 提案支持是最常见原因。`,
    );
  }

  // 实例化：唯一需要的导入是 MoonBit 运行时时钟，ABI = UInt64 纳秒（BigInt）。
  // 不传 importedStringConstants 会因数百个字符串常量 global 导入而实例化失败。
  let instance: WebAssembly.Instance;
  try {
    instance = await WebAssembly.instantiate(wasmModule, {
      // v0.5.0：now 导入是 i64（必须 BigInt），值域为 Unix 毫秒（wasm 内部 ×1e6 转纳秒）。
      // 旧 v0.3.7 适配传纳秒——升级后 now() 会 Int64 溢出为负，必须回到毫秒。
      __moonbit_time_unstable: { now: () => BigInt(Date.now()) },
    });
  } catch (error) {
    throw new MbelCapabilityError(
      `wasm 实例化失败（${error instanceof Error ? error.message : String(error)}）。` +
        `通常是运行时缺少字符串常量 global 导入支持。`,
    );
  }

  const exports = instance.exports as unknown as WasmExports;
  const check = (fn: unknown, name: string): void => {
    if (typeof fn !== "function") {
      throw new MbelCapabilityError(`wasm 导出缺少 ${name}（产物与 ${MBEL_VERSION} 基线不符）`);
    }
  };
  check(exports.eval_expr, "eval_expr");
  check(exports.eval_checked, "eval_checked");
  check(exports.dump_ast, "dump_ast");
  // 表达式函数是本平台的使用前提（trend 的 .modu/logic/functions.json）：
  // 缺导出 = 拿到了上游旧版产物，直接拒绝加载而不是运行期才发现。
  check(exports.eval_with_functions, "eval_with_functions");
  check(exports.describe_functions, "describe_functions");

  // 一致性语料（dsl-testing-and-formal.md §3.5）：加载即跑，任一不符 → 拒载。
  // 语料锁的是本平台依赖的语义锚点（含「文档宣称但产物不符」的行为），防版本升级悄悄漂移。
  const conformanceFailures = runConformance((source, envJson) => exports.eval_expr(source, envJson, "walk"));
  const nestingFailure = nestingProbe(exports);
  if (nestingFailure) conformanceFailures.push(nestingFailure);
  if (conformanceFailures.length > 0) throw new MbelConformanceError(conformanceFailures);

  return {
    version: MBEL_VERSION,
    sha256: actualHash,
    evalExpr: (source, envJson) => exports.eval_expr(source, envJson, "walk"),
    evalChecked: (source, envJson) => exports.eval_checked(source, envJson, "walk"),
    dumpAst: (source) => exports.dump_ast(source),
    evalWithFunctions: (source, envJson, functionsJson, mode) =>
      exports.eval_with_functions(source, envJson, functionsJson, mode, "walk"),
    describeFunctions: (functionsJson) => exports.describe_functions(functionsJson),
  };
}
