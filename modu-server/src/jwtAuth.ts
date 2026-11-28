/**
 * JWT 认证（server-runtime.md §1）：HS256 签发/校验（jose）+ OIDC 验签（环境门控）。
 *
 * - 密钥 `MODU_JWT_SECRET`；缺失时生成**进程内随机密钥**并在创建时如实告知调用方
 *   （启动日志醒目警告 + `/health.observability.ephemeralJwtSecret: true`——
 *   开发语义，不是默认放行）。
 * - 逃生口 `MODU_AUTH_DISABLED=1`：跳过 token 校验、actor 取请求体（本地开发/既有测试），
 *   由调用方（main.ts）负责打印醒目警告并仅在显式设置时启用。
 * - SSO：`MODU_OIDC_ISSUER` 设置时接受 id_token（jose jwtVerify + createRemoteJWKSet），
 *   `sub`/`preferred_username` 映射到 IAM users；未配置时 OIDC 端点不可用。
 *
 * ## v2.11 ③：token 生命周期
 *
 *  - **TTL**：`MODU_JWT_TTL_SECONDS`（缺省 8h）写进 `exp`；`/api/auth/refresh` 滑动续期，
 *    续期即换发新 jti 并把旧 jti 拉进吊销表（旧 token 立刻失效，不是「等它自然过期」）。
 *  - **jti**：签发时 `jti = crypto.randomUUID()`；`revoke(jti)` 后 `verify()` 直接拒
 *    （`TOKEN_REVOKED`），所以登出是真的登出而不是清 localStorage。
 *  - **失败原因码**：过期/签名不合法/缺 sub/已吊销分别给 `TOKEN_EXPIRED`/`TOKEN_INVALID`/
 *    `TOKEN_REVOKED`（`JwtAuthError.code`），HTTP 层据此回可读的 401 body。
 *  - **跨进程边界（诚实声明）**：吊销表是**本进程内存**的 `Map<jti, exp 秒>`。
 *    两个 serve 实例互相看不见对方的吊销表——在 A 实例登出的 token，在 B 实例上仍然有效
 *    直到自然过期。多实例要真正的登出，得把吊销表挪到共享存储（真 PG 表 / Redis）；
 *    本版没做，也不假称做了。相比之下这几条**是**跨进程的：TTL 到期（写在 token 里）、
 *    改口令失效（判定依据是库里的 `modu_auth_credential.updated_at`，见 main.ts
 *    `authenticateRequest`）、以及 DSN 模式下共享同一张凭据表的实例。
 */
import {
  SignJWT,
  jwtVerify,
  createRemoteJWKSet,
  importPKCS8,
  importSPKI,
  exportJWK,
  calculateJwkThumbprint,
  type JWTPayload,
  type CryptoKey,
} from "jose";

export interface JwtAuthOptions {
  secret?: string;
  /** token 有效期（秒），默认 8h；refresh 为滑动续期 */
  ttlSeconds?: number;
  oidcIssuer?: string;
  /**
   * RS256 签发私钥（PKCS#8 PEM）——workflow-binding.md §10.1-A（M1/L16）：
   * modu 以 IdP 身份给外部系统（工作流引擎）供身份。**与 secret 二选一适用**：
   * 给了 RS256 密钥对就用 RS256，否则回落 HS256（缺省不变，向后兼容零迁移）。
   */
  privateKeyPem?: string;
  /** RS256 验签/发布用公钥（SPKI PEM）；RS256 模式下与 privateKeyPem 必须成对给出 */
  publicKeyPem?: string;
  /** JWKS 的 kid（缺省用 RFC 7638 指纹，稳定且免配置） */
  keyId?: string;
  /** 自签 token 的 `iss` 声明（`MODU_JWT_ISSUER`）：配了就写进 token 并在验签时强制相等（引擎侧 AUTH_ISSUER 必须逐字一致） */
  issuer?: string;
}

/** 验签成功后的身份声明（jti/iat/exp 供生命周期判定用） */
export interface JwtIdentity {
  sub: string;
  username?: string;
  /** 吊销标识（本次改造之前签发的旧 token 没有该字段 → 无法主动吊销，只能等 TTL） */
  jti?: string;
  /** 签发时刻（Unix **秒**；jose 的 iat 就是秒粒度，改口令失效判定要注意这个粒度） */
  iat?: number;
  /** 到期时刻（Unix 秒） */
  exp?: number;
}

/** 认证失败的结构化原因码（HTTP 层据此回 401 + 可读 code） */
export type JwtErrorCode = "TOKEN_EXPIRED" | "TOKEN_INVALID" | "TOKEN_REVOKED";

export class JwtAuthError extends Error {
  // Node 24 直跑 TS 只接受可擦除语法——参数属性会语法崩溃（AGENTS.md §2.2 同类坑），用显式字段
  readonly code: JwtErrorCode;

  constructor(code: JwtErrorCode, message: string) {
    super(message);
    this.name = "JwtAuthError";
    this.code = code;
  }
}

export interface JwtAuth {
  /** 进程内密钥是否为随机生成（不跨重启） */
  readonly ephemeralSecret: boolean;
  readonly issuerConfigured: boolean;
  /** 本实例签发 token 的 TTL（秒）——/health 与测试断言用 */
  readonly ttlSeconds: number;
  /** 签发算法：缺省 HS256；配了 RS256 密钥对即切 RS256（/health.jwksExposed 据此回答） */
  readonly algorithm: "HS256" | "RS256";
  /** 自签 token 的 iss（`MODU_JWT_ISSUER`）；未配置为 null */
  readonly jwtIssuer: string | null;
  sign(user: { id: string; username: string }): Promise<string>;
  /** 验签 + 吊销检查；失败抛 `JwtAuthError`（带原因码） */
  verify(token: string): Promise<JwtIdentity>;
  /** 主动吊销 jti（登出、刷新换发）；`expiresAtSeconds` 缺省按「本实例 TTL 从现在起算」兜底 */
  revoke(jti: string, expiresAtSeconds?: number): void;
  isRevoked(jti: string): boolean;
  /**
   * RS256 模式下的 JWKS 文档（`GET /.well-known/jwks.json` 的 body，含 kid/use/alg）；
   * HS256 模式返回 null（端点据此 404——不暴露就不存在「拿 HS256 密钥当公钥」的错觉）。
   */
  jwks(): Promise<{ keys: Record<string, unknown>[] } | null>;
  /** OIDC id_token 验签（未配置 issuer 时返回 undefined；不做 jti 吊销——那是 IdP 的事） */
  verifyOidc(token: string): Promise<JwtIdentity | undefined>;
}

export function createJwtAuth(options: JwtAuthOptions = {}): JwtAuth {
  const ephemeral = !options.secret;
  const secretKey = new TextEncoder().encode(options.secret ?? crypto.randomUUID() + crypto.randomUUID());
  const ttl = options.ttlSeconds ?? 8 * 3600;
  const oidcIssuer = options.oidcIssuer;
  const jwks = oidcIssuer ? createRemoteJWKSet(new URL(`${oidcIssuer.replace(/\/$/, "")}/.well-known/jwks.json`)) : undefined;

  // ---- RS256（M1/L16：modu 作 IdP）----
  // 密钥对必须成对给出：只有私钥签得出验不了（JWKS 无从发布）、只有公钥验得了签不出——
  // 半套配置是部署事故，启动期直接失败（fail fast），绝不静默回落 HS256。
  const rsPrivate = options.privateKeyPem?.trim();
  const rsPublic = options.publicKeyPem?.trim();
  if (Boolean(rsPrivate) !== Boolean(rsPublic)) {
    throw new Error(
      "RS256 签发需要成对配置：MODU_JWT_PRIVATE_KEY_FILE 与 MODU_JWT_PUBLIC_KEY_FILE 必须同时提供（或都不提供 = 保持 HS256）",
    );
  }
  const rs256 = Boolean(rsPrivate && rsPublic);
  const jwtIssuer = options.issuer?.trim() || null;
  const keysReady: Promise<{ privateKey: CryptoKey; publicKey: CryptoKey; jwksDoc: { keys: Record<string, unknown>[] } }> | null = rs256
    ? (async () => {
        const privateKey = (await importPKCS8(rsPrivate!, "RS256")) as CryptoKey;
        const publicKey = (await importSPKI(rsPublic!, "RS256")) as CryptoKey;
        const jwk = (await exportJWK(publicKey)) as Record<string, unknown>;
        const kid = options.keyId?.trim() || (await calculateJwkThumbprint(jwk as never));
        return { privateKey, publicKey, jwksDoc: { keys: [{ ...jwk, kid, use: "sig", alg: "RS256" }] } };
      })()
    : null;

  /**
   * 进程内吊销表：`jti -> 该 token 的 exp（Unix 秒）`。
   * 记到 exp 为止即可——过期 token 本就被拒，没必要永久占用内存；每次操作前剪枝。
   */
  const revoked = new Map<string, number>();
  const prune = (nowSec: number): void => {
    for (const [jti, expiresAt] of revoked) {
      if (expiresAt <= nowSec) revoked.delete(jti);
    }
  };

  return {
    ephemeralSecret: ephemeral,
    issuerConfigured: Boolean(oidcIssuer),
    ttlSeconds: ttl,
    algorithm: rs256 ? "RS256" : "HS256",
    jwtIssuer,
    async sign(user) {
      const builder = new SignJWT({ username: user.username })
        .setSubject(user.id)
        // jti（v2.11 ③）：没有它就没有「主动注销某一次登录」的能力
        .setJti(crypto.randomUUID())
        .setIssuedAt()
        .setExpirationTime(`${ttl}s`);
      if (jwtIssuer) builder.setIssuer(jwtIssuer);
      if (rs256) {
        const { privateKey, jwksDoc } = (await keysReady)!;
        builder.setProtectedHeader({ alg: "RS256", kid: jwksDoc.keys[0]!.kid as string });
        return builder.sign(privateKey);
      }
      builder.setProtectedHeader({ alg: "HS256" });
      return builder.sign(secretKey);
    },
    async verify(token) {
      let payload: JWTPayload;
      try {
        if (rs256) {
          const { publicKey } = (await keysReady)!;
          ({ payload } = await jwtVerify(token, publicKey, jwtIssuer ? { issuer: jwtIssuer } : undefined));
        } else {
          ({ payload } = await jwtVerify(token, secretKey, jwtIssuer ? { issuer: jwtIssuer } : undefined));
        }
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (code === "ERR_JWT_EXPIRED") {
          throw new JwtAuthError("TOKEN_EXPIRED", "令牌已过期，请重新登录或用 /api/auth/refresh 续期");
        }
        throw new JwtAuthError("TOKEN_INVALID", `令牌校验失败${code ? `（${code}）` : ""}`);
      }
      const identity = requireSubject(payload);
      prune(Math.floor(Date.now() / 1000));
      if (identity.jti && revoked.has(identity.jti)) {
        throw new JwtAuthError("TOKEN_REVOKED", "令牌已注销（已登出或已换发新令牌）");
      }
      return identity;
    },
    revoke(jti, expiresAtSeconds) {
      const nowSec = Math.floor(Date.now() / 1000);
      prune(nowSec);
      revoked.set(jti, expiresAtSeconds && expiresAtSeconds > nowSec ? expiresAtSeconds : nowSec + ttl);
    },
    isRevoked(jti) {
      prune(Math.floor(Date.now() / 1000));
      return revoked.has(jti);
    },
    async jwks() {
      if (!keysReady) return null;
      return (await keysReady).jwksDoc;
    },
    async verifyOidc(token) {
      if (!jwks || !oidcIssuer) return undefined;
      const payload = await jwtVerify(token, jwks, { issuer: oidcIssuer });
      return requireSubject(payload.payload);
    },
  };
}

function requireSubject(payload: JWTPayload): JwtIdentity {
  if (typeof payload.sub !== "string" || payload.sub === "") {
    throw new JwtAuthError("TOKEN_INVALID", "token 缺少 sub（身份声明）");
  }
  return {
    sub: payload.sub,
    username: typeof payload.username === "string" ? payload.username : typeof payload.preferred_username === "string" ? payload.preferred_username : undefined,
    jti: typeof payload.jti === "string" && payload.jti !== "" ? payload.jti : undefined,
    iat: typeof payload.iat === "number" ? payload.iat : undefined,
    exp: typeof payload.exp === "number" ? payload.exp : undefined,
  };
}
