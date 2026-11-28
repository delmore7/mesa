/**
 * `modu connector <list|show|validate>` — read-only discovery over `.modu/connectors/`.
 * Base owns the directory contract; MESA Pro owns execution. No writes here.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { parseConnectorFile, type DatasourceConnectorManifest } from "@modu/core/datasources/connector.ts";

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

function readAll(projectDir: string) {
  const dir = path.join(projectDir, ".modu", "connectors");
  const connectors: Array<DatasourceConnectorManifest & { file: string }> = [];
  const problems: string[] = [];
  if (!existsSync(dir)) return { connectors, problems };
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".json")).sort()) {
    try {
      const parsed = parseConnectorFile(JSON.parse(readFileSync(path.join(dir, file), "utf8")));
      if (parsed.connector) connectors.push({ ...parsed.connector, file });
      else problems.push(`${file}: ${parsed.errors.join("；")}`);
    } catch (error) {
      problems.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { connectors, problems };
}

export async function runConnector(argv: string[]): Promise<number> {
  const sub = argv[0] ?? "list";
  const json = argv.includes("--json");
  const projectDir = path.resolve(flag(argv, "project") ?? process.cwd());
  if (!["list", "show", "validate"].includes(sub)) {
    console.error("用法：modu connector <list|show <id>|validate> --project <目录> [--json]");
    return 2;
  }
  const { connectors, problems } = readAll(projectDir);
  if (sub === "show") {
    const id = argv[1] && !argv[1].startsWith("--") ? argv[1] : undefined;
    if (!id) { console.error("用法：modu connector show <id> --project <目录> [--json]"); return 2; }
    const item = connectors.find((connector) => connector.id === id);
    if (!item) {
      if (json) console.log(JSON.stringify({ ok: false, error: "CONNECTOR_NOT_FOUND", id }, null, 2));
      else console.error(`✗ connector 不存在：${id}`);
      return 1;
    }
    if (json) console.log(JSON.stringify({ ok: true, connector: item, problems }, null, 2));
    else console.log(`${item.id} · ${item.kind} · ${item.title} · ${item.plugin}`);
    return 0;
  }
  const result = { ok: problems.length === 0, connectors, problems };
  if (json) console.log(JSON.stringify(result, null, 2));
  else if (connectors.length === 0) console.log("connectors：空");
  else for (const connector of connectors) console.log(`${connector.id} · ${connector.kind} · ${connector.plugin}`);
  if (sub === "validate" && problems.length > 0) {
    if (!json) for (const problem of problems) console.error(`  ✗ ${problem}`);
    return 1;
  }
  return 0;
}
