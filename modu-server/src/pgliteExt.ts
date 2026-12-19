/**
 * PGlite 扩展桥（B4.1 pg_trgm / B4.2 pgvector，docs/requirements/memory-search.md §3.4、§9）。
 *
 * 扩展包资源用 `new URL("../pg_trgm.tar.gz", import.meta.url)` / `new URL("./vector.tar.gz", import.meta.url)`
 * 定位：dev 直接解析 node_modules；dist 由 build.mjs 复制成 `dist/pg_trgm.bin` / `dist/vector.bin` 并改写引用。
 *
 * bun 单文件二进制：PGlite 对 `bundlePath` 走 `fileURLToPath` → 字符串路径，`/$bunfs/root/*.bin`
 * 在合成进程里 fs 读不到（实测 ENOENT）。改用 `Bun.embeddedFiles` 把内嵌资源解到系统临时目录，
 * 回传真实文件 URL —— 与 bunfs 语义解耦。
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { vector } from "@electric-sql/pglite-pgvector";

interface EmbeddedFile {
  name: string;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

interface BunGlobal {
  embeddedFiles?: ReadonlyArray<EmbeddedFile>;
}

interface ExtensionSetupResult {
  bundlePath: URL;
  emscriptenOpts?: unknown;
}

export interface PgliteExtension {
  name: string;
  setup: (pg?: unknown, emscriptenOpts?: unknown) => Promise<ExtensionSetupResult>;
}

const EMBEDDED_PG_TRGM = "pg_trgm.bin";
const EMBEDDED_VECTOR = "vector.bin";

/** PGlite 0.6.3 内嵌 PostgreSQL 19；旧 0.5.x 写下的 PG18 数据目录不能原地打开。 */
export function assertPgliteDataDirCompatible(dataDir?: string): void {
  if (!dataDir) return;
  const versionFile = path.join(dataDir, "PG_VERSION");
  if (!existsSync(versionFile)) return;
  const major = readFileSync(versionFile, "utf8").trim();
  if (major === "19") return;
  throw new Error(
    `PGlite 数据目录 ${dataDir} 是 PostgreSQL ${major} 格式，当前 @electric-sql/pglite 0.6.3 使用 PostgreSQL 19，不能直接打开。`
    + "请先用 pglite-migrate 做逻辑迁移（或重建开发数据）；旧目录不要直接删除，确认迁移成功后再清理。",
  );
}

async function extractEmbedded(embedded: EmbeddedFile, dirName: string, fileName: string): Promise<URL> {
  const bytes = Buffer.from(await embedded.arrayBuffer());
  const dir = path.join(os.tmpdir(), dirName);
  const file = path.join(dir, fileName);
  mkdirSync(dir, { recursive: true });
  if (!existsSync(file) || statSync(file).size !== bytes.length) writeFileSync(file, bytes);
  return pathToFileURL(file);
}

function embeddedExtension(
  fallback: PgliteExtension,
  embeddedName: string,
  dirName: string,
  fileName: string,
): PgliteExtension {
  const embedded = (globalThis as { Bun?: BunGlobal }).Bun?.embeddedFiles?.find((file) => file.name === embeddedName);
  if (!embedded) return fallback;
  let bundlePath: URL | undefined;
  return {
    name: fallback.name,
    setup: async (_pg, emscriptenOpts) => {
      bundlePath ??= await extractEmbedded(embedded, dirName, fileName);
      return { ...(emscriptenOpts === undefined ? {} : { emscriptenOpts }), bundlePath };
    },
  };
}

/** 返回可交给 `PGlite.create({ extensions })` 的 pg_trgm 扩展对象（二进制态解内嵌包）。 */
export function pgTrgmExtension(): PgliteExtension {
  return embeddedExtension(pg_trgm as unknown as PgliteExtension, EMBEDDED_PG_TRGM, "modu-pgtrgm", "pg_trgm.tar.gz");
}

/** 返回可交给 `PGlite.create({ extensions })` 的 pgvector 扩展对象（二进制态解内嵌包）。 */
export function pgVectorExtension(): PgliteExtension {
  return embeddedExtension(vector as unknown as PgliteExtension, EMBEDDED_VECTOR, "modu-pgvector", "vector.tar.gz");
}

/** PGlite 公共扩展注册表：记忆检索 pg_trgm + 语义检索 pgvector（两后端同一套 SQL）。 */
export function pgliteMemoryExtensions(): Record<string, PgliteExtension> {
  return { pg_trgm: pgTrgmExtension(), vector: pgVectorExtension() };
}
