/**
 * `modu license install|verify|show|status|uninstall|sync`：离线校验与安装 Ed25519 license，
 * 以及吊销清单/轮换凭证的同步（license-verification-service.md M1）。
 *
 * 安装位（见 licenseStore.ts）：POSIX `~/.modu/license/`、Windows `%USERPROFILE%\.modu\license\`，
 * `MODU_LICENSE_DIR` 可覆盖。装过一次之后，verify / show / sync 以及下游的 `mesa-pro` 都可以不带参数。
 *
 * 公钥优先级（社区/开发形态，内置主钥为空时）：--public-key / --public-key-file > MODU_LICENSE_PUBLIC_KEY[_FILE] > 安装位。
 * 发行版（编译期内置主钥，build.binary.mjs --define 注入）：内置最高，外部输入一律忽略并警告（锁公钥）。
 * license 文件优先级：位置参数 > 安装位。
 * 有效时钟 = max(本机时钟, meta.lastSeenAt)（时间锚，拨表回拨无效）；验签成功才推进锚。
 * 吊销 fail-closed（serial 命中即拒）；同步 fail-open（清单缺失/过期/坏签名只警告不阻断）。
 * 轮换凭证只认 sync 通道：install/verify/show/任何 CLI 参数都不写 rotation.json。
 * 与 server 启动期使用同一份 contracts 实现；退出码 0 有效、1 无效、2 用法错误。
 */
import { existsSync, readFileSync } from "node:fs";

import { parseLicensePayload } from "@modu/core/license/verify.ts";
import {
  DEFAULT_GRACE_DAYS,
  effectiveNow,
  resolveVerifierKeys,
  verifyKeyRotation,
  verifyLicenseWithKeyset,
  verifyRevocationList,
  type RevocationList,
  type VerifierKeySet,
} from "@modu/core/license/trust.ts";

import {
  licensePaths,
  readInstalled,
  readLicensePackage,
  readRevocationText,
  readRotationText,
  removeInstalled,
  touchLastSeen,
  writeInstalled,
  writeRevocationText,
  writeRotationText,
  type LicenseMeta,
} from "./licenseStore.ts";

const USAGE = `用法：
  modu license install <包> [--public-key <base64> | --public-key-file <文件>] [--force] [--json]
  modu license verify  [license 文件] [--public-key <base64> | --public-key-file <文件>] [--now <RFC3339>] [--json]
  modu license show    [license 文件] [--public-key <base64> | --public-key-file <文件>] [--json]
  modu license status  [--json]
  modu license sync    [--url <验签服务地址>] [--json]
  modu license uninstall [--json]

包形式：
  · .mlic 单文件（JSON：{ schema, license, publicKey, ... }）——推荐，一个文件一条命令
  · 目录（含 license.txt + public-key.txt）
  · 单个 license 文件（需同时给 --public-key / --public-key-file）

安装位：~/.modu/license/（Windows：%USERPROFILE%\\.modu\\license），MODU_LICENSE_DIR 可覆盖。
省略 license 文件与公钥时，verify/show 直接读安装位。

sync（吊销与轮换，只走网络通道，不接受本地文件）：
  · 地址优先级：--url > MODU_LICENSE_SYNC_URL（MESA Pro 注入）> MESA_LICENSE_SYNC_URL
  · 拉取 /v1/revocations（吊销清单）与 /v1/rotation（轮换凭证），验签通过才落盘
  · /v1/status 的 serverTime 推进时间锚；同步失败不阻断本地验签（fail-open）
  · 轮换凭证只认 sync 通道写入，--file 注入路径不存在`;

/** 带值的 flag（解析位置参数时要把它们的值一起跳过）。 */
const VALUE_FLAGS = ["--public-key", "--public-key-file", "--now", "--out", "--url"];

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

/** 显式公钥（flag > env，不回落安装位；安装位作为独立来源参与钥集合解析）。 */
function resolveExplicitPublicKey(argv: string[]): string | undefined {
  const direct = flag(argv, "--public-key") ?? process.env.MODU_LICENSE_PUBLIC_KEY ?? process.env.MESA_LICENSE_PUBLIC_KEY;
  if (direct) return direct.trim();
  const keyFile =
    flag(argv, "--public-key-file") ?? process.env.MODU_LICENSE_PUBLIC_KEY_FILE ?? process.env.MESA_LICENSE_PUBLIC_KEY_FILE;
  if (keyFile) {
    if (!existsSync(keyFile)) throw new Error(`公钥文件不存在：${keyFile}`);
    return readFileSync(keyFile, "utf8").trim();
  }
  return undefined;
}

type Payload = NonNullable<ReturnType<typeof parseLicensePayload>>;

/**
 * 钥集合：显式输入（社区形态）+ 安装位 + 已落盘轮换凭证 overlay；发行版由 contracts 常量锁死。
 * packageKey 是安装包自带的公钥（.mlic / 目录形态）：发行版（内置主钥非空）时它被忽略——
 * 发行版装 dev 自签包会被拒，这正是锁公钥的应有语义；社区形态作为显式输入的兜底。
 */
export function resolveKeyset(opts: {
  argv?: string[];
  installedKey?: string;
  installedLastSeen?: string;
  packageKey?: string;
  /** 显式公钥（进程内 API 传入；优先于 argv/env 解析，但发行版内置主钥仍然最高） */
  explicitKey?: string;
} = {}): VerifierKeySet {
  const external = opts.explicitKey?.trim() || resolveExplicitPublicKey(opts.argv ?? []) || opts.packageKey;
  return resolveVerifierKeys({
    external,
    installed: opts.installedKey,
    rotationText: readRotationText(),
    nowIso: effectiveNow(new Date().toISOString(), opts.installedLastSeen),
  });
}

function describe(payload: Payload): Record<string, unknown> {
  return {
    customer: payload.customer,
    serial: payload.serial,
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
    features: payload.features,
    limits: payload.limits,
    ...(payload.graceDays !== undefined ? { graceDays: payload.graceDays } : {}),
    ...(payload.trial === true
      ? { trial: true, trialDays: payload.trialDays }
      : {}),
  };
}

function trialEndsAt(payload: Payload, startedAt: string | undefined): string | undefined {
  if (payload.trial !== true || !startedAt) return undefined;
  const startedMs = Date.parse(startedAt);
  const expiresMs = typeof payload.expiresAt === "string" ? Date.parse(payload.expiresAt) : NaN;
  const days = typeof payload.trialDays === "number" ? payload.trialDays : NaN;
  if (Number.isNaN(startedMs) || Number.isNaN(expiresMs) || !Number.isFinite(days)) return undefined;
  return new Date(Math.min(expiresMs, startedMs + days * 86_400_000)).toISOString();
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

/** 吊销判定的输入与产出（verify/status 共用）。 */
interface RevocationVerdict {
  /** serial 命中吊销清单（fail-closed：调用方必须拒绝） */
  revoked: boolean;
  /** 清单新鲜度与宽限口径（人读/JSON 都用） */
  report?: { stale: boolean; expiresAt: string; graceDays: number; overdueDays?: number; list: RevocationList };
  /** 非致命警告行（清单坏/过期/缺公钥来源被忽略等） */
  warnings: string[];
}

export function judgeRevocation(serial: unknown, keys: VerifierKeySet, now: string, payload: Payload): RevocationVerdict {
  const warnings: string[] = [...keys.warnings];
  if (keys.ignoredExternal.length > 0) {
    warnings.push(`发行版已内置主钥，忽略外部公钥输入（${keys.ignoredExternal.join("、")}）`);
  }
  const text = readRevocationText();
  if (!text) {
    return { revoked: false, warnings: [...warnings, "吊销清单缺失（未 sync 过）；本地验签不受影响"] };
  }
  const check = verifyRevocationList(text, keys.keys, now);
  if (!check.ok) {
    return { revoked: false, warnings: [...warnings, `吊销清单无效（忽略）:${check.reason}`] };
  }
  const list = check.list!;
  const graceDays = typeof payload.graceDays === "number" && payload.graceDays > 0 ? payload.graceDays : DEFAULT_GRACE_DAYS;
  const serialText = typeof serial === "string" ? serial : "";
  const revoked = serialText !== "" && list.revoked.includes(serialText);
  let overdueDays: number | undefined;
  if (check.stale) {
    overdueDays = Math.max(0, Math.floor((Date.parse(now) - Date.parse(list.expiresAt)) / 86_400_000));
    warnings.push(`吊销清单已过期 ${overdueDays} 天（宽限 ${graceDays} 天内继续放行，请尽快 modu license sync）`);
  }
  return { revoked, report: { stale: check.stale, expiresAt: list.expiresAt, graceDays, overdueDays, list }, warnings };
}

function printWarnings(warnings: string[]): void {
  for (const line of warnings) console.error(`  ⚠ ${line}`);
}

/** 验签 + 吊销判定 + 时间锚推进。verify/show/status 共用核心。 */
export function evaluateInstalled(
  licenseText: string,
  keyset: VerifierKeySet,
  now: string,
  trialStartedAt?: string,
): { ok: true; payload: Payload; revocation: RevocationVerdict } | { ok: false; reason: string; revocation?: RevocationVerdict } {
  const check = verifyLicenseWithKeyset(licenseText, keyset, now, trialStartedAt ? { trialStartedAt } : {});
  if (!check.ok) return { ok: false, reason: check.reason ?? "验签失败" };
  const payload = parseLicensePayload(check.payload);
  if (!payload) return { ok: false, reason: "载荷不是 JSON 对象" };
  const revocation = judgeRevocation(payload.serial, keyset, now, payload);
  if (revocation.revoked) {
    const serial = typeof payload.serial === "string" ? payload.serial : "?";
    return { ok: false, reason: `LICENSE_REVOKED（serial ${serial} 已被吊销）`, revocation };
  }
  return { ok: true, payload, revocation };
}

/** verify / show 共用：文件与公钥都可缺省，缺省读安装位。 */
function runCheck(argv: string[]): number {
  const json = has(argv, "--json");
  const file = collectPositionals(argv)[0];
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

  let keyset: VerifierKeySet;
  try {
    keyset = resolveKeyset({ argv, installedKey: installed?.publicKey, installedLastSeen: installed?.meta?.lastSeenAt });
  } catch (error) {
    console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  if (keyset.keys.length === 0) {
    console.error(
      "✗ 缺少公钥：--public-key / --public-key-file / MODU_LICENSE_PUBLIC_KEY[_FILE]，或先用 modu license install 安装",
    );
    return 2;
  }

  // --now 模拟「本机时钟」，仍受 lastSeenAt 锚约束（effectiveNow = max）
  const now = effectiveNow(flag(argv, "--now") ?? new Date().toISOString(), installed?.meta?.lastSeenAt);
  const result = evaluateInstalled(readFileSync(licenseFile, "utf8").trim(), keyset, now, installed?.meta?.trialStartedAt);

  if (json) {
    // stdout 只放 JSON：警告进 warnings 字段（调用方一个 JSON 拿全，stderr 不产生解析噪音）
    const warnings = result.revocation?.warnings ?? [];
    const base = result.ok
      ? { ok: true, ...describe(result.payload), ...(result.revocation.report ? { revocation: result.revocation.report } : {}) }
      : { ok: false, reason: result.reason };
    console.log(JSON.stringify(warnings.length > 0 ? { ...base, warnings } : base, null, 2));
  } else if (result.ok) {
    console.log(`✓ license 有效（${result.payload?.customer ?? "?"}）`);
    console.log(`  ${summarize(result.payload)}`);
    if (keyset.rotation) {
      console.log(
        `  验签钥：${keyset.primaryRetired ? "主钥已退役，轮换后公钥" : "主钥 + 轮换后公钥并行"}（retireAt: ${keyset.rotation.retireAt}）`,
      );
    }
    if (!file) console.log(`  安装位: ${installed?.dir ?? licenseFile}`);
    if (result.revocation) printWarnings(result.revocation.warnings);
  } else {
    console.error(`✗ license 无效：${result.reason}`);
    if (result.revocation) printWarnings(result.revocation.warnings);
  }

  if (result.ok) touchLastSeen(now);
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
      explicitKey = resolveExplicitPublicKey(argv);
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

  // 先验签再落盘：形状不对的东西不该覆盖已有的好 license。
  // 验签走完整钥集合：发行版（内置主钥）装 dev 自签 license 会被拒——这是锁公钥的应有语义。
  const keyset = resolveKeyset({ argv, packageKey: publicKey });
  if (keyset.keys.length === 0) {
    console.error("✗ 缺少公钥：--public-key / --public-key-file / MODU_LICENSE_PUBLIC_KEY[_FILE]，或先用 modu license install 安装");
    return 2;
  }
  const result = evaluateInstalled(license, keyset, effectiveNow(new Date().toISOString(), undefined));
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
    meta: {
      ...(meta ?? {}),
      ...describe(payload),
      source: pkg,
      // 试用起点只在首次安装时写入；覆盖安装保留原锚，不能靠重装拉长试用期。
      ...(payload.trial === true
        ? {
            trialStartedAt:
              existing?.meta?.trialStartedAt && !Number.isNaN(Date.parse(existing.meta.trialStartedAt))
                ? existing.meta.trialStartedAt
                : new Date().toISOString(),
          }
        : {}),
    } as LicenseMeta,
  });

  if (json) {
    console.log(JSON.stringify({ ok: true, dir: paths.dir, ...describe(payload) }, null, 2));
  } else {
    console.log(`✓ license 已安装到 ${paths.dir}`);
    console.log(`  ${summarize(payload)}`);
    console.log("  mesa-pro / mesa-mcp 现在可以直接运行，不需要再设 license 环境变量");
    console.log("  可选：modu license sync 同步吊销清单（MODU_LICENSE_SYNC_URL / --url）");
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
  const keyset = resolveKeyset({ argv, installedKey: installed.publicKey, installedLastSeen: installed.meta?.lastSeenAt });
  if (keyset.keys.length === 0) {
    console.error("✗ 缺少公钥：--public-key / --public-key-file / MODU_LICENSE_PUBLIC_KEY[_FILE]，或先用 modu license install 安装");
    return 2;
  }
  const now = effectiveNow(new Date().toISOString(), installed.meta?.lastSeenAt);
  const result = evaluateInstalled(installed.license, keyset, now, installed.meta?.trialStartedAt);

  if (json) {
    console.log(
      JSON.stringify(
        {
          ok: result.ok,
          installed: true,
          dir: installed.dir,
          ...(result.ok ? describe(result.payload) : { reason: result.reason }),
          installedAt: installed.meta?.installedAt,
          lastSeenAt: installed.meta?.lastSeenAt,
          source: installed.meta?.source,
          ...(result.ok && result.payload.trial === true
            ? {
                trial: true,
                trialDays: result.payload.trialDays,
                trialStartedAt: installed.meta?.trialStartedAt,
                trialEndsAt: trialEndsAt(result.payload, installed.meta?.trialStartedAt),
              }
            : {}),
          keys: { count: keyset.keys.length, rotation: keyset.rotation ? { retireAt: keyset.rotation.retireAt, primaryRetired: keyset.primaryRetired } : undefined },
          ...(result.revocation?.report ? { revocation: result.revocation.report } : {}),
          warnings: result.revocation?.warnings ?? [],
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
    if (installed.meta?.lastSeenAt) console.log(`  时间锚: ${installed.meta.lastSeenAt}`);
    if (keyset.rotation) {
      console.log(`  验签钥: ${keyset.primaryRetired ? "主钥已退役（轮换后公钥）" : "主钥 + 轮换后公钥并行"}，retireAt ${keyset.rotation.retireAt}`);
    }
    if (result.revocation?.report) {
      console.log(`  吊销清单: ${result.revocation.report.stale ? `已过期（宽限 ${result.revocation.report.graceDays} 天）` : "新鲜"}，覆盖 ${result.revocation.report.list.revoked.length} 个 serial`);
    }
  } else {
    console.error(`✗ 已安装但校验失败：${result.reason}\n  安装位: ${installed.dir}`);
  }
  if (!json && result.revocation) printWarnings(result.revocation.warnings);

  if (result.ok) touchLastSeen(now);
  return result.ok ? 0 : 1;
}

// ---------------------------------------------------------------- sync（吊销与轮换的网络通道）

interface SyncOutcome {
  url: string;
  revocation?: { expiresAt: string; count: number; stale: boolean };
  rotation?: { newPublicKey: string; retireAt: string };
  lastSeenAt?: string;
  warnings: string[];
}

async function fetchText(url: string, timeoutMs = 15_000): Promise<{ status: number; text: string } | undefined> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
    const text = await response.text();
    return { status: response.status, text };
  } catch {
    return undefined;
  }
}

export async function runSync(argv: string[], opts: { timeoutMs?: number } = {}): Promise<number> {
  const json = has(argv, "--json");
  const positionals = collectPositionals(argv);
  if (positionals.length > 0) {
    // 凭证与清单只认网络通道：本地文件注入路径在参数面上就不存在（license-verification-service.md §1.1 边界 3）
    console.error(`✗ sync 不接受文件参数（收到：${positionals.join("、")}）；吊销清单与轮换凭证只从验签服务拉取`);
    return 2;
  }
  const url = (flag(argv, "--url") ?? process.env.MODU_LICENSE_SYNC_URL ?? process.env.MESA_LICENSE_SYNC_URL ?? "").trim();
  if (!url) {
    console.error("✗ 缺少验签服务地址：--url <地址>，或设 MODU_LICENSE_SYNC_URL（MESA Pro 启动器注入）");
    return 2;
  }
  if (!/^https?:\/\//.test(url)) {
    console.error(`✗ 验签服务地址必须是 http(s) URL：${url}`);
    return 2;
  }

  const installed = readInstalled();
  const base = url.replace(/\/+$/, "");
  const now = effectiveNow(new Date().toISOString(), installed?.meta?.lastSeenAt);
  const keyset = resolveKeyset({ argv, installedKey: installed?.publicKey, installedLastSeen: installed?.meta?.lastSeenAt });
  if (keyset.primary === "") {
    console.error("✗ 缺少公钥（先 modu license install，或 --public-key）：sync 拉回的文档无法验签");
    return 2;
  }

  const warnings: string[] = [];
  const outcome: SyncOutcome = { url: base, warnings };

  // 1) 轮换凭证：用主钥验（主钥签的凭证，见 trust.ts 文件头纪律 2）；验过才落盘，之后钥集合随之更新
  const fetchOpts = opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {};
  const rotationResponse = await fetchText(`${base}/v1/rotation`, fetchOpts.timeoutMs);
  if (rotationResponse && rotationResponse.status === 200 && rotationResponse.text.trim()) {
    const check = verifyKeyRotation(rotationResponse.text, keyset.primary, now);
    if (check.ok && check.rotation) {
      writeRotationText(rotationResponse.text);
      outcome.rotation = { newPublicKey: `${check.rotation.newPublicKey.slice(0, 8)}…`, retireAt: check.rotation.retireAt };
    } else {
      warnings.push(`服务端轮换凭证无效（不落盘）：${check.reason}`);
    }
  }

  // 2) 吊销清单：用「凭证应用后」的钥集合验（发行商换钥当批新清单用新钥签）
  const keysetAfterRotation = resolveKeyset({ argv, installedKey: installed?.publicKey, installedLastSeen: installed?.meta?.lastSeenAt });
  const revocationResponse = await fetchText(`${base}/v1/revocations`, fetchOpts.timeoutMs);
  if (revocationResponse && revocationResponse.status === 200 && revocationResponse.text.trim()) {
    const check = verifyRevocationList(revocationResponse.text, keysetAfterRotation.keys, now);
    if (check.ok && check.list) {
      writeRevocationText(revocationResponse.text);
      outcome.revocation = { expiresAt: check.list.expiresAt, count: check.list.revoked.length, stale: check.stale };
    } else {
      warnings.push(`服务端吊销清单无效（不落盘）：${check.reason}`);
    }
  } else if (revocationResponse && revocationResponse.status !== 200) {
    warnings.push(`/v1/revocations 返回 ${revocationResponse.status}（清单未更新，本地验签不受影响）`);
  }

  // 3) serverTime 推进时间锚（尽力而为，失败不致命）
  let serverTime: string | undefined;
  const statusResponse = await fetchText(`${base}/v1/status`, fetchOpts.timeoutMs);
  if (statusResponse && statusResponse.status === 200) {
    try {
      const parsed = JSON.parse(statusResponse.text) as { serverTime?: unknown };
      if (typeof parsed.serverTime === "string" && !Number.isNaN(Date.parse(parsed.serverTime))) serverTime = parsed.serverTime;
    } catch {
      /* status 坏了不影响 sync 主目标 */
    }
  }
  const next = serverTime ? effectiveNow(effectiveNow(new Date().toISOString(), serverTime), installed?.meta?.lastSeenAt) : now;
  if (installed?.licenseFile) {
    touchLastSeen(next);
    outcome.lastSeenAt = next;
  } else {
    warnings.push("未安装 license（MODU_LICENSE_FILE 形态）：serverTime 只校验不落锚");
  }

  const unreachable = !rotationResponse && !revocationResponse && !statusResponse;
  if (unreachable) {
    console.error(`✗ 验签服务不可达：${base}（本地验签不受影响，吊销时效降级到宽限期）`);
    return 1;
  }

  if (json) {
    console.log(JSON.stringify({ ok: true, ...outcome, warnings: outcome.warnings.length > 0 ? outcome.warnings : undefined }, null, 2));
  } else {
    console.log(`✓ 已同步 ${base}`);
    if (outcome.revocation) {
      console.log(`  吊销清单: ${outcome.revocation.count} 个 serial，有效期至 ${outcome.revocation.expiresAt}${outcome.revocation.stale ? "（已过期，宽限中）" : ""}`);
    } else {
      console.log("  吊销清单: 未获取（警告见下）");
    }
    if (outcome.rotation) console.log(`  轮换凭证: 新公钥 ${outcome.rotation.newPublicKey}，retireAt ${outcome.rotation.retireAt}`);
    if (outcome.lastSeenAt) console.log(`  时间锚: ${outcome.lastSeenAt}`);
    printWarnings(warnings);
  }
  return 0;
}

export async function runLicense(argv: string[]): Promise<number> {
  const sub = argv[0];
  if (sub === "install") return runInstall(argv.slice(1));
  if (sub === "status") return runStatus(argv.slice(1));
  if (sub === "uninstall") return runUninstall(argv.slice(1));
  if (sub === "sync") return await runSync(argv.slice(1));
  if (sub === "verify" || sub === "show") return runCheck(argv.slice(1));
  console.error(USAGE);
  return 2;
}

function runUninstall(argv: string[]): number {
  const json = has(argv, "--json");
  const removed = removeInstalled();
  if (json) console.log(JSON.stringify({ ok: true, dir: removed.dir, removed: removed.removed }, null, 2));
  else if (removed.removed.length === 0) console.log(`· 安装位本来就没有 license（${removed.dir}）`);
  else console.log(`✓ 已删除 ${removed.removed.length} 个文件：${removed.dir}`);
  return 0;
}
