import { Injectable } from "@nestjs/common";
import type { Database, Row, WorkflowDefinitionVersionTable, WorkflowFormVersionTable } from "@workflow/persistence";
import {
  DefinitionGraph,
  type WorkflowDefinition,
  type WorkflowForm,
} from "@workflow/engine";
import type { Kysely } from "kysely";
import { ApiError } from "./common/errors";
import { DatabaseService } from "./database.service";

export interface LoadedDocument {
  definitionRow: Row<WorkflowDefinitionVersionTable>;
  definition: WorkflowDefinition;
  graph: DefinitionGraph;
  formVersionRow: Row<WorkflowFormVersionTable>;
  form: WorkflowForm;
}

@Injectable()
export class DocumentsService {
  private readonly cache = new Map<string, LoadedDocument>();

  constructor(private readonly database: DatabaseService) {}

  async loadByVersionId(
    tenantId: string,
    versionId: string,
    db: Kysely<Database> = this.database.db,
  ): Promise<LoadedDocument> {
    const key = `${tenantId}:${versionId}`;
    const cached = this.cache.get(key);
    if (cached) return cached;

    const definitionRow = await db
      .selectFrom("workflow_definition_versions")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("id", "=", versionId)
      .executeTakeFirst();
    if (!definitionRow) throw ApiError.notFound("Definition version not found");
    if (!definitionRow.form_version_id) {
      throw ApiError.unprocessable("FORM_NOT_PINNED", "Definition version has no pinned form");
    }
    const formVersionRow = await db
      .selectFrom("workflow_form_versions")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("id", "=", definitionRow.form_version_id)
      .executeTakeFirst();
    if (!formVersionRow) throw ApiError.notFound("Form version not found");

    const definition = definitionRow.definition as unknown as WorkflowDefinition;
    const form = formVersionRow.form as unknown as WorkflowForm;
    let graph: DefinitionGraph;
    try {
      graph = new DefinitionGraph(definition);
    } catch (error) {
      throw ApiError.unprocessable(
        "INVALID_DEFINITION",
        `Definition '${definitionRow.id}' is not executable: ${(error as Error).message}`,
      );
    }
    const loaded: LoadedDocument = {
      definitionRow,
      definition,
      graph,
      formVersionRow,
      form,
    };
    this.cache.set(key, loaded);
    return loaded;
  }

  async loadPublished(
    tenantId: string,
    definitionKey: string,
    version?: string,
    db: Kysely<Database> = this.database.db,
  ): Promise<LoadedDocument> {
    const definition = await db
      .selectFrom("workflow_definitions")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("key", "=", definitionKey)
      .executeTakeFirst();
    if (!definition) throw ApiError.notFound(`Definition '${definitionKey}' not found`);

    if (version) {
      const row = await db
        .selectFrom("workflow_definition_versions")
        .selectAll()
        .where("tenant_id", "=", tenantId)
        .where("definition_id", "=", definition.id)
        .where("version", "=", version)
        .where("status", "=", "published")
        .executeTakeFirst();
      if (!row) throw ApiError.notFound(`Published definition version '${version}' not found`);
      return this.loadByVersionId(tenantId, row.id, db);
    }

    if (definition.current_version_id) {
      const current = await db
        .selectFrom("workflow_definition_versions")
        .selectAll()
        .where("tenant_id", "=", tenantId)
        .where("id", "=", definition.current_version_id)
        .where("status", "=", "published")
        .executeTakeFirst();
      if (current) return this.loadByVersionId(tenantId, current.id, db);
    }

    const latest = await db
      .selectFrom("workflow_definition_versions")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("definition_id", "=", definition.id)
      .where("status", "=", "published")
      .orderBy("published_at", "desc")
      .executeTakeFirst();
    if (!latest) {
      throw ApiError.notFound(`Definition '${definitionKey}' has no published version`);
    }
    return this.loadByVersionId(tenantId, latest.id, db);
  }
}
