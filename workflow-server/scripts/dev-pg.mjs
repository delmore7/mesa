import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = resolve(process.env.PGLITE_DIR ?? `${root}/.pglite`);
const port = Number(process.env.PGLITE_PORT ?? 5432);
const host = process.env.PGLITE_HOST ?? "127.0.0.1";

await mkdir(dataDir, { recursive: true });
const db = await PGlite.create({ dataDir });
// pglite-socket 默认 maxConnections=1，必须与 API 连接池 max 一致，
// 否则多余连接会被拒绝导致 ECONNRESET。
const maxConnections = Number(process.env.PGLITE_MAX_CONNECTIONS ?? 20);
const server = new PGLiteSocketServer({ db, port, host, maxConnections });
await server.start();

console.log(`pglite listening on ${host}:${port} (data: ${dataDir})`);
console.log(`DATABASE_URL=postgres://postgres:postgres@${host}:${port}/postgres`);

async function stop() {
  await server.stop();
  await db.close();
  process.exit(0);
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);
