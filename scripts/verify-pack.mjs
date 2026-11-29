#!/usr/bin/env node
/**
 * base pack gate: format validation + signature verification only.
 * Install/upgrade/rollback lifecycle now belongs to MESA Pro (`mesa-pack`).
 */
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalJson, collectPackFiles, verifyPackDirSignature } from "../packages/core/src/pack/signature.ts";

const root = path.resolve(import.meta.dirname, "..");
let passed = 0;
let failed = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; failures.push(name); console.log(`  ✗ ${name}${detail === undefined ? "" : ` -> ${String(detail).slice(0, 300)}`}`); }
}
function run(args) {
  return execFileSync(process.execPath, [path.join(root, "scripts", "modu-pack.mjs"), ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
function runFail(args) {
  try {
    execFileSync(process.execPath, [path.join(root, "scripts", "modu-pack.mjs"), ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return "";
  } catch (error) {
    return `${error.stdout ?? ""}\n${error.stderr ?? ""}`;
  }
}

const tmp = mkdtempSync(path.join(os.tmpdir(), "modu-pack-format-"));
try {
  const packDir = path.join(tmp, "demo.core");
  mkdirSync(packDir, { recursive: true });
  writeFileSync(path.join(packDir, "menus.json"), "[]\n");
  writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({ version: 1, id: "demo.pack", title: "Demo", packVersion: "1.0.0", contributions: { menus: "menus.json" } }, null, 2));

  const valid = JSON.parse(run(["validate", packDir, "--json"]));
  check("validate：合法包", valid.ok === true && valid.id === "demo.pack" && valid.files.length === 1, valid);

  writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({ version: 1, id: "Bad ID", title: "Demo", packVersion: "1.0.0", contributions: { menus: "menus.json" } }));
  check("validate：非法 id 被拒", runFail(["validate", packDir, "--json"]).includes("PACK") || runFail(["validate", packDir, "--json"]).includes("非法"));

  writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({ version: 1, id: "demo.pack", title: "Demo", packVersion: "1.0.0", contributions: { scripts: "probe.js" } }));
  writeFileSync(path.join(packDir, "probe.js"), "export const surface = 'x';\n");
  check("validate：插件贡献被拒", runFail(["validate", packDir, "--json"]).includes("PACK_PLUGIN_UNSUPPORTED"));

  // installer verbs are Pro-only now
  writeFileSync(path.join(packDir, "pack.json"), JSON.stringify({ version: 1, id: "demo.pack", title: "Demo", packVersion: "1.0.0", contributions: { menus: "menus.json" } }));
  check("apply：base 明确拒绝并指向 Pro", runFail(["apply", packDir, "--project", path.join(tmp, "app")]).includes("MESA Pro"));

  // signature verify (base free)
  const signed = path.join(tmp, "signed.core");
  mkdirSync(signed, { recursive: true });
  writeFileSync(path.join(signed, "menus.json"), "[]\n");
  writeFileSync(path.join(signed, "pack.json"), JSON.stringify({ version: 1, id: "signed.pack", title: "Signed", packVersion: "1.0.0", contributions: { menus: "menus.json" } }, null, 2));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicRaw = publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64");
  const files = collectPackFiles(signed);
  const payload = { version: 1, alg: "ed25519", createdAt: "2026-11-28T00:00:00.000Z", files };
  const signature = cryptoSign(null, Buffer.from(canonicalJson(payload), "utf8"), privateKey).toString("base64");
  writeFileSync(path.join(signed, "pack.sig"), JSON.stringify({ ...payload, signature }, null, 2));
  check("verify：有效签名覆盖全部文件", verifyPackDirSignature(signed, publicRaw).ok === true);
  check("verify CLI：有效签名", JSON.parse(run(["verify", signed, "--public-key", publicRaw, "--json"])).ok === true);
  writeFileSync(path.join(signed, "menus.json"), "[{\"tampered\":true}]\n");
  check("verify：内容篡改被拒", verifyPackDirSignature(signed, publicRaw).ok === false);
  check("verify CLI：篡改非零", runFail(["verify", signed, "--public-key", publicRaw, "--json"]).includes("哈希不符"));
  rmSync(path.join(signed, "pack.sig"));
  check("verify：缺签名被拒", verifyPackDirSignature(signed, publicRaw).ok === false);

  // ── S7：recipe pack（配方 = 内核 pin + 插件集 pin + IR 模板/种子 + 门禁 + 签名；组合而非继承）──
  const recipeDir = path.join(tmp, "recipe.water");
  mkdirSync(path.join(recipeDir, "specs"), { recursive: true });
  mkdirSync(path.join(recipeDir, "seeds"), { recursive: true });
  writeFileSync(path.join(recipeDir, "specs", "water.json"), JSON.stringify({ version: 2, id: "water", root: "root", elements: {} }));
  writeFileSync(path.join(recipeDir, "seeds", "water.csv"), "tag\na\n");
  const recipeManifest = (recipe) =>
    writeFileSync(
      path.join(recipeDir, "pack.json"),
      JSON.stringify({ version: 1, id: "recipe.water", title: "水质配方", packVersion: "1.0.0", kind: "recipe", minPlatform: "0.9.0", contributions: { specs: ["specs/water.json"], seeds: ["seeds/water.csv"] }, recipe }, null, 2),
    );
  const recipeGood = () => recipeManifest({ plugins: [{ packId: "pack.pglite-ds", packVersion: "1.2.0" }], recipes: ["recipe.water-base"], gates: { check: true, test: true } });

  recipeGood();
  const recipeValid = JSON.parse(run(["validate", recipeDir, "--json"]));
  check("recipe：合法配方（模板+种子+插件 pin+双门禁）", recipeValid.ok === true && recipeValid.kind === "recipe" && recipeValid.files.length === 2 && recipeValid.recipe?.plugins?.[0]?.packId === "pack.pglite-ds", recipeValid);

  recipeManifest({ plugins: [{ packId: "pack.pglite-ds" }], recipes: [], gates: { check: true, test: true } });
  check("recipe：插件未钉 packVersion → 拒", runFail(["validate", recipeDir, "--json"]).includes("packVersion pin"));

  recipeManifest({ plugins: [], recipes: [], gates: { check: true } });
  check("recipe：门禁缺 test → 拒", runFail(["validate", recipeDir, "--json"]).includes("check:true 与 test:true"));

  recipeManifest({ plugins: [], recipes: [], gates: { check: true, test: true, lint: true } });
  check("recipe：未知门禁 → 拒（closed 词表）", runFail(["validate", recipeDir, "--json"]).includes("未知门禁"));

  recipeManifest({ plugins: [], recipes: ["recipe.water"], gates: { check: true, test: true } });
  check("recipe：自依赖 → 拒", runFail(["validate", recipeDir, "--json"]).includes("自依赖"));

  recipeManifest({ plugins: [], recipes: ["recipe.water-base"], gates: { check: true, test: true } });
  const missingGraph = runFail(["recipes", recipeDir, "--json"]);
  check("recipes：依赖缺失 → RECIPE_DEP_MISSING", missingGraph.includes("RECIPE_DEP_MISSING"), missingGraph.slice(-200));

  const baseDir = path.join(tmp, "recipe.water-base");
  mkdirSync(baseDir, { recursive: true });
  const baseManifest = (recipes) =>
    writeFileSync(path.join(baseDir, "pack.json"), JSON.stringify({ version: 1, id: "recipe.water-base", title: "水质基座", packVersion: "1.0.0", kind: "recipe", recipe: { plugins: [], recipes, gates: { check: true, test: true } } }, null, 2));
  baseManifest([]);
  recipeGood();
  const graph = JSON.parse(run(["recipes", recipeDir, baseDir, "--json"]));
  check("recipes：好图拓扑序（被依赖者在前）", graph.ok === true && JSON.stringify(graph.order) === JSON.stringify(["recipe.water-base", "recipe.water"]), graph);

  const notRecipeDir = path.join(tmp, "recipe.not-recipe");
  mkdirSync(notRecipeDir, { recursive: true });
  writeFileSync(path.join(notRecipeDir, "pack.json"), JSON.stringify({ version: 1, id: "recipe.not-recipe", title: "数据包冒充配方", packVersion: "1.0.0", contributions: { menus: "menus.json" } }));
  writeFileSync(path.join(notRecipeDir, "menus.json"), "[]\n");
  recipeManifest({ plugins: [], recipes: ["recipe.not-recipe"], gates: { check: true, test: true } });
  const notRecipe = runFail(["recipes", recipeDir, notRecipeDir, "--json"]);
  check("recipes：引用非 recipe pack → RECIPE_DEP_NOT_RECIPE", notRecipe.includes("RECIPE_DEP_NOT_RECIPE"), notRecipe.slice(-200));

  recipeGood();
  baseManifest(["recipe.water"]);
  const cycle = runFail(["recipes", recipeDir, baseDir, "--json"]);
  check("recipes：成环 → RECIPE_DEP_CYCLE（点名路径）", cycle.includes("RECIPE_DEP_CYCLE") && cycle.includes("recipe.water-base") && cycle.includes("recipe.water"), cycle.slice(-300));

  // 配方签名：pack 签名原样覆盖配方（模板/种子/清单一起进文件集）
  baseManifest([]);
  recipeGood();
  const recipeFiles = collectPackFiles(recipeDir);
  const recipePayload = { version: 1, alg: "ed25519", createdAt: "2026-11-29T00:00:00.000Z", files: recipeFiles };
  const recipeSignature = cryptoSign(null, Buffer.from(canonicalJson(recipePayload), "utf8"), privateKey).toString("base64");
  writeFileSync(path.join(recipeDir, "pack.sig"), JSON.stringify({ ...recipePayload, signature: recipeSignature }, null, 2));
  check("recipe：pack 签名覆盖配方全部文件", verifyPackDirSignature(recipeDir, publicRaw).ok === true);
  check("verify CLI：配方包验签", JSON.parse(run(["verify", recipeDir, "--public-key", publicRaw, "--json"])).ok === true);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\npack v1：${passed} 项通过${failed > 0 ? `、${failed} 项失败` : ""}`);
if (failed > 0) {
  for (const name of failures) console.log(`  - ${name}`);
  process.exit(1);
}
