/**
 * `modu resource <list|describe>` — read-only resource discovery for Pro MCP tools.
 * No network introspection: project models, declared datasource resources and the static IAM catalogs.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseModelsFile } from "@modu/core/models/modelFile.ts";
import { IMPLICIT_ID_COLUMN, MODEL_APP_SCHEMA } from "@modu/core/models/types.ts";

interface ResourceColumn { name: string; kind: string; required: boolean; description?: string }
interface DataResource { resource: string; schema: string; table: string; primaryKey: string[]; description: string; columns: ResourceColumn[]; source: string }

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  const value = index >= 0 ? argv[index + 1] : undefined;
  return value && !value.startsWith("--") ? value : undefined;
}

const IAM_RESOURCES: DataResource[] = [
  {
    resource: "modu_iam.user", schema: "modu_iam", table: "user", primaryKey: ["id"],
    description: "IAM 用户目录（只读）", source: "iam",
    columns: [
      { name: "id", kind: "string", required: true },
      { name: "username", kind: "string", required: true },
      { name: "nickname", kind: "string", required: true },
      { name: "orgId", kind: "string", required: false },
      { name: "status", kind: "string", required: true },
    ],
  },
  {
    resource: "modu_iam.org", schema: "modu_iam", table: "org", primaryKey: ["id"],
    description: "IAM 组织目录（只读）", source: "iam",
    columns: [
      { name: "id", kind: "string", required: true },
      { name: "parentId", kind: "string", required: false },
      { name: "code", kind: "string", required: true },
      { name: "name", kind: "string", required: true },
      { name: "orgType", kind: "string", required: true },
      { name: "path", kind: "string", required: true },
      { name: "sort", kind: "number", required: false },
      { name: "status", kind: "string", required: true },
    ],
  },
];

function readResources(projectDir: string): { resources: DataResource[]; problems: string[] } {
  const resources: DataResource[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  const add = (item: DataResource) => {
    if (seen.has(item.resource)) return;
    seen.add(item.resource);
    resources.push(item);
  };

  const modelsFile = path.join(projectDir, ".modu", "models.json");
  if (existsSync(modelsFile)) {
    try {
      const models = parseModelsFile(JSON.parse(readFileSync(modelsFile, "utf8")), "models.json");
      for (const model of models) {
        add({
          resource: `${MODEL_APP_SCHEMA}.${model.table}`,
          schema: MODEL_APP_SCHEMA,
          table: model.table,
          primaryKey: [IMPLICIT_ID_COLUMN.name],
          description: model.title,
          source: "models",
          columns: [IMPLICIT_ID_COLUMN, ...model.columns].map((column) => ({
            name: column.name,
            kind: column.type,
            required: Boolean(column.required),
            ...(column.note ? { description: column.note } : {}),
          })),
        });
      }
    } catch (error) {
      problems.push(`models.json: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const datasourcesFile = path.join(projectDir, ".modu", "datasources.json");
  if (existsSync(datasourcesFile)) {
    try {
      const raw = JSON.parse(readFileSync(datasourcesFile, "utf8")) as unknown;
      const list = Array.isArray(raw) ? raw : Array.isArray((raw as { datasources?: unknown[] })?.datasources) ? (raw as { datasources: unknown[] }).datasources : [];
      for (const item of list) {
        const descriptor = item as { id?: unknown; kind?: unknown; resources?: unknown; connector?: unknown };
        if (typeof descriptor.id !== "string" || !Array.isArray(descriptor.resources)) continue;
        for (const resource of descriptor.resources) {
          if (typeof resource !== "string") continue;
          add({
            resource: `${descriptor.id}:${resource}`,
            schema: descriptor.id,
            table: resource,
            primaryKey: [],
            description: `${String(descriptor.kind ?? "data")} resource${descriptor.connector ? ` (${String(descriptor.connector)})` : ""}`,
            source: "datasource",
            columns: [],
          });
        }
      }
    } catch (error) {
      problems.push(`datasources.json: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  for (const item of IAM_RESOURCES) add(item);
  return { resources, problems };
}

export async function runResource(argv: string[]): Promise<number> {
  const sub = argv[0] ?? "list";
  const json = argv.includes("--json");
  const projectDir = path.resolve(flag(argv, "project") ?? process.cwd());
  if (!["list", "describe"].includes(sub)) {
    console.error("用法：modu resource <list|describe <id>> --project <目录> [--json]");
    return 2;
  }
  const { resources, problems } = readResources(projectDir);
  if (sub === "describe") {
    const id = argv[1] && !argv[1].startsWith("--") ? argv[1] : undefined;
    if (!id) {
      console.error("用法：modu resource describe <resource> --project <目录> [--json]");
      return 2;
    }
    const found = resources.find((item) => item.resource === id);
    if (!found) {
      if (json) console.log(JSON.stringify({ ok: false, error: "RESOURCE_NOT_FOUND", resource: id }, null, 2));
      else console.error(`✗ 资源不存在：${id}`);
      return 1;
    }
    if (json) console.log(JSON.stringify({ ok: true, resource: found }, null, 2));
    else {
      console.log(`${found.resource}（${found.source}）`);
      console.log(`  ${found.description}`);
      for (const column of found.columns) console.log(`  - ${column.name}:${column.kind}${column.required ? "!" : ""}`);
    }
    return 0;
  }
  const out = { ok: problems.length === 0, count: resources.length, resources, problems };
  if (json) console.log(JSON.stringify(out, null, 2));
  else {
    console.log(`resources：${resources.length}`);
    for (const item of resources) console.log(`  ${item.resource} · ${item.source} · ${item.columns.length} 列`);
  }
  return problems.length === 0 ? 0 : 1;
}
