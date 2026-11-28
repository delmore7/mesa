import { Injectable } from "@nestjs/common";
import { SignJWT } from "jose";
import type { Database } from "@workflow/persistence";
import { ConfigService } from "./config";
import { ApiError } from "./common/errors";
import { DatabaseService } from "./database.service";

/**
 * 开发环境登录：用用户名 + 固定密码换 JWT。
 * 仅在非 production 且配置了 AUTH_DEV_SECRET 时启用，生产部署应保持禁用。
 */
@Injectable()
export class DevLoginService {
  private readonly secret: Uint8Array;
  private readonly tenantId = process.env.DEMO_TENANT_ID ?? "11111111-1111-7111-8111-111111111111";
  private readonly password = process.env.DEV_LOGIN_PASSWORD ?? "workflow";

  constructor(
    private readonly config: ConfigService,
    private readonly db: DatabaseService,
  ) {
    this.secret = new TextEncoder().encode(this.config.authSecret);
  }

  get enabled(): boolean {
    return !this.config.isProduction && Boolean(this.config.authSecret);
  }

  async login(username: string, password: string): Promise<{ token: string; user: unknown }> {
    if (!this.enabled) {
      throw ApiError.notFound("Dev login is disabled in production.");
    }
    if (password !== this.password) {
      throw ApiError.unauthenticated("用户名或密码错误。");
    }
    const user = await this.db.db
      .selectFrom("workflow_users")
      .select(["id", "username", "name", "email", "status"])
      .where("tenant_id", "=", this.tenantId)
      .where("username", "=", username)
      .executeTakeFirst() ?? await this.db.db
        .selectFrom("workflow_users")
        .select(["id", "username", "name", "email", "status"])
        .where("tenant_id", "=", this.tenantId)
        .where("id", "=", username)
        .executeTakeFirst();
    if (!user) {
      throw ApiError.notFound(`用户 ${username} 不存在。`);
    }
    if (user.status !== "active") {
      throw ApiError.forbidden("该用户已停用。");
    }

    const token = await new SignJWT({ tid: this.tenantId })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setSubject(user.id)
      .setIssuedAt()
      .setExpirationTime("12h")
      .sign(this.secret);

    return { token, user };
  }
}
