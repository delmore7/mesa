/**
 * 纯后端模式（`mode: "api"`）与 `.modu/api.json` 的契约测试。
 *
 *   node --no-warnings scripts/verify-api.ts
 *
 * 断言：
 *  1. `modu new --template api` 的骨架：只有模型/命令/规则/接口声明，没有菜单/页面/系统管理
 *  2. manifest 的 api 形态：mode=api 且 features 必须为空（声明了就报错）
 *  3. api.json 校验：合法通过；未知字段/未声明表/明文密钥 全部拒绝
 *  4. api.json 的 write=true 只是告警（对外写表默认不做，写走命令）
 *
 * 零外网、零服务启动：只碰 core 的纯函数。
 */
const root = new URL("..", import.meta.url).pathname;

const { buildProjectSkeleton } = await import(`${root}packages/core/src/workspace/scaffold.ts`);
const { parseManifest, validateManifest } = await import(`${root}packages/core/src/apps/manifestFile.ts`);
const { validateApiSpec } = await import(`${root}packages/core/src/api/spec.ts`);
const { buildOpenApi } = await import(`${root}packages/core/src/api/openapi.ts`);

let passed = 0;
const failures: string[] = [];
const check = (name: string, condition: boolean, detail = ""): void => {
  if (condition) passed += 1;
  else failures.push(`${name}${detail ? `（${detail}）` : ""}`);
};

// 1. 纯后端骨架
const skeleton = buildProjectSkeleton({ id: "api-demo", title: "纯后端", template: "api" });
const files = Object.keys(skeleton.files);
check("骨架含 api.json", files.includes(".modu/api.json"), files.join(","));
check("骨架含 models/commands/rules", [".modu/models.json", ".modu/commands.json", ".modu/rules.json"].every((f) => files.includes(f)));
check(
  "骨架不含菜单/页面/系统管理",
  ![".modu/menus.json", ".modu/system.json"].some((f) => files.includes(f)) && !files.some((f) => f.startsWith(".modu/specs/")),
);

const manifest = JSON.parse(skeleton.files[".modu/project.json"] as string);
check("manifest.features 为空", Array.isArray(manifest.features) && manifest.features.length === 0);

// 2. api 形态校验
const parsed = parseManifest(JSON.stringify(manifest), "api-demo");
check("骨架 manifest 可解析", Boolean(parsed) && parsed!.id === "api-demo");
check("骨架 features 为空（不注册 UI）", Array.isArray(parsed!.features) && parsed!.features.length === 0);
check("manifest 不含 mode 字段（API 开关不属于项目身份）", (parsed as unknown as { mode?: unknown }).mode === undefined);
const appReady = validateManifest({ ...parsed!, features: ["pages" as never] });
check("features 可以后加（UI 与 API 正交）", appReady.errors.length === 0, appReady.errors.join("；"));

// 3. api.json 校验
const models = JSON.parse(skeleton.files[".modu/models.json"] as string);
const api = JSON.parse(skeleton.files[".modu/api.json"] as string);
const good = validateApiSpec(api, models);
check("模板 api.json 合法", good.errors.length === 0, good.errors.join("；"));

const unknownField = structuredClone(api);
unknownField.resources[0].fields = ["no_such_column"];
check("未知字段被拒", validateApiSpec(unknownField, models).errors.some((item) => item.includes("不存在的列")));

// filters 两种形态：字符串 = 等于；对象 = 显式绑定算子（接口面收窄但明确）
const boundFilters = structuredClone(api);
boundFilters.resources[0].filters = ["status", { field: "title", operator: "like" }];
check("filters 可绑定算子", validateApiSpec(boundFilters, models).errors.length === 0, validateApiSpec(boundFilters, models).errors.join("；"));

const badOperator = structuredClone(boundFilters);
badOperator.resources[0].filters = [{ field: "status", operator: "regex" }];
check("filters 算子非法被拒", validateApiSpec(badOperator, models).errors.some((item) => item.includes("operator 非法")));
check("filters 算子非法在无模型时也被拒（纯形状校验）", validateApiSpec(badOperator, []).errors.some((item) => item.includes("operator 非法")));

const dupFilter = structuredClone(boundFilters);
dupFilter.resources[0].filters = [{ field: "status", operator: "eq" }, { field: "status", operator: "gte" }];
check("filters 同一字段不得绑两个算子", validateApiSpec(dupFilter, models).errors.some((item) => item.includes("字段重复")));

const ghostFilter = structuredClone(boundFilters);
ghostFilter.resources[0].filters = [{ field: "ghost", operator: "eq" }];
check("filters 对象形态的列也必须存在", validateApiSpec(ghostFilter, models).errors.some((item) => item.includes("不存在的列")));

const badFiltersShape = structuredClone(api);
badFiltersShape.resources[0].filters = "status" as never;
check("filters 非数组被拒", validateApiSpec(badFiltersShape, models).errors.some((item) => item.includes("必须是数组")));

// group（文档分组）：资源与命令可写业务组名，映射成 OpenAPI tags
const withGroup = structuredClone(api);
withGroup.resources[0].group = "任务";
check("group 合法（资源与命令共组）", validateApiSpec(withGroup, models).errors.length === 0, validateApiSpec(withGroup, models).errors.join("；"));

const emptyGroup = structuredClone(withGroup);
emptyGroup.resources[0].group = "   ";
check("group 不得为空", validateApiSpec(emptyGroup, models).errors.some((item) => item.includes("group 必须是非空字符串")));

const longGroup = structuredClone(withGroup);
longGroup.commands[0]!.group = "x".repeat(41);
check("group 有长度上限", validateApiSpec(longGroup, models).errors.some((item) => item.includes("最长 40")));

const badGroup = structuredClone(withGroup);
(badGroup.resources[0] as unknown as { group: unknown }).group = 123;
check("group 必须是字符串", validateApiSpec(badGroup, models).errors.some((item) => item.includes("group 必须是非空字符串")));

const unknownTable = structuredClone(api);
unknownTable.resources[0].table = "modu_app.ghost";
check("未声明表被拒", validateApiSpec(unknownTable, models).errors.some((item) => item.includes("未声明的表")));

const plaintextKey = structuredClone(api);
plaintextKey.clients = [{ id: "x", keyRef: "env-ref-lowercase", key: "sk-live-123" }];
const plaintextVerdict = validateApiSpec(plaintextKey, models);
check("明文密钥被拒", plaintextVerdict.errors.some((item) => item.includes("keyRef")));
check("keyRef 必须像环境变量名", plaintextVerdict.errors.some((item) => item.includes("环境变量名")));

// 4. 聚合发布（bundle）：校验规则
const bundleModels = [
  ...models,
  { version: 1, id: "task_notes", table: "task_notes", title: "备注", columns: [
    { name: "task_id", type: "uuid" }, { name: "body", type: "string" } ] },
];
const withBundle = structuredClone(api);
withBundle.bundles = [{
  name: "tasks-full", table: "modu_app.tasks", fields: ["title", "status"], filters: ["status"],
  include: [{ name: "notes", table: "modu_app.task_notes", on: { task_id: "id" }, fields: ["body"], many: true }],
}];
check("合法 bundle 通过", validateApiSpec(withBundle, bundleModels).errors.length === 0, validateApiSpec(withBundle, bundleModels).errors.join("；"));

const noInclude = structuredClone(withBundle);
noInclude.bundles[0].include = [];
check("bundle 必须带从实体", validateApiSpec(noInclude, bundleModels).errors.some((item) => item.includes("include 为空")));

const badOn = structuredClone(withBundle);
badOn.bundles[0].include[0].on = { no_such_col: "id" };
check("bundle 的 on 从表列必须存在", validateApiSpec(badOn, bundleModels).errors.some((item) => item.includes("从表列不存在")));

const oneToOneNoOrder = structuredClone(withBundle);
oneToOneNoOrder.bundles[0].include[0].many = false;
check("一对一关系必须约定 orderBy", validateApiSpec(oneToOneNoOrder, bundleModels).errors.some((item) => item.includes("orderBy 必填")));

const tooManyRelations = structuredClone(withBundle);
tooManyRelations.bundles[0].include = Array.from({ length: 5 }, (_, index) => ({
  name: `rel${index}`, table: "modu_app.task_notes", on: { task_id: "id" }, fields: ["body"], many: true,
}));
check("从实体上限 4 个", validateApiSpec(tooManyRelations, bundleModels).errors.some((item) => item.includes("最多 4")));

const dupName = structuredClone(withBundle);
dupName.resources = [{ name: "tasks-full", table: "modu_app.tasks", fields: ["title"], read: true }];
check("bundle 不得与 resource 重名", validateApiSpec(dupName, bundleModels).errors.some((item) => item.includes("重名")));

// 4. enabled 与 basePath（地址独立于页面）
const reserved = structuredClone(api);
reserved.basePath = "/api";
check("basePath 不得占用内部前缀 /api", validateApiSpec(reserved, models).errors.some((item) => item.includes("内部前缀")));

const withSlash = structuredClone(api);
withSlash.basePath = "/api/v1/";
check("basePath 不得以 / 结尾", validateApiSpec(withSlash, models).errors.some((item) => item.includes("结尾")));

const custom = structuredClone(api);
custom.basePath = "/api/v1";
check("自定义 basePath 合法（如 /api/v1）", validateApiSpec(custom, models).errors.length === 0);

const disabled = structuredClone(api);
disabled.enabled = false;
check("enabled=false 合法（保留声明、临时下线）", validateApiSpec(disabled, models).errors.length === 0);

// 4. write=true 只是告警
const writeSpec = structuredClone(api);
writeSpec.resources[0].write = true;
check("write=true 告警", validateApiSpec(writeSpec, models).warnings.some((item) => item.includes("write=true")));

// ────────────────────────────────────────────────────────────────
// 4.5 OpenAPI：平台固定协议，应用侧声明业务语义（L172）
// ────────────────────────────────────────────────────────────────
const docSpec = structuredClone(api);
docSpec.info = { title: "任务中心 API", version: "2.1.0", description: "给外部系统用的任务接口" };
docSpec.note = "内部实现说明：不应盖掉 info.description";
docSpec.groups = { "任务": "任务全生命周期", "resources": "其他资源" };
docSpec.resources[0].title = "任务";
docSpec.resources[0].note = "任务台账（只读）";
docSpec.resources[0].filters = ["status", { field: "title", operator: "like", description: "标题支持模糊匹配" }];
docSpec.commands[0].title = "建任务";
docSpec.commands[0].note = "创建一条任务；重复提交返回首次结果。";
docSpec.commands[0].input = {
  type: "object",
  properties: { title: { type: "string", description: "任务标题" } },
  required: ["title"],
};
const doc = buildOpenApi({ spec: docSpec, models, project: { id: "demo", title: "演示" } }) as any;
const docText = JSON.stringify(doc);
const listOp = doc.paths["/v1/tasks"].get;
const itemSchema = listOp.responses["200"].content["application/json"].schema.properties.data.properties.items.items;
check("openapi info 用应用侧声明（不是内部 note）", doc.info.title === "任务中心 API" && doc.info.version === "2.1.0" && doc.info.description === "给外部系统用的任务接口");
check("openapi 分组说明来自 groups", doc.tags.find((tag: any) => tag.name === "任务")?.description === "任务全生命周期");
check("openapi summary/description 用业务 title/note", listOp.summary === "查询任务列表" && listOp.description === "任务台账（只读）");
check(
  "字段 schema 自动带 label/说明/枚举/必填",
  itemSchema.properties.status.title === "状态" && String(itemSchema.properties.status.description).includes("todo") && itemSchema.properties.status.enum?.[0] === "todo" && itemSchema.required.includes("title"),
  JSON.stringify(itemSchema.properties.status),
);
const filterDescriptions = listOp.parameters.filter((param: any) => param.in === "query").map((param: any) => param.description ?? "").join(" | ");
check(
  "过滤参数说明面向业务（等于/包含，不含实现词）",
  filterDescriptions.includes("等于") && filterDescriptions.includes("包含") && filterDescriptions.includes("标题支持模糊匹配") && !filterDescriptions.includes("api.json") && !filterDescriptions.includes("PostgREST"),
  filterDescriptions.slice(0, 200),
);
check("操作 id 不含短横线（SDK 生成器友好）", !/[^a-zA-Z0-9_]/.test(listOp.operationId), listOp.operationId);
const commandOp = doc.paths["/v1/commands/task-create"].post;
check(
  "命令 title/note/input 进文档（不再是空 object）",
  commandOp.summary === "执行建任务" && commandOp.description === "创建一条任务；重复提交返回首次结果。" &&
    commandOp.requestBody.content["application/json"].schema.properties.title.description === "任务标题" &&
    commandOp.requestBody.content["application/json"].schema.required?.[0] === "title",
  JSON.stringify(commandOp.requestBody).slice(0, 200),
);
check("未写 input 的命令仍给出 object 兜底", doc.paths["/v1/commands/task-done"].post.requestBody.content["application/json"].schema.type === "object");
check("固定接口进文档：health 免鉴权 + resources 发现", doc.paths["/v1/health"].get.security?.length === 0 && Boolean(doc.paths["/v1/resources"].get));
check("生成文档不出现平台实现词", !docText.includes("PostgREST") && !docText.includes("api.json"), docText.slice(0, 120));

const personModel = { version: 1, id: "person", table: "persons", title: "人员", columns: [
  { name: "no", type: "string", required: true, label: "编号" },
  { name: "name", type: "string", label: "姓名" },
  { name: "amount", type: "decimal", label: "额度" },
] };
const idSpec = structuredClone(docSpec);
idSpec.resources = [{ name: "persons-by-no", title: "人员", table: "modu_app.persons", idField: "no", fields: ["no", "name", "amount"], filters: [{ field: "no", operator: "eq" }] }];
idSpec.bundles = [];
idSpec.commands = [];
const idDoc = buildOpenApi({ spec: idSpec, models: [personModel as any], project: {} }) as any;
const singleOp = idDoc.paths["/v1/persons-by-no/{no}"]?.get;
check("单条路径参数名跟随 idField（no，不是泛化 id）", Boolean(singleOp) && singleOp.parameters[0].name === "no" && singleOp.parameters[0].description.includes("编号"));
const amountSchema = idDoc.paths["/v1/persons-by-no"].get.responses["200"].content["application/json"].schema.properties.data.properties.items.items.properties.amount;
check("decimal 在文档里是字符串（金额不丢精度）", amountSchema.type === "string");

// 文档字段的校验：非法形状在 check 阶段拒绝
const badInputType = structuredClone(api);
badInputType.commands[0].input = { type: "array" };
check("命令 input.type 必须是 object", validateApiSpec(badInputType, models).errors.some((item) => item.includes("只能是 object")));
const badInputRequired = structuredClone(api);
badInputRequired.commands[0].input = { type: "object", properties: { title: {} }, required: ["nope"] };
check("命令 input.required 必须引用已声明字段", validateApiSpec(badInputRequired, models).errors.some((item) => item.includes("不存在的字段")));
const reservedName = structuredClone(api);
reservedName.resources[0].name = "health";
check("资源名不得占用平台保留路径", validateApiSpec(reservedName, models).errors.some((item) => item.includes("保留路径")));
const badInfo = structuredClone(api);
badInfo.info = { title: "" };
check("info.title 不得为空", validateApiSpec(badInfo, models).errors.some((item) => item.includes("info.title")));
const badGroups = structuredClone(api);
badGroups.groups = { "任务": "" };
check("groups 说明不得为空", validateApiSpec(badGroups, models).errors.some((item) => item.includes("groups")));
const badFilterDoc = structuredClone(api);
badFilterDoc.resources[0].filters = [{ field: "status", operator: "eq", description: "" }];
check("filters.description 不得为空", validateApiSpec(badFilterDoc, models).errors.some((item) => item.includes("description")));

// ────────────────────────────────────────────────────────────────
// 5. 运行时：MODU_SERVE_DIST 与纯后端的相斥语义（起一个真实 serve）
// ────────────────────────────────────────────────────────────────
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const projectDir = mkdtempSync(path.join(tmpdir(), "modu-api-runtime-"));
for (const [rel, content] of Object.entries(skeleton.files)) {
  const full = path.join(projectDir, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content as string, "utf8");
}
// 聚合发布 fixture：复用上面声明的 bundleModels（tasks + task_notes 一对多）+ 一个 client
const runtimeApi = structuredClone(api);
runtimeApi.clients = [{ id: "erp", keyRef: "TEST_API_KEY", userId: "u-api" }];
// 主路径：算子写进 api.json，调用方只传值（字符串形态仍用于下面的 bundle，验证兼容）
runtimeApi.resources[0].filters = [
  { field: "status", operator: "eq" },
  { field: "title", operator: "like" },
];
runtimeApi.bundles = [{
  name: "tasks-full", table: "modu_app.tasks", fields: ["title", "status"], filters: ["status"],
  include: [{ name: "notes", table: "modu_app.task_notes", on: { task_id: "id" }, fields: ["body"], many: true }],
}];
const runtimeCommands = JSON.parse(skeleton.files[".modu/commands.json"] as string) as Array<Record<string, unknown>>;
runtimeCommands.push({
  id: "task.note",
  permission: null,
  idempotentBy: ["taskId", "body"],
  persist: [{ kind: "insert", resource: "modu_app.task_notes", values: { task_id: "$input.taskId", body: "$input.body" } }],
});
writeFileSync(path.join(projectDir, ".modu", "commands.json"), JSON.stringify(runtimeCommands, null, 2), "utf8");
writeFileSync(path.join(projectDir, ".modu", "models.json"), JSON.stringify(bundleModels, null, 2), "utf8");
writeFileSync(path.join(projectDir, ".modu", "api.json"), JSON.stringify(runtimeApi, null, 2), "utf8");

const distDir = path.join(projectDir, "dist");
mkdirSync(path.join(distDir, "assets"), { recursive: true });
writeFileSync(path.join(distDir, "index.html"), "<!doctype html><html><head></head><body>SHELL</body></html>\n");
writeFileSync(path.join(distDir, "assets", "main.js"), "console.log(1)\n");

const waitFor = async (url: string, timeoutMs = 20000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
};

const port = 5400 + Math.floor(Math.random() * 200);
const child = spawn(
  process.execPath,
  ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "serve"],
  {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      MODU_PROJECT_DIR: projectDir,
      VITE_PORT_SERVER: String(port),
      MODU_AUTH_DISABLED: "1",
      MODU_DEV_ACTOR: "u-admin",
      TEST_API_KEY: "k-test-123",
      MODU_SERVE_DIST: distDir,
    },
  },
);
const logs: string[] = [];
child.stdout.on("data", (chunk) => logs.push(String(chunk)));
child.stderr.on("data", (chunk) => logs.push(String(chunk)));
const base = `http://127.0.0.1:${port}`;
try {
  const ready = await waitFor(`${base}/v1/health`);
  check("纯后端能起站", ready, logs.join("").slice(-300));
  if (ready) {
    const root = await fetch(base).then((r) => r.text());
    check("配了 dist 时 / 出页面（与有没有 api.json 无关）", root.includes("__MODU_SERVER_URL__"), root.slice(0, 80));
    const asset = await fetch(`${base}/assets/main.js`);
    check("配了 dist 时静态资源可用", asset.status === 200, String(asset.status));
    const page = await fetch(`${base}/some-page`);
    check("配了 dist 时有 SPA 回退", page.status === 200, String(page.status));
    // 聚合发布：建一条任务 + 一条备注，再从 /v1 一次读回
    await fetch(`${base}/api/cmd/task.create`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: { title: "聚合任务" } }),
    });
    const tasks = await fetch(`${base}/api/data/pglite/pglite:modu_app.tasks?title=eq.${encodeURIComponent("聚合任务")}`, {
      headers: { "x-modu-actor": "u-admin" },
    }).then((r) => r.json()) as Array<{ id: string }>;
    const taskId = tasks[0]?.id;
    if (taskId) {
      await fetch(`${base}/api/cmd/task.note`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: { taskId, body: "第一条备注" } }),
      });
      const key = { authorization: "Bearer k-test-123" };
      const bundle = await fetch(`${base}/v1/tasks-full?limit=5`, { headers: key }).then((r) => r.json());
      check("统一信封：成功 = code/message/data", bundle.code === 200 && bundle.message === "Success" && Boolean(bundle.data), JSON.stringify(bundle).slice(0, 120));
      const row = bundle.data?.items?.find((item: { title?: string }) => item.title === "聚合任务");
      check("聚合读带回从实体", Boolean(row) && row.notes?.length === 1 && row.notes[0].body === "第一条备注", JSON.stringify(bundle).slice(0, 200));
      check("聚合主行按白名单裁剪（不外泄 id）", Boolean(row) && !("id" in row), Object.keys(row ?? {}).join(","));
      const one = await fetch(`${base}/v1/tasks-full/${taskId}`, { headers: key }).then((r) => r.json());
      check("聚合单条读（信封 data 直接是行）", one.code === 200 && one.data?.title === "聚合任务" && one.data?.notes?.length === 1, JSON.stringify(one).slice(0, 120));
      const discovery = await fetch(`${base}/v1/resources`, { headers: key }).then((r) => r.json());
      check("发现接口列出 bundle", (discovery.data?.items ?? []).some((item: { name?: string; kind?: string }) => item.name === "tasks-full" && item.kind === "bundle"));
      check(
        "发现接口给出单条接口的路径参数名（idField）",
        (discovery.data?.items ?? []).every((item: { idField?: string }) => typeof item.idField === "string" && item.idField !== ""),
        JSON.stringify((discovery.data?.items ?? []).map((item: { name?: string; idField?: string }) => `${item.name}:${item.idField}`)),
      );
      const filtered = await fetch(`${base}/v1/tasks-full?filter%5Bstatus%5D=eq.todo`, { headers: key }).then((r) => r.json());
      check("聚合支持过滤", Array.isArray(filtered.data?.items) && filtered.data.items.length >= 1, JSON.stringify(filtered).slice(0, 120));

      // 配置绑定算子（主路径）与 PostgREST 值写法（兼容路径）并存
      const get = (path: string) => fetch(`${base}${path}`, { headers: key }).then((r) => r.json() as Promise<any>);
      const legacy = await get("/v1/tasks?filter%5Bstatus%5D=eq.todo");
      const bound = await get("/v1/tasks?status=todo");
      const boundRaw = await get("/v1/tasks?status=eq.todo");
      const boundLike = await get(`/v1/tasks?title=${encodeURIComponent("聚合%")}`);
      check(
        "配置绑定算子：?status=todo 与旧写法结果一致",
        bound.data?.total === legacy.data?.total && bound.data?.items?.length >= 1,
        `${bound.data?.total} vs ${legacy.data?.total}`,
      );
      check("PostgREST 值写法保留：?status=eq.todo", boundRaw.data?.total === legacy.data?.total, JSON.stringify(boundRaw).slice(0, 120));
      check("字段可绑定 like：?title=聚合% 走 like", boundLike.data?.total === legacy.data?.total, JSON.stringify(boundLike).slice(0, 120));
      const rawIn = await get(`/v1/tasks?status=${encodeURIComponent("in.(todo,done)")}`);
      check("PostgREST 值写法保留：in.(...)", rawIn.data?.total === legacy.data?.total, JSON.stringify(rawIn).slice(0, 120));
      /*
       * page 分页：1 起始页码，按 offset = (page - 1) × limit 换算。
       * 断言落在「与 offset 等价」而不是硬编码行号上：夹具数据量会变，等价关系不会。
       */
      const p1 = await get("/v1/tasks?limit=1&page=1");
      const o0 = await get("/v1/tasks?limit=1&offset=0");
      check("page=1 ≡ offset=0（首页）", p1.data?.total === o0.data?.total && JSON.stringify(p1.data?.items) === JSON.stringify(o0.data?.items), JSON.stringify(p1.data).slice(0, 160));
      const p2 = await get("/v1/tasks?limit=1&page=2");
      const o1 = await get("/v1/tasks?limit=1&offset=1");
      check("page=2 ≡ offset=limit", JSON.stringify(p2.data?.items) === JSON.stringify(o1.data?.items) && p2.data?.offset === 1, JSON.stringify(p2.data).slice(0, 160));
      check("page 回显：data.page 与换算后的 offset 同时给出", p2.data?.page === 2 && p2.data?.offset === 1 && p2.data?.limit === 1, JSON.stringify(p2.data).slice(0, 160));
      check("走 offset 的老调用方响应形状不变（无 page 字段）", o1.data?.page === undefined, JSON.stringify(o1.data).slice(0, 160));
      const both = await get("/v1/tasks?limit=1&page=2&offset=99");
      check("page 与 offset 同传：page 优先、offset 被忽略（不报 400）", both.code === 200 && both.data?.offset === 1 && JSON.stringify(both.data?.items) === JSON.stringify(p2.data?.items), JSON.stringify(both.data).slice(0, 160));
      const badPage = await fetch(`${base}/v1/tasks?page=abc`, { headers: key });
      const badPageBody = (await badPage.json()) as { code?: number; message?: string };
      check("page 非整数 → 400 PAGE_INVALID（不静默当首页）", badPage.status === 400 && String(badPageBody.message).startsWith("PAGE_INVALID"), JSON.stringify(badPageBody).slice(0, 160));
      const zeroPage = await fetch(`${base}/v1/tasks?page=0`, { headers: key });
      check("page=0 → 400 PAGE_INVALID（页码从 1 开始）", zeroPage.status === 400, String(zeroPage.status));
      const negPage = await fetch(`${base}/v1/tasks?page=-1`, { headers: key });
      check("page 负数 → 400 PAGE_INVALID", negPage.status === 400, String(negPage.status));
      const bundlePage = await get("/v1/tasks-full?limit=1&page=1");
      check("聚合（bundle）与资源同一套 page 语义", bundlePage.code === 200 && bundlePage.data?.page === 1 && bundlePage.data?.offset === 0, JSON.stringify(bundlePage.data).slice(0, 160));

      const unknown = await fetch(`${base}/v1/tasks?nope=1`, { headers: key });
      const unknownBody = (await unknown.json()) as { code?: number; message?: string; data?: unknown };
      check(
        "未声明的查询键被拒（400 信封：message 带业务码、data=null）",
        unknown.status === 400 && unknownBody.code === 400 && String(unknownBody.message).startsWith("FILTER_INVALID") && unknownBody.data === null,
        JSON.stringify(unknownBody).slice(0, 160),
      );
      const suffix = await fetch(`${base}/v1/tasks?status_ne=done`, { headers: key });
      check("未绑定的算子后缀不再是一个查询键（400）", suffix.status === 400, String(suffix.status));
      const unauth = await fetch(`${base}/v1/tasks`);
      const unauthBody = (await unauth.json()) as { code?: number; message?: string; data?: unknown };
      check(
        "未认证也是同一信封（401 / UNAUTHENTICATED / data=null）",
        unauth.status === 401 && unauthBody.code === 401 && String(unauthBody.message).startsWith("UNAUTHENTICATED") && unauthBody.data === null,
        JSON.stringify(unauthBody).slice(0, 160),
      );
      const discoveryFilters = (discovery.data?.items ?? []).find((item: { name?: string }) => item.name === "tasks")?.filters;
      check(
        "发现接口给出字段→算子绑定",
        Array.isArray(discoveryFilters) && discoveryFilters.some((item: { field?: string; operator?: string }) => item.field === "status" && item.operator === "eq"),
        JSON.stringify(discoveryFilters),
      );
    }

    // 可视化文档页：免鉴权 HTML，指向本项目的 openapi.json
    const docsPage = await fetch(`${base}/docs`);
    const docsHtml = await docsPage.text();
    check("可视化文档 /docs 可访问", docsPage.status === 200 && docsPage.headers.get("content-type")?.includes("text/html"), String(docsPage.status));
    check("文档页引用 Swagger UI 与本项目 openapi", docsHtml.includes("SwaggerUIBundle") && docsHtml.includes("/v1/openapi.json"), docsHtml.slice(0, 120));
    // 冒烟：属性里的 URL 不能带出双层引号（曾经 `src=""https://…""` → 浏览器完全不加载）
    check("文档页的 URL 属性没有双层引号", !docsHtml.includes('""https'), docsHtml.match(/src="[^"]*"/)?.[0] ?? "");
    check("文档页自带离线渲染器（CDN 全挂也能看）", docsHtml.includes('id="modu-mini"') && docsHtml.includes("离线模式") && docsHtml.includes("renderMini"), docsHtml.slice(0, 80));
    check("内置离线渲染器按 tags 分组（与 Swagger UI 同源）", docsHtml.includes("op.tags && op.tags[0]"), docsHtml.slice(0, 80));
    check("文档页免鉴权（不带 key 也是 200）", docsPage.status === 200);
    // /openapi.json 是规范文档，不套业务信封（否则 Swagger UI 解析失败）
    const specDoc = await fetch(`${base}/v1/openapi.json`).then((r) => r.json()) as { openapi?: string; code?: unknown };
    check("openapi.json 不套信封（规范文档原样）", specDoc.openapi === "3.1.0" && specDoc.code === undefined, JSON.stringify(specDoc).slice(0, 120));
    /*
     * 规范文档要跟实现一起走：调用方按 /openapi.json 生成代码，少声明一个 page
     * 就等于这个能力对 SDK 不存在（实测 0.4.2 的 ERP 对接就是这么发现的）。
     */
    type ParamDoc = { name?: string; in?: string; schema?: { type?: unknown; minimum?: unknown } };
    const specPaths = (specDoc as unknown as { paths?: Record<string, { get?: { parameters?: ParamDoc[] } }> }).paths ?? {};
    const paramsOf = (pathKey: string): ParamDoc[] => specPaths[pathKey]?.get?.parameters ?? [];
    const pageParam = paramsOf("/v1/tasks").find((item) => item.name === "page" && item.in === "query");
    check(
      "openapi 列表端点声明 page（integer、1 起始）",
      pageParam?.schema?.type === "integer" && pageParam?.schema?.minimum === 1,
      JSON.stringify(paramsOf("/v1/tasks").map((item) => `${item.name}:${item.in}`)),
    );
    check(
      "openapi 聚合端点同样声明 page（resources 与 bundles 一视同仁）",
      paramsOf("/v1/tasks-full").some((item) => item.name === "page" && item.in === "query"),
      JSON.stringify(paramsOf("/v1/tasks-full").map((item) => `${item.name}:${item.in}`)),
    );
    const healthV1 = await fetch(`${base}/v1/health`).then((r) => r.json()) as { code?: number; message?: string; data?: { basePath?: string } };
    check("探活也在信封里（data.basePath）", healthV1.code === 200 && healthV1.message === "Success" && healthV1.data?.basePath === "/v1", JSON.stringify(healthV1).slice(0, 160));

    // 外部幂等键：同一 Idempotency-Key 的重复调用返回同一 runId（即使 input 不同）
    const idem = (title: string) =>
      fetch(`${base}/v1/commands/task-create`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer k-test-123", "idempotency-key": "ord-900" },
        body: JSON.stringify({ input: { title } }),
      }).then((r) => r.json() as Promise<{ code?: number; message?: string; data?: { runId?: string } }>);
    const first = await idem("幂等A");
    const second = await idem("幂等B");
    check("命令响应也在信封里（data = 命令结果）", first.code === 200 && Boolean(first.data));
    check("Idempotency-Key 生效（同键同 runId）", Boolean(first.data?.runId) && first.data?.runId === second.data?.runId, `${first.data?.runId} vs ${second.data?.runId}`);

    const health = await fetch(`${base}/health`).then((r) => r.json());
    check(
      "健康检查分别报告 static 与 api",
      health.serve?.static !== null && health.serve?.api?.basePath === "/v1" && health.serve?.api?.enabled === true,
      JSON.stringify(health.serve),
    );
  }
} finally {
  child.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 500));
}

// 多应用：/api/app/<appId>{basePath}/…（单应用裸 /v1 的并行路径）
const projectDirB = mkdtempSync(path.join(tmpdir(), "modu-api-runtime-b-"));
for (const [rel, content] of Object.entries(skeleton.files)) {
  const full = path.join(projectDirB, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content as string, "utf8");
}
for (const [dir, keyRef] of [[projectDir, "MULTI_A_KEY"], [projectDirB, "MULTI_B_KEY"]] as const) {
  const spec = JSON.parse(readFileSync(path.join(dir, ".modu", "api.json"), "utf8"));
  spec.clients = [{ id: "erp", keyRef, userId: "u-api" }];
  writeFileSync(path.join(dir, ".modu", "api.json"), JSON.stringify(spec, null, 2), "utf8");
}
const multiPort = port + 1;
const multi = spawn(process.execPath, ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "serve"], {
  stdio: ["ignore", "pipe", "pipe"],
  env: {
    ...process.env,
    MODU_APPS: `${manifest.id}=${projectDir},api-b=${projectDirB}`,
    VITE_PORT_SERVER: String(multiPort),
    MODU_AUTH_DISABLED: "1",
    MODU_DEV_ACTOR: "u-admin",
    MULTI_A_KEY: "ka",
    MULTI_B_KEY: "kb",
  },
});
const multiLogs: string[] = [];
multi.stdout.on("data", (chunk) => multiLogs.push(String(chunk)));
multi.stderr.on("data", (chunk) => multiLogs.push(String(chunk)));
const multiBase = `http://127.0.0.1:${multiPort}`;
try {
  const ready = await waitFor(`${multiBase}/api/app/${manifest.id}/v1/health`);
  check("多应用能起站", ready, multiLogs.join("").slice(-300));
  if (ready) {
    const own = await fetch(`${multiBase}/api/app/${manifest.id}/v1/resources`, { headers: { authorization: "Bearer ka" } });
    check("多应用前缀 + 自己的 key 可用", own.status === 200, String(own.status));
    const cross = await fetch(`${multiBase}/api/app/api-b/v1/resources`, { headers: { authorization: "Bearer ka" } });
    check("多应用跨应用 key 被拒（401）", cross.status === 401, String(cross.status));
    const bare = await fetch(`${multiBase}/v1/health`);
    const bareBody = (await bare.json()) as { code?: number; message?: string; data?: unknown };
    check(
      "多应用裸 /v1 给出前缀指引（同一信封）",
      bare.status === 503 && bareBody.code === 503 && String(bareBody.message).startsWith("MULTI_APP") && bareBody.data === null,
      JSON.stringify(bareBody).slice(0, 120),
    );
  }
} finally {
  multi.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 500));
}

// 错误的 dist（缺 index.html）→ 启动即失败（不静默留到线上）
const appManifest = { ...manifest, features: ["pages"] };
writeFileSync(path.join(projectDir, ".modu", "project.json"), JSON.stringify(appManifest, null, 2), "utf8");
const badCode = await new Promise<number>((resolve) => {
  const bad = spawn(
    process.execPath,
    ["--no-warnings", path.join(root, "modu-server", "src", "cli.ts"), "serve"],
    {
      stdio: ["ignore", "ignore", "pipe"],
      env: {
        ...process.env,
        MODU_PROJECT_DIR: projectDir,
        MODU_SERVE_DIST: path.join(projectDir, "no-such-dist"),
        MODU_AUTH_DISABLED: "1",
      },
    },
  );
  bad.on("exit", (code) => resolve(code ?? -1));
});
check("dist 缺 index.html 时启动失败", badCode !== 0, String(badCode));

// ────────────────────────────────────────────────────────────────
// 6. CLI 工具面：modu api check / openapi / clients / client create
// ────────────────────────────────────────────────────────────────
import { execFileSync } from "node:child_process";
const cli = path.join(root, "modu-server", "src", "cli.ts");
const runCli = (args: string[], env: Record<string, string> = {}): { code: number; out: string } => {
  try {
    const out = execFileSync(process.execPath, ["--no-warnings", cli, ...args], {
      encoding: "utf8",
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, out };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string };
    return { code: failed.status ?? 1, out: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
  }
};

const cliCheck = runCli(["api", "check", "--project", projectDir, "--json"], { TEST_API_KEY: "k-test-123", MULTI_A_KEY: "ka" });
check("api check --json 通过", cliCheck.code === 0 && JSON.parse(cliCheck.out).ok === true, cliCheck.out.slice(0, 160));
const cliSummary = JSON.parse(cliCheck.out);
check("api check 列出聚合与调用方", cliSummary.bundles?.[0]?.name === "tasks-full" && cliSummary.clients?.[0]?.keyPresent === true, JSON.stringify(cliSummary).slice(0, 200));

const outFile = path.join(projectDir, "openapi-out.json");
const cliOpenapi = runCli(["api", "openapi", "--project", projectDir, "--out", outFile]);
check("api openapi --out 写出文档", cliOpenapi.code === 0 && existsSync(outFile), cliOpenapi.out.slice(0, 160));
if (existsSync(outFile)) {
  const doc = JSON.parse(readFileSync(outFile, "utf8"));
  check("openapi 含资源/聚合/命令三条路径", ["/v1/tasks", "/v1/tasks-full", "/v1/commands/task-create"].every((item) => item in doc.paths), Object.keys(doc.paths).join(","));
  const params = doc.paths["/v1/tasks"].get.parameters as Array<{ name: string; description?: string }>;
  check("openapi 把过滤列写成常规 REST 查询参数（不是 filter[...]）", params.some((item) => item.name === "status"), params.map((item) => item.name).join(","));
  check(
    "openapi 参数说明面向业务（等于 + 兼容 eq.值，不泄露内部实现）",
    params.some((item) => item.name === "status" && (item.description ?? "").includes("等于") && (item.description ?? "").includes("eq.值") && !(item.description ?? "").includes("PostgREST") && !(item.description ?? "").includes("api.json")),
    params.map((item) => item.description).join(" | ").slice(0, 160),
  );
  const tagNames = (doc.tags as Array<{ name?: string }> | undefined)?.map((item) => item.name ?? "") ?? [];
  check("openapi 根 tags 来自 group（缺省 resources/commands）", tagNames.includes("任务") && tagNames.includes("resources"), tagNames.join(","));
  check(
    "资源与命令按 group 分组（不再平铺）",
    doc.paths["/v1/tasks"].get.tags?.[0] === "任务" && doc.paths["/v1/commands/task-create"].post.tags?.[0] === "任务",
    JSON.stringify([doc.paths["/v1/tasks"].get.tags, doc.paths["/v1/commands/task-create"].post.tags]),
  );
  check("未写 group 的聚合落缺省组 resources", doc.paths["/v1/tasks-full"].get.tags?.[0] === "resources", JSON.stringify(doc.paths["/v1/tasks-full"].get.tags));
}

const modelGet = runCli(["model", "get", "--project", projectDir, "--json"]);
check("modu model get 可读模型", modelGet.code === 0 && JSON.parse(modelGet.out).count >= 1, modelGet.out.slice(0, 140));
const modelMigrate = runCli(["model", "migrate", "--project", projectDir, "--json"]);
check("modu model migrate 建表（幂等）", modelMigrate.code === 0 && JSON.parse(modelMigrate.out).ok === true, modelMigrate.out.slice(0, 160));

const created = runCli([
  "api", "client", "create", "--project", projectDir, "--id", "second", "--user", "u-second",
  "--key-ref", "SECOND_KEY", "--rpm", "30", "--resources", "tasks", "--commands", "task-create",
]);
check("api client create 成功", created.code === 0 && readFileSync(path.join(projectDir, ".modu", "api.json"), "utf8").includes('"second"'), created.out.slice(0, 160));
const dup = runCli(["api", "client", "create", "--project", projectDir, "--id", "second", "--user", "u-second"]);
check("重复 client 被拒", dup.code !== 0 && dup.out.includes("已存在"), dup.out.slice(0, 120));

console.log(`\n纯后端模式契约：${passed} 通过 / ${failures.length} 失败`);
if (failures.length > 0) {
  for (const item of failures) console.log(`  ✗ ${item}`);
  process.exit(1);
}

