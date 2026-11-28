import { Injectable } from "@nestjs/common";

function boolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

function trimToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function parseStorage(value: string | undefined): "local" | "s3" {
  const normalized = (value ?? "local").trim().toLowerCase();
  if (normalized === "local" || normalized === "filesystem" || normalized === "fs") {
    return "local";
  }
  if (normalized === "s3" || normalized === "silo" || normalized === "minio") {
    return "s3";
  }
  throw new Error(`ATTACHMENT_STORAGE must be 'local' or 's3', received '${value}'`);
}

@Injectable()
export class ConfigService {
  readonly nodeEnv = process.env.NODE_ENV ?? "development";
  readonly isProduction = this.nodeEnv === "production";
  readonly version = process.env.APP_VERSION ?? "0.0.0";
  readonly port = Number(process.env.PORT ?? 8090);
  readonly host = process.env.HOST ?? "0.0.0.0";
  readonly databaseUrl =
    process.env.DATABASE_URL ?? "postgres://workflow:workflow@localhost:5432/workflow";
  readonly dbPoolMax = Number(process.env.DB_POOL_MAX ?? 10);
  readonly dbIdleTimeoutMs = Number(process.env.DB_IDLE_TIMEOUT_MS ?? 30_000);
  readonly dbConnectTimeoutMs = Number(process.env.DB_CONNECT_TIMEOUT_MS ?? 5_000);
  readonly authSecret = this.resolveAuthSecret();
  readonly authIssuer = process.env.AUTH_ISSUER;
  readonly authAudience = process.env.AUTH_AUDIENCE;
  readonly authJwksUrl = process.env.AUTH_JWKS_URL;
  readonly authTenantClaim = process.env.AUTH_TENANT_CLAIM ?? "tid";
  readonly authRoleClaim = process.env.AUTH_ROLE_CLAIM;
  readonly attachmentsDir = process.env.ATTACHMENT_DIR ?? "./.attachments";
  readonly attachmentsMaxBytes = Number(process.env.ATTACHMENT_MAX_BYTES ?? 20 * 1024 * 1024);
  /** `local` (filesystem, default) or `s3` (Silo / MinIO / AWS S3 compatible). */
  readonly attachmentsStorage = parseStorage(process.env.ATTACHMENT_STORAGE);
  readonly s3Endpoint = trimToUndefined(process.env.S3_ENDPOINT);
  readonly s3Region = process.env.S3_REGION ?? "us-east-1";
  readonly s3Bucket = process.env.S3_BUCKET ?? "workflow-attachments";
  readonly s3AccessKeyId = trimToUndefined(process.env.S3_ACCESS_KEY_ID);
  readonly s3SecretAccessKey = trimToUndefined(process.env.S3_SECRET_ACCESS_KEY);
  readonly s3SessionToken = trimToUndefined(process.env.S3_SESSION_TOKEN);
  readonly s3Prefix = process.env.S3_PREFIX ?? "";
  readonly s3ForcePathStyle = boolean(process.env.S3_FORCE_PATH_STYLE, true);
  readonly s3CreateBucket = boolean(process.env.S3_CREATE_BUCKET, !this.isProduction);
  readonly rateLimitMax = Number(process.env.RATE_LIMIT_MAX ?? 600);
  readonly rateLimitWindowMs = Number(process.env.RATE_LIMIT_WINDOW_MS ?? 60_000);
  readonly rlsEnabled = process.env.RLS_ENABLED === "true";
  readonly rlsRole = process.env.RLS_ROLE ?? "workflow_app";
  readonly authAlgorithms = (
    process.env.AUTH_ALGORITHMS ??
    (process.env.AUTH_JWKS_URL ? "RS256,ES256" : "HS256")
  )
    .split(",")
    .map((algorithm) => algorithm.trim())
    .filter(Boolean);
  readonly autoMigrate = boolean(process.env.AUTO_MIGRATE, !this.isProduction);
  readonly seedDemo = boolean(process.env.SEED_DEMO, !this.isProduction);
  readonly corsOrigins = (process.env.CORS_ORIGINS ?? "*")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  validate(): void {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(this.rlsRole)) {
      throw new Error("RLS_ROLE must be a simple PostgreSQL identifier");
    }
    if (this.authJwksUrl) {
      try {
        new URL(this.authJwksUrl);
      } catch {
        throw new Error("AUTH_JWKS_URL must be an absolute URL");
      }
      if (!this.authIssuer) {
        throw new Error("AUTH_ISSUER is required when AUTH_JWKS_URL is configured");
      }
      if (this.authAlgorithms.includes("HS256")) {
        throw new Error("HS256 cannot be combined with AUTH_JWKS_URL");
      }
    }
    if (this.isProduction && !this.authJwksUrl && this.authSecret === "dev-only-secret-change-me") {
      throw new Error("AUTH_DEV_SECRET must be set in production");
    }
    if (this.attachmentsStorage === "s3") {
      if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(this.s3Bucket)) {
        throw new Error("S3_BUCKET must be a valid bucket name");
      }
      if (this.s3Endpoint) {
        try {
          new URL(this.s3Endpoint);
        } catch {
          throw new Error("S3_ENDPOINT must be an absolute URL");
        }
      }
      if (Boolean(this.s3AccessKeyId) !== Boolean(this.s3SecretAccessKey)) {
        throw new Error("S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be set together");
      }
    }
  }

  private resolveAuthSecret(): string {
    const secret = process.env.AUTH_DEV_SECRET;
    if (secret) return secret;
    if (this.isProduction) {
      throw new Error("AUTH_DEV_SECRET is required in production");
    }
    return "dev-only-secret-change-me";
  }
}
