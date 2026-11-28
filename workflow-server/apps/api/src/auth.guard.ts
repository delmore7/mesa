import { Injectable, type CanActivate, type ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { createRemoteJWKSet, type JWTVerifyGetKey } from "jose";
import type { FastifyRequest } from "fastify";
import type { Caller } from "./access.service";
import { IS_PUBLIC } from "./auth.decorators";
import { CallerResolver } from "./caller-resolver.service";
import { ApiError } from "./common/errors";
import {
  readStringArrayClaim,
  readStringClaim,
  verifyAuthToken,
} from "./auth-token";
import { ConfigService } from "./config";

@Injectable()
export class AuthGuard implements CanActivate {
  private readonly secret: Uint8Array;
  private readonly jwks: JWTVerifyGetKey | null;

  constructor(
    private readonly reflector: Reflector,
    private readonly config: ConfigService,
    private readonly resolver: CallerResolver,
  ) {
    this.secret = new TextEncoder().encode(config.authSecret);
    this.jwks = config.authJwksUrl ? createRemoteJWKSet(new URL(config.authJwksUrl)) : null;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context
      .switchToHttp()
      .getRequest<FastifyRequest & { caller?: Caller }>();
    const header = request.headers.authorization;
    if (!header?.startsWith("Bearer ")) {
      throw ApiError.unauthenticated();
    }
    const token = header.slice("Bearer ".length).trim();
    if (!token) throw ApiError.unauthenticated();

    let payload: Record<string, unknown>;
    try {
      const verified = await verifyAuthToken(token, this.jwks ?? this.secret, {
        algorithms: this.config.authAlgorithms,
        issuer: this.config.authIssuer,
        audience: this.config.authAudience,
      });
      payload = verified as Record<string, unknown>;
    } catch {
      throw ApiError.unauthenticated("The bearer token is invalid or expired");
    }

    const subject = typeof payload.sub === "string" ? payload.sub : undefined;
    const tenantId =
      readStringClaim(payload, this.config.authTenantClaim) ??
      readStringClaim(payload, "tenant_id");
    if (!subject || !tenantId) {
      throw ApiError.unauthenticated(
        `The token is missing the sub or ${this.config.authTenantClaim} claim`,
      );
    }
    const externalRoles = this.config.authRoleClaim
      ? readStringArrayClaim(payload, this.config.authRoleClaim)
      : [];

    request.caller = await this.resolver.resolve(tenantId, subject, externalRoles);
    return true;
  }
}
