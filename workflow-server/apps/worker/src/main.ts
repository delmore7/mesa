import "reflect-metadata";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { migrateToLatest } from "@workflow/persistence";
import { AppModule } from "@workflow/api/app.module";
import { ConfigService } from "@workflow/api/config";
import { DatabaseService } from "@workflow/api/database.service";
import { TriggersService } from "@workflow/api/triggers.service";

/**
 * 独立 worker 进程：只承载 outbox 投递与定时器调度（进程内 setInterval），
 * 不启动 HTTP 监听。通过 OUTBOX_WORKER / TIMER_WORKER（或 NODE_ENV=production
 * 的默认值）控制对应循环是否运行，可与 API 进程分别扩缩容。
 */
async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ["error", "warn", "log"],
  });
  const config = app.get(ConfigService);
  const database = app.get(DatabaseService);

  if (config.autoMigrate) {
    const results = await migrateToLatest(database.rootDb);
    if (results.length > 0) {
      Logger.log(
        results.map((result) => `${result.migrationName}: ${result.status}`).join(", "),
        "migrate",
      );
    }
  }

  const outboxEnabled = process.env.OUTBOX_WORKER ?? "true";
  const timerEnabled = process.env.TIMER_WORKER ?? "true";

  // 触发器调度：独立于 outbox/timer 的轻量轮询（TRIGGER_POLL_MS，默认 30s）。
  const triggerPollMs = Number(process.env.TRIGGER_POLL_MS ?? 30_000);
  const triggerEnabled = process.env.TRIGGER_WORKER ?? "true";
  let triggerTimer: ReturnType<typeof setInterval> | null = null;
  if (triggerEnabled === "true") {
    const triggers = app.get(TriggersService);
    triggerTimer = setInterval(() => {
      void triggers.fireDueSchedules().catch((error: unknown) => {
        Logger.error(`trigger fire failed: ${(error as Error).message}`, "worker");
      });
    }, triggerPollMs);
    triggerTimer.unref?.();
  }
  if (outboxEnabled !== "true" && timerEnabled !== "true") {
    Logger.warn(
      "worker started with both OUTBOX_WORKER and TIMER_WORKER disabled; nothing to do",
      "worker",
    );
  }

  const shutdown = async (signal: string) => {
    Logger.log(`received ${signal}, closing worker`, "worker");
    if (triggerTimer) clearInterval(triggerTimer);
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  Logger.log("workflow worker ready", "worker");
  // 保持进程存活：worker 循环跑在各自 setInterval 的 unref 定时器之外，
  // 这里显式持有心跳，避免事件循环清空导致退出。
  setInterval(() => undefined, 1 << 30).unref();
  process.stdin.resume();
}

void bootstrap().catch((error: unknown) => {
  Logger.error(`worker failed to start: ${(error as Error).stack ?? error}`, "worker");
  process.exit(1);
});
