import { Injectable } from "@nestjs/common";
import type { Row, WorkflowDefinitionTable, WorkflowDefinitionVersionTable, WorkflowFormTable, WorkflowFormVersionTable } from "@workflow/persistence";
import type { WorkflowDefinition } from "@workflow/engine";
import { AccessService, type Caller } from "./access.service";
import { ApiError } from "./common/errors";
import { decodeCursor, nextCursor, readLimit } from "./common/pagination";
import { requiredIso, toIso } from "./common/serialization";
import { DatabaseService } from "./database.service";
import { ProjectionService } from "./projection.service";
import type { ServiceResult } from "./instances.service";

/** One entry of the definition list, as rendered by the workbench catalog. */
export interface DefinitionView {
  key: string;
  name: string;
  description: string | null;
  category: string | null;
  icon: string | null;
  latestVersion: string | null;
  latestPublishedVersion: string | null;
  updatedAt: string;
}

/** Escapes LIKE wildcards so user input cannot widen a prefix match. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

@Injectable()
export class DefinitionsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly access: AccessService,
    private readonly projection: ProjectionService,
  ) {}

  async list(caller: Caller, query: Record<string, unknown>): Promise<ServiceResult> {
    this.access.require(caller, "workflow.definition.read");
    const search = typeof query.q === "string" && query.q.length > 0 ? query.q : undefined;
    const status = typeof query.status === "string" ? query.status : undefined;
    const category =
      typeof query.category === "string" && query.category.trim()
        ? query.category.trim()
        : undefined;
    const limit = readLimit(query.limit);
    const offset = decodeCursor(query.cursor);

    let builder = this.database.db
      .selectFrom("workflow_definitions")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId);
    if (search) builder = builder.where("name", "ilike", `%${search}%`);
    if (status) builder = builder.where("status", "=", status);
    if (category) {
      // Categories are slash paths, so a filter matches the node and its subtree.
      builder = builder.where((eb) =>
        eb.or([
          eb("category", "=", category),
          eb("category", "like", `${escapeLike(category)}/%`),
        ]),
      );
    }
    const rows = await builder
      .orderBy("updated_at", "desc")
      .offset(offset)
      .limit(limit + 1)
      .execute();
    const pageRows = rows.slice(0, limit);
    const summaries = await this.summaries(pageRows);
    return {
      status: 200,
      body: {
        items: pageRows.map((row) => summaries.get(row.id)!),
        nextCursor: nextCursor(offset, limit, rows.length),
      },
    };
  }

  /**
   * Resolves latest / latest-published versions for a whole page in two queries.
   * Per-row lookups are an N+1 that a library with hundreds of processes makes
   * obvious, and the list page is the product's entry point.
   */
  private async summaries(
    rows: Array<Row<WorkflowDefinitionTable>>,
  ): Promise<Map<string, DefinitionView>> {
    const result = new Map<string, DefinitionView>();
    if (rows.length === 0) return result;

    const versionRows = await this.database.db
      .selectFrom("workflow_definition_versions")
      .select(["definition_id", "id", "version", "status", "created_at"])
      .where("tenant_id", "=", rows[0]!.tenant_id)
      .where(
        "definition_id",
        "in",
        rows.map((row) => row.id),
      )
      .orderBy("created_at", "desc")
      .execute();

    const currentVersionIds = rows
      .map((row) => row.current_version_id)
      .filter((id): id is string => Boolean(id));
    const currentVersions = currentVersionIds.length
      ? await this.database.db
          .selectFrom("workflow_definition_versions")
          .select(["id", "version"])
          .where("id", "in", currentVersionIds)
          .execute()
      : [];
    const versionIdToVersion = new Map(currentVersions.map((row) => [row.id, row.version]));

    const versionsByDefinition = new Map<string, typeof versionRows>();
    for (const version of versionRows) {
      const bucket = versionsByDefinition.get(version.definition_id);
      if (bucket) bucket.push(version);
      else versionsByDefinition.set(version.definition_id, [version]);
    }

    for (const row of rows) {
      const versions = versionsByDefinition.get(row.id) ?? [];
      const current = row.current_version_id
        ? versionIdToVersion.get(row.current_version_id) ?? null
        : null;
      result.set(row.id, this.view(row, versions, current));
    }
    return result;
  }

  async get(caller: Caller, key: string): Promise<ServiceResult> {
    this.access.require(caller, "workflow.definition.read");
    const row = await this.database.db
      .selectFrom("workflow_definitions")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .where("key", "=", key)
      .executeTakeFirst();
    if (!row) throw ApiError.notFound(`Definition '${key}' not found`);
    return { status: 200, body: await this.summary(row) };
  }

  async versions(
    caller: Caller,
    key: string,
    query: Record<string, unknown>,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.definition.read");
    const definition = await this.definitionByKey(caller.tenantId, key);
    const limit = readLimit(query.limit);
    const offset = decodeCursor(query.cursor);
    const rows = await this.database.db
      .selectFrom("workflow_definition_versions")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .where("definition_id", "=", definition.id)
      .orderBy("created_at", "desc")
      .offset(offset)
      .limit(limit + 1)
      .execute();
    const pageRows = rows.slice(0, limit);
    return {
      status: 200,
      body: {
        items: pageRows.map((row) => this.versionRef(definition.key, row)),
        nextCursor: nextCursor(offset, limit, rows.length),
      },
    };
  }

  async version(caller: Caller, key: string, version: string): Promise<ServiceResult> {
    this.access.require(caller, "workflow.definition.read");
    const definition = await this.definitionByKey(caller.tenantId, key);
    const row = await this.database.db
      .selectFrom("workflow_definition_versions")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .where("definition_id", "=", definition.id)
      .where("version", "=", version)
      .executeTakeFirst();
    if (!row) throw ApiError.notFound(`Definition version '${key}@${version}' not found`);
    const createdBy = row.created_by
      ? await this.projection.identityFor(caller.tenantId, row.created_by)
      : null;
    return {
      status: 200,
      headers: { ETag: `"${row.revision}"` },
      body: {
        ...this.versionRef(definition.key, row),
        definition: row.definition as unknown as WorkflowDefinition,
        changelog: row.changelog,
        validation:
          row.validation ?? {
            valid: false,
            errors: [],
            warnings: [],
            checkedAt: requiredIso(row.updated_at),
            contentHash: row.checksum,
          },
        updatedAt: requiredIso(row.updated_at),
        createdBy,
      },
    };
  }

  private async definitionByKey(
    tenantId: string,
    key: string,
  ): Promise<Row<WorkflowDefinitionTable>> {
    const row = await this.database.db
      .selectFrom("workflow_definitions")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("key", "=", key)
      .executeTakeFirst();
    if (!row) throw ApiError.notFound(`Definition '${key}' not found`);
    return row;
  }

  private async summary(row: Row<WorkflowDefinitionTable>): Promise<DefinitionView> {
    const versions = await this.database.db
      .selectFrom("workflow_definition_versions")
      .select(["version", "status", "published_at"])
      .where("tenant_id", "=", row.tenant_id)
      .where("definition_id", "=", row.id)
      .orderBy("created_at", "desc")
      .execute();
    const current = row.current_version_id
      ? await this.database.db
          .selectFrom("workflow_definition_versions")
          .select(["version"])
          .where("tenant_id", "=", row.tenant_id)
          .where("id", "=", row.current_version_id)
          .executeTakeFirst()
      : undefined;
    return this.view(row, versions, current?.version ?? null);
  }

  /** One definition list item. Shared by the single-row and batched builders. */
  private view(
    row: Row<WorkflowDefinitionTable>,
    versions: Array<{ version: string; status: string }>,
    currentVersion: string | null,
  ): DefinitionView {
    const latestPublished =
      versions.find((version) => version.status === "published")?.version ?? null;
    return {
      key: row.key,
      name: row.name,
      description: null,
      category: row.category,
      icon: row.icon,
      latestVersion: versions[0]?.version ?? null,
      latestPublishedVersion: currentVersion ?? latestPublished,
      updatedAt: requiredIso(row.updated_at),
    };
  }

  private versionRef(key: string, row: Row<WorkflowDefinitionVersionTable>) {
    return {
      key,
      version: row.version,
      status: row.status,
      revision: row.revision,
      createdAt: requiredIso(row.created_at),
      publishedAt: toIso(row.published_at),
    };
  }
}

@Injectable()
export class FormsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly access: AccessService,
    private readonly projection: ProjectionService,
  ) {}

  async list(caller: Caller, query: Record<string, unknown>): Promise<ServiceResult> {
    this.access.require(caller, "workflow.form.read");
    const search = typeof query.q === "string" && query.q.length > 0 ? query.q : undefined;
    const status = typeof query.status === "string" ? query.status : undefined;
    const limit = readLimit(query.limit);
    const offset = decodeCursor(query.cursor);
    let builder = this.database.db
      .selectFrom("workflow_forms")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId);
    if (search) builder = builder.where("name", "ilike", `%${search}%`);
    if (status) builder = builder.where("status", "=", status);
    const rows = await builder
      .orderBy("updated_at", "desc")
      .offset(offset)
      .limit(limit + 1)
      .execute();
    const pageRows = rows.slice(0, limit);
    const items = [];
    for (const row of pageRows) items.push(await this.summary(row));
    return {
      status: 200,
      body: { items, nextCursor: nextCursor(offset, limit, rows.length) },
    };
  }

  async get(caller: Caller, key: string): Promise<ServiceResult> {
    this.access.require(caller, "workflow.form.read");
    const row = await this.formByKey(caller.tenantId, key);
    return { status: 200, body: await this.summary(row) };
  }

  async versions(
    caller: Caller,
    key: string,
    query: Record<string, unknown>,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.form.read");
    const form = await this.formByKey(caller.tenantId, key);
    const limit = readLimit(query.limit);
    const offset = decodeCursor(query.cursor);
    const rows = await this.database.db
      .selectFrom("workflow_form_versions")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .where("form_id", "=", form.id)
      .orderBy("created_at", "desc")
      .offset(offset)
      .limit(limit + 1)
      .execute();
    const pageRows = rows.slice(0, limit);
    return {
      status: 200,
      body: {
        items: pageRows.map((row) => this.versionRef(form.key, row)),
        nextCursor: nextCursor(offset, limit, rows.length),
      },
    };
  }

  async version(caller: Caller, key: string, version: string): Promise<ServiceResult> {
    this.access.require(caller, "workflow.form.read");
    const form = await this.formByKey(caller.tenantId, key);
    const row = await this.database.db
      .selectFrom("workflow_form_versions")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .where("form_id", "=", form.id)
      .where("version", "=", version)
      .executeTakeFirst();
    if (!row) throw ApiError.notFound(`Form version '${key}@${version}' not found`);
    const createdBy = row.created_by
      ? await this.projection.identityFor(caller.tenantId, row.created_by)
      : null;
    return {
      status: 200,
      headers: { ETag: `"${row.revision}"` },
      body: {
        ...this.versionRef(form.key, row),
        form: row.form,
        changelog: row.changelog,
        validation:
          row.validation ?? {
            valid: false,
            errors: [],
            warnings: [],
            checkedAt: requiredIso(row.updated_at),
            contentHash: row.checksum,
          },
        updatedAt: requiredIso(row.updated_at),
        createdBy,
      },
    };
  }

  private async formByKey(tenantId: string, key: string): Promise<Row<WorkflowFormTable>> {
    const row = await this.database.db
      .selectFrom("workflow_forms")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("key", "=", key)
      .executeTakeFirst();
    if (!row) throw ApiError.notFound(`Form '${key}' not found`);
    return row;
  }

  private async summary(row: Row<WorkflowFormTable>) {
    const versions = await this.database.db
      .selectFrom("workflow_form_versions")
      .select(["version", "status"])
      .where("tenant_id", "=", row.tenant_id)
      .where("form_id", "=", row.id)
      .orderBy("created_at", "desc")
      .execute();
    const latest = versions[0]?.version ?? null;
    const latestPublished =
      versions.find((version) => version.status === "published")?.version ?? null;
    return {
      key: row.key,
      name: row.name,
      description: null,
      latestVersion: latest,
      latestPublishedVersion: latestPublished,
      updatedAt: requiredIso(row.updated_at),
    };
  }

  private versionRef(key: string, row: Row<WorkflowFormVersionTable>) {
    return {
      key,
      version: row.version,
      status: row.status,
      revision: row.revision,
      createdAt: requiredIso(row.created_at),
      publishedAt: toIso(row.published_at),
    };
  }
}
