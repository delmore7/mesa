#!/usr/bin/env node
/**
 * 数据包 v1 门禁：manifest 校验 / 模板铺底 / 冲突拒绝 / 备份 / lockfile / 审计。
 * 不启动 serve，不依赖外网。
 */
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { canonicalJson, collectPackFiles, verifyPackDirSignature } from "../packages/core/src/pack/signature.ts";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
let passed = 0;
let failed = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${JSON.stringify(detail)?.slice(0, 300)}`}`);
  }
}
const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-pack-"));
const packDir = path.join(tmp, "pm.core");
const projectDir = path.join(tmp, "app");
mkdirSync(path.join(packDir, "specs"), { recursive: true });
mkdirSync(path.join(packDir, "seeds"), { recursive: true });
mkdirSync(path.join(projectDir, ".modu"), { recursive: true });
writeFileSync(path.join(projectDir, ".modu", "project.json"), JSON.stringify({ version: 1, id: "pack-test", title: "包测试", features: ["system"] }));
writeFileSync(path.join(packDir, "models.json"), JSON.stringify([{ version: 1, id: "task", table: "tasks", title: "任务", columns: [{ name: "title", type: "string" }] }]));
writeFileSync(path.join(packDir, "commands.json"), JSON.stringify([{ id: "task.create", permission: null, idempotentBy: ["k"], slots: {}, persist: [] }]));
writeFileSync(path.join(packDir, "specs", "task-list.json"), JSON.stringify({ version: 2, id: "task-list", title: "任务", root: "root", elements: { root: { type: "Card", props: {} } } }));
writeFileSync(path.join(packDir, "seeds", "task.json"), JSON.stringify({ table: "tasks", rows: [{ title: "示例" }] }));
writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({
  version: 1,
  id: "pm.core",
  title: "PM 基础包",
  packVersion: "1.0.0",
  requires: { features: ["system"], packs: [] },
  bindings: [
    { slot: "action", id: "resource.list" },
    { slot: "material", id: "DataTable" },
    { slot: "datasource-kind", id: "pglite" },
  ],
  contributions: {
    models: "models.json",
    commands: "commands.json",
    specs: ["specs/task-list.json"],
    seeds: ["seeds/task.json"],
  },
}, null, 2));

function run(args, expectOk = true) {
  const result = execFileSync(process.execPath, [path.join(root, "scripts/modu-pack.mjs"), ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (expectOk) return result;
  throw new Error(`unexpected success: ${args.join(" ")}`);
}
function runFail(args) {
  try {
    execFileSync(process.execPath, [path.join(root, "scripts/modu-pack.mjs"), ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return "";
  } catch (error) {
    return `${error.stdout ?? ""}${error.stderr ?? ""}`;
  }
}

console.log("pack v1");
const validated = JSON.parse(run(["validate", packDir, "--json"]));
check("validate：合法包返回 ok + 文件清单", validated.ok === true && validated.files.length === 4, validated);
check("validate：bindings 声明从真实注册表校验", validated.bindings.length === 3, validated);
const applied = JSON.parse(run(["apply", packDir, "--project", projectDir, "--json"]));
check("apply：模板铺底写入 4 个文件", applied.ok === true && applied.written.length === 4, applied);
check("apply：models/commands 落 .modu 根", existsSync(path.join(projectDir, ".modu", "models.json")) && existsSync(path.join(projectDir, ".modu", "commands.json")));
check("apply：spec/seeds 落子目录", existsSync(path.join(projectDir, ".modu", "specs", "task-list.json")) && existsSync(path.join(projectDir, ".modu", "seeds", "task.json")));
const lock = JSON.parse(readFileSync(path.join(projectDir, ".modu", "packs.lock.json"), "utf8"));
check("apply：写 packs.lock.json（含 hash）", lock.packs["pm.core"]?.files?.["models.json"]?.length === 64, lock);
check("apply：写审计", readFileSync(path.join(projectDir, ".modu", "audit", "pack.jsonl"), "utf8").includes("pack.apply"));

const again = JSON.parse(run(["apply", packDir, "--project", projectDir, "--json"]));
check("apply 幂等：内容相同全部跳过", again.ok === true && again.written.length === 0 && again.skipped.length === 4, again);

writeFileSync(path.join(projectDir, ".modu", "models.json"), JSON.stringify([{ changed: true }]));
const conflict = runFail(["apply", packDir, "--project", projectDir, "--json"]);
check("冲突：目标已改且无 --force → 拒绝且点名文件", JSON.parse(conflict).ok === false && JSON.parse(conflict).error.includes("models.json"), conflict);
const forced = JSON.parse(run(["apply", packDir, "--project", projectDir, "--force", "--json"]));
check("--force：覆盖并生成备份", forced.ok === true && forced.written.includes("models.json") && forced.backup !== null, forced);
check("--force：备份里是覆盖前内容", readFileSync(path.join(projectDir, ".modu", forced.backup, "models.json"), "utf8").includes("changed"));

const planSame = JSON.parse(run(["plan", packDir, "--project", projectDir, "--json"]));
check("plan：无差异时全部 same", planSame.ok === true && planSame.changes.every((item) => item.action === "same") && planSame.removed.length === 0, planSame);
const changesetFile = path.join(tmp, "pm-core.changeset.json");
const planChangeset = JSON.parse(run(["plan", packDir, "--project", projectDir, "--changeset", changesetFile, "--json"]));
const changeSet = JSON.parse(readFileSync(changesetFile, "utf8"));
check("plan --changeset：产出 ChangeSet 信封 + 按目标推导 kind", planChangeset.ok === true && changeSet.id.startsWith("cs-pack-pm-core-") && changeSet.items.some((item) => item.target === ".modu/models.json" && item.kind === "model") && changeSet.items.every((item) => item.beforeHash === null || item.beforeHash.startsWith("sha256:")), changeSet);
{
  const { validateChangeSet } = await import(`${root}/packages/core/src/proposal/changeSet.ts`);
  const problems = validateChangeSet(changeSet);
  check("plan --changeset：信封通过 ChangeSet 校验", problems.length === 0, problems);
}
const submittedPlan = JSON.parse(run(["plan", packDir, "--project", projectDir, "--submit", "--json"]));
const submittedFile = path.join(projectDir, ".modu", "proposals", "changes", `${submittedPlan.proposal}.json`);
const submittedBody = JSON.parse(readFileSync(submittedFile, "utf8"));
check("plan --submit：直接落入 .modu/proposals/changes（draft）", submittedPlan.ok === true && submittedPlan.proposal.startsWith("cs-pack-pm-core-") && submittedBody.status === "draft", submittedPlan);

const updatedModels = JSON.parse(readFileSync(path.join(packDir, "models.json"), "utf8"));
updatedModels[0].title = "任务（升级）";
writeFileSync(path.join(packDir, "models.json"), JSON.stringify(updatedModels));
writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({
  version: 1, id: "pm.core", title: "PM 基础包", packVersion: "1.1.0",
  contributions: { models: "models.json", commands: "commands.json", specs: ["specs/task-list.json"], seeds: ["seeds/task.json"] },
}, null, 2));
const planModify = JSON.parse(run(["plan", packDir, "--project", projectDir, "--json"]));
check("plan：内容变化 → modify", planModify.changes.some((item) => item.path === "models.json" && item.action === "modify"), planModify);
const upgraded = JSON.parse(run(["upgrade", packDir, "--project", projectDir, "--json"]));
check("upgrade：写入变化文件 + 更新 lock 版本", upgraded.ok === true && upgraded.written.includes("models.json") && JSON.parse(readFileSync(path.join(projectDir, ".modu", "packs.lock.json"), "utf8")).packs["pm.core"].packVersion === "1.1.0", upgraded);

// 本地改过的文件升级时保留，不覆盖
writeFileSync(path.join(projectDir, ".modu", "models.json"), JSON.stringify([{ local: true }]));
updatedModels[0].title = "任务（再次升级）";
writeFileSync(path.join(packDir, "models.json"), JSON.stringify(updatedModels));
const planLocal = JSON.parse(run(["plan", packDir, "--project", projectDir, "--json"]));
check("plan：本地已改标记 localModified", planLocal.changes.some((item) => item.path === "models.json" && item.localModified === true), planLocal);
const upgradedLocal = JSON.parse(run(["upgrade", packDir, "--project", projectDir, "--json"]));
check("upgrade：本地已改文件保留（adopted）", upgradedLocal.ok === true && upgradedLocal.adopted.includes("models.json") && readFileSync(path.join(projectDir, ".modu", "models.json"), "utf8").includes("local"), upgradedLocal);

// 新增贡献 + 移除贡献：移除需 --allow-breaking
writeFileSync(path.join(packDir, "specs", "task-detail.json"), JSON.stringify({ version: 2, id: "task-detail", title: "详情", root: "root", elements: { root: { type: "Card", props: {} } } }));
writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({
  version: 1, id: "pm.core", title: "PM 基础包", packVersion: "1.2.0",
  contributions: { models: "models.json", commands: "commands.json", specs: ["specs/task-list.json", "specs/task-detail.json"] },
}, null, 2));
const removedBlocked = runFail(["upgrade", packDir, "--project", projectDir, "--json"]);
check("upgrade：有移除文件且无 --allow-breaking → 拒绝", JSON.parse(removedBlocked).ok === false && JSON.parse(removedBlocked).error.includes("allow-breaking"), removedBlocked);
const upgradedBreaking = JSON.parse(run(["upgrade", packDir, "--project", projectDir, "--allow-breaking", "--json"]));
check("upgrade：--allow-breaking 删除旧种子 + 写入新 spec", upgradedBreaking.ok === true && upgradedBreaking.written.includes("specs/task-detail.json") && upgradedBreaking.deleted.includes("seeds/task.json"), upgradedBreaking);
const rolledBack = JSON.parse(run(["rollback", "pm.core", "--project", projectDir, "--json"]));
const lockAfterRollback = JSON.parse(readFileSync(path.join(projectDir, ".modu", "packs.lock.json"), "utf8"));
check("rollback：恢复备份 + 删除本次新增 + lock 回上一版", rolledBack.ok === true && rolledBack.removed.includes("specs/task-detail.json") && lockAfterRollback.packs["pm.core"].packVersion === "1.1.0", { rolledBack, lock: lockAfterRollback.packs["pm.core"] });
check("rollback：被删种子恢复、新 spec 消失、本地修改保留", existsSync(path.join(projectDir, ".modu", "seeds", "task.json")) && !existsSync(path.join(projectDir, ".modu", "specs", "task-detail.json")) && readFileSync(path.join(projectDir, ".modu", "models.json"), "utf8").includes("local"));

writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({
  version: 1, id: "pm.core", title: "PM 基础包", packVersion: "1.2.0", bindings: [{ slot: "action", id: "not.real" }],
  contributions: { models: "models.json" },
}, null, 2));
const badBinding = runFail(["validate", packDir, "--json"]);
check("validate：未知 binding → PACK_BINDING_NOT_BUILT", JSON.parse(badBinding).ok === false && JSON.parse(badBinding).error.includes("PACK_BINDING_NOT_BUILT"), badBinding);
writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({
  version: 1, id: "pm.core", title: "PM 基础包", packVersion: "1.2.0",
  bindings: [{ slot: "action", id: "resource.list", since: 1 }],
  contributions: { models: "models.json" },
}, null, 2));
const badBindingMeta = runFail(["validate", packDir, "--json"]);
check("validate：binding 元数据类型错误被拒", JSON.parse(badBindingMeta).ok === false && JSON.parse(badBindingMeta).error.includes("since"), badBindingMeta);

const validManifest = { ...JSON.parse(readFileSync(path.join(packDir, "pack.json"), "utf8")), bindings: [{ slot: "action", id: "resource.list" }], requires: { features: ["system"] } };
writeFileSync(path.join(projectDir, ".modu", "project.json"), JSON.stringify({ version: 1, id: "pack-test", title: "包测试", features: [] }));
writeFileSync(path.join(packDir, "pack.json"), JSON.stringify(validManifest, null, 2));
const missingFeature = runFail(["plan", packDir, "--project", projectDir, "--json"]);
check("requires.features 未启用 → PACK_FEATURE_MISSING", JSON.parse(missingFeature).ok === false && JSON.parse(missingFeature).error.includes("PACK_FEATURE_MISSING"), missingFeature);
writeFileSync(path.join(projectDir, ".modu", "project.json"), JSON.stringify({ version: 1, id: "pack-test", title: "包测试", features: ["system"] }));
writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({ ...validManifest, requires: { packs: ["missing.core"] } }));
const missingPack = runFail(["plan", packDir, "--project", projectDir, "--json"]);
check("requires.packs 未应用 → PACK_REQUIRES_MISSING", JSON.parse(missingPack).ok === false && JSON.parse(missingPack).error.includes("PACK_REQUIRES_MISSING"), missingPack);

writeFileSync(path.join(projectDir, ".modu", "project.json"), JSON.stringify({ version: 1, id: "pack-test", title: "包测试", features: ["system"] }));
writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({ ...validManifest, sealed: true, requires: { features: ["system"] } }, null, 2));
const sealedApply = runFail(["apply", packDir, "--project", projectDir, "--force", "--json"]);
check("sealed：--force 也不允许覆盖项目文件", JSON.parse(sealedApply).ok === false && JSON.parse(sealedApply).error.includes("PACK_SEALED"), sealedApply);
const sealedUpgrade = runFail(["upgrade", packDir, "--project", projectDir, "--json"]);
check("sealed：项目改过的文件不允许被升级覆盖", JSON.parse(sealedUpgrade).ok === false && JSON.parse(sealedUpgrade).error.includes("PACK_SEALED"), sealedUpgrade);

// 多包同名目标：不允许整文件覆盖，错误必须点名来源包
const packBDir = path.join(tmp, "vertical.pack");
mkdirSync(packBDir, { recursive: true });
writeFileSync(path.join(packBDir, "models.json"), JSON.stringify([{ version: 1, id: "vertical", table: "vertical", title: "垂直", columns: [{ name: "title", type: "string" }] }]));
writeFileSync(path.join(packBDir, "pack.json"), JSON.stringify({ version: 1, id: "vertical.pack", title: "垂直包", packVersion: "1.0.0", contributions: { models: "models.json" } }, null, 2));
writeFileSync(path.join(projectDir, ".modu", "project.json"), JSON.stringify({ version: 1, id: "pack-test", title: "包测试", features: ["system"] }));
writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({ ...validManifest, requires: { features: ["system"] } }, null, 2));
const crossPlan = JSON.parse(run(["plan", packBDir, "--project", projectDir, "--json"]));
check("plan：同名目标标出来源包", crossPlan.changes.some((item) => item.path === "models.json" && item.owners.some((owner) => owner.id === "pm.core")), crossPlan);
const crossApply = runFail(["apply", packBDir, "--project", projectDir, "--force", "--json"]);
check("apply：跨包同名目标 → PACK_CONFLICT 点名来源", JSON.parse(crossApply).ok === false && JSON.parse(crossApply).error.includes("PACK_CONFLICT") && JSON.parse(crossApply).error.includes("pm.core"), crossApply);
const mergedApply = JSON.parse(run(["apply", packBDir, "--project", projectDir, "--merge", "--json"]));
const mergedModels = JSON.parse(readFileSync(path.join(projectDir, ".modu", "models.json"), "utf8"));
check("apply --merge：不同 id 的数组合并", mergedApply.ok === true && mergedModels.some((row) => row.id === "vertical"), { mergedApply, mergedModels });
const packCDir = path.join(tmp, "conflict.pack");
mkdirSync(packCDir, { recursive: true });
writeFileSync(path.join(packCDir, "models.json"), JSON.stringify([{ version: 1, id: "vertical", table: "vertical_2", title: "冲突", columns: [{ name: "title", type: "string" }] }]));
writeFileSync(path.join(packCDir, "pack.json"), JSON.stringify({ version: 1, id: "conflict.pack", title: "冲突包", packVersion: "1.0.0", contributions: { models: "models.json" } }, null, 2));
const mergeConflict = runFail(["apply", packCDir, "--project", projectDir, "--merge", "--json"]);
check("apply --merge：同 id 不同内容 → PACK_MERGE_CONFLICT", JSON.parse(mergeConflict).ok === false && JSON.parse(mergeConflict).error.includes("PACK_MERGE_CONFLICT"), mergeConflict);

// 对象级 merge：theme 两个包各贡献一个字段
const objA = path.join(tmp, "theme.a");
const objB = path.join(tmp, "theme.b");
mkdirSync(objA, { recursive: true }); mkdirSync(objB, { recursive: true });
writeFileSync(path.join(objA, "theme.json"), JSON.stringify({ colors: { primary: "red" } }));
writeFileSync(path.join(objA, "pack.json"), JSON.stringify({ version: 1, id: "theme.a", title: "主题A", packVersion: "1.0.0", contributions: { theme: "theme.json" } }, null, 2));
writeFileSync(path.join(objB, "theme.json"), JSON.stringify({ colors: { accent: "blue" } }));
writeFileSync(path.join(objB, "pack.json"), JSON.stringify({ version: 1, id: "theme.b", title: "主题B", packVersion: "1.0.0", contributions: { theme: "theme.json" } }, null, 2));
run(["apply", objA, "--project", projectDir, "--force", "--json"]);
const objectMerged = JSON.parse(run(["apply", objB, "--project", projectDir, "--merge", "--json"]));
const mergedTheme = JSON.parse(readFileSync(path.join(projectDir, ".modu", "theme.json"), "utf8"));
check("apply --merge：对象递归合并", objectMerged.ok === true && mergedTheme.colors?.primary === "red" && mergedTheme.colors?.accent === "blue", { objectMerged, mergedTheme });

const badSpecPack = path.join(tmp, "bad-spec.pack");
mkdirSync(path.join(badSpecPack, "specs"), { recursive: true });
writeFileSync(path.join(badSpecPack, "specs", "broken.json"), JSON.stringify({ version: 2, id: "broken" }));
writeFileSync(path.join(badSpecPack, "pack.json"), JSON.stringify({ version: 1, id: "bad.spec", title: "坏页面", packVersion: "1.0.0", contributions: { specs: ["specs/broken.json"] } }, null, 2));
const badSpecCheck = runFail(["validate", badSpecPack, "--json"]);
check("pack spec 结构预检：坏 PageSpec → PACK_SPEC_INVALID", JSON.parse(badSpecCheck).ok === false && JSON.parse(badSpecCheck).error.includes("PACK_SPEC_INVALID"), badSpecCheck);

const futurePack = path.join(tmp, "future.pack");
mkdirSync(futurePack, { recursive: true });
writeFileSync(path.join(futurePack, "models.json"), JSON.stringify([{ version: 1, id: "future", table: "future", title: "未来", columns: [{ name: "title", type: "string" }] }]));
writeFileSync(path.join(futurePack, "pack.json"), JSON.stringify({ version: 1, id: "future.pack", title: "未来包", packVersion: "1.0.0", minPlatform: "999.0.0", contributions: { models: "models.json" } }, null, 2));
const futureCheck = runFail(["plan", futurePack, "--project", projectDir, "--json"]);
check("minPlatform：平台版本不足 → PACK_MIN_PLATFORM", JSON.parse(futureCheck).ok === false && JSON.parse(futureCheck).error.includes("PACK_MIN_PLATFORM"), futureCheck);

writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({ ...validManifest, requires: { features: ["system"] }, minPlatform: "0.1.0" }, null, 2));
writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({ ...validManifest, contributions: { models: "models.json", commands: "commands.json", specs: ["specs/task-list.json"] } }, null, 2));
const disabledPack = JSON.parse(run(["disable", "pm.core", "--project", projectDir, "--json"]));
const lockAfterDisable = JSON.parse(readFileSync(path.join(projectDir, ".modu", "packs.lock.json"), "utf8"));
check("pack disable：文件移除/本地保留 + lock 标记", disabledPack.ok === true && lockAfterDisable.packs["pm.core"]?.disabled === true && !existsSync(path.join(projectDir, ".modu", "commands.json")), { disabledPack, lock: lockAfterDisable.packs["pm.core"] });
const enabledPack = JSON.parse(run(["enable", packDir, "--project", projectDir, "--json"]));
const lockAfterEnable = JSON.parse(readFileSync(path.join(projectDir, ".modu", "packs.lock.json"), "utf8"));
check("pack enable：恢复文件 + lock 解除停用", enabledPack.ok === true && existsSync(path.join(projectDir, ".modu", "commands.json")) && lockAfterEnable.packs["pm.core"]?.disabled === false, { enabledPack, lock: lockAfterEnable.packs["pm.core"] });

const listed = JSON.parse(run(["list", "--project", projectDir, "--json"]));
check("pack list：列出已应用包含版本/文件数", listed.ok === true && listed.packs.some((item) => item.id === "pm.core" && item.files > 0), listed);
const shown = JSON.parse(run(["show", packDir, "--json"]));
check("pack show：manifest + 文件清单", shown.ok === true && shown.id === "pm.core" && shown.files.length > 0, shown);
const removedPack = JSON.parse(run(["remove", "pm.core", "--project", projectDir, "--json"]));
const lockAfterRemove = JSON.parse(readFileSync(path.join(projectDir, ".modu", "packs.lock.json"), "utf8"));
check("pack remove：只删未改文件，保留本地修改，lock 移除", removedPack.ok === true && removedPack.adopted.includes("models.json") && !lockAfterRemove.packs["pm.core"], { removedPack, lock: lockAfterRemove.packs });

// 绑定包：只声明已有槽位，不贡献文件
const bindingDir = path.join(tmp, "binding.pack");
mkdirSync(bindingDir, { recursive: true });
writeFileSync(path.join(bindingDir, "pack.json"), JSON.stringify({ version: 1, kind: "binding", id: "binding.pack", title: "绑定包", packVersion: "1.0.0", bindings: [{ slot: "material", id: "DataTable" }, { slot: "action", id: "resource.list" }] }, null, 2));
const bindingValidate = JSON.parse(run(["validate", bindingDir, "--json"]));
check("binding pack：无贡献文件仍可 validate", bindingValidate.ok === true && bindingValidate.kind === "binding" && bindingValidate.files.length === 0, bindingValidate);
const bindingApply = JSON.parse(run(["apply", bindingDir, "--project", projectDir, "--json"]));
const bindingLock = JSON.parse(readFileSync(path.join(projectDir, ".modu", "packs.lock.json"), "utf8"));
check("binding pack：apply 只写 lock（kind/bindings）", bindingApply.ok === true && bindingApply.written.length === 0 && bindingLock.packs["binding.pack"]?.kind === "binding" && bindingLock.packs["binding.pack"]?.bindings.length === 2, { bindingApply, entry: bindingLock.packs["binding.pack"] });
const bindingList = JSON.parse(run(["list", "--project", projectDir, "--json"]));
check("binding pack：list 可见", bindingList.packs.some((item) => item.id === "binding.pack"), bindingList);
const bindingRemove = JSON.parse(run(["remove", "binding.pack", "--project", projectDir, "--json"]));
check("binding pack：remove 干净移除 lock", bindingRemove.ok === true && bindingRemove.removed.length === 0, bindingRemove);

writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({ version: 1, id: "Bad Id", title: "x", packVersion: "1", contributions: {} }));
const bad = runFail(["validate", packDir, "--json"]);
check("validate：非法 id / 空贡献 → 非零退出 + error", JSON.parse(bad).ok === false, bad);

// ---------------------------------------------------------------- 示例包物化对拍（任务卡 O2 硬断言）
// §9.1 的验收是「包物化后与源项目逐字节一致」——这里对每个示例应用的包集做一次干净目标铺底，
// 逐个贡献文件与源 .modu 对拍。只比贡献文件（iam/project/datasources/system/templates 等
// 不随包走的项目本地文件不参与），零 PGlite、秒级。
{
  const readBytes = (file) => readFileSync(file);
  const examplesRoot = path.join(root, "examples");
  const apps = existsSync(examplesRoot)
    ? readdirSync(examplesRoot).filter((name) => {
        const dir = path.join(examplesRoot, name);
        return existsSync(path.join(dir, ".modu", "project.json")) &&
          (existsSync(path.join(dir, "packs")) || existsSync(path.join(dir, "pack", "pack.json")));
      })
    : [];
  let materialized = 0;
  const mismatches = [];
  for (const app of apps) {
    const appDir = path.join(examplesRoot, app);
    const packDirs = [];
    const packsRoot = path.join(appDir, "packs");
    if (existsSync(packsRoot)) {
      for (const name of readdirSync(packsRoot)) {
        const dir = path.join(packsRoot, name);
        if (existsSync(path.join(dir, "pack.json"))) packDirs.push(dir);
      }
    }
    const single = path.join(appDir, "pack");
    if (existsSync(path.join(single, "pack.json"))) packDirs.push(single);
    // 依赖顺序：无 requires.packs 的先铺（core → 派生包）
    const manifestOf = (dir) => JSON.parse(readFileSync(path.join(dir, "pack.json"), "utf8"));
    packDirs.sort((a, b) => (manifestOf(a).requires?.packs?.length ?? 0) - (manifestOf(b).requires?.packs?.length ?? 0));
    const target = mkdtempSync(path.join(os.tmpdir(), `modu-pack-mat-${app}-`));
    mkdirSync(path.join(target, ".modu"), { recursive: true });
    writeFileSync(path.join(target, ".modu", "project.json"), JSON.stringify({ version: 1, id: `pack-target-${app}`, title: `pack-target-${app}`, features: [] }));
    for (const dir of packDirs) run(["apply", dir, "--project", target, "--json"]);
    for (const dir of packDirs) {
      const manifest = manifestOf(dir);
      for (const [key, value] of Object.entries(manifest.contributions ?? {})) {
        for (const rel of Array.isArray(value) ? value : [value]) {
          materialized += 1;
          const sourceFile = path.join(appDir, ".modu", rel);
          const targetFile = path.join(target, ".modu", rel);
          if (!existsSync(targetFile) || !readBytes(sourceFile).equals(readBytes(targetFile))) {
            mismatches.push(`${app}/${rel}`);
          }
        }
      }
    }
    rmSync(target, { recursive: true, force: true });
  }
  check(
    `示例包物化对拍：${materialized} 个贡献文件与源 .modu 逐字节一致（${apps.length} 个应用）`,
    materialized > 0 && mismatches.length === 0,
    mismatches.slice(0, 10),
  );
}

// ---------------------------------------------------------------- 目录布局冲突（2026-11-20）
/*
 * 项目把 `commands.json` 拆成 `.modu/commands/<module>.json` 后，包再铺一个 `commands.json`
 * 会造出「单文件与目录并存」——读取侧直接拒收，应用起不来。所以必须在**写任何文件之前**拦住，
 * 而不是写一半再失败（半套配置比不写更糟）。
 */
{
  const layoutPackDir = path.join(tmp, "layout.pack");
  mkdirSync(layoutPackDir, { recursive: true });
  writeFileSync(path.join(layoutPackDir, "commands.json"), JSON.stringify([{ id: "layout.cmd", permission: null, idempotentBy: ["k"], slots: {}, persist: [] }]));
  writeFileSync(
    path.join(layoutPackDir, "pack.json"),
    JSON.stringify({ version: 1, id: "layout.pack", title: "布局冲突包", packVersion: "1.0.0", contributions: { commands: "commands.json" } }, null, 2),
  );
  const dirProject = path.join(tmp, "app-dir-layout");
  mkdirSync(path.join(dirProject, ".modu", "commands"), { recursive: true });
  writeFileSync(path.join(dirProject, ".modu", "project.json"), JSON.stringify({ version: 1, id: "pack-dir", title: "目录布局", features: [] }));
  writeFileSync(path.join(dirProject, ".modu", "commands", "task.json"), JSON.stringify([]));
  const clash = runFail(["apply", layoutPackDir, "--project", dirProject, "--json"]);
  check(
    "目录布局项目装「贡献单文件」的包 → PACK_LAYOUT_CONFLICT（写盘前拒绝）",
    clash.includes("PACK_LAYOUT_CONFLICT") && clash.includes("commands/") && !existsSync(path.join(dirProject, ".modu", "commands.json")),
    clash.slice(0, 400),
  );
  check(
    "PACK_LAYOUT_CONFLICT 时一个文件都不写（lock/审计也不该出现）",
    !existsSync(path.join(dirProject, ".modu", "packs.lock.json")),
  );
}

// ---------------------------------------------------------------- 包不携带插件（L162）
/*
 * 插件/启用清单是进程内代码与治理清单，随项目目录部署。包若声明 scripts/extensions 贡献，
 * 必须报专用码 PACK_PLUGIN_UNSUPPORTED（而不是「未知贡献类型」——那会引导人去改 key 再试）。
 */
{
  const pluginPackDir = path.join(tmp, "plugin.pack");
  mkdirSync(pluginPackDir, { recursive: true });
  writeFileSync(path.join(pluginPackDir, "probe.js"), 'export const surface = "server";\nexport default async () => ({});\n');
  writeFileSync(
    path.join(pluginPackDir, "pack.json"),
    JSON.stringify({ version: 1, id: "plugin.pack", title: "插件包", packVersion: "1.0.0", contributions: { scripts: "probe.js" } }, null, 2),
  );
  const rejected = runFail(["validate", pluginPackDir, "--json"]);
  check(
    "包贡献 scripts/extensions → PACK_PLUGIN_UNSUPPORTED（v1 不携带插件）",
    rejected.includes("PACK_PLUGIN_UNSUPPORTED") && rejected.includes("进程外适配器"),
    rejected.slice(0, 400),
  );
}

// ---------------------------------------------------------------- pack 签名（Ed25519/RSA 无，仅 Ed25519）
{
  const sigPackDir = path.join(tmp, "signed.core");
  mkdirSync(sigPackDir, { recursive: true });
  writeFileSync(
    path.join(sigPackDir, "pack.json"),
    JSON.stringify({ version: 1, id: "signed.core", title: "签名包", packVersion: "1.0.0", contributions: { menus: "menus.json" } }, null, 2),
  );
  writeFileSync(path.join(sigPackDir, "menus.json"), "[]\n");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicRaw = publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64");
  const signPack = () => {
    const files = collectPackFiles(sigPackDir);
    const payload = { version: 1, alg: "ed25519", createdAt: "2026-11-28T00:00:00.000Z", files };
    const signature = cryptoSign(null, Buffer.from(canonicalJson(payload), "utf8"), privateKey).toString("base64");
    writeFileSync(path.join(sigPackDir, "pack.sig"), JSON.stringify({ ...payload, signature }, null, 2));
    return files;
  };
  signPack();
  const ok = verifyPackDirSignature(sigPackDir, publicRaw);
  check("pack 签名：有效签名覆盖全部文件", ok.ok === true && ok.files?.length === 2, ok);

  const cliOk = run(["verify", sigPackDir, "--public-key", publicRaw, "--json"]);
  check("pack verify CLI：有效签名返回 ok", JSON.parse(cliOk).ok === true, cliOk.slice(0, 300));

  writeFileSync(path.join(sigPackDir, "menus.json"), "[{\"tampered\":true}]\n");
  const tampered = verifyPackDirSignature(sigPackDir, publicRaw);
  check("pack 签名：内容篡改被拒", tampered.ok === false && /哈希不符/.test(tampered.reason ?? ""), tampered);
  const cliBad = runFail(["verify", sigPackDir, "--public-key", publicRaw, "--json"]);
  check("pack verify CLI：篡改返回非零", cliBad.includes("哈希不符"), cliBad.slice(0, 300));
  signPack();
  writeFileSync(path.join(sigPackDir, "extra.txt"), "extra\n");
  const extra = verifyPackDirSignature(sigPackDir, publicRaw);
  check("pack 签名：未覆盖文件被拒", extra.ok === false && /签名未覆盖/.test(extra.reason ?? ""), extra);
}

rmSync(tmp, { recursive: true, force: true });
console.log(`\npack v1：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) {
  for (const name of failures) console.log(`  - ${name}`);
  process.exit(1);
}
