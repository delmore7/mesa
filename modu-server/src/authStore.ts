/**
 * 口令凭据（server-runtime.md §1）：server 自有库 modu_auth_credential。
 *
 * 铁律 1 / studio-scope §1b：口令摘要**绝不进项目目录/项目文件**——IAM 文件只有身份与授权，
 * 口令验证材料在本表。散列用 node:crypto scrypt（格式 `scrypt$<saltHex>$<hashHex>`，
 * 算法标记在头部，bcrypt/argon2 后继可平滑替换）。
 */
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, saltHex, hashHex] = stored.split("$");
  if (scheme !== "scrypt" || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = scryptSync(password, Buffer.from(saltHex, "hex"), expected.length);
  return timingSafeEqual(expected, actual);
}

export class AuthCredentialStore {
  // Node 24 直跑 TS 只接受可擦除语法——参数属性会语法崩溃（AGENTS.md §2.2 同类坑），用显式字段
  private readonly db: import("./store.ts").SqlDatabase;

  constructor(db: import("./store.ts").SqlDatabase) {
    this.db = db;
  }

  /**
   * 设置/重置口令（幂等 upsert）。
   *
   * `forceChange` 决定「下次登录是否要他改口令」，两个调用方口径不同，因此做成显式参数
   * 而不是给个默认 true/false 让人猜：
   *  - 管理员重置（`PUT /api/system/users/:id/credential`）：forceChange = true
   *  - 用户自助改密（`PUT /api/auth/password`）：forceChange = false，同一句 update 清标记
   *  - 播种/首次建号（scripts/seed-example-credentials.ts）：false —— 示例口令本来就是公开的
   */
  async setPassword(userId: string, password: string, options: { forceChange?: boolean } = {}): Promise<void> {
    const forceChange = options.forceChange === true;
    await this.db.query(
      `insert into modu_auth_credential (user_id, password_hash, updated_at, must_change_password)
       values ($1, $2, now(), $3)
       on conflict (user_id) do update set password_hash = $2, updated_at = now(), must_change_password = $3`,
      [userId, hashPassword(password), forceChange],
    );
  }

  /** 该用户是否被要求下次登录改口令（无凭据记录 → false：先建口令才有这件事） */
  async mustChange(userId: string): Promise<boolean> {
    const result = await this.db.query<{ must_change_password: unknown }>(
      "select must_change_password from modu_auth_credential where user_id = $1",
      [userId],
    );
    return result.rows[0]?.must_change_password === true;
  }

  /** 验证：返回是否匹配（用户无凭据记录 = 未设置口令 = 不匹配） */
  async verify(userId: string, password: string): Promise<boolean> {
    const result = await this.db.query<{ password_hash: string }>(
      "select password_hash from modu_auth_credential where user_id = $1",
      [userId],
    );
    const stored = result.rows[0]?.password_hash;
    if (!stored) return false;
    return verifyPassword(password, stored);
  }

  async hasCredential(userId: string): Promise<boolean> {
    const result = await this.db.query<{ user_id: string }>(
      "select user_id from modu_auth_credential where user_id = $1",
      [userId],
    );
    return result.rows.length > 0;
  }

  /**
   * 该用户最后一次**改口令**的时刻（毫秒；无凭据记录 → null）。
   *
   * 它是 v2.11 ③「改口令即失效」的判定依据：token 的 `iat` 早于它 → 拒。
   * 选它而不是选内存里的吊销表，正因为这一条**跨进程**（DSN 模式各实例读同一张表）。
   * `updated_at` 在 PGlite 与真 PG 下形状不同（Date / 字符串），这里统一成毫秒。
   */
  async updatedAt(userId: string): Promise<number | null> {
    const result = await this.db.query<{ updated_at: unknown }>(
      "select updated_at from modu_auth_credential where user_id = $1",
      [userId],
    );
    const raw = result.rows[0]?.updated_at;
    if (raw === null || raw === undefined) return null;
    if (raw instanceof Date) return raw.getTime();
    const parsed = Date.parse(String(raw));
    return Number.isNaN(parsed) ? null : parsed;
  }
}
