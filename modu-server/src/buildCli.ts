/**
 * `modu build`：把项目配置内联进 workbench 静态壳，产出可部署的 dist/ + release.json。
 *
 * 与仓库态 `npm run project:build` 同一产物形状；差异是壳产物必须由调用方提供
 * （`--dist`，单文件二进制不携带 vite/workbench 源码）。发布前仍逐页 validateSpec。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { validateSpec } from "@modu/core/spec/catalog.ts";
import { parseMetricsFile } from "@modu/core/analytics/metrics.ts";
import { validateDrillBindings, type DrillCatalog } from "@modu/core/spec/drill.ts";
import "@modu/core/spec/contracts/index.ts";
import "@modu/core/pages/materials/refineContracts.ts";
import { validateTheme } from "@modu/core/theme/spec.ts";
import { flag, projectDir } from "./projectConfigCli.ts";

function readJson(dir: string, name: string, fallback: unknown): unknown {
  const file = path.join(dir, name);
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`项目文件损坏，无法发布：${name}`);
  }
}

function escapeHtml(text: unknown): string {
  return String(text).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] as string);
}

function directorySize(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? directorySize(full) : readFileSync(full).length;
  }
  return total;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

export async function runBuild(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const dir = projectDir(argv);
  const moduDir = path.join(dir, ".modu");
  if (!existsSync(path.join(moduDir, "project.json"))) {
    console.error(`不是项目目录（缺 ${path.join(moduDir, "project.json")}）`);
    return 2;
  }
  const distSource = flag(argv, "dist");
  if (!distSource) {
    console.error("缺 --dist <workbench dist>（含 index.html 的静态壳产物）");
    return 2;
  }
  const distDir = path.resolve(process.cwd(), distSource);
  if (!existsSync(path.join(distDir, "index.html"))) {
    console.error(`找不到 workbench 壳：${path.join(distDir, "index.html")}`);
    return 2;
  }
  const out = path.resolve(process.cwd(), flag(argv, "out") ?? path.join(dir, ".modu", "release"));
  const serverUrl = String(flag(argv, "server") ?? "").trim();
  const fail = (message: string): number => {
    if (json) console.log(JSON.stringify({ ok: false, error: message }, null, 2));
    else console.error(`✗ ${message}`);
    return 1;
  };

  try {
    const project = readJson(moduDir, "project.json", {}) as Record<string, unknown>;
    const specsDir = path.join(moduDir, "specs");
    const pages: Array<Record<string, unknown>> = [];
    const errors: string[] = [];
    const parsedMetrics = parseMetricsFile(readJson(moduDir, "metrics.json", []));
    const drillCatalog: DrillCatalog = Object.fromEntries(
      parsedMetrics.metrics.map((metric) => [metric.id, metric.hierarchies ? { hierarchies: metric.hierarchies } : {}]),
    );
    if (existsSync(specsDir)) {
      for (const file of readdirSync(specsDir).filter((name) => name.endsWith(".json")).sort()) {
        let spec: Record<string, unknown>;
        try {
          spec = JSON.parse(readFileSync(path.join(specsDir, file), "utf8")) as Record<string, unknown>;
        } catch (error) {
          errors.push(`${file}：JSON 解析失败（${error instanceof Error ? error.message : String(error)}）`);
          continue;
        }
        const verdict = validateSpec(spec as never);
        const drillErrors = validateDrillBindings(spec as never, drillCatalog);
        if (verdict.errors.length > 0) errors.push(`${file}：${verdict.errors.slice(0, 3).join("；")}`);
        else if (drillErrors.length > 0) errors.push(`${file}：${drillErrors.slice(0, 3).join("；")}`);
        else pages.push(spec);
      }
    }
    if (errors.length > 0) {
      if (json) console.log(JSON.stringify({ ok: false, error: "发布被拒绝（spec 未通过校验）", errors }, null, 2));
      else {
        console.error("✗ 发布被拒绝（spec 未通过校验，铁律 4）：");
        for (const line of errors) console.error(`   - ${line}`);
      }
      return 1;
    }
    const theme = readJson(moduDir, "theme.json", undefined);
    if (theme !== undefined) {
      const verdict = validateTheme(theme);
      if (verdict.errors.length > 0) return fail(`theme.json 未通过校验：${verdict.errors.slice(0, 3).join("；")}`);
    }
    const seeds: Record<string, unknown> = {};
    const seedsDir = path.join(moduDir, "seeds");
    if (existsSync(seedsDir)) {
      for (const file of readdirSync(seedsDir).filter((name) => name.endsWith(".json"))) {
        try {
          const parsed = JSON.parse(readFileSync(path.join(seedsDir, file), "utf8"));
          if (Array.isArray(parsed)) seeds[file.replace(/\.json$/, "")] = parsed;
        } catch {
          return fail(`种子文件损坏，无法发布：seeds/${file}`);
        }
      }
    }
    const config = {
      project,
      pages,
      menus: readJson(moduDir, "menus.json", []),
      datasources: readJson(moduDir, "datasources.json", []),
      resources: readJson(moduDir, "resources.json", []),
      models: readJson(moduDir, "models.json", []),
      seeds,
      system: readJson(moduDir, "system.json", undefined),
      theme,
    };

    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    const distOut = path.join(out, "dist");
    cpSync(distDir, distOut, { recursive: true, filter: (from) => !from.endsWith(".map") });

    const scriptsDir = path.join(moduDir, "scripts");
    if (existsSync(scriptsDir)) cpSync(scriptsDir, path.join(distOut, "__modu", "scripts"), { recursive: true });
    const descriptors = Array.isArray(config.datasources) ? config.datasources : [];
    let jsondirFiles = 0;
    for (const descriptor of descriptors as Array<Record<string, unknown>>) {
      if (!descriptor || descriptor.kind !== "jsondir") continue;
      const files = Array.isArray(descriptor.files) ? descriptor.files : [];
      for (const rel of files) {
        if (typeof rel !== "string" || !/^[\w./-]+\.json$/.test(rel) || rel.includes("..")) continue;
        const source = path.resolve(dir, rel);
        if (!source.startsWith(dir) || !existsSync(source)) continue;
        const target = path.join(distOut, "__modu", "data", rel);
        mkdirSync(path.dirname(target), { recursive: true });
        cpSync(source, target);
        jsondirFiles += 1;
      }
    }

    const inline = JSON.stringify(config).replace(/</g, "\\u003c");
    const indexPath = path.join(distOut, "index.html");
    let html = readFileSync(indexPath, "utf8");
    if (!html.includes("</head>")) return fail("index.html 结构异常（找不到 </head>）");
    if (serverUrl) {
      const encoded = JSON.stringify(serverUrl).replace(/</g, "\\u003c");
      html = html.replace("</head>", `  <script>window.__MODU_SERVER_URL__=${encoded};</script>\n  </head>`);
    }
    html = html.replace("</head>", `  <script>window.__MODU_RELEASE__=${inline};</script>\n  </head>`);
    html = html.replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(project.title ?? project.id ?? "modu")}</title>`);
    writeFileSync(indexPath, html, "utf8");

    const bytes = directorySize(distOut);
    const manifest = {
      version: 1,
      releasedAt: new Date().toISOString(),
      project: { id: project.id, title: project.title, shell: project.shell ?? undefined },
      pages: pages.map((spec) => spec.id),
      server: serverUrl || undefined,
      counts: {
        pages: pages.length,
        menus: Array.isArray(config.menus) ? config.menus.length : 0,
        datasources: Array.isArray(config.datasources) ? config.datasources.length : 0,
        models: Array.isArray(config.models) ? config.models.length : 0,
        seeds: Object.keys(seeds).length,
      },
      jsondirFiles,
      bytes,
    };
    writeFileSync(path.join(out, "release.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    if (json) console.log(JSON.stringify({ ok: true, out, dist: distOut, pages: pages.length, bytes }, null, 2));
    else {
      console.log(`✓ 发布完成 → ${out}`);
      console.log(`  页面 ${pages.length} · 体积 ${formatBytes(bytes)}`);
      console.log(`  ${path.join(distOut, "index.html")}`);
    }
    return 0;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}
