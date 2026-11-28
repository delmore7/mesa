import "reflect-metadata";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import rateLimit from "@fastify/rate-limit";
import type { FastifyRequest } from "fastify";
import { migrateToLatest, seedDemo } from "@workflow/persistence";
import { AppModule } from "./app.module";
import { ProblemFilter } from "./common/problem.filter";
import { ConfigService } from "./config";
import { DatabaseService } from "./database.service";
import { RlsInterceptor } from "./rls.interceptor";
import { ServiceResultInterceptor } from "./service-result.interceptor";

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({
      logger: false,
      bodyLimit: 2 * 1024 * 1024,
      trustProxy: true,
    }),
  );
  const config = app.get(ConfigService);
  const database = app.get(DatabaseService);
  app
    .getHttpAdapter()
    .getInstance()
    .addContentTypeParser(
      "application/octet-stream",
      { parseAs: "buffer", bodyLimit: config.attachmentsMaxBytes + 1024 },
      (_request, body, done) => done(null, body),
    );

  if (config.autoMigrate) {
    const results = await migrateToLatest(database.rootDb);
    if (results.length > 0) {
      Logger.log(
        results.map((result) => `${result.migrationName}: ${result.status}`).join(", "),
        "migrate",
      );
    }
  }
  if (config.seedDemo) {
    const seeded = await seedDemo(database.rootDb);
    Logger.log(`demo tenant ${seeded.tenantId} ready`, "seed");
  }

  await app.register(rateLimit as unknown as Parameters<typeof app.register>[0], {
    global: true,
    max: config.rateLimitMax,
    timeWindow: config.rateLimitWindowMs,
    allowList: (request: FastifyRequest) =>
      request.url === "/healthz" || request.url === "/readyz",
    errorResponseBuilder: (_request: unknown, context: { ttl: number }) => ({
      statusCode: 429,
      code: "RATE_LIMITED",
      message: `Rate limit exceeded, retry in ${Math.ceil(context.ttl / 1000)}s`,
      retryAfter: Math.ceil(context.ttl / 1000),
    }),
  });

  app.useGlobalFilters(new ProblemFilter());
  app.useGlobalInterceptors(
    app.get(RlsInterceptor),
    new ServiceResultInterceptor(),
  );
  app.enableCors({
    origin: config.corsOrigins.includes("*") ? true : config.corsOrigins,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    exposedHeaders: ["ETag", "X-Request-Id"],
  });
  app.enableShutdownHooks();
  await app.listen(config.port, config.host);
  Logger.log(`workflow-server listening on ${config.host}:${config.port}`, "bootstrap");
}

bootstrap().catch((error) => {
  Logger.error(error instanceof Error ? error.stack : String(error), undefined, "bootstrap");
  process.exitCode = 1;
});
