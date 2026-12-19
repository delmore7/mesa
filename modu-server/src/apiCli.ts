/**
 * `modu api`：对外接口的**离线**工具面（不启动服务）。
 *
 *   modu api check --project <目录> [--json]
 *   modu api openapi --project <目录> [--out <文件>]
 *   modu api clients list --project <目录> [--json]
 *   modu api client create --project <目录> --id <id> --user <userId> [--key-ref ENV] [--rpm N]
 *         [--resources a,b] [--commands x,y] [--write-iam]
 *   modu api call --project <目录> --client <id> --path <路径> [--method GET|POST] [--data <json>]
 *
 * 为什么这些动作要在 CLI（而不是只在服务里）：
 *   - 对接方来之前，实施要能**不启服务**确认「暴露面长什么样、谁能调」；
 *   - OpenAPI 要能进 CI 产物（`--out openapi.json`）；
 *   - 建 client 属于配置变更，走 git diff + `modu check`，不该靠调接口完成。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { buildOpenApi } from "@modu/core/api/openapi.ts";
import { validateApiSpec, type ApiClientSpec, type ApiSpec } from "@modu/core/api/spec.ts";
import type { ModelSpec } from "@modu/core/models/types.ts";
import { loadProjectModels } from "./logicService.ts";

function arg(argv: string[], name: string, fallback = ""): string {
  const index = argv.indexOf(`--${name}`);
  const value = index >= 0 ? argv[index + 1] : undefined;
  return value && !value.startsWith("--") ? value : fallback;
}

function listArg(argv: string[], name: string): string[] | undefined {
  const raw = arg(argv, name);
  if (!raw) return undefined;
  return raw.split(",").map((item) => item.trim()).filter(Boolean);
}

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

/** 读项目上下文：api.json（必须存在）+ models */
function loadContext(projectDir: string): { spec: ApiSpec; models: ModelSpec[]; file: string } | { error: string } {
  const moduDir = path.join(projectDir, ".modu");
  if (!existsSync(moduDir)) return { error: `不是项目目录（缺 ${moduDir}）` };
  const apiFile = path.join(moduDir, "api.json");
  if (!existsSync(apiFile)) return { error: "项目没有 .modu/api.json（对外接口未声明；先建这个文件或走 modu new --template api）" };
  let spec: ApiSpec;
  try {
    spec = readJson<ApiSpec>(apiFile);
  } catch (error) {
    return { error: `api.json 解析失败：${error instanceof Error ? error.message : String(error)}` };
  }
  let models: ModelSpec[] = [];
  const modelsFile = path.join(moduDir, "models.json");
  if (existsSync(modelsFile)) {
    try {
      models = readJson<ModelSpec[]>(modelsFile);
    } catch {
      /* 模型解析失败由 modu check 负责报；这里按「无交叉校验」继续，不吞掉 api 的错误 */
    }
  }
  return { spec, models, file: apiFile };
}

function summarize(spec: ApiSpec, models: ModelSpec[]): Record<string, unknown> {
  const verdict = validateApiSpec(spec, models);
  return {
    ok: verdict.errors.length === 0,
    basePath: spec.basePath ?? "/v1",
    enabled: spec.enabled !== false,
    resources: (spec.resources ?? []).map((resource) => resource.name),
    bundles: (spec.bundles ?? []).map((bundle) => ({
      name: bundle.name,
      include: bundle.include.map((relation) => relation.name),
    })),
    commands: (spec.commands ?? []).map((command) => command.name ?? command.id.replace(/\./g, "-")),
    clients: (spec.clients ?? []).map((client) => ({
      id: client.id,
      keyRef: client.keyRef,
      keyPresent: Boolean(process.env[client.keyRef]),
      userId: client.userId,
      rpm: client.rateLimit?.rpm ?? null,
      enabled: client.enabled !== false,
    })),
    errors: verdict.errors,
    warnings: verdict.warnings,
  };
}

async function runCheck(argv: string[]): Promise<number> {
  const projectDir = path.resolve(arg(argv, "project", process.cwd()));
  const json = argv.includes("--json");
  const ctx = loadContext(projectDir);
  if ("error" in ctx) {
    if (json) console.log(JSON.stringify({ ok: false, error: ctx.error }, null, 2));
    else console.error(`✗ ${ctx.error}`);
    return 1;
  }
  const summary = summarize(ctx.spec, ctx.models);
  if (json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`api.json：${summary.ok ? "✓ 通过" : "✗ 有错误"}（basePath ${summary.basePath}${summary.enabled ? "" : "，已关闭"}）`);
    console.log(`  资源 ${(summary.resources as string[]).length}：${(summary.resources as string[]).join("、") || "无"}`);
    const bundles = summary.bundles as Array<{ name: string; include: string[] }>;
    if (bundles.length > 0) {
      console.log(`  聚合 ${bundles.length}：${bundles.map((bundle) => `${bundle.name}[${bundle.include.join(",")}]`).join("、")}`);
    }
    console.log(`  命令 ${(summary.commands as string[]).length}：${(summary.commands as string[]).join("、") || "无"}`);
    const clients = summary.clients as Array<{ id: string; keyRef: string; keyPresent: boolean; userId: string }>;
    console.log(`  调用方 ${clients.length}：`);
    for (const client of clients) {
      console.log(`    - ${client.id} → ${client.userId}（${client.keyRef} ${client.keyPresent ? "✓ 已设置" : "✗ 环境变量未设置"}）`);
    }
    for (const warning of summary.warnings as string[]) console.log(`  · ${warning}`);
    for (const error of summary.errors as string[]) console.error(`  ✗ ${error}`);
  }
  return summary.ok ? 0 : 1;
}

async function runOpenapi(argv: string[]): Promise<number> {
  const projectDir = path.resolve(arg(argv, "project", process.cwd()));
  const ctx = loadContext(projectDir);
  if ("error" in ctx) {
    console.error(`✗ ${ctx.error}`);
    return 1;
  }
  const verdict = validateApiSpec(ctx.spec, ctx.models);
  if (verdict.errors.length > 0) {
    for (const error of verdict.errors) console.error(`✗ ${error}`);
    console.error("（先修 api.json；文档不给坏契约背书）");
    return 1;
  }
  const manifest = existsSync(path.join(projectDir, ".modu", "project.json"))
    ? readJson<{ id?: string; title?: string }>(path.join(projectDir, ".modu", "project.json"))
    : {};
  const doc = buildOpenApi({ spec: ctx.spec, models: ctx.models, project: manifest });
  const out = arg(argv, "out");
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  if (out) {
    const target = path.resolve(out);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text, "utf8");
    console.log(`✓ 已写出 ${target}（paths ${Object.keys((doc as { paths: Record<string, unknown> }).paths).length} 条）`);
  } else {
    process.stdout.write(text);
  }
  return 0;
}

async function runClients(argv: string[]): Promise<number> {
  const action = argv[0] ?? "list";
  const projectDir = path.resolve(arg(argv, "project", process.cwd()));
  if (action === "create") return runClientCreate(argv, projectDir);
  if (action !== "list") {
    console.error("用法：mesa api clients list --project <目录> [--json]");
    return 2;
  }
  const ctx = loadContext(projectDir);
  if ("error" in ctx) {
    console.error(`✗ ${ctx.error}`);
    return 1;
  }
  const clients = summarize(ctx.spec, ctx.models).clients as Array<Record<string, unknown>>;
  if (argv.includes("--json")) {
    console.log(JSON.stringify({ ok: true, clients }, null, 2));
  } else if (clients.length === 0) {
    console.log("还没有调用方（api.json#clients 为空）。建一个：modu api client create --project . --id erp --user u-api");
  } else {
    for (const client of clients) {
      console.log(
        `- ${client.id} → ${client.userId} · key=${client.keyRef}${client.keyPresent ? "（已设置）" : "（环境变量缺失）"}` +
          `${client.rpm ? ` · ${client.rpm}rpm` : ""}${client.enabled === false ? " · 已停用" : ""}`,
      );
    }
  }
  return 0;
}

async function runClientCreate(argv: string[], projectDir: string): Promise<number> {
  const id = arg(argv, "id");
  const userId = arg(argv, "user");
  if (!id || !userId) {
    console.error("用法：mesa api client create --project <目录> --id <clientId> --user <iam userId> [--key-ref ENV] [--rpm N] [--resources a,b] [--commands x,y] [--write-iam]");
    return 2;
  }
  const keyRef = arg(argv, "key-ref", `MODU_API_KEY_${id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`);
  const rpmRaw = Number(arg(argv, "rpm", "120"));
  const client: ApiClientSpec = {
    id,
    name: arg(argv, "name", id),
    keyRef,
    userId,
    enabled: true,
    ...(Number.isFinite(rpmRaw) && rpmRaw > 0 ? { rateLimit: { rpm: Math.floor(rpmRaw) } } : {}),
    ...(listArg(argv, "resources") ? { allowResources: listArg(argv, "resources") } : {}),
    ...(listArg(argv, "commands") ? { allowCommands: listArg(argv, "commands") } : {}),
  };

  const ctx = loadContext(projectDir);
  if ("error" in ctx) {
    console.error(`✗ ${ctx.error}`);
    return 1;
  }
  const existing = ctx.spec.clients ?? [];
  if (existing.some((item) => item.id === id)) {
    console.error(`✗ client 已存在：${id}（要改就编辑 api.json，或先删掉再加）`);
    return 1;
  }
  const next: ApiSpec = { ...ctx.spec, clients: [...existing, client] };
  const verdict = validateApiSpec(next, ctx.models);
  if (verdict.errors.length > 0) {
    for (const error of verdict.errors) console.error(`✗ ${error}`);
    return 1;
  }
  // 写前备份（与 iam.json 同一纪律：配置变更要能回滚）
  const backupDir = path.join(projectDir, ".modu", ".backup");
  mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  writeFileSync(path.join(backupDir, `api-${stamp}.json`), readFileSync(ctx.file, "utf8"), "utf8");
  writeFileSync(ctx.file, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  console.log(`✓ 已加入 client ${id}（keyRef=${keyRef}，绑定 IAM 用户 ${userId}）`);
  console.log(`  密钥值放到环境变量：export ${keyRef}='<强随机字符串>'（配置文件里只有引用名）`);

  const writeIam = argv.includes("--write-iam");
  if (!writeIam) {
    console.log("");
    console.log("下一步（授权）：给这个 IAM 用户配角色与权限码；不想手改可以加 --write-iam 让本命令代写：");
    console.log(`  modu api client create ... --write-iam   # 或按 .modu/iam.json 的格式加：`);
    console.log(`  users += { id: "${userId}", username: "${userId}", nickname: "${id}", status: "service" }`);
    console.log('  roles += { id: "r-api-<...>", code: "api_<...>", name: "API 对接" }');
    console.log("  userRoles += { userId, roleId }；rolePermissions += { roleId, permissionCode: \"modu.resource.modu_app.<table>.read\", dataScope: \"tenant\" }");
    return 0;
  }
  // --write-iam：走与 modu admin iam set 同一份写入实现（备份/校验/审计都在里面）
  const { readIam, applyIamSet } = await import("./iamWrite.ts");
  const current = readIam(projectDir);
  if (!current.ok) {
    console.error(`✗ 读不到 iam.json：${current.problems.join("；")}`);
    return 1;
  }
  if (!current.iam) {
    console.error("✗ 项目还没有 .modu/iam.json：先用 `modu admin iam set` 建一份最小授权（含超管），再来加服务用户");
    return 1;
  }
  const iam = structuredClone(current.iam) as { users: Array<Record<string, unknown>>; roles: Array<Record<string, unknown>>; userRoles: Array<Record<string, unknown>>; orgs: Array<Record<string, unknown>>; rolePermissions: Array<Record<string, unknown>> };
  const roleId = `r-api-${id}`;
  if (!iam.users.some((user) => user.id === userId)) {
    iam.users.push({ id: userId, username: userId, nickname: client.name ?? id, status: "service", orgId: iam.orgs[0]?.id ?? null });
  }
  if (!iam.roles.some((role) => role.id === roleId)) {
    iam.roles.push({ id: roleId, code: `api_${id}`, name: `API 对接（${id}）` });
    iam.userRoles.push({ userId, roleId });
  }
  /*
   * 授权码必须与运行时实际校验的形态一致（L156）：对外 API 走 proxy.read(resource = "modu_app.<table>")，
   * 权限码 = modu.resource.modu_app.<table>.read —— 与页面同一口径；旧写法 `${table}.read`
   * 少 modu.resource. 前缀，写进 iam.json 永远不匹配（--write-iam 生成的授权形同虚设）。
   */
  const resourceNames = [...(ctx.spec.resources ?? []), ...(ctx.spec.bundles ?? [])].map((resource) => resource.table);
  for (const table of resourceNames) {
    const permission = `modu.resource.${table}.read`;
    if (!iam.rolePermissions.some((item) => item.roleId === roleId && item.permissionCode === permission)) {
      iam.rolePermissions.push({ roleId, permissionCode: permission, dataScope: "tenant" });
    }
  }
  for (const command of ctx.spec.commands ?? []) {
    if (!iam.rolePermissions.some((item) => item.roleId === roleId && item.permissionCode === command.id)) {
      iam.rolePermissions.push({ roleId, permissionCode: command.id, dataScope: "tenant" });
    }
  }
  const applied = applyIamSet({ projectDir, candidate: iam, actor: `cli:api-client-create:${id}` });
  if (!applied.ok) {
    console.error(`✗ IAM 写入失败：${applied.problems.join("；")}`);
    return 1;
  }
  console.log(`✓ IAM 已更新：角色 ${roleId} · 用户 ${userId}（status=service，不能登录）`);
  return 0;
}

async function runCall(argv: string[]): Promise<number> {
  const projectDir = path.resolve(arg(argv, "project", process.cwd()));
  const clientId = arg(argv, "client");
  const target = arg(argv, "path", "/v1/health");
  if (!clientId) {
    console.error("用法：mesa api call --project <目录> --client <id> --path /v1/tasks [--method GET|POST] [--data '<json>'] [--server http://127.0.0.1:5190]");
    return 2;
  }
  const ctx = loadContext(projectDir);
  if ("error" in ctx) {
    console.error(`✗ ${ctx.error}`);
    return 1;
  }
  const client = (ctx.spec.clients ?? []).find((item) => item.id === clientId);
  if (!client) {
    console.error(`✗ api.json 里没有 client：${clientId}`);
    return 1;
  }
  const key = process.env[client.keyRef];
  if (!key) {
    console.error(`✗ 环境变量 ${client.keyRef} 未设置（密钥值不写进文件，只从环境取）`);
    return 1;
  }
  const server = arg(argv, "server", process.env.MODU_SERVER ?? "http://127.0.0.1:5190").replace(/\/+$/, "");
  const basePath = ctx.spec.basePath ?? "/v1";
  const url = `${server}${target.startsWith("/") ? target : `/${target}`}`;
  const method = (arg(argv, "method", "GET") === "POST" ? "POST" : "GET") as "GET" | "POST";
  const data = arg(argv, "data");
  const started = Date.now();
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(data ? { "content-type": "application/json" } : {}) },
      ...(data ? { body: data } : {}),
    });
  } catch (error) {
    console.error(`✗ 请求失败：${error instanceof Error ? error.message : String(error)}（serve 起来了吗？--server 默认 ${server}）`);
    return 1;
  }
  const text = await response.text();
  console.log(`${response.status} ${method} ${url}（${Date.now() - started}ms，basePath=${basePath}）`);
  console.log(text);
  return response.ok ? 0 : 1;
}

/** `modu api <verb>` 入口 */
async function runApply(argv: string[]): Promise<number> {
  const projectDir = path.resolve(arg(argv, "project", process.cwd()));
  const file = arg(argv, "file");
  const dry = argv.includes("--dry");
  const json = argv.includes("--json");
  const usage = "用法：mesa api apply --project <目录> --file <api.json | -> [--dry] [--json]";
  if (!file) {
    if (json) console.log(JSON.stringify({ ok: false, error: { code: "USAGE", message: usage } }));
    else console.error(usage);
    return 2;
  }
  let raw: unknown;
  try {
    const text = file === "-" ? readFileSync(0, "utf8") : readFileSync(path.resolve(file), "utf8");
    raw = JSON.parse(text);
  } catch (error) {
    const message = `读不到或不是合法 JSON：${error instanceof Error ? error.message : String(error)}`;
    if (json) console.log(JSON.stringify({ ok: false, error: { code: "INPUT_INVALID", message } }));
    else console.error(`✗ ${message}`);
    return 1;
  }
  const verdict = validateApiSpec(raw, loadProjectModels(projectDir));
  if (verdict.errors.length > 0) {
    if (json) console.log(JSON.stringify({ ok: false, error: { code: "API_INVALID", message: verdict.errors.join("；") }, errors: verdict.errors }));
    else {
      for (const message of verdict.errors) console.error(`✗ ${message}`);
      console.error("（api.json 没有写入；修完再来）");
    }
    return 1;
  }
  if (dry) {
    if (json) console.log(JSON.stringify({ ok: true, dry: true, warnings: verdict.warnings }));
    else console.log("✓ api.json 校验通过 · dry-run，未写盘");
    return 0;
  }
  const target = path.join(projectDir, ".modu", "api.json");
  const backupDir = path.join(projectDir, ".modu", ".backup");
  mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  if (existsSync(target)) writeFileSync(path.join(backupDir, `api-${stamp}.json`), readFileSync(target, "utf8"), "utf8");
  const temp = `${target}.tmp-${stamp}`;
  writeFileSync(temp, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
  renameSync(temp, target);
  if (json) console.log(JSON.stringify({ ok: true, wrote: target, warnings: verdict.warnings }));
  else console.log("✓ 已写入 api.json（下一步：modu api check / openapi 核对暴露面）");
  return 0;
}

export async function runApi(argv: string[]): Promise<number> {
  const verb = argv[0] ?? "check";
  const rest = argv.slice(1);
  switch (verb) {
    case "check":
      return runCheck(rest);
    case "openapi":
      return runOpenapi(rest);
    case "apply":
      return runApply(rest);
    case "clients":
    case "client": // `api client create …` 与 `api clients list` 共用一组动作
      return runClients(rest);
    case "call":
      return runCall(rest);
    default:
      console.error(
        "用法：mesa api <check|openapi|apply|clients|call> …\n" +
          "  modu api check --project <目录> [--json]\n" +
          "  modu api openapi --project <目录> [--out <文件>]\n" +
          "  modu api apply --project <目录> --file <api.json | -> [--dry] [--json]\n" +
          "  modu api clients list --project <目录> [--json]\n" +
          "  modu api client create --project <目录> --id <id> --user <userId> [--key-ref ENV] [--rpm N] [--resources a,b] [--commands x,y] [--write-iam]\n" +
          "  modu api call --project <目录> --client <id> --path /v1/tasks [--method POST] [--data '<json>']",
      );
      return 2;
  }
}
