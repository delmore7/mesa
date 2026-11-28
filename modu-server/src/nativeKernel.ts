/**
 * 原生内核（`@modu/native`）的**唯一**装配点：加载得到就用原生镜像，否则回退 core 的 TS 语义源。
 *
 * 为什么必须能回退（L164）：bun 单文件把**构建机**的 `<platform>-<arch>/index.node` 内嵌进每个
 * 目标平台产物（见 `modu-server/build.binary.mjs`），跨平台产物里揣的是别人的二进制格式——
 * Windows exe 里是构建机的 Mach-O/ELF，`require` 必然失败。绑定缺席不该让服务端起不来：
 * core 的 TS 是**语义源**，`verify:native` 逐例相等守护两侧一致，回退只慢一点，不带语义差异。
 *
 * `MODU_NATIVE=off`（也认 0/false/no）强制走 TS：跨平台产物排障与「确认某问题是否来自 native」。
 * 加载失败不抛：服务端起不来比慢一点糟得多；原因记在 `nativeProblem` 并打进启动日志。
 */
import { scopeFilter as tsScopeFilter } from "@modu/core/iam/model.ts";
import { toScopeConditions as tsToScopeConditions } from "@modu/core/iam/scopeConditions.ts";

/** 显式关闭的原生内核开关（与 MODU_CONFIG_WATCH=0 同款手写布尔风格） */
const OFF = /^(0|off|false|no)$/i;

let native: typeof import("@modu/native") | undefined;
let problem: string | undefined;
if (OFF.test((process.env.MODU_NATIVE ?? "").trim())) {
  problem = "MODU_NATIVE=off";
} else {
  try {
    native = await import("@modu/native");
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
  }
}

/** 数据范围判定实际用的内核（启动日志用；不猜——如实说用的是哪一个） */
export const nativeKernel = native ? "native" : "ts";
/** 走 TS 兜底的原因（用 native 时为空） */
export const nativeProblem = problem;

/**
 * 数据范围判定：napi 的 JSON 视界与 core 的联合类型不同形，这里统一成 core 的类型表面
 * （同名同参、逐例相等由 verify:native 守护）。
 */
export const scopeFilter = (native?.scopeFilter ?? tsScopeFilter) as typeof tsScopeFilter;
export const toScopeConditions = (native?.toScopeConditions ?? tsToScopeConditions) as typeof tsToScopeConditions;

/** license 基线（Ed25519）只有原生实现；无原生内核时为 undefined，由调用方决定降级还是拒启 */
export const licenseVerify = native?.licenseVerify;
