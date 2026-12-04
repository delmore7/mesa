/**
 * PGlite 扩展桥（B4.1 记忆检索 / docs/requirements/memory-search.md §3.4）。
 *
 * pg_trgm 的 contrib 用 `new URL("../pg_trgm.tar.gz", import.meta.url)` 定位扩展包：
 *  - **dev / dist（node）**：build.mjs 已把引用改写为 `./pg_trgm.bin` 并随 dist 复制，默认即可用；
 *  - **bun 单文件二进制**：PGlite 内部对 extension.bundlePath 走 `fileURLToPath` → 字符串路径，
 *    `/$bunfs/root/pg_trgm.bin` 这条 fs 通道在合成进程里读不到（实测 ENOENT）。改用
 *    `Bun.embeddedFiles` 把内嵌扩展包解到系统临时目录，回传真实文件 URL —— 与 bunfs 语义解耦。
 */
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";

interface EmbeddedFile {
  name: string;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

interface BunGlobal {
  embeddedFiles?: ReadonlyArray<EmbeddedFile>;
}

export interface PgliteExtension {
  name: string;
  setup: () => Promise<{ bundlePath: URL }>;
}

const EMBEDDED_NAME = "pg_trgm.bin";

async function extractEmbedded(embedded: EmbeddedFile): Promise<URL> {
  const bytes = Buffer.from(await embedded.arrayBuffer());
  const dir = path.join(os.tmpdir(), "modu-pgtrgm");
  const file = path.join(dir, "pg_trgm.tar.gz");
  mkdirSync(dir, { recursive: true });
  if (!existsSync(file) || statSync(file).size !== bytes.length) writeFileSync(file, bytes);
  return pathToFileURL(file);
}

/**
 * 返回可交给 `PGlite.create({ extensions })` 的 pg_trgm 扩展对象：
 * 二进制态解内嵌包到临时文件；其余形态返回 contrib 默认实现。
 */
export function pgTrgmExtension(): PgliteExtension {
  const embedded = (globalThis as { Bun?: BunGlobal }).Bun?.embeddedFiles?.find((file) => file.name === EMBEDDED_NAME);
  if (!embedded) return pg_trgm as unknown as PgliteExtension;
  let bundlePath: URL | undefined;
  return {
    name: pg_trgm.name,
    setup: async () => {
      bundlePath ??= await extractEmbedded(embedded);
      return { bundlePath };
    },
  };
}
