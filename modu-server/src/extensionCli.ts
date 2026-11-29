/**
 * `modu extension`：扩展清单生命周期 + 信任签名（S3b/S3c，architecture.md §13-B5）。
 *
 *   list                                    清单级只读视图（结构 problems 在这里，语义 problems 走 modu check）
 *   enable <清单id> | disable <清单id>       开关：写前跑「翻转后态」校验（依赖/空插件/命令引用/signed 签名），不过不写
 *   install <staging目录>                    安装：staging = `manifest.json` + `scripts/*.js`；
 *                                            [--scope business] [--replace]（同 id 重装即升级，备份自动）
 *   uninstall <清单id> [--keep-scripts]      卸载：命令引用 / 被依赖即拒；独占脚本一并移除（各带备份）
 *   sign <清单id> --key <私钥pem>            生成 `<清单>.sig`（Ed25519，信封同 pack；私钥不落盘不进审计）
 *   verify <清单id> [--public-key <b64> | --public-key-file <pem>]   验签（缺省用 project.json trustKeys）
 *
 * 单一写者：写盘只经 writeAtomic（projectConfigCli.ts，自动备份到 `.modu/.backup/<kind>/`）；
 * 审计落 `.modu/audit/admin.jsonl`；actor = `--actor ?? MODU_ACTOR ?? "cli"`。
 * 判定单一源：install 的后态复核与 enable 的签名预检都走 analyzeProjectPlugins / verifyExtensionSignature
 * （check / serve / `modu test` 同一份），本文件不另写校验器。
 * 不热更新：改清单/脚本要重启 serve（与 `.modu/commands.json` 同一口径）。
 * pack 边界：这里只管**清单与脚本文件**的生命周期；pack 安装/升级/回滚在 MESA Pro（PACK_PRO_ONLY）。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";

import { resolveExtensionOrder, type ExtensionDepNode } from "./extensionDeps.ts";
import {
  buildExtensionEnvelope,
  readExtensionTrustKeys,
  signExtensionEnvelope,
  verifyExtensionSignature,
  rawPublicKeyBase64,
} from "./extensionSignature.ts";
import {
  analyzeProjectPlugins,
  listProjectExtensionManifests,
  validateExtensionManifestObject,
  type ExtensionManifest,
} from "./pluginFiles.ts";
import { flag, projectDir, writeAtomic } from "./projectConfigCli.ts";
import { resolveEntitlements } from "./entitlements.ts";
import { appendAdminAudit } from "./iamWrite.ts";

const SCOPE_RE = /^[a-z][a-z0-9_-]*$/;
const PLUGIN_NAME_RE = /^[a-z0-9_-]+$/;

interface WrittenFile {
  path: string;
  /** 备份路径（文件原本存在时才有；回滚 = 有备份恢复、无备份删除） */
  backup?: string;
}

function emit(json: boolean, payload: Record<string, unknown>, code: number): number {
  if (json) console.log(JSON.stringify(payload, null, 2));
  else if (payload.ok) console.log(`✓ ${String(payload.summary ?? payload.where ?? "")}`);
  else {
    console.error(`✗ ${String(payload.error ?? "失败")}`);
    for (const error of (payload.errors as string[] | undefined) ?? []) console.error(`  - ${error}`);
  }
  return code;
}

/** 与 projectConfigCli.backupBefore 同款（它没导出；清单/脚本的裸文件备份都走这里，布局一致）。 */
function backupFile(file: string, kind: string): string | undefined {
  if (!existsSync(file)) return undefined;
  const dir = path.join(path.dirname(file), ".backup", kind);
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = path.join(dir, `${stamp}-${path.basename(file)}`);
  copyFileSync(file, target);
  return target;
}

function audit(projectDir: string, argv: string[], action: string, summary: string, entityId: string): void {
  appendAdminAudit(projectDir, {
    ts: new Date().toISOString(),
    action,
    actor: flag(argv, "actor") || process.env.MODU_ACTOR || "cli",
    project: path.basename(projectDir),
    summary,
    entity: "extension",
    entityId,
    result: "ok",
  });
}

/** commands.json 里对插件名的引用（{plugin: "..."} 逐对象递归收；命令 id 取最近的顶层 id）。 */
function commandPluginReferences(projectDir: string): Array<{ command: string; plugin: string }> {
  const file = path.join(projectDir, ".modu", "commands.json");
  if (!existsSync(file)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return []; // 坏 commands.json 由 check 报，这里不重复判定
  }
  const refs: Array<{ command: string; plugin: string }> = [];
  const walk = (node: unknown, commandId: string): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, commandId);
      return;
    }
    if (node && typeof node === "object") {
      const record = node as Record<string, unknown>;
      const id = typeof record.id === "string" ? record.id : commandId;
      if (typeof record.plugin === "string") refs.push({ command: id, plugin: record.plugin });
      for (const value of Object.values(record)) walk(value, id);
    }
  };
  if (Array.isArray(parsed)) for (const item of parsed) walk(item, "?");
  else if (parsed && typeof parsed === "object") walk(parsed, "?");
  return refs;
}

interface ManifestLookup {
  manifest: ExtensionManifest;
  all: ExtensionManifest[];
  mode: "manifest" | "legacy";
}

function findManifest(projectDir: string, id: string): ManifestLookup | undefined {
  const listing = listProjectExtensionManifests(projectDir);
  const manifest = listing.manifests.find((item) => item.id === id);
  return manifest ? { manifest, all: listing.manifests, mode: listing.mode } : undefined;
}

/** 翻转后态的依赖判定（enable/disable 共用；返回带 [PLUGIN_DEP_*] 前缀的问题）。 */
function depProblems(modified: ExtensionManifest[]): string[] {
  const result = resolveExtensionOrder(
    modified.map((item) => ({ id: item.id, file: item.file, enabled: item.enabled, dependencies: item.dependencies ?? [] })) as ExtensionDepNode[],
  );
  return result.problems.map((problem) => `[${problem.code}] ${problem.message}`);
}

function runEnableDisable(argv: string[], next: boolean): Promise<number> {
  return (async () => {
    const json = argv.includes("--json");
    const dry = argv.includes("--dry");
    const id = argv.find((item, index) => !item.startsWith("--") && argv[index - 1] !== "--project" && argv[index - 1] !== "--actor");
    if (!id) return emit(json, { ok: false, error: `用法：modu extension ${next ? "enable" : "disable"} <清单id> --project <目录> [--dry] [--json]` }, 2);
    const dir = projectDir(argv);
    const found = findManifest(dir, id);
    if (!found) return emit(json, { ok: false, error: `清单 "${id}" 不存在（modu extension list 先看有哪些）` }, 1);
    const { manifest, all } = found;
    if (manifest.enabled === next) {
      return emit(json, { ok: true, summary: `清单 ${id} 已经是${next ? "启用" : "关闭"}状态，未写盘`, id, enabled: manifest.enabled }, 0);
    }

    const problems: string[] = [];
    if (next && manifest.plugins.length === 0) {
      problems.push(`[PLUGIN_MANIFEST_INVALID] ${manifest.file}：enabled:true 但 plugins 为空（要么列出插件，要么 enabled:false）`);
    }
    const modified = all.map((item) => (item.id === id ? { ...item, enabled: next } : item));
    problems.push(...depProblems(modified));
    if (!next) {
      const referenced = commandPluginReferences(dir).filter((ref) => manifest.plugins.includes(ref.plugin));
      for (const ref of referenced) {
        problems.push(`命令 ${ref.command} 引用插件 ${ref.plugin}——先改命令或保持启用（disable 后 check/serve 都会拒）`);
      }
    }
    if (next && manifest.trust === "signed") {
      // 签名预检与 check 期同一把尺（verifyExtensionSignature）；无钥可验也拒
      const sidecar = path.join(dir, `${manifest.file}.sig`);
      if (!existsSync(sidecar)) problems.push(`[PLUGIN_TRUST_UNSIGNED] 清单 ${id} 声明 trust:"signed" 但缺签名文件 ${manifest.file}.sig（modu extension sign 先签）`);
      else {
        const keys = readExtensionTrustKeys(dir);
        if (keys.length === 0) problems.push(`[PLUGIN_TRUST_UNVERIFIED] 清单 ${id} 是 signed 档，但 project.json 未配置 trustKeys——无钥可验，fail-closed`);
        else {
          const verdict = verifyExtensionSignature(dir, { manifestRel: manifest.file, scriptRels: manifest.plugins.map((name) => `.modu/scripts/${name}.js`) }, readFileSync(sidecar, "utf8"), keys);
          if (!verdict.ok) problems.push(`[PLUGIN_TRUST_INVALID] 清单 ${id} 签名验证失败：${verdict.reason ?? "未知原因"}`);
        }
      }
    }
    if (problems.length > 0) return emit(json, { ok: false, error: `翻转后态校验不过（未写盘）`, errors: problems }, 1);

    const file = path.join(dir, ...manifest.file.split("/"));
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    raw.enabled = next;
    if (dry) return emit(json, { ok: true, dry: true, id, enabled: next, where: manifest.file }, 0);
    const backup = writeAtomic(file, raw, "extension");
    audit(dir, argv, next ? "extension.enable" : "extension.disable", `${next ? "启用" : "关闭"}清单 ${id}（${manifest.file}）`, id);
    return emit(json, { ok: true, summary: `清单 ${id} 已${next ? "启用" : "关闭"}（重启 serve 生效）`, id, enabled: next, where: manifest.file, ...(backup ? { backup } : {}) }, 0);
  })();
}

function runInstall(argv: string[]): Promise<number> {
  return (async () => {
    const json = argv.includes("--json");
    const dry = argv.includes("--dry");
    const replace = argv.includes("--replace");
    const stagingArg = argv.find((item, index) => !item.startsWith("--") && argv[index - 1] !== "--project" && argv[index - 1] !== "--actor");
    if (!stagingArg) return emit(json, { ok: false, error: "用法：modu extension install <staging目录> --project <目录> [--scope business] [--replace] [--dry] [--json]" }, 2);
    const dir = projectDir(argv);
    const staging = path.resolve(process.cwd(), stagingArg);
    const stagedManifestFile = path.join(staging, "manifest.json");
    if (!existsSync(stagedManifestFile) || !statSync(stagedManifestFile).isFile()) {
      return emit(json, { ok: false, error: `staging 目录缺 manifest.json：${staging}（布局：<staging>/manifest.json + scripts/*.js）` }, 1);
    }
    const scope = flag(argv, "scope") || "business";
    if (!SCOPE_RE.test(scope)) return emit(json, { ok: false, error: `--scope 非法：${scope}（小写字母开头的 [a-z0-9_-]）` }, 2);
    let staged: unknown;
    try {
      staged = JSON.parse(readFileSync(stagedManifestFile, "utf8"));
    } catch (error) {
      return emit(json, { ok: false, error: `staging manifest.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}` }, 1);
    }
    if (staged === null || typeof staged !== "object" || Array.isArray(staged)) {
      return emit(json, { ok: false, error: "staging manifest.json 必须是对象" }, 1);
    }

    // 结构校验与目录扫描同一把尺（pluginFiles.validateExtensionManifestObject）
    const rel = `.modu/extensions/${scope}/staged.json`;
    const outcome = validateExtensionManifestObject(staged as Record<string, unknown>, rel, scope, new Map(), new Map(), new Map());
    if (outcome.problems.length > 0 || !outcome.manifest) {
      return emit(json, { ok: false, error: "staging 清单未通过结构校验（未写盘）", errors: outcome.problems }, 1);
    }
    const manifest = outcome.manifest;

    // 跨清单冲突：id 与插件名（插件名冲突连 --replace 也不放——那是别的清单的资产）
    const existing = listProjectExtensionManifests(dir);
    const idOwner = existing.manifests.find((item) => item.id === manifest.id);
    if (idOwner && !replace) {
      return emit(json, { ok: false, error: `清单 id "${manifest.id}" 已存在（${idOwner.file}）；升级用 --replace（旧文件自动备份）` }, 1);
    }
    const nameConflicts = existing.manifests
      // --replace 升级时，被升级清单自己已声明的插件名不算冲突（那是我们要重定义的集合）
      .filter((item) => !(replace && item.id === manifest.id))
      .flatMap((item) => item.plugins.map((name) => ({ name, owner: item.id })))
      .filter((entry) => manifest.plugins.includes(entry.name));
    if (nameConflicts.length > 0) {
      return emit(json, { ok: false, error: "插件名冲突（一个插件只允许一个清单）", errors: nameConflicts.map((entry) => `插件 "${entry.name}" 已被清单 ${entry.owner} 声明`) }, 1);
    }

    // staging 脚本齐备且都是 server 面（与 analyzeProjectPlugins 的判定同口径，提前到写盘前）
    for (const name of manifest.plugins) {
      if (!PLUGIN_NAME_RE.test(name)) return emit(json, { ok: false, error: `插件名不合法：${name}` }, 1);
      const stagedScript = path.join(staging, "scripts", `${name}.js`);
      if (!existsSync(stagedScript)) {
        return emit(json, { ok: false, error: `staging 缺脚本 scripts/${name}.js（清单 plugins 声明的都要带）` }, 1);
      }
      const source = readFileSync(stagedScript, "utf8");
      if (!/export\s+const\s+surface\s*=\s*["']server["']/.test(source)) {
        return emit(json, { ok: false, error: `脚本 scripts/${name}.js 没声明 surface:"server"（清单管不到 UI 组件）` }, 1);
      }
    }

    // 落盘计划：脚本逐个（同名覆盖需 --replace），清单 writeAtomic
    const manifestTarget = path.join(dir, ".modu", "extensions", scope, `${manifest.id.replace(/\./g, "-")}.json`);
    const scriptTargets = manifest.plugins.map((name) => ({
      name,
      staged: path.join(staging, "scripts", `${name}.js`),
      target: path.join(dir, ".modu", "scripts", `${name}.js`),
    }));
    for (const script of scriptTargets) {
      if (existsSync(script.target) && !replace) {
        return emit(json, { ok: false, error: `脚本已存在：.modu/scripts/${script.name}.js（覆盖用 --replace，旧文件自动备份）` }, 1);
      }
    }
    if (dry) {
      return emit(json, { ok: true, dry: true, id: manifest.id, where: path.relative(dir, manifestTarget).split(path.sep).join("/"), scripts: scriptTargets.map((script) => `.modu/scripts/${script.name}.js`) }, 0);
    }

    // 前态快照（写盘前采）：后态复核只对**本轮新增**的问题回滚（项目原有问题不背锅）
    const pre = analyzeProjectPlugins(dir);
    const preMessages = new Set(pre.problems.map((problem) => problem.message));
    const written: WrittenFile[] = [];
    try {
      for (const script of scriptTargets) {
        const backup = backupFile(script.target, "extension");
        mkdirSync(path.dirname(script.target), { recursive: true });
        copyFileSync(script.staged, script.target);
        written.push({ path: script.target, ...(backup ? { backup } : {}) });
      }
      const manifestBackup = backupFile(manifestTarget, "extension");
      mkdirSync(path.dirname(manifestTarget), { recursive: true });
      copyFileSync(stagedManifestFile, manifestTarget);
      written.push({ path: manifestTarget, ...(manifestBackup ? { backup: manifestBackup } : {}) });

      // 后态复核走单一判定源；只对**本轮新增**的问题回滚（项目原有问题不背锅）。
      // 例外：signed 清单的「缺 .sig / 无钥可验」放行——由随后的 `modu extension sign` 修复，
      // 安装器不代签；但 PLUGIN_TRUST_INVALID（有 sig 验不过）仍回滚：装进来一个验不过的签名包是坏交付。
      const post = analyzeProjectPlugins(dir);
      const newProblems = post.problems.filter(
        (problem) =>
          !preMessages.has(problem.message) &&
          problem.code !== "PLUGIN_TRUST_UNSIGNED" &&
          problem.code !== "PLUGIN_TRUST_UNVERIFIED",
      );
      if (newProblems.length > 0) {
        for (const item of [...written].reverse()) {
          if (item.backup) copyFileSync(item.backup, item.path);
          else rmSync(item.path, { force: true });
        }
        return emit(json, { ok: false, error: "安装后 check 判定不过，已回滚本轮全部写入", errors: newProblems.map((problem) => `[${problem.code}] ${problem.message}`) }, 1);
      }
    } catch (error) {
      for (const item of [...written].reverse()) {
        if (item.backup) copyFileSync(item.backup, item.path);
        else rmSync(item.path, { force: true });
      }
      return emit(json, { ok: false, error: `安装失败已回滚：${error instanceof Error ? error.message : String(error)}` }, 1);
    }

    audit(dir, argv, replace ? "extension.upgrade" : "extension.install", `安装清单 ${manifest.id}（plugins: ${manifest.plugins.join(", ") || "无"}；scope: ${scope}${replace ? "；--replace" : ""}）`, manifest.id);
    return emit(json, {
      ok: true,
      summary: `清单 ${manifest.id} 已${replace ? "升级" : "安装"}（重启 serve 生效）`,
      id: manifest.id,
      where: path.relative(dir, manifestTarget).split(path.sep).join("/"),
      scripts: scriptTargets.map((script) => `.modu/scripts/${script.name}.js`),
    }, 0);
  })();
}

function runUninstall(argv: string[]): Promise<number> {
  return (async () => {
    const json = argv.includes("--json");
    const dry = argv.includes("--dry");
    const keepScripts = argv.includes("--keep-scripts");
    const id = argv.find((item, index) => !item.startsWith("--") && argv[index - 1] !== "--project" && argv[index - 1] !== "--actor");
    if (!id) return emit(json, { ok: false, error: "用法：modu extension uninstall <清单id> --project <目录> [--keep-scripts] [--dry] [--json]" }, 2);
    const dir = projectDir(argv);
    const found = findManifest(dir, id);
    if (!found) return emit(json, { ok: false, error: `清单 "${id}" 不存在` }, 1);
    const { manifest, all } = found;

    const problems: string[] = [];
    const referenced = commandPluginReferences(dir).filter((ref) => manifest.plugins.includes(ref.plugin));
    for (const ref of referenced) {
      problems.push(`命令 ${ref.command} 引用插件 ${ref.plugin}——先改命令再卸载（卸载后 PLUGIN_REF_MISSING 拒启）`);
    }
    for (const other of all) {
      if (other.id !== id && other.enabled && (other.dependencies ?? []).includes(id)) {
        problems.push(`清单 ${other.id} 依赖本清单——先解除依赖再卸载`);
      }
    }
    if (problems.length > 0) return emit(json, { ok: false, error: "卸载前置校验不过（未写盘）", errors: problems }, 1);

    // 独占脚本 = 本清单声明、且没有任何其它清单声明的脚本
    const others = all.filter((item) => item.id !== id);
    const exclusive = manifest.plugins.filter((name) => !others.some((item) => item.plugins.includes(name)));
    if (dry) {
      return emit(json, { ok: true, dry: true, id, where: manifest.file, scripts: keepScripts ? [] : exclusive.map((name) => `.modu/scripts/${name}.js`) }, 0);
    }

    const manifestPath = path.join(dir, ...manifest.file.split("/"));
    const backup = backupFile(manifestPath, "extension");
    rmSync(manifestPath, { force: true });
    const sidecar = `${manifestPath}.sig`;
    backupFile(sidecar, "extension");
    rmSync(sidecar, { force: true });
    const removedScripts: string[] = [];
    if (!keepScripts) {
      for (const name of exclusive) {
        const target = path.join(dir, ".modu", "scripts", `${name}.js`);
        if (!existsSync(target)) continue;
        backupFile(target, "extension");
        rmSync(target, { force: true });
        removedScripts.push(`.modu/scripts/${name}.js`);
      }
    }
    audit(dir, argv, "extension.uninstall", `卸载清单 ${id}（${manifest.file}${removedScripts.length > 0 ? `；脚本 ${removedScripts.join(", ")}` : ""}${keepScripts ? "；脚本保留" : ""}）`, id);
    return emit(json, { ok: true, summary: `清单 ${id} 已卸载（重启 serve 生效）`, id, where: manifest.file, scripts: removedScripts, ...(backup ? { backup } : {}) }, 0);
  })();
}

function runSign(argv: string[]): Promise<number> {
  return (async () => {
    const json = argv.includes("--json");
    const id = argv.find((item, index) => !item.startsWith("--") && argv[index - 1] !== "--project" && argv[index - 1] !== "--actor");
    const keyFile = flag(argv, "key");
    if (!id || !keyFile) return emit(json, { ok: false, error: "用法：modu extension sign <清单id> --key <私钥pem文件> --project <目录> [--json]" }, 2);
    const dir = projectDir(argv);
    const found = findManifest(dir, id);
    if (!found) return emit(json, { ok: false, error: `清单 "${id}" 不存在` }, 1);
    let privateKeyPem: string;
    try {
      privateKeyPem = readFileSync(path.resolve(process.cwd(), keyFile), "utf8");
    } catch (error) {
      return emit(json, { ok: false, error: `读取私钥失败：${error instanceof Error ? error.message : String(error)}` }, 1);
    }
    const target = { manifestRel: found.manifest.file, scriptRels: found.manifest.plugins.map((name) => `.modu/scripts/${name}.js`) };
    let envelope;
    try {
      envelope = buildExtensionEnvelope(dir, target);
    } catch (error) {
      return emit(json, { ok: false, error: error instanceof Error ? error.message : String(error) }, 1);
    }
    const signed = signExtensionEnvelope(envelope, privateKeyPem);
    const sidecar = path.join(dir, `${found.manifest.file}.sig`);
    const backup = writeAtomic(sidecar, signed, "extension");
    audit(dir, argv, "extension.sign", `签发 ${found.manifest.file}.sig（${signed.files.length} 个文件，createdAt ${signed.createdAt}）`, id);
    return emit(json, { ok: true, summary: `${found.manifest.file}.sig 已签发（${signed.files.length} 个文件；改清单/脚本后要重签）`, id, where: `${found.manifest.file}.sig`, files: signed.files.map((file) => file.path), ...(backup ? { backup } : {}) }, 0);
  })();
}

function runVerify(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const id = argv.find((item, index) => !item.startsWith("--") && argv[index - 1] !== "--project" && argv[index - 1] !== "--actor");
  if (!id) return Promise.resolve(emit(json, { ok: false, error: "用法：modu extension verify <清单id> --project <目录> [--public-key <base64> | --public-key-file <pem>]" }, 2));
  const dir = projectDir(argv);
  const found = findManifest(dir, id);
  if (!found) return Promise.resolve(emit(json, { ok: false, error: `清单 "${id}" 不存在` }, 1));
  const sidecar = path.join(dir, `${found.manifest.file}.sig`);
  if (!existsSync(sidecar)) return Promise.resolve(emit(json, { ok: false, error: `缺签名文件 ${found.manifest.file}.sig（modu extension sign 先签）` }, 1));

  const keys: string[] = [];
  const publicKey = flag(argv, "public-key");
  const publicKeyFile = flag(argv, "public-key-file");
  if (publicKey) keys.push(publicKey);
  if (publicKeyFile) {
    try {
      keys.push(rawPublicKeyBase64(readFileSync(path.resolve(process.cwd(), publicKeyFile), "utf8")));
    } catch (error) {
      return Promise.resolve(emit(json, { ok: false, error: `读取公钥文件失败：${error instanceof Error ? error.message : String(error)}` }, 1));
    }
  }
  if (keys.length === 0) keys.push(...readExtensionTrustKeys(dir));
  if (keys.length === 0) {
    return Promise.resolve(emit(json, { ok: false, error: "没有可用公钥：--public-key / --public-key-file / project.json trustKeys 三者其一" }, 1));
  }
  const verdict = verifyExtensionSignature(dir, { manifestRel: found.manifest.file, scriptRels: found.manifest.plugins.map((name) => `.modu/scripts/${name}.js`) }, readFileSync(sidecar, "utf8"), keys);
  return Promise.resolve(emit(json, verdict.ok ? { ok: true, summary: `${found.manifest.file}.sig 验签通过（trustKeys[${verdict.keyIndex}]）`, ...(verdict.createdAt ? { createdAt: verdict.createdAt } : {}) } : { ok: false, error: `验签失败：${verdict.reason ?? "未知原因"}` }, verdict.ok ? 0 : 1));
}

function runList(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const dir = projectDir(argv);
  const listing = listProjectExtensionManifests(dir);
  const rows = listing.manifests.map((item) => ({
    id: item.id,
    scope: item.scope,
    file: item.file,
    enabled: item.enabled,
    api: item.api,
    hostApi: item.hostApi,
    trust: item.trust,
    capabilities: item.capabilities,
    dependencies: item.dependencies,
    plugins: item.plugins,
  }));
  if (json) {
    console.log(JSON.stringify({ ok: true, mode: listing.mode, manifests: rows, problems: listing.problems }, null, 2));
    return Promise.resolve(0);
  }
  console.log(`mode: ${listing.mode}（${rows.length} 条清单）`);
  for (const row of rows) {
    console.log(`  ${row.enabled ? "✓" : "✗"} ${row.id}  [${row.scope}] plugins=${row.plugins.join(",") || "∅"} trust=${row.trust ?? "—"} deps=${(row.dependencies ?? []).join(",") || "∅"}`);
  }
  for (const problem of listing.problems) console.log(`  ! ${problem}`);
  return Promise.resolve(0);
}

/** `modu extension <子命令>` 入口；返回值即退出码（0 成功 / 1 失败 / 2 用法错误）。 */
export async function runExtension(argv: string[]): Promise<number> {
  // S10：基础版不含插件机制——扩展生命周期动词整体需要授权（与装载判定同一 claim）
  {
    const entitlements = resolveEntitlements();
    if (!entitlements.claims.has("extension.scripts")) {
      const json = argv.includes("--json");
      const message = `需要授权 extension.scripts：modu extension 是插件管理面（当前档位 ${entitlements.tier}；基础版不含插件机制，Pro 授权后设置 MODU_ENTITLEMENT_TIER=pro）`;
      if (json) console.log(JSON.stringify({ ok: false, error: { code: "ENTITLEMENT_REQUIRED", message } }, null, 2));
      else console.error(`✗ ${message}`);
      return 3;
    }
  }
  const sub = argv[0];
  if (sub === "list") return runList(argv.slice(1));
  if (sub === "enable") return runEnableDisable(argv.slice(1), true);
  if (sub === "disable") return runEnableDisable(argv.slice(1), false);
  if (sub === "install") return runInstall(argv.slice(1));
  if (sub === "uninstall") return runUninstall(argv.slice(1));
  if (sub === "sign") return runSign(argv.slice(1));
  if (sub === "verify") return runVerify(argv.slice(1));
  console.error(
    "用法：modu extension <list | enable <id> | disable <id> | install <staging目录> [--scope business] [--replace] | uninstall <id> [--keep-scripts] | sign <id> --key <私钥pem> | verify <id> [--public-key <b64>]> --project <目录> [--json]",
  );
  return 2;
}
