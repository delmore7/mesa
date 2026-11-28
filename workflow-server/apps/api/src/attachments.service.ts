import { Injectable } from "@nestjs/common";
import { createHash } from "node:crypto";
import { uuidv7 } from "@workflow/persistence";
import { AccessService, type Caller } from "./access.service";
import { recordAudit } from "./audit";
import { ApiError } from "./common/errors";
import { decodeCursor, nextCursor, readLimit } from "./common/pagination";
import { ConfigService } from "./config";
import { DatabaseService } from "./database.service";
import type { ServiceResult } from "./instances.service";
import { LocalStorage } from "./storage/local-storage";
import type { ObjectStorage } from "./storage/object-storage";
import { ObjectStorageService } from "./storage/object-storage.service";

export interface AttachmentMeta {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  createdAt: string;
}

@Injectable()
export class AttachmentsService {
  private readonly storage: ObjectStorage;
  /** Filesystem driver, also used to read objects uploaded before an S3 switch. */
  private readonly localFallback: LocalStorage;

  constructor(
    private readonly database: DatabaseService,
    private readonly access: AccessService,
    private readonly config: ConfigService,
    objectStorage: ObjectStorageService,
  ) {
    this.storage = objectStorage.storage;
    this.localFallback = new LocalStorage(config.attachmentsDir);
  }

  async upload(
    caller: Caller,
    name: string | undefined,
    mimeType: string | undefined,
    body: unknown,
    instanceId: string | undefined,
    fieldId?: string,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.attachment.write");
    if (!Buffer.isBuffer(body) || body.length === 0) {
      throw ApiError.badRequest("attachment body is required");
    }
    if (body.length > this.config.attachmentsMaxBytes) {
      throw ApiError.badRequest(
        `attachment exceeds ${this.config.attachmentsMaxBytes} bytes`,
      );
    }
    const safeName = sanitizeName(name);
    if (!safeName) throw ApiError.badRequest("attachment name is required");
    if (!instanceId) throw ApiError.badRequest("instanceId is required");
    const instance = await this.database.db
      .selectFrom("workflow_instances")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .where("id", "=", instanceId)
      .executeTakeFirst();
    if (!instance) throw ApiError.notFound("Instance not found");
    await this.access.assertInstanceVisible(caller, instance);
    if (instance.status !== "running") {
      throw ApiError.conflict(
        "INSTANCE_CLOSED",
        "Attachments can only be added while the instance is running",
      );
    }
    const mime = (mimeType ?? "application/octet-stream").split(";")[0]!.trim();
    if (!/^[\w.+-]+\/[\w.+-]+$/.test(mime)) {
      throw ApiError.badRequest("invalid attachment content type");
    }

    const id = uuidv7();
    const storageKey = `${caller.tenantId}/${id}`;
    try {
      await this.storage.put(storageKey, body, mime);
    } catch (error) {
      throw new ApiError(
        503,
        "ATTACHMENT_STORAGE_UNAVAILABLE",
        `Attachment storage is unavailable: ${(error as Error).message}`,
      );
    }

    const now = new Date();
    const row = await this.database.db
      .insertInto("workflow_attachments")
      .values({
        id,
        tenant_id: caller.tenantId,
        instance_id: instanceId,
        field_id: fieldId ?? null,
        file_name: safeName,
        mime_type: mime,
        size_bytes: body.length,
        checksum: createHash("sha256").update(body).digest("hex"),
        storage_key: storageKey,
        storage_kind: this.storage.kind,
        uploaded_by: caller.user.id,
        created_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    return {
      status: 201,
      body: {
        id: row.id,
        name: row.file_name,
        mimeType: row.mime_type,
        size: Number(row.size_bytes),
        createdAt: now.toISOString(),
      } satisfies AttachmentMeta,
    };
  }

  async list(
    caller: Caller,
    instanceId: string | undefined,
    cursorRaw: unknown,
    limitRaw: unknown,
  ): Promise<ServiceResult> {
    this.access.require(caller, "workflow.attachment.read");
    if (!instanceId) throw ApiError.badRequest("instanceId is required");
    const limit = readLimit(limitRaw);
    const offset = decodeCursor(cursorRaw);
    const instance = await this.database.db
      .selectFrom("workflow_instances")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .where("id", "=", instanceId)
      .executeTakeFirst();
    if (!instance) throw ApiError.notFound("Instance not found");
    await this.access.assertInstanceVisible(caller, instance);

    const rows = await this.database.db
      .selectFrom("workflow_attachments")
      .leftJoin("workflow_users", (join) =>
        join
          .onRef("workflow_users.id", "=", "workflow_attachments.uploaded_by")
          .onRef("workflow_users.tenant_id", "=", "workflow_attachments.tenant_id"),
      )
      .select([
        "workflow_attachments.id as id",
        "workflow_attachments.instance_id as instance_id",
        "workflow_attachments.field_id as field_id",
        "workflow_attachments.file_name as file_name",
        "workflow_attachments.mime_type as mime_type",
        "workflow_attachments.size_bytes as size_bytes",
        "workflow_attachments.uploaded_by as uploaded_by",
        "workflow_attachments.created_at as created_at",
        "workflow_users.name as uploader_name",
      ])
      .where("workflow_attachments.tenant_id", "=", caller.tenantId)
      .where("workflow_attachments.instance_id", "=", instanceId)
      .orderBy("workflow_attachments.created_at", "desc")
      .orderBy("workflow_attachments.id", "desc")
      .limit(limit + 1)
      .offset(offset)
      .execute();

    const items = rows.slice(0, limit).map((row) => ({
      id: row.id,
      instanceId: row.instance_id,
      fieldId: row.field_id,
      name: row.file_name,
      mimeType: row.mime_type,
      size: Number(row.size_bytes),
      createdAt: new Date(row.created_at).toISOString(),
      uploader: { id: row.uploaded_by, name: row.uploader_name ?? null },
    }));
    return {
      status: 200,
      body: { items, nextCursor: nextCursor(offset, limit, rows.length) },
    };
  }

  async metadata(caller: Caller, id: string): Promise<ServiceResult> {
    return {
      status: 200,
      body: await this.metaOf(caller, id),
    };
  }

  async download(
    caller: Caller,
    id: string,
  ): Promise<{ buffer: Buffer; name: string; mimeType: string; size: number }> {
    const row = await this.rowOf(caller, id);
    const buffer = await this.readObject(row.storage_key, row.storage_kind);
    if (!buffer) throw ApiError.notFound("Attachment content is missing");
    return {
      buffer,
      name: row.file_name,
      mimeType: row.mime_type,
      size: Number(row.size_bytes),
    };
  }

  async remove(caller: Caller, id: string): Promise<ServiceResult> {
    this.access.require(caller, "workflow.attachment.write");
    const row = await this.rowOf(caller, id);
    const isUploader = row.uploaded_by === caller.user.id;
    if (!isUploader && !this.access.hasTenantScope(caller, "workflow.attachment")) {
      throw ApiError.forbidden("Only the uploader can delete this attachment");
    }
    const instance = await this.database.db
      .selectFrom("workflow_instances")
      .select(["status"])
      .where("tenant_id", "=", caller.tenantId)
      .where("id", "=", row.instance_id)
      .executeTakeFirst();
    if (instance && instance.status !== "running" && !isUploader) {
      throw ApiError.conflict(
        "INSTANCE_CLOSED",
        "Attachments on a finished instance can only be removed by the uploader",
      );
    }

    await this.removeObject(row.storage_key, row.storage_kind);
    await this.database.db
      .deleteFrom("workflow_attachments")
      .where("tenant_id", "=", caller.tenantId)
      .where("id", "=", id)
      .execute();
    await this.database.transaction((trx) =>
      recordAudit(trx, {
        tenantId: caller.tenantId,
        actorId: caller.user.id,
        action: "attachment.delete",
        resourceType: "workflow_attachment",
        resourceId: id,
        before: {
          instanceId: row.instance_id,
          fieldId: row.field_id,
          name: row.file_name,
          size: Number(row.size_bytes),
        },
      }),
    );
    return { status: 204, body: null };
  }

  /** Storage diagnostics surfaced by `/readyz`. */
  async storageStatus(): Promise<{
    kind: string;
    location: string;
    ok: boolean;
    message?: string;
  }> {
    try {
      await this.storage.check();
      return { kind: this.storage.kind, location: this.storage.location, ok: true };
    } catch (error) {
      return {
        kind: this.storage.kind,
        location: this.storage.location,
        ok: false,
        message: (error as Error).message,
      };
    }
  }

  private async metaOf(caller: Caller, id: string): Promise<AttachmentMeta> {
    const row = await this.rowOf(caller, id);
    return {
      id: row.id,
      name: row.file_name,
      mimeType: row.mime_type,
      size: Number(row.size_bytes),
      createdAt: new Date(row.created_at).toISOString(),
    };
  }

  private async rowOf(caller: Caller, id: string) {
    this.access.require(caller, "workflow.attachment.read");
    const row = await this.database.db
      .selectFrom("workflow_attachments")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) throw ApiError.notFound("Attachment not found");
    await this.assertVisible(caller, row.instance_id);
    return row;
  }

  private async readObject(key: string, kind: string): Promise<Buffer | null> {
    // Try the recorded driver first, then the other one: an instance may
    // predate an ATTACHMENT_STORAGE switch.
    const drivers: ObjectStorage[] =
      kind === this.storage.kind
        ? [this.storage, this.localFallback]
        : [this.localFallback, this.storage];
    for (const driver of drivers) {
      try {
        return await driver.get(key);
      } catch {
        continue;
      }
    }
    return null;
  }

  private async removeObject(key: string, kind: string): Promise<void> {
    const driver = kind === this.storage.kind ? this.storage : this.localFallback;
    try {
      await driver.remove(key);
    } catch {
      // A missing binary must not block metadata cleanup.
    }
  }

  private async assertVisible(caller: Caller, instanceId: string | null): Promise<void> {
    if (!instanceId) return;
    const instance = await this.database.db
      .selectFrom("workflow_instances")
      .selectAll()
      .where("tenant_id", "=", caller.tenantId)
      .where("id", "=", instanceId)
      .executeTakeFirst();
    if (!instance) throw ApiError.notFound("Attachment not found");
    await this.access.assertInstanceVisible(caller, instance);
  }
}

function sanitizeName(name: string | undefined): string {
  const base = (name ?? "").split(/[\\/]/).pop()?.trim() ?? "";
  return base.slice(0, 200).replace(/[\u0000-\u001f]/g, "");
}
