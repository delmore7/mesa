/**
 * 口令摘要（P5 口令硬化：argon2id）。
 *
 * 为什么单独一个文件：平台 IAM（`iam/seed.ts`）与项目骨架（`system/`）都要用同一个
 * 实现。放在公共位置，两处依赖它、而**不互相依赖**——否则骨架会与平台 IAM 纠缠，
 * 而它们的生命周期本就不同（骨架随项目走，IAM 属平台）。
 *
 * 算法演进：
 *  - 新摘要一律 argon2id（RFC 9106），PHC 风格串 `argon2id$v=19$m=…,t=…,p=…$<盐>$<摘要>`，
 *    参数随摘要存档，验证时按存档参数重算（后续调参不用改存量数据）。
 *  - 旧数据带 `fnv1a$` 前缀：验证走旧算法，成功即产出 argon2id 新摘要并交由调用方
 *    注入的回调落库（渐进升级）；失败按失败处理，**绝不静默降级**。
 *
 * 同步是刻意的：浏览器本地认证没有服务端可做 KDF 排队（argon2id 在本机实测约
 * 数十毫秒，登录时阻塞主线程一次可接受）。服务端化后可换 native argon2，
 * 摘要串格式与升级回调约定不变。见 docs/requirements/iam.md。
 */
import { argon2id } from "@noble/hashes/argon2.js";

/** 演示账号的初始口令（登录页与种子数据共用；**不进任何配置文件**） */
export const DEMO_PASSWORD = "modu1234";

/** 口令下限 */
export const MIN_PASSWORD_LENGTH = 6;

// ---------------------------------------------------------------- argon2id

/**
 * argon2id 成本参数：OWASP 口令存储备忘录的第一档推荐（m=19 MiB, t=2, p=1）。
 * 本机（Node/浏览器 JS 实现）实测单次约 70ms；服务端换 native 实现后应保持同档。
 */
export const ARGON2ID_PARAMS = { m: 19456, t: 2, p: 1, dkLen: 32 } as const;

/** 摘要前缀（也是识别「新格式」的唯一判据） */
export const ARGON2ID_PREFIX = "argon2id$";

/** 旧摘要前缀（FNV 时代遗留；只允许出现在存量数据与迁移验证里） */
export const LEGACY_PREFIX = "fnv1a$";

/** 是否为待渐进升级的旧摘要 */
export function isLegacyHash(hash: string): boolean {
  return hash.startsWith(LEGACY_PREFIX);
}

// Node 16+ 与浏览器都有 btoa/atob；这里只编码 16~32 字节，无跨边界隐患
function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** 常数时间比较（避免按字节短路泄漏摘要信息） */
function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a[index]! ^ b[index]!;
  return diff === 0;
}

/** 生成 argon2id 摘要（随机盐；同口令两次结果不同） */
export function hashPassword(password: string): string {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const hash = argon2id(password, salt, { ...ARGON2ID_PARAMS });
  return `${ARGON2ID_PREFIX}v=19$m=${ARGON2ID_PARAMS.m},t=${ARGON2ID_PARAMS.t},p=${ARGON2ID_PARAMS.p}$${toBase64Url(salt)}$${toBase64Url(hash)}`;
}

function verifyArgon2id(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 5 || parts[0] !== "argon2id" || parts[1] !== "v=19") return false;
  const params = Object.fromEntries(parts[2]!.split(",").map((pair) => pair.split("=") as [string, string]));
  const m = Number(params.m);
  const t = Number(params.t);
  const p = Number(params.p);
  if (!Number.isInteger(m) || !Number.isInteger(t) || !Number.isInteger(p) || m <= 0 || t <= 0 || p <= 0) {
    return false;
  }
  try {
    const salt = fromBase64Url(parts[3]!);
    const expected = fromBase64Url(parts[4]!);
    if (salt.length === 0 || expected.length === 0) return false;
    const actual = argon2id(password, salt, { m, t, p, dkLen: expected.length });
    return timingSafeEqual(actual, expected);
  } catch {
    // 参数越界 / 编码损坏：按口令错误处理，不抛出（验证入口不能被脏数据打崩）
    return false;
  }
}

// ---------------------------------------------------------------- 旧算法（仅迁移用）

/**
 * FNV-1a 变体 + 固定盐。**不具备安全性**，仅用于旧摘要（`fnv1a$`）的迁移验证；
 * 禁止用于生成新摘要——新口令一律 `hashPassword()`。
 */
export function weakHash(password: string): string {
  const salt = "oct-modu-v1";
  let hash = 0x811c9dc5;
  const input = `${salt}:${password}`;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `fnv1a$${hash.toString(16).padStart(8, "0")}`;
}

// ---------------------------------------------------------------- 验证 + 渐进升级

/** 摘要升级状态：none=无需升级；written=已由回调写入新摘要；pending=已升级待写入 */
export type PasswordUpgradeStatus = "none" | "written" | "pending";

export interface PasswordVerifyResult {
  ok: boolean;
  upgrade: { status: PasswordUpgradeStatus; newHash?: string };
}

/**
 * 改写落库回调：旧摘要验证成功后，用产出的 argon2id 新摘要就地改写存量记录。
 * 做成回调的原因：本模块不认识任何存储——系统骨架写 PGlite、浏览器 store 写自有库、
 * 服务端化后写 server 库，同一段验证/升级逻辑由各自注入写点复用。
 * 传入 `undefined`（调用方今天无处可写）时返回 `pending` + `newHash`，由调用方决定
 * 如何持久化，**别伪造成功**。
 */
export type PasswordUpgradeSink = (newHash: string) => void;

export function verifyPassword(password: string, stored: string, onUpgrade?: PasswordUpgradeSink): PasswordVerifyResult {
  if (!stored) return { ok: false, upgrade: { status: "none" } };
  if (stored.startsWith(ARGON2ID_PREFIX)) {
    return { ok: verifyArgon2id(password, stored), upgrade: { status: "none" } };
  }
  if (isLegacyHash(stored)) {
    if (weakHash(password) !== stored) {
      // 旧口令错误：按失败处理，绝不升级、绝不静默降级
      return { ok: false, upgrade: { status: "none" } };
    }
    const newHash = hashPassword(password);
    if (onUpgrade) {
      onUpgrade(newHash);
      return { ok: true, upgrade: { status: "written", newHash } };
    }
    return { ok: true, upgrade: { status: "pending", newHash } };
  }
  // 未知前缀（含服务端 scrypt$ 等）：按失败处理，不猜算法
  return { ok: false, upgrade: { status: "none" } };
}

// ---------------------------------------------------------------- 强度与首登改口令

/** 口令强度校验（返回错误文案，undefined = 通过） */
export function validatePassword(password: string): string | undefined {
  if (password.length < MIN_PASSWORD_LENGTH) return `口令至少 ${MIN_PASSWORD_LENGTH} 位`;
  return undefined;
}

/**
 * 种子 admin 首登强制改口令（P5 纯逻辑）。
 *
 * 只定义判定与标记数据，**不在本模块写库**：落库位置是服务端
 * `modu_auth_credential.must_change_password`，两个写点都由调用方决定 ——
 * 管理员重置（`PUT /api/system/users/:id/credential`）置 true，
 * 用户自助改密（`PUT /api/auth/password`）在同一次写里清成 false。
 *
 * 接线于 2026-11-11 完成（此前的 TODO(P2 服务端化) 已兑现）：
 * 登录响应带 `mustChangePassword`，登录页据此先让用户设新口令再放行，
 * 登录本身不因此失败（阻断会让忘了新口令的人连改口令的入口都到不了）。
 * 门禁：`scripts/verify-runtime.ts` 的「首登改口令」段（标记置位 → 登录带标记 →
 * 自助改密清标记 → 旧口令失效 → 换发的 token 可用）。
 */
export interface MustChangePasswordFlag {
  mustChangePassword?: boolean;
}

/** 种子 admin 的初始标记（播种时由调用方合入用户记录） */
export const SEED_MUST_CHANGE_PASSWORD: MustChangePasswordFlag = { mustChangePassword: true };

/** 改密成功后的标记补丁（调用方经回调写回，纯数据） */
export const PASSWORD_CHANGE_CLEARED: MustChangePasswordFlag = { mustChangePassword: false };

/** 是否需要强制改口令（标记存在且为 true） */
export function needsPasswordChange(user: MustChangePasswordFlag | undefined): boolean {
  return user?.mustChangePassword === true;
}
