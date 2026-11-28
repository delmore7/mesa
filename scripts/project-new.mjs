#!/usr/bin/env node
/**
 * 创建 modu 项目工程（CLI，与 studio「创建工程」共用同一份骨架模板）。
 *
 *   npm run project:new -- --dir ../my-shop --id my-shop --title "我的商城"
 *   npm run project:new -- --dir ../my-shop --id my-shop --title "我的商城" --dry
 *
 * 设计：模板在 packages/core/src/workspace/scaffold.ts（纯函数），本脚本只负责落盘。
 * 与 studio 的 FSA 路径等价：同一份文件清单，两个入口。
 */
import { mkdirSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";

// 静态 import 改为经 core-loader 解析：发布态包里只有 .js（.ts 在 node_modules 下跑不起来）
import { loadCore } from "./core-loader.mjs";

const { buildProjectSkeleton, normalizeProjectId } = await loadCore("workspace/scaffold.ts");

const args = process.argv.slice(2);
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`);
  if (index >= 0 && args[index + 1] && !args[index + 1].startsWith("--")) return args[index + 1];
  return fallback;
}

const dir = path.resolve(arg("dir", "./modu-project"));
const id = normalizeProjectId(arg("id", path.basename(dir)));
const title = arg("title", id);
const dry = args.includes("--dry");
const jsonOut = args.includes("--json");

if (!dry && existsSync(dir) && readdirSync(dir).length > 0) {
  console.error(`✗ 目标目录非空，拒绝覆盖：${dir}`);
  console.error("  换个空目录，或先手动清理（本命令不做删除）。");
  process.exit(1);
}

const skeleton = buildProjectSkeleton({ id, title });
const files = Object.keys(skeleton.files).sort();

if (dry) {
  if (jsonOut) {
    console.log(JSON.stringify({ ok: true, dry: true, dir, id, title, files }, null, 2));
    process.exit(0);
  }
  console.log(`将创建项目「${title}」（id=${id}）于 ${dir}：`);
  for (const file of files) console.log(`  + ${file}`);
  process.exit(0);
}

for (const [relPath, content] of Object.entries(skeleton.files)) {
  const full = path.join(dir, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

// --json 契约（cli-surface.md §2.4）：--json 时 stdout 独占单个 JSON 文档（顶层 ok），
// 人类可读摘要全部改走 stderr —— 消费方才能直接 JSON.parse 整个 stdout。
const say = jsonOut ? (line) => console.error(line) : (line) => console.log(line);

say(`✓ 已创建项目「${title}」（id=${id}）→ ${dir}`);
say(`  .modu/project.json 钉住工作台壳版本；不含任何凭据文件。`);
say("");
say("下一步：直接跑起来（工作台 hub）");
say(`  modu hub --project ${dir} --port 3300`);
say("  然后浏览器打开 http://127.0.0.1:3300");
say("");
say("配页面 / 菜单 / 数据源走 MCP（写配置的唯一通道）：");
say("  modu mcp          # 本机 agent 的 MCP 配置里以该命令接入，MODU_PROJECT_DIR 指向本项目");
say(`  MODU_PROJECT_DIR=${dir} modu mcp`);
say("");
say("评审改动面用 cockpit（只读六面 + 提案）：");
say(`  modu cockpit --project ${dir}`);
say("");
say("（在 modu 仓库内调试时，modu 等价于 node scripts/modu.mjs）");

if (jsonOut) {
  console.log(JSON.stringify({ ok: true, dir, id, title, files }, null, 2));
}

