/**
 * License 的进程内 API（供 MESA Pro 组合二进制复用；Apache 侧导出面）。
 *
 * 为什么需要它：Pro 的启动器要验「安装位里的 license」（内置主钥锁死 + 时间锚 + 吊销判定），
 * 而这三件事的实现只在 base 侧（trust.ts / licenseCli.ts）。跨仓的 contracts 只带纯验签函数，
 * 不带安装位/锚/吊销这些有 I/O 的语义；让 Pro 自己实现一份会变成第二套判定，且 contracts
 * 版本一错就两边不一致。所以把 base 的判定原样导出成 API，Pro 在**同一进程**里调用。
 *
 * 纪律：本 API 读 `process.env` 与 base 安装位（`~/.modu/license`，`MODU_LICENSE_DIR` 可覆盖），
 * 与 CLI 完全同一份语义（resolveKeyset / evaluateInstalled 都是 licenseCli 的实现）。
 * 不导出内部模块，不提供「自定义公钥/自定义判定」的口子——那等于让 Pro 重写一遍。
 */
import { readFileSync } from "node:fs";
import { existsSync } from "node:fs";

import { effectiveNow } from "@modu/core/license/trust.ts";

import { evaluateInstalled, resolveKeyset, runSync } from "./licenseCli.ts";
import { readInstalled, touchLastSeen } from "./licenseStore.ts";

export type LicenseFailureCode = "LICENSE_REQUIRED" | "LICENSE_KEY_REQUIRED" | "LICENSE_INVALID" | "LICENSE_REVOKED";

export interface LoadedLicense {
  ok: true;
  /** 验签通过的 payload（Pro 从中取 customer/features/limits） */
  payload: Record<string, unknown>;
  licenseFile: string;
  /** 本次验签使用的公钥（base64 raw）：Pro 启动器注入给 base serve 的 license 复验用 */
  publicKey: string;
  /** 非致命警告（忽略外部公钥、吊销清单缺失/过期等） */
  warnings: string[];
}

export interface LicenseFailure {
  ok: false;
  code: LicenseFailureCode;
  message: string;
  reason?: string;
  warnings?: string[];
}

/**
 * 装载并校验 license：钥集合（发行版内置主钥锁死）→ 验签 → 时间锚 → 吊销 fail-closed。
 * 成功时推进 lastSeenAt（一次确认即一次锚推进）。
 *
 * - 缺省读安装位（`~/.modu/license`，`MODU_LICENSE_DIR` 可覆盖）；
 * - 显式给 licenseFile（`--license` / `MESA_LICENSE_FILE` 形态）时用该文件 + 可选显式公钥；
 *   显式文件不存在是硬错误（不悄悄回落安装位）。
 */
export function loadLicense(opts: { licenseFile?: string; publicKey?: string } = {}): LoadedLicense | LicenseFailure {
  const installed = readInstalled();
  // 来源优先级与 Pro 启动器的既有约定一致：显式参数 > MESA_* / MODU_* 环境变量 > 安装位。
  // （base 的 serve 读 MODU_LICENSE_FILE；Pro 生态用 MESA_*，两个前缀在合并点都认。）
  const fromEnv =
    String(process.env.MESA_LICENSE_FILE ?? "").trim() || String(process.env.MODU_LICENSE_FILE ?? "").trim() || undefined;
  const explicitFile = opts.licenseFile?.trim() || fromEnv;
  const licenseFile = explicitFile || installed?.licenseFile;
  if (!licenseFile) {
    return {
      ok: false,
      code: "LICENSE_REQUIRED",
      message: "未找到 license：先跑 modu license install <包>，或用 --license / MESA_LICENSE_FILE 指定",
    };
  }
  if (!existsSync(licenseFile)) {
    return { ok: false, code: "LICENSE_REQUIRED", message: `license 文件不存在：${licenseFile}` };
  }
  const keyset = resolveKeyset({
    explicitKey: opts.publicKey,
    installedKey: installed?.publicKey,
    installedLastSeen: installed?.meta?.lastSeenAt,
  });
  if (keyset.keys.length === 0) {
    return {
      ok: false,
      code: "LICENSE_KEY_REQUIRED",
      message: "缺少公钥：--public-key / MODU_LICENSE_PUBLIC_KEY[_FILE]，或先 modu license install",
    };
  }
  const licenseText = explicitFile ? readFileSync(licenseFile, "utf8").trim() : installed!.license;
  const now = effectiveNow(new Date().toISOString(), installed?.meta?.lastSeenAt);
  const result = evaluateInstalled(licenseText, keyset, now, installed?.meta?.trialStartedAt);
  if (!result.ok) {
    const revoked = typeof result.reason === "string" && result.reason.includes("LICENSE_REVOKED");
    return {
      ok: false,
      code: revoked ? "LICENSE_REVOKED" : "LICENSE_INVALID",
      message: result.reason ?? "license 无效",
      reason: result.reason,
      ...(result.revocation ? { warnings: result.revocation.warnings } : {}),
    };
  }
  touchLastSeen(now);
  return {
    ok: true,
    payload: result.payload as Record<string, unknown>,
    licenseFile,
    publicKey: keyset.primary,
    warnings: result.revocation.warnings,
  };
}

/**
 * 进程内跑一次 `modu license sync`（吊销清单 + 轮换凭证 + serverTime 锚）。
 * 返回 CLI 同款退出码：0 成功 / 1 不可达 / 2 用法（缺 URL）。
 * 调用方应容忍非零（同步 fail-open：本地验签不依赖它）。
 */
export async function runLicenseSync(argv: string[] = [], opts: { timeoutMs?: number } = {}): Promise<number> {
  return await runSync(argv, opts);
}
