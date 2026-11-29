#!/usr/bin/env node
/**
 * 扩展清单生命周期 + 信任签名契约门禁（S3b/S3c）：`node scripts/verify-extension-cli.mjs`
 *
 * 零外网（临时沙箱 + 仓库内 CLI）。断言：
 *  1. list：空项目零清单；安装后可见（enabled/api/plugins/trust）
 *  2. install：结构校验拒（未知键 / 缺 surface:"server"）；id 冲突拒；插件名冲突拒；
 *     正常安装过（文件落位）；--replace 升级；依赖缺失拒并回滚（PLUGIN_DEP_MISSING）；
 *     后态 check 判定不过 → 回滚（文件消失）
 *  3. enable/disable：正常开关往返；被命令引用的清单 disable → 拒并点名命令
 *  4. uninstall：被依赖 → 拒；正常卸载 → 清单 + 独占脚本 + .sig 消失
 *  5. sign/verify：Ed25519 签发 → verify（trustKeys 路径）过；篡改脚本 → 拒；
 *     check 期：signed 无 trustKeys → PLUGIN_TRUST_UNVERIFIED；配钥 → check 绿；
 *     缺 .sig → PLUGIN_TRUST_UNSIGNED；篡改 → PLUGIN_TRUST_INVALID
 */
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "modu-server", "src", "cli.ts");
const sandbox = mkdtempSync(path.join(os.tmpdir(), "modu-extcli-"));
const project = path.join(sandbox, "extproj");
const modu = path.join(project, ".modu");
mkdirSync(path.join(modu, "scripts"), { recursive: true });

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

/** 跑 CLI（绕过 dispatcher 直指 cli.ts；返回 {code, out}，out 含 stdout+stderr） */
function run(args) {
  try {
    const out = execFileSync(process.execPath, ["--no-warnings", cli, ...args, "--project", project], { encoding: "utf8", timeout: 120_000, env: { ...process.env, MODU_ENTITLEMENT_TIER: "pro" } });
    return { code: 0, out };
  } catch (error) {
    const info = error;
    return { code: info.status ?? 1, out: `${info.stdout ?? ""}${info.stderr ?? ""}` };
  }
}
function runCheck() {
  return run(["check"]);
}
function write(rel, value) {
  const target = path.join(modu, rel);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
}
function remove(rel) {
  rmSync(path.join(modu, rel), { force: true });
}

write("project.json", { version: 1, id: "extproj", title: "扩展生命周期自检" });

// ── 1. list：空项目 ──────────────────────────────────────────────────────────
{
  const empty = run(["extension", "list", "--json"]);
  const parsed = JSON.parse(empty.out);
  check("空项目 list：mode=legacy（无清单目录）、零清单", empty.code === 0 && parsed.mode === "legacy" && parsed.manifests.length === 0, parsed);
}

// ── 2. install ───────────────────────────────────────────────────────────────
const staging = path.join(sandbox, "staging");
function makeStaging(manifest, scripts) {
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(path.join(staging, "scripts"), { recursive: true });
  writeFileSync(path.join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const [name, source] of Object.entries(scripts ?? {})) {
    writeFileSync(path.join(staging, "scripts", `${name}.js`), source);
  }
}
const PROBE_SCRIPT = 'export const surface = "server";\nexport default async () => ({ patch: { derived: { ok: true } } });\n';
const HELPER_SCRIPT = 'export const surface = "server";\nexport default async () => ({});\n';
const DB_SCRIPT = 'export const surface = "server";\nexport const pluginApi = 1;\nexport default async (ctx) => {\n  await ctx.db.ready;\n  return {};\n};\n';

{
  makeStaging({ version: 1, id: "biz.probe", enabled: true, plugins: ["probe"], mystery: 1 }, { probe: PROBE_SCRIPT });
  const bad = run(["extension", "install", staging]);
  check("install：未知键 → 拒且未写盘", bad.code === 1 && bad.out.includes("未知键") && !existsSync(path.join(modu, "extensions", "business", "biz-probe.json")), bad.out.slice(-300));

  makeStaging({ version: 1, id: "biz.probe", enabled: true, plugins: ["probe"] }, { probe: 'export default async () => ({});\n' });
  const uiScript = run(["extension", "install", staging]);
  check("install：脚本缺 surface:server → 拒", uiScript.code === 1 && uiScript.out.includes('surface:"server"'), uiScript.out.slice(-300));

  makeStaging({ version: 1, id: "biz.probe", enabled: true, plugins: ["probe"] }, { probe: PROBE_SCRIPT });
  const ok = run(["extension", "install", staging]);
  check("install：正常安装过 → 清单与脚本落位", ok.code === 0 && existsSync(path.join(modu, "extensions", "business", "biz-probe.json")) && existsSync(path.join(modu, "scripts", "probe.js")), ok.out.slice(-300));
  const listing = JSON.parse(run(["extension", "list", "--json"]).out);
  const row = listing.manifests.find((item) => item.id === "biz.probe");
  check("list：新清单可见且归一化", row?.enabled === true && row?.api === 1 && row?.plugins.join() === "probe" && row?.file === ".modu/extensions/business/biz-probe.json", row);

  const dup = run(["extension", "install", staging]);
  check("install：id 冲突拒（升级用 --replace）", dup.code === 1 && dup.out.includes("--replace"), dup.out.slice(-300));

  // --replace 升级：换 plugins 集合，旧清单有备份
  makeStaging({ version: 1, id: "biz.probe", enabled: true, plugins: ["probe", "helper"] }, { probe: PROBE_SCRIPT, helper: HELPER_SCRIPT });
  const upgrade = run(["extension", "install", staging, "--replace"]);
  const listing2 = JSON.parse(run(["extension", "list", "--json"]).out);
  const row2 = listing2.manifests.find((item) => item.id === "biz.probe");
  const backupDir = path.join(modu, "extensions", "business", ".backup", "extension");
  check("install --replace：升级生效 + 旧清单有备份", upgrade.code === 0 && row2?.plugins.join() === "probe,helper" && existsSync(backupDir) && existsSync(backupDir) === true, { out: upgrade.out.slice(-200), row: row2 });

  // 插件名冲突：另一 staging 抢 probe 名
  makeStaging({ version: 1, id: "biz.other", enabled: true, plugins: ["probe"] }, { probe: PROBE_SCRIPT });
  const nameConflict = run(["extension", "install", staging]);
  check("install：插件名被其它清单占用 → 拒（--replace 也不放）", nameConflict.code === 1 && nameConflict.out.includes("插件名冲突"), nameConflict.out.slice(-300));

  // 后态 check 判定不过 → 回滚：ctx.db 插件没声明 capabilities
  makeStaging({ version: 1, id: "biz.dbx", enabled: true, plugins: ["dbx"] }, { dbx: DB_SCRIPT });
  const rollback = run(["extension", "install", staging]);
  check(
    "install：后态不过（缺 capabilities）→ 回滚，清单与脚本都消失",
    rollback.code === 1 && rollback.out.includes("PLUGIN_CAPABILITY_UNDECLARED") && !existsSync(path.join(modu, "extensions", "business", "biz-dbx.json")) && !existsSync(path.join(modu, "scripts", "dbx.js")),
    rollback.out.slice(-300),
  );
}

// ── 3. enable / disable ──────────────────────────────────────────────────────
{
  write("commands.json", [
    { id: "ext.run", permission: null, idempotentBy: ["k"], slots: { compute: [{ plugin: "probe" }] }, persist: [] },
  ]);
  const quiet = runCheck();
  check("安装态项目 check 绿（基线）", quiet.code === 0, quiet.out.slice(-300));

  // 依赖缺失：install 期即拒 + 回滚（翻转后态的依赖判定同一把尺）
  makeStaging({ version: 1, id: "biz.needy2", enabled: true, plugins: ["needy2"], dependencies: ["biz.ghost"] }, { needy2: HELPER_SCRIPT });
  const ghost = run(["extension", "install", staging]);
  check("install：依赖缺失 → 拒并回滚（PLUGIN_DEP_MISSING）", ghost.code === 1 && ghost.out.includes("PLUGIN_DEP_MISSING") && !existsSync(path.join(modu, "extensions", "business", "biz-needy2.json")), ghost.out.slice(-300));

  // 无引用清单：开关往返
  makeStaging({ version: 1, id: "biz.free", enabled: true, plugins: ["free"] }, { free: HELPER_SCRIPT });
  const installFree = run(["extension", "install", staging]);
  check("install：无引用清单装上（开关往返用）", installFree.code === 0, installFree.out.slice(-300));
  const off = run(["extension", "disable", "biz.free"]);
  const rowOff = JSON.parse(run(["extension", "list", "--json"]).out).manifests.find((item) => item.id === "biz.free");
  check("disable：正常关闭", off.code === 0 && rowOff?.enabled === false, off.out.slice(-300));
  const on = run(["extension", "enable", "biz.free"]);
  const rowOn = JSON.parse(run(["extension", "list", "--json"]).out).manifests.find((item) => item.id === "biz.free");
  check("enable：重新启用", on.code === 0 && rowOn?.enabled === true, on.out.slice(-300));

  // 被命令引用的清单：disable 拒、点名命令与插件（翻转后态校验的命令引用分支）
  const busy = run(["extension", "disable", "biz.probe"]);
  check("disable：被命令引用 → 拒并点名", busy.code === 1 && busy.out.includes("ext.run") && busy.out.includes("probe"), busy.out.slice(-300));
}

// ── 4. uninstall（先造一条独立清单）────────────────────────────────────────
const extraId = "biz.extra";
{
  makeStaging({ version: 1, id: extraId, enabled: true, plugins: ["extra"] }, { extra: HELPER_SCRIPT });
  const install = run(["extension", "install", staging]);
  check("install：独立清单装上（uninstall 前置）", install.code === 0, install.out.slice(-300));

  makeStaging({ version: 1, id: "biz.needy", enabled: true, plugins: ["needy"], dependencies: [extraId] }, { needy: HELPER_SCRIPT });
  const needy = run(["extension", "install", staging]);
  check("install：带依赖清单装上", needy.code === 0, needy.out.slice(-300));

  const blocked = run(["extension", "uninstall", extraId]);
  check("uninstall：被依赖 → 拒并点名依赖方", blocked.code === 1 && blocked.out.includes("biz.needy"), blocked.out.slice(-300));

  const dropNeedy = run(["extension", "uninstall", "biz.needy"]);
  check("uninstall：无引用清单正常卸载", dropNeedy.code === 0 && !existsSync(path.join(modu, "extensions", "business", "biz-needy.json")) && !existsSync(path.join(modu, "scripts", "needy.js")), dropNeedy.out.slice(-300));

  const drop = run(["extension", "uninstall", extraId]);
  check("uninstall：清单与独占脚本一并消失", drop.code === 0 && !existsSync(path.join(modu, "extensions", "business", "biz-extra.json")) && !existsSync(path.join(modu, "scripts", "extra.js")), drop.out.slice(-300));
}

// ── 5. sign / verify + check 期信任档 ────────────────────────────────────────
{
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const keyFile = path.join(sandbox, "issuer.pem");
  writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }));
  const rawB64 = publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64");

  makeStaging({ version: 1, id: "biz.signed", enabled: true, plugins: ["signed"], trust: "signed", capabilities: ["db"] }, { signed: DB_SCRIPT });
  const install = run(["extension", "install", staging]);
  check("install：signed 清单可先装（check 期才验签）", install.code === 0, install.out.slice(-300));

  const unsigned = runCheck();
  check("check：signed 缺 .sig → PLUGIN_TRUST_UNSIGNED", unsigned.code === 1 && unsigned.out.includes("[PLUGIN_TRUST_UNSIGNED]"), unsigned.out.slice(-300));

  const signed = run(["extension", "sign", "biz.signed", "--key", keyFile]);
  check("sign：生成 .sig（清单 + 脚本文件集）", signed.code === 0 && existsSync(path.join(modu, "extensions", "business", "biz-signed.json.sig")), signed.out.slice(-300));

  const noKeys = runCheck();
  check("check：有 .sig 无 trustKeys → PLUGIN_TRUST_UNVERIFIED", noKeys.code === 1 && noKeys.out.includes("[PLUGIN_TRUST_UNVERIFIED]"), noKeys.out.slice(-300));

  write("project.json", { version: 1, id: "extproj", title: "扩展生命周期自检", trustKeys: [rawB64] });
  const green = runCheck();
  check("check：配钥验签通过 → check 绿", green.code === 0, green.out.slice(-300));

  const cliVerify = run(["extension", "verify", "biz.signed"]);
  check("verify CLI：trustKeys 路径验签过", cliVerify.code === 0 && cliVerify.out.includes("trustKeys[0]"), cliVerify.out.slice(-300));

  const badKey = run(["extension", "verify", "biz.signed", "--public-key", "A".repeat(43) + "A"]);
  check("verify CLI：换钥 → 拒且点名原因", badKey.code === 1 && badKey.out.includes("对不上"), badKey.out.slice(-300));

  write("scripts/signed.js", `${DB_SCRIPT}\n// tampered\n`);
  const tampered = runCheck();
  check("check：篡改脚本 → PLUGIN_TRUST_INVALID", tampered.code === 1 && tampered.out.includes("[PLUGIN_TRUST_INVALID]"), tampered.out.slice(-300));
  write("scripts/signed.js", DB_SCRIPT);

  const resigned = run(["extension", "sign", "biz.signed", "--key", keyFile]);
  const resignedCheck = runCheck();
  check("重签后 check 恢复绿（fail-closed 但可修复）", resigned.code === 0 && resignedCheck.code === 0, resignedCheck.out.slice(-300));

  remove("extensions/business/biz-signed.json.sig");
  const removed = runCheck();
  check("删 .sig → 回到 PLUGIN_TRUST_UNSIGNED", removed.code === 1 && removed.out.includes("[PLUGIN_TRUST_UNSIGNED]"), removed.out.slice(-300));
}

rmSync(sandbox, { recursive: true, force: true });
console.log(`\n${failed === 0 ? "✓" : "✗"} 扩展生命周期/签名契约：${passed} 通过 / ${failed} 失败${failed ? `：${failures.join("；")}` : ""}`);
process.exit(failed === 0 ? 0 : 1);
