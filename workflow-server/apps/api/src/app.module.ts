import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { AccessService } from "./access.service";
import { ActionsService } from "./actions.service";
import { AdminDirectoryService } from "./admin-directory.service";
import { AttachmentsService } from "./attachments.service";
import { DevLoginService } from "./dev-login.service";
import { RlsInterceptor } from "./rls.interceptor";
import { AuditService } from "./audit.service";
import { MetricsService } from "./metrics.service";
import { AuthoringService } from "./authoring.service";
import { ContractValidationService } from "./contract-validation.service";
import { AuthGuard } from "./auth.guard";
import { CallerResolver } from "./caller-resolver.service";
import { ConfigService } from "./config";
import {
  AttachmentsController,
  AuditController,
  DevLoginController,
  DirectoryAdminController,
  MetricsController,
  DefinitionsController,
  DictionariesController,
  DictionariesAdminController,
  DirectoryController,
  ExpressionsController,
  FormsController,
  HealthController,
  InstanceArchiveController,
  InstanceDraftsController,
  InstancesController,
  MeController,
  NotificationChannelsController,
  NotificationsController,
  OutboxController,
  ProvidersController,
  TimersController,
  TasksController,
  TriggerWebhookController,
  TriggersController,
  WorkbenchController,
  MessagesController,
  DelegationsController,
  CalendarAdminController,} from "./controllers";
import { DatabaseService } from "./database.service";
import { DefinitionsService, FormsService } from "./definitions.service";
import { DictionariesService } from "./dictionaries.service";
import { InstanceDraftsService } from "./instance-drafts.service";
import { InstanceArchiveService } from "./instance-archive.service";
import { TriggersService } from "./triggers.service";
import { DirectoryService } from "./directory.service";
import { DocumentsService } from "./documents.service";
import { EngineHostService } from "./engine-host.service";
import { CalendarService } from "./calendar.service";
import { DelegationService } from "./delegation.service";
import { ExpressionsService } from "./expressions.service";
import { InstancesService } from "./instances.service";
import { OutboxWorkerService } from "./outbox-worker.service";
import { NotificationChannelService } from "./notification-channel.service";
import { NotificationsService } from "./notifications.service";
import { ProjectionService } from "./projection.service";
import { ProviderConfigService } from "./provider-config.service";
import { ObjectStorageService } from "./storage/object-storage.service";
import { TimerWorkerService } from "./timer-worker.service";

@Module({
  controllers: [
    HealthController,
    MeController,
    MessagesController,
    DelegationsController,
    CalendarAdminController,
    NotificationChannelsController,
    NotificationsController,
    AttachmentsController,
  AuditController,
  MetricsController,
  DefinitionsController,
    FormsController,
    ProvidersController,
    OutboxController,
    TimersController,
    DictionariesController,
    DictionariesAdminController,
    InstanceDraftsController,
    InstanceArchiveController,
    TriggersController,
    TriggerWebhookController,
    DirectoryController,
    DirectoryAdminController,
    DevLoginController,
    InstancesController,
    TasksController,
    WorkbenchController,
    ExpressionsController,
  ],
  providers: [
    ConfigService,
    DatabaseService,
    DirectoryService,
    AdminDirectoryService,
    DevLoginService,
    ProviderConfigService,
    AccessService,
    CallerResolver,
    DocumentsService,
    EngineHostService,
    CalendarService,
    DelegationService,
    ProjectionService,
    InstancesService,
    ActionsService,
    ObjectStorageService,
    AttachmentsService,
    RlsInterceptor,
    AuditService,
    MetricsService,
    AuthoringService,
    ContractValidationService,
    DefinitionsService,
    FormsService,
    DictionariesService,
    InstanceDraftsService,
    InstanceArchiveService,
    TriggersService,
    ExpressionsService,
    NotificationsService,
    NotificationChannelService,
    OutboxWorkerService,
    TimerWorkerService,
    {
      provide: APP_GUARD,
      useClass: AuthGuard,
    },
  ],
})
export class AppModule {}
