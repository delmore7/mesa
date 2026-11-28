/**
 * spec/物料迁移与漂移检测（enterprise-hardening.md §4）。
 *
 *   node scripts/spec-migrate.ts <file|dir|--presets> [--apply]
 *
 * 默认 check：列出每份 spec 可应用的迁移与漂移；有漂移/可迁移时退出码 1（CI 门禁）。
 * --apply：应用迁移并写回文件（漂移仍只报告，不自动改——语义等价性不可判定，见文档 §4.1）。
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const coreSrc = path.resolve(import.meta.dirname, "../packages/core/src");
const kernel = await import(`${coreSrc}/mbel/kernel.ts`);
kernel.setWasmBytesLoader(() => readFileSync(`${coreSrc}/mbel/vendor/mbel-0.5.0.wasm`));

const { migrateSpec, detectSpecDrift, listSpecMigrations } = await import(`${coreSrc}/spec/migrate.ts`);
const catalog = await import(`${coreSrc}/spec/catalog.ts`);
await import(`${coreSrc}/spec/contracts/index.ts`);

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const wantsPresets = args.includes("--presets");
const target = args.find((item) => !item.startsWith("--"));

function listSpecFiles(dir: string): string[] {
  const stat = statSync(dir);
  if (stat.isFile()) return [dir];
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current).sort()) {
      const full = path.join(current, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (entry.endsWith(".json")) out.push(full);
    }
  };
  walk(dir);
  return out;
}

if (!target && !wantsPresets) {
  console.error("用法：node scripts/spec-migrate.ts <file|dir|--presets> [--apply]");
  process.exit(1);
}
const presetsMod = wantsPresets ? await import(`${coreSrc}/spec/presets.ts`) : undefined;
const files: string[] = wantsPresets ? [] : listSpecFiles(path.resolve(target as string));

console.log(`spec 迁移与漂移 · ${apply ? "APPLY" : "CHECK"}（已注册迁移：${listSpecMigrations().map((m) => m.id).join("、") || "无"}）\n`);

let dirty = 0;
const sources: Array<{ file: string; spec: unknown }> =
  presetsMod !== undefined
    ? presetsMod.PRESETS.map((spec: unknown) => ({ spec, file: `preset:${(spec as { id: string }).id}` }))
    : files.map((file) => ({ file, spec: JSON.parse(readFileSync(file, "utf8")) }));

for (const { file, spec } of sources) {
  const pageSpec = spec as Parameters<typeof migrateSpec>[0];
  const result = migrateSpec(pageSpec);
  const drift = detectSpecDrift(pageSpec);
  const mark = result.unchanged && drift.clean ? "✓" : "✗";
  console.log(`${mark} ${file}`);
  if (!result.unchanged) {
    dirty += 1;
    console.log(`    可迁移：${result.applied.join("、")}${apply && !file.startsWith("preset:") ? "（已写回）" : ""}`);
    if (apply && !file.startsWith("preset:")) {
      writeFileSync(file, `${JSON.stringify(result.spec, null, 2)}\n`);
    }
  }
  for (const issue of drift.issues) console.log(`    漂移：${issue.message}`);
}

console.log(
  `\n${dirty > 0 || sources.some(({ spec }) => !detectSpecDrift(spec as never).clean) ? "存在漂移/可迁移项" : "全部干净"}` +
    `（${sources.length} 份 spec）`,
);
void catalog;
process.exitCode = dirty > 0 ? 1 : 0;
