/**
 * License 安装位：`modu license install` 的落点，以及所有子命令的缺省查找。
 *
 * 为什么要有安装位：license 是「一张凭证 + 一把公钥」，散在客户机器上就等于三个环境变量
 * （文件路径、公钥、有时还有公钥文件路径）。安装位把它们收成固定目录，装一次之后
 * `modu license verify` / `mesa-pro` 都不用再带参数。
 *
 * 目录（`MODU_LICENSE_DIR` 可覆盖，测试与多环境用）：
 *   POSIX   ~/.modu/license/
 *   Windows %USERPROFILE%\.modu\license\
 *
 * 文件：
 *   license.txt      base64(payload).base64(signature)，一行
 *   public-key.txt   32 字节 Ed25519 raw key 的 base64，一行
 *   meta.json        安装记录（时间、来源、customer/serial/expiresAt/limits），供人看与排查
 *
 * 纪律：写盘前必须验签（调用方 `licenseCli` 用 contracts 的 verifyLicense 做过），
 * 这里只负责「形状正确的东西才落盘」，不重复实现校验。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** `.mlic` 包的 schema 标识（单文件 JSON，见 docs/requirements/license-install.md）。 */
export const LICENSE_PACKAGE_SCHEMA = "mesa-license/1";

/** 安装位文件名的单一事实源。 */
export const LICENSE_FILES = {
  license: "license.txt",
  publicKey: "public-key.txt",
  meta: "meta.json",
  /** 吊销清单原文（`mesa-revocation/1` 签名文档，只由 `modu license sync` 写入） */
  revocation: "revocation.json",
  /** 轮换凭证原文（`mesa-key-rotation/1`，只由 `modu license sync` 写入——凭证只认 sync 通道） */
  rotation: "rotation.json",
} as const;

export interface LicensePaths {
  dir: string;
  licenseFile: string;
  publicKeyFile: string;
  metaFile: string;
  revocationFile: string;
  rotationFile: string;
}

/** 安装位路径（不保证存在）。 */
export function licensePaths(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): LicensePaths {
  const override = String(env.MODU_LICENSE_DIR ?? "").trim();
  const dir = override || path.join(home, ".modu", "license");
  return {
    dir,
    licenseFile: path.join(dir, LICENSE_FILES.license),
    publicKeyFile: path.join(dir, LICENSE_FILES.publicKey),
    metaFile: path.join(dir, LICENSE_FILES.meta),
    revocationFile: path.join(dir, LICENSE_FILES.revocation),
    rotationFile: path.join(dir, LICENSE_FILES.rotation),
  };
}

export interface LicenseMeta {
  schema?: string;
  installedAt?: string;
  /** 时间锚（单调）：验签成功 / sync 拿到 serverTime 时推进；effectiveNow = max(本机时钟, lastSeenAt) */
  lastSeenAt?: string;
  /** 试用起点（仅 trial license）：首次安装写入，重装/覆盖保留最小值，不从模板重建 */
  trialStartedAt?: string;
  /** 安装来源（包路径或 "manual"），只作排查线索，不参与校验 */
  source?: string;
  customer?: string;
  serial?: string;
  issuedAt?: string;
  expiresAt?: string;
  features?: string[];
  limits?: { projects?: number; plugins?: string[] };
}

export interface InstalledLicense extends LicensePaths {
  license: string;
  publicKey: string;
  meta?: LicenseMeta;
}

/** 读安装位；缺 license 或公钥即视为未安装（返回 undefined）。 */
export function readInstalled(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): InstalledLicense | undefined {
  const paths = licensePaths(env, home);
  if (!existsSync(paths.licenseFile) || !existsSync(paths.publicKeyFile)) return undefined;
  const license = readFileSync(paths.licenseFile, "utf8").trim();
  const publicKey = readFileSync(paths.publicKeyFile, "utf8").trim();
  if (!license || !publicKey) return undefined;
  let meta: LicenseMeta | undefined;
  if (existsSync(paths.metaFile)) {
    try {
      const parsed = JSON.parse(readFileSync(paths.metaFile, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) meta = parsed as LicenseMeta;
    } catch {
      // meta 只是记录，坏了不该让 license 失效
    }
  }
  return { ...paths, license, publicKey, meta };
}

/** 落盘（调用方已验签）。返回写入的文件路径。 */
export function writeInstalled({
  license,
  publicKey,
  meta,
  env = process.env,
  home = os.homedir(),
}: {
  license: string;
  publicKey: string;
  meta?: LicenseMeta;
  env?: NodeJS.ProcessEnv;
  home?: string;
}): LicensePaths {
  const paths = licensePaths(env, home);
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  writeFileSync(paths.licenseFile, `${license.trim()}\n`, { encoding: "utf8", mode: 0o600 });
  writeFileSync(paths.publicKeyFile, `${publicKey.trim()}\n`, { encoding: "utf8", mode: 0o644 });
  // 安装即一次「确认有效」：lastSeenAt 从安装时刻起步（拨表 + 重装旧 license 绕不过时间锚）
  const now = new Date().toISOString();
  const record = { ...meta, schema: LICENSE_PACKAGE_SCHEMA, installedAt: now, lastSeenAt: now };
  writeFileSync(paths.metaFile, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
  return paths;
}

/**
 * 推进时间锚（只在验签成功 / sync 拿到可信 serverTime 时调用）。
 * 只动 meta.json 的 lastSeenAt（取 max，不回退），其余字段原样保留；meta 坏了就地重建。
 */
export function touchLastSeen(nowIso: string, env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): void {
  const paths = licensePaths(env, home);
  if (!existsSync(paths.licenseFile)) return;
  let record: LicenseMeta = {};
  if (existsSync(paths.metaFile)) {
    try {
      const parsed = JSON.parse(readFileSync(paths.metaFile, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) record = parsed as LicenseMeta;
    } catch {
      // meta 只是记录，坏了就地重建
    }
  }
  const current = typeof record.lastSeenAt === "string" && !Number.isNaN(Date.parse(record.lastSeenAt)) ? record.lastSeenAt : undefined;
  const next = current && Date.parse(current) > Date.parse(nowIso) ? current : nowIso;
  if (next === current) return;
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  writeFileSync(paths.metaFile, `${JSON.stringify({ ...record, lastSeenAt: next }, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
}

/** 读吊销清单原文（不存在返回 undefined；内容是否可信由 contracts 的 verifyRevocationList 裁决）。 */
export function readRevocationText(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string | undefined {
  const file = licensePaths(env, home).revocationFile;
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8").trim();
  return text || undefined;
}

/** 落盘吊销清单原文（唯一调用方：`modu license sync`，且验签已过）。 */
export function writeRevocationText(text: string, env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  const paths = licensePaths(env, home);
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  writeFileSync(paths.revocationFile, `${text.trim()}\n`, { encoding: "utf8", mode: 0o644 });
  return paths.revocationFile;
}

/** 读轮换凭证原文（不存在返回 undefined；可信与否由 contracts 的 verifyKeyRotation 裁决）。 */
export function readRotationText(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string | undefined {
  const file = licensePaths(env, home).rotationFile;
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8").trim();
  return text || undefined;
}

/**
 * 落盘轮换凭证原文。**唯一调用方：`modu license sync`**——凭证只认 sync（KV）通道，
 * install/verify/show 及任何 CLI 参数路径都不许写它（license-verification-service.md §1.1 边界 3）。
 */
export function writeRotationText(text: string, env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  const paths = licensePaths(env, home);
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  writeFileSync(paths.rotationFile, `${text.trim()}\n`, { encoding: "utf8", mode: 0o644 });
  return paths.rotationFile;
}

/** 删除安装位里的五个文件与空目录；返回是否真的删了东西。 */
export function removeInstalled(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): { dir: string; removed: string[] } {
  const paths = licensePaths(env, home);
  const removed: string[] = [];
  for (const file of [paths.licenseFile, paths.publicKeyFile, paths.metaFile, paths.revocationFile, paths.rotationFile]) {
    if (!existsSync(file)) continue;
    rmSync(file, { force: true });
    removed.push(file);
  }
  try {
    if (existsSync(paths.dir) && readdirSync(paths.dir).length === 0) rmSync(paths.dir, { recursive: true, force: true });
  } catch {
    // 目录非空/无权限：留着，不影响 license 已删的事实
  }
  return { dir: paths.dir, removed };
}

/** 安装包解析结果（.mlic 单文件 JSON，或含 license.txt/public-key.txt 的目录）。 */
export interface LicensePackage {
  license: string;
  publicKey: string;
  meta?: LicenseMeta;
}

/**
 * 解析安装包。
 *
 *   .mlic   `{ schema, license, publicKey, customer?, serial?, ... }`
 *   目录    含 `license.txt` + `public-key.txt`
 *
 * 形状不对时抛错（错误文案直接给用户，带下一步动作）。
 */
export function readLicensePackage(file: string): LicensePackage {
  if (!existsSync(file)) throw new Error(`安装包不存在：${file}`);

  if (statSync(file).isDirectory()) {
    const licenseFile = path.join(file, LICENSE_FILES.license);
    const keyFile = path.join(file, LICENSE_FILES.publicKey);
    if (!existsSync(licenseFile) || !existsSync(keyFile)) {
      throw new Error(`目录形式的包必须同时含 ${LICENSE_FILES.license} 与 ${LICENSE_FILES.publicKey}：${file}`);
    }
    return { license: readFileSync(licenseFile, "utf8").trim(), publicKey: readFileSync(keyFile, "utf8").trim() };
  }

  const text = readFileSync(file, "utf8").trim();
  if (!text.startsWith("{")) {
    throw new Error(
      `不是 .mlic 包（应为 JSON：{ license, publicKey }）。单张 license 文件请用 --public-key / --public-key-file 一起给。`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`.mlic 解析失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(".mlic 顶层必须是对象");
  const record = parsed as Record<string, unknown>;
  const license = typeof record.license === "string" ? record.license.trim() : "";
  const publicKey = typeof record.publicKey === "string" ? record.publicKey.trim() : "";
  if (!license) throw new Error(".mlic 缺 license");
  if (!publicKey) throw new Error(".mlic 缺 publicKey");
  const { license: _l, publicKey: _p, schema: _s, ...rest } = record;
  return { license, publicKey, meta: rest as LicenseMeta };
}
