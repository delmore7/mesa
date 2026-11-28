/**
 * `modu new` —— 用 CLI 造一个项目工程（骨架与 studio「创建工程」同一份模板）。
 *
 * 为什么要有它：骨架生成此前只存在于仓库脚本 `scripts/project-new.mjs`，装了 npm 包的用户
 * 没法「几条命令从零起一个应用」——文档只能教人去 clone 仓库，与「安装态零仓库」的方向相反。
 * 模板仍是 `packages/core/src/workspace/scaffold.ts` 的纯函数，这里只做参数解析与落盘，
 * 与 studio（FSA 路径）保持同一份文件清单。
 *
 *   modu new --dir ../my-app --id my-app --title "我的应用"
 *   modu new --dir ../my-app --dry            # 只列将创建的文件
 *   modu new --dir ../my-app --json           # 单文档 --json（cli-surface.md §2.4）
 *
 * 纪律：**不写 iam.json**（首次授权必须走 `modu admin iam set` 显式引导，写空壳会导致「没有可登录账号」）；
 * 目标目录非空时拒绝覆盖（本命令不做删除）。
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { buildProjectSkeleton, normalizeProjectId } from "@modu/core/workspace/scaffold.ts";

function arg(argv: string[], name: string, fallback: string): string {
  const index = argv.indexOf(`--${name}`);
  const value = index >= 0 ? argv[index + 1] : undefined;
  return value && !value.startsWith("--") ? value : fallback;
}

/** 执行 `modu new`；返回进程退出码。 */
export async function runNew(argv: string[]): Promise<number> {
  const dir = path.resolve(arg(argv, "dir", "./modu-app"));
  const id = normalizeProjectId(arg(argv, "id", path.basename(dir)));
  const title = arg(argv, "title", id);
  const template = (arg(argv, "template", "app") === "api" ? "api" : "app") as "app" | "api";
  const dry = argv.includes("--dry");
  const jsonOut = argv.includes("--json");
  const say = jsonOut ? (line: string) => console.error(line) : (line: string) => console.log(line);

  if (!dry && existsSync(dir) && readdirSync(dir).length > 0) {
    console.error(`✗ 目标目录非空，拒绝覆盖：${dir}`);
    console.error("  换个空目录，或先手动清理（本命令不做删除）。");
    return 1;
  }

  const skeleton = buildProjectSkeleton({ id, title, template });
  const files = Object.keys(skeleton.files).sort();

  if (jsonOut) {
    console.log(JSON.stringify({ ok: true, dry, dir, id, title, template, files }, null, 2));
    if (dry) return 0;
  } else if (dry) {
    say(`将创建${template === "api" ? "纯后端" : ""}项目「${title}」（id=${id}）于 ${dir}：`);
    for (const file of files) say(`  + ${file}`);
    return 0;
  }

  for (const [relPath, content] of Object.entries(skeleton.files)) {
    const full = path.join(dir, relPath);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }

  say(`✓ 已创建${template === "api" ? "纯后端" : ""}项目「${title}」（id=${id}）→ ${dir}`);
  say("  不含任何凭据文件；授权在需要时用 modu admin iam set 显式引导。");
  say("");
  say("下一步：");
  say(`  cd ${dir}`);
  say("  modu check --project .            # 体检（几秒，不开服务）");
  say("  modu serve                        # 业务 API（缺省 :5190）");
  if (template === "api") {
    say("    # 纯后端：无静态页面；接口面见 .modu/api.json，文档 /openapi.json");
  } else {
    say("  modu hub --project . --port 3300  # 工作台（另开一个终端）");
  }
  return 0;
}
