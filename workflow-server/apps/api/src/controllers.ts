import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import { sql } from "kysely";
import type { FastifyReply, FastifyRequest } from "fastify";
import { AccessService, type Caller } from "./access.service";
import { CurrentCaller, Public } from "./auth.decorators";
import { ApiError } from "./common/errors";
import { asRecord } from "./common/serialization";
import { CalendarService } from "./calendar.service";
import { ConfigService } from "./config";
import { DelegationService } from "./delegation.service";
import { DirectoryService } from "./directory.service";
import { AdminDirectoryService } from "./admin-directory.service";
import { DevLoginService } from "./dev-login.service";
import { ProviderConfigService, type ProviderKind } from "./provider-config.service";
import type { ServiceResult } from "./instances.service";
import { OutboxWorkerService } from "./outbox-worker.service";
import { TimerWorkerService } from "./timer-worker.service";
import { ExpressionsService } from "./expressions.service";
import { decodeCursor, nextCursor, readLimit } from "./common/pagination";
import { DatabaseService } from "./database.service";
import { DefinitionsService, FormsService } from "./definitions.service";
import { DictionariesService } from "./dictionaries.service";
import { InstanceDraftsService } from "./instance-drafts.service";
import { InstanceArchiveService } from "./instance-archive.service";
import { TriggersService } from "./triggers.service";
import { ActionsService } from "./actions.service";
import { AttachmentsService } from "./attachments.service";
import { AuditService } from "./audit.service";
import { MetricsService } from "./metrics.service";
import { AuthoringService } from "./authoring.service";
import { InstancesService, type RequestMeta } from "./instances.service";
import { NotificationChannelService } from "./notification-channel.service";
import { NotificationsService } from "./notifications.service";
import { orgUnitRef, roleSummary } from "./mappers";

function meta(request: FastifyRequest, idempotencyKey?: string): RequestMeta {
  return { requestId: request.id, idempotencyKey };
}

@Controller()
export class HealthController {
  constructor(
    private readonly config: ConfigService,
    private readonly database: DatabaseService,
    private readonly attachments: AttachmentsService,
  ) {}

  @Public()
  @Get("healthz")
  health() {
    return {
      status: "ok",
      version: this.config.version,
      uptimeSeconds: Math.floor(process.uptime()),
      attachments: {
        storage: this.config.attachmentsStorage,
      },
    };
  }

  @Public()
  @Get("readyz")
  async ready(): Promise<ServiceResult> {
    const checks: Array<{
      name: string;
      status: "ok" | "failed";
      latencyMs?: number;
      message?: string | null;
    }> = [];
    const startedAt = Date.now();
    try {
      await sql`select 1`.execute(this.database.db);
      checks.push({ name: "postgres", status: "ok", latencyMs: Date.now() - startedAt });
    } catch (error) {
      checks.push({
        name: "postgres",
        status: "failed",
        latencyMs: Date.now() - startedAt,
        message: (error as Error).message,
      });
    }
    const storageStartedAt = Date.now();
    const storage = await this.attachments.storageStatus();
    checks.push({
      name: `attachments:${storage.kind}`,
      status: storage.ok ? "ok" : ("failed" as const),
      latencyMs: Date.now() - storageStartedAt,
      message: storage.ok ? null : (storage.message ?? null),
    });
    const ready = checks.every((check) => check.status === "ok");
    return {
      status: ready ? 200 : 503,
      body: { status: ready ? "ready" : "not-ready", checks },
    };
  }
}

@Controller("v1/me")
export class MeController {
  constructor(private readonly access: AccessService) {}

  @Get()
  me(@CurrentCaller() caller: Caller) {
    return {
      subject: caller.user.id,
      tenantId: caller.tenantId,
      name: caller.user.name,
      email: caller.user.email,
      phone: caller.user.mobile,
      avatarUrl: caller.user.avatarUrl,
      roles: caller.user.roles.map(roleSummary),
      orgUnits: caller.user.orgUnits.map(orgUnitRef),
      provider: "local",
      attributes: caller.user.attributes,
    };
  }

  @Get("permissions")
  permissions(@CurrentCaller() caller: Caller) {
    return {
      subject: caller.user.id,
      tenantId: caller.tenantId,
      permissions: [...caller.permissions].sort(),
      dataScopes: [...caller.scopes.entries()]
        .map(([resource, scope]) => ({ resource, scope }))
        .sort((left, right) => left.resource.localeCompare(right.resource)),
      roles: caller.user.roles.map(roleSummary),
    };
  }
}

@Controller("v1/directory")
export class DirectoryController {
  constructor(
    private readonly directory: DirectoryService,
    private readonly access: AccessService,
  ) {}

  @Get("users")
  async users(
    @CurrentCaller() caller: Caller,
    @Query() query: Record<string, unknown>,
  ) {
    this.access.require(caller, "workflow.directory.read");
    const limit = readLimit(query.limit);
    const offset = decodeCursor(query.cursor);
    const ids = typeof query.ids === "string" && query.ids.length > 0
      ? query.ids.split(",").map((id) => id.trim()).filter(Boolean)
      : undefined;
    const roleId = typeof query.roleId === "string" ? query.roleId : undefined;
    const orgUnitId = typeof query.orgUnitId === "string" ? query.orgUnitId : undefined;
    const search = typeof query.q === "string" && query.q.length > 0 ? query.q : undefined;

    let users;
    if (ids) {
      users = await this.directory.listUsersByIds(caller.tenantId, ids);
    } else if (roleId) {
      const role = (await this.directory.listRoles(caller.tenantId)).find(
        (item) => item.id === roleId,
      );
      if (!role) throw ApiError.notFound("Role not found");
      users = await this.directory.listUsersByRole(caller.tenantId, role.code);
    } else if (orgUnitId) {
      users = await this.directory.listUsersByOrgUnit(caller.tenantId, orgUnitId, true);
    } else {
      users = await this.directory.searchUsers(caller.tenantId, search, limit + 1, offset);
    }

    const page = users.slice(offset, offset + limit);
    return {
      status: 200,
      body: {
        items: page.map((user) => ({
          id: user.id,
          username: user.username,
          name: user.name,
          email: user.email,
          phone: user.mobile,
          avatarUrl: user.avatarUrl,
          status: user.status,
          roles: user.roles.map(roleSummary),
          orgUnits: user.orgUnits.map(orgUnitRef),
          attributes: user.attributes,
        })),
        nextCursor: nextCursor(offset, limit, users.length),
      },
    };
  }

  @Get("users/:id")
  async user(@CurrentCaller() caller: Caller, @Param("id") id: string) {
    this.access.require(caller, "workflow.directory.read");
    const user = await this.directory.getUser(caller.tenantId, id);
    if (!user) throw ApiError.notFound("User not found");
    return {
      status: 200,
      body: {
        id: user.id,
        username: user.username,
        name: user.name,
        email: user.email,
        phone: user.mobile,
        avatarUrl: user.avatarUrl,
        status: user.status,
        roles: user.roles.map(roleSummary),
        orgUnits: user.orgUnits.map(orgUnitRef),
        attributes: user.attributes,
      },
    };
  }

  @Get("roles")
  async roles(@CurrentCaller() caller: Caller, @Query() query: Record<string, unknown>) {
    this.access.require(caller, "workflow.directory.read");
    const limit = readLimit(query.limit);
    const offset = decodeCursor(query.cursor);
    const roles = await this.directory.listRoles(caller.tenantId);
    return {
      status: 200,
      body: {
        items: roles.slice(offset, offset + limit).map(roleSummary),
        nextCursor: nextCursor(offset, limit, roles.length),
      },
    };
  }

  @Get("org-units/tree")
  async orgUnitTree(@CurrentCaller() caller: Caller) {
    this.access.require(caller, "workflow.directory.read");
    return {
      status: 200,
      body: { items: await this.directory.listOrgUnitTree(caller.tenantId) },
    };
  }

  @Get("org-units")
  async orgUnits(@CurrentCaller() caller: Caller, @Query() query: Record<string, unknown>) {
    this.access.require(caller, "workflow.directory.read");
    const limit = readLimit(query.limit);
    const offset = decodeCursor(query.cursor);
    const parentId = typeof query.parentId === "string" ? query.parentId : undefined;
    let units = await this.directory.listOrgUnits(caller.tenantId);
    if (parentId) units = units.filter((unit) => unit.parentId === parentId);
    return {
      status: 200,
      body: {
        items: units.slice(offset, offset + limit),
        nextCursor: nextCursor(offset, limit, units.length),
      },
    };
  }
}

@Controller("v1/admin/directory")
export class DirectoryAdminController {
  constructor(
    private readonly access: AccessService,
    private readonly adminDirectory: AdminDirectoryService,
  ) {}

  @Get("users")
  listUsers(@CurrentCaller() caller: Caller) {
    this.access.require(caller, "workflow.directory.write");
    return this.adminDirectory.listUsers(caller.tenantId);
  }

  @Post("users")
  @HttpCode(201)
  createUser(@CurrentCaller() caller: Caller, @Body() body: unknown) {
    this.access.require(caller, "workflow.directory.write");
    return this.adminDirectory.createUser(caller, body);
  }

  @Put("users/:id")
  updateUser(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    this.access.require(caller, "workflow.directory.write");
    return this.adminDirectory.updateUser(caller, id, body);
  }

  @Delete("users/:id")
  @HttpCode(204)
  async removeUser(@CurrentCaller() caller: Caller, @Param("id") id: string) {
    this.access.require(caller, "workflow.directory.write");
    await this.adminDirectory.deleteUser(caller, id);
    return { status: 204, body: null };
  }

  @Put("users/:id/roles")
  assignRoles(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    this.access.require(caller, "workflow.directory.write");
    return this.adminDirectory.assignUserRoles(caller, id, body);
  }

  @Get("roles")
  listRoles(@CurrentCaller() caller: Caller) {
    this.access.require(caller, "workflow.directory.write");
    return this.adminDirectory.listRoles(caller.tenantId);
  }

  @Post("roles")
  @HttpCode(201)
  createRole(@CurrentCaller() caller: Caller, @Body() body: unknown) {
    this.access.require(caller, "workflow.directory.write");
    return this.adminDirectory.createRole(caller, body);
  }

  @Put("roles/:id")
  updateRole(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    this.access.require(caller, "workflow.directory.write");
    return this.adminDirectory.updateRole(caller, id, body);
  }

  @Delete("roles/:id")
  @HttpCode(204)
  async removeRole(@CurrentCaller() caller: Caller, @Param("id") id: string) {
    this.access.require(caller, "workflow.directory.write");
    await this.adminDirectory.deleteRole(caller, id);
    return { status: 204, body: null };
  }
}

@Controller("v1/admin/outbox")
export class OutboxController {
  constructor(
    private readonly access: AccessService,
    private readonly outbox: OutboxWorkerService,
  ) {}

  @Post(":id/requeue")
  requeue(@CurrentCaller() caller: Caller, @Param("id") id: string) {
    this.access.require(caller, "workflow.provider.write");
    return this.outbox.requeue(id);
  }

  @Get()
  stats(@CurrentCaller() caller: Caller) {
    this.access.require(caller, "workflow.provider.read");
    return this.outbox.stats();
  }

  @Post("drain")
  @HttpCode(200)
  drain(@CurrentCaller() caller: Caller) {
    this.access.require(caller, "workflow.provider.write");
    return this.outbox.drain();
  }
}

@Controller("v1/admin/timers")
export class TimersController {
  constructor(
    private readonly access: AccessService,
    private readonly timers: TimerWorkerService,
  ) {}

  @Get()
  stats(@CurrentCaller() caller: Caller) {
    this.access.require(caller, "workflow.provider.read");
    return this.timers.stats();
  }

  @Post("drain")
  @HttpCode(200)
  drain(@CurrentCaller() caller: Caller) {
    this.access.require(caller, "workflow.provider.write");
    return this.timers.drain();
  }
}

@Controller("v1/attachments")
export class AttachmentsController {
  constructor(
    private readonly access: AccessService,
    private readonly attachments: AttachmentsService,
  ) {}

  @Post()
  upload(
    @CurrentCaller() caller: Caller,
    @Req() request: FastifyRequest,
    @Query() query: Record<string, unknown>,
  ) {
    return this.attachments.upload(
      caller,
      typeof query.name === "string" ? query.name : undefined,
      typeof query.mime === "string" ? query.mime : request.headers["content-type"],
      request.body,
      typeof query.instanceId === "string" ? query.instanceId : undefined,
      typeof query.fieldId === "string" ? query.fieldId : undefined,
    );
  }

  @Get()
  list(
    @CurrentCaller() caller: Caller,
    @Query() query: Record<string, unknown>,
  ) {
    return this.attachments.list(
      caller,
      typeof query.instanceId === "string" ? query.instanceId : undefined,
      query.cursor,
      query.limit,
    );
  }

  @Get(":id/meta")
  metadata(@CurrentCaller() caller: Caller, @Param("id") id: string) {
    return this.attachments.metadata(caller, id);
  }

  @Get(":id")
  async download(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Res({ passthrough: true }) response: FastifyReply,
  ) {
    const file = await this.attachments.download(caller, id);
    response.header("content-type", file.mimeType);
    response.header("content-length", String(file.size));
    response.header(
      "content-disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    );
    return file.buffer;
  }

  @Delete(":id")
  @HttpCode(204)
  remove(@CurrentCaller() caller: Caller, @Param("id") id: string) {
    return this.attachments.remove(caller, id);
  }
}

@Controller("v1/admin/metrics")
export class MetricsController {
  constructor(
    private readonly access: AccessService,
    private readonly metrics: MetricsService,
  ) {}

  @Get("nodes")
  nodes(@CurrentCaller() caller: Caller, @Query() query: Record<string, unknown>) {
    this.access.require(caller, "workflow.provider.read");
    return this.metrics.nodeMetrics(caller, query);
  }

  @Get()
  overview(@CurrentCaller() caller: Caller) {
    this.access.require(caller, "workflow.provider.read");
    return this.metrics.overview(caller);
  }
}

@Controller("v1/admin/audit-events")
export class AuditController {
  constructor(
    private readonly access: AccessService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  list(@CurrentCaller() caller: Caller, @Query() query: Record<string, unknown>) {
    return this.audit.list(caller, query);
  }

  @Post("archive")
  @HttpCode(200)
  archive(@CurrentCaller() caller: Caller, @Body() body: unknown) {
    this.access.require(caller, "workflow.audit.archive");
    const input = asRecord(body);
    return this.audit.archive(caller, Number(input.beforeDays ?? 180));
  }
}

@Controller("v1/admin/providers")
export class ProvidersController {
  constructor(
    private readonly access: AccessService,
    private readonly providers: ProviderConfigService,
  ) {}

  @Get()
  list(@CurrentCaller() caller: Caller) {
    this.access.require(caller, "workflow.provider.read");
    return this.providers.list(caller.tenantId);
  }

  @Put(":kind")
  update(
    @CurrentCaller() caller: Caller,
    @Param("kind") kind: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    this.access.require(caller, "workflow.provider.write");
    return this.providers.upsert(
      caller.tenantId,
      requireProviderKind(kind),
      body,
      caller.user.id,
      meta(request, idempotencyKey),
    );
  }

  @Post(":kind/test")
  @HttpCode(200)
  test(@CurrentCaller() caller: Caller, @Param("kind") kind: string) {
    this.access.require(caller, "workflow.provider.test");
    return this.providers.test(caller.tenantId, requireProviderKind(kind), caller.user.id);
  }
}

@Controller("v1/admin/notification-channels")
export class NotificationChannelsController {
  constructor(
    private readonly access: AccessService,
    private readonly channels: NotificationChannelService,
  ) {}

  @Get()
  list(@CurrentCaller() caller: Caller) {
    this.access.require(caller, "workflow.provider.read");
    return this.channels.list(caller.tenantId);
  }

  @Post()
  @HttpCode(201)
  create(@CurrentCaller() caller: Caller, @Body() body: unknown) {
    this.access.require(caller, "workflow.provider.write");
    return this.channels.create(caller.tenantId, body);
  }

  @Put(":id")
  update(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    this.access.require(caller, "workflow.provider.write");
    return this.channels.update(caller.tenantId, id, body);
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@CurrentCaller() caller: Caller, @Param("id") id: string) {
    this.access.require(caller, "workflow.provider.write");
    await this.channels.remove(caller.tenantId, id);
    return { status: 204, body: null };
  }

  @Post(":id/test")
  @HttpCode(200)
  test(@CurrentCaller() caller: Caller, @Param("id") id: string) {
    this.access.require(caller, "workflow.provider.write");
    return this.channels.test(caller.tenantId, id);
  }
}

@Controller("v1/notifications")
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  list(@CurrentCaller() caller: Caller) {
    return this.notifications.list(caller);
  }
}

@Controller("v1/definitions")
export class DefinitionsController {
  constructor(
    private readonly definitions: DefinitionsService,
    private readonly authoring: AuthoringService,
  ) {}

  @Post()
  create(
    @CurrentCaller() caller: Caller,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
  ) {
    return this.authoring.createDefinition(caller, body, meta(request, idempotencyKey));
  }

  @Get()
  list(@CurrentCaller() caller: Caller, @Query() query: Record<string, unknown>) {
    return this.definitions.list(caller, query);
  }

  @Get(":key")
  get(@CurrentCaller() caller: Caller, @Param("key") key: string) {
    return this.definitions.get(caller, key);
  }

  @Get(":key/versions")
  versions(
    @CurrentCaller() caller: Caller,
    @Param("key") key: string,
    @Query() query: Record<string, unknown>,
  ) {
    return this.definitions.versions(caller, key, query);
  }

  @Get(":key/versions/:version")
  version(
    @CurrentCaller() caller: Caller,
    @Param("key") key: string,
    @Param("version") version: string,
  ) {
    return this.definitions.version(caller, key, version);
  }

  @Post(":key/versions")
  @HttpCode(201)
  createVersion(
    @CurrentCaller() caller: Caller,
    @Param("key") key: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
  ) {
    return this.authoring.createDefinitionVersion(caller, key, body, meta(request, idempotencyKey));
  }

  @Put(":key/versions/:version")
  @HttpCode(200)
  updateDraft(
    @CurrentCaller() caller: Caller,
    @Param("key") key: string,
    @Param("version") version: string,
    @Body() body: unknown,
    @Headers("if-match") ifMatch: string | undefined,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.authoring.updateDefinitionDraft(caller, key, version, body, ifMatch, meta(request, idempotencyKey));
  }

  @Delete(":key/versions/:version")
  @HttpCode(204)
  deleteDraft(
    @CurrentCaller() caller: Caller,
    @Param("key") key: string,
    @Param("version") version: string,
    @Headers("if-match") ifMatch: string | undefined,
  ) {
    return this.authoring.deleteDefinitionDraft(caller, key, version, ifMatch);
  }

  @Post(":key/versions/:version/validate")
  @HttpCode(200)
  validateVersion(
    @CurrentCaller() caller: Caller,
    @Param("key") key: string,
    @Param("version") version: string,
  ) {
    return this.authoring.validateDefinitionVersion(caller, key, version);
  }

  @Post(":key/versions/:version/publish")
  @HttpCode(200)
  publishVersion(
    @CurrentCaller() caller: Caller,
    @Param("key") key: string,
    @Param("version") version: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.authoring.publishDefinitionVersion(caller, key, version, body, meta(request, idempotencyKey));
  }

  @Post(":key/versions/:version/deprecate")
  @HttpCode(200)
  deprecateVersion(
    @CurrentCaller() caller: Caller,
    @Param("key") key: string,
    @Param("version") version: string,
  ) {
    return this.authoring.deprecateDefinitionVersion(caller, key, version);
  }

  @Post(":key/versions/:version/archive")
  @HttpCode(200)
  archiveVersion(
    @CurrentCaller() caller: Caller,
    @Param("key") key: string,
    @Param("version") version: string,
  ) {
    return this.authoring.archiveDefinitionVersion(caller, key, version);
  }
}

@Controller("v1/forms")
export class FormsController {
  constructor(
    private readonly forms: FormsService,
    private readonly authoring: AuthoringService,
  ) {}

  @Post()
  create(
    @CurrentCaller() caller: Caller,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
  ) {
    return this.authoring.createForm(caller, body, meta(request, idempotencyKey));
  }

  @Get()
  list(@CurrentCaller() caller: Caller, @Query() query: Record<string, unknown>) {
    return this.forms.list(caller, query);
  }

  @Get(":key")
  get(@CurrentCaller() caller: Caller, @Param("key") key: string) {
    return this.forms.get(caller, key);
  }

  @Get(":key/versions")
  versions(
    @CurrentCaller() caller: Caller,
    @Param("key") key: string,
    @Query() query: Record<string, unknown>,
  ) {
    return this.forms.versions(caller, key, query);
  }

  @Get(":key/versions/:version")
  version(
    @CurrentCaller() caller: Caller,
    @Param("key") key: string,
    @Param("version") version: string,
  ) {
    return this.forms.version(caller, key, version);
  }

  @Post(":key/versions")
  @HttpCode(201)
  createVersion(
    @CurrentCaller() caller: Caller,
    @Param("key") key: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
  ) {
    return this.authoring.createFormVersion(caller, key, body, meta(request, idempotencyKey));
  }

  @Put(":key/versions/:version")
  @HttpCode(200)
  updateDraft(
    @CurrentCaller() caller: Caller,
    @Param("key") key: string,
    @Param("version") version: string,
    @Body() body: unknown,
    @Headers("if-match") ifMatch: string | undefined,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.authoring.updateFormDraft(caller, key, version, body, ifMatch, meta(request, idempotencyKey));
  }

  @Delete(":key/versions/:version")
  @HttpCode(204)
  deleteDraft(
    @CurrentCaller() caller: Caller,
    @Param("key") key: string,
    @Param("version") version: string,
    @Headers("if-match") ifMatch: string | undefined,
  ) {
    return this.authoring.deleteFormDraft(caller, key, version, ifMatch);
  }

  @Post(":key/versions/:version/validate")
  @HttpCode(200)
  validateVersion(
    @CurrentCaller() caller: Caller,
    @Param("key") key: string,
    @Param("version") version: string,
  ) {
    return this.authoring.validateFormVersion(caller, key, version);
  }

  @Post(":key/versions/:version/publish")
  @HttpCode(200)
  publishVersion(
    @CurrentCaller() caller: Caller,
    @Param("key") key: string,
    @Param("version") version: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.authoring.publishFormVersion(caller, key, version, body, meta(request, idempotencyKey));
  }

  @Post(":key/versions/:version/archive")
  @HttpCode(200)
  archiveVersion(
    @CurrentCaller() caller: Caller,
    @Param("key") key: string,
    @Param("version") version: string,
  ) {
    return this.authoring.archiveFormVersion(caller, key, version);
  }
}

@Controller("v1/dictionaries")
export class DictionariesController {
  constructor(private readonly dictionaries: DictionariesService) {}

  @Get()
  list(@CurrentCaller() caller: Caller, @Query() query: Record<string, unknown>) {
    return this.dictionaries.list(caller, query);
  }

  @Get(":code")
  get(@CurrentCaller() caller: Caller, @Param("code") code: string) {
    return this.dictionaries.get(caller, code);
  }

  @Get(":code/items")
  items(
    @CurrentCaller() caller: Caller,
    @Param("code") code: string,
    @Query() query: Record<string, unknown>,
  ) {
    return this.dictionaries.items(caller, code, query);
  }
}

@Controller("v1/admin/dictionaries")
export class DictionariesAdminController {
  constructor(
    private readonly access: AccessService,
    private readonly dictionaries: DictionariesService,
  ) {}

  @Post()
  create(
    @CurrentCaller() caller: Caller,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
  ) {
    this.access.require(caller, "workflow.dictionary.write");
    return this.dictionaries.create(caller, body, meta(request, idempotencyKey));
  }

  @Put(":code")
  update(
    @CurrentCaller() caller: Caller,
    @Param("code") code: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
  ) {
    this.access.require(caller, "workflow.dictionary.write");
    return this.dictionaries.update(caller, code, body, meta(request, idempotencyKey));
  }

  @Delete(":code")
  async remove(@CurrentCaller() caller: Caller, @Param("code") code: string) {
    this.access.require(caller, "workflow.dictionary.write");
    return this.dictionaries.remove(caller, code);
  }

  @Post(":code/items")
  createItem(
    @CurrentCaller() caller: Caller,
    @Param("code") code: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
  ) {
    this.access.require(caller, "workflow.dictionary.write");
    return this.dictionaries.createItem(caller, code, body, meta(request, idempotencyKey));
  }

  @Put(":code/items/:itemKey")
  updateItem(
    @CurrentCaller() caller: Caller,
    @Param("code") code: string,
    @Param("itemKey") itemKey: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
  ) {
    this.access.require(caller, "workflow.dictionary.write");
    return this.dictionaries.updateItem(caller, code, itemKey, body, meta(request, idempotencyKey));
  }

  @Delete(":code/items/:itemKey")
  removeItem(@CurrentCaller() caller: Caller, @Param("code") code: string, @Param("itemKey") itemKey: string) {
    this.access.require(caller, "workflow.dictionary.write");
    return this.dictionaries.removeItem(caller, code, itemKey);
  }
}

@Controller("v1/instances")
export class InstancesController {
  constructor(
    private readonly instances: InstancesService,
    private readonly actions: ActionsService,
  ) {}

  @Post()
  async start(
    @CurrentCaller() caller: Caller,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.instances.start(caller, body, meta(request, idempotencyKey));
  }

  @Get()
  list(@CurrentCaller() caller: Caller, @Query() query: Record<string, unknown>) {
    return this.instances.list(caller, query);
  }

  @Get(":id")
  detail(@CurrentCaller() caller: Caller, @Param("id") id: string) {
    return this.instances.detail(caller, id);
  }

  @Get(":id/form")
  form(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Query("taskId") taskId?: string,
  ) {
    return this.instances.form(caller, id, taskId);
  }

  @Get(":id/tasks")
  tasks(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Query() query: Record<string, unknown>,
  ) {
    return this.instances.instanceTasks(caller, id, query);
  }

  @Get(":id/timeline")
  timeline(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Query() query: Record<string, unknown>,
  ) {
    return this.instances.timeline(caller, id, query);
  }

  @Get(":id/cc")
  cc(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Query() query: Record<string, unknown>,
  ) {
    return this.instances.cc(caller, id, query);
  }

  @Post("batch-terminate")
  async batchTerminate(
    @CurrentCaller() caller: Caller,
    @Body() body: unknown,
  ) {
    return this.instances.batchTerminate(caller, body);
  }

  @Post(":id/terminate")
  async terminate(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.instances.terminate(caller, id, body, meta(request, idempotencyKey));
  }

  @Post(":id/suspend")
  async suspend(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.instances.suspend(caller, id, body, meta(request, idempotencyKey));
  }

  @Post(":id/resume")
  async resume(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.instances.resume(caller, id, body, meta(request, idempotencyKey));
  }

  @Post(":id/migrate")
  async migrate(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.instances.migrate(caller, id, body, meta(request, idempotencyKey));
  }

  @Post(":id/messages")
  async deliverMessage(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.instances.deliverMessage(caller, id, body, meta(request, idempotencyKey));
  }

  @Post(":id/cc/read")
  @HttpCode(204)
  async ccRead(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.instances.markCcRead(caller, id, body, meta(request, idempotencyKey));
  }

  @Post(":id/actions/approve")
  @HttpCode(200)
  async approve(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.actions.approve(caller, id, body, meta(request, idempotencyKey));
  }

  @Post(":id/actions/reject")
  @HttpCode(200)
  async reject(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.actions.reject(caller, id, body, meta(request, idempotencyKey));
  }

  @Post(":id/actions/transfer")
  @HttpCode(200)
  async transfer(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.actions.transfer(caller, id, body, meta(request, idempotencyKey));
  }

  @Post(":id/actions/add-signatory")
  @HttpCode(200)
  async addSignatory(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.actions.addSignatory(caller, id, body, meta(request, idempotencyKey));
  }

  @Post(":id/actions/remove-signatory")
  @HttpCode(200)
  async removeSignatory(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.actions.removeSignatory(caller, id, body, meta(request, idempotencyKey));
  }

  @Post(":id/actions/withdraw-approval")
  @HttpCode(200)
  async withdrawApproval(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.actions.withdrawApproval(caller, id, body, meta(request, idempotencyKey));
  }

  @Post(":id/actions/urge")
  @HttpCode(204)
  async urge(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.actions.urge(caller, id, body, meta(request, idempotencyKey));
  }

  @Post(":id/comments")
  @HttpCode(201)
  async comment(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.actions.comment(caller, id, body, meta(request, idempotencyKey));
  }

  @Post(":id/actions/withdraw")
  @HttpCode(200)
  async withdraw(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.actions.withdraw(caller, id, body, meta(request, idempotencyKey));
  }

  @Post(":id/actions/cancel")
  @HttpCode(200)
  async cancel(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.actions.cancel(caller, id, body, meta(request, idempotencyKey));
  }
}

function ctrlRequireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw ApiError.badRequest(`${field} must be a non-empty string`);
  }
  return value;
}

function ctrlOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

@Controller("v1/messages")
export class MessagesController {
  constructor(private readonly instances: InstancesService) {}

  /** 全局消息路由：按 businessKey 定位等待实例投递（无需 instanceId）。 */
  @Post(":message")
  deliver(
    @CurrentCaller() caller: Caller,
    @Param("message") message: string,
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.instances.deliverMessageGlobal(caller, message, body, meta(request, idempotencyKey));
  }
}

@Controller("v1/me/delegations")
export class DelegationsController {
  constructor(private readonly delegations: DelegationService) {}

  @Get()
  list(@CurrentCaller() caller: Caller) {
    return this.delegations.listMine(caller.tenantId, caller.subject);
  }

  @Post()
  create(@CurrentCaller() caller: Caller, @Body() body: unknown) {
    const input = asRecord(body);
    return this.delegations.createMine(caller.tenantId, caller.subject, {
      agentId: ctrlRequireString(input.agentId, "agentId"),
      definitionKey: ctrlOptionalString(input.definitionKey) ?? null,
      startAt: ctrlRequireString(input.startAt, "startAt"),
      endAt: ctrlRequireString(input.endAt, "endAt"),
    });
  }

  @Delete(":id")
  async remove(@CurrentCaller() caller: Caller, @Param("id") id: string) {
    await this.delegations.deleteMine(caller.tenantId, caller.subject, id);
    return { id, deleted: true };
  }
}

@Controller("v1/admin/calendar")
export class CalendarAdminController {
  constructor(private readonly access: AccessService, private readonly calendar: CalendarService) {}

  @Get()
  list(@CurrentCaller() caller: Caller, @Query() query: Record<string, unknown>) {
    this.access.require(caller, "workflow.calendar.read");
    const year = Number(query.year ?? new Date().getUTCFullYear());
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      throw ApiError.badRequest("year must be a four-digit year");
    }
    return { year, days: this.calendar.listYear(caller.tenantId, year) };
  }

  @Put()
  async upsert(@CurrentCaller() caller: Caller, @Body() body: unknown) {
    this.access.require(caller, "workflow.calendar.write");
    const input = asRecord(body);
    const days = Array.isArray(input.days) ? input.days : null;
    if (!days) throw ApiError.badRequest("days must be an array of {day, kind}");
    const normalized = days.map((entry) => {
      const record = asRecord(entry);
      return {
        day: typeof record.day === "string" ? record.day : "",
        kind: record.kind === null ? null : typeof record.kind === "string" ? record.kind : null,
      };
    });
    const result = await this.calendar.upsert(caller.tenantId, normalized);
    return { updated: result.updated };
  }
}

@Controller("v1/tasks")
export class TasksController {
  constructor(
    private readonly instances: InstancesService,
    private readonly actions: ActionsService,
  ) {}

  @Get()
  list(@CurrentCaller() caller: Caller, @Query() query: Record<string, unknown>) {
    return this.instances.inbox(caller, query);
  }

  @Get(":id")
  detail(@CurrentCaller() caller: Caller, @Param("id") id: string) {
    return this.instances.taskDetail(caller, id);
  }

  @Post(":id/claim")
  claim(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.actions.claim(caller, id, meta(request, idempotencyKey));
  }

  @Post(":id/unclaim")
  unclaim(
    @CurrentCaller() caller: Caller,
    @Param("id") id: string,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Req() request: FastifyRequest,
  ) {
    return this.actions.unclaim(caller, id, meta(request, idempotencyKey));
  }
}

@Controller("v1/workbench")
export class WorkbenchController {
  constructor(private readonly instances: InstancesService) {}

  @Get("summary")
  summary(@CurrentCaller() caller: Caller) {
    return this.instances.workbench(caller);
  }
}

@Controller("v1/expressions")
export class ExpressionsController {
  constructor(
    private readonly access: AccessService,
    private readonly expressions: ExpressionsService,
  ) {}

  @Post("validate")
  validate(@CurrentCaller() caller: Caller, @Body() body: unknown) {
    this.access.require(caller, "workflow.expression.validate");
    const input = asRecord(body);
    return this.expressions.validate(
      requireExpressionSource(input.source),
      asRecord(input.context),
      input.functions,
    );
  }

  @Post("evaluate")
  evaluate(@CurrentCaller() caller: Caller, @Body() body: unknown) {
    this.access.require(caller, "workflow.expression.evaluate");
    const input = asRecord(body);
    return this.expressions.evaluate(
      requireExpressionSource(input.source),
      asRecord(input.context),
      input.functions,
    );
  }
}

function requireProviderKind(value: string): ProviderKind {
  if (value === "user" || value === "role" || value === "orgUnit" || value === "dict") {
    return value;
  }
  throw ApiError.badRequest("kind must be user, role, orgUnit or dict");
}

function requireExpressionSource(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 8192) {
    throw ApiError.badRequest("source must be a non-empty string of at most 8192 characters");
  }
  return value;
}

@Controller("v1/dev")
export class DevLoginController {
  constructor(private readonly devLogin: DevLoginService) {}

  @Public()
  @Post("login")
  @HttpCode(200)
  async login(@Body() body: unknown) {
    const input = asRecord(body);
    const username = typeof input.username === "string" ? input.username.trim() : "";
    const password = typeof input.password === "string" ? input.password : "";
    if (!username) {
      throw ApiError.badRequest("username is required");
    }
    const result = await this.devLogin.login(username, password);
    return {
      status: 200,
      body: { token: result.token, user: result.user },
    };
  }
}

@Controller("v1/admin/instances")
export class InstanceArchiveController {
  constructor(
    private readonly access: AccessService,
    private readonly archive: InstanceArchiveService,
  ) {}

  @Post("archive")
  runArchive(@CurrentCaller() caller: Caller, @Body() body: unknown) {
    this.access.require(caller, "workflow.audit.archive");
    return this.archive.archive(caller, body);
  }
}

@Controller("v1/instance-drafts")
export class InstanceDraftsController {
  constructor(
    private readonly access: AccessService,
    private readonly drafts: InstanceDraftsService,
  ) {}

  @Get()
  list(@CurrentCaller() caller: Caller) {
    return this.drafts.list(caller);
  }

  @Put(":definitionKey")
  save(
    @CurrentCaller() caller: Caller,
    @Param("definitionKey") definitionKey: string,
    @Body() body: unknown,
  ) {
    return this.drafts.save(caller, definitionKey, body);
  }

  @Delete(":definitionKey")
  async remove(@CurrentCaller() caller: Caller, @Param("definitionKey") definitionKey: string) {
    return this.drafts.remove(caller, definitionKey);
  }
}

@Controller("v1/admin/triggers")
export class TriggersController {
  constructor(
    private readonly access: AccessService,
    private readonly triggers: TriggersService,
  ) {}

  @Get()
  list(@CurrentCaller() caller: Caller) {
    return this.triggers.list(caller);
  }

  @Post()
  create(@CurrentCaller() caller: Caller, @Body() body: unknown) {
    return this.triggers.create(caller, body);
  }

  @Put(":id")
  update(@CurrentCaller() caller: Caller, @Param("id") id: string, @Body() body: unknown) {
    return this.triggers.update(caller, id, body);
  }

  @Delete(":id")
  async remove(@CurrentCaller() caller: Caller, @Param("id") id: string) {
    return this.triggers.remove(caller, id);
  }
}

@Controller("v1/triggers")
export class TriggerWebhookController {
  constructor(private readonly triggers: TriggersService) {}

  @Public()
  @Post("webhook/:code")
  @HttpCode(200)
  async webhook(
    @Param("code") code: string,
    @Req() request: FastifyRequest,
  ): Promise<{ instanceId: string }> {
    const rawBody = (request.body ?? "") as string;
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(request.headers)) {
      if (typeof value === "string") headers[key.toLowerCase()] = value;
    }
    return this.triggers.fireWebhook(code, typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody ?? {}), headers);
  }
}
