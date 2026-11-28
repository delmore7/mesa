import { createDatabase } from "./db.ts";
import { migrateToLatest } from "./migration.ts";
import { seedDemo } from "./seed.ts";

async function main(): Promise<void> {
  const command = process.argv[2] ?? "migrate";
  const connectionString =
    process.env.DATABASE_URL ?? "postgres://workflow:workflow@localhost:5432/workflow";
  const db = createDatabase({ connectionString });
  try {
    if (command === "migrate") {
      const results = await migrateToLatest(db);
      console.log(
        results.length === 0
          ? "database is up to date"
          : results.map((result) => `${result.migrationName}: ${result.status}`).join("\n"),
      );
      return;
    }
    if (command === "seed") {
      await migrateToLatest(db);
      const result = await seedDemo(db);
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (command === "reset") {
      throw new Error("Use docker compose down -v to reset a local database.");
    }
    throw new Error(`Unknown command '${command}'. Use migrate or seed.`);
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
