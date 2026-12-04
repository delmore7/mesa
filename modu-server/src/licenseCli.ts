/**
 * `modu license install|verify|show|status|uninstall`：离线校验与安装 Ed25519 license。
 *
 * 安装位（见 licenseStore.ts）：POSIX `~/.modu/license/`、Windows `%USERPROFILE%\.modu\license\`，
 * `MODU_LICENSE_DIR` 可覆盖。装过一次之后，verify / show 以及下游的 `mesa-pro` 都可以不带参数。
 *
 * 公钥优先级：--public-key / --public-key-file > MODU_LICENSE_PUBLIC_KEY[_FILE] > 安装位。
 * license 文件优先级：位置参数 > 安装位。
 * 与 server 启动期使用同一份 contracts 实现；退出码 0 有效、1 无效、2 用法错误。
 */
import { existsSync, readFileSync } from "node:fs";

import { parseLicensePayload, verifyLicense } from "@modu/core/license/verify.ts";

import {
  licensePaths,
  readInstalled,
  readLicensePackage,
  removeInstalled,
  writeInstalled,
  type LicenseMeta,
} from "./licenseStore.ts";

const USAGE = `用法：
  modu license install <包> [--public-key <base64> | --public-key-file <文件>] [--force] [--json]
  modu license verify  [license 文件] [--public-key <base64> | --public-key-file <文件>] [--now <RFC3339>] [--json]
  modu license show    [license 文件] [--public-key <base64> | --public-key-file <文件>] [--json]
  modu license status  [--json]
  modu license uninstall [--json]

包形式：
  · .mlic 单文件（JSON：{ schema, license, publicKey, ... }）——推荐，一个文件一条命令
  · 目录（含 license.txt + public-key.txt）
  · 单个 license 文件（需同时给 --public-key / --public-key-file）

安装位：~/.modu/license/（Windows：%USERPROFILE%\\.modu\\license），MODU_LICENSE_DIR 可覆盖。
省略 license 文件与公钥时，verify/show 直接读安装位。`;

/** 带值的 flag（解析位置参数时要把它们的值一起跳过）。 */
const VALUE_FLAGS = ["--public-key", "--public-key-file", "--now", "--out"];

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function has(argv: string[], name: string): boolean {
  return argv.includes(name);
}

/** 位置参数：值型 flag 连值一起跳过，其余 `--x` 跳过。 */
function collectPositionals(argv: string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg.startsWith("--")) {
      if (VALUE_FLAGS.includes(arg)) index += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

/** 公钥：flag > env > 安装位。 */
function resolvePublicKey(argv: string[], installedKey?: string): string | undefined {
  const direct = flag(argv, "--public-key") ?? process.env.MODU_LICENSE_PUBLIC_KEY ?? process.env.MESA_LICENSE_PUBLIC_KEY;
  if (direct) return direct.trim();
  const keyFile =
    flag(argv, "--public-key-file") ?? process.env.MODU_LICENSE_PUBLIC_KEY_FILE ?? process.env.MESA_LICENSE_PUBLIC_KEY_FILE;
  if (keyFile) {
    if (!existsSync(keyFile)) throw new Error(`公钥文件不存在：${keyFile}`);
    return readFileSync(keyFile, "utf8").trim();
  }
  return installedKey;
}

function check(license: string, publicKey: string, now: string) {
  const result = verifyLicense(license, publicKey, now);
  if (!result.ok) return { ok: false as const, reason: result.reason };
  const payload = parseLicensePayload(result.payload);
  if (!payload) return { ok: false as const, reason: "载荷不是 JSON 对象" };
  return { ok: true as const, payload };
}

type Payload = NonNullable<ReturnType<typeof parseLicensePayload>>;

function describe(payload: Payload): Record<string, unknown> {
  return {
    customer: payload.customer,
    serial: payload.serial,
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
    features: payload.features,
    limits: payload.limits,
  };
}

function summarize(payload: Payload): string {
  const limits = payload.limits as { projects?: number; plugins?: string[] } | undefined;
  const plugins = limits?.plugins;
  return [
    `customer: ${payload.customer ?? "?"}`,
    ...(payload.serial ? [`serial: ${payload.serial}`] : []),
    ...(payload.expiresAt ? [`expiresAt: ${payload.expiresAt}`] : []),
    `limits: projects=${limits?.projects ?? "∞"} plugins=${plugins ? plugins.join(",") || "none" : "none"}`,
  ].join("\n  ");
}

/** verify / show 共用：文件与公钥都可缺省，缺省读安装位。 */
function runCheck(argv: string[]): number {
  const json = has(argv, "--json");
  const file = collectPositionals(argv)[0];
  const now = flag(argv, "--now") ?? new Date().toISOString();
  const installed = readInstalled();

  const licenseFile = file ?? installed?.licenseFile;
  if (!licenseFile || !existsSync(licenseFile)) {
    console.error(
      `✗ 未找到 license：${licenseFile ?? "未安装"}${
        file ? "" : "（先跑 modu license install <包>，或用位置参数指定文件）"
      }`,
    );
    return 2;
  }

  let publicKey: string | undefined;
  try {
    publicKey = resolvePublicKey(argv, installed?.publicKey);
  } catch (error) {
    console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  if (!publicKey) {
    console.error(
      "✗ 缺少公钥：--public-key / --public-key-file / MODU_LICENSE_PUBLIC_KEY[_FILE]，或先用 modu license install 安装",
    );
    return 2;
  }

  const result = check(readFileSync(licenseFile, "utf8").trim(), publicKey, now);
  if (json) {
    console.log(
      JSON.stringify(result.ok ? { ok: true, ...describe(result.payload) } : { ok: false, reason: result.reason }, null, 2),
    );
  } else if (result.ok) {
    console.log(`✓ license 有效（${result.payload?.customer ?? "?"}）`);
    console.log(`  ${summarize(result.payload)}`);
    if (!file) console.log(`  安装位: ${installed?.dir ?? licenseFile}`);
  } else {
    console.error(`✗ license 无效：${result.reason}`);
  }
  return result.ok ? 0 : 1;
}

function runInstall(argv: string[]): number {
  const json = has(argv, "--json");
  const force = has(argv, "--force");
  const pkg = collectPositionals(argv)[0];
  if (!pkg) {
    console.error("✗ 缺安装包：modu license install <xxx.mlic>");
    return 2;
  }
  if (!existsSync(pkg)) {
    console.error(`✗ 安装包不存在：${pkg}`);
    return 2;
  }

  // 解析包：.mlic / 目录 / 裸 license 文件（后者必须带公钥）
  let license: string;
  let publicKey: string;
  let meta: LicenseMeta | undefined;
  try {
    const parsed = readLicensePackage(pkg);
    license = parsed.license;
    publicKey = parsed.publicKey;
    meta = parsed.meta;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    let explicitKey: string | undefined;
    try {
      explicitKey = resolvePublicKey(argv);
    } catch (keyError) {
      console.error(`✗ ${keyError instanceof Error ? keyError.message : String(keyError)}`);
      return 2;
    }
    if (!explicitKey) {
      console.error(`✗ ${message}`);
      return 2;
    }
    license = readFileSync(pkg, "utf8").trim();
    publicKey = explicitKey;
  }

  // 先验签再落盘：形状不对的东西不该覆盖已有的好 license
  const result = check(license, publicKey, new Date().toISOString());
  if (!result.ok) {
    console.error(`✗ 安装包里的 license 无效：${result.reason}（未写入安装位）`);
    return 1;
  }
  const payload = result.payload!;
  const existing = readInstalled();
  if (existing) {
    const sameLicense = existing.license === license;
    if (sameLicense) {
      if (json) console.log(JSON.stringify({ ok: true, dir: existing.dir, unchanged: true, ...describe(payload) }, null, 2));
      else console.log(`✓ 已安装同一张 license（${payload.customer ?? "?"}），无需重装\n  ${existing.dir}`);
      return 0;
    }
    if (!force) {
      console.error(
        `✗ 安装位已有另一张 license（${existing.meta?.customer ?? "?"}${
          existing.meta?.serial ? ` / ${existing.meta.serial}` : ""
        }）\n  覆盖请加 --force；查看现状用 modu license status`,
      );
      return 1;
    }
  }

  const paths = writeInstalled({
    license,
    publicKey,
    // 验签过的 payload 覆盖包里的摘要：包被改过时以签名为准
    meta: { ...(meta ?? {}), ...describe(payload), source: pkg } as LicenseMeta,
  });

  if (json) {
    console.log(JSON.stringify({ ok: true, dir: paths.dir, ...describe(payload) }, null, 2));
  } else {
    console.log(`✓ license 已安装到 ${paths.dir}`);
    console.log(`  ${summarize(payload)}`);
    console.log("  mesa-pro / mesa-mcp 现在可以直接运行，不需要再设 license 环境变量");
  }
  return 0;
}

function runStatus(argv: string[]): number {
  const json = has(argv, "--json");
  const installed = readInstalled();
  const paths = licensePaths();
  if (!installed) {
    if (json) console.log(JSON.stringify({ ok: false, installed: false, dir: paths.dir }, null, 2));
    else console.log(`✗ 未安装 license（安装位：${paths.dir}）\n  modu license install <xxx.mlic>`);
    return 1;
  }
  const result = check(installed.license, installed.publicKey, new Date().toISOString());
  if (json) {
    console.log(
      JSON.stringify(
        {
          ok: result.ok,
          installed: true,
          dir: installed.dir,
          ...(result.ok ? describe(result.payload) : { reason: result.reason }),
          installedAt: installed.meta?.installedAt,
          source: installed.meta?.source,
        },
        null,
        2,
      ),
    );
  } else if (result.ok) {
    console.log(`✓ 已安装且有效（${result.payload?.customer ?? "?"}）`);
    console.log(`  ${summarize(result.payload)}`);
    console.log(`  安装位: ${installed.dir}`);
    if (installed.meta?.installedAt) console.log(`  安装于: ${installed.meta.installedAt}`);
  } else {
    console.error(`✗ 已安装但校验失败：${result.reason}\n  安装位: ${installed.dir}`);
  }
  return result.ok ? 0 : 1;
}

function runUninstall(argv: string[]): number {
  const json = has(argv, "--json");
  const removed = removeInstalled();
  if (json) console.log(JSON.stringify({ ok: true, dir: removed.dir, removed: removed.removed }, null, 2));
  else if (removed.removed.length === 0) console.log(`· 安装位本来就没有 license（${removed.dir}）`);
  else console.log(`✓ 已删除 ${removed.removed.length} 个文件：${removed.dir}`);
  return 0;
}

export async function runLicense(argv: string[]): Promise<number> {
  const sub = argv[0];
  if (sub === "install") return runInstall(argv.slice(1));
  if (sub === "status") return runStatus(argv.slice(1));
  if (sub === "uninstall") return runUninstall(argv.slice(1));
  if (sub === "verify" || sub === "show") return runCheck(argv.slice(1));
  console.error(USAGE);
  return 2;
}
