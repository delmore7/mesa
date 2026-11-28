import { Injectable } from "@nestjs/common";
import type { WorkflowDefinition, WorkflowForm } from "@workflow/engine";
import {
  uuidv7,
  type Database,
  type Row,
  type WorkflowDefinitionVersionTable,
  type WorkflowFormVersionTable,
} from "@workflow/persistence";
import type { Kysely, Transaction } from "kysely";
import { AccessService, type Caller } from "./access.service";
import { asRecord, requestHash, requiredIso, sha256, stableStringify } from "./common/serialization";
import { ApiError } from "./common/errors";
import { ContractValidationService } from "./contract-validation.service";
import { DatabaseService } from "./database.service";
import { DefinitionsService, FormsService } from "./definitions.service";
import { beginIdempotency, completeIdempotency } from "./idempotency";
import type { RequestMeta, ServiceResult } from "./instances.service";

interface DraftInput<T> {
  document: T;
  changelog: string | null;
}

@Injectable()
export class AuthoringService {
  constructor(
    private readonly database: DatabaseService,
    private readonly access: AccessService,
    private readonly validation: ContractValidationService,
    private readonly definitions: DefinitionsService,
    private readonly forms: FormsService,
  ) {}

  private async reserveIdempotency(
    trx: Transaction<Database>,
    caller: Caller,
    meta: RequestMeta,
    method: string,
    path: string,
    body: unknown,
  ) {
    return beginIdempotency(trx, {
      tenantId: caller.tenantId,
      key: meta.idempotencyKey,
      method,
      path,
      requestHash: requestHash(method, path, body),
    });
  }

  private async finishIdempotency(
    caller: Caller,
    meta: RequestMeta,
    response: ServiceResult,
    resourceId: string | null,
  ): Promise<ServiceResult> {
    if (meta.idempotencyKey) {
      await completeIdempotency(this.database.db, {
        tenantId: caller.tenantId,
        key: meta.idempotencyKey,
        status: response.status,
        body: response.body,
        resourceId,
      });
    }
    return response;
  }

  async createDefinition(
    caller: Caller,
    body: unknown,
    meta: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.definition.write");
    const { document, changelog } = this.definitionInput(body);
    const definition = document;
    const hash = sha256(stableStringify(definition));
    const validation = this.validation.validateDefinition(definition, hash);
    if (!validation.valid) {
      throw ApiError.unprocessable("INVALID_DEFINITION", "Definition validation failed", validation.errors);
    }
    const reserved = await this.database.transaction(async (trx) => {
      const idempotency = await this.reserveIdempotency(trx, caller, meta, "POST", "/v1/definitions", body);
      if (idempotency.replay) return { replay: idempotency.replay as ServiceResult };
      const exists = await trx
        .selectFrom("workflow_definitions")
        .select("id")
        .where("tenant_id", "=", caller.tenantId)
        .where("key", "=", definition.key)
        .executeTakeFirst();
      if (exists) {
        throw ApiError.conflict("DEFINITION_EXISTS", `Definition '${definition.key}' already exists`);
      }
      const formVersion = await this.resolveFormVersion(
        trx,
        caller.tenantId,
        definition.form.key,
        definition.form.version,
      );
      const definitionId = uuidv7();
      const versionId = uuidv7();
      const now = new Date();
      await trx
        .insertInto("workflow_definitions")
        .values({
          id: definitionId,
          tenant_id: caller.tenantId,
          key: definition.key,
          name: definition.name,
          category: definition.category ?? null,
          icon: definition.icon ?? null,
          status: "draft",
          created_by: caller.user.id,
          updated_by: caller.user.id,
          created_at: now,
          updated_at: now,
        })
        .execute();
      await trx
        .insertInto("workflow_definition_versions")
        .values({
          id: versionId,
          tenant_id: caller.tenantId,
          definition_id: definitionId,
          version: definition.version,
          schema_version: definition.schemaVersion,
          status: "draft",
          definition: definition as unknown as Record<string, unknown>,
          form_version_id: formVersion.id,
          checksum: hash,
          validation: validation as unknown as Record<string, unknown>,
          changelog,
          revision: 1,
          created_by: caller.user.id,
          created_at: now,
          updated_at: now,
        })
        .execute();
      await this.audit(trx, caller, "definition.create", definitionId, meta.requestId);
      return { replay: null };
    });
    if (reserved.replay) return reserved.replay;
    return this.finishIdempotency(
      caller,
      meta,
      { ...(await this.definitions.version(caller, definition.key, definition.version)), status: 201 },
      null,
    );
  }

  async createDefinitionVersion(
    caller: Caller,
    key: string,
    body: unknown,
    meta: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.definition.write");
    const { document, changelog } = this.definitionInput(body);
    const definition = document;
    if (definition.key !== key) {
      throw ApiError.badRequest("definition.key must match the path key");
    }
    const hash = sha256(stableStringify(definition));
    const validation = this.validation.validateDefinition(definition, hash);
    if (!validation.valid) {
      throw ApiError.unprocessable("INVALID_DEFINITION", "Definition validation failed", validation.errors);
    }
    const reserved = await this.database.transaction(async (trx) => {
      const idempotency = await this.reserveIdempotency(
        trx, caller, meta, "POST", `/v1/definitions/${encodeURIComponent(key)}/versions`, body,
      );
      if (idempotency.replay) return { replay: idempotency.replay as ServiceResult };
      const definitionRow = await this.requireDefinition(trx, caller.tenantId, key);
      const duplicate = await trx
        .selectFrom("workflow_definition_versions")
        .select("id")
        .where("tenant_id", "=", caller.tenantId)
        .where("definition_id", "=", definitionRow.id)
        .where("version", "=", definition.version)
        .executeTakeFirst();
      if (duplicate) {
        throw ApiError.conflict("VERSION_EXISTS", `Version '${definition.version}' already exists`);
      }
      const formVersion = await this.resolveFormVersion(
        trx,
        caller.tenantId,
        definition.form.key,
        definition.form.version,
      );
      const now = new Date();
      await trx
        .insertInto("workflow_definition_versions")
        .values({
          id: uuidv7(),
          tenant_id: caller.tenantId,
          definition_id: definitionRow.id,
          version: definition.version,
          schema_version: definition.schemaVersion,
          status: "draft",
          definition: definition as unknown as Record<string, unknown>,
          form_version_id: formVersion.id,
          checksum: hash,
          validation: validation as unknown as Record<string, unknown>,
          changelog,
          revision: 1,
          created_by: caller.user.id,
          created_at: now,
          updated_at: now,
        })
        .execute();
      await this.audit(trx, caller, "definition.version.create", definitionRow.id, meta.requestId);
      return { replay: null };
    });
    if (reserved.replay) return reserved.replay;
    return this.finishIdempotency(
      caller,
      meta,
      { ...(await this.definitions.version(caller, key, definition.version)), status: 201 },
      null,
    );
  }

  async updateDefinitionDraft(
    caller: Caller,
    key: string,
    version: string,
    body: unknown,
    ifMatch: string | undefined,
    meta: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.definition.write");
    const revision = requireRevision(ifMatch);
    const { document, changelog } = this.definitionInput(body);
    const definition = document;
    const hash = sha256(stableStringify(definition));
    const validation = this.validation.validateDefinition(definition, hash);
    if (!validation.valid) {
      throw ApiError.unprocessable("INVALID_DEFINITION", "Definition validation failed", validation.errors);
    }
    const reserved = await this.database.transaction(async (trx) => {
      const idempotency = await this.reserveIdempotency(
        trx, caller, meta, "PUT",
        `/v1/definitions/${encodeURIComponent(key)}/versions/${encodeURIComponent(version)}`,
        body,
      );
      if (idempotency.replay) return { replay: idempotency.replay as ServiceResult };
      const definitionRow = await this.requireDefinition(trx, caller.tenantId, key);
      const row = await this.requireVersion(trx, caller.tenantId, definitionRow.id, version);
      if (row.status !== "draft") {
        throw ApiError.conflict("VERSION_NOT_DRAFT", "Only drafts can be edited");
      }
      if (row.revision !== revision) {
        throw new ApiError(412, "PRECONDITION_FAILED", "The draft revision does not match If-Match");
      }
      const formVersion = await this.resolveFormVersion(
        trx,
        caller.tenantId,
        definition.form.key,
        definition.form.version,
      );
      await trx
        .updateTable("workflow_definition_versions")
        .set({
          definition: definition as unknown as Record<string, unknown>,
          form_version_id: formVersion.id,
          checksum: hash,
          validation: validation as unknown as Record<string, unknown>,
          changelog,
          revision: row.revision + 1,
          updated_at: new Date(),
        })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", row.id)
        .execute();
      await trx
        .updateTable("workflow_definitions")
        .set({ updated_at: new Date(), updated_by: caller.user.id })
        .where("id", "=", definitionRow.id)
        .execute();
      return { replay: null };
    });
    if (reserved.replay) return reserved.replay;
    return this.finishIdempotency(
      caller,
      meta,
      await this.definitions.version(caller, key, version),
      null,
    );
  }

  async deleteDefinitionDraft(
    caller: Caller,
    key: string,
    version: string,
    ifMatch: string | undefined,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.definition.write");
    const revision = requireRevision(ifMatch);
    await this.database.transaction(async (trx) => {
      const definitionRow = await this.requireDefinition(trx, caller.tenantId, key);
      const row = await this.requireVersion(trx, caller.tenantId, definitionRow.id, version);
      if (row.status !== "draft") {
        throw ApiError.conflict("VERSION_NOT_DRAFT", "Only drafts can be deleted");
      }
      if (row.revision !== revision) {
        throw new ApiError(412, "PRECONDITION_FAILED", "The draft revision does not match If-Match");
      }
      await trx
        .deleteFrom("workflow_definition_versions")
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", row.id)
        .execute();
      await this.audit(trx, caller, "definition.draft.delete", definitionRow.id, null);
    });
    return { status: 204, body: null };
  }

  async validateDefinitionVersion(
    caller: Caller,
    key: string,
    version: string,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.definition.read");
    const definitionRow = await this.requireDefinition(this.database.db, caller.tenantId, key);
    const row = await this.requireVersion(
      this.database.db,
      caller.tenantId,
      definitionRow.id,
      version,
    );
    const definition = row.definition as unknown as WorkflowDefinition;
    const hash = sha256(stableStringify(definition));
    return { status: 200, body: this.validation.validateDefinition(definition, hash) };
  }

  async publishDefinitionVersion(
    caller: Caller,
    key: string,
    version: string,
    body: unknown,
    meta: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.definition.publish");
    const changelog = optionalChangelog(body);
    const reserved = await this.database.transaction(async (trx) => {
      const idempotency = await this.reserveIdempotency(
        trx, caller, meta, "POST",
        `/v1/definitions/${encodeURIComponent(key)}/versions/${encodeURIComponent(version)}/publish`,
        body,
      );
      if (idempotency.replay) return { replay: idempotency.replay as ServiceResult };
      const definitionRow = await this.requireDefinition(trx, caller.tenantId, key);
      const row = await this.requireVersion(trx, caller.tenantId, definitionRow.id, version);
      if (row.status !== "published") {
        if (row.status !== "draft" && row.status !== "validating") {
          throw ApiError.conflict("VERSION_NOT_DRAFT", "Only draft versions can be published");
        }
        const definition = row.definition as unknown as WorkflowDefinition;
        const hash = sha256(stableStringify(definition));
        const validation = this.validation.validateDefinition(definition, hash);
        if (!validation.valid) {
          throw ApiError.unprocessable("INVALID_DEFINITION", "Definition validation failed", validation.errors);
        }
        const formVersion = await this.resolveFormVersion(
          trx,
          caller.tenantId,
          definition.form.key,
          definition.form.version,
        );
        const publishedAt = new Date();
        await trx
          .updateTable("workflow_definition_versions")
          .set({
            status: "published",
            form_version_id: formVersion.id,
            checksum: hash,
            validation: validation as unknown as Record<string, unknown>,
            ...(changelog ? { changelog } : {}),
            published_at: publishedAt,
            published_by: caller.user.id,
            updated_at: publishedAt,
          })
          .where("tenant_id", "=", caller.tenantId)
          .where("id", "=", row.id)
          .execute();
        await trx
          .updateTable("workflow_definitions")
          .set({
            status: "published",
            current_version_id: row.id,
            updated_by: caller.user.id,
            updated_at: publishedAt,
          })
          .where("id", "=", definitionRow.id)
          .execute();
        await this.audit(trx, caller, "definition.publish", definitionRow.id, null);
      }
      return { replay: null };
    });
    if (reserved.replay) return reserved.replay;
    return this.finishIdempotency(
      caller,
      meta,
      await this.definitions.version(caller, key, version),
      null,
    );
  }

  async deprecateDefinitionVersion(
    caller: Caller,
    key: string,
    version: string,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.definition.publish");
    await this.database.transaction(async (trx) => {
      const definitionRow = await this.requireDefinition(trx, caller.tenantId, key);
      const row = await this.requireVersion(trx, caller.tenantId, definitionRow.id, version);
      if (row.status !== "published") {
        throw ApiError.conflict("VERSION_NOT_PUBLISHED", "Only published versions can be deprecated");
      }
      await trx
        .updateTable("workflow_definition_versions")
        .set({ status: "deprecated", updated_at: new Date() })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", row.id)
        .execute();
      if (definitionRow.current_version_id === row.id) {
        await trx
          .updateTable("workflow_definitions")
          .set({ status: "deprecated", updated_at: new Date() })
          .where("id", "=", definitionRow.id)
          .execute();
      }
      await this.audit(trx, caller, "definition.deprecate", definitionRow.id, null);
    });
    return this.definitions.version(caller, key, version);
  }

  async archiveDefinitionVersion(
    caller: Caller,
    key: string,
    version: string,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.definition.publish");
    await this.database.transaction(async (trx) => {
      const definitionRow = await this.requireDefinition(trx, caller.tenantId, key);
      const row = await this.requireVersion(trx, caller.tenantId, definitionRow.id, version);
      if (row.status === "archived") return;
      await trx
        .updateTable("workflow_definition_versions")
        .set({ status: "archived", updated_at: new Date() })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", row.id)
        .execute();
      if (definitionRow.current_version_id === row.id) {
        await trx
          .updateTable("workflow_definitions")
          .set({ status: "archived", current_version_id: null, updated_at: new Date() })
          .where("id", "=", definitionRow.id)
          .execute();
      }
      await this.audit(trx, caller, "definition.archive", definitionRow.id, null);
    });
    return this.definitions.version(caller, key, version);
  }

  async createForm(
    caller: Caller,
    body: unknown,
    meta: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.form.write");
    const { document, changelog } = this.formInput(body);
    const form = document;
    const hash = sha256(stableStringify(form));
    const validation = this.validation.validateForm(form, hash);
    if (!validation.valid) {
      throw ApiError.unprocessable("INVALID_FORM", "Form validation failed", validation.errors);
    }
    const reserved = await this.database.transaction(async (trx) => {
      const idempotency = await this.reserveIdempotency(trx, caller, meta, "POST", "/v1/forms", body);
      if (idempotency.replay) return { replay: idempotency.replay as ServiceResult };
      const exists = await trx
        .selectFrom("workflow_forms")
        .select("id")
        .where("tenant_id", "=", caller.tenantId)
        .where("key", "=", form.key)
        .executeTakeFirst();
      if (exists) throw ApiError.conflict("FORM_EXISTS", `Form '${form.key}' already exists`);
      const formId = uuidv7();
      const now = new Date();
      await trx
        .insertInto("workflow_forms")
        .values({
          id: formId,
          tenant_id: caller.tenantId,
          key: form.key,
          name: form.name,
          status: "draft",
          created_by: caller.user.id,
          updated_by: caller.user.id,
          created_at: now,
          updated_at: now,
        })
        .execute();
      await trx
        .insertInto("workflow_form_versions")
        .values({
          id: uuidv7(),
          tenant_id: caller.tenantId,
          form_id: formId,
          version: form.version,
          schema_version: form.schemaVersion,
          form: form as unknown as Record<string, unknown>,
          checksum: hash,
          status: "draft",
          validation: validation as unknown as Record<string, unknown>,
          changelog,
          revision: 1,
          created_by: caller.user.id,
          created_at: now,
          updated_at: now,
        })
        .execute();
      await this.audit(trx, caller, "form.create", formId, meta.requestId);
      return { replay: null };
    });
    if (reserved.replay) return reserved.replay;
    return this.finishIdempotency(
      caller,
      meta,
      { ...(await this.forms.version(caller, form.key, form.version)), status: 201 },
      null,
    );
  }

  async createFormVersion(
    caller: Caller,
    key: string,
    body: unknown,
    meta: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.form.write");
    const { document, changelog } = this.formInput(body);
    const form = document;
    if (form.key !== key) throw ApiError.badRequest("form.key must match the path key");
    const hash = sha256(stableStringify(form));
    const validation = this.validation.validateForm(form, hash);
    if (!validation.valid) {
      throw ApiError.unprocessable("INVALID_FORM", "Form validation failed", validation.errors);
    }
    const reserved = await this.database.transaction(async (trx) => {
      const idempotency = await this.reserveIdempotency(
        trx, caller, meta, "POST", `/v1/forms/${encodeURIComponent(key)}/versions`, body,
      );
      if (idempotency.replay) return { replay: idempotency.replay as ServiceResult };
      const formRow = await this.requireForm(trx, caller.tenantId, key);
      const duplicate = await trx
        .selectFrom("workflow_form_versions")
        .select("id")
        .where("tenant_id", "=", caller.tenantId)
        .where("form_id", "=", formRow.id)
        .where("version", "=", form.version)
        .executeTakeFirst();
      if (duplicate) throw ApiError.conflict("VERSION_EXISTS", `Version '${form.version}' already exists`);
      const now = new Date();
      await trx
        .insertInto("workflow_form_versions")
        .values({
          id: uuidv7(),
          tenant_id: caller.tenantId,
          form_id: formRow.id,
          version: form.version,
          schema_version: form.schemaVersion,
          form: form as unknown as Record<string, unknown>,
          checksum: hash,
          status: "draft",
          validation: validation as unknown as Record<string, unknown>,
          changelog,
          revision: 1,
          created_by: caller.user.id,
          created_at: now,
          updated_at: now,
        })
        .execute();
      await this.audit(trx, caller, "form.version.create", formRow.id, meta.requestId);
      return { replay: null };
    });
    if (reserved.replay) return reserved.replay;
    return this.finishIdempotency(
      caller,
      meta,
      { ...(await this.forms.version(caller, key, form.version)), status: 201 },
      null,
    );
  }

  async updateFormDraft(
    caller: Caller,
    key: string,
    version: string,
    body: unknown,
    ifMatch: string | undefined,
    meta: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.form.write");
    const revision = requireRevision(ifMatch);
    const { document, changelog } = this.formInput(body);
    const form = document;
    const hash = sha256(stableStringify(form));
    const validation = this.validation.validateForm(form, hash);
    if (!validation.valid) {
      throw ApiError.unprocessable("INVALID_FORM", "Form validation failed", validation.errors);
    }
    const reserved = await this.database.transaction(async (trx) => {
      const idempotency = await this.reserveIdempotency(
        trx, caller, meta, "PUT",
        `/v1/forms/${encodeURIComponent(key)}/versions/${encodeURIComponent(version)}`,
        body,
      );
      if (idempotency.replay) return { replay: idempotency.replay as ServiceResult };
      const formRow = await this.requireForm(trx, caller.tenantId, key);
      const row = await this.requireFormVersion(trx, caller.tenantId, formRow.id, version);
      if (row.status !== "draft") throw ApiError.conflict("VERSION_NOT_DRAFT", "Only drafts can be edited");
      if (row.revision !== revision) {
        throw new ApiError(412, "PRECONDITION_FAILED", "The draft revision does not match If-Match");
      }
      await trx
        .updateTable("workflow_form_versions")
        .set({
          form: form as unknown as Record<string, unknown>,
          checksum: hash,
          validation: validation as unknown as Record<string, unknown>,
          changelog,
          revision: row.revision + 1,
          updated_at: new Date(),
        })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", row.id)
        .execute();
      await trx
        .updateTable("workflow_forms")
        .set({ updated_at: new Date(), updated_by: caller.user.id })
        .where("id", "=", formRow.id)
        .execute();
      return { replay: null };
    });
    if (reserved.replay) return reserved.replay;
    return this.finishIdempotency(
      caller,
      meta,
      await this.forms.version(caller, key, version),
      null,
    );
  }

  async deleteFormDraft(
    caller: Caller,
    key: string,
    version: string,
    ifMatch: string | undefined,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.form.write");
    const revision = requireRevision(ifMatch);
    await this.database.transaction(async (trx) => {
      const formRow = await this.requireForm(trx, caller.tenantId, key);
      const row = await this.requireFormVersion(trx, caller.tenantId, formRow.id, version);
      if (row.status !== "draft") throw ApiError.conflict("VERSION_NOT_DRAFT", "Only drafts can be deleted");
      if (row.revision !== revision) {
        throw new ApiError(412, "PRECONDITION_FAILED", "The draft revision does not match If-Match");
      }
      await trx
        .deleteFrom("workflow_form_versions")
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", row.id)
        .execute();
      await this.audit(trx, caller, "form.draft.delete", formRow.id, null);
    });
    return { status: 204, body: null };
  }

  async validateFormVersion(
    caller: Caller,
    key: string,
    version: string,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.form.read");
    const formRow = await this.requireForm(this.database.db, caller.tenantId, key);
    const row = await this.requireFormVersion(this.database.db, caller.tenantId, formRow.id, version);
    const form = row.form as unknown as WorkflowForm;
    return {
      status: 200,
      body: this.validation.validateForm(form, sha256(stableStringify(form))),
    };
  }

  async publishFormVersion(
    caller: Caller,
    key: string,
    version: string,
    body: unknown,
    meta: RequestMeta,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.form.publish");
    const changelog = optionalChangelog(body);
    const reserved = await this.database.transaction(async (trx) => {
      const idempotency = await this.reserveIdempotency(
        trx, caller, meta, "POST",
        `/v1/forms/${encodeURIComponent(key)}/versions/${encodeURIComponent(version)}/publish`,
        body,
      );
      if (idempotency.replay) return { replay: idempotency.replay as ServiceResult };
      const formRow = await this.requireForm(trx, caller.tenantId, key);
      const row = await this.requireFormVersion(trx, caller.tenantId, formRow.id, version);
      if (row.status !== "published") {
        if (row.status !== "draft" && row.status !== "validating") {
          throw ApiError.conflict("VERSION_NOT_DRAFT", "Only draft versions can be published");
        }
        const form = row.form as unknown as WorkflowForm;
        const hash = sha256(stableStringify(form));
        const validation = this.validation.validateForm(form, hash);
        if (!validation.valid) {
          throw ApiError.unprocessable("INVALID_FORM", "Form validation failed", validation.errors);
        }
        const now = new Date();
        await trx
          .updateTable("workflow_form_versions")
          .set({
            status: "published",
            checksum: hash,
            validation: validation as unknown as Record<string, unknown>,
            ...(changelog ? { changelog } : {}),
            published_at: now,
            published_by: caller.user.id,
            updated_at: now,
          })
          .where("tenant_id", "=", caller.tenantId)
          .where("id", "=", row.id)
          .execute();
        await trx
          .updateTable("workflow_forms")
          .set({
            status: "published",
            current_version_id: row.id,
            updated_by: caller.user.id,
            updated_at: now,
          })
          .where("id", "=", formRow.id)
          .execute();
        await this.audit(trx, caller, "form.publish", formRow.id, null);
      }
      return { replay: null };
    });
    if (reserved.replay) return reserved.replay;
    return this.finishIdempotency(
      caller,
      meta,
      await this.forms.version(caller, key, version),
      null,
    );
  }

  async archiveFormVersion(
    caller: Caller,
    key: string,
    version: string,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.form.publish");
    await this.database.transaction(async (trx) => {
      const formRow = await this.requireForm(trx, caller.tenantId, key);
      const row = await this.requireFormVersion(trx, caller.tenantId, formRow.id, version);
      if (row.status === "archived") return;
      await trx
        .updateTable("workflow_form_versions")
        .set({ status: "archived", updated_at: new Date() })
        .where("tenant_id", "=", caller.tenantId)
        .where("id", "=", row.id)
        .execute();
      if (formRow.current_version_id === row.id) {
        await trx
          .updateTable("workflow_forms")
          .set({ status: "archived", current_version_id: null, updated_at: new Date() })
          .where("id", "=", formRow.id)
          .execute();
      }
      await this.audit(trx, caller, "form.archive", formRow.id, null);
    });
    return this.forms.version(caller, key, version);
  }

  private definitionInput(body: unknown): DraftInput<WorkflowDefinition> {
    const input = asRecord(body);
    const document = input.definition as WorkflowDefinition | undefined;
    if (!document || typeof document !== "object") {
      throw ApiError.badRequest("definition is required");
    }
    return { document, changelog: optionalChangelog(body) };
  }

  private formInput(body: unknown): DraftInput<WorkflowForm> {
    const input = asRecord(body);
    const document = input.form as WorkflowForm | undefined;
    if (!document || typeof document !== "object") {
      throw ApiError.badRequest("form is required");
    }
    return { document, changelog: optionalChangelog(body) };
  }

  private async requireDefinition(
    db: Kysely<Database>,
    tenantId: string,
    key: string,
  ) {
    const row = await db
      .selectFrom("workflow_definitions")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("key", "=", key)
      .executeTakeFirst();
    if (!row) throw ApiError.notFound(`Definition '${key}' not found`);
    return row;
  }

  private async requireVersion(
    db: Kysely<Database>,
    tenantId: string,
    definitionId: string,
    version: string,
  ): Promise<Row<WorkflowDefinitionVersionTable>> {
    const row = await db
      .selectFrom("workflow_definition_versions")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("definition_id", "=", definitionId)
      .where("version", "=", version)
      .executeTakeFirst();
    if (!row) throw ApiError.notFound(`Definition version '${version}' not found`);
    return row;
  }

  private async requireForm(
    db: Kysely<Database>,
    tenantId: string,
    key: string,
  ) {
    const row = await db
      .selectFrom("workflow_forms")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("key", "=", key)
      .executeTakeFirst();
    if (!row) throw ApiError.notFound(`Form '${key}' not found`);
    return row;
  }

  private async requireFormVersion(
    db: Kysely<Database>,
    tenantId: string,
    formId: string,
    version: string,
  ): Promise<Row<WorkflowFormVersionTable>> {
    const row = await db
      .selectFrom("workflow_form_versions")
      .selectAll()
      .where("tenant_id", "=", tenantId)
      .where("form_id", "=", formId)
      .where("version", "=", version)
      .executeTakeFirst();
    if (!row) throw ApiError.notFound(`Form version '${version}' not found`);
    return row;
  }

  private async resolveFormVersion(
    trx: Transaction<Database>,
    tenantId: string,
    key: string,
    version: string,
  ) {
    const formRow = await trx
      .selectFrom("workflow_forms")
      .select("id")
      .where("tenant_id", "=", tenantId)
      .where("key", "=", key)
      .executeTakeFirst();
    if (!formRow) {
      throw ApiError.unprocessable("FORM_NOT_FOUND", `Form '${key}' does not exist`);
    }
    const versionRow = await trx
      .selectFrom("workflow_form_versions")
      .select("id")
      .where("tenant_id", "=", tenantId)
      .where("form_id", "=", formRow.id)
      .where("version", "=", version)
      .where("status", "=", "published")
      .executeTakeFirst();
    if (!versionRow) {
      throw ApiError.unprocessable(
        "FORM_NOT_PUBLISHED",
        `Form '${key}@${version}' is not published`,
      );
    }
    return versionRow;
  }

  private async audit(
    trx: Transaction<Database>,
    caller: Caller,
    action: string,
    resourceId: string,
    requestId: string | null,
  ): Promise<void> {
    const { recordAudit } = await import("./audit");
    await recordAudit(trx, {
      tenantId: caller.tenantId,
      actorId: caller.user.id,
      action,
      resourceType: "workflow_definition",
      resourceId,
      requestId,
    });
  }
}

function requireRevision(ifMatch: string | undefined): number {
  if (!ifMatch) {
    throw new ApiError(428, "PRECONDITION_REQUIRED", "If-Match is required for draft updates");
  }
  const match = /^(?:W\/)?"?(\d+)"?$/.exec(ifMatch.trim());
  if (!match) {
    throw new ApiError(412, "PRECONDITION_FAILED", "If-Match must contain the draft revision");
  }
  return Number(match[1]);
}

function optionalChangelog(body: unknown): string | null {
  const value = asRecord(body).changelog;
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw ApiError.badRequest("changelog must be a string");
  return value.length > 2000 ? value.slice(0, 2000) : value;
}
