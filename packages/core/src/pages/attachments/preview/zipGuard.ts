import { PREVIEW_LIMITS } from "./limits.ts";

export interface ZipGuardLimits {
  maxEntries: number;
  maxUncompressedBytes: number;
  maxRatio: number;
}

export type ZipGuardResult =
  | { ok: true; entries: number; uncompressedBytes: number }
  | { ok: false; reason: string };

const DEFAULT_LIMITS: ZipGuardLimits = {
  maxEntries: PREVIEW_LIMITS.zipMaxEntries,
  maxUncompressedBytes: PREVIEW_LIMITS.zipMaxUncompressedBytes,
  maxRatio: PREVIEW_LIMITS.zipMaxRatio,
};

/**
 * 在 ZIP 解压前只读中央目录，挡住 zip bomb / 超大条目。
 * 不信任各解析库的默认上限，也不为预览额外引入解压依赖。
 */
export function guardZip(buffer: ArrayBuffer, limits: ZipGuardLimits = DEFAULT_LIMITS): ZipGuardResult {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const u16 = (offset: number): number => view.getUint16(offset, true);
  const u32 = (offset: number): number => view.getUint32(offset, true);
  if (bytes.length < 22) return { ok: false, reason: "不是有效的 Office 文档（缺少 ZIP 目录）" };

  let eocd = -1;
  const stop = Math.max(0, bytes.length - 22 - 0xffff);
  for (let offset = bytes.length - 22; offset >= stop; offset -= 1) {
    if (u32(offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) return { ok: false, reason: "不是有效的 Office 文档（找不到 ZIP 目录）" };

  const entries = u16(eocd + 10);
  const directorySize = u32(eocd + 12);
  const directoryOffset = u32(eocd + 16);
  if (entries === 0xffff || directoryOffset === 0xffffffff || directorySize === 0xffffffff) {
    return { ok: false, reason: "文档结构过大（ZIP64），请下载后用本地软件查看" };
  }
  if (entries > limits.maxEntries) {
    return { ok: false, reason: `文档内部条目过多（${entries} > ${limits.maxEntries}），已拒绝解析` };
  }
  if (directoryOffset + directorySize > bytes.length) {
    return { ok: false, reason: "文档 ZIP 目录损坏，已拒绝解析" };
  }

  let offset = directoryOffset;
  let totalUncompressed = 0;
  let totalCompressed = 0;
  for (let index = 0; index < entries; index += 1) {
    if (offset + 46 > bytes.length || u32(offset) !== 0x02014b50) {
      return { ok: false, reason: "文档 ZIP 目录损坏，已拒绝解析" };
    }
    const compressed = u32(offset + 20);
    const uncompressed = u32(offset + 24);
    const nameLength = u16(offset + 28);
    const extraLength = u16(offset + 30);
    const commentLength = u16(offset + 32);
    if (compressed === 0xffffffff || uncompressed === 0xffffffff) {
      return { ok: false, reason: "文档包含超大条目，请下载后查看" };
    }
    totalCompressed += compressed;
    totalUncompressed += uncompressed;
    if (totalUncompressed > limits.maxUncompressedBytes) {
      return { ok: false, reason: "文档解压后过大，已拒绝在线预览，请下载查看" };
    }
    if (totalCompressed > 0 && totalUncompressed / totalCompressed > limits.maxRatio) {
      return { ok: false, reason: "文档压缩比异常，已拒绝在线预览，请下载查看" };
    }
    offset += 46 + nameLength + extraLength + commentLength;
    if (offset > bytes.length) return { ok: false, reason: "文档 ZIP 目录损坏，已拒绝解析" };
  }
  return { ok: true, entries, uncompressedBytes: totalUncompressed };
}
