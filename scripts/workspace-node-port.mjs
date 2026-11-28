/**
 * WorkspacePort 的 Node 适配器（fs 实现）—— MCP 管理面的文件通道。
 *
 * 与浏览器 FSA 适配器（packages/core/src/workspace/fsa.ts）实现**同一契约**
 * （packages/core/src/workspace/types.ts: WorkspacePort）；port 是唯一接缝，
 * store 层与不变量零分叉（studio-scope.md §8）。
 *
 * 安全边界（AGENTS.md 窄例外 3 v2）：
 *  - 只读/只写**显式绑定的项目根目录**；readFile/writeFile 对相对路径做穿越防御；
 *  - create 拒绝已有 `.modu/` 的目录（与非空拒绝一起，由调用方 MCP 工具再兜一层）。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

function safeResolve(rootDir, relativePath) {
  const root = path.resolve(rootDir);
  const resolved = path.resolve(root, relativePath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`路径越界（拒绝）：${relativePath}`);
  }
  return resolved;
}

function readManifestId(rootDir) {
  const file = path.join(rootDir, ".modu", "project.json");
  if (!existsSync(file)) return undefined;
  try {
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    return typeof manifest?.id === "string" ? manifest.id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 构造一个绑定到固定项目根目录的 port。
 * 未绑定项目（`.modu/project.json` 不存在）时 connect 返回 null，其余方法抛错。
 */
export function createNodeWorkspacePort(rootDir) {
  const base = path.resolve(rootDir);

  const connect = async () => {
    const id = readManifestId(base);
    if (!id) return null;
    return { id, rootName: path.basename(base), handle: base };
  };

  return {
    /** 连接已有项目（必须有 .modu/project.json） */
    connect,
    /** 创建项目：按骨架写入文件（目标目录已有 .modu/ 时拒绝） */
    create: async (skeleton) => {
      if (existsSync(path.join(base, ".modu"))) {
        throw new Error(`目标目录已有 .modu/，拒绝覆盖：${base}`);
      }
      for (const [relative, content] of Object.entries(skeleton.files)) {
        const full = safeResolve(base, relative);
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, content, "utf8");
      }
      return connect();
    },
    /** 单项目绑定：open/restore 与 connect 等价 */
    open: connect,
    restore: connect,
    disconnect: () => {},
    /** 列出 `.modu/` 下的文件树（WorkspaceEntry 形状） */
    listModu: async () => {
      const moduDir = path.join(base, ".modu");
      const walk = (dir, prefix) => {
        if (!existsSync(dir)) return [];
        return readdirSync(dir, { withFileTypes: true }).map((entry) => {
          const childPath = prefix ? `${prefix}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            return {
              path: childPath,
              name: entry.name,
              isDirectory: true,
              children: walk(path.join(dir, entry.name), childPath),
            };
          }
          return { path: childPath, name: entry.name, isDirectory: false };
        });
      };
      return walk(moduDir, "");
    },
    /** 读文件（相对项目根；越界或不存在返回 undefined） */
    readFile: async (_project, relativePath) => {
      const full = safeResolve(base, relativePath);
      if (!existsSync(full) || !statIsFile(full)) return undefined;
      return readFileSync(full, "utf8");
    },
    /** 写文件（相对项目根，自动建目录；越界拒绝） */
    writeFile: async (_project, relativePath, content) => {
      const full = safeResolve(base, relativePath);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, content, "utf8");
    },
  };
}

function statIsFile(full) {
  try {
    return statSync(full).isFile();
  } catch {
    return false;
  }
}
